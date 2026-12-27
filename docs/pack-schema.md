# 导出包契约(1.0 冻结)

> **状态:已冻结(1.0 / S0,2026-11-07)**。这里列出的键是**读方依赖的那一层**:删键、改名、改语义、把可选变必需,都算破坏性变更,见 §7。
> 谁在读:随包发货的诊断 Skill([`skills/dsh-perf-diagnosis/SKILL.md`](../skills/dsh-perf-diagnosis/SKILL.md))、[`tools/inspect-incident.mjs`](../tools/inspect-incident.mjs)、外部脚本,以及 1.1 的只读 MCP。
> 为什么冻结、1.0 交什么:[1.0 里程碑](plans/2026-11-07-v1-milestone.md) §1.2。

---

## 0. 三个版本号,别混

| 文件 / 接口 | 版本字段 | 现为 | 升它的条件 |
|---|---|---|---|
| `manifest.json` | `schemaVersion` | **3** | manifest 这一份的键有破坏性变更 |
| `incident.json` | `schema` | **4** | incident 这一份的键有破坏性变更 |
| `capabilities()`(在 manifest 内,也在 `evidence` 内) | `schema` | **2** | 叶子路径或 `state` 取值域有破坏性变更 |

三个号**互相独立**:`incident.json` 加一个可选字段不会动 `manifest.schemaVersion`。包里同时带着它们,读方按自己读的那一份去比。

---

## 1. 机器可读清单(`schema` 代码块)

本文的键清单写在带 `schema` 标记的代码块里,**它就是门禁的输入**。块只有两行是固定的:

- 开头一行(围栏后面):`` ```schema <名字> v<版本> required|optional ``;
- 结尾一行:三个反引号。

中间一行一个键;`#` 开头的行是注释、空行忽略。`required` = 读方要用,缺了就是坏包;`optional` = **老包可能没有**,缺了按"不知道"读。清单块的名字是 `manifest.json` / `incident.json` 这种;`example` 之类的名字不会被当成清单读。

⚠️ 本文**不用"四反引号套三反引号"来举例**:有的 Markdown 渲染器会把内外层围栏错配,后半篇的代码块就会被折成一行占位(2026-11-07 用一个预览器读 §2.3 时就只剩三行带数字的占位 —— 原文那里是三段键清单,不是三个数字)。想看原样的块直接看 §2.1;用 `sed -n '89,110p' docs/pack-schema.md` 也能看到 §2.3 那三段的源码。

`tests/schema.mjs` 解析这些块,`tests/logic.mjs` 与 `tests/compat.mjs` 都用它 —— 所以**改代码不改清单会红**,改清单不改代码也会红。

---

## 2. `manifest.json`(schemaVersion 3)

包的入口:这份包怎么读、缺什么、里面的四份文件叫什么。

### 2.1 顶层

```schema manifest.json v3 required
schemaVersion
kind
plugin
pluginVersion
platform
captureTier
instrumented
language
exportedAt
range
incident
tally
capabilities
notIncluded
files
redaction
```

```schema manifest.json v3 optional
complete
```

- `kind` 固定 `dsh-perf-hud-diagnostic-pack`;不匹配就不是本插件的包。
- `pluginVersion` 可为 `null`(宿主半没回执时)—— **键在,值是 null** 与 **键不在** 不是一回事。
- `complete`:`true` / `false` / `null`。`null` = 老包没有 `integrity`,**不知道**,不许当完整。v1 的 manifest 没有这个键。
- `files`:四份文件名,**顺序 = 包内顺序**(见 §6 `pack.files`)。v1 的包把 `manifest.json` 写在第二位 —— 读方按**名字**找文件,不许按下标。

### 2.2 `manifest.incident`

```schema manifest.incident v3 required
id
at
cause
severity
frames
loafEntries
longTasks
interactions
```

```schema manifest.incident v3 optional
integrity
```

`frames` / `loafEntries` / `longTasks` / `interactions` 是**条数**;`interactions` 按 interactionId 合并过(与 `incident.summary.interactionsInWindow` 同一口径)。`integrity` 是 v2 才有的(直接把事故的 `integrity` 折进来)。

### 2.3 `manifest.platform` / `range` / `redaction`

```schema manifest.platform v3 required
page
userAgent
viewport
devicePixelRatio
hardwareConcurrency
utcOffsetMin
```

```schema manifest.range v3 required
from
to
preMs
postMs
```

```schema manifest.redaction v3 required
rule
applied
kept
neverCollected
freeText
```

- `page` 只剩 origin + path(查询串整段丢),`userAgent` 只留浏览器主版本 + 系统 —— 这两条是**脱敏后的值**,不是原值。
- `range` 是整个 `null`(没有窗口)时不算缺键:键在、值是 `null`。

### 2.4 已删除的键:`dshVersion`

0.9.0 把 `manifest.dshVersion` 整个删了(理由:宿主半拿不到可验证的版本,字段恒 `null`,见 [REVIEW](../REVIEW.md) §2 第 7 条)。它**没有**升 `schemaVersion` —— 按本文 §7 的规则,这属于"删键应当升版本"的情形,是 1.0 之前欠的账。

对读方的要求有两条:① 老包里出现它,忽略即可(它不是必需键);② 1.0 之后不许再靠"悄悄删键"来改形状。

---

## 3. `incident.json`(schema 4)

### 3.1 顶层

```schema incident.json v4 required
plugin
kind
schema
exportedAt
context
evidence
incident
```

`kind` 固定 `perf-hud-incident`;`context` 是核心事实与口径(§3.2),`evidence` 是可选证据附件(§3.2.1),`incident` 是一条事故的完整对象(§3.3)。

### 3.2 `context`

```schema context v4 required
page
userAgent
scenario
watch
tally
sessionBaselines
thresholds
missing
howToAdd
howToRead
redaction
diagnosis
```

- `missing` 是**结构化对象数组**,每项 `{ code, category, detail }`:枚举与前缀表见 §5。**缺键 != 没有缺口**:老包没有 `missing` 就是"这份没写",不许读成"齐了"。
- `diagnosis` 是 `{ verdict, owner, candidates, noteText }`,与 `summary.md` 的判定 / 假设 / 备注**同源**(由 `diagnosisOf()` 一处产出),`noteText` 遵守同一条 `dropFreeText` 脱敏规则。
- `evidence`(§3.2.1)集中放可选证据附件:`context` 只保留核心事实与口径。**v4 把 `hostCpuProfile` / `recorder` / `armed` / `history` / `openCost` / `hostSampling` / `timeline` 从原位置搬进 `evidence{}`**,并新增 `evidence.capabilities`(与 `manifest.capabilities` 同一份,单份 incident.json 也能自证采集档位)。
- `evidence.history`(schema 4 起从 context 搬来) 是 30 天趋势的日聚合(方向 5,1.1 之后):**每天一条,不存原始帧**,只保留最近 30 个日历日;`rows[]` 每项给 `day` / `activeMinutes` / `frames` / `p50Ms` / `p99Ms` / `worstMs` / `streamingSeconds` / `idleSeconds` / `incidents`,`daysWithData` 是其中真有样本的天数。**p50 / p99 由固定直方图桶估出、报的是桶的上沿**(例如 p99 落在 100–200ms 档就报 200ms),所以它是**粗参照,不是回归判定**;样本少或场景混杂的日子不能直接比。老包没有这一栏 = 没写,不是"没有卡顿"。它**不改变** `summary` / `baseline` 的语义,也不占事故留存那份 3MiB 配额(本地键 `dsh-perf-hud:history:v1`)。
- `evidence.armed`(schema 4 起从 context 搬来) 是 1.1 加的可选段:导出时刻「武装窗口」的状态(窗口秒数 / 段长 / 宿主段数 / 是否还开着 / 还原原因 / 宿主错误原文),以及这条事故是否在窗口里采的。**只在开过窗口、或这条事故带 `incident.env.armed` 时出现**;没有它 = 这个页面这次没武装过,不是"武装了但没采到"。形状见 §3.8。
- `evidence.openCost`(schema 4 起从 context 搬来) 是 1.1 加的可选段:页面里量到过「打开 / 切换会话」耗时才有,形状见 §3.9。**没有它 = 这个页面这次一条都没量到**(比如从没点过会话行、或每次都超时),不是"量到了 0ms"。
- `evidence.hostSampling`(schema 4 起从 context 搬来) 是 1.1 加的可选段(方向 2):**后台低占空比滚动采样**的当前状态。它**默认关**、只在用户打开过那个开关之后才出现 —— 采样本身有开销,所以没有它 = 这个页面这次没开过后台采样,不是"开了但一段都没采到"。键:必有两个布尔 `enabled`(宿主侧此刻是否在采)/ `switchOn`(用户开关的位置;两者不一致说明宿主侧没起来或被租约停了),以及 `mode: 'ambient'`、`phase`、`intervalSeconds` / `segmentSeconds` / `keep`(宿主那一份常量,客户端不复制)、`collected`(宿主内存里留着的段数)/ `total`(累计采到过几段,不因淘汰回退)/ `profilesKept`(本页面真的取回并留在内存里的段数)、`lastAt` / `nextAt`、`skipped` / `yielded` / `aborted`(给手动 / 武装让路与被顶掉的次数 —— 后台是三者里最低的一档,让路是设计)、`stopReason`、`error`、`scope`。**内部字段不冻**(读方需要的是"有没有开"与 `enabled`),随实现增减,不升 `incident.schema`。
- `thresholds` / `tally` / `watch` 的内部字段不冻(没有读方依赖它们的全部键):`thresholds` 的 `triggerMs` / `gapMs` / `preMs` / `postMs` / `keep` / `dailyDays` / `recent` / `keepMax` / `reactionMs` 与 `tally` 的 `detected` / `triggered` / `captured` / `coalesced` / `kept` / `lost` 是读方会用到的那些;其余随实现增减。

### 3.2.1 `evidence`(可选证据附件,schema 4 新增)

```schema evidence v4 required
scope
capabilities
recorder
history
hostCpuProfile
```

```schema evidence v4 optional
armed
hostSampling
openCost
timeline
```

"核心事实在 `context` / `incident`,附件在 `evidence`":`scope` 写明这一层各自的时间基准 —— 除 `timeline` 与事故窗口对齐之外,`recorder` / `hostCpuProfile` / `armed` / `hostSampling` / `openCost` / `history` 都是**导出时刻**的读数,别和 `incident.frames` / `incident.summary` 相加或互相印证。`capabilities` 与 `manifest.capabilities` 是同一对象(见 §4),让只拿到单份 `incident.json` 的读方也能看到采集档位。

- `recorder` = `selfStats()`(`p99` / `max` / `samples` / `phases` / `budget`),与 `capabilities.selfCost` 同一份读数。`phases` 覆盖 `start()` 装的全部常开回调:`frame` 与 `sampleTick` / `sampleDom` / `flush` / `saveHistory` / `probeLink` / `longTask` / `loaf` / `event` / `domWatch` / `visibility` / `openCost`,各有 `p99` / `max` / `samples`(空环给 `null`,不编 0);`probeLink` 只量同步派发段,await 之后的回执处理按网络时序不算连续阻塞回调。`budget` 是超预算降频闭环的读数:`{ level, throttled, msPerSec, budgetMs, overSeconds, calmSeconds }`,预算 25ms/s,连续 3 秒超预算降一档(最多 2 档:DOM 采样 ×2/×4、周期落盘与吞吐探针跳拍),连续 30 秒在预算内升回一档;`frame` 与 1 秒采样、宿主 rtt 不降频。
- `history` / `hostCpuProfile` / `armed` / `hostSampling` / `openCost` 的口径与原来 `context` 下同名段完全一致(见 §3.2 与 §3.8 / §3.9 的原文)。
- `timeline` 与原来 `incident.timeline`(§3.7)的形状与取段规则完全一致,只是位置从 `incident.timeline` 移到 `evidence.timeline`;一条都不重叠时键不出现。

### 3.3 `incident`(事故对象)

```schema incident v4 required
id
cause
note
kept
severity
atPerfMs
at
window
summary
urls
packages
frames
loaf
longTasks
interactions
baseline
host
env
```

```schema incident v4 optional
integrity
tier
day
restored
noteDropped
```

- `integrity` 是 v3 才有的;没有它 = **不知道采全没有**,不是"采全了"。
- `tier` / `day` 在留存时填;`restored` 表示这条是刷新后读回来的;`noteDropped` 只在"给 AI"的那条导出路径上出现(`note` 被置空时标 `true`)。
- `timeline` 自 schema 4 起搬到 `evidence.timeline`(§3.2.1 / §3.7);它是**宿主 + 客户端同一时间轴**,不是新的一份帧数据。
- `severity` 是 `round1` 过的毫秒数;`at` 是 ISO 字符串,`atPerfMs` 是 perf 毫秒 —— 两者靠 `env.perfOrigin` 换算。

### 3.4 `window` / `integrity` / `env` / `host`

```schema window v4 required
fromMs
toMs
preMs
postMs
from
to
```

```schema integrity v4 required
captureComplete
loafDropped
longTaskDropped
loafKept
longTaskKept
reasons
```

```schema env v4 required
domNodes
heapUsedBytes
instrumented
deep
precise
perfOrigin
viewport
utcOffsetMin
devicePixelRatio
hardwareConcurrency
visibility
```

```schema env v4 optional
armed
```

```schema host v4 required
at
snapshotAgeMs
eventLoop
```

`host` 整个可以是 `null`(没拿到宿主快照);`host.eventLoop` 也可以是 `null`。

`env.armed`(可选,1.1):这条事故是在一次「武装窗口」里采到的 —— 窗口内临时装了深录插桩 + 精确归因,宿主同时分段滚动采 CPU profile。**只在为真时出现**这个键;这段帧读数带着插桩开销,不能和默认档的事故直接比。`env.instrumented` / `env.deep` / `env.precise` 在武装期同样为 `true`(`armed` 只是把"这是临时开的那段时间"与"用户一直开着深录"分开)。

### 3.5 `summary`

```schema summary v4 required
worstFrameMs
worstFrameAt
frames
framesOver50Ms
framesOver100Ms
hiddenGaps
loafEntries
blockingMs
pkgCoverage
pkgVia
longTasksInWindow
interactionsInWindow
topScripts
streaming
visibility
```

```schema summary v4 optional
p50
p90
p99
worstFrameJs
worstFrameNeighboursMs
suspectedThrottle
visibleFreezeMs
visibleFreezeFrames
refreshHz
budgetMisses
```

可选那六个是"读方可以自己算"的:老包没有 `p50/p90/p99` 时从 `frames` 现算,没有 `worstFrameJs` / `suspectedThrottle` 时按 longtask / LoAF 与最差帧是否重叠现判 —— [`tools/inspect-incident.mjs`](../tools/inspect-incident.mjs) 就是这么做的,它同时兼容旧包。

后四个是 1.0 之后的**可选补丁字段**(加可选字段不升版本),老包没有就按"不知道"读,不要当 0:

- `visibleFreezeMs` / `visibleFreezeFrames`:窗口里 `gapReason === 'visible-freeze'` 的累计时长与条数。可见冻结**仍然计入 `hiddenGaps`**(旧字段的值没变);这两个字段只回答"其中多少是页面可见时冻住的"。
- `refreshHz`:从窗口内非 gap 帧的帧间隔中位估出的 **effective** 刷新率;样本不足、中位异常或结果不在 20–360Hz 时退回 **60**(不猜)。页面被浏览器压到 60fps 时,120Hz 屏也会报 60。
- `budgetMisses`:非 gap 帧里帧时长 > `1.5 × (1000 / refreshHz)` 的条数。它是"有没有掉过刷新预算"的计数,不是严重度;别拿它替代 `framesOver50Ms` / `framesOver100Ms`。

`hiddenGaps` 仍是**长间隙帧数**(含 `visible-freeze`;值没有变)。字段名是历史包袱,不要读成"页面隐藏次数";细分看 `visibleFreezeFrames`。

### 3.5.1 `frames[].gapReason`(可选元素键,1.0 之后)

只在 `gap: true` 的帧上出现;加它不升版本,老包没有这个键 = **不知道原因**,不要当 `hidden`。

| 值 | 判据 | 是不是页面冻结 |
|---|---|---|
| `hidden` | 这段时间页面不可见(`visibilitychange` / `visibilityState` 证据) | 否(只是没在测) |
| `visible-freeze` | 页面可见,且时间源没有跳变,或有 longtask / LoAF 与这段重叠 | 是;守夜层会因此起一次捕获 |
| `time-jump` | 页面可见,但 `Date.now()` 与 `performance.now()` 的跳变对不上(更像系统睡眠 / 时钟被改) | 否(不猜成冻结) |

`gap: true` 的既有语义不变:它仍表示"rAF 被挂起了,不是普通卡顿";`worstFrameMs` / `hiddenGaps` 的算法也没有改,可见冻结仍然**不**进 `worstFrameMs` —— 要看它请读 `visibleFreezeMs` / `visibleFreezeFrames`。

### 3.6 数组元素(元素级清单)

读方实际依赖的元素键;**加可选元素键不升版本**。

| 数组 | 必需键 | 备注 |
|---|---|---|
| `frames[]` | `t` `ms` | `gap: true` 表示 rAF 被挂起,不是卡顿;`gap` 键只在挂起帧上有。`gapReason`(可选,只在 gap 帧上)见下方 |
| `loaf[]` | `t` `dur` `blocking` `scripts` | `renderStart` / `styleAndLayoutStart` 只在浏览器给的时候有 |
| `loaf[].scripts[]` | `ms` `fn` `invoker` `invokerType` `charPos` `u` | `u` 是 `urls[]` 的下标,`-1` = 没有 URL;`pkg` / `pkgVia` / `file` / `line` / `lineVia` / `lineScope` 是**归因推断**的结果(fn / ms 是直接测量) |
| `longTasks[]` | `seq` `t` `at` `ms` `owner` `source` | `owner` 是包名或 `(unknown)`;`component` / `subtreeComponent` / `domComponent` 按插桩可用性出现 |
| `interactions[]` | `type` `name` `ms` `waitMs` `handlerMs` `isInteraction` | 只收 ≥ `WATCH_EVENT_MS` 的交互;`type: "element"` 在 DSH 上恒为 0 条 |
| `packages[]` | `pkg` `ms` `count` | 按包汇总的脚本耗时,降序 |
| `summary.pkgCoverage` | `resolved` `total` | 有名字的脚本占比 |
| `summary.topScripts[]` | `at` `u` `ms` `fn` `invoker` `invokerType` `charPos` `pkg` `pkgVia` `file` `line` `lineVia` `lineScope` | 与 `loaf[].scripts[]` 是同一批,按 ms 降序取前 5 |
| `urls[]` | — | 纯字符串数组(脚本 URL 表) |
| `baseline` | `p50` `p90` `p99` `max` `worstMs` `frames` … | 帧环**除本窗口之外**的分布;整段可为 `null` |

### 3.7 `evidence.timeline[]`(可选,1.0 / A4;schema 4 从 `incident.timeline` 搬来)

一个宿主 CPU profile 一段(当前实现最多一段)。键名与口径:

| 键 | 是什么 |
|---|---|
| `fromMs` / `toMs` / `from` / `to` | profile 覆盖范围与事故窗口的交集;`*Ms` 是 perf 毫秒(与 `incident.frames[].t` 同一坐标系),`from/to` 是 ISO 墙钟 |
| `profile` | `{ startedAt, endedAt, durationMs, samples }`;前两个是宿主的 `Date.now()` 锚点,`durationMs` 是 profile 自带跨度 |
| `alignment` | `{ basis, perfOrigin, offsetMs, errorMs }`;`errorMs` 是两端锚点跨度差(对齐不确定度的估计,不是保证) |
| `stall` | `{ fromMs, toMs, ms, basis }`;这条事故**最差那一帧**的区间(`basis: 'worst-frame'`);没有有效帧时退成 `'profile-intersection'` |
| `share` | `{ hostMs, hostPct, pageMs, pagePct, jsMs, nativeMs, idleMs, coveredMs, coveragePct, partial, basis }`;只在 profile 盖住 stall ≥50% 时出现。`hostPct = (jsMs + nativeMs) / stall.ms`;**`pagePct` 是剩余部分,不等于页面 JS 全忙**;`coveragePct < 100` 时 `hostPct` 是下界 |
| `shareOmitted` | `share` 不出现时说明原因(短于可测范围 / profile 没盖住 / 覆盖不足),不把"没采到"读成"宿主不忙" |
| `host.samples[]` | 宿主原始采样序列:`{ t, ms, fn, kind }`,`kind ∈ js / native / idle`;`t` 是样本结束的 perf 毫秒,`[t-ms, t]` 是它覆盖的区间。卡顿区间内的样本优先保留,总条数封顶并用 `omitted` 写明截掉多少 |
| `host` 其余 | `kept` / `omitted` / `leadingMs`(首样本被跳过的毫秒)/ `jsMs` / `nativeMs` / `idleMs` |
| `frames[]` | 窗口内的客户端帧序列(与 `incident.frames` 是同一批,只保留与 profile 交集重叠的):`{ t, ms, hostMs, hostPct, jsMs, nativeMs, coveragePct }`;`hostMs` 是与该帧 `[t-ms, t]` 重叠的宿主采样时间 |
| `armed` | 可选布尔,1.1 加。`true` = 这一段的 profile 来自**武装窗口内的滚动采样**(宿主每 10 秒一段、段间有几十毫秒空档),不是一次手动 `profileCpu()` 采样。**只在为真时出现** |
| `mode` | 可选字符串,1.1 加。`'ambient'` = 这一段的 profile 来自**后台低占空比滚动采样**(方向 2:宿主每 5 分钟采 1 秒、段间隔着几分钟,默认关)。**只在为真时出现**;两个标记都没有 = 手动 `cpuProfile()` 采的那一份 |

`timeline[]` 是**数组**,一段 profile 一段(不是每帧一条)。手动采到的那一份最多一段;滚动采样(武装窗口 / 后台采样)里,同一条事故窗口可能压住多段 —— 1.1 起 **`timeline[]` 可以有多段**,每段各自带 `fromMs` / `stall` / `share`,段内形状完全一样(读方按"逐段读"实现即可,不要假设只有一段)。`armed` / `mode` 是**来源标记**:取段优先级 武装 > 后台 > 手动,同一条事故只用一条路的段(不混着填);一条都不重叠时整个 `timeline` 键不出现。后台段很短(默认 1 秒)且段间隔着几分钟,所以它常常只盖住事故窗口的一角 —— `shareOmitted` 说"覆盖不足"是正常的,别读成"宿主不忙"。

读法:先看 `share.hostPct` 回答"最差这一帧宿主占多少",再看 `host.samples[]` / `frames[]` 自己复核(两段原始序列都在);`share.pagePct` 只能读成"不是宿主",不能读成"页面 JS 全忙"。对齐靠宿主 `Date.now()` 与页面 `performance.timeOrigin`:同一台机器上是同一时钟;跨机器访问时两侧系统时钟偏差不在这条公式里,不承诺 ≤1 帧。完整口径见 [reading-panel](reading-panel.md) 与包内 `context.howToRead`。

### 3.8 `evidence.armed`(可选,1.1)

```text
evidence.armed = {
  mode: 'armed-window',
  scope: '…这段读数带着插桩开销,不要和默认档的事故直接比',
  state: 'armed' | 'ended' | 'not-observed',
  windowSeconds, segmentSeconds, startedAt, endsAt, endedAt, reason,
  capturedDuringWindow, captured, restored,
  host: { phase, segments, profilesKept, stopReason, error }
}
```

- `state`:`armed` = 导出时窗口还开着;`ended` = 窗口已结束(附 `endedAt` / `reason`:`timeout` / `manual` / `disabled` / `deep-off`);`not-observed` = 这条事故自己带 `env.armed`,但本页面没有那次窗口的记录(刷新后读回的事故)。
- `capturedDuringWindow` 与 `incident.env.armed` 同一个事实:这条事故是不是在窗口里采的。
- `host.segments` 是宿主报告的已完成段数;`profilesKept` 是本页面真的取回并留在内存里的段数 —— 两个数不一样时说明取回没跟上,不是"没采到"。
- 键名与内部字段 1.1 起稳定,但**不冻**:读方需要的是"有没有这一段"与 `state` / `capturedDuringWindow`;其余随实现增减,不升 `incident.schema`。

### 3.9 `evidence.openCost`(可选,1.1)

```text
evidence.openCost = {
  note: '…单次读数是粗参照,不是回归证据',
  n, p50, p95,
  last: { ms, chars, warm, at }
}
```

**量的是什么**:用户在会话列表里点了一行(起点,t0)→ 目标会话的正文**到达可读状态**(终点)。这条读数回答"换一个大会话要等多久",它是 A3 实验室曲线的现场版,不是 A3 的重跑。

**起止定义**(两侧都只有 DOM 事实,没有事件、没有路由):

| 端 | 判据 |
|---|---|
| 起点 | `document` **capture 阶段**的 `click`,落点 `closest('[data-row-key^="session:"]')`,且该行的 `aria-selected` **不是** `true`(点已选中的行不换会话) |
| 终点 | `[data-conversation-content][data-conversation-session="<id>"]` 节点存在 **且** 其 `textContent.length ≥ 1200` **且** 该行 `aria-selected="true"` —— 三个事实**同时**成立才结算 |

- 为什么是"事实组合"而不是"再稳定几帧":正文 DOM 是虚拟化的(实测每次打开只挂 12K–51K 字符的一屏),滚动 / 回收会让字符数上下跳;要求稳定会把终点推到超时。这一条只回答"用户那一屏正文出现了没有"。
- **不做**"哪个会话更快"的对比:样本里**没有会话标题 / ID / 哈希** —— 只按时间顺序留 ring,所以这一层在结构上无法定位到具体会话。

**读法(文案纪律,读方也必须这么说)**:

1. **单次读数是粗参照,不是回归证据**。同一次打开内,页内终点与 A3 的 CDP 口径差 ≤0.7ms(18/18 次);但**跨运行**的中位本身就抖 ±20~70ms。所以"昨天打开 4.1s、今天 4.4s"不能说明变慢。
2. `last` 是**时间上最近**的一次,不是最差的;要看尾部看 `p95`。
3. `n < 20` 时 `p95` 只是"看到过的下界"(最近秩分位在样本少时宁愿写小,不插值)。
4. `ms` 是端到端(含点击到浏览器交出那一帧的排队);**它不与 `incident.summary` 的任何帧时间相加**,两者窗口不同。

**字段**:

| 键 | 含义 |
|---|---|
| `note` | 上面这套口径的原文,随包走(文件离开现场后仍能自证) |
| `n` | ring 里的样本数(≤20) |
| `p50` / `p95` | 最近秩分位(毫秒,`round1`);没有样本时这个键根本不存在,不是 `null` |
| `last.ms` | 最近一次的端到端毫秒 |
| `last.chars` | 终点那一刻的正文字符数 —— **只读长度,不读内容** |
| `last.warm` | `true` = 点击那一刻目标会话的正文节点已经在 DOM 里(切换,不是首次打开);`false` = 真·打开 |
| `last.at` | ISO 墙钟时刻 |

**取消路径**(三条,都不记样本,只加内部计数):30s 超时 / 又点了一次会话行(含点回已选中的行)/ HUD 被关。实现上共用一处释放(observer `disconnect` + `cancelAnimationFrame` + `clearTimeout`),所以不会叠出多个观察器。

**它是导出时刻的读数**:与 `evidence.recorder` 同一条规矩,不属于这条事故的窗口。

---

## 4. `capabilities()`(schema 2)

能力矩阵是"这一层采到了没有"的**唯一事实来源**:`capabilityMissing()`、导出件与面板都读它。

### 4.1 叶子路径

```schema capabilities v2 required
schema
selfCost
renderer.frames
renderer.loaf
renderer.longTasks
renderer.scriptAttribution
renderer.domWrites
renderer.interactions
renderer.elementTiming
host.eventLoop
host.events
host.cpuProfile
link.rtt
link.throughput
```

```schema capabilities.unobserved v2 required
gpu-compositor
electron-main
raw-source-lines
frame-inner-order
devtools-trace
```

**加叶子可以**(新增一条"采到了/没采到"的说明),**删叶子或改 `state` 取值域是契约破坏**。

- `selfCost` 是 `selfStats()` 给的记录器自身开销(`p99` / `max` / `samples` / `phases` / `budget`,见 §3.2),与 `evidence.recorder` 同一份读数:能力矩阵声明"这一档采到了什么",同时声明"测量本身贵不贵"。它与 `evidence.recorder` 一样是**导出时刻**的读数,`samples = 0` 是"还没采到",不是零成本。

### 4.2 每个叶子的形状

```
{ state: 'on' | 'degraded' | 'off' | 'unsupported', provenance: 'measured' | 'inferred' | 'unknown', reason: string }
```

- `state` 只认这四个值;`degraded` 是"采到了但有折扣"(采样 / 合并批次 / 只拿到一部分)。
- `provenance` 只认三档,与包内每条证据的"出处"同一套词:直接测量 / 归因推断 / 无法确认。
- `reason` 是**给人看的一句话**,可以是空字符串 —— 不要按它的措辞做程序判断(前缀那套只适用于 `missing`)。

### 4.3 `unobserved`

`[{ id, reason }]`,每个 `id` 是"页面上没有 API、本插件明确不看"的一层。**加条目不升版本**(读方按"多了一条看不到的东西"读)。

---

## 5. `missing[].code` 与 `category`

schema 4 起 `context.missing` 是 `{ code, category, detail }` 数组:`category` 五档 `unsupported` / `disabled` / `not-observed` / `structural` / `incomplete`,`code` 对应旧版的 `前缀:`(`summary.md` 仍以 `- code:detail` 呈现,与 `context.missing` 同源)。老包(schema ≤3)的 `prefix:说明` 字符串按冒号前那段查同一张表的 `code` 列,类别按 `category` 一列读;新包读 `item.code`,不要自己 split 冒号。

分类表**只有一个来源**:[诊断 Skill §2.6](../skills/dsh-perf-diagnosis/SKILL.md) 那张表 —— 它由 `tools/gen-prefix-table.mjs` 从 `capabilityMissing()` 生成(`--check` 进 CI,手改 / 没重跑生成器都会红);分类与读法是人写的判断,前缀集合由代码决定。第二道网是 `tests/logic.mjs` 的双向断言。

本文不复述那张表 —— 复述过一份就必然会漂。读方要遵守的只有三条:

1. `code` 是类别标识,不是错误码;
2. 同一个 `code` 可能落在不同 `category`,必须同时读 `category` 与 `detail`;
3. 新 `code` 随时可以加(**不升版本**);删 / 改名 = 破坏,除非先有两个 minor 不再生成。

---

## 6. 四份文件

```schema pack.files v3 required
manifest.json
summary.md
incident.json
README.md
```

- 顺序 = `buildPack()` 的顺序 = `manifest.files` 的顺序(`tests/logic.mjs` 有一条断言钉住)。
- **读方按名字找文件**:v1 的包里 `manifest.json` 写在第二位。
- `summary.md` 固定五段(摘要 / 最可能的假设 / 缺失的证据 / 下一步验证 / 元信息),语言跟随页面;它的结论、假设、缺失与 `incident.json` 的 `context.diagnosis` / `context.missing` 由 `diagnosisOf()` 一处产出(同源)。`README.md` 只讲这份包是什么、隐私口径。

---

## 7. 版本策略

### 7.1 什么时候升

| 改动 | 升版本? | 旧读方怎么办 |
|---|---|---|
| 加**可选**键 / 加新叶子 / 加 `unobserved` 条目 / 加新 `missing:` 前缀 | **不升** | 忽略未知字段,照常读。⚠️ 但"可选"不等于"可以只写进文档":每个可选键都得有代码路径产出它(否则它不是可选,是**不存在**),§8 那条样本并集断言会红 |
| 加**必需**键 | 升 | 旧包没这个键 → 按"不知道"读,不许当默认值 |
| 删键 / 改名 / 改单位 / 改 `null` 的含义 / 改枚举取值 | **升** | 旧读方遇到不认识的版本:说明差异,继续读它能认的键 |
| 把可选键改成必需 | 升 | 同上 |

**"冻结"不等于"不许更好"**:允许"加可选字段 + 加新前缀 + 加新读接口";不允许把已有的名字挪走、把单位从累计改成每秒、把 `null` 从"不知道"改成"没有"。

### 7.2 旧包怎么读(四步)

1. **看 `kind`**:不是 `dsh-perf-hud-diagnostic-pack` / `perf-hud-incident` 就不是本插件的包,别硬读。
2. **比版本**:`schemaVersion` / `schema` 小于当前 → 按本文件的可选键读(缺的按"不知道");大于当前 → **说差异**(`versionGap`),只读自己认得的键,不猜新字段。
3. **核必需键**:§2~§4 里 `required` 的键缺一个就是坏包 —— 读方必须**拒绝**并点名缺的是哪个,不许当成"没有数据"继续渲染。
4. **按名字取文件**、按前缀读 `missing`,不按下标、不按顺序。

### 7.3 已经发生过的变更(历史,不再发生)

| 版本 | 改了什么 |
|---|---|
| incident `schema: 1` → `2` | 脚本 URL 从每条脚本里抽成 `incident.urls` + `scripts[].u` |
| incident `schema: 2` → `3` | 加 `incident.integrity`(窗口完整性:到底采全没有) |
| manifest `schemaVersion: 1` → `2` | 加 `manifest.complete` 与 `manifest.incident.integrity`(都来自上面那条) |
| manifest `schemaVersion: 2` → `3` / incident `schema: 3` → `4` / capabilities `schema: 1` → `2` | `context.missing` 改结构化 `{code, category, detail}`;新增 `context.diagnosis` 与 `capabilities.selfCost`;可选证据附件统一进 `evidence{}`(`incident.timeline` 移到 `evidence.timeline`),summary.md 与 incident.json 同源 |
| 旧读方遇到不认识的版本 | 说明差异,按 §7.2 只读自己认得的键 |
| 不升版本的加字段 | `context.hostCpuProfile` / `context.recorder`(0.9.x)、`summary.worstFrameJs` 一类的派生读数、`incident.timeline`(1.0 / A4)、`frames[].gapReason` + `summary.visibleFreezeMs/visibleFreezeFrames/refreshHz/budgetMisses`(1.0 之后)、`context.history`(30 天日聚合)、`context.armed` 与 `context.openCost`(1.1)、`timeline[].mode` + `context.hostSampling`(1.1,方向 2 后台宿主采样)、`recorder.phases` 新增的 8 个常开分相与 `recorder.budget`(2.0.x 全量分相自计时)—— 都是**可选**,老包里没有照样读 |
| 不升版本的删字段 | `manifest.dshVersion`(0.9.0)—— **违反本节规则的那一条**,已记进 [REVIEW](../REVIEW.md) §2;以后不许再这样 |

---

## 8. 这份文件被谁钉住

| 断言 | 位置 | 挡什么 |
|---|---|---|
| `manifestFor()` 的键集合 == §2 的清单(`manifest.json` + `manifest.incident`) | `tests/logic.mjs`「契约冻结:manifestFor() 的键集合…」 | 代码加/删键而文档没动 |
| **文档里的每个键都真的有出产方**,`required` 与 `optional` 都算(样本并集 == required ∪ optional;16 个块逐块核) | `tests/logic.mjs`「契约冻结:文档 optional 键也有出产方…」 | 文档多写一个代码永不产出的键(以前只有单向:代码 → 文档) |
| `buildPack()` 的四份文件顺序 == `manifest.files` == §6 | `tests/logic.mjs`「诊断包:manifest 里描述的 files 顺序…」 | 顺序不一致(读方按下标就会读错) |
| 包内三个版本号 == §0 表里的版本 | `tests/logic.mjs`「契约冻结:包内版本号与清单同步…」 | 升了 `PACK_SCHEMA_VERSION` 却没改清单 |
| `evidence{}` 与 `context.diagnosis` 也按文档清单核出产方 | `tests/logic.mjs`「契约冻结:文档 optional 键也有出产方…」 | 文档写了代码永不产出的附件键 |
| 上一版(`manifest` v1 / `incident` v2)以及 0.9.0 真包(`manifest` v2 / `incident` v3)仍能读出摘要与能力矩阵 | `tests/compat.mjs` | 老包被新读方弄坏 |
| 缺一个必需键 → 读方必须拒绝,并点名缺的是哪个 | `tests/compat.mjs` | "少了一半还静默通过" |

改这份文件之后跑:`npm test`(含 `compat`)、`npm run docs:check`。
