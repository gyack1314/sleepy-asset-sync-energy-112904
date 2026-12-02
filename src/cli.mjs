#!/usr/bin/env node
// 本地低功耗设备 + 两个网点（送货站 S / 接收站 T）同步工具的命令行入口。
// 零外部依赖，Node.js 22。所有输出为确定性 JSON（默认）或中文演练文本（--text / demo）。

import { readdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, join, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadScenario,
  loadDeviceDirectory,
  runDrill,
  runAllDrills,
} from './sleep-sync.mjs';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const BUNDLED_SCENARIO = join(REPO_ROOT, 'inputs', 'sleep.json');
const SCENARIO_DIR = join(REPO_ROOT, 'scenarios');

const HELP = `
器材周转站 · 低功耗标签休眠同步工具（Node.js 22，无外部依赖）

用法:
  node sync-tool.mjs <命令> [参数] [选项]

命令:
  load <资料路径或目录>          加载新合成设备的窗口与配置（.json；目录则逐个加载）
  drill <场景文件> [选项]        回放场景 events（默认）或 controls 命名脚本，输出完整演练报告 JSON
  query <场景文件> [选项]         从设备侧查询：失效项 / 剩余电量 / 仍可提交的配置
  backfill <场景文件> [选项]      演练补报：把设备缓冲采样按实际生效版本上报给网点
  demo [场景文件] [--json]        一键实际演练：主同步 + 交接 + 补报 + noAck/lateFragment 故障 + 合成设备
  help                           显示本帮助

drill / query / backfill 选项:
  --control <名称|all|events>     选择脚本：events（默认）或 controls 中的命名脚本（如 noAck、lateFragment）
  --at <设备时间 t>              只回放 t 之前（含同刻按序）的事件，并在该时刻查询设备
  --station <网点 id>            查询/补报的网点视角（如 T）；不转移提交权
  --kind <all|invalid|energy|submittable|windows|active|samples>
                                 query 专用：只输出某一类设备侧查询
  --text                         drill 输出中文可读演练轨迹（默认 JSON）
  --no-backfill                  drill 结束后不自动执行补报

时间语义: 事件时间戳与 windows 同为“设备报告时间”，窗口左闭右开 [start,end)；
         网点墙钟不参与任何窗口/期限/电量判定。

示例:
  node sync-tool.mjs demo
  node sync-tool.mjs drill inputs/sleep.json --control all
  node sync-tool.mjs query inputs/sleep.json --control lateFragment --at 15 --kind invalid
  node sync-tool.mjs query inputs/sleep.json --at 4 --kind submittable
  node sync-tool.mjs backfill scenarios/synthetic-handoff.json --station B
  node sync-tool.mjs load scenarios
`.trim();

function parseFlags(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

async function resolveScenarioPath(input) {
  if (!input) return BUNDLED_SCENARIO;
  const candidates = [];
  if (isAbsolute(input)) candidates.push(input);
  candidates.push(resolve(process.cwd(), input));
  candidates.push(join(REPO_ROOT, input));
  candidates.push(join(REPO_ROOT, 'inputs', input));
  candidates.push(join(REPO_ROOT, 'inputs', `${input}.json`));
  candidates.push(join(REPO_ROOT, 'scenarios', input));
  candidates.push(join(REPO_ROOT, 'scenarios', `${input}.json`));
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      const info = await stat(candidate);
      if (info.isFile()) return candidate;
    }
  }
  throw new Error(`找不到场景资料：${input}（已尝试 ${candidates.join('、')}）`);
}

function scenarioSummary(s) {
  return {
    name: s.name,
    source: s.source,
    deviceId: s.deviceId,
    deviceModel: s.deviceModel,
    energy: s.energy,
    reserve: s.reserve,
    costPerPiece: s.costPerPiece,
    costPerSample: s.costPerSample,
    windows: s.windows,
    nextSampleAt: s.nextSampleAt,
    plans: s.plans.map((p) => ({
      version: p.version,
      label: p.label,
      pieces: p.pieces.map((x) => x.name),
      deadline: p.deadline,
      station: p.station,
      activeBefore: p.activeBefore,
    })),
    eventCount: s.events.length,
    controls: Object.keys(s.controls),
  };
}

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

const SYMBOLS = { true: '✓', false: '✗' };

function formatTraceLine(r) {
  const mark = r.ok ? SYMBOLS.true : SYMBOLS.false;
  const t = r.t == null ? '--' : String(r.t).padStart(3);
  const parts = [`[t=${t}] ${mark} ${r.type}`];
  if (r.code && r.code !== 'ok') parts.push(`<${r.code}>`);
  if (r.message) parts.push(r.message);
  const extras = [];
  if (r.energyRemaining != null) extras.push(`电量=${r.energyRemaining}`);
  if (r.activeVersion != null) extras.push(`生效版本=v${r.activeVersion}`);
  if (r.sender) extras.push(`发送方=${r.sender}`);
  if (r.window) extras.push(`窗口=[${r.window[0]},${r.window[1]})`);
  if (extras.length) parts.push(`（${extras.join('，')}）`);
  return parts.join(' ');
}

export function formatRunText(run, { title } = {}) {
  const lines = [];
  const sc = run.scenario;
  lines.push('');
  lines.push(`━━━ 演练：${title ?? `${sc.deviceId} / ${sc.name}`}  脚本=${run.control}${run.faults?.suppressAck ? '  故障=noAck(确认丢失)' : ''} ━━━`);
  lines.push(`设备电量 ${sc.energy}，采样预留 reserve=${sc.reserve}，每片成本=${sc.costPerPiece}；窗口 ${sc.windows.map((w) => `[${w[0]},${w[1]})`).join(' ')}`);
  for (const r of run.trace) lines.push('  ' + formatTraceLine(r));

  const q = run.query;
  lines.push('  ── 设备侧查询 ──');
  lines.push(`  剩余电量: ${q.energy.remaining}（预留 ${q.energy.reserve}，配置可用余量 ${q.energy.headroom}，还能收 ${q.energy.maxPieceTransfers} 片）`);
  lines.push(`  当前生效配置: ${q.active ? `v${q.active.version}${q.active.since != null ? `（t=${q.active.since} 起）` : '（脚本前已生效）'}` : '无'}`);
  if (q.device.nextSampleAt != null) lines.push(`  下一次采样: t=${q.device.nextSampleAt}`);
  if (q.invalid.length) {
    lines.push(`  失效项 (${q.invalid.length}):`);
    for (const i of q.invalid) lines.push(`    ✗ [#${i.id} t=${i.at ?? '?'}] ${i.code}${i.target ? `（目标 ${i.target}）` : ''} — ${i.message}`);
  } else {
    lines.push('  失效项: 无');
  }
  if (q.submittable.length) {
    lines.push(`  仍可提交的配置 (${q.submittable.length}):`);
    for (const c of q.submittable) {
      lines.push(`    • v${c.version} 权利人=${c.owner} 缺片=[${c.missing.join(',') || '无'}] 传输方式=${c.transport}；${c.transportReason}`);
    }
  } else {
    lines.push('  仍可提交的配置: 无（在途计划均已生效或已过期限）');
  }
  for (const c of q.configurations) {
    if (c.state !== 'active' && !c.submittable) {
      lines.push(`    · v${c.version} 状态=${c.state} 权利人=${c.owner} 缺片=[${c.missing.join(',') || '无'}] ${c.transportReason}`);
    }
  }
  const reports = run.query.reports ?? [];
  if (reports.length) {
    lines.push('  ── 补报（采样按实际生效版本解释）──');
    for (const b of reports) {
      const win = b.window ? `（窗口[${b.window[0]},${b.window[1]})）` : '';
      lines.push(`  → 上报网点 ${b.station} @t=${b.at}${win}：${b.items.map((i) => `采样#${i.id}(t=${i.at},生效v${i.version})`).join('、') || '无待报采样'}`);
    }
  }
  const s = run.summary;
  lines.push(`  小结: 最终电量=${s.finalEnergy}；生效版本=v${s.activeVersion ?? '?'}；采样版本=[${s.samples.map((x) => `#${x.id}:v${x.version}`).join(', ')}]；失效码=[${s.invalidCodes.join(',') || '无'}]；提交权=${JSON.stringify(s.authority)}`);
  return lines.join('\n');
}

function formatAllText(all) {
  const out = [formatRunText(all.runs.events, { title: '主脚本：同步 + 交接 + 采样 + 生效' })];
  for (const name of all.controls.filter((c) => c !== 'events')) {
    out.push(formatRunText(all.runs[name], { title: `故障演练控件：${name}` }));
  }
  return out.join('\n');
}

async function cmdLoad(positional) {
  const target = positional[0] ?? SCENARIO_DIR;
  let path = target;
  if (!existsSync(path)) path = await resolveScenarioPath(target);
  const info = await stat(path);
  if (info.isDirectory()) {
    const devices = await loadDeviceDirectory(path);
    printJson({ directory: path, count: devices.length, devices: devices.map(scenarioSummary) });
  } else {
    const scenario = await loadScenario(path);
    printJson({ file: path, device: scenarioSummary(scenario) });
  }
}

async function cmdDrill(positional, flags) {
  const path = await resolveScenarioPath(positional[0]);
  const scenario = await loadScenario(path);
  const control = flags.control ?? 'events';
  const common = {
    until: flags.at != null ? Number(flags.at) : null,
    station: flags.station ?? null,
    backfill: flags['no-backfill'] ? false : true,
  };
  if (control === 'all') {
    const all = runAllDrills(scenario, common);
    if (flags.text) process.stdout.write(`${formatAllText(all)}\n`);
    else printJson(all);
    return;
  }
  const run = runDrill(scenario, { ...common, control });
  if (flags.text) process.stdout.write(`${formatRunText(run)}\n`);
  else printJson(run);
}

async function cmdQuery(positional, flags) {
  const path = await resolveScenarioPath(positional[0]);
  const scenario = await loadScenario(path);
  const run = runDrill(scenario, {
    control: flags.control ?? 'events',
    until: flags.at != null ? Number(flags.at) : null,
    station: flags.station ?? null,
    backfill: false,
  });
  const q = run.query;
  const kind = flags.kind ?? 'all';
  const views = {
    all: q,
    invalid: { at: q.at, invalid: q.invalid },
    energy: { at: q.at, energy: q.energy },
    submittable: { at: q.at, station: flags.station ?? null, submittable: q.submittable, configurations: q.configurations },
    windows: { at: q.at, windows: q.device.windows, currentWindow: q.device.currentWindow, windowPlacement: q.device.windowPlacement, nextSampleAt: q.device.nextSampleAt, wakeReports: q.device.wakeReports },
    active: { at: q.at, active: q.active },
    samples: { at: q.at, samples: q.samples, reports: q.reports },
    configurations: { at: q.at, configurations: q.configurations },
  };
  if (!views[kind]) throw new Error(`未知 --kind：${kind}（可选 ${Object.keys(views).join('、')}）`);
  printJson({ scenario: run.scenario.deviceId, control: run.control, view: kind, ...views[kind] });
}

async function cmdBackfill(positional, flags) {
  const path = await resolveScenarioPath(positional[0]);
  const scenario = await loadScenario(path);
  const at = flags.at != null ? Number(flags.at) : null;
  const run = runDrill(scenario, {
    control: flags.control ?? 'events',
    until: at,
    station: flags.station ?? null,
    backfill: true,
    backfillAt: at ?? undefined,
  });
  printJson({
    scenario: run.scenario.deviceId,
    control: run.control,
    backfill: run.backfill,
    samples: run.query.samples,
    reports: run.query.reports,
    stations: Object.fromEntries(Object.entries(run.stations).map(([id, s]) => [id, { received: s.received, outbox: s.outbox }])),
  });
}

async function cmdDemo(positional, flags) {
  const json = Boolean(flags.json);
  const canonicalPath = await resolveScenarioPath(positional[0] ?? BUNDLED_SCENARIO);
  const canonical = await loadScenario(canonicalPath);
  const all = runAllDrills(canonical);

  const synthetic = [];
  let syntheticDirExists = existsSync(SCENARIO_DIR);
  if (syntheticDirExists) {
    const files = (await readdir(SCENARIO_DIR)).filter((f) => f.endsWith('.json')).sort();
    for (const file of files) {
      const sc = await loadScenario(join(SCENARIO_DIR, file));
      synthetic.push({ file, run: runDrill(sc, { backfill: true }), title: `新合成设备演练 ${sc.deviceId}（${file}）` });
    }
  }

  if (json) {
    printJson({ canonical: all, synthetic: synthetic.map((s) => ({ file: s.file, report: s.run })) });
    return;
  }

  process.stdout.write(formatAllText(all));
  for (const item of synthetic) {
    process.stdout.write(`\n${formatRunText(item.run, { title: item.title ?? `新合成设备演练：${item.file}` })}\n`);
  }
  if (!synthetic.length) {
    process.stdout.write(`\n（未发现 ${SCENARIO_DIR} 下的合成设备资料；可用 \`node sync-tool.mjs load <目录>\` 加载新设备）\n`);
  }
  process.stdout.write('\n演练完成：同步（分片+同版核实+能源保留）、补报（按生效版本归因）、交接（仅续传缺片+提交权核对）与两类超期故障均已实际回放。\n');
}

export async function main(argv = process.argv.slice(2)) {
  const { positional, flags } = parseFlags(argv);
  const command = positional[0] ?? 'help';
  const args = positional.slice(1);
  switch (command) {
    case 'help':
    case '--help':
    case '-h':
    case 'usage':
      process.stdout.write(`${HELP}\n`);
      return 0;
    case 'load':
      await cmdLoad(args);
      return 0;
    case 'drill':
    case 'sync':
    case 'run':
      await cmdDrill(args, flags);
      return 0;
    case 'query':
    case 'device':
    case 'status':
      await cmdQuery(args, flags);
      return 0;
    case 'backfill':
    case 'report':
      await cmdBackfill(args, flags);
      return 0;
    case 'demo':
      await cmdDemo(args, flags);
      return 0;
    default: {
      // 宽容约定：第一个位置参数是场景资料路径时，等价于 `drill <path>`。
      try {
        await resolveScenarioPath(command);
      } catch {
        throw new Error(`未知命令「${command}」。运行 node sync-tool.mjs help 查看用法；或直接传入场景文件路径进行演练。`);
      }
      await cmdDrill([command, ...args], flags);
      return 0;
    }
  }
}

// 直接作为脚本运行时执行（被 root sync-tool.mjs 包装导入时不执行）。
const invokedPath = process.argv[1] ? resolve(process.argv[1]) : null;
if (invokedPath && import.meta.url === new URL(`file://${invokedPath}`).href) {
  main().catch((error) => {
    console.error(`错误：${error.message}`);
    process.exitCode = 1;
  });
}
