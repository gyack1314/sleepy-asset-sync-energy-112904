// 低功耗资产标签：休眠窗口 / 能源保留 / 分片配置同步 / 网点交接 / 采样版本归因
//
// 全部时间坐标都是“设备报告的设备时间”（与 scenario.windows 同一坐标）。
// 两个网点各自的墙钟只属于网点侧，永远不参与窗口、期限或能源判定。
// 窗口为左闭右开 [start, end)。
//
// 核心不变量：
//  1. prepare 只把分片存入设备；只有设备侧的 active 反馈能把整组同版分片组装并生效。
//  2. 任何分片传输都必须保证接收后剩余能量仍 >= reserve（后续强制采样的最低耗能）。
//  3. 多个字段只有在设备核实全部属于同一配置版本时才允许一起启用。
//  4. 超过 plan.deadline 后计划即失效；迟到分片只能隔离留存，不能让原工作生效。
//  5. handoff 才转移提交权；reconnect 只建立链路，不转移权限。
//  6. sample 记录其发生时刻“实际已生效”的版本；补报原样携带该版本解释。

import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export const TOOL_NAME = 'sleepy-asset-sync-energy';
export const SCHEMA_VERSION = 1;

/** 机器可读的结果码；CLI 与测试都依赖这些稳定字符串。 */
export const CODE = Object.freeze({
  OK: 'ok',
  STORED: 'stored',
  STORED_LATE: 'stored-late',
  DUPLICATE: 'duplicate-piece',
  PACKAGE_STORED: 'package-stored',
  ACTIVATED: 'activated',
  ALREADY_ACTIVE: 'already-active',
  QUEUED: 'queued',
  BACKFILLED: 'backfilled',
  WAKE: 'wake',
  CONNECTED: 'connected',
  HANDOFF: 'handoff',
  // 失效 / 拒绝
  OUTSIDE_WINDOW: 'outside-window',
  ENERGY_RESERVE: 'energy-reserve',
  PLAN_EXPIRED: 'plan-expired',
  FRAGMENT_AFTER_DEADLINE: 'fragment-after-deadline',
  ACTIVE_EXPIRED: 'active-expired',
  MISSING_PIECES: 'missing-pieces',
  VERSION_MISMATCH: 'version-mismatch',
  NOT_AUTHORITATIVE: 'not-authoritative',
  HANDOFF_REJECTED: 'handoff-rejected',
  UNKNOWN_PLAN: 'unknown-plan',
  UNKNOWN_STATION: 'unknown-station',
  UNKNOWN_EVENT: 'unknown-event',
  SAMPLE_OUTSIDE_WINDOW: 'sample-outside-window',
  QUEUE_EXPIRED: 'queue-expired',
  ACK_LOST: 'ack-lost',
});

const num = (value, fallback = 0) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

const asNonEmptyString = (value, fallback) => {
  if (typeof value === 'string' && value.trim()) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return fallback;
};

/** 窗口判定：左闭右开。t 落在任一窗口内才允许设备侧无线电操作。 */
export function windowAt(windows, t) {
  const time = Number(t);
  if (!Number.isFinite(time) || !Array.isArray(windows)) return null;
  for (const w of windows) {
    if (Array.isArray(w) && w.length >= 2 && time >= Number(w[0]) && time < Number(w[1])) {
      return [Number(w[0]), Number(w[1])];
    }
  }
  return null;
}

export const isAwake = (windows, t) => windowAt(windows, t) !== null;

/** 第一个尚未结束的窗口（含当前所在窗口）。 */
export function currentOrNextWindow(windows, t) {
  const time = Number(t);
  if (!Number.isFinite(time) || !Array.isArray(windows)) return null;
  const sorted = [...windows]
    .filter((w) => Array.isArray(w) && w.length >= 2)
    .map((w) => [Number(w[0]), Number(w[1])])
    .sort((a, b) => a[0] - b[0]);
  const inside = sorted.find(([s, e]) => time >= s && time < e);
  if (inside) return { window: inside, phase: 'current' };
  const upcoming = sorted.find(([s]) => s > time);
  if (upcoming) return { window: upcoming, phase: 'upcoming' };
  const last = sorted[sorted.length - 1];
  return last ? { window: last, phase: 'past' } : null;
}

/**
 * 传输能耗合法性。
 * 规则：付出 cost 之后，设备剩余电量必须仍 >= reserve（为后续强制采样保留的最低耗能）。
 */
export function transferCheck(energy, reserve, cost) {
  const remaining = num(energy);
  const floor = num(reserve);
  const charge = num(cost);
  const after = remaining - charge;
  return {
    cost: charge,
    energy: remaining,
    reserve: floor,
    after,
    legal: after >= floor,
    headroom: remaining - floor, // 可用于配置传输的能量上限
    maxCost: Math.max(0, remaining - floor),
  };
}

/** 归一化一个配置计划（plan 或 plans[] 中的一项）。 */
export function normalizePlan(raw, index = 0) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`第 ${index + 1} 个配置计划应为对象`);
  }
  const version = asNonEmptyString(raw.version, raw.id ?? `v${index + 1}`);
  const rawPieces = Array.isArray(raw.pieces) ? raw.pieces : [];
  const pieces = rawPieces.map((p, i) => {
    if (typeof p === 'string' || typeof p === 'number') {
      return { name: String(p), value: undefined, order: i };
    }
    if (p && typeof p === 'object') {
      const name = asNonEmptyString(p.name ?? p.field ?? p.id ?? p.key, `piece-${i + 1}`);
      return { name, value: p.value ?? p.content ?? undefined, order: i };
    }
    throw new Error(`计划 ${version} 的第 ${i + 1} 个分片字段非法`);
  });
  if (!pieces.length) throw new Error(`计划 ${version} 至少需要一个分片字段`);
  const names = pieces.map((p) => p.name);
  if (new Set(names).size !== names.length) throw new Error(`计划 ${version} 的分片字段重复：${names.join(',')}`);
  const deadline = raw.deadline ?? raw.expiresAt ?? raw.expireAt;
  if (!Number.isFinite(Number(deadline))) throw new Error(`计划 ${version} 缺少设备许可生效期限 deadline`);
  return {
    version,
    pieces,
    deadline: Number(deadline),
    station: asNonEmptyString(raw.station ?? raw.owner, 'S'),
    activeBefore: raw.activeBefore !== undefined && raw.activeBefore !== null ? String(raw.activeBefore) : null,
    label: asNonEmptyString(raw.label ?? raw.name, version),
    raw,
  };
}

/** 把 sleep.json 风格的资料归一化为可执行场景；容忍新增的可选字段。 */
export function normalizeScenario(raw, { source = '<inline>' } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${source}：JSON 资料应为对象`);
  }
  const windows = Array.isArray(raw.windows) ? raw.windows : [];
  if (!windows.length) throw new Error(`${source}：缺少设备报告的唤醒窗口 windows`);
  const normWindows = windows.map((w, i) => {
    if (!Array.isArray(w) || w.length < 2 || !Number.isFinite(Number(w[0])) || !Number.isFinite(Number(w[1]))) {
      throw new Error(`${source}：第 ${i + 1} 个窗口应为 [start,end] 数字对`);
    }
    const [s, e] = [Number(w[0]), Number(w[1])];
    if (e <= s) throw new Error(`${source}：窗口 [${s},${e}] 必须满足 start < end（左闭右开）`);
    return [s, e];
  });

  let planSpecs = [];
  if (Array.isArray(raw.plans) && raw.plans.length) planSpecs = raw.plans;
  else if (raw.plan) planSpecs = [raw.plan];
  if (!planSpecs.length) throw new Error(`${source}：缺少配置计划 plan`);
  const plans = planSpecs.map((p, i) => normalizePlan(p, i));
  const versions = plans.map((p) => p.version);
  if (new Set(versions).size !== versions.length) throw new Error(`${source}：计划版本号重复`);
  const primaryVersion = raw.plan ? normalizePlan(raw.plan, 0).version : versions[0];
  const primary = plans.find((p) => p.version === primaryVersion) ?? plans[0];

  const events = Array.isArray(raw.events) ? raw.events : [];
  const controls = {};
  if (raw.controls && typeof raw.controls === 'object' && !Array.isArray(raw.controls)) {
    for (const [name, list] of Object.entries(raw.controls)) {
      if (Array.isArray(list)) controls[name] = list;
    }
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    source,
    name: asNonEmptyString(raw.name ?? raw.id, 'sleep-device'),
    deviceId: asNonEmptyString(raw.device?.id ?? raw.deviceId ?? raw.id, 'TAG-LOCAL'),
    deviceModel: asNonEmptyString(raw.device?.model ?? raw.model, 'synthetic-low-power-tag'),
    energy: num(raw.energy, 0),
    reserve: num(raw.reserve, 0),
    costPerPiece: num(raw.costPerPiece ?? raw.pieceCost, 1),
    costPerSample: num(raw.costPerSample ?? raw.sampleCost, 0),
    windows: normWindows,
    nextSampleAt: raw.nextSample ?? raw.nextSampleAt ?? null,
    plans,
    primaryVersion: primary.version,
    activeBeforeVersion: primary.activeBefore,
    events,
    controls,
    raw,
  };
}

export async function loadScenario(filePath) {
  const text = await readFile(filePath, 'utf8');
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(`${filePath}：JSON 解析失败：${error.message}`, { cause: error });
  }
  return normalizeScenario(raw, { source: filePath });
}

/** 加载一个目录下所有 *.json 设备资料（按文件名排序）。 */
export async function loadDeviceDirectory(directory) {
  const entries = (await readdir(directory, { withFileTypes: true }))
    .filter((e) => e.isFile() && e.name.endsWith('.json'))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const devices = [];
  for (const entry of entries) {
    devices.push(await loadScenario(join(directory, entry.name)));
  }
  return devices;
}

// ---------------------------------------------------------------------------
// 运行时状态
// ---------------------------------------------------------------------------

class PlanRuntime {
  constructor(spec) {
    this.spec = spec;
    this.version = spec.version;
    this.deadline = spec.deadline;
    this.owner = spec.station; // 当前持有效提交权的网点
    this.state = 'pending'; // pending | active | expired
    /** @type {Map<string, {version:string, tagVersion:string, piece:string, at:number, station:string, late:boolean, duplicates:number}>} */
    this.fragments = new Map();
    this.authorityTrail = [{ version: spec.version, owner: spec.station, at: null, reason: 'plan-station' }];
    this.expiredAt = null;
    this.activation = null;
  }

  missingPieces() {
    return this.spec.pieces.filter((p) => !this.fragments.has(p.name)).map((p) => p.name);
  }

  expire(at, reason = 'deadline-passed') {
    if (this.state === 'active') return false;
    if (this.state === 'expired') return false;
    this.state = 'expired';
    this.expiredAt = at;
    this.expireReason = reason;
    return true;
  }
}

export class Device {
  constructor(scenario) {
    this.scenario = scenario;
    this.id = scenario.deviceId;
    this.windows = scenario.windows.map((w) => [...w]);
    this.energy = scenario.energy;
    this.reserve = scenario.reserve;
    this.costPerPiece = scenario.costPerPiece;
    this.costPerSample = scenario.costPerSample;
    this.nextSampleAt = scenario.nextSampleAt == null ? null : Number(scenario.nextSampleAt);
    this.plans = new Map(scenario.plans.map((p) => [p.version, new PlanRuntime(p)]));
    this.activeVersion = scenario.activeBeforeVersion; // 脚本开始前已生效的旧版（如 activeBefore=1）
    this.activations = [];
    this.wakeReports = [];
    this.samples = [];
    this.reports = [];
    this.invalid = [];
    this.clock = null;
    this.eventCount = 0;
  }

  plan(version) {
    const key = version == null ? this.scenario.primaryVersion : String(version);
    return this.plans.get(key) ?? null;
  }

  recordInvalid(entry) {
    const item = {
      id: this.invalid.length + 1,
      at: this.clock,
      severity: 'invalid',
      ...entry,
    };
    this.invalid.push(item);
    return item;
  }

  /** 到点惰性失效所有已过期限的在途计划，并登记为设备侧失效项。 */
  expireDuePlans(t) {
    if (t == null || !Number.isFinite(Number(t))) return [];
    const time = Number(t);
    const newly = [];
    for (const plan of this.plans.values()) {
      if (plan.state === 'pending' && time > plan.deadline) {
        plan.expire(time);
        const item = this.recordInvalid({
          code: CODE.PLAN_EXPIRED, at: time, kind: 'plan', target: plan.version,
          message: `配置 v${plan.version} 的生效期限 deadline=${plan.deadline} 已过（设备时间 t=${time}），计划失效；排队等待不等于仍可生效`,
          detail: { deadline: plan.deadline, t: time, missing: plan.missingPieces() },
        });
        newly.push(item);
      }
    }
    return newly;
  }

  /** 设备侧查询：失效项 / 电量 / 可提交配置 等。 */
  query({ station = null, at = this.clock } = {}) {
    const time = at == null ? this.clock : Number(at);
    this.expireDuePlans(time);
    const placement = currentOrNextWindow(this.windows, time ?? 0);
    const energyView = {
      remaining: this.energy,
      reserve: this.reserve,
      costPerPiece: this.costPerPiece,
      headroom: Math.max(0, this.energy - this.reserve),
      maxPieceTransfers: Math.floor(Math.max(0, this.energy - this.reserve) / Math.max(1, this.costPerPiece)),
    };
    const configurations = [...this.plans.values()].map((plan) => this.describePlan(plan, time, station));
    const submittable = configurations.filter((c) => c.submittable);
    const activePlan = this.activeVersion != null ? this.plans.get(String(this.activeVersion)) : null;
    const activeActivation = this.activations.find((a) => a.version === String(this.activeVersion)) ?? null;
    return {
      at: time,
      device: {
        id: this.id,
        model: this.scenario.deviceModel,
        windows: this.windows.map((w) => [...w]),
        currentWindow: windowAt(this.windows, time ?? 0),
        windowPlacement: placement,
        nextSampleAt: this.nextSampleAt,
        wakeReports: this.wakeReports.map((w) => ({ ...w, window: [...w.window] })),
      },
      energy: energyView,
      active: this.activeVersion == null
        ? null
        : {
            version: this.activeVersion,
            since: activeActivation ? activeActivation.at : null,
            note: activeActivation ? '设备已整组组装并反馈生效' : '脚本开始前已生效的版本（activeBefore）',
            activation: activeActivation,
          },
      nextSample: this.nextSampleAt != null
        ? { at: this.nextSampleAt, effectiveVersion: this.activeVersion }
        : null,
      invalid: this.invalid.map((i) => ({ ...i })),
      configurations,
      submittable,
      samples: this.samples.map((s) => ({ ...s })),
      reports: this.reports.map((r) => ({ ...r })),
    };
  }

  describePlan(plan, time, queryStation) {
    const t = time == null ? this.clock : Number(time);
    const rawPastDeadline = t != null && t > plan.deadline;
    if (plan.state === 'pending' && rawPastDeadline) plan.expire(t); // 查询时刻惰性失效（只读查询也如实反映）
    // 已在期限内激活的计划不受“当前时刻已过 deadline”影响：它的生效裁决发生在期限内。
    const pastDeadline = plan.state === 'active' ? false : Boolean(rawPastDeadline);
    const deadlineMet = plan.activation ? plan.activation.at <= plan.deadline : null;
    const pieces = plan.spec.pieces.map((p) => {
      const f = plan.fragments.get(p.name);
      return {
        name: p.name,
        value: p.value ?? null,
        stored: Boolean(f),
        at: f?.at ?? null,
        station: f?.station ?? null,
        version: f?.tagVersion ?? null,
        late: Boolean(f?.late),
        duplicateCount: f?.duplicates ?? 0,
      };
    });
    const missing = plan.missingPieces();
    const presentTags = [...plan.fragments.values()].map((f) => f.tagVersion);
    const sameVersion = presentTags.every((v) => v === plan.version) && new Set(presentTags).size <= 1;
    const pieceCheck = transferCheck(this.energy, this.reserve, this.costPerPiece);
    const wholeCost = plan.spec.pieces.length * this.costPerPiece;
    const wholeCheck = transferCheck(this.energy, this.reserve, wholeCost);
    const win = t == null ? null : windowAt(this.windows, t);
    const placement = t == null ? null : currentOrNextWindow(this.windows, t);
    const authority = queryStation == null ? null : { station: queryStation, holdsCommitRight: plan.owner === queryStation, owner: plan.owner };

    let transport = 'none';
    let transportReason = '';
    if (plan.state === 'active') {
      transport = 'active';
      transportReason = '该版本已由设备核实同版整组并生效';
    } else if (plan.state === 'expired' || pastDeadline) {
      transport = 'expired';
      transportReason = `已超过设备许可生效期限 deadline=${plan.deadline}`;
    } else if (missing.length === 0) {
      transport = 'ready-to-activate';
      transportReason = '分片齐全且同版，可在下个设备窗口由设备组装并反馈 active';
    } else if (!pieceCheck.legal) {
      transport = 'blocked-by-energy-reserve';
      transportReason = `再收一个分片需 ${this.costPerPiece}，接收后余 ${pieceCheck.after} < 预留 ${this.reserve}`;
    } else {
      transport = 'incremental-pieces';
      transportReason = `只续传真正缺失的 ${missing.join('、')}（每片 ${this.costPerPiece}）；整包重发需 ${wholeCost}，`
        + (wholeCheck.legal ? `接收后余 ${wholeCheck.after} 仍 >= 预留` : `接收后余 ${wholeCheck.after} < 预留 ${this.reserve}，非法`);
    }

    const submittable = plan.state === 'pending'
      && !pastDeadline
      && (missing.length === 0 ? Boolean(win || placement?.phase === 'current' || placement?.phase === 'upcoming') : pieceCheck.legal);

    return {
      version: plan.version,
      label: plan.spec.label,
      deadline: plan.deadline,
      state: plan.state,
      owner: plan.owner,
      authority,
      deadlinePassed: Boolean(pastDeadline),
      deadlineMet,
      activatedAt: plan.activation?.at ?? null,
      currentWindow: win,
      nextWindow: placement?.phase === 'upcoming' ? placement.window : (win ? win : placement?.window ?? null),
      pieces,
      missing,
      complete: missing.length === 0,
      sameVersion,
      energy: {
        perPiece: pieceCheck,
        wholePackageCost: wholeCost,
        wholePackage: wholeCheck,
      },
      transport,
      transportReason,
      submittable,
    };
  }
}

export class Station {
  constructor(id) {
    this.id = String(id);
    this.connectedAt = null; // 最近一次 reconnect 的设备时间
    this.connected = false;
    this.wallClock = null; // 网点自有墙钟（模拟值）；引擎绝不使用它做判定
    this.sent = []; // 已发出的分片/包记录
    this.outbox = []; // 命令队列
    this.received = []; // 补报收到的样本报告
    this.handoffs = [];
  }

  snapshot() {
    return {
      id: this.id,
      connectedAt: this.connectedAt,
      connected: this.connected,
      wallClock: this.wallClock,
      sent: this.sent.map((r) => ({ ...r })),
      outbox: this.outbox.map((r) => ({ ...r })),
      received: this.received.map((r) => ({ ...r, items: r.items?.map((i) => ({ ...i })) })),
      handoffs: this.handoffs.map((h) => ({ ...h })),
    };
  }
}

export function createWorld(scenario) {
  return {
    scenario,
    device: new Device(scenario),
    stations: new Map(),
    handoffs: [],
    warnings: [],
  };
}

export function stationOf(world, id, { create = true } = {}) {
  const key = id == null ? null : String(id);
  if (key == null) return null;
  let station = world.stations.get(key);
  if (!station && create) {
    station = new Station(key);
    world.stations.set(key, station);
  }
  return station ?? null;
}

// ---------------------------------------------------------------------------
// 事件解析与处理
// ---------------------------------------------------------------------------

/**
 * 把数组/对象事件解析为统一结构。
 * 兼容资料中的紧凑元组：
 *   ["wake", t]
 *   ["prepare", piece, t]                 // 目标=主计划，发送方=当前持有提交权的网点
 *   ["prepare", version, piece, t]
 *   ["prepare", version, piece, t, station]
 *   ["package", t] / ["package", version, t]
 *   ["handoff", from, to, t] / [..., t, version]
 *   ["reconnect", station, t]
 *   ["sample", t]
 *   ["active", version, t]            // 设备反馈：整组同版组装并生效（唯一生效登记点）
 *   ["commit", station, version, t]  // 网点提交：先核验提交权，再走设备 active 裁决
 *   ["report"|"backfill", station, t]
 *   ["queue", station, version, target, t]   target: "package" 或分片名
 *   ["dispatch", station, t]
 * 也接受对象形式 { type, ... }。
 */
export function parseEvent(event, index = 0) {
  if (Array.isArray(event)) {
    const [type, ...args] = event;
    const t = typeof args[args.length - 1] === 'number' ? args[args.length - 1] : undefined;
    const base = { type: String(type), raw: event, index, t };
    switch (base.type) {
      case 'wake':
        return { ...base, t: Number(args[0]) };
      case 'sample':
        return { ...base, t: Number(args[0]) };
      case 'reconnect':
        return { ...base, station: String(args[0]), t: Number(args[1]) };
      case 'handoff': {
        const hasVersion = args.length >= 4 && typeof args[3] !== 'number';
        return {
          ...base,
          from: String(args[0]),
          to: String(args[1]),
          t: Number(args[2]),
          version: hasVersion ? String(args[3]) : null,
        };
      }
      case 'prepare': {
        if (args.length === 2) {
          return { ...base, piece: String(args[0]), t: Number(args[1]), version: null, station: null, tagVersion: null };
        }
        // args = [version, piece, t] 或 [version, piece, t, station]
        return {
          ...base,
          version: String(args[0]),
          piece: String(args[1]),
          t: Number(args[2]),
          station: args[3] != null ? String(args[3]) : null,
          tagVersion: args[4] != null ? String(args[4]) : null,
        };
      }
      case 'package':
        return args.length === 1
          ? { ...base, t: Number(args[0]), version: null, station: null }
          : { ...base, version: String(args[0]), t: Number(args[1]), station: args[2] != null ? String(args[2]) : null };
      case 'report':
      case 'backfill':
        return { ...base, station: String(args[0]), t: Number(args[1]) };
      case 'queue':
        return { ...base, station: String(args[0]), version: String(args[1]), target: String(args[2]), t: Number(args[3]) };
      case 'dispatch':
        return { ...base, station: String(args[0]), t: Number(args[1]) };
      default:
        return base;
    }
  }
  if (event && typeof event === 'object') {
    return { index, raw: event, ...event, type: String(event.type ?? event.kind ?? 'event') };
  }
  return { type: 'unknown', raw: event, index, t: undefined };
}

function resultFrom(parsed, ok, code, message, extra = {}) {
  return {
    index: parsed.index,
    type: parsed.type,
    event: parsed.raw,
    t: parsed.t ?? null,
    ok,
    code: ok ? (code ?? CODE.OK) : (code ?? 'rejected'),
    message,
    ...extra,
  };
}

function inferSender(world, plan, parsed) {
  if (parsed.station) return parsed.station;
  // 脚本元组不带发送方时，按交接后的有效提交权归属推断（设备侧只认真正持有权的网点）。
  return plan?.owner ?? world.scenario.primary.station ?? null;
}

function expirePlanIfDue(device, plan, t) {
  if (plan.state === 'pending' && t != null && t > plan.deadline) {
    plan.expire(t);
    device.recordInvalid({
      code: CODE.PLAN_EXPIRED,
      at: t,
      kind: 'plan',
      target: plan.version,
      message: `配置 v${plan.version} 的生效期限 deadline=${plan.deadline} 已过（设备时间 t=${t}），计划失效`,
      detail: { deadline: plan.deadline, t, missing: plan.missingPieces() },
    });
    return true;
  }
  return false;
}

/** 设备接收一个分片（prepare 只存片）。 */
function receivePiece(world, parsed, ctx = {}) {
  const { device } = world;
  const t = Number(parsed.t);
  device.clock = t;
  const versionKey = parsed.version ?? world.scenario.primaryVersion;
  const plan = device.plan(versionKey);
  if (!plan) {
    const item = device.recordInvalid({
      code: CODE.UNKNOWN_PLAN, at: t, kind: 'prepare', target: String(versionKey),
      message: `设备没有版本 v${versionKey} 的配置计划，分片 ${parsed.piece} 无法归属`,
    });
    return resultFrom(parsed, false, CODE.UNKNOWN_PLAN, item.message, { invalidId: item.id });
  }
  const sender = inferSender(world, plan, parsed);
  const station = stationOf(world, sender);
  const win = windowAt(device.windows, t);
  if (!win) {
    const item = device.recordInvalid({
      code: CODE.OUTSIDE_WINDOW, at: t, kind: 'prepare', target: `${plan.version}:${parsed.piece}`,
      message: `t=${t} 不在设备报告的任一唤醒窗口内（窗口左闭右开），分片 ${parsed.piece} 不被接收`,
      detail: { windows: device.windows },
    });
    station?.sent.push({ kind: 'piece', version: plan.version, piece: parsed.piece, at: t, outcome: 'rejected', code: CODE.OUTSIDE_WINDOW });
    return resultFrom(parsed, false, CODE.OUTSIDE_WINDOW, item.message, { invalidId: item.id, window: null });
  }

  // 能源保留闸门：付出本片成本后不得击穿 reserve。
  const check = transferCheck(device.energy, device.reserve, device.costPerPiece);
  if (!check.legal) {
    const item = device.recordInvalid({
      code: CODE.ENERGY_RESERVE, at: t, kind: 'prepare', target: `${plan.version}:${parsed.piece}`,
      message: `接收分片 ${parsed.piece} 需 ${check.cost} 能量，当前 ${check.energy}，接收后余 ${check.after} < 采样预留 ${check.reserve}；为保住强制采样，拒绝该传输`,
      detail: check,
    });
    station?.sent.push({ kind: 'piece', version: plan.version, piece: parsed.piece, at: t, sender, outcome: 'rejected', code: CODE.ENERGY_RESERVE, energy: { ...check } });
    return resultFrom(parsed, false, CODE.ENERGY_RESERVE, item.message, { invalidId: item.id, energy: { ...check } });
  }

  expirePlanIfDue(device, plan, t);
  const late = plan.state === 'expired';
  const existing = plan.fragments.get(parsed.piece);
  const tagVersion = parsed.tagVersion ?? plan.version;
  device.energy -= device.costPerPiece;

  if (existing) {
    existing.duplicates += 1;
    existing.at = t;
    existing.station = sender;
    existing.late = existing.late || late;
  } else {
    plan.fragments.set(parsed.piece, {
      version: plan.version,
      tagVersion: String(tagVersion),
      piece: parsed.piece,
      at: t,
      station: sender,
      late,
      duplicates: 0,
    });
  }

  const ackDelivered = !ctx.faults?.suppressAck;
  const ack = ackDelivered
    ? { status: 'acked', at: t, via: 'device-link' }
    : { status: 'lost', at: t, code: CODE.ACK_LOST };
  station?.sent.push({
    kind: 'piece', version: plan.version, piece: parsed.piece, at: t, sender,
    outcome: late ? 'stored-late' : existing ? 'duplicate-stored' : 'stored',
    energyAfter: device.energy, ack,
  });
  if (!ackDelivered) {
    station?.outbox.push({
      id: `ack-pending-${plan.version}-${parsed.piece}-${t}`,
      kind: 'ack-pending', version: plan.version, piece: parsed.piece, at: t,
      status: 'awaiting-device-confirmation',
      note: '确认丢失：网点不能仅凭已发送判定设备已存片，需以设备侧查询为准',
    });
  }

  if (late) {
    const item = device.recordInvalid({
      code: CODE.FRAGMENT_AFTER_DEADLINE, at: t, kind: 'prepare', target: `${plan.version}:${parsed.piece}`,
      message: `分片 ${parsed.piece} 在期限 deadline=${plan.deadline} 之后到达（t=${t}），仅隔离留存为迟到分片，不得参与组装生效`,
      detail: { deadline: plan.deadline, storedPiece: parsed.piece },
    });
    return resultFrom(parsed, true, CODE.FRAGMENT_AFTER_DEADLINE, item.message, {
      outcome: CODE.STORED_LATE, invalidId: item.id, energyRemaining: device.energy, ack, sender, window: win,
    });
  }

  const duplicate = Boolean(existing);
  return resultFrom(parsed, true, duplicate ? CODE.DUPLICATE : CODE.STORED,
    duplicate ? `分片 ${parsed.piece} 已存在于 v${plan.version}，按同版重复片处理` : `分片 ${parsed.piece}（v${plan.version}）已存入设备`,
    {
      outcome: duplicate ? CODE.DUPLICATE : CODE.STORED,
      energyRemaining: device.energy,
      ack,
      sender,
      window: win,
      stored: plan.spec.pieces.filter((p) => plan.fragments.has(p.name)).map((p) => p.name),
      missing: plan.missingPieces(),
    });
}

/** 整包传输（一次窗口发送全部字段）；用于与增量续传对比。 */
function sendPackage(world, parsed, ctx = {}) {
  const { device } = world;
  const t = Number(parsed.t);
  device.clock = t;
  const versionKey = parsed.version ?? world.scenario.primaryVersion;
  const plan = device.plan(versionKey);
  if (!plan) {
    const item = device.recordInvalid({ code: CODE.UNKNOWN_PLAN, at: t, kind: 'package', target: String(versionKey), message: `设备没有版本 v${versionKey} 的计划` });
    return resultFrom(parsed, false, CODE.UNKNOWN_PLAN, item.message, { invalidId: item.id });
  }
  const sender = inferSender(world, plan, parsed);
  const station = stationOf(world, sender);
  const win = windowAt(device.windows, t);
  if (!win) {
    const item = device.recordInvalid({ code: CODE.OUTSIDE_WINDOW, at: t, kind: 'package', target: plan.version, message: `整包发送时刻 t=${t} 不在设备窗口内` });
    return resultFrom(parsed, false, CODE.OUTSIDE_WINDOW, item.message, { invalidId: item.id });
  }
  const cost = plan.spec.pieces.length * device.costPerPiece;
  const check = transferCheck(device.energy, device.reserve, cost);
  if (!check.legal) {
    const item = device.recordInvalid({
      code: CODE.ENERGY_RESERVE, at: t, kind: 'package', target: plan.version,
      message: `整包（${plan.spec.pieces.length} 片）需 ${cost} 能量，接收后余 ${check.after} < 预留 ${device.reserve}：整包传输非法，不得挤掉强制采样`,
      detail: check,
    });
    station?.sent.push({ kind: 'package', version: plan.version, at: t, sender, outcome: 'rejected', code: CODE.ENERGY_RESERVE });
    return resultFrom(parsed, false, CODE.ENERGY_RESERVE, item.message, { invalidId: item.id, energy: { ...check }, packageCost: cost });
  }
  expirePlanIfDue(device, plan, t);
  const late = plan.state === 'expired';
  device.energy -= cost;
  for (const p of plan.spec.pieces) {
    const existing = plan.fragments.get(p.name);
    if (existing) existing.duplicates += 1;
    else plan.fragments.set(p.name, { version: plan.version, tagVersion: plan.version, piece: p.name, at: t, station: sender, late, duplicates: 0 });
  }
  station?.sent.push({ kind: 'package', version: plan.version, at: t, sender, outcome: late ? 'stored-late' : 'stored', energyAfter: device.energy });
  if (late) {
    const item = device.recordInvalid({ code: CODE.FRAGMENT_AFTER_DEADLINE, at: t, kind: 'package', target: plan.version, message: `整包在期限后到达，仅隔离，不能生效` });
    return resultFrom(parsed, true, CODE.FRAGMENT_AFTER_DEADLINE, item.message, { outcome: CODE.STORED_LATE, invalidId: item.id, energyRemaining: device.energy });
  }
  return resultFrom(parsed, true, CODE.PACKAGE_STORED, `整包 ${plan.spec.pieces.length} 个字段已存入 v${plan.version}`, {
    outcome: CODE.PACKAGE_STORED, energyRemaining: device.energy, sender, window: win,
    stored: plan.spec.pieces.map((p) => p.name), missing: plan.missingPieces(),
  });
}

/** 设备侧组装并激活（active 是设备反馈；只有这里能改变生效版本）。 */
function activatePlan(world, parsed) {
  const { device } = world;
  const t = Number(parsed.t);
  const version = String(parsed.version ?? world.scenario.primaryVersion);
  device.clock = t;
  const plan = device.plan(version);
  if (!plan) {
    const item = device.recordInvalid({ code: CODE.UNKNOWN_PLAN, at: t, kind: 'active', target: version, message: `收到 v${version} 的 active 反馈，但设备没有该计划` });
    return resultFrom(parsed, false, CODE.UNKNOWN_PLAN, item.message, { invalidId: item.id });
  }
  const win = windowAt(device.windows, t);
  if (!win) {
    const item = device.recordInvalid({ code: CODE.OUTSIDE_WINDOW, at: t, kind: 'active', target: version, message: `active v${version} 时刻 t=${t} 不在设备唤醒窗口内，设备无法组装反馈` });
    return resultFrom(parsed, false, CODE.OUTSIDE_WINDOW, item.message, { invalidId: item.id });
  }
  if (plan.state === 'active') {
    return resultFrom(parsed, true, CODE.ALREADY_ACTIVE, `v${version} 已在 t=${plan.activation?.at} 由设备激活`, {
      outcome: CODE.ALREADY_ACTIVE, activeVersion: device.activeVersion,
    });
  }
  if (t > plan.deadline) {
    plan.expire(t);
    const missing = plan.missingPieces();
    const item = device.recordInvalid({
      code: CODE.ACTIVE_EXPIRED, at: t, kind: 'active', target: version,
      message: `active v${version} 在期限 deadline=${plan.deadline} 之后的 t=${t} 到达：拒绝生效；迟到分片不能让原工作悄悄生效`,
      detail: { deadline: plan.deadline, t, missing },
    });
    if (missing.length) {
      device.recordInvalid({ code: CODE.MISSING_PIECES, at: t, kind: 'active', target: version, message: `v${version} 仍缺分片：${missing.join('、')}`, detail: { missing } });
    }
    return resultFrom(parsed, false, CODE.ACTIVE_EXPIRED, item.message, { invalidId: item.id, missing });
  }

  const missing = plan.missingPieces();
  if (missing.length) {
    const item = device.recordInvalid({ code: CODE.MISSING_PIECES, at: t, kind: 'active', target: version, message: `整组组装失败：v${version} 缺少分片 ${missing.join('、')}（prepare 只存片，未齐不能 active）` });
    return resultFrom(parsed, false, CODE.MISSING_PIECES, item.message, { invalidId: item.id, missing });
  }

  // 同版核实：所有已存分片的标签版本必须一致且等于计划版本。
  const tags = plan.spec.pieces.map((p) => plan.fragments.get(p.name)?.tagVersion ?? null);
  const mismatched = plan.spec.pieces
    .map((p) => ({ piece: p.name, tag: plan.fragments.get(p.name)?.tagVersion ?? null }))
    .filter((f) => f.tag !== version);
  const distinctTags = new Set(tags);
  if (mismatched.length || distinctTags.size !== 1) {
    const item = device.recordInvalid({
      code: CODE.VERSION_MISMATCH, at: t, kind: 'active', target: version,
      message: `字段未通过同一版本核实（${mismatched.map((m) => `${m.piece}=v${m.tag}`).join('，')}）：不同版字段不能一起启用`,
      detail: { tags },
    });
    return resultFrom(parsed, false, CODE.VERSION_MISMATCH, item.message, { invalidId: item.id, tags });
  }

  // 全部通过：设备整组组装并生效（这是唯一的生效登记点）。
  plan.state = 'active';
  plan.activation = {
    version,
    at: t,
    window: win,
    pieces: plan.spec.pieces.map((p) => ({
      name: p.name,
      value: p.value ?? null,
      fragmentAt: plan.fragments.get(p.name).at,
      station: plan.fragments.get(p.name).station,
    })),
    verifiedSameVersion: true,
  };
  device.activeVersion = version;
  device.activations.push(plan.activation);
  for (const f of plan.fragments.values()) f.usedInActivation = true;
  return resultFrom(parsed, true, CODE.ACTIVATED,
    `设备已核实 ${plan.spec.pieces.length} 个字段同属 v${version} 并整组组装，v${version} 自 t=${t} 起生效`,
    { outcome: CODE.ACTIVATED, activeVersion: version, activation: plan.activation, window: win });
}

/** 补报：把设备缓冲区中尚未上报的采样交给指定网点；每条采样按实际生效版本解释。 */
export function backfill(world, stationId, t, { at = t } = {}) {
  const { device } = world;
  const time = Number(at ?? t);
  device.clock = time;
  const station = stationOf(world, stationId);
  if (!station) {
    const item = device.recordInvalid({ code: CODE.UNKNOWN_STATION, at: time, kind: 'backfill', target: String(stationId), message: `补报目标网点 ${stationId} 不存在` });
    return { ok: false, code: CODE.UNKNOWN_STATION, invalidId: item.id };
  }
  const pending = device.samples.filter((s) => !s.reported);
  const record = {
    id: device.reports.length + 1,
    kind: 'backfill',
    station: station.id,
    at: time,
    window: windowAt(device.windows, time),
    count: pending.length,
    items: pending.map((s) => ({ id: s.id, at: s.at, version: s.version, window: s.window })),
  };
  for (const s of pending) s.reported = { station: station.id, at: time };
  device.reports.push(record);
  station.received.push(record);
  return record;
}

function processQueueEvent(world, parsed) {
  const station = stationOf(world, parsed.station);
  const t = Number(parsed.t);
  const item = {
    id: `q-${station.id}-${world.device.eventCount + 1}`,
    station: station.id,
    version: String(parsed.version),
    target: String(parsed.target),
    queuedAt: t,
    dispatchedAt: null,
    status: 'queued',
    outcome: null,
  };
  station.outbox.push(item);
  return resultFrom(parsed, true, CODE.QUEUED, `命令已进入 ${station.id} 的队列（t=${t}）；排队只代表等待，不代表送达或生效`, { queueItem: item });
}

function processDispatch(world, parsed) {
  const station = stationOf(world, parsed.station);
  const t = Number(parsed.t);
  const results = [];
  for (const q of station.outbox.filter((q) => q.status === 'queued')) {
    q.dispatchedAt = t;
    const synthetic = q.target === 'package'
      ? { type: 'package', index: -1, raw: ['package', q.version, t], t, version: q.version, station: station.id }
      : { type: 'prepare', index: -1, raw: ['prepare', q.version, q.target, t, station.id], t, version: q.version, piece: q.target, station: station.id, tagVersion: null };
    const r = q.target === 'package' ? sendPackage(world, synthetic, {}) : receivePiece(world, synthetic, {});
    q.status = r.ok ? 'dispatched-accepted' : 'dispatched-rejected';
    q.outcome = r.code;
    if (!r.ok && r.code === CODE.ACTIVE_EXPIRED) q.status = 'expired';
    results.push({ queueId: q.id, ...r });
  }
  return resultFrom(parsed, true, CODE.OK, `网点 ${station.id} 在 t=${t} 派发队列，${results.length} 条命令完成设备侧裁决`, { dispatchResults: results });
}

/** 处理单个事件，返回带状态快照线索的结果。 */
export function processEvent(world, event, ctx = {}) {
  const parsed = parseEvent(event, ctx.index ?? world.device.eventCount);
  world.device.eventCount += 1;
  const device = world.device;

  switch (parsed.type) {
    case 'wake': {
      const t = Number(parsed.t);
      device.clock = t;
      const win = windowAt(device.windows, t);
      const report = { at: t, window: win ? [...win] : null, windows: device.windows.map((w) => [...w]), nextSampleAt: device.nextSampleAt };
      device.wakeReports.push(report);
      if (!win) {
        const item = device.recordInvalid({ code: CODE.OUTSIDE_WINDOW, at: t, kind: 'wake', message: `wake t=${t} 落在设备报告窗口之外` });
        return resultFrom(parsed, false, CODE.OUTSIDE_WINDOW, item.message, { invalidId: item.id, report });
      }
      return resultFrom(parsed, true, CODE.WAKE, `设备在窗口 [${win[0]},${win[1]}) 醒来并报告窗口/下次采样/电量`, {
        report, energyRemaining: device.energy,
      });
    }
    case 'reconnect': {
      const t = Number(parsed.t);
      device.clock = t;
      const station = stationOf(world, parsed.station);
      station.connected = true;
      station.connectedAt = t;
      const win = windowAt(device.windows, t);
      return resultFrom(parsed, true, CODE.CONNECTED, `网点 ${station.id} 于设备时间 t=${t} 重连（窗口 ${win ? `[${win[0]},${win[1]})` : '外'}）；重连不转移提交权`, {
        station: station.id, window: win, authority: [...device.plans.values()].map((p) => ({ version: p.version, owner: p.owner })),
      });
    }
    case 'handoff': {
      const t = Number(parsed.t);
      device.clock = t;
      const from = stationOf(world, parsed.from);
      const to = stationOf(world, parsed.to);
      from.handoffs.push({ to: to.id, at: t });
      const targets = [...device.plans.values()].filter((p) => (parsed.version ? p.version === parsed.version : p.owner === parsed.from));
      if (!targets.length) {
        const item = device.recordInvalid({
          code: CODE.HANDOFF_REJECTED, at: t, kind: 'handoff', target: `${parsed.from}->${parsed.to}`,
          message: `交接被拒：${parsed.from} 不是任何在途配置的有效提交权持有人（当前权利人见查询）`,
        });
        world.handoffs.push({ from: parsed.from, to: parsed.to, at: t, ok: false, code: CODE.HANDOFF_REJECTED });
        return resultFrom(parsed, false, CODE.HANDOFF_REJECTED, item.message, { invalidId: item.id });
      }
      const transfers = targets.map((plan) => {
        plan.owner = parsed.to;
        plan.authorityTrail.push({ version: plan.version, owner: parsed.to, at: t, reason: 'handoff' });
        return { version: plan.version, from: parsed.from, to: parsed.to, at: t };
      });
      world.handoffs.push({ from: parsed.from, to: parsed.to, at: t, ok: true, transfers });
      return resultFrom(parsed, true, CODE.HANDOFF, `提交权 ${parsed.from} → ${parsed.to}（t=${t}，网点侧行政交接，不依赖设备窗口）；新站只能续传真正缺失的分片`, { transfers });
    }
    case 'prepare':
      return receivePiece(world, parsed, ctx);
    case 'package':
      return sendPackage(world, parsed, ctx);
    case 'active':
      return activatePlan(world, parsed);
    case 'commit': {
      // 网点发起的提交/激活请求：["commit", station, version, t]。
      // 先核验该网点是否仍持有效提交权（reconnect 不授权），再交给设备做同版组装裁决。
      const rawArgs = Array.isArray(parsed.raw) ? parsed.raw.slice(1) : [];
      const stationId = String(parsed.station ?? rawArgs[0] ?? world.scenario.plans[0]?.station ?? '');
      const version = String(parsed.version ?? rawArgs[1] ?? world.scenario.primaryVersion);
      const t = Number(parsed.t ?? rawArgs[rawArgs.length - 1]);
      device.clock = t;
      const plan = device.plan(version);
      const station = stationOf(world, stationId);
      if (!plan) {
        const item = device.recordInvalid({ code: CODE.UNKNOWN_PLAN, at: t, kind: 'commit', target: version, message: `网点 ${stationId} 提交 v${version}，但设备没有该计划` });
        return resultFrom(parsed, false, CODE.UNKNOWN_PLAN, item.message, { invalidId: item.id });
      }
      if (plan.owner !== stationId) {
        const item = device.recordInvalid({
          code: CODE.NOT_AUTHORITATIVE, at: t, kind: 'commit', target: version,
          message: `网点 ${stationId} 不持有 v${version} 的有效提交权（当前权利人=${plan.owner}；重连不等于交接），提交被拒`,
          detail: { owner: plan.owner, requester: stationId },
        });
        station?.sent.push({ kind: 'commit', version, at: t, outcome: 'rejected', code: CODE.NOT_AUTHORITATIVE });
        return resultFrom(parsed, false, CODE.NOT_AUTHORITATIVE, item.message, { invalidId: item.id, owner: plan.owner });
      }
      const activation = activatePlan(world, { ...parsed, type: 'active', version, t });
      // 轨迹行仍对应原始 commit 事件，但携带设备 active 裁决结果。
      return { ...activation, type: parsed.type };
    }
    case 'sample': {
      const t = Number(parsed.t);
      device.clock = t;
      const win = windowAt(device.windows, t);
      const sample = {
        id: device.samples.length + 1,
        at: t,
        version: device.activeVersion, // 只引用当时已经生效的设置
        window: win ? [...win] : null,
        reported: null,
      };
      if (device.costPerSample > 0) device.energy = Math.max(0, device.energy - device.costPerSample);
      device.samples.push(sample);
      if (!win) device.recordInvalid({ code: CODE.SAMPLE_OUTSIDE_WINDOW, at: t, kind: 'sample', target: String(sample.id), message: `采样 t=${t} 不在窗口内（仍强制保存）` });
      return resultFrom(parsed, true, CODE.OK, `已保存采样 #${sample.id} @t=${t}，按当时生效版本 v${sample.version} 解释`, { sample, energyRemaining: device.energy });
    }
    case 'report':
    case 'backfill': {
      const record = backfill(world, parsed.station, Number(parsed.t));
      if (record.ok === false) {
        return resultFrom(parsed, false, record.code ?? CODE.UNKNOWN_STATION, `补报失败：网点 ${parsed.station} 不存在`, { invalidId: record.invalidId });
      }
      return resultFrom(parsed, true, CODE.BACKFILLED,
        `补报 ${record.count} 条采样给 ${record.station}，各条按实际生效版本标注`, { report: record });
    }
    case 'queue':
      return processQueueEvent(world, parsed);
    case 'dispatch':
      return processDispatch(world, parsed);
    default: {
      const item = device.recordInvalid({ code: CODE.UNKNOWN_EVENT, at: parsed.t ?? null, kind: 'event', target: parsed.type, message: `未识别的事件类型：${parsed.type}` });
      return resultFrom(parsed, false, CODE.UNKNOWN_EVENT, item.message, { invalidId: item.id });
    }
  }
}

// ---------------------------------------------------------------------------
// 演练运行器
// ---------------------------------------------------------------------------

/** 控件名到故障注入策略的映射（controls 中的命名脚本本身即故障演练）。 */
export function controlFaults(controlName, extra = {}) {
  const faults = { ...extra };
  if (controlName === 'noAck') faults.suppressAck = true;
  return faults;
}

function asScenario(inputScenario) {
  return inputScenario && inputScenario.schemaVersion === SCHEMA_VERSION && Array.isArray(inputScenario.plans)
    ? inputScenario
    : normalizeScenario(inputScenario);
}

/**
 * 运行一段脚本（scenario.events 或 scenario.controls[name]）。
 * @param {object} scenario 已归一化场景（也接受原始对象，会自动归一化）
 * @param {object} options { control, faults, until, backfill, station, backfillAt }
 */
export function runDrill(inputScenario, options = {}) {
  const scenario = asScenario(inputScenario);
  const control = options.control ?? 'events';
  const script = control === 'events'
    ? scenario.events
    : scenario.controls?.[control];
  if (!Array.isArray(script)) {
    const available = ['events', ...Object.keys(scenario.controls)];
    throw new Error(`未知演练脚本「${control}」；可用：${available.join('、')}`);
  }

  const world = createWorld(scenario);
  const faults = controlFaults(control, options.faults ?? {});
  const trace = [];
  const until = options.until == null ? null : Number(options.until);
  let stoppedAt = null;

  // 设备报告的“下一次采样”：场景显式声明优先；否则按本脚本中的采样时刻推进。
  const samplePoints = script
    .map((event, index) => ({ index, parsed: parseEvent(event, index) }))
    .filter(({ parsed }) => parsed.type === 'sample' && Number.isFinite(Number(parsed.t)))
    .map(({ index, parsed }) => ({ index, t: Number(parsed.t) }));
  if (world.device.nextSampleAt == null && samplePoints.length) {
    world.device.nextSampleAt = samplePoints[0].t;
  }
  const advanceNextSample = (eventIndex) => {
    const upcoming = samplePoints.find((p) => p.index > eventIndex);
    world.device.nextSampleAt = upcoming ? upcoming.t : null;
  };

  script.forEach((event, index) => {
    const parsed = parseEvent(event, index);
    const t = Number.isFinite(Number(parsed.t)) ? Number(parsed.t) : null;
    if (until != null && t != null && t > until) {
      stoppedAt = t;
      return;
    }
    const result = processEvent(world, event, { index, faults, script });
    trace.push(result);
    if (parsed.type === 'sample') advanceNextSample(index);
  });

  const lastT = trace.length ? trace[trace.length - 1].t : null;
  const queryAt = until ?? lastT ?? 0;

  // 演练默认在脚本结束后做一次补报，把设备缓冲采样交给最近连接的网点。
  let backfillRecords = [];
  if (options.backfill !== false) {
    const connected = [...world.stations.values()].filter((s) => s.connected).sort((a, b) => (b.connectedAt ?? -1) - (a.connectedAt ?? -1));
    const targetId = options.station ?? connected[0]?.id ?? scenario.plans[0]?.station;
    if (targetId && world.device.samples.some((s) => !s.reported)) {
      const at = options.backfillAt ?? queryAt;
      backfillRecords.push(backfill(world, targetId, at));
    }
  }

  const query = world.device.query({ station: options.station ?? null, at: queryAt });
  const stations = Object.fromEntries([...world.stations.entries()].map(([id, s]) => [id, s.snapshot()]));
  const invalidCodes = query.invalid.map((i) => i.code);

  return {
    tool: TOOL_NAME,
    schemaVersion: SCHEMA_VERSION,
    scenario: {
      name: scenario.name,
      source: scenario.source,
      deviceId: scenario.deviceId,
      deviceModel: scenario.deviceModel,
      energy: scenario.energy,
      reserve: scenario.reserve,
      costPerPiece: scenario.costPerPiece,
      windows: scenario.windows,
      primaryVersion: scenario.primaryVersion,
      planVersions: scenario.plans.map((p) => p.version),
      controls: Object.keys(scenario.controls),
    },
    control,
    faults,
    truncated: stoppedAt != null ? { until, skippedFrom: stoppedAt } : null,
    trace,
    query,
    stations,
    handoffs: world.handoffs,
    backfill: backfillRecords,
    summary: {
      at: queryAt,
      finalEnergy: query.energy.remaining,
      reserve: query.energy.reserve,
      activeVersion: query.active?.version ?? null,
      activations: world.device.activations.map((a) => ({ version: a.version, at: a.at })),
      samples: world.device.samples.map((s) => ({ id: s.id, at: s.at, version: s.version })),
      invalidCount: query.invalid.length,
      invalidCodes: [...new Set(invalidCodes)],
      submittableVersions: query.submittable.map((c) => c.version),
      authority: Object.fromEntries([...world.device.plans.values()].map((p) => [p.version, p.owner])),
      backfilledSamples: backfillRecords.map((r) => ({ station: r.station, at: r.at, versions: r.items.map((i) => i.version) })),
    },
  };
}

/** 一次性跑主脚本与全部命名控制脚本，便于“实际演练”总览。 */
export function runAllDrills(inputScenario, options = {}) {
  const scenario = asScenario(inputScenario);
  const controls = ['events', ...Object.keys(scenario.controls)];
  const runs = {};
  for (const control of controls) {
    runs[control] = runDrill(scenario, { ...options, control });
  }
  return {
    tool: TOOL_NAME,
    scenario: { name: scenario.name, source: scenario.source, deviceId: scenario.deviceId },
    controls,
    runs,
  };
}

// 面向外部脚本/测试的语义化别名。
export const runScenario = runDrill;
export const simulateDrill = runDrill;
export const queryDevice = (scenario, options = {}) => runDrill(scenario, { ...options, backfill: false }).query;
