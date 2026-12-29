# 隐含不变量清单

基线：`main @ cd0747e3`。论证和反例都针对这一版源码；改动相关函数后，测试会继续守护，但论证需要重新核对。

## 结论的含义

| 结论 | 含义 |
| --- | --- |
| 已证明 | 下文有逐步论证，在列出的前提内对所有输入成立。论证是人工写的，没有用定理证明器检查。 |
| 有界穷举 | `npm test` 会跑完写明边界内的每一个输入；边界外没有结论。 |
| 仅随机测试 | 固定种子抽样，没有发现违例；不代表成立。 |
| 有反例 | 已在基线上实际跑出违例，附最小输入。 |
| 未知 | 没有验证，或无法判断现有行为是否有意。 |

「已证明」的条目也附带有界穷举测试，用来防止源码偏离论证，它不是证明的一部分。

## 总表

| 编号 | 不变量 | 依赖位置 | 结论 | 测试 |
| --- | --- | --- | --- | --- |
| T1 | 时间戳落入唯一的 UTC 半小时桶 `[b, b+30min)` | `rollout.js` `toUtcHalfHourStart` | 已证明 | `model-half-hour` |
| T2 | CLI 产出的桶起点都会被服务端原样接受 | `core/ingest.mjs` `parseUtcHalfHourStart` | 已证明 | `model-half-hour` |
| N1 | 自行合成 total 的 source：`total = 四通道之和 = 上游互斥字段之和` | `rollout.js` Kimi / Pi / Antigravity / OpenCode / Claude（上游无 total）的 `normalize*` | 已证明 | `model-normalizers` |
| N2 | Gemini 上游 total 自洽时，拆出 cached 后通道和仍等于 total | `normalizeGeminiTokens` | 已证明 | `model-normalizers` |
| N3 | Codex 归一化逐字段独立、幂等，只产出非负整数 | `normalizeUsage` | 已证明 | `model-normalizers` |
| D1 | Codex 累计计数转增量后，入队总量等于真实消耗 | `pickDelta`，经 `parseRolloutIncremental` | 已证明 | `model-codex-deltas` |
| Q1 | 普通 source：云端各模型之和 = 本地之和；重复同步不写行 | `enqueueTouchedBuckets` | 已证明 | `model-queue-conservation` |
| Q2 | `every-code` 向 codex 模型对齐时，每次同步后守恒 | `enqueueTouchedBuckets`、`findNearestCodexModel` | 有界穷举 | `model-queue-conservation` |
| Q3 | 同 Q2，但序列更长、三个 source、三个半小时 | 同上 | 仅随机测试 | `model-queue-conservation` |
| B1 | 符合口径的行按自身口径计价，不会误判 | `pricing-core.mjs` `computeUsageCost` | 已证明 | `model-billing` |
| B2 | 同口径两行合并计价与逐行计价只差取整误差 | `computeUsageCost` | 已证明 | `model-billing` |
| B3 | 同 source 的 billable 对行可加 | `usage-metrics-core.mjs` `computeBillableTotalTokens` | 已证明 | `model-billing` |
| B4 | 每行 billable 恰好累计一次 | `resolveBillableTotals`、`applyTotalsAndBillable` | 已证明 | `model-billing` |
| B5 | 金额格式化不丢精度 | `formatUsdFromMicros` | 已证明 | `model-billing` |
| R1 | 日志无论怎样分段写入，每行都恰好计一次 | `jsonl.js` `JsonlTail` | 仅随机测试 | `incremental-segmentation`（随 #258 加入） |
| X 系列 | 见「反例」，共 15 条 | | 有反例 | 不设测试，见该节说明 |
| U1-U5 | 见「未知」；其中 U3 已定 | | 未知；U3 仅随机测试 | U3：`sync-rebuild` |

测试文件全名为 `test/<名称>.test.js`。

## 论证

记 `int(x)` 为 `toNonNegativeInt(x)`：`Number(x)` 有限且非负时取 `floor`，否则为 0，所以结果总是非负整数。

### T1 半小时桶

**前提**：输入能被 `Date` 解析；字符串带 `Z` 或时区偏移（否则见 X2）；UTC 年份在 1970-9999。范围外的时间戳返回 `null`，不分桶。

1. ECMAScript 时间不含闰秒，每个 UTC 日恰为 86 400 000 ms，且纪元对齐到日界。86 400 000 是 1 800 000 的整数倍。
2. 设 `t` 的 UTC 分量为日起点 `D`、时 `h`、分 `m`，余下 `s` 满足 `0 ≤ s < 60 000`。则 `t = D + 3 600 000h + 60 000m + s`。
3. 函数返回 `b = D + 3 600 000h + 60 000·(m ≥ 30 ? 30 : 0)`，它是 1 800 000 的倍数。
4. `t - b = 60 000·(m mod 30) + s`，落在 `[0, 1 800 000)`。因此 `b = floor(t / 1 800 000) · 1 800 000`。∎

推论：幂等、单调，且与机器时区无关。

**测试边界**：2024-2027 全部 70 128 个桶的首末毫秒；2024-02-29 每一秒的首末毫秒；1970 年首桶和 9999 年末桶。

### T2 两端一致

**前提**：同 T1。由 T1，桶起点的分钟为 0 或 30，秒和毫秒为 0，恰好满足服务端的三项检查；服务端再用相同分量重建，得到同一时刻，`toISOString` 输出相同。∎

**测试边界**：2024-2027 全部桶。

### N1 合成 total

**前提**：字段是 JSON 值；所有部分和不超过 `2^53 - 1`（否则见 X4）；Claude 输入没有 `total_tokens` 自有属性（否则见 X5）。

- Kimi、Antigravity：输入通道 = `int(未缓存) + int(缓存写)`，cached = `int(缓存读)`，output = `int(output)`，reasoning = 0。total 是这四项的和。
- OpenCode：同上，另加 `int(reasoning)`；total 含全部五个上游字段。
- Pi、Claude：设 `O = int(output)`，`r = min(int(reasoning), O)`。输出 `O - r` 与 `r`，两者非负且和为 `O`；total 用的正是 `O`。

前提保证加法精确，所以三个量相等。∎

**测试边界**：每个上游字段独立取 9 个值（缺失、`null`、0、1、2、-1、1.5、`"3"`、`"x"`）的全部组合，每个函数 6 561 或 59 049 组。

### N2 Gemini

**前提**：字段为非负整数，`cached ≤ input`，且上游 `total = input + output + tool + thoughts`，和不超过 `2^53 - 1`。

通道和 = `(input - cached) + cached + (output + tool) + thoughts = total`，函数原样返回 total。∎

**测试边界**：`input`、`output`、`tool`、`thoughts` 各 0..6，`cached` 0..input。

### N3 Codex 归一化

**前提**：字段是 JSON 值。每个输出字段只读取同名输入字段，结果为非负整数；对非负整数再做一次 `Number` 与 `floor` 不变，所以幂等。∎ 它不保证 total 与通道一致，见 X6。

**测试边界**：五个字段各取上述 9 个值，共 59 049 组。

### D1 累计转增量

**前提**：

- 每个事件带完整、非负整数的 `total_token_usage` 和有效时间戳。
- 首个事件从零累计；同一段内各字段不减，每次新消耗都使 total 严格增大。
- 计数器重置后，首个累计 total 严格小于重置前（否则见 X7、X8）。
- `last_token_usage` 若存在，等于最近一次消耗。
- 增量读取把每一行按顺序恰好交付一次（即 R1，它只有随机测试，本论证不覆盖）。

对事件数归纳。不变式：处理完第 `i` 个事件后，已计入量等于真实消耗，且 `prev` 等于第 `i` 个累计值。游标保存 `lastTotal`，所以在任意事件之间切开同步，不变式都保持。

- **首个事件**：`prev` 为空。有 `last` 时计 `last`，否则计累计值；从零累计，两者相等。
- **重复事件**：累计值与 `prev` 相同，`sameUsage` 命中，计 0。
- **新消耗**：total 增大，不会命中去重，也不算重置。有 `last` 时计 `last`；否则计逐字段差，各字段不减，`max(0, ·)` 不生效，差恰为本次消耗。
- **重置**：total 变小，不会命中去重。有 `last` 时计 `last`；否则 `totalsReset` 命中，计整个新累计值。两者都等于重置后的消耗。∎

**测试边界**：8 种步骤（两种增量、重复、重置，各分带或不带 `last`）组成的合法序列。一次读完时长度 ≤ 4，共 1 792 个；逐行续读时长度 ≤ 3，共 240 个。另有 40 个固定种子的长序列。

### Q1 普通 source 守恒

**前提**：

- source 不是 `every-code`；source 与模型名不含 `|`（否则见 X12）。
- 状态从空的 v3 开始，期间不删桶、不 rebuild。
- 每次同步的 `touchedBuckets` 包含所有变动过的桶。
- 追加不丢失；云端按 `(source, model, hour_start)` 精确匹配、后写覆盖（否则见 X13）。
- token 为非负整数，总和不超过 `2^53 - 1`。

固定一个 `(source, 半小时)` 组。设 `u` 为 unknown 桶的量，`t(m)` 为具名模型 `m` 的量。`totalsKey` 用 `|` 连接五个整数，因此是单射：key 相同当且仅当五个数都相同。

不变式：每次同步后，`queuedKey` 等于云端该行的 key（从未写过则为空），并且

- 组内没有具名模型时，云端 unknown = `u`；
- 有具名模型时，云端主导模型 = `t(D) + u`，其他具名模型 = `t(m)`，unknown 缺失或为零。

归纳步骤：

1. **仍无具名模型**：普通 source 的输出模型总是 unknown；key 变了就重写，没变说明云端已正确。
2. **首次出现具名模型**：若 unknown 曾以非零值写入，会追加一条零行撤回；否则云端 unknown 本就缺失或为零。每个具名桶的 `queuedKey` 为空，按目标值写入。
3. **之后**：不删桶，所以具名模型一直存在，unknown 不再被写入。`u`、`t(m)` 或主导模型变化时，受影响行的目标 key 随之变化并重写；目标没变则不写。

两种情形下云端之和都是 `u + Σt(m)`，即本地之和。没有新数据时所有目标 key 不变，撤回也已记入 `retractedUnknownKey`，所以重复同步写 0 行。∎

**测试边界**：3 个模型 × 3 种增量（含 total 为 0 的行），每个事件后都同步，长度 ≤ 3，共 819 个序列。

### B1 计价口径

**前提**：费率为非负整数；token 为非负整数，且该行属于以下一种口径。

- 互斥：`total = i + c + o + r`。
- 重叠：`c ≤ i`、`r ≤ o`、`total = i + o`。

设 `dA = |total - (i+c+o+r)|`，`dO = |total - (i+o)|`。

- **互斥行**：`dA = 0`，`dO = c + r`。`c + r > 0` 时不满足 `dO ≤ dA`，判为 `add`，正确。`c + r = 0` 时无论判成哪种，金额都是输入项加输出项。
- **重叠行**：`dO = 0 ≤ dA`；`total > 0` 时判为 `overlap`，正确。`total = 0` 时四个通道全为 0，金额为 0。∎

**测试边界**：四通道各 0..6，两种口径，两组费率（整除与不整除）。

### B2 合并误差

**前提**：同 B1，两行同口径、同费率。

两种口径都对加法封闭，由 B1，合并后仍按同一口径计价。每个计价项是 `floor(x·p / 10^6)`，而 `floor(a+b) - floor(a) - floor(b)` 只能是 0 或 1。因此合并金额减去逐行金额之和，互斥口径在 0..4 micro，重叠口径在 0..3 micro。`k` 行合并时上限乘以 `k - 1`。∎

混合两种口径的行不在前提内，差额没有这个上限。

**测试边界**：两行各通道 0..2 的全部同口径组合；另有每种口径 2 000 个固定种子的大数值样本（计数可超过 `2^53`）。

### B3 billable 可加

**前提**：同一 source；各行都有 `total_tokens`；字段为非负整数。函数分支只取决于 source 和是否有 total，每个分支都是固定几个字段的和，所以可加。∎

**测试边界**：10 个 source，两行五字段各取 0 或 1。

### B4 billable 只计一次

**前提**：`hasStoredBillable` 来自对同一行调用 `resolveBillableTotals`。

- 已存储：`addRowTotals` 加一次存储值，随后的分支跳过。
- 为 `null` 或缺失：`addRowTotals` 加 `toBigInt(null | undefined) = 0`，随后加一次计算值。∎

**测试边界**：10 个 source，四通道各 0 或 1、total 固定为 3，两行的存储值各取 5 种形态。

### B5 金额格式化

**前提**：micro 为非负整数。带余除法给出唯一的 `value = 10^6·q + r`，`0 ≤ r < 10^6`，`r` 至多 6 位，补零后可还原。∎

**测试边界**：0..200 000，以及 5 个整美元值的前后 1 micro。

## 有界穷举与随机

### Q2 `every-code` 对齐

这里没有证明。`every-code` 的 unknown 桶会跟随最近的 codex 模型改名，目标可能多次变化。

**边界**：2 个 source × 3 个模型 × 2 个半小时 × 是否立即同步，共 24 种事件，长度 ≤ 3，14 424 个序列；增量固定为 1。每次同步后检查五个字段的守恒，再重复同步一次，确认云端合计不变。前提与 Q1 相同，但不排除 `every-code`。

### Q3 长序列

60 个固定种子，长度 5-34，3 个 source、4 个模型、3 个半小时。失败时打印种子，并逐个删除事件得到最小输入。

## 反例

以下均在基线上实际运行得到。编号不连续，是因为已修复的条目移到了本节末尾。它们不设测试：断言错误行为会把缺陷固化成绿灯，跳过测试则会掩盖缺陷。修复某一条时，应在修复改动里加上「先失败、后通过」的测试，并更新本表。

### CLI

| 编号 | 被违反的不变量 | 最小输入 | 实际 / 期望 |
| --- | --- | --- | --- |
| X1 | `every-code` 重复同步不写行 | 依次同步 codex `m1`=1、every-code `unknown`=1、every-code `m1`=1，再以相同 touched 重复同步 | 多写一条 `unknown` 全零行 / 0 行。合计不受影响 |
| X2 | 分桶与机器时区无关 | `TZ=Asia/Shanghai`，`toUtcHalfHourStart("2026-01-01T00:00:00")` | `2025-12-31T16:00Z` / 拒绝或按 UTC 解释 |
| X4 | total 精确等于通道和 | `normalizePiUsage({input:1, cacheRead:1, output:2^53-1, reasoning:2^53-1})` | total 比精确和少 1。无实际影响 |
| X5 | 通道非零则 total 非零（Claude） | `normalizeClaudeUsage({input_tokens:1, total_tokens:null})` | total 0 / 1 |
| X6 | 上游缺 total 时按通道补齐 | Codex `{input_tokens:1}`；Gemini `{input:1}` | total 0 / 1 |
| X7 | 重置不丢数 | Codex 两个事件，累计 total 都是 1，各带 `last`=1，中间发生过重置 | 1 / 2。与重复事件无法区分 |
| X8 | 重置不丢数（无 `last`） | 累计 total 先 1 后 2，中间发生过重置 | 2 / 3。仅凭累计值无法区分 |
| X9 | 每次消耗都计入 | Codex 累计 1（时间戳为 `"x"`），再累计 2，均无 `last` | 1 / 2。时间戳无效的增量被丢弃，但累计值仍前移 |
| X12 | 桶 key 可无损拆解 | source `claude`、模型 `a\|b` | 模型变成 `a`，`hour_start` 变成 `b\|2026-…` |
| X14 | 同一 `message.id` 只计一次 | 两个 Claude 文件各含一条 `msg_1`，用量 10 | 20 / 10 |

### 服务端

| 编号 | 被违反的不变量 | 最小输入 | 实际 / 期望 |
| --- | --- | --- | --- |
| X13 | 不同桶不互相覆盖 | 同一批中模型 `Foo-1`=100、`foo-1`=7 | 只剩 `foo-1`=7 / 合计 107 |
| X19 | `billable ≤ total` | codex `{output:1, reasoning:1, total:1}` | billable 2 / 见下文 |
| X20 | 多设备的项目用量相加 | 同一用户、项目、半小时、source，设备 A 上传 100，设备 B 上传 7 | 7 / 107。冲突键不含 `device_id` |
| X21 | 单条坏数据不影响整批 | 一批两行，其中一行 `total_tokens` 为 1.5 | 整批被拒 / 只拒该行。#258 起 CLI 上传前会取整，不再触发；服务端行为未变 |
| X22 | 本地日起点属于当日 | `America/Havana` 2024-03-10 | 起点算成前一日 / 当日。2024-2027 另有 Asuncion、Coyhaique、Santiago、Azores |

### 已修复

以下反例在 `bcf8b958` 上成立，由 #258 修复，在本基线上重跑已不再出现。

| 编号 | 原最小输入 | 原结果 → 现结果 |
| --- | --- | --- |
| X3 | `toUtcHalfHourStart("0050-01-01T00:00:00Z")` | 1950 年 → `null` |
| X10 | Codex 第二行写到一半时同步，补全后再同步；真实 10+20 | 10 → 30 |
| X11 | Kimi 文件在 `stat` 之后、读取之前追加一行；真实 10+20 | 50 → 30 |
| X15 | Kimi 子文件首次同步后才写入 `forked` 标记；真实 10 | 20 → 10 |
| X16 | Kimi `usage.record` 的 `time` 为 `1e300` | 抛出 `RangeError` → 跳过该行 |
| X17 | 队列末尾有写了一半的 `a`，上传后追加 `b`、`c` | 只上传 `c` → `b`、`c` |
| X18 | OpenClaw 账本行先写一半，补全后再读 | 0 个事件 → 1 个 |

### X19 的说明

**X19（原 S4）尚无定论。** 原始例子：`input=1000, cached=800, output=500, reasoning=400, total=1500`，billable 为 1900。

- 计费核心对 codex 和 every-code 用 `input + output + reasoning`，`test/usage-billable.test.js` 也断言了这个公式，说明公式是有意写的。
- 计价核心把同一行判为 `overlap`，即 reasoning 已含在 output 内，不再另收。所以金额没有重复计算，只有 billable 数量偏大。
- 两个模块的口径互相矛盾，至少有一处不符合 Codex 的真实语义。在重叠口径下，多出的量恰为 `reasoning`。

需要产品方决定 billable 的定义。若采用重叠口径，公式应为 `input + output`，且已存储的历史行需要重算。

## 未知

| 编号 | 问题 | 目前所知 |
| --- | --- | --- |
| U1 | 没有价格的模型该如何计价 | 无数据库客户端时，`claude-opus-x` 会用 `gpt-5.2-codex` 的默认价格；是否有意不明 |
| U2 | 重装后同一用量是否应去重 | 同一桶以两个 `device_id` 上传，会存成两行、合计 200（单份为 100）；服务端无法分辨是重装还是两台设备 |
| U3 | 源日志已删除时 rebuild 应否清零历史 | **已定（2026-12-29）**：默认不清零，见下 |
| U4 | v1、v2 旧游标迁移后是否守恒 | 未验证；Q1-Q3 都从空的 v3 状态开始 |
| U5 | 多个同步进程并发、写盘中途崩溃时是否守恒 | 未验证 |

### U3 的结论

`sync --rebuild` 默认不减少历史用量，只有加 `--allow-data-loss` 才按现存日志重算并撤回其余。实现在 `src/lib/cursor-scrub.js` 的 `reconcileProgress` 与 `settleRebuild`，由 `test/sync-rebuild.test.js` 守护（仅随机测试：两组各 32 个固定种子，另有逐条用例），没有证明。

- **日志是否齐全**由以前同步留下的进度判断：读过的文件都还在、不短于已读长度、已读部分的结尾没有变，计过的消息 id 都能重新读到。齐全时结果等于从零解析，多算会被改小，改名的旧模型桶写零行。
- **不齐全时**逐小时比较：重算的五个字段都不低于旧值，就是同一用量（可能换了模型名），采用重算结果并撤回旧桶；否则整小时保留旧值。同一小时不会新旧相加。
- 缺失的日志只保护它自己可能贡献过的小时，其余小时仍可改小。按字节偏移读取的日志（Codex、Every Code、Claude、Kimi、Pi、Antigravity）在各自游标的 `hours` 里记下 `<首个半小时>-<最后一个半小时>@<offset>#<结尾哈希>`，两端之间一律算作可能贡献过；时间在去重之前记录，所以范围只会偏大。`offset` 与游标不符（被 0.8.2 续读过）时该字段作废，下次同步从头读一遍日志补上。
- 没有 `hours` 可用时按保守处理：Hermes、OpenClaw、OpenCode 以及升级前就已删除的日志，保护它最后一次被读到之前的全部小时（另留 24 小时余量）；Gemini 只要有计过的消息读不到，就保护全部小时。
- 项目维度用同一规则；另外，日志齐全但仓库已不在本机、用量无法归属时，也保留旧的项目用量。
- 数据库读取失败时不替换任何值，下次同步自动重试。

已知边界：日志被改写但长度没有变短、且已读部分的最后 1024 字节相同，或改写发生在 `hours` 补上之前且 inode 未变时，看不出缺失；从 0.8.2 游标升级时 inode 恰好变了的日志，无法证明内容相同，按缺失处理；没有任何进度记录的旧桶一律按「不齐全」处理。
