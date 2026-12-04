# cxl-memory-poison-isolation-validator

用 Node.js 24.16.0 对 **模拟的** CXL 内存事件链做时间片验证：输入 endpoint、decoder、物理范围、poison 记录、页面迁移、缓存回写与 hotplug 事件，逐片计算**隔离范围**与**可分配页**，并输出**错误分配**、**残留映射**和**恢复顺序**。

> **模拟声明：本项目不访问、不依赖任何真实 CXL 硬件、内核 CXL 驱动或 `/sys/bus/cxl` 接口。**
> 所有 CXL endpoint、decoder、poison 列表、页面迁移、缓存写回和热拔事件都是 JSON 描述的模拟数据；
> 报告中的地址、页数与时序仅用于验证隔离/分配/恢复逻辑，不能替代真实设备的 `Get Poison List`、驱动日志或固件状态。

## 快速开始

要求 Node.js `>= 24.16.0`（开发与验证环境为 `v24.16.0`，零第三方依赖，仅使用 `node:test` 等内置模块）。

```bash
node --version            # v24.16.0
node --test               # 运行全部测试（15 个用例）

# 运行内置完整事故场景，输出中文文本报告
node src/cli.js

# 指定场景文件并导出完整 JSON 报告
node src/cli.js examples/cxl-scenario.json --json /tmp/cxl-report.json

# CI 模式：报告 verdict=fail 时退出码为 1
node src/cli.js examples/cxl-scenario.json --strict
```

CLI 退出码：`0` 成功运行（即使发现问题）；`1` 仅在 `--strict` 且存在错误时；`2` 为场景输入/校验错误。

## 项目结构

```
src/
  ranges.js      # 地址/页对齐、区间交并差、扫描线原因分段
  normalize.js   # 场景 schema 校验与规范化（地址→PFN、时间→tick）
  engine.js      # 时间片模拟、隔离/可分配计算、三类检测、恢复顺序推导
  format.js      # 中文文本报告渲染
  cli.js         # 命令行入口
  index.js       # 库 API 导出
examples/
  cxl-scenario.json   # 贯穿全部特性的模拟事故场景
test/
  poison.test.js      # poison 报告、扩散、静态隔离、输入校验
  migration.test.js   # 迁移中断、部分迁移、晚更新映射、错误分配
  hotplug.test.js     # 热拔隔离、部分写回、恢复顺序正确/违规
  cli.test.js         # CLI 文本/JSON/strict/help/非法输入与示例端到端
```

也可以作为库使用：

```js
import { verifyCxlMemory } from './src/index.js';
import scenario from './examples/cxl-scenario.json' with { type: 'json' };

const report = verifyCxlMemory(scenario);
console.log(report.timeline, report.erroneousAllocations, report.residualMappings, report.recoveryOrder);
```

## 输入场景格式

地址支持十进制或 `0x` 十六进制字符串/数字；范围一律半开 `[start, end)`，按 `pageSize`（默认 4096）向外页对齐。时间单位为离散整数时间片 `tick`（从 `0` 开始）；未提供 `horizon` 时取所有事件时间的最大值。

| 字段 | 说明 |
| --- | --- |
| `pageSize` | 页大小字节，默认 `4096`；decoder 的 base/size 必须按其对齐 |
| `horizon` | 可选，模拟最后一个 tick |
| `endpoints[]` | CXL 端点：`{ id, name?, model?, state? }`，`state` 为 `online/removing/removed/recovering`（`offline` 视为 `removed`） |
| `decoders[]` | 解码区间：`{ id, endpoint, base, size, label? }`，`endpoint` 必须引用已声明 endpoint |
| `poison[]` | poison 记录：`{ id, decoder, start, end, at, severity: hard|soft, spreadPagesPerTick?, maxExtraPages?, clearedAt?, reverifiedAt? }` |
| `migrations[]` | 页面迁移：`{ id, decoder, source:{start,end}, destination:{start,end}, mappingId?, startedAt, completedAt?, interruptedAt?, interruptReason?, resumedAt?, progress[] }` |
| `writebacks[]` | 缓存写回：`{ id, decoder, range:{start,end}, owner?, startedAt, completedAt?, progress[] }` |
| `hotplug[]` | 热拔插事件：`{ id?, at, endpoint, action, reason? }` |
| `mappings[]` | 主机映射（旧页表项）：`{ id, owner, decoder, start, end, createdAt?, updatedAt?, action: unmap|remap, newRange?, dueAt?, migrationId?, note? }` |
| `allocations[]` | 分配器实际分配：`{ id, at, decoder, start, end, owner, releasedAt?, note? }` |

进度条目两种写法均可：

- `{ "at": 3, "pages": ["0x100008000"] }`：列出已刷回/已迁移的**页起始地址**（按累计集合并处理）；
- `{ "at": 3, "flushedPages": 1 }`：按区间从低地址起累计完成的页数（写回场景）。

`hotplug.action` 别名：`remove/eject/unplug/offline` → `removed`；`remove-request/quiesce` → `removing`；`add/insert/online` → `online`；`recover-start` → `recovering`；`recover-complete/recovered` → 回到 `online` 并标记 `recovered`。

完整示例见 [`examples/cxl-scenario.json`](examples/cxl-scenario.json)，它复现了题目叙述的事件链：

1. `t=2` 报告 hard poison（POI-1，1 页），随后每 tick 扩散 1 页、最多额外 2 页；
2. `t=1` 起 MIG-1 迁移源区间 4 页到目的区间，`t=2/3` 仅迁移 2 个健康页，`t=4` 因 poison 扩散触及源页而**中断**；
3. WB-1 两个脏页在 `t=3` 只刷回 1 页（**部分写回**），直到 `t=11` 才排空；
4. 旧映射 MAP-OLD-1 仍指向源区间，直到 `t=8` 才迟到 unmap（相对迁移中断 `t=4` 延迟 4 tick，并跨越 `t=6` 热拔）；
5. `t=5` 分配器把同一物理范围交给 `proc-b`（ALLOC-BAD-1）；`t=7` 设备已拔后又有 ALLOC-OFFLINE-1；
6. `t=6` 热拔（写回未排空）、`t=9` 提前热插入、`t=12` 恢复完成且未记录 poison 复检。

## 验证模型与判定规则

每个 tick 内按固定阶段处理事件并在末尾快照：**poison → 写回 → 迁移 → hotplug → 映射 → 分配**（同一 tick 内后阶段可见前阶段状态）。

- **隔离范围 `isolationRanges`**：扫描线切分的精确原因段，原因包括
  `poison`（原始毒页）、`poison-spread`（扩散页）、`writeback-pending`（部分写回中未刷回的页）、
  `device-offline/device-removing/device-recovering`（端点状态导致整 decoder 隔离）。
  poison 扩散页数：`min(maxExtraPages, floor((t - at) * spreadPagesPerTick))`，并钳制在 decoder 内；`clearedAt` 之后不再隔离。
- **可分配页 `allocatablePageCount`**：`decoder 总页数 − 隔离并集 − 占用并集`。
  占用来自有效期内的 `allocations`、活跃 `mappings`（`createdAt <= t < updatedAt`）以及 `active` 状态迁移的源/目的区间。
  页数不超过 `options.enumerateLimit`（默认 4096）时额外返回 `allocatablePfns` 明细。
- **错误分配 `erroneousAllocations`**：每条实际分配在其 `at` 时刻与①隔离段、②活跃旧映射、③更早且未释放的分配任一相交即记录，
  保留逐段交集、原因码与来源引用；设备下线时必然命中 `device-offline`。
- **残留映射 `residualMappings`**：映射活跃窗口内与 `poison/poison-spread/device-*` 危险段相交即检出
  （瞬时 `writeback-pending` 不算映射失效）；记录首次/末次检出 tick、危险原因与范围、是否跨越热拔；
  若提供 `dueAt` 或关联 `migrationId` 的中断/完成时间，计算 `delayTicks` 与 `late`，并给出 `status`
  （`unresolved` / `updated-late` / `updated-on-time`）。
- **恢复顺序 `recoveryOrder`**：按安全链给出 7 个带 rank 的步骤——
  `quiesce(10)` 静稳拔卡 → `drain_writeback(20)` 排空写回 → `readd_endpoint(30)` 重新接入 →
  `verify_poison(40)` 复检 poison → `update_mappings(50)` 处理残留映射 → `resume_migration(60)` 恢复迁移 →
  `reopen_allocator(70)` 重开分配；每步带实际 `at` 与 `done/pending/not-required` 状态。
  对关键先后约束生成 `recovery.violations`：时间倒置（如 `WRITEBACK_DRAIN_BEFORE_READD`）、
  前置步骤未完成而后续已完成（如 `POISON_VERIFY_BEFORE_REOPEN`）。另有 `HOT_REMOVE_WRITEBACK_PENDING`、
  `MAPPING_ACTIVE_AT_REMOVE`、`MIGRATION_INTERRUPTED` 等发现项进入 `findings`。

## 输出

JSON 报告顶层关键字段：

- `timeline[]`：每个时间片的 endpoint 状态、每个 decoder 的 `isolationRanges / occupiedRanges / allocatablePageCount / allocatableRanges / allocatablePfns / writebacks` 与本片 `applied` 事件；
- `erroneousAllocations[]`：错误分配明细（题目要求的输出之一）；
- `residualMappings[]`：残留映射明细（题目要求的输出之二）；
- `recoveryOrder[]` 与 `recovery { order, sequence, violations }`：恢复顺序、实际事件序列与违规（题目要求的输出之三）；
- `migrations[] / migrationLog[] / hotplugEvents[] / findings[] / summary / verdict`。

`verdict` 仅在错误分配、残留映射、恢复顺序违规均为 0 时为 `pass`，否则为 `fail`。

## 测试覆盖

运行 `node --test`（等价 `npm test`），当前 15 个用例全部通过：

- `test/poison.test.js`：poison 逐 tick 扩散的页集合断言、扩散原因段、各片可分配 PFN、错误分配命中、静态 poison、非法输入校验；
- `test/migration.test.js`：迁移中断状态/部分迁移页/日志、晚更新残留映射与延迟计算、同一范围分配同时命中 poison 与旧映射、按时切换无残留；
- `test/hotplug.test.js`：热拔整 decoder 隔离与可分配归零、正确恢复链零违规、部分写回 pending 页与不安全热拔发现、先插入后排空写回的顺序违规、`remove-request` 状态；
- `test/cli.test.js`：示例场景文本报告关键章节、`--json` 报告结构与计数、无参数默认示例、`--strict` 退出码 1、`--help`、非法场景退出码 2。

## 局限

本工具是**逻辑级模拟器/校验器**：不建模真实 CXL 协议时序、缓存一致性协议细节、设备固件行为或内核页表锁；
输入事件的时间与进度由使用者（或上游采集/导出脚本）提供。用于真实事故分析时，应把内核 CXL 日志、
`cxl list -vv`、Get Poison List 与迁移/热拔事件导出为上述 JSON 后再运行本验证器。
