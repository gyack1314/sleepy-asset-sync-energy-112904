import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CODE,
  createWorld,
  loadScenario,
  loadDeviceDirectory,
  normalizeScenario,
  processEvent,
  runDrill,
  runAllDrills,
  stationOf,
  transferCheck,
  windowAt,
} from './index.mjs';

const repoRoot = fileURLToPath(new URL('./', import.meta.url));
const canonicalPath = new URL('./inputs/sleep.json', import.meta.url);
const cliPath = new URL('./sync-tool.mjs', import.meta.url);

async function canonical() {
  return loadScenario(canonicalPath);
}

// ---------------------------------------------------------------------------
// 时间 / 窗口 / 能源基础规则
// ---------------------------------------------------------------------------

test('窗口为左闭右开，设备时间是唯一裁决坐标', () => {
  const windows = [[2, 4], [8, 11], [14, 16]];
  assert.deepEqual(windowAt(windows, 2), [2, 4]);
  assert.deepEqual(windowAt(windows, 3.5), [2, 4]);
  assert.equal(windowAt(windows, 4), null); // 左闭右开：4 不属于 [2,4)
  assert.equal(windowAt(windows, 11), null); // 11 不属于 [8,11)
  assert.deepEqual(windowAt(windows, 10), [8, 11]);
  assert.equal(windowAt(windows, 16), null);
  assert.equal(windowAt(windows, 0), null);
});

test('能源保留闸门：传输后必须仍 >= reserve', () => {
  assert.equal(transferCheck(7, 4, 2).legal, true);   // 交接后续传缺片：7-2=5 >= 4
  assert.equal(transferCheck(7, 4, 4).legal, false); // 交接后重发整包：7-4=3 < 4
  assert.equal(transferCheck(5, 4, 2).legal, false);  // 首片都会击穿预留
  assert.equal(transferCheck(4, 3, 1).legal, true);  // 付费后恰好等于预留仍合法（4-1=3）
  assert.equal(transferCheck(3, 3, 1).legal, false); // 付费后低于预留则非法（3-1=2 < 3）
});

test('归一化拒绝非法窗口与缺失期限', () => {
  assert.throws(() => normalizeScenario({ energy: 1, reserve: 0, windows: [[3, 2]], plan: { version: 1, pieces: ['a'], deadline: 9 } }), /start < end/);
  assert.throws(() => normalizeScenario({ energy: 1, reserve: 0, windows: [[1, 2]], plan: { version: 1, pieces: [] } }), /至少需要一个分片/);
  assert.throws(() => normalizeScenario({ energy: 1, reserve: 0, windows: [[1, 2]], plan: { version: 1, pieces: ['a'] } }), /deadline/);
  assert.throws(() => normalizeScenario('nope'), /JSON 资料应为对象/);
});

// ---------------------------------------------------------------------------
// 内置 sleep.json 主脚本：同步 + 交接 + 采样归因 + 能源拦截
// ---------------------------------------------------------------------------

test('canonical 主演练：S 发前半、T 续缺片、v2 在期限内由设备激活', async () => {
  const scenario = await canonical();
  const run = runDrill(scenario, { backfill: true });

  // 逐事件结果
  const byType = Object.fromEntries(run.trace.map((r) => [`${r.type}#${r.index}`, r]));
  assert.equal(run.trace.length, 8);
  assert.equal(run.trace[1].type, 'prepare');
  assert.equal(run.trace[1].code, CODE.STORED);
  assert.equal(run.trace[1].energyRemaining, 7); // 9 - period(2)
  assert.equal(run.trace[1].sender, 'S');

  assert.equal(run.trace[2].type, 'handoff');
  assert.equal(run.trace[2].code, CODE.HANDOFF);
  assert.deepEqual(run.trace[2].transfers, [{ version: '2', from: 'S', to: 'T', at: 4 }]);

  assert.equal(run.trace[4].type, 'prepare');
  assert.equal(run.trace[4].code, CODE.STORED);
  assert.equal(run.trace[4].energyRemaining, 5); // 7 - mode(2)
  assert.equal(run.trace[4].sender, 'T');

  // 采样 @9 发生在 v2 激活 @10 之前，必须按 activeBefore=1 解释
  assert.equal(run.trace[5].type, 'sample');
  assert.equal(run.trace[5].sample.version, '1');

  // active 是设备反馈：同版两片核实通过后才改生效版本
  assert.equal(run.trace[6].type, 'active');
  assert.equal(run.trace[6].code, CODE.ACTIVATED);
  assert.equal(run.trace[6].activeVersion, '2');
  assert.equal(run.trace[6].activation.verifiedSameVersion, true);

  // 窗口尾的重复 period 传输会把电量打到 reserve 之下，设备拒绝
  assert.equal(run.trace[7].type, 'prepare');
  assert.equal(run.trace[7].ok, false);
  assert.equal(run.trace[7].code, CODE.ENERGY_RESERVE);

  // 汇总状态
  assert.equal(run.summary.finalEnergy, 5);
  assert.equal(run.summary.activeVersion, '2');
  assert.deepEqual(run.summary.activations, [{ version: '2', at: 10 }]);
  assert.deepEqual(run.summary.samples, [{ id: 1, at: 9, version: '1' }]);
  assert.deepEqual(run.summary.invalidCodes, [CODE.ENERGY_RESERVE]);
  assert.deepEqual(run.summary.authority, { '2': 'T' });

  // 已在期限内激活的计划，在更晚时刻查询不应被标成过期
  const activeDesc = run.query.configurations[0];
  assert.equal(activeDesc.state, 'active');
  assert.equal(activeDesc.deadlinePassed, false);
  assert.equal(activeDesc.deadlineMet, true);
  assert.equal(activeDesc.activatedAt, 10);

  // 自动补报：采样 #1 以 v1 解释上报给当前连接的 T
  assert.equal(run.backfill.length, 1);
  assert.equal(run.backfill[0].station, 'T');
  assert.deepEqual(run.backfill[0].items.map((i) => i.version), ['1']);
  assert.equal(run.stations.T.received[0].items[0].version, '1');
});

test('canonical 交接点 t=4 的设备侧查询：只缺 mode、T 持权、整包非法而增量合法', async () => {
  const scenario = await canonical();
  const run = runDrill(scenario, { until: 4, station: 'T', backfill: false });
  const q = run.query;

  assert.equal(q.at, 4);
  assert.equal(q.energy.remaining, 7);
  assert.equal(q.active.version, '1'); // v2 尚未生效
  assert.equal(q.submittable.length, 1);

  const c = q.submittable[0];
  assert.equal(c.version, '2');
  assert.equal(c.owner, 'T'); // handoff 已转移提交权
  assert.equal(c.authority.holdsCommitRight, true); // 查询视角 T
  assert.deepEqual(c.missing, ['mode']);
  assert.equal(c.pieces[0].stored, true); // period 已由 S 存入
  assert.equal(c.pieces[1].stored, false);
  assert.equal(c.energy.perPiece.legal, true); // 续 mode：7-2=5 >= 4
  assert.equal(c.energy.wholePackage.legal, false); // 重发整包：7-4=3 < 4
  assert.equal(c.transport, 'incremental-pieces');
  assert.match(c.transportReason, /只续传真正缺失的 mode/);
  assert.deepEqual(c.nextWindow, [8, 11]); // t=4 在窗口外，下一个设备窗口

  // 以 S 视角查询：S 已不持权
  const asS = runDrill(scenario, { until: 4, station: 'S', backfill: false });
  assert.equal(asS.query.configurations[0].authority.holdsCommitRight, false);
});

test('canonical t=8 续片完成后：同版齐全、待设备组装', async () => {
  const scenario = await canonical();
  const run = runDrill(scenario, { until: 8, backfill: false });
  const c = run.query.submittable[0];
  assert.equal(c.complete, true);
  assert.equal(c.sameVersion, true);
  assert.equal(c.transport, 'ready-to-activate');
  assert.deepEqual(c.currentWindow, [8, 11]);
});

// ---------------------------------------------------------------------------
// controls.noAck：确认丢失 + 晚重连 + 期限已过 + 未交接
// ---------------------------------------------------------------------------

test('noAck 控件：确认丢失不改变设备事实；t=14 时 v2 过期，T 无提交权', async () => {
  const scenario = await canonical();
  const run = runDrill(scenario, { control: 'noAck', backfill: false });

  assert.equal(run.faults.suppressAck, true);
  const prepare = run.trace[1];
  assert.equal(prepare.code, CODE.STORED); // 设备确实收到并存了 period
  assert.equal(prepare.ack.status, 'lost'); // 但网点没收到确认
  assert.equal(run.stations.S.outbox.some((q) => q.kind === 'ack-pending'), true);

  assert.equal(run.summary.finalEnergy, 7); // 只收了 period 一片
  assert.equal(run.summary.activeVersion, '1'); // v2 绝不能悄悄生效
  assert.deepEqual(run.summary.authority, { '2': 'S' }); // 脚本里没有 handoff
  assert.deepEqual(run.summary.invalidCodes, [CODE.PLAN_EXPIRED]);
  assert.equal(run.query.submittable.length, 0);

  const withT = runDrill(scenario, { control: 'noAck', until: 14, station: 'T', backfill: false });
  const c = withT.query.configurations[0];
  assert.equal(c.state, 'expired');
  assert.equal(c.owner, 'S');
  assert.equal(c.authority.holdsCommitRight, false); // reconnect 不等于授权
  assert.deepEqual(c.missing, ['mode']); // 设备真正缺的片
});

// ---------------------------------------------------------------------------
// controls.lateFragment：超期迟到分片 + 迟到 active 必须被拒
// ---------------------------------------------------------------------------

test('lateFragment 控件：t=14/15 的迟到分片与 active 均不能让 v2 生效', async () => {
  const scenario = await canonical();
  const run = runDrill(scenario, { control: 'lateFragment', backfill: false });

  const prepare = run.trace[0];
  assert.equal(prepare.code, CODE.FRAGMENT_AFTER_DEADLINE);
  assert.equal(prepare.outcome, CODE.STORED_LATE);

  const active = run.trace[1];
  assert.equal(active.ok, false);
  assert.equal(active.code, CODE.ACTIVE_EXPIRED);

  assert.equal(run.summary.activeVersion, '1'); // 仍是 activeBefore=1
  assert.deepEqual(run.summary.activations, []);
  assert.deepEqual(run.summary.invalidCodes, [
    CODE.PLAN_EXPIRED,
    CODE.FRAGMENT_AFTER_DEADLINE,
    CODE.ACTIVE_EXPIRED,
    CODE.MISSING_PIECES,
  ]);
  assert.equal(run.query.submittable.length, 0);
  // 迟到的 mode 被隔离标记为 late
  const modePiece = run.query.configurations[0].pieces.find((p) => p.name === 'mode');
  assert.equal(modePiece.late, true);
});

test('runAllDrills 覆盖 events 与全部 controls', async () => {
  const scenario = await canonical();
  const all = runAllDrills(scenario);
  assert.deepEqual(all.controls, ['events', 'noAck', 'lateFragment']);
  assert.equal(all.runs.events.summary.activeVersion, '2');
  assert.equal(all.runs.noAck.summary.activeVersion, '1');
  assert.equal(all.runs.lateFragment.summary.activeVersion, '1');
});

// ---------------------------------------------------------------------------
// 合成设备场景文件
// ---------------------------------------------------------------------------

test('可加载 scenarios 目录下新合成设备并完成同步/补报/接手演练', async () => {
  const devices = await loadDeviceDirectory(new URL('./scenarios/', import.meta.url).pathname);
  assert.equal(devices.length, 2);
  const byId = Object.fromEntries(devices.map((d) => [d.deviceId, d]));
  assert.ok(byId['TAG-NEW-01']);
  assert.ok(byId['TAG-LOW-02']);

  const handoff = runDrill(byId['TAG-NEW-01']);
  assert.equal(handoff.summary.activeVersion, '3');
  assert.equal(handoff.summary.finalEnergy, 3); // 6 - 3 片 * 1，恰好等于 reserve
  assert.deepEqual(handoff.summary.samples, [
    { id: 1, at: 6, version: '2' }, // 激活前采样 -> 旧版 v2(activeBefore)
    { id: 2, at: 13, version: '3' }, // 激活后采样 -> 新版 v3
  ]);
  // 脚本内 report@14 完成补报，报告按实际生效版本携带两条采样
  assert.equal(handoff.query.reports.length, 1);
  assert.equal(handoff.query.reports[0].station, 'B');
  assert.deepEqual(handoff.query.reports[0].items.map((i) => [i.at, i.version]), [[6, '2'], [13, '3']]);

  const queue = runDrill(byId['TAG-NEW-01'], { control: 'expiredQueue', backfill: false });
  assert.equal(queue.summary.activeVersion, '2');
  assert.ok(queue.summary.invalidCodes.includes(CODE.ACTIVE_EXPIRED));
  const dispatch = queue.trace.find((r) => r.type === 'dispatch');
  assert.equal(dispatch.dispatchResults[0].queueId.startsWith('q-A-'), true);

  const low = runDrill(byId['TAG-LOW-02']);
  assert.equal(low.summary.activeVersion, '7');
  assert.equal(low.summary.finalEnergy, 3); // 7 - period(2) - mode(2) = 3 = reserve
  assert.deepEqual(low.summary.samples, [{ id: 1, at: 11, version: '6' }]); // 同刻 sample 先于 active
  assert.equal(low.query.reports[0].items[0].version, '6');

  const trap = runDrill(byId['TAG-LOW-02'], { control: 'resendWhole', backfill: false });
  assert.equal(trap.trace[4].code, CODE.ENERGY_RESERVE); // T 重发整包被能源预留拦截
  assert.equal(trap.summary.finalEnergy, 5); // 只扣了 S 的 period
  const c = trap.query.submittable[0];
  assert.deepEqual(c.missing, ['mode']); // 仍只缺真正的 mode
  assert.equal(c.transport, 'incremental-pieces');
});

// ---------------------------------------------------------------------------
// 引擎边界规则（内联合成场景）
// ---------------------------------------------------------------------------

test('即使分片齐全，超过期限的 active 也拒绝生效', () => {
  const run = runDrill({
    energy: 10, reserve: 0, costPerPiece: 1,
    windows: [[0, 2], [10, 12]],
    plan: { version: 1, pieces: ['a', 'b'], deadline: 5, station: 'S', activeBefore: 9 },
    events: [['wake', 0], ['prepare', 'a', 0], ['prepare', 'b', 1], ['active', 1, 11]],
  }, { backfill: false });
  assert.equal(run.trace[3].code, CODE.ACTIVE_EXPIRED);
  assert.equal(run.summary.activeVersion, '9');
  assert.deepEqual(run.summary.activations, []);
});

test('能源预留不足时第一片也不接收、不扣费', () => {
  const run = runDrill({
    energy: 5, reserve: 4, costPerPiece: 2,
    windows: [[0, 2]],
    plan: { version: 1, pieces: ['a'], deadline: 10, station: 'S' },
    events: [['prepare', 'a', 0]],
  }, { backfill: false });
  assert.equal(run.trace[0].ok, false);
  assert.equal(run.trace[0].code, CODE.ENERGY_RESERVE);
  assert.equal(run.summary.finalEnergy, 5);
  assert.equal(run.query.invalid[0].code, CODE.ENERGY_RESERVE);
});

test('不同版本标签的字段不能一起启用（设备同版核实）', () => {
  const run = runDrill({
    energy: 10, reserve: 0, costPerPiece: 1,
    windows: [[0, 2]],
    plan: { version: 3, pieces: ['p1', 'p2'], deadline: 10, station: 'S', activeBefore: 1 },
    events: [
      { type: 'prepare', version: 3, piece: 'p1', t: 1, tagVersion: '2' },
      { type: 'prepare', version: 3, piece: 'p2', t: 1 },
      ['active', 3, 1],
    ],
  }, { backfill: false });
  assert.equal(run.trace[2].code, CODE.VERSION_MISMATCH);
  assert.equal(run.summary.activeVersion, '1');
  assert.ok(run.summary.invalidCodes.includes(CODE.VERSION_MISMATCH));
});

test('网点墙钟再偏离也不能替代设备窗口或提交权', () => {
  const scenario = normalizeScenario({
    energy: 9, reserve: 4, costPerPiece: 2,
    windows: [[2, 4], [8, 11], [14, 16]],
    plan: { version: 2, pieces: ['period', 'mode'], deadline: 11, station: 'S', activeBefore: 1 },
    events: [],
  });
  const world = createWorld(scenario);
  const t = stationOf(world, 'T');
  t.wallClock = '2026-12-02T23:59:00+08:00'; // 网点墙钟与设备时间完全无关
  processEvent(world, ['reconnect', 'T', 14]);
  const q = world.device.query({ at: 14, station: 'T' });
  assert.deepEqual(q.device.currentWindow, [14, 16]);
  assert.equal(q.configurations[0].owner, 'S'); // 没有 handoff
  assert.equal(q.configurations[0].authority.holdsCommitRight, false);
  assert.ok(q.invalid.some((i) => i.code === CODE.PLAN_EXPIRED));
});

test('commit 事件先核验提交权：非权利人被拒，交接后的权利人可驱动设备激活', () => {
  const base = {
    energy: 10, reserve: 0, costPerPiece: 1,
    windows: [[0, 2], [8, 11]],
    plan: { version: 2, pieces: ['period', 'mode'], deadline: 11, station: 'S', activeBefore: 1 },
  };
  const denied = runDrill({
    ...base,
    events: [['prepare', 'period', 0], ['prepare', 'mode', 1], ['commit', 'T', 2, 2]],
  }, { backfill: false });
  assert.equal(denied.trace[2].code, CODE.NOT_AUTHORITATIVE); // T 未经 handoff
  assert.equal(denied.summary.activeVersion, '1');
  assert.ok(denied.summary.invalidCodes.includes(CODE.NOT_AUTHORITATIVE));

  const granted = runDrill({
    ...base,
    events: [
      ['prepare', 'period', 0],
      ['handoff', 'S', 'T', 2],
      ['reconnect', 'T', 8],
      ['prepare', 'mode', 8],
      ['commit', 'T', 2, 10],
    ],
  }, { backfill: false });
  assert.equal(granted.trace[4].type, 'commit');
  assert.equal(granted.trace[4].code, CODE.ACTIVATED); // 权限通过后走设备同版组装
  assert.equal(granted.summary.activeVersion, '2');
  assert.deepEqual(granted.summary.authority, { '2': 'T' });
});

test('多计划场景下列出所有仍可提交的配置', () => {
  const run = runDrill({
    energy: 20, reserve: 2, costPerPiece: 1,
    windows: [[0, 100]],
    plans: [
      { version: '10', pieces: ['period'], deadline: 50, station: 'S' },
      { version: '11', pieces: ['period', 'mode'], deadline: 60, station: 'T' },
    ],
    events: [],
  }, { backfill: false });
  assert.deepEqual(run.summary.planVersions ?? run.scenario.planVersions, ['10', '11']);
  assert.deepEqual(run.summary.submittableVersions.sort(), ['10', '11']);
});

// ---------------------------------------------------------------------------
// CLI 黑盒：新合成设备可通过命令行加载与查询
// ---------------------------------------------------------------------------

function runCli(args) {
  return spawnSync(process.execPath, [cliPath.pathname, ...args], {
    cwd: repoRoot.pathname,
    encoding: 'utf8',
  });
}

test('CLI: query lateFragment --kind invalid 输出设备侧失效项 JSON', () => {
  const got = runCli(['query', 'inputs/sleep.json', '--control', 'lateFragment', '--at', '15', '--kind', 'invalid']);
  assert.equal(got.status, 0, got.stderr);
  const out = JSON.parse(got.stdout);
  assert.equal(out.view, 'invalid');
  const codes = out.invalid.map((i) => i.code);
  assert.ok(codes.includes(CODE.ACTIVE_EXPIRED));
  assert.ok(codes.includes(CODE.PLAN_EXPIRED));
});

test('CLI: query --at 4 --kind submittable 给出交接决策数据', () => {
  const got = runCli(['query', 'inputs/sleep.json', '--at', '4', '--kind', 'submittable', '--station', 'T']);
  assert.equal(got.status, 0, got.stderr);
  const out = JSON.parse(got.stdout);
  assert.equal(out.submittable.length, 1);
  assert.equal(out.submittable[0].owner, 'T');
  assert.equal(out.submittable[0].authority.holdsCommitRight, true);
  assert.equal(out.submittable[0].energy.wholePackage.legal, false);
});

test('CLI: drill --control all 输出三段演练报告', () => {
  const got = runCli(['drill', 'inputs/sleep.json', '--control', 'all']);
  assert.equal(got.status, 0, got.stderr);
  const out = JSON.parse(got.stdout);
  assert.deepEqual(out.controls, ['events', 'noAck', 'lateFragment']);
  assert.equal(out.runs.events.summary.activeVersion, '2');
  assert.equal(out.runs.noAck.summary.activeVersion, '1');
  assert.equal(out.runs.lateFragment.summary.activeVersion, '1');
});

test('CLI: load scenarios 加载两台合成设备；backfill 命令可运行', async () => {
  const loaded = runCli(['load', 'scenarios']);
  assert.equal(loaded.status, 0, loaded.stderr);
  const summary = JSON.parse(loaded.stdout);
  assert.equal(summary.count, 2);

  const bf = runCli(['backfill', 'inputs/sleep.json', '--station', 'T']);
  assert.equal(bf.status, 0, bf.stderr);
  const out = JSON.parse(bf.stdout);
  assert.equal(out.backfill.length, 1); // sleep.json 无脚本 report，由演练后置补报完成
  assert.equal(out.backfill[0].station, 'T');
  assert.deepEqual(out.backfill[0].items.map((i) => i.version), ['1']);
  assert.equal(out.reports.length, 1);
});

test('CLI: demo 文本演练退出码为 0 且包含关键结论', () => {
  const got = runCli(['demo']);
  assert.equal(got.status, 0, got.stderr);
  assert.match(got.stdout, /v2 自 t=10 起生效/);
  assert.match(got.stdout, /energy-reserve/);
  assert.match(got.stdout, /TAG-NEW-01/);
  assert.match(got.stdout, /采样#1\(t=6,生效v2\).*采样#2\(t=13,生效v3\)/);
});

test('CLI: 场景路径作为首个参数时等价于 drill', () => {
  const got = runCli(['inputs/sleep.json']);
  assert.equal(got.status, 0, got.stderr);
  const out = JSON.parse(got.stdout);
  assert.equal(out.control, 'events');
  assert.equal(out.summary.activeVersion, '2');
});

test('CLI: 未知命令与坏场景以非零退出并给出中文错误', () => {
  const bad = runCli(['frobnicate']);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /未知命令/);

  const missing = runCli(['query', 'inputs/does-not-exist.json']);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /找不到场景资料/);
});

test('内置资料文件保持原样且可被检查入口读取', async () => {
  const raw = await readFile(canonicalPath, 'utf8');
  const parsed = JSON.parse(raw);
  assert.equal(parsed.energy, 9);
  assert.equal(parsed.plan.version, 2);
});
