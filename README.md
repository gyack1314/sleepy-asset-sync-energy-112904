# 低功耗资产节点的休眠同步与能源保留

器材周转站的无线标签每天只醒几次。送货站（`S`/`DEL`/`A`）要改采样周期，接收站（`T`/`REC`/`B`）要在到货前确定一段采样数据实际使用的配置版本；标签电量很小，一次窗口发整份设置可能挤掉必须保存的采样。

本仓库用零外部依赖的 Node.js 22 实现了**本地低功耗设备 + 两个网点**的同步演练工具：

- 设备侧：报告唤醒窗口、下一次采样与剩余电量；按能源预留裁决分片/整包传输；核实多字段同版后才组装生效；登记失效项。
- 网点侧：命令队列（排队只代表等待）、分片发送与确认、`handoff` 提交权交接、`reconnect` 链路重连、采样补报与版本归因。
- 演练：加载任意新合成设备的 `*.json` 窗口与配置，实际回放 `events` 与 `controls`（同步、补报、接手、超期故障），并可从设备侧查询失效项 / 剩余电量 / 仍可提交的配置。

## 领域不变量（引擎强制）

能量按资料给定单位核算，`reserve` 是后续强制采样必须保留的最低耗能；窗口为左闭右开 `[start, end)`。

1. **时间坐标唯一**：事件时间戳与 `windows` 同为设备报告时间。不同网点的墙钟（`Station.wallClock`）绝不参与窗口、期限或能源判定。
2. **能源保留闸门**：接收一个分片成本 `costPerPiece`，合法条件是 `energy - costPerPiece >= reserve`；整包成本为 `pieces.length * costPerPiece`，同样过闸。被拒传输不扣费、不存片，并登记 `energy-reserve` 失效项。
3. **prepare 只存片，active 才生效**：`prepare`/`package` 仅把分片存入设备；只有设备侧 `active` 反馈通过「窗口内 + 未过 `deadline` + 分片齐全 + 全部标签同版」后，才把 `activeVersion` 改为新版本。晚到记录或网点登记都不能让过期工作生效。
4. **期限**：`t > plan.deadline` 后计划惰性失效；迟到分片可隔离留存（标记 `late`）并登记 `fragment-after-deadline`，但后续 `active` 一律 `active-expired` 拒绝，旧版（`activeBefore`）继续有效。
5. **交接与权限**：`handoff from→to` 才转移该计划的有效提交权并留痕；`reconnect` 只建立链路。新站接手时先查设备剩余能量、真正缺失的片、当前权利人，只续传缺片；重发整包若击穿 `reserve` 会被设备拒绝（见 `scenarios/low-energy-handoff.json` 的 `resendWhole` 控件）。
6. **采样版本归因**：每条 `sample` 记录其发生时刻设备实际生效的版本；补报（`report`/`backfill`）原样携带该版本。例如 `inputs/sleep.json` 中 `sample@9` 在 `active v2@10` 之前，永远解释为 `activeBefore=1`。
7. **队列语义**：`queue` 只把命令放入网点 outbox；`dispatch` 时才由设备按当时窗口/期限/电量裁决，排队等待可能跨过 `deadline`。

## 资料格式

`inputs/sleep.json` 是内置标准设备资料；`inspect-inputs.mjs` 的资料入口只检查文件与 JSON 外层格式（对象、UTF-8、非空）。场景在其外层格式之上使用以下字段（均兼容缺失可选字段）：

```jsonc
{
  "energy": 9, "reserve": 4, "costPerPiece": 2, // 电量 / 采样预留 / 每片成本
  "windows": [[2, 4], [8, 11], [14, 16]],          // 设备报告的半开唤醒窗口
  "nextSample": 9,                                 // 可选：设备报告的下一次采样
  "plan": {                                        // 目标配置（或用 "plans": [...] 多计划）
    "version": 2,
    "pieces": ["period", "mode"],                  // 字段名；也支持 {"name":"period","value":3600}
    "deadline": 11,                                // 设备许可的生效期限（设备时间）
    "station": "S",                                 // 初始持有效提交权的网点
    "activeBefore": 1                              // 本脚本开始前已生效的旧版本
  },
  "events": [ /* 紧凑事件元组，见下 */ ],
  "controls": { "noAck": [/* 独立故障演练脚本 */], "lateFragment": [/* ... */] }
}
```

事件元组（时间一律在末位；也接受等价对象形式）：

| 事件 | 形式 | 含义 |
| --- | --- | --- |
| 醒来/报告 | `["wake", t]` | 设备在窗口内醒来，报告窗口、下次采样、电量 |
| 存分片 | `["prepare", piece, t]` 或 `["prepare", version, piece, t, station?]` | 只存片；发送方缺省按当前提交权归属推断 |
| 整包 | `["package", t]` / `["package", version, t]` | 一次发送全部字段（成本=片数×单片成本） |
| 交接 | `["handoff", from, to, t]` | 网点间转移提交权（行政动作，不要求在窗口内） |
| 重连 | `["reconnect", station, t]` | 建立链路，不转移权限 |
| 采样 | `["sample", t]` | 强制保存，按当时生效版本归因 |
| 设备生效反馈 | `["active", version, t]` | 设备整组组装并生效的唯一登记点 |
| 网点提交 | `["commit", station, version, t]` | 先核验该网点仍持有效提交权（否则 `not-authoritative`），再走设备组装裁决 |
| 补报 | `["report", station, t]` / `["backfill", ...]` | 把缓冲采样上报网点 |
| 排队/派发 | `["queue", station, version, "package"\|piece, t]`、`["dispatch", station, t]` | 队列只等待；派发时设备裁决 |

`controls` 中的每个数组都是**从同一初始设备状态出发的独立演练脚本**，键名即故障预设（`noAck` 会抑制 prepare 确认，模拟确认丢失；其余按脚本本身回放）。

## 本地运行

使用 Node.js 22（环境已锁定为 22.x，零外部依赖）：

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs            # 检查内置资料，输出相对文件名与字节数
npm test                           # node --test：资料检查 + 24 条引擎/CLI 规则测试
npm run drill                      # 中文完整演练：标准场景 + 两个故障控件 + 合成设备
```

命令行工具入口为 `sync-tool.mjs`（也可 `node src/cli.mjs`，或在安装后使用 bin `sleep-sync` / `sync-tool`）。所有查询/演练默认输出确定性 JSON；`--text` 或 `demo` 输出中文轨迹。

```sh
# 一键实际演练（同步、补报、接手、超期故障、合成设备）
node sync-tool.mjs demo
node sync-tool.mjs demo --json

# 回放标准场景的主脚本（含结束后的自动补报），输出完整 JSON 报告
node sync-tool.mjs drill inputs/sleep.json
node sync-tool.mjs inputs/sleep.json            # 路径作为首参等价于 drill

# 跑命名故障控件 / 全部控件
node sync-tool.mjs drill inputs/sleep.json --control noAck --text
node sync-tool.mjs drill inputs/sleep.json --control lateFragment
node sync-tool.mjs drill inputs/sleep.json --control all

# 从设备侧查询（可截断到设备时间 --at，可带网点视角 --station）
node sync-tool.mjs query inputs/sleep.json --at 4 --station T --kind submittable
node sync-tool.mjs query inputs/sleep.json --control lateFragment --at 15 --kind invalid
node sync-tool.mjs query inputs/sleep.json --kind energy
node sync-tool.mjs query inputs/sleep.json --kind windows
node sync-tool.mjs query inputs/sleep.json --kind samples

# 补报演练
node sync-tool.mjs backfill inputs/sleep.json --station T
node sync-tool.mjs backfill scenarios/synthetic-handoff.json --station B

# 加载新合成设备：文件或目录（目录内 *.json 逐个归一化并摘要）
node sync-tool.mjs load /path/to/new-device.json
node sync-tool.mjs load scenarios
```

`query --kind` 可选：`all`（默认）、`invalid`（失效项）、`energy`（剩余电量/预留/可收片数）、`submittable`（仍可提交的配置，含缺片、权利人、能源对比与传输建议）、`windows`（唤醒窗口与下次采样）、`active`（当前生效版本）、`samples`（采样与补报归因）、`configurations`（全部计划描述）。

## 内置标准场景的预期演练结果

`inputs/sleep.json`（能量 9、预留 4、单片成本 2；窗口 `[2,4) [8,11) [14,16)`；计划 v2 两片 `period,mode`，deadline=11，初始站 S，旧版 v1）：

**主脚本 `events`（合法同步 + 交接 + 补报）**

| t | 事件 | 设备裁决 | 电量 |
| --- | --- | --- | --- |
| 2 | wake / `prepare period`（S） | 窗口内存入，v2 分片 | 9→7 |
| 4 | `handoff S→T` | 提交权转移（t=4 是 `[2,4)` 右端点，交接是网点行政动作） | 7 |
| 8 | `reconnect T` / `prepare mode`（T） | 续传真正缺的片；7−2=5 ≥ 预留 4 | 7→5 |
| 9 | `sample` | 当时生效版本仍是 **v1**（v2 尚未 active） | 5 |
| 10 | `active v2` | 两片同版核实通过，设备反馈 v2 自 t=10 生效（10 < deadline 11） | 5 |
| 14 | `prepare period`（重复片） | 5−2=3 < 预留 4，`energy-reserve` 拒绝，不扣费 | 5 |

结束时设备侧查询：剩余电量 **5**；生效 **v2**；失效项 1 条（t=14 `energy-reserve`）；提交权 `{ "2": "T" }`；自动补报把 `sample#1@9` 以 **v1** 归因上报 T。

交接决策点 `query --at 4 --station T --kind submittable` 的关键数据：

- 已存 `period`（S，t=2，v2），真正缺 `mode`；权利人已是 **T**，T 视角 `holdsCommitRight=true`；
- 增量续传 `mode`：`7-2=5 ≥ 4` 合法；为接管重发整包（2 片成本 4）：`7-4=3 < 4` **非法**；
- 下一设备窗口 `[8,11)`，计划仍在 deadline 内 → 建议传输方式 `incremental-pieces`。

**控件 `noAck`**（wake@2、prepare period@2 确认丢失、T 直到 t=14 才重连；脚本无 handoff）：设备确实存了 period（电量 7），但网点侧确认丢失；t=14 查询时 v2 已过 deadline → 失效项 `plan-expired`（缺 `mode`），生效版本仍是 v1；权利人仍是 **S**，T 的重连不产生提交权，`submittable=[]`。

**控件 `lateFragment`**（`prepare mode@14`、`active v2@15`）：迟到分片隔离登记 `fragment-after-deadline`；t=15 的 active 同时触发 `active-expired` 与 `missing-pieces(period)`，v2 不生效，设备仍运行 v1；失效码顺序 `plan-expired, fragment-after-deadline, active-expired, missing-pieces`。

## 新合成设备示例

- `scenarios/synthetic-handoff.json`（TAG-NEW-01，3 字段、能量 6/预留 3/单片 1）：A 发 `period` 后于 t=3 交接 B，B 在 `[5,7)` 续 `mode`、`threshold`（末片后电量恰好等于预留 3），t=6 激活 v3；`sample@6` 归因旧版 **v2**，`sample@13` 归因新版 **v3**，`report@14` 一次补报两条并各自带版本。控件 `expiredQueue` 演示 `queue@12 → dispatch@14` 的整包排队命令跨过 deadline，迟到整包隔离、`active@14` 被拒。
- `scenarios/low-energy-handoff.json`（TAG-LOW-02，能量 7/预留 3/单片 2）：合法增量交接后电量恰好 3；控件 `resendWhole` 中 T 试图重发整包（成本 4，`5-4=1 < 3`）被 `energy-reserve` 拦截，设备仍只缺 `mode`，增量续传路径保持合法。

可用 `node sync-tool.mjs load <目录>` 加载任意符合外层格式的新设备目录；也可以直接把生成的 JSON 路径传给 `drill` / `query` / `backfill`。

## 程序化 API

```js
import {
  loadScenario, loadDeviceDirectory,
  runDrill, runAllDrills, runScenario, queryDevice,
  normalizeScenario, windowAt, isAwake, transferCheck,
  Device, Station, createWorld, processEvent, backfill, CODE,
} from './index.mjs'; // 或 './sleep-sync.mjs'

const scenario = await loadScenario('./inputs/sleep.json');
const report = runDrill(scenario, { control: 'events', backfill: true });
console.log(report.summary);          // 最终电量/生效版本/采样版本/失效码/提交权
console.log(report.query.invalid);     // 设备侧失效项
console.log(report.query.energy);      // 剩余电量与预留
console.log(report.query.submittable); // 仍可提交的配置

const all = runAllDrills(scenario);    // events + 所有 controls
const q = queryDevice(scenario, { control: 'lateFragment', until: 15 });
```

`runDrill` 同时接受已归一化场景与原始 JSON 对象（自动归一化并给出带文件名的中文错误）。每个事件结果 `trace[i]` 含 `ok/code/message/t/energyRemaining/...`；`report.query` 即设备侧查询视图。

## 测试

`npm test` 运行 Node 内置测试运行器，包含：

- `inspect-inputs.test.mjs`：资料检查入口的既有 3 项测试（字节数、跨目录启动、损坏资料报错带文件名）；
- `sync-tool.test.mjs`：24 项规则与 CLI 黑盒测试，覆盖窗口半开边界、能源闸门数值、同版核实、期限拒绝、noAck/lateFragment 控件、交接权限与缺片核对、commit 提交权核验、补报版本归因、队列过期、墙钟无关、多计划、合成设备目录加载，以及 CLI 子进程的 JSON 输出。

```sh
node --test sync-tool.test.mjs   # 只跑工具测试
```

## 文件布局

```
inputs/sleep.json              内置标准设备资料（保持原样）
inspect-inputs.mjs             资料外层格式检查入口（既有）
inspect-inputs.test.mjs        资料检查测试（既有）
src/sleep-sync.mjs             领域引擎：归一化、设备/网点、事件裁决、演练运行器、设备查询
src/cli.mjs                    命令行：load / drill / query / backfill / demo（含 sync/device/report 别名）
src/index.mjs                  src 目录程序化入口（引擎 + CLI main）
sync-tool.mjs                  仓库根 CLI 入口（npm bin: sync-tool / sleep-sync）
index.mjs                      程序化 API 桶入口（package.json main）
sleep-sync.mjs                 根目录引擎再导出（便于常见导入路径）
sync-tool.test.mjs             工具规则与 CLI 测试
scenarios/*.json               两台新合成设备及其故障控件演练资料
```
