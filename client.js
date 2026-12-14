/**
 * dsh-perf-hud — 浏览器端性能 HUD(纯客户端)。
 *
 * 浏览器半由七个文件组成(DSH 的包内分片,零构建):
 *   client.js        采集 / 归因 / 守夜捕获 / 宿主探针 / apply(+ 模型层同步包装)
 *   client.model.js  证据链 / 能力矩阵 / 可能原因 / 诊断包 / 视图模型(159 个函数)
 *   client.watch.js  守夜层:observer 回调 / 事故组装 / 落盘
 *   client.i18n.js   中英词典(纯数据,键数见 tests/logic.mjs 的断言)
 *   client.ui.js     渲染层(四视图 + 各 block)
 *   client.pack.js   zip(store 模式)
 *   client.tools.js  隔离实验(首次调用才加载)
 * 分片用 require.async 装载、factory(require) 注册;依赖一律显式传入
 * (createModel / createUi / createToolsApi),不做反向 import。
 *
 * Host 侧(index.js)是可选的:它只提供 perf_hooks 事件循环采样与一个
 * /api/dsh-perf-hud/host 路由(事件循环读数、session/event 到达延迟、bundle
 * 读写代理)。宿主半没加载时面板照常工作,只是那三处显示不可用并写明原因。
 * 仪表固定在右下角(实时 fps + 插桩状态药丸),展开后是完整面板。
 *
 * 四项测量:
 *   1. FPS      —— 自己的 rAF 循环(走原生 rAF,不自我归因),1 秒滚动窗口
 *   2. Longtask —— PerformanceObserver({ entryTypes: ['longtask'] }),近 60 秒最差一次
 *   3. 归因     —— 包住 setTimeout / setInterval / requestAnimationFrame 三个调度点,
 *                  在"调度时"抓 CallSite 栈,取最上层 /plugins/... 帧里的插件 id;
 *                  累计每插件回调次数与回调同步耗时,面板给 Top3 + 其余
 *   4. DOM      —— 节点总数(减掉 HUD 自身子树)+ 会话列表 / 消息区两个容器的新增速率
 *
 * 为什么归因要自己插桩:本版本(0.2.0-rc.2)的客户端不往 DOM 上打 data-dsh-plugin,
 * 插件脚本是以懒加载 <script> 装载的,URL 形如
 *   plugins/??<包名>/client.js&rev=<hash>       ← 一包一条 combo(正常情况)
 *   /plugins/<包名>/<分片>.js?rev=<hash>         ← 包内分片
 *   plugins/??a/client.js,b/client.js&rev=<h>    ← 启动批(本版本只 preload,不执行)
 * 所以"当前代码属于哪个插件"只能从脚本 URL 反推,而 URL 只在栈帧里。
 *
 * 依赖:react(浏览器模块表提供)。除此之外零运行时依赖。
 */
window.__ModuleLoader__.load({
	id: 'dsh-perf-hud',
	factory: (require) => {
		const React = require('react');
		const h = React.createElement;

		const PKG = 'dsh-perf-hud';
		const NS = 'perf-hud';
		const LS_RING = 'dsh-perf-hud:ring:v1';
		const LS_ON = 'dsh-perf-hud:on';
		const LS_UI = 'dsh-perf-hud:collapsed';
		const RING_MAX = 500;        // 环形缓冲条数(1 条/秒 ≈ 8 分钟)
		// 常开档落盘:内存里仍留 500 条,但 localStorage 只留最近 120 条(≈52KB)且 60 秒写一次 ——
		// 旧实现每 5 秒全量重写 500 条(≈217KB),让「测量工具自己」成了被测对象的一部分。
		// 写前按序列化后的 UTF-16 码元数量一次大小,超预算就从最旧的再丢;读方仍认 { v:1, samples }。
		const RING_PERSIST_MAX = 120;
		const RING_PERSIST_BUDGET = 60 * 1024;
		const RING_ENVELOPE_OVERHEAD = 64;   // {"v":1,"savedAt":…,"samples":[]} 这类外壳的余量
		const FLUSH_INTERVAL_MS = 60000;     // 常开落盘周期(原 5 秒)
		// 30 天聚合是另一套数据(每天几十字节、按天累加),不跟 60 秒的 ring flush 一起放宽:
		// 它有自己的 5 秒定时器,写前按 dirty 标记去重 —— 5 秒是 W5 当初承诺的落盘粒度。
		const HISTORY_FLUSH_MS = 5000;
		const TOP_N = 3;             // 面板展示的插件条数
		// 「包 × 来源」摘要里两个名字各自的字符上限:摘要那一行是 label(不收缩)+ value(右对齐),
		// 不截断就会折成参差的两行(实测 `dsh-client-ui-renderer · DOMWebSocket.onmessage 1234ms` = 53 字符)
		const CROSS_SUMMARY_NAME_MAX = 14;
		const CROSS_SUMMARY_SRC_MAX = 15;
		const EVIDENCE_MAX = 4;      // 「可疑脚本」那一块最多列几条(再多就不是"缩小范围"而是列清单了)
		const LT_WINDOW_MS = 60000;  // longtask 观察窗口
		const RECENT_MAX = 256;      // 用于 longtask 归因的最近回调(含仍在执行的)
		const MUT_SAMPLE = 10;       // DOM 写入归因:每 10 次抓一次栈
		const MUT_TOP = 2;           // 面板展示的 DOM 写入者条数
		const BUNDLE_PREFIX = 'bundle:';       // 多包合并 URL 的 key 前缀
		const LS_DEEP = 'dsh-perf-hud:deep';
		const LS_PRECISE = 'dsh-perf-hud:precise';
		// 后台宿主采样的开关(**默认关**):只存 localStorage,不进 profile(与深录 / 精确归因同一条)。
		const LS_AMBIENT = 'dsh-perf-hud:ambient';
		const LS_MAP = 'dsh-perf-hud:map';     // 按 rev 缓存的 section 分段表
		const LS_MAP_INDEX = 'dsh-perf-hud:map:index';   // 上面那些键的 LRU 索引(只留最近 N 个 rev)
		const MAP_CACHE_MAX = 8;
		const LS_MARKS = 'dsh-perf-hud:marks';
		const LS_GROUPS = 'dsh-perf-hud:groups';
		const LS_INCIDENTS = 'dsh-perf-hud:incidents:v1';   // 守夜层留存的事故(要活过刷新)
		// 诊断上下文(看实时 / 看哪条历史事故 / 看事故里的哪一帧)。它是**界面状态**,与事故包分开存:
		// 事故落盘只在切片那一刻写一次,而用户来回切换上下文不该逼着再抓一次事故。
		const LS_WATCHUI = 'dsh-perf-hud:watchui:v1';
		const LS_VIEW = 'dsh-perf-hud:view:v1';        // 只存视图名 / 标签页 / 趋势窗口,不存读数
		const LS_POS = 'dsh-perf-hud:pos:v1';          // 用户拖过之后的面板左上角(没有键 = 停默认右下角)
		const TALLY_TREND_SHORT_MS = 3600000;          // 主界面「最近 1 小时」
		const TALLY_TREND_LONG_MS = 86400000;          // 主界面「最近 24 小时」
		const LS_SESSIONS = 'dsh-perf-hud:sessions:v1';     // A2 跨会话基线(每个会话一条,只进导出件)
		const SESSION_KEEP = 20;                            // 跨会话基线保留最近几个会话
		// 面板根节点 id 与它自己的控件态样式表 id:纯 CSS 的 hover / focus / disabled 靠它们生效
		const ROOT_ID = 'dsh-perf-hud-root';
		const STYLE_ID = 'dsh-perf-hud-style';
		const HOST_ROUTE = '/api/dsh-perf-hud/host';
		// 宿主进程的 CPU 采样(按需、单飞)。时长口径与宿主半的 clampSeconds 对齐:
		// 默认 5 秒、夹在 [0.1, 30] —— 两边各夹一次,免得"面板说 5 秒、宿主采了 30 秒"。
		const HOST_PROFILE_SECONDS = 5;
		const HOST_PROFILE_MIN_SECONDS = 0.1;
		const HOST_PROFILE_MAX_SECONDS = 30;
		const HOST_PROFILE_CHOICES = [1, 5, 10];      // 面板给的三档(1 秒 ≈ 82KB 的 .cpuprofile)
		const HOST_PROFILE_POLL_MS = 250;             // 轮询宿主 running 的间隔
		const HOST_PROFILE_POLL_GRACE_MS = 5000;      // 采样结束后的余量:收尾 + 一次回执往返
		const HOST_PROFILE_RAW_MAX = 524288;          // 原始 .cpuprofile 随包上限(512KB),超过只带汇总
		const HOST_PROFILE_TOP = 12;                  // 汇总里最多列几条"自身耗时"最高的函数
		// A4 同一时间轴:每个 profile 段最多带多少条宿主原始采样(卡顿区间内的优先),以及
		// profile 至少盖住卡顿帧多少比例才给"宿主占比" —— 低于它宁可不给数字,免得把
		// "没采到"读成"宿主不忙"。
		const TIMELINE_SAMPLE_MAX = 4000;
		const TIMELINE_MIN_COVERAGE = 0.5;
		// 武装窗口(方向 4 的「武装深录」+ 方向 2 的按需版):用户点一次,只在这段时间里装深录
		// 插桩 + 精确归因,宿主同时按 `ARMED_SEGMENT_SECONDS` 分段滚动采 CPU profile。窗口由
		// 客户端给定、宿主到点自己停,所以页面关掉也不会把采样留在宿主里。四个数都在这一处:
		const ARMED_WINDOW_SECONDS = 60;      // 面板按钮就是「武装 60 秒」
		const ARMED_SEGMENT_SECONDS = 10;     // 宿主一段 10 秒:盖住一次典型事故窗口(前摇 10 + 后摇 3)
		const ARMED_MIN_WINDOW = 0.5;         // 下限只为离线套件能在毫秒级复跑状态机
		const ARMED_MAX_WINDOW = 120;
		const ARMED_MIN_SEGMENT = 0.1;
		const ARMED_MAX_SEGMENT = 30;
		const ARMED_SEGMENTS_MAX = 12;        // 与宿主 ARMED_SEGMENTS_MAX 同一条上限
		const ARMED_TICK_MS = 1000;           // 倒计时刷新 + deadline 检查(正常结束路径)
		const ARMED_SYNC_MS = 2000;           // 取回已完成宿主段的间隔(增量取,空回执很小)
		const ARMED_WAKE_MS = 1500;           // 窗口关掉后等最后一段收尾的重试间隔(最多 3 次)
		// 后台低占空比滚动采样(方向 2 的常开版,**默认关**)。间隔 / 段长 / 留几段**只在宿主那一处**
		// 定义(那三个数写在 index.js 的 AMBIENT_*),客户端一个都不复制:面板读宿主回执里的值,
		// 事故包也照抄回执 —— 两边各写一份迟早会漂成"文档说 5 分钟、宿主采 5 秒"。
		// 这里只有一个兜底:宿主没回 keep 时客户端按几段留(正常永远用不上)。
		const AMBIENT_KEEP_FALLBACK = 3;
		const RTT_INTERVAL_MS = 10000;
		const LOAD_INTERVAL_MS = 60000;
		// 宿主快照超过 2.5 个轮询周期就算过期(轮询是 10s;留一次重试的余量)。
		const HOST_STALE_MS = RTT_INTERVAL_MS * 2.5;
		const LOAD_BYTES = 65536;
		const MUT_WINDOW_MS = 2000;            // fiber 归因只看最近 2 秒被改动的节点
		const BASELINE_MS = 60000;
		const STEP_MS = 60000;         // 隔离实验:每个候选"关闭后"的测量窗口
		const BRACKET_MS = 30000;      // 隔离实验:每个候选前后各打一次基线(对照 + 噪声采样)
		const EXPERIMENT_IDLE_WAIT_MS = 300000;   // 开跑前最多等 5 分钟,等会话空闲(流式窗口不可比)
		const EXPERIMENT_LOAD_BURN_MS = 8;        // 合成负载:每拍燃烧的毫秒数
		const EXPERIMENT_LOAD_PERIOD_MS = 250;    // 合成负载:两拍之间的间隔
		const IDLE_GAP_MS = 3000;
		const EXPERIMENT_MAX_CANDIDATES = 4;   // 隔离实验最多测几个候选(每个 ≈90 秒:60s 窗口 + 前后基线)
		// 守夜层(默认常开、不插桩):帧级环形缓冲 + LoAF 观察器 + 最差 N 次事件留存。
		// 它要解决的不是"读数更全",而是"卡顿发生时你没在看,事后还能把那 10 秒捞回来"。
		const WATCH_FRAMES = 12000;            // 帧级环形缓冲条数(60fps ≈ 3.3 分钟)
		const WATCH_LOAF_MAX = 200;            // 保留多少条长动画帧
		const WATCH_SCRIPT_MAX = 12;           // 一条长动画帧最多记多少个脚本
		const WATCH_INCIDENT_MAX = 10;         // 全局最差档:自动留存最差几次(真正的天花板是 WATCH_PERSIST_MAX_BYTES)
		const WATCH_DAILY_DAYS = 7;            // 每天最差档:最多留最近几天的"当天最差一条"
		const WATCH_RECENT_MAX = 3;            // 最近档:不管严重度,最近这几次也留下 —— 刚发生的那几下才有用
		// 三档并集的上限。单靠全局最差那一档不行:实测一次会话「捕获 40 · 丢弃 38」,
		// 最差 10 条会全挤在同一小时里,于是"昨天下午那次卡"永远留不下来;
		// 最近档补的是另一件事:100–150ms 的小现场永远挤不进最差榜,而它才是"刚才那一下"。
		const WATCH_KEEP_MAX = WATCH_INCIDENT_MAX + WATCH_DAILY_DAYS + WATCH_RECENT_MAX;
		const WATCH_PRE_MS = 10000;            // 前摇:事件发生前的 10 秒
		const WATCH_POST_MS = 3000;            // 后摇:事件发生后再等 3 秒才切片
		const WATCH_TRIGGER_MS = 100;          // 帧间隔 / blockingDuration 越过它就起一次捕获
		const PICK_MIN_MS = WATCH_TRIGGER_MS;   // 翻帧清单的下限:blocking ≥ 它才值得回看(与守夜触发线同一条)
		const WATCH_GAP_MS = 1000;             // 帧间隔超过它视为 rAF 挂起:是间隙,不是卡顿
		// 间隙不是一种东西:标签页隐藏、系统睡眠、页面可见但冻结,三者都表现为 rAF 隔了很久才回来。
		// 只按 delta 一律当"隐藏"会静默漏掉**可见冻结**里最坏的一帧(实测 2s busy-loop:
		// LoAF 能起一次捕获,但 summary.worstFrameMs 只有 16.7ms —— 最坏的一帧被剔掉了)。
		// 这里只做分类,不改 gap:true 的既有语义;可见冻结仍进 hiddenGaps(旧字段值不变)。
		const WATCH_TIME_JUMP_MS = 250;        // 墙钟与性能时钟的跳变差超过它 → 更像睡眠 / 时钟跳变
		const REFRESH_MIN_SAMPLES = 20;        // 少于这么多帧不估刷新率,退回 60Hz(估不准不猜)
		const REFRESH_BUDGET_RATIO = 1.5;      // 帧时长 > 1.5× 刷新预算 ⇒ 记一次 budget miss
		const GAP_REASON_NAME = ['', 'hidden', 'visible-freeze', 'time-jump'];
		const GAP_REASON_CODE = { hidden: 1, 'visible-freeze': 2, 'time-jump': 3 };
		const WATCH_REACTION_MS = 3000;        // 手动标记时回退的"人的反应时间"
		// 渲染型卡顿自测(stress):一次同步提交里塞 N 个节点 + 显式燃烧,给三条腿造受控输入。
		// 观察窗口必须异步等:longtask 由 PerformanceObserver 在任务结束后才投递。
		const STRESS_DEFAULT_NODES = 8000;
		const STRESS_MAX_NODES = 80000;
		const STRESS_DEFAULT_BURN_MS = 80;
		const STRESS_MAX_BURN_MS = 500;
		const STRESS_OBSERVE_MS = 1200;        // 这段时间内到的 longtask / DOM 写入算这次自测的结果
		// 历史回放条最多画多少列:一条事故窗口(13 秒)可能有几百帧,一帧一个 DOM 节点会把
		// "画条子"变成面板自己的开销。每列取该列里**最差的那一帧**(所以尖刺不会被平均掉),
		// 并把那一帧的引用留在格子里 —— 点击、选中、高亮都必须映射回**真实记录**,不合成帧。
		const REPLAY_COLS = 240;
		// A4:交互延迟(event timing)。只收 ≥100ms 的 —— 与守夜同一条线,而且要的不是全量事件流
		// (mousemove/keydown 那种量级会把环形缓冲冲掉)。element timing 走同一个观察器。
		const WATCH_EVENT_MS = 100;
		const WATCH_EVENT_MAX = 200;           // 交互计时的环形上限
		// ── 捕获计数(与"留存了几份详细现场"是两件事,所以两套数据)──────────────
		// 留存清单受容量限制(最差 10 条 + 每天 1 条),它的条数**不能**当"发生了多少次卡顿";
		// 所以另起一份轻量计数:每分钟一个 6 元数组的桶,只留最近 24 小时,再按天汇总 30 天。
		// 七个计数在桶里的下标(数组比对象省一半体积:24h 最多 1440 个桶)。
		// `triggered` = 起过几次捕获(一串触发只算一次);`captured` = 切成了几份现场;
		// `coalesced` = 被并进同一串的触发数(**不是次数,是这一串有多密**)—— 三者的区别见 tallySum。
		// ⚠️ 实测踩过:一开始把"检测到"写成 `captured + coalesced`,真页面上一次卡顿在后摇窗口里
		// 每帧都会触发一次,于是**一次停顿被记成 18 次**,连"卡了几次"都答不了。
		const TALLY_FIELDS = { triggered: 0, captured: 1, coalesced: 2, dropped: 3, failed: 4, worstMs: 5, trimmed: 6 };
		const TALLY_BUCKET_MS = 60000;         // 桶的粒度:一分钟
		const TALLY_MINUTES = 1440;            // 分钟桶只留最近 24 小时
		const TALLY_DAYS = 30;                 // 按天汇总留最近 30 天
		const TALLY_SAVE_DELAY_MS = 2000;      // 一次卡顿里 coalesced 会被连加很多次,落盘要合并
		const LS_TALLY = 'dsh-perf-hud:tally:v1';
		// ── 30 天趋势(方向 5):每天一条聚合,不存原始帧 ─────────────────────
		// 与 tally 的日桶是两件事:tally 记"发生了几次",这里记"帧有多慢 / 采了多久 / 场景分布"。
		// 分位不存原始帧:用固定直方图桶,报桶的上沿(粗参照,不是回归判定)。
		const LS_HISTORY = 'dsh-perf-hud:history:v1';
		const HISTORY_DAYS = 30;
		const HISTORY_EDGES = [16.7, 20, 33.3, 50, 100, 200, 500, 1000, 2000];   // 10 档:≤16.7 … >2000
		const HISTORY_FIELDS = { activeSec: 0, activeMin: 1, frames: 2, worstMs: 3, incidents: 4, streaming: 5, idle: 6, lastSec: 7, lastMin: 8, hist: 9 };
		const HISTORY_LEN = HISTORY_FIELDS.hist + HISTORY_EDGES.length + 1;
		const HISTORY_MAX_MS = 500;     // sparkline 画满高度的那天 p99(再高也只是画满;具体数值看悬停)
		const HISTORY_HEIGHT = 18;
		// ── 现场「打开 / 切换会话」耗时(方向 3,1.1)────────────────────────────
		// 起点:document capture 阶段的 click,落点必须是会话行(`data-row-key^="session:"`)且
		// **不是当前已选中的那一行**(点已选中的行不换会话,计时没有意义)。
		// 终点:目标会话的正文节点出现 + 正文 ≥1200 字符 + 该行 aria-selected=true —— 三个条件
		// 都是直接可观察的事实,不订阅任何"打开/切换"事件(本版本没有),也不看路由。
		// ⚠️ 不做"连续 N 帧稳定"判定:正文 DOM 是虚拟化的,滚动 / 回收会让字符数上下跳,要求稳定
		// 会把终点推到超时;这里只回答"用户那一屏正文出现了没有"。
		const SESSION_ROW_PREFIX = 'session:';   // 会话行的 data-row-key 前缀(唯一的"会话身份"来源)
		const OPEN_ROW_SELECTOR = `[data-row-key^="${SESSION_ROW_PREFIX}"]`;
		// 正文容器:内容节点自己带 `data-conversation-content` + `data-conversation-session="<id>"`。
		// ⚠️ 这两个属性只用来**定位**;id 不读进样本、不进包(见 openCostContext 的 note)。
		const OPEN_CONTENT_SELECTOR = '[data-conversation-content][data-conversation-session]';
		const OPEN_MIN_CHARS = 1200;          // 正文到这个字符数才算"交付"(更小的会话本来就不进这条读数)
		const OPEN_TIMEOUT_MS = 30000;        // 单次等待上限:超过就干净取消,不记样本
		const OPEN_RING_MAX = 20;             // 环形缓冲只留最近 20 次(与跨会话基线同一个量级)
		const OPEN_PROBE_MS = 120;            // 正文字符数最多每 120ms 读一次(**不每帧读整棵树**)
		const OPEN_SCAN_MS = 1000;            // 文档级兜底扫描的间隔(观察器只扫新增子树,兜底才扫全文档)
		const OPEN_POLL_MS = 120;             // 没有 MutationObserver 时的兜底节拍
		const WATCH_PERSIST_MAX_BYTES = 3145728;  // 事故落盘的字节上限(超了丢最弱的)。2MB 只能装 ~20 条小包;
		// 3MB 给"最近 3 档"留出余地,同时给同源的 map 缓存留位置 —— 每个源 localStorage 常见 5MB(Chrome ~10MB)
		/** React 自身的容器型具名组件:不是"谁在渲染"的答案,走查时跳过。 */
		const REACT_INTERNAL = new Set(['Fragment', 'Suspense', 'StrictMode', 'Profiler', 'ForwardRef', 'Memo', 'Provider', 'Consumer', 'Root', 'Anonymous']);

		const W = window;
		// 自测要的是"一次同步提交"里的重负载。React 18 默认会把长渲染时间切片,
		// 切片之后每片都很小 → 根本不会出现 longtask(实测点自测卡在"进行中"就是这个)。
		// react-dom 的 flushSync 能强制同步提交;模块表里拿不到就如实退化,并在面板写明。
		let flushSync = null;
		try {
			const reactDom = require('react-dom');
			if (reactDom !== null && reactDom !== undefined && typeof reactDom.flushSync === 'function') flushSync = reactDom.flushSync;
		} catch (error) {
			flushSync = null;
		}
		// 原生调度器:插桩前后都从这里取,保证能恢复、且自身循环零开销。
		const natives = {
			setTimeout: W.setTimeout.bind(W),
			clearTimeout: W.clearTimeout.bind(W),
			setInterval: W.setInterval.bind(W),
			clearInterval: W.clearInterval.bind(W),
			requestAnimationFrame: W.requestAnimationFrame.bind(W),
			cancelAnimationFrame: W.cancelAnimationFrame.bind(W),
		};

		// ───────────────────────── 有 deadline 的同源读取 ─────────────────────────
		// 参考点:官方 Inspector 的每个异步都有显式上限(startup/clientRuntime/query timeout),
		// 而且已关闭的 generation 不许再发布迟到结果。这里同一套纪律:
		//   · 所有会 pending 的 fetch 都走 fetchTextWithin / fetchJsonWithin,各自有命名上限;
		//   · stop() 会 abort 当前代(state.render.abort),旧代(state.render.epoch 变了)的结果一律丢弃;
		//   · 失败只写 timeout / cancelled,不把"永远 text-pending"留在面板上。
		const FETCH_TIMEOUT_MS = { host: 5000, bundle: 30000, map: 20000, script: 20000, probe: 30000 };

		// ───────────────────────── 归因:script URL → 插件 id ─────────────────────────
		// 默认栈深 10 帧,插件把调度藏在几层包装后面时会丢归属;抬到 30 帧。
		// 只影响错误对象的栈深度,不影响性能测量本身。
		if (typeof Error.stackTraceLimit === 'number' && Error.stackTraceLimit < 30) Error.stackTraceLimit = 30;

		const PLUGIN_URL = /(?:^|\/)plugins\/(?:\?\?([^&]+)|((?:@[^/?#]+\/)?[^/?#]+)\/[^?#]*)/;

		// ─────────────── A. 精确归因:合并 bundle 的 indexed sourcemap 分段表 ───────────────
		// 合并包里没有 sourceURL 边界标记,唯一可靠的边界是它自带的 indexed sourcemap:
		// sections[i].offset.line 是该包源码在合并文件里的起始行(0-based),sources[0] 指向
		// /plugins/<包>/…。V8 的 CallSite 行号是 1-based,换算时减一(单测钉住这一点)。
		const bundleMaps = new Map();   // bundle key -> { state, offsets, names, count, reason, source }
		const bundleMeta = new Map();   // bundle key -> { phase, count }

		/**
		 * 解析状态推进计数。sourcemap 分段表与脚本文本都是**异步**到位的,所以窗口聚合的缓存指纹
		 * 必须带上它:只用 `条数|最后一条 t` 的话,环满 200 条而一时没有新 LoAF 时,「窗口」那三行
		 * 与交叉表会一直冻在"插件批次(未按 sourcemap 拆)" —— 同屏「本帧」行(不缓存)已经给出真名,
		 * 窗口却还是旧结论,而且打开深录也不刷新。解析完成/失败/切换精确归因各推一次。
		 */
		let resolveSeq = 0;
		function markResolved() { resolveSeq += 1; }

		// ──────── A2. LoAF 脚本 → 包名:字符位置 → 行号 → 分段表 ────────
		// LoAF 的 scripts[] 给的是「合并批 URL + 字符位置」,而包名藏在合并批里(见 docs/mechanisms.md)。
		// 单包 URL 直接从 URL 读得出包名;多包 URL 必须把字符位置换算成行号,再查分段表。
		// 换算要那段脚本文本(同源 fetch,浏览器内存缓存命中),所以后台预取一次、按 URL 缓存。
		const scriptLines = new Map();   // url -> { state, starts, reason }
		const SCRIPT_LINES_MAX = 8;      // 有界:实测一个会话里真正出现的合并批只有一两个

		/**
		 * 宿主外壳组件不算"谁在渲染"。
		 *
		 * 实测长任务命中报成 `SlotOutlet` —— 那是 DSH 把插件内容渲染进槽位的那个**座**:
		 * 技术上算命中,却答不了"谁的锅",而且还很容易被误读成某个插件。这类名字跳过,
		 * 继续往上找真正的组件;另一条 DOM 写入路径会做交叉验证。
		 */
		function looksLikeInfrastructure(name) {
			if (typeof name !== 'string' || name === '') return false;
			// 清单来自实测观察到的宿主组件:槽位座(SlotOutlet)、布局列(CenterColumn)、
			// 各种 Provider/Boundary/Context。插件若真把组件叫 XxxColumn 会被跳过 ——
			// 代价是这次归属退到另一条腿,比把宿主列名当答案好(另一条腿会交叉验证)。
			if (/Slot|Outlet|Column/.test(name)) return true;
			if (/(Boundary|Provider|Context)$/.test(name)) return true;
			return false;
		}

		/**
		 * B1:本记录器自己的名字。
		 *
		 * 它必须被**标注**,不能静默剔除 —— 记录器每帧都在自己的 rAF 回调里跑,归因腿命中它
		 * 是必然的;静默丢掉会让人以为"这段时间没人干活",而如实标出来才答得了"是我自己在花时间,
		 * 还是页面在卡"。所以:命名上打标、汇总里单列,只有"别的候选都说不通"时才让它当元凶。
		 * PerfHudStress 是自测夹具(显式燃烧那一段),同一个包,一样算自己。
		 */
		const SELF_NAMES = new Set(['PerfHud', 'PerfHudStress', PKG]);
		function isRecorderName(name) {
			return typeof name === 'string' && SELF_NAMES.has(name);
		}

		/** @deepseek-ai/* 是 DSH 自带的核心包:React、scheduler、外壳 UI 都在这一层。 */
		function isCore(id) {
			return id.startsWith('@deepseek-ai/');
		}

		/**
		 * V8 快路径:把 Error.prepareStackTrace 临时换成"返回 CallSite 数组",
		 * 省掉每帧文本格式化 —— 每帧只取 getFileName(),比 Error.stack 字符串便宜得多。
		 */
		function callSites(skip) {
			if (typeof Error.captureStackTrace !== 'function') return null;
			const previous = Error.prepareStackTrace;
			Error.prepareStackTrace = (error, sites) => sites;
			const holder = {};
			Error.captureStackTrace(holder, skip);
			const sites = holder.stack;
			Error.prepareStackTrace = previous;
			return Array.isArray(sites) ? sites : null;
		}

		/** 最上层 /plugins/... 帧所属的插件 id;没有则 null(宿主内联脚本、React 内部等)。 */
		/**
		 * 栈里"最该负责的插件"。
		 *
		 * 关键取舍:React 自己的调度/提交栈帧属于核心包,而**发起这次重渲染的插件**
		 * 的帧在更深处。只取最上层 /plugins/ 帧会把 React 干的事全记到核心包头上
		 * (实测面板清一色 @deepseek-ai/...),所以这里优先返回最上层**非核心**包,
		 * 一个非核心包都没有时才退回最上层的核心包。
		 */
		function ownerFromStack(skip) {
			const sites = callSites(skip);
			if (sites !== null) {
				let fallback = null;
				for (const site of sites) {
					let file;
					let line = 0;
					try {
						file = site.getFileName();
						line = site.getLineNumber();
					} catch (error) { continue; }
					if (!file) continue;
					const raw = ownerOfUrl(file);
					if (raw === null) continue;
					const owner = resolveOwner(raw, line);
					if (!isCore(owner)) return owner;
					// 精确归因还没解析完时,批次标签不是"核心包",会被上面的分支直接返回 —— 这是
					// 有意的:宁可显示"application批次(58 包)",也不把归属错记到核心包头上。
					if (fallback === null) fallback = owner;
				}
				return fallback;
			}
			// 字符串兜底(没有 CallSite):从 "…:行:列)" 里取行号,单包 URL 才解析得到。
			const text = new Error().stack ?? '';
			let fallback = null;
			for (const frame of text.split('\n')) {
				const matched = /((?:[a-z][a-z\d+.-]*:\/\/|\/)?[^\s()]*plugins\/\?\?[^\s()]*?):(\d+):(\d+)/.exec(frame);
				const raw = ownerOfUrl(frame);
				if (raw === null) continue;
				const owner = matched === null ? raw : resolveOwner(raw, Number(matched[2]));
				if (!isCore(owner)) return owner;
				if (fallback === null) fallback = owner;
			}
			return fallback;
		}

		// ───────────── B. longtask 补 fiber:渲染型卡顿没有调度点可抓 ─────────────
		// 只留最近 MUT_WINDOW_MS 内被改动过的节点引用(childList+subtree;属性变更太吵,
		// 而且对"谁在渲染"没有额外信息)。longtask 到来时用这些节点当入口,顺着
		// __reactFiber$ 往 return 方向走,取最近的具名函数组件。
		const changedNodes = [];
		let domWatch = null;
		// 最近 2 秒被采样到的写入者(owner + 组件):React 提交阶段栈里没有插件帧时,
		// 组件名是唯一线索,长任务归属靠它做第二条腿。
		const recentWrites = [];
		const RECENT_WRITES_MAX = 96;

		function trimChangedNodes(now) {
			while (changedNodes.length > 0 && now - changedNodes[0].at > MUT_WINDOW_MS) changedNodes.shift();
			if (changedNodes.length > 4000) changedNodes.splice(0, changedNodes.length - 4000);
		}

		function startDomWatch() {
			if (domWatch !== null || typeof W.MutationObserver !== 'function') return;
			const observer = new W.MutationObserver((records) => {
				const now = performance.now();
				for (const record of records) changedNodes.push({ node: record.target, at: now });
				trimChangedNodes(now);
			});
			observer.observe(document.documentElement, { childList: true, subtree: true });
			domWatch = observer;
		}

		function stopDomWatch() {
			if (domWatch !== null) {
				domWatch.disconnect();
				domWatch = null;
			}
			changedNodes.length = 0;
		}

		/** 找一个节点上的 React fiber(键名带随机后缀,只能前缀匹配)。 */
		function fiberOf(node) {
			if (node === null || typeof node !== 'object') return null;
			let keys;
			try { keys = Object.keys(node); } catch (error) { return null; }
			for (const key of keys) {
				if (key.startsWith('__reactFiber$') || key.startsWith('__reactInternalInstance$')) return node[key];
			}
			return null;
		}

		/** 沿 fiber.return 上溯,取最近的具名函数组件(最深 = 离节点最近)。 */
		function componentOf(node) {
			let fiber;
			try { fiber = fiberOf(node); } catch (error) { return null; }
			let depth = 0;
			for (let current = fiber; current !== null && current !== undefined && depth < 64; current = current.return, depth += 1) {
				const type = current.type ?? current.elementType;
				if (typeof type !== 'function') continue;
				// 错误边界不是"谁在渲染":它有 componentDidCatch / getDerivedStateFromError,
				// 而且常常就套在真正的渲染组件外面(实测自测结果报成 HudBoundary 就是它挡的)。
				if (type.prototype !== undefined
					&& (typeof type.prototype.componentDidCatch === 'function' || typeof type.getDerivedStateFromError === 'function')) continue;
				const name = usableComponentName(type);
				if (name === null) continue;
				return name;
			}
			return null;
		}

		/**
		 * 从被改动节点**往子树里**找名字 —— 补"整棵子树一次性挂载"这一个空档。
		 *
		 * 实测场景:切到 dsh-context 的「上下文」视图时,React 把新视图整棵挂进宿主容器,
		 * 观察器只看到"容器变了",往祖先方向找只能得到宿主容器(DefaultConversationViews)。
		 * 真正的插件组件在子树里 —— 优先看 **alternate === null** 的孩子(React 用这个标记
		 * "这一次新挂载的子树"),没有就退化为有界广度优先。
		 */
		function descendantComponentOf(node) {
			const fiber = fiberOf(node);
			if (fiber === null) return null;
			const fresh = [];
			const all = [];
			for (let child = fiber.child; child !== null && child !== undefined; child = child.sibling) {
				all.push(child);
				if (child.alternate === null || child.alternate === undefined) fresh.push(child);
			}
			const roots = fresh.length > 0 ? fresh : all;
			const queue = roots.slice();
			let visited = 0;
			while (queue.length > 0 && visited < DESCEND_MAX) {
				const current = queue.shift();
				if (current === null || current === undefined) continue;
				visited += 1;
				const name = usableComponentName(current.type ?? current.elementType);
				if (name !== null) return name;
				if (current.child !== null && current.child !== undefined) queue.push(current.child);
				if (current.sibling !== null && current.sibling !== undefined) queue.push(current.sibling);
			}
			return null;
		}

		/** 被改动节点的子树里的组件名(入口扫描有上界,理由同 fiberOwner)。 */
		function subtreeOwner() {
			const now = performance.now();
			trimChangedNodes(now);
			let scanned = 0;
			for (let i = changedNodes.length - 1; i >= 0 && scanned < 8; i -= 1, scanned += 1) {
				const name = descendantComponentOf(changedNodes[i].node);
				if (name !== null) return name;
			}
			return null;
		}

		/** 最近 2 秒被改动过的节点里,能给出组件名的那个(相当于"这次渲染是谁"). */
		const FIBER_SCAN_MAX = 64;   // 每次 longtask 最多试 64 个入口:够用,且不会变成新的长任务
		const DESCEND_MAX = 200;     // 往子树里找时最多访问 200 个 fiber
		/** 名字是否够格当归属:具名函数组件、非 React 内建、非宿主外壳、非压缩名。 */
		function usableComponentName(type) {
			if (typeof type !== 'function') return null;
			const name = type.displayName ?? type.name;
			if (typeof name !== 'string' || name === '' || REACT_INTERNAL.has(name) || looksLikeInfrastructure(name)) return null;
			if (/^[A-Za-z]{1,2}\d{0,3}$/.test(name)) return null;
			// 打包器生成的 `$` 开头名字对读的人零信息,一律挡掉(实测生产构建里 `$c` / `$w`
			// 会混进"独立包名/组件名"的读数,而且看着像真名字,比匿名更误导)。
			// 括号形态 `(Name)` **不在这里处理**:它是 DOM 写入表那个"组件兜底桶"的显示标记,
			// 由渲染层加上去,不会作为 type 回到这个函数(这个函数的入参只有 React 的 type)。
			// ⚠️ 曾经写过"括号名更早被 looksLikeInfrastructure 挡掉" —— **那是错的**:
			// `looksLikeInfrastructure('(ChatView)')` 实测为 false(两条正则都不匹配它)。
			if (name.startsWith('$')) return null;
			return name;
		}

		function fiberOwner() {
			const now = performance.now();
			trimChangedNodes(now);
			let scanned = 0;
			for (let i = changedNodes.length - 1; i >= 0 && scanned < FIBER_SCAN_MAX; i -= 1, scanned += 1) {
				const name = componentOf(changedNodes[i].node);
				if (name !== null) return name;
			}
			return null;
		}

		// ───────────────────────────────── 状态 ─────────────────────────────────
		const state = {
			// ── ui:面板自己的视图 / 位置 / 折叠 / 预览 / 回执 ──
			ui: {
				collapsed: false,
				// 「设置」是从哪一屏进去的(2026-10-24):← 回到来源,而不是永远回主界面。
				// 只活在本次会话里 —— 不落盘,刷新之后从设置页返回仍然回主界面。
				settingsBack: 'main',
				// 「卡顿详情」是从哪一屏进去的(2026-10-24):← 回到来源。今天唯一的入口在主界面,
				// 但记的是**来源屏本身**而不是写死 main —— 以后加第二个入口不用再改返回逻辑。
				incidentBack: 'main',
				root: null,              // HUD 根元素:DOM 统计里排除它
				pos: null,               // 左下角 `{ left, bottom }` 或右下角 `{ right, bottom }`;null = 默认位置
				errors: [],              // 面板自己捕获的渲染错误(导出件里能读到)
				// 分组折叠:常显只有"现在顺不顺 + 谁的锅",过程/取证/工具默认收起(头部带摘要)
				groups: { detail: false, cross: false, dom: false, host: false, tools: false, tech: false },
				stress: null,            // 最近一次自测 { at, nodes, burnMs, sync, flush, rendered, commitMs, writes0, result, text }
				stressBurn: 0,           // 自测渲染时显式燃烧的毫秒数
				captureReceipt: null,    // 面板「标记刚才」的回执:capture() 的返回值(不靠猜)
				causeOpen: false,          // 主界面「为什么这样判断?」的展开态(一次性,不落盘)
				packPreview: null,         // 分享前预览(构建一次存着,别每次渲染都重新序列化)
				packPreviewId: null,
				packPreviewOptions: null,
				// 视图模型(方案 1:整屏切换)。落盘只存"在看哪个视图",不存任何读数。
				view: 'main',           // main / incident / dev / settings
				devTab: 'frames',       // 开发者详情的标签页(frames / dom / host / tools / raw)
				trendMs: TALLY_TREND_SHORT_MS,   // 主界面「最近趋势」的窗口
				requestRender: null,     // 面板挂载时注册:用户动作要立刻重渲染,不能等 0.5 秒的定时器
				toggleHud: null,         // 面板挂载时注册:快捷键调用同一个 toggle(与点标题栏按钮同一条路)
				displayKey: '',          // 面板显示值的指纹:没变就跳过这次 tick 的渲染
				copyNote: null,          // 「复制摘要」的结果:成功/失败**原文**都照实显示,失败不许假装成功
				pickNote: null,          // 「看这一帧」定位不到时的那句如实说明(否则按钮点了像没反应)
				marks: [],
			},
			// ── render:渲染器侧采集(帧 / longtask / 回调 / DOM / 堆 / 自身开销 / 档位 / 取数代际) ──
			render: {
				on: false,
				want: true,
				since: Date.now(),
				fps: 0,
				windowStart: 0,
				windowFrames: 0,
				lastFrameAt: 0,
				worstFrameMs: 0,
				frameWorst: 0,
				busyMs: 0,              // 当前帧间隔内,插桩回调花掉的时间
				attributedMs: 0,        // 当前 1 秒窗口内,插桩回调总耗时
				attributedPerSec: 0,
				unattrSum: 0,           // 帧间隔里没被插桩解释掉的部分(样式/绘制/vsync 等待)
				unattrCount: 0,
				unattrWorst: 0,
				unattrAvg: 0,
				unattrPeak: 0,
				fpsLoop: 0,
				sampleTimer: 0,
				domTimer: 0,
				flushTimer: 0,
				historyTimer: 0,     // 30 天聚合的独立 5 秒定时器(与 60 秒 ring flush 分开)
				stressNodes: 0,
				ltObserver: null,
				longTasks: [],           // { t, at, ms, owner, seq }
				ltTotal: 0,              // 观察到的 longtask 条数
				ltSeq: 0,                // longtask 序号(窗口完整性:seq 断档 = 环挤掉了记录)
				ltDropped: 0,            // 被 200 条上限挤掉的 longtask 总数
				ltNames: new Map(),      // 归属名字的累计计数(与 ltTotal 同窗口,不受 200 条明细上限影响)
				ltLegs: { fiber: 0, subtree: 0, dom: 0, owner: 0, none: 0 },   // 四条腿的累计命中数
				ltBlamed: 0,             // 其中成功指认出"谁干的"的条数
				ltThisSecond: 0,
				ltPerSec: 0,             // 上一秒的 longtask 条数(写进每秒采样)
				plugins: new Map(),      // id -> { count, ms, cps, msps, cpsPeak, ... }
				stack: [],               // 正在执行的回调 { owner, from, to }
				recent: [],              // 最近完成的回调,给 longtask 找元凶
				dom: { total: 0, series: [] },
				targets: new Map(),      // 容器 id -> { nodes, series }
				domWrites: new Map(),    // 插件 id -> { count(采样估算), ops }
				mutations: 0,            // DOM 写入总次数(精确)
				mutSeq: 0,
				heap: null,              // usedJSHeapSize,仅 Chrome 有
				heapSeries: [],
				lastTick: 0,
				// A 精确归因
				precise: false,
				deep: false,           // 深录:装插桩 + 精确归因;默认关(守夜/现场都不装)
				// 武装窗口(方向 4 + 方向 2 的按需版):只在这段里强制走深录档 + 让宿主分段采 profile。
				// phase = idle / armed / ended;**不落盘** —— 刷新页面必须回到默认档(不想让一次
				// 武装变成"刷新之后还开着插桩")。host 是宿主那一侧的回执,照实写,不假装成功。
				armed: {
					phase: 'idle',
					windowSeconds: 0,      // 还没武装过;真正的窗口长度由 armedPlanStart 按常量写
					startedAt: 0,          // 墙钟 ms;0 = 这个页面从没武装过
					endsAt: 0,
					endedAt: 0,
					reason: '',            // timeout / manual / disabled / deep-off
					wasDeep: false,        // 武装前的档位:结束时要回到这里,而不是一律关掉
					wasPrecise: false,
					timer: 0,              // 倒计时 / deadline 检查
					deadline: 0,           // 一次性超时兜底(定时器被节流时 rAF 那条路接管)
					syncTimer: 0,          // 取回宿主已完成段
					captured: 0,           // 窗口内结算的事故数(照实计数,不是估算)
					restored: 0,           // 还原过几次(正常结束 / 取消 / 关 HUD 都算一次)
					hostReceipt: {
						phase: 'idle',     // idle / starting / active / stopping / stopped / failed
						active: false,
						segments: 0,       // 宿主已完成的段数(宿主口径)
						kept: 0,
						windowSeconds: 0,
						segmentSeconds: 0,
						error: '',
						stopReason: '',
					},
				},
				// 后台宿主采样(方向 2,默认关)的**开关**:落 localStorage(`LS_AMBIENT`),不进 profile。
				// 打开之后宿主按自己的低占空比滚动采段;事故出包时取与窗口重叠的那段填 `incident.timeline[]`。
				ambient: false,
				selfRing: [],          // 最近 SELF_RING 次自身 rAF 回调耗时(A1 自证开销)
				selfAt: 0,
				selfCount: 0,
				selfMax: 0,
				// 采集分相自计时:frame 之外,每秒 / 每 N 秒的定时器回调也计入 ——
				// 否则「落盘 + 全 DOM 遍历」花了多少时间,自计时里永远看不见。
				selfPhases: {
					sampleTick: { ring: [], at: 0, count: 0, max: 0 },
					sampleDom: { ring: [], at: 0, count: 0, max: 0 },
					flush: { ring: [], at: 0, count: 0, max: 0 },
				},
				bundleKeys: new Set(),   // 见过的多包 URL
				mapCache: { evicted: 0, failed: 0 },   // map 缓存淘汰 / 写失败计数(只进导出件)
				epoch: 0,                // 每个采集代递增:异步结果跨代一律丢弃(见 fetchTextWithin)
				abort: null,             // 当前采集代的 AbortController;stop() 时 abort
				// 现场「打开 / 切换会话」耗时(方向 3)。ring 只留最近 OPEN_RING_MAX 次;
				// pending / observer / raf / timer / poll 都是**一次等待**的运行时引用 ——
				// 取消路径必须把它们清干净(多次点击不许叠出多个 observer)。
				openCost: {
					ring: [],            // { ms, chars, warm, at } —— 正文只读字符数,不读内容
					pending: null,       // 正在等的那一次:sessionId / row / content / t0 / chars / warm
					observer: null,      // 只在等待期间挂着:documentElement 的变更(结算 / 取消就 disconnect)
					raf: 0,              // 合并检查:一次 DOM 变更风暴每帧只算一次
					timer: 0,            // OPEN_TIMEOUT_MS 超时兜底
					poll: 0,             // 没有 MutationObserver 时的兜底节拍
					listening: false,    // capture click 监听是否已挂上
					seq: 0,              // 等待序号(调试:控制台能看到这是第几次)
					completed: 0,        // 结算成样本的次数
					canceled: 0,         // 有等待但没结算的次数(超时 / 切走 / 关 HUD)
					canceledLast: '',    // 最近一次取消原因:timeout / superseded / stopped
					last: null,          // 最近一次样本(与 ring 末尾同一份)
				},
			},
			// ── watch:守夜层 + 场景标签 + 捕获计数 ──
			watch: {
				on: false,
				loaf: [],                // 最近的 LoAF 摘要(时间升序)
				loafSeq: 0,              // LoAF 序号(窗口完整性:seq 断档 = 环挤掉了记录)
				loafDropped: 0,          // 被 WATCH_LOAF_MAX 挤掉的 LoAF 总数
				loafObserver: null,
				pickT: null,             // 用户用 ◀ ▶ 选中的那一帧的 t(null = 自动跟着最差那条)
				// ── 诊断上下文(本次改版的核心)──
				// 取证明细只服务**一个**上下文:`live` = 实时帧环里的当前帧,`incident` = 选中事故
				// 里的某一条**历史帧**。两个上下文的数据源不同(实时帧环 vs 事故包的 frames/loaf),
				// 所以由这一个字段决定下面所有读数来自哪里 —— 不允许"上面是历史事故、下面是实时帧"。
				mode: 'live',
				// 历史事故里选中的那一帧的 t(存 t 不存下标:同一份事故包的位置才是稳定的)。
				// null = 自动跟着这条事故里最差的那一帧。
				frameT: null,
				// 「只看异常」:历史帧导航的**过滤器**,不是第二对箭头 —— 开着时 ◀ ▶ 只落在
				// 帧间隔 ≥ 守夜触发线的帧上。以前是四个按钮(上一帧/下一帧/上一异常帧/下一异常帧),
				// 两对箭头做同一件事、只是步长不同,读的人先要弄清"异常帧"是什么才敢按。
				onlyBad: false,
				// 用户在事故清单里**选中**的事故 id(null = 自动,跟 scope 指定的那条)。
				// 「最差事件」块 / 工具箱清单 / 取证明细的翻帧共享这一个上下文 —— 否则三处各说各的。
				// 存 id 不存下标:新事故进来会按严重度重排,下标会悄悄指到另一条事故上。
				selId: null,
				// 「自动」跟哪一条:worst = 严重度最差(默认,事后回看的重点)、latest = 时刻最新
				// (刚卡的那一下在哪)。单独一个状态位而不是让 selId 兼管 —— 用户点过具体某条之后
				// 再切 scope,应该以 scope 为准,不能两个人抢同一个字段。
				scope: 'worst',
				loafState: 'not-started',   // not-started / on / stopped / unsupported:… / error:…
				incidents: [],           // 最差 N 次(severity 降序,取用按索引 0 最差)
				pending: null,           // 正在等后摇的那一次
				pendingTimer: 0,
				seq: 0,
				captured: 0,             // 一共捕获过几次
				coalesced: 0,            // 被并进 pending 的触发次数(同一串卡顿算一次)
				dropped: 0,              // 抓到了、但没比已留存的更差,于是丢掉的次数
				trimmedByBytes: 0,       // 因为超过 WATCH_PERSIST_MAX_BYTES 被裁掉的条数(内存与落盘保持一致)
				deduped: 0,              // 同一个 id 被存过多次时,读回时去掉的条数
				restored: 0,             // 这次启动从落盘里读回了几条
				// A4:交互延迟(event / element timing)。只进导出件,面板不显示
				eventObserver: null,
				eventState: 'not-started',   // not-started / on / stopped / unsupported:… / error:…
				eventSupported: [],          // 浏览器实际支持的 entryType(照实记,不假设)
				interactions: [],            // 最近的交互计时(升序)
				eventCount: 0,
				elementCount: 0,
				persistError: null,      // 落盘失败的原因(失败就照实说,不假装存下来了)
				coveredUntil: 0,         // 最近一份事故窗口的结束时刻(perf ms):这段不再另立事故
				// B fiber
				idleBaseline: null,
				streaming: false,
				idleSince: 0,
				baselineAt: 0,
				baselineRunning: false,
				baselineMs: null,        // 覆盖空闲基线窗口长度(默认 BASELINE_MS),自测用
				// 捕获计数:与"留存了几份详细现场"分开的轻量时间桶(见 §捕获计数)。
				// minute / day 的桶都是 TALLY_FIELDS 那个 6 元数组。
				tally: {
					minute: new Map(),       // 分钟下标(floor(epochMs/60000))-> 6 元数组
					day: new Map(),          // 'YYYY-MM-DD'(本地日期)-> 6 元数组
					expiredBuckets: 0,       // 超出 24h 被丢掉的分钟桶数(照实记,不静默)
					expiredDays: 0,          // 超出 30 天被丢掉的日汇总数
					prunedMinute: -1,        // 上次裁剪到了哪一分钟(免得每帧都扫 1440 个桶)
					loadError: null,         // 读回落盘计数失败的原因(照实记)
					savedAt: 0,
					dirty: false,
					timer: 0,                // 合并落盘的定时器:一次卡顿里 coalesced 会连加很多次
				},
				// 30 天趋势:每天一条定长数组(布局见 HISTORY_FIELDS),不存原始帧。
				// 它是**另一个 localStorage 键**,不占事故留存那 3MB(见 LS_HISTORY)。
				history: {
					day: new Map(),          // 'YYYY-MM-DD'(本地日期)-> 定长数组
					expiredDays: 0,          // 超出 30 个日历日被丢掉的日聚合数(照实记)
					prunedDay: '',           // 上次按哪一天裁剪(同一天不重复扫)
					loadError: null,         // 读回落盘聚合失败的原因(照实记)
					savedAt: 0,
					dirty: false,
				},
			},
			// ── host:宿主与链路 ──
			host: {
				linkTimer: 0,
				loadTimer: 0,
				linkText: '',
				// D 宿主/链路
				snapshot: null,
				hostAt: 0,
				hostError: null,
				hostEvents: null,        // 宿主 session/event 派发计时回执 {installed, reason, stats}
				hostWatchAsked: false,
				hostWatchOff: false,
				// 宿主进程 CPU 采样(按需,单飞)。这里是**最近一次尝试**的状态 + 最近一次成功的采样:
				// phase = idle | running | done | failed;失败时不丢上一次采到的 profile(证据不因一次失败消失)。
				// ⚠️ 它是宿主进程(Node)的采样,不是页面开销 —— 两者的口径在事故包的 howToRead 里写明。
				hostCpuProfile: {
					phase: 'idle',
					seconds: 0,           // 这次请求的时长(秒,已夹到 [0.1, 30])
					requestedAt: 0,       // 发起时刻(墙钟 ms)
					finishedAt: 0,        // 最近一次结束(成功或失败)的时刻
					meta: null,           // 宿主回的元信息(节点 / 采样 / 字节 / pid / node 版本)
					profile: null,        // 原始标准 .cpuprofile(只在内存里;导出件带汇总,原始文件单独下载)
					error: '',            // 最近一次失败时宿主回来的**错误原文**(成功时清空)
					collections: 0,       // 宿主累计采到过几次(宿主口径,不是本页面的次数)
				},
				// 武装窗口取回的宿主 profile 段(增量、只在内存里):每一段是 { index, meta, profile },
				// 出包时按事故窗口挑重叠的段填 `incident.timeline[]`。新开一次武装 = 清空(上一轮
				// 的段属于另一个窗口,不该混进来)。
				armedProfiles: [],
				// 后台采样(方向 2)的宿主回执 + 取回的段。`ambient` 是**最近一次回执**(开关 / 间隔 /
				// 上次采到段的时间 / 累计段数),`ambientProfiles` 是内存里的段环(只留最近 keep 段,
				// 出包时按事故窗口挑重叠的那段)。两者都只在内存里 —— 刷新后重新从宿主取。
				ambient: null,
				ambientProfiles: [],
				link: [],                // { t, kind, rtt, kbps?, error? }
				loadState: 'pending',    // pending | ok | failed:吞吐那一格现在是哪种状态
				loadKbps: null,          // 吞吐数值(KiB/s,1024 进制),显示时 >=1024 折成 MiB/s
				linkAt: 0,
				loadAt: 0,
			},
		};
		const ring = [];
		// ───────────────────── 诊断 / 视图模型:在 client.model.js 分片里 ─────────────────────
		let modelFactory = null;
		let modelApi = null;
		let modelPromise = null;
		function modelDeps() {
			return {
				BUNDLE_PREFIX,
				CAUSE_MAX,
				CROSS_SUMMARY_NAME_MAX,
				CROSS_SUMMARY_SRC_MAX,
				EVIDENCE_MAX,
				EXPERIMENT_LOAD_BURN_MS,
				MIN_PANEL_WIDTH,
				PANEL_WIDTH,
				PILL_COMPACT_BELOW,
				EXPERIMENT_LOAD_PERIOD_MS,
				FETCH_TIMEOUT_MS,
				FREE_TEXT_KEYS,
				HOME_PATH,
				HOST_ROUTE,
				HOST_PROFILE_RAW_MAX,
				HOST_PROFILE_TOP,
				// 拖动后的位置:三个尺寸常量与 PANEL_WIDTH 同一套来源(渲染、恢复、离线断言都从这里算)
				HUD_POS_MARGIN,
				HUD_POS_MIN_ROOM,
				HUD_POS_PILL_ROOM,
				// 30 天趋势:存储布局在 client.js,渲染只读 historyCells / historyReport
				HISTORY_DAYS,
				HISTORY_HEIGHT,
				HISTORY_MAX_MS,
				LS_INCIDENTS,
				LS_MAP,
				LS_MAP_INDEX,
				MAP_CACHE_MAX,
				MUT_SAMPLE,
				PACK_SCHEMA_VERSION,
				PAGE_KEYS,
				PICK_MIN_MS,
				PKG,
				PLUGIN_URL,
				REPLAY_COLS,
				SCRIPT_LINES_MAX,
				SCRIPT_URL_KEYS,
				SECRET_PARAM,
				SECRET_PARAM_NAMES,
				SPARK_COLORS,
				SPARK_HEIGHT,
				SPARK_MAX_MS,
				SPARK_SECONDS,
				TALLY_BUCKET_MS,
				TALLY_MINUTES,
				TARGETS,
				TIMELINE_MIN_COVERAGE,
				TIMELINE_SAMPLE_MAX,
				TOP_N,
				W,
				WATCH_DAILY_DAYS,
				WATCH_EVENT_MS,
				WATCH_GAP_MS,
				WATCH_INCIDENT_MAX,
				WATCH_KEEP_MAX,
				WATCH_PERSIST_MAX_BYTES,
				WATCH_POST_MS,
				WATCH_PRE_MS,
				WATCH_REACTION_MS,
				WATCH_RECENT_MAX,
				WATCH_TRIGGER_MS,
				WIN_HOME_PATH,
				blame,
				blameText,
				bundleMaps,
				bundleMeta,
				clipName,
				clock,
				docLang,
				domWriteTable,
				experiment,
				fallback,
				flush,
				frame,
				frameRing,
				h,
				historyCells,
				historyReport,
				hostFreshness,
				hostLoopText,
				incidentTallyCache,
				linkRowText,
				linkStats,
				loafScripts,
				longTaskTally,
				markResolved,
				natives,
				noiseFloor,
				// 打开 / 切换耗时(方向 3):事故包的 `context.openCost` 由模型层调这个纯函数拼,
				// 与面板 / 控制台读同一份 ring(口径只有一个来源)
				openCostContext,
				perfOrigin,
				pluginTable,
				primaryBlame,
				push,
				rate,
				rateText,
				ring,
				round1,
				scriptLines,
				scriptTallyCache,
				selectIncidentFrame,
				selfStats,
				sessionBaselines,
				setPrecise,
				short,
				start,
				state,
				stop,
				suspectLink,
				tallyReport,
				tallyWindow,
				translate: (key) => translate(key),
				verification,
				viaLabel,
				wallClock,
				watchStatus,
				worstLongTask,
				zipStore,
				utf8ByteLength,
				resolveStamp: () => resolveSeq,
			};
		}
		function model() {
			if (modelApi !== null) return modelApi;
			if (modelFactory === null) throw new Error('perf-hud: client.model.js 还没加载完');
			modelApi = modelFactory.createModel(modelDeps());
			return modelApi;
		}
		function loadModel() {
			if (modelApi !== null) return Promise.resolve(modelApi);
			if (modelPromise === null) {
				modelPromise = require.async('./client.model.js').then((module) => {
					modelFactory = module;
					return model();
				}, (error) => {
					modelPromise = null;
					state.ui.errors.push({ at: Date.now(), where: 'model-chunk', message: String(error) });
					throw error;
				});
			}
			return modelPromise;
		}
		// ───────────── 守夜层:在 client.watch.js 分片里 ─────────────
		let watchFactory = null;
		let watchApi = null;
		let watchPromise = null;
		function watchDeps() {
			return {
				BUNDLE_PREFIX,
				LS_INCIDENTS,
				REFRESH_BUDGET_RATIO,
				REFRESH_MIN_SAMPLES,
				W,
				WATCH_DAILY_DAYS,
				WATCH_EVENT_MAX,
				WATCH_EVENT_MS,
				WATCH_FRAMES,
				WATCH_GAP_MS,
				WATCH_INCIDENT_MAX,
				WATCH_KEEP_MAX,
				WATCH_LOAF_MAX,
				WATCH_PERSIST_MAX_BYTES,
				WATCH_POST_MS,
				WATCH_PRE_MS,
				WATCH_REACTION_MS,
				WATCH_RECENT_MAX,
				WATCH_SCRIPT_MAX,
				WATCH_TRIGGER_MS,
				bumpTally,
				bundleMap,
				ensureScriptLines,
				evictMapEntries,
				frame,
				frameRing,
				natives,
				noteTallySeverity,
				ownerOfUrl,
				push,
				ring,
				round1,
				scriptEvidence,
				start,
				state,
				uniqueInteractions,
				utf8ByteLength,
			};
		}
		function watch() {
			if (watchApi !== null) return watchApi;
			if (watchFactory === null) throw new Error('perf-hud: client.watch.js 还没加载完');
			watchApi = watchFactory.createWatch(watchDeps());
			return watchApi;
		}
		function loadWatch() {
			if (watchApi !== null) return Promise.resolve(watchApi);
			if (watchPromise === null) {
				watchPromise = require.async('./client.watch.js').then((module) => {
					watchFactory = module;
					return watch();
				}, (error) => {
					watchPromise = null;
					state.ui.errors.push({ at: Date.now(), where: 'watch-chunk', message: String(error) });
					throw error;
				});
			}
			return watchPromise;
		}
		function watchTrigger(...args) { return watch().watchTrigger(...args); }
		function perfOrigin(...args) { return watch().perfOrigin(...args); }
		function wallClock(...args) { return watch().wallClock(...args); }
		function loafScripts(...args) { return watch().loafScripts(...args); }
		function watchLoaf(...args) { return watch().watchLoaf(...args); }
		function startLoaf(...args) { return watch().startLoaf(...args); }
		function watchInteraction(...args) { return watch().watchInteraction(...args); }
		function startInteractions(...args) { return watch().startInteractions(...args); }
		function watchFrame(...args) { return watch().watchFrame(...args); }
		function triggerCapture(...args) { return watch().triggerCapture(...args); }
		function keepIncident(...args) { return watch().keepIncident(...args); }
		function dayKeyOf(...args) { return watch().dayKeyOf(...args); }
		function pruneIncidents(...args) { return watch().pruneIncidents(...args); }
		function windowIntegrity(...args) { return watch().windowIntegrity(...args); }
		function assembleIncident(...args) { return watch().assembleIncident(...args); }
		function settleCapture(...args) { return watch().settleCapture(...args); }
		function saveIncidents(...args) { return watch().saveIncidents(...args); }
		function restoreIncidents(...args) { return watch().restoreIncidents(...args); }
		function captureNow(...args) { return watch().captureNow(...args); }
		function watchStatus(...args) { return watch().watchStatus(...args); }

		function timeoutError(...args) { return model().timeoutError(...args); }
		function cancelledError(...args) { return model().cancelledError(...args); }
		function isAbortError(...args) { return model().isAbortError(...args); }
		function fetchFailureText(...args) { return model().fetchFailureText(...args); }
		function fetchTextWithin(...args) { return model().fetchTextWithin(...args); }
		function fetchJsonWithin(...args) { return model().fetchJsonWithin(...args); }
		function ownerOfUrl(...args) { return model().ownerOfUrl(...args); }
		function absolutePluginUrl(...args) { return model().absolutePluginUrl(...args); }
		function mapUrlOf(...args) { return model().mapUrlOf(...args); }
		function sectionName(...args) { return model().sectionName(...args); }
		function bundleMetaOf(...args) { return model().bundleMetaOf(...args); }
		function bundleLabel(...args) { return model().bundleLabel(...args); }
		function bundleMap(...args) { return model().bundleMap(...args); }
		function readMapIndex(...args) { return model().readMapIndex(...args); }
		function writeMapIndex(...args) { return model().writeMapIndex(...args); }
		function pruneMapIndex(...args) { return model().pruneMapIndex(...args); }
		function evictMapEntries(...args) { return model().evictMapEntries(...args); }
		function touchMapCache(...args) { return model().touchMapCache(...args); }
		function saveMapCache(...args) { return model().saveMapCache(...args); }
		function storageReport(...args) { return model().storageReport(...args); }
		function uniqueInteractions(...args) { return model().uniqueInteractions(...args); }
		function bytesText(...args) { return model().bytesText(...args); }
		function pruneMapCache(...args) { return model().pruneMapCache(...args); }
		function loadBundleMap(...args) { return model().loadBundleMap(...args); }
		function loadBundleMapByProbe(...args) { return model().loadBundleMapByProbe(...args); }
		function sectionSource(...args) { return model().sectionSource(...args); }
		function sectionIndex(...args) { return model().sectionIndex(...args); }
		function sectionOwner(...args) { return model().sectionOwner(...args); }
		function sectionPath(...args) { return model().sectionPath(...args); }
		function resolveOwner(...args) { return model().resolveOwner(...args); }
		function primeBundleMaps(...args) { return model().primeBundleMaps(...args); }
		function loadScriptLines(...args) { return model().loadScriptLines(...args); }
		function ensureScriptLines(...args) { return model().ensureScriptLines(...args); }
		function scriptLineOf(...args) { return model().scriptLineOf(...args); }
		function shellSourceOf(...args) { return model().shellSourceOf(...args); }
		function ensureShellSource(...args) { return model().ensureShellSource(...args); }
		function packageOfScript(...args) { return model().packageOfScript(...args); }
		function scriptPosition(...args) { return model().scriptPosition(...args); }
		function viaText(...args) { return model().viaText(...args); }
		function scriptEvidence(...args) { return model().scriptEvidence(...args); }
		function evidenceName(...args) { return model().evidenceName(...args); }
		function evidencePlace(...args) { return model().evidencePlace(...args); }
		function evidenceWhereText(...args) { return model().evidenceWhereText(...args); }
		function evidenceLine(...args) { return model().evidenceLine(...args); }
		function evidenceGroupLine(...args) { return model().evidenceGroupLine(...args); }
		function incidentScriptEvidence(...args) { return model().incidentScriptEvidence(...args); }
		function incidentEvidenceAt(...args) { return model().incidentEvidenceAt(...args); }
		function incidentEvidenceLines(...args) { return model().incidentEvidenceLines(...args); }
		function evidenceScope(...args) { return model().evidenceScope(...args); }
		function evidenceZeroText(...args) { return model().evidenceZeroText(...args); }
		function locatable(...args) { return model().locatable(...args); }
		function evidenceFooter(...args) { return model().evidenceFooter(...args); }
		function evidenceFooterTitle(...args) { return model().evidenceFooterTitle(...args); }
		function significance(...args) { return model().significance(...args); }
		function worstSecond(...args) { return model().worstSecond(...args); }
		function provenanceOf(...args) { return model().provenanceOf(...args); }
		function capabilities(...args) { return model().capabilities(...args); }
		function capabilityMissing(...args) { return model().capabilityMissing(...args); }
		// 面板只读这两条文字;汇总 / 导出段在模型层内部用(事故包与整机导出件同一个构造器)
		function hostCpuProfileText(...args) { return model().hostCpuProfileText(...args); }
		function hostCpuProfileTopText(...args) { return model().hostCpuProfileTopText(...args); }
		function provenanceText(...args) { return model().provenanceText(...args); }
		function strengthText(...args) { return model().strengthText(...args); }
		function causeCandidates(...args) { return model().causeCandidates(...args); }
		function manifestFor(...args) { return model().manifestFor(...args); }
		function diagnosticSummary(...args) { return model().diagnosticSummary(...args); }
		function packReadme(...args) { return model().packReadme(...args); }
		function buildPack(...args) { return model().buildPack(...args); }
		function packPreview(...args) { return model().packPreview(...args); }
		function exportPack(...args) { return model().exportPack(...args); }
		function scrubParams(...args) { return model().scrubParams(...args); }
		function redactPageUrl(...args) { return model().redactPageUrl(...args); }
		function redactScriptUrl(...args) { return model().redactScriptUrl(...args); }
		function redactPath(...args) { return model().redactPath(...args); }
		function redactUserAgent(...args) { return model().redactUserAgent(...args); }
		function redactExport(...args) { return model().redactExport(...args); }
		function redactionReport(...args) { return model().redactionReport(...args); }
		function snapshot(...args) { return model().snapshot(...args); }
		function exportJson(...args) { return model().exportJson(...args); }
		function pickIncident(...args) { return model().pickIncident(...args); }
		function incidentReport(...args) { return model().incidentReport(...args); }
		function incidentFileName(...args) { return model().incidentFileName(...args); }
		function exportIncident(...args) { return model().exportIncident(...args); }
		function severityLevel(...args) { return model().severityLevel(...args); }
		function severityText(...args) { return model().severityText(...args); }
		function severityColor(...args) { return model().severityColor(...args); }
		function incidentOwner(...args) { return model().incidentOwner(...args); }
		function selectedIncident(...args) { return model().selectedIncident(...args); }
		function diagMode(...args) { return model().diagMode(...args); }
		function incidentFrameRows(...args) { return model().incidentFrameRows(...args); }
		function incidentLoafAt(...args) { return model().incidentLoafAt(...args); }
		function incidentWorstFrame(...args) { return model().incidentWorstFrame(...args); }
		function selectedIncidentFrame(...args) { return model().selectedIncidentFrame(...args); }
		function incidentFrameLevel(...args) { return model().incidentFrameLevel(...args); }
		function incidentFrameHot(...args) { return model().incidentFrameHot(...args); }
		function incidentFrameNav(...args) { return model().incidentFrameNav(...args); }
		function incidentFrameStep(...args) { return model().incidentFrameStep(...args); }
		function incidentVerdict(...args) { return model().incidentVerdict(...args); }
		function verdictColor(...args) { return model().verdictColor(...args); }
		function eventEvidenceText(...args) { return model().eventEvidenceText(...args); }
		function eventVerdictText(...args) { return model().eventVerdictText(...args); }
		function eventWindowText(...args) { return model().eventWindowText(...args); }
		function incidentSummaryText(...args) { return model().incidentSummaryText(...args); }
		function attrText(...args) { return model().attrText(...args); }
		function restValueText(...args) { return model().restValueText(...args); }
		function restTitleText(...args) { return model().restTitleText(...args); }
		function msPerSecText(...args) { return model().msPerSecText(...args); }
		function sceneChip(...args) { return model().sceneChip(...args); }
		function unexplainedFrame(...args) { return model().unexplainedFrame(...args); }
		function infraVerdict(...args) { return model().infraVerdict(...args); }
		function overviewLine1(...args) { return model().overviewLine1(...args); }
		function overviewLine2(...args) { return model().overviewLine2(...args); }
		function frameSplit(...args) { return model().frameSplit(...args); }
		function splitLegend(...args) { return model().splitLegend(...args); }
		function frameArcs(...args) { return model().frameArcs(...args); }
		function frameMixNow(...args) { return model().frameMixNow(...args); }
		function frameMixCountText(...args) { return model().frameMixCountText(...args); }
		function frameMixRows(...args) { return model().frameMixRows(...args); }
		function hudDodge(...args) { return model().hudDodge(...args); }
		function panelWidthFor(...args) { return model().panelWidthFor(...args); }
		function pillCompact(...args) { return model().pillCompact(...args); }
		// 面板位置:纯函数在 model(离线可断言),这里只留同步包装(与 panelWidthFor 同一套规矩)。
		function hudPosParse(...args) { return model().hudPosParse(...args); }
		function hudPosClamp(...args) { return model().hudPosClamp(...args); }
		function hudPosMake(...args) { return model().hudPosMake(...args); }
		function hudPosMaxHeight(...args) { return model().hudPosMaxHeight(...args); }
		function frameSeverity(...args) { return model().frameSeverity(...args); }
		function worstLoaf(...args) { return model().worstLoaf(...args); }
		function loafRanks(...args) { return model().loafRanks(...args); }
		function pickList(...args) { return model().pickList(...args); }
		function pickedLoaf(...args) { return model().pickedLoaf(...args); }
		function sparkBars(...args) { return model().sparkBars(...args); }
		function sparkPickMap(...args) { return model().sparkPickMap(...args); }
		function sparkCellTitle(...args) { return model().sparkCellTitle(...args); }
		function replayScope(...args) { return model().replayScope(...args); }
		function replayX(...args) { return model().replayX(...args); }
		function replaySummaryText(...args) { return model().replaySummaryText(...args); }
		function incidentWallClock(...args) { return model().incidentWallClock(...args); }
		function replayColumns(...args) { return model().replayColumns(...args); }
		function replayCellTitle(...args) { return model().replayCellTitle(...args); }
		function incidentScriptOf(...args) { return model().incidentScriptOf(...args); }
		function incidentFrameTally(...args) { return model().incidentFrameTally(...args); }
		function incidentWindowTally(...args) { return model().incidentWindowTally(...args); }
		function incidentFrameEvidenceRows(...args) { return model().incidentFrameEvidenceRows(...args); }
		function incidentLongTasksAt(...args) { return model().incidentLongTasksAt(...args); }
		function incidentFrameHeadingText(...args) { return model().incidentFrameHeadingText(...args); }
		function liveFrameHeadingText(...args) { return model().liveFrameHeadingText(...args); }
		function detailContext(...args) { return model().detailContext(...args); }
		function sparkLevel(...args) { return model().sparkLevel(...args); }
		function invokerLabel(...args) { return model().invokerLabel(...args); }
		function tallyScripts(...args) { return model().tallyScripts(...args); }
		function jsBreakdownText(...args) { return model().jsBreakdownText(...args); }
		function spanText(...args) { return model().spanText(...args); }
		function windowScopeText(...args) { return model().windowScopeText(...args); }
		function scriptPkgTally(...args) { return model().scriptPkgTally(...args); }
		function framePkgTally(...args) { return model().framePkgTally(...args); }
		function unresolvedLabel(...args) { return model().unresolvedLabel(...args); }
		function isShellScript(...args) { return model().isShellScript(...args); }
		function shellSummary(...args) { return model().shellSummary(...args); }
		function longTaskLabel(...args) { return model().longTaskLabel(...args); }
		function evidenceLocatable(...args) { return model().evidenceLocatable(...args); }
		function whoRows(...args) { return model().whoRows(...args); }
		function barSegments(...args) { return model().barSegments(...args); }
		function crossSummary(...args) { return model().crossSummary(...args); }
		function crossTable(...args) { return model().crossTable(...args); }
		function crossSingleText(...args) { return model().crossSingleText(...args); }
		function sparkStrip(...args) { return model().sparkStrip(...args); }
		// 30 天趋势:纯函数在 model(离线可断言),这里只留同步包装(与 sparkStrip 同一套规矩)
		function historyStrip(...args) { return model().historyStrip(...args); }
		function historyMetaText(...args) { return model().historyMetaText(...args); }
		function historySummary(...args) { return model().historySummary(...args); }
		function unattrText(...args) { return model().unattrText(...args); }
		function hitText(...args) { return model().hitText(...args); }
		function detailSummary(...args) { return model().detailSummary(...args); }
		function domSummary(...args) { return model().domSummary(...args); }
		function hostSummary(...args) { return model().hostSummary(...args); }
		function toolsSummary(...args) { return model().toolsSummary(...args); }
		function watchPanelText(...args) { return model().watchPanelText(...args); }
		function watchSelectedText(...args) { return model().watchSelectedText(...args); }
		function watchFlagText(...args) { return model().watchFlagText(...args); }
		function eventValueText(...args) { return model().eventValueText(...args); }
		function watchRowText(...args) { return model().watchRowText(...args); }
		function overviewTitle(...args) { return model().overviewTitle(...args); }
		function containerNodes(...args) { return model().containerNodes(...args); }
		function displayKey(...args) { return model().displayKey(...args); }
		function bump(...args) { return model().bump(...args); }
		function anyGroupOpen(...args) { return model().anyGroupOpen(...args); }
		function layoutDirty(...args) { return model().layoutDirty(...args); }

		// 包内分片 `client.pack.js` 的 exports(诊断包 / zip / 导出),由 PerfHudGate 加载。
		let packApi = null;
		// 渲染层分片 `client.ui.js` 的 exports(由 PerfHudGate 加载)。
		let uiApi = null;
		// 包内分片 `client.tools.js` 的 exports(隔离实验等控制台工具),首次调用时懒加载。
		let toolsApi = null;
		let toolsLoading = null;
		let dirty = false;

		// 容器:都用宿主自己的稳定钩子,不用哈希类名。
		const TARGETS = [
			{
				id: 'sessions',
				label: () => translate('sessions'),
				find: () => { const row = document.querySelector('[data-row-key]'); return row === null ? null : row.parentElement; },
			},
			{
				id: 'messages',
				label: () => translate('messages'),
				find: () => document.querySelector('[data-conversation-content]') ?? document.querySelector('[data-chat-flow]'),
			},
		];

		// DOM 采样的自适应周期(毫秒)。全 DOM 遍历是大头:节点数上 5k 或面板折叠(没人看)时降到 10 秒,
		// 采样序列本身不变(`series` 照常推进,只是点更稀)。抽成纯函数,离线断言这条规则。
		const DOM_SAMPLE_MS = 2000;
		const DOM_SAMPLE_SLOW_MS = 10000;
		const DOM_SAMPLE_BIG_NODES = 5000;

		function domSampleInterval(nodes, collapsed) {
			if (collapsed === true) return DOM_SAMPLE_SLOW_MS;
			if (typeof nodes === 'number' && Number.isFinite(nodes) && nodes > DOM_SAMPLE_BIG_NODES) return DOM_SAMPLE_SLOW_MS;
			return DOM_SAMPLE_MS;
		}

		// ───────────────────────── 插桩:调度点抓栈 + 回调计时 ─────────────────────────
		/** 把回调包成"记归属 + 记同步耗时"的版本;arguments 原样透传(rAF 的时间戳等)。 */
		function measure(owner, callback) {
			return function measured() {
				const from = performance.now();
				// to 先等于 from(标记"仍在执行");收尾时补齐。执行中的回调是找元凶的第一手证据。
				const frame = { owner, from, to: from };
				state.render.stack.push(frame);
				try {
					return callback.apply(this, arguments);
				} finally {
					const to = performance.now();
					frame.to = to;
					const at = state.render.stack.lastIndexOf(frame);
					if (at !== -1) state.render.stack.splice(at, 1);
					let entry = state.render.plugins.get(owner);
					if (entry === undefined) {
						entry = { count: 0, ms: 0 };
						state.render.plugins.set(owner, entry);
					}
					entry.count += 1;
					entry.ms += to - from;
					state.render.busyMs += to - from;
					state.render.attributedMs += to - from;
					state.render.recent.push(frame);
					if (state.render.recent.length > RECENT_MAX) state.render.recent.shift();
				}
			};
		}

		/** 包一层调度函数:在调度点抓栈,归属到"发起调度"的那个插件。 */
		function scheduleWrapper(native) {
			function wrapped(...args) {
				const callback = args[0];
				if (state.render.on === false || typeof callback !== 'function') return native(...args);
				const owner = ownerFromStack(wrapped);
				// null = 宿主内联/其他运行时;PKG = 本 HUD 自己(不算进自己的面板)。
				if (owner === null || owner === PKG) return native(...args);
				args[0] = measure(owner, callback);
				return native(...args);
			}
			return wrapped;
		}

		const wrappers = {
			timeout: scheduleWrapper(natives.setTimeout),
			interval: scheduleWrapper(natives.setInterval),
			raf: scheduleWrapper(natives.requestAnimationFrame),
		};

		// ─────────────────── DOM 写入归因:谁在疯狂加节点 ───────────────────
		// 只包三个真正的"写"入口:appendChild / insertBefore / setAttribute。
		// 每一次都精确计数;每 MUT_SAMPLE(10)次抓一次栈定归属,命中者按采样步长
		// 折算 —— 所以面板/JSON 里带 ≈ 的数字是统计估计,不是精确值。
		const mutNatives = {
			appendChild: Node.prototype.appendChild,
			insertBefore: Node.prototype.insertBefore,
			setAttribute: Element.prototype.setAttribute,
		};

		function mutationWrapper(native) {
			function wrapped() {
				if (state.render.on) {
					state.render.mutations += 1;
					state.render.mutSeq = (state.render.mutSeq + 1) % MUT_SAMPLE;
					if (state.render.mutSeq === 0) {
						const owner = ownerFromStack(wrapped);
						// this = 接收新子节点的父节点,它的 fiber 上方最近的具名组件就是"谁在渲染"。
						const component = componentOf(this);
						const at = performance.now();
						if (owner === PKG) {
							// 本 HUD 自己的写入不记账:否则 PerfHud 会把自己顶成 DOM 写入第一名
							// (实测真的发生过,面板摘要里出现了 (PerfHud))。
						} else if (owner !== null) {
							recentWrites.push({ at, owner, component });
							if (recentWrites.length > RECENT_WRITES_MAX) recentWrites.shift();
							let entry = state.render.domWrites.get(owner);
							if (entry === undefined) {
								entry = { count: 0, ops: 0, components: new Map() };
								state.render.domWrites.set(owner, entry);
							}
							entry.count += MUT_SAMPLE;
							entry.ops += 1;
							if (component !== null) entry.components.set(component, (entry.components.get(component) ?? 0) + MUT_SAMPLE);
						} else if (component !== null) {
							// 拿不到插件(宿主内联脚本/React 自己的提交)时,组件名仍然是有效线索。
							const key = `(${component})`;
							let entry = state.render.domWrites.get(key);
							if (entry === undefined) {
								entry = { count: 0, ops: 0, components: new Map() };
								state.render.domWrites.set(key, entry);
							}
							entry.count += MUT_SAMPLE;
							entry.ops += 1;
							entry.components.set(component, (entry.components.get(component) ?? 0) + MUT_SAMPLE);
						}
					}
				}
				return native.apply(this, arguments);
			}
			return wrapped;
		}

		const mutWrappers = {
			appendChild: mutationWrapper(mutNatives.appendChild),
			insertBefore: mutationWrapper(mutNatives.insertBefore),
			setAttribute: mutationWrapper(mutNatives.setAttribute),
		};

		// ───────────── G. 守夜层:帧级环形缓冲 + LoAF(默认常开,不插桩)─────────────

		// 守夜层的实现在 client.watch.js 分片里;下面只留同名同步包装。
		// 它解决的问题只有一个:卡顿发生时你不在看面板,事后还要能把它捞出来。
		// 所以这一层**不包装任何原型**(不碰 setTimeout/rAF/DOM 方法),只用本来就在跑的
		// rAF 循环 + 一个 PerformanceObserver —— 代价接近零,因此可以默认开着。
		// 代价是归因比四条腿弱:这里没有 fiber / 子树 / 调度点包名;它靠 LoAF 给的脚本 URL
		// 与 forcedStyleAndLayoutDuration,加上既有 longtask 表落在窗口内的明细。
		// 它**不做推断** —— 只把当时的东西原样装进事故包,结论留给读它的人(或 agent)。

		/** 帧级环形缓冲:每帧一条,满了覆盖最早的。12000 条 ≈ 60fps 下 3.3 分钟。 */
		const frameRing = {
			at: new Float64Array(WATCH_FRAMES),   // perf 毫秒用 float64:float32 在几小时后会丢到 ~1ms
			ms: new Float32Array(WATCH_FRAMES),
			gap: new Uint8Array(WATCH_FRAMES),    // 1 = rAF 被挂起(长间隙,不是普通卡顿)
			// 0 = 没有原因(非 gap / 未分类)。1 hidden / 2 visible-freeze / 3 time-jump,
			// 用 Uint8 而不是字符串数组:12000 条字符串数组会多占近百 KB,而这是常开层。
			gapReason: new Uint8Array(WATCH_FRAMES),
			head: 0,
			size: 0,
			total: 0,
			push(at, ms, isGap, gapReason) {
				this.at[this.head] = at;
				this.ms[this.head] = ms;
				this.gap[this.head] = isGap ? 1 : 0;
				this.gapReason[this.head] = isGap ? (GAP_REASON_CODE[gapReason] ?? 0) : 0;
				this.head = (this.head + 1) % WATCH_FRAMES;
				if (this.size < WATCH_FRAMES) this.size += 1;
				this.total += 1;
			},
			/**
			 * 按时间升序取 [from, to] 区间(两端含)。
			 *
			 * ⚠️ **从最新一帧往回走**,不是从环头正扫:环容量 WATCH_FRAMES(=12000,60fps ≈ 3.3 分钟)
			 * 远大于调用方的窗口(帧条只要最近 60 秒 ≈ 3600 条),正扫每 tick 会白扫 ~8400 条 ——
			 * 「面板自己变成被测开销」正是这个项目最该避免的事。环形里天然按时间升序,
			 * 所以倒着走遇到 `at < from` 就能停。
			 */
			slice(from, to) {
				const out = [];
				for (let step = 1; step <= this.size; step += 1) {
					const index = (this.head - step + WATCH_FRAMES) % WATCH_FRAMES;
					const at = this.at[index];
					if (at < from) break;
					if (at > to) continue;
					const gap = this.gap[index] === 1;
					const row = { t: round1(at), ms: round1(this.ms[index]), gap };
					// 只给 gap 帧加可选键:非 gap 帧没有"原因"这回事,别让每条帧都带一个 null。
					if (gap && this.gapReason[index] !== 0) row.gapReason = GAP_REASON_NAME[this.gapReason[index]];
					out.push(row);
				}
				out.reverse();
				return out;
			},
			reset() { this.head = 0; this.size = 0; this.total = 0; this.gapReason.fill(0); },
			/**
			 * 整个环的分布 = 会话基线。没有它,"最差帧 325ms" 判不出是"这一段变坏了"还是
			 * "这台机器/这个浏览器一直这样"(实测 headless 全程 16fps,单看绝对值会误判)。
			 */
			stats(excludeFrom, excludeTo) {
				// 可以排除一个区间:_基线必须把这次事故自己排除掉_,否则"比会话最差还差"
				// 永远不可能成立(基线里就含着它),而那正是读者要问的问题。
				const live = [];
				for (let i = 0; i < this.size; i += 1) {
					const index = (this.head - this.size + i + WATCH_FRAMES) % WATCH_FRAMES;
					if (this.gap[index] === 1) continue;
					if (typeof excludeFrom === 'number' && this.at[index] >= excludeFrom && this.at[index] <= excludeTo) continue;
					live.push(this.ms[index]);
				}
				if (live.length === 0) return null;
				live.sort((a, b) => a - b);
				const pick = (p) => round1(live[Math.min(live.length - 1, Math.floor(p * live.length))]);
				// 跨度按"剩下的帧"两端算:排除掉中间一段之后,fps 不该把那段时长算进去
				let oldest = Infinity;
				let newest = -Infinity;
				for (let i = 0; i < this.size; i += 1) {
					const index = (this.head - this.size + i + WATCH_FRAMES) % WATCH_FRAMES;
					if (this.gap[index] === 1) continue;
					if (typeof excludeFrom === 'number' && this.at[index] >= excludeFrom && this.at[index] <= excludeTo) continue;
					if (this.at[index] < oldest) oldest = this.at[index];
					if (this.at[index] > newest) newest = this.at[index];
				}
				const span = round1(newest - oldest);
				// fps 的分母必须是"真的在跑的时间"(Σ 帧间隔),不能用首尾跨度:中间夹一次
				// 22.7s 的挂起会把 60fps 算成 43fps(实测踩过,读的人会以为一直在掉帧)。
				let busy = 0;
				for (const value of live) busy += value;
				return {
					frames: live.length,
					spanMs: span,
					busyMs: round1(busy),
					fps: busy <= 0 ? null : round1((live.length * 1000) / busy),
					p50: pick(0.5),
					p90: pick(0.9),
					p99: pick(0.99),
					worstMs: round1(live[live.length - 1]),
				};
			},
		};

		// ───────────────────────── 捕获计数(与留存分离)─────────────────────────
		/**
		 * 口径写在这里,也写进导出件(`context.tally`),有断言钉住:
		 *   **检测到 = triggered** —— 一次卡顿一串触发只算**一次**;被并掉的触发不是次数,`coalesced` 记的是**密度**;
		 *   **已保存现场 = incidents.length** —— 受容量限制(最差 10 次 + 每天 1 条),**不等于**检测到;
		 *   **丢失 = dropped + trimmed + failed** —— 抓到了但没留下来的那部分,单列,不混进检测到。
		 * 为什么必须分开:留存清单是**证据**(受容量限制),计数回答的是**发生频次**。
		 * 拿前者回答后者会系统性少报 —— 被挤掉的卡顿不是没发生,这条正是产品计划 §3.A 要拆的东西。
		 * 时间戳用**墙上时间**(`Date.now`),因为用户问的是"什么时候",不是页面开了多久。
		 */
		function tallyDayKey(atMs) {
			const d = new Date(atMs);
			const p = (n) => (String(n).length < 2 ? `0${n}` : String(n));
			return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
		}

		function tallyBlank() {
			// 桶长度跟着 TALLY_FIELDS 走:加字段时不用记着改两个地方(读回的形状校验也用这个长度)
			return new Array(Object.keys(TALLY_FIELDS).length).fill(0);
		}

		function tallyBucketOf(store, key) {
			const found = store.get(key);
			if (found !== undefined) return found;
			const fresh = tallyBlank();
			store.set(key, fresh);
			return fresh;
		}

		/** 一个桶 → 可读字段(所有聚合都走这一个函数,口径只写一次)。 */
		function tallySum(bucket) {
			const row = { triggered: 0, captured: 0, coalesced: 0, dropped: 0, failed: 0, trimmed: 0, worstMs: 0 };
			if (bucket !== undefined && bucket !== null) {
				row.triggered = bucket[TALLY_FIELDS.triggered];
				row.captured = bucket[TALLY_FIELDS.captured];
				row.coalesced = bucket[TALLY_FIELDS.coalesced];
				row.dropped = bucket[TALLY_FIELDS.dropped];
				row.failed = bucket[TALLY_FIELDS.failed];
				row.trimmed = bucket[TALLY_FIELDS.trimmed];
				row.worstMs = bucket[TALLY_FIELDS.worstMs];
			}
			// ⚠️ 口径的定义处,只有这一份:
			//   检测到 = triggered  —— **一次卡顿一串触发只算一次**(被并进 pending / coveredUntil 的那些
			//     触发不算新的一次,它们就是同一串)。所以 `coalesced` **不是**次数,是"这一串有多密";
			//     把两者相加会把一次停顿记成十几次(实测踩过)。
			//   已保存现场 = kept —— 受容量限制,来自留存清单,不是发生次数。
			//   丢失 = (检测到但没切成现场) + dropped + trimmed + failed。
			row.detected = row.triggered;
			row.unsettled = Math.max(0, row.triggered - row.captured);
			row.lost = row.unsettled + row.dropped + row.trimmed + row.failed;
			return row;
		}

		/** 丢超出窗口的桶。只在**分钟边界**上扫一次,不是每次 bump 都扫 1440 个桶。 */
		function pruneTally(atMs) {
			const tally = state.watch.tally;
			const nowMinute = Math.floor(atMs / TALLY_BUCKET_MS);
			if (tally.prunedMinute >= nowMinute) return tally.prunedMinute;
			tally.prunedMinute = nowMinute;
			const oldest = nowMinute - TALLY_MINUTES + 1;
			for (const key of [...tally.minute.keys()]) {
				if (key < oldest) { tally.minute.delete(key); tally.expiredBuckets += 1; }
			}
			const days = [...tally.day.keys()].sort();
			while (days.length > TALLY_DAYS) {
				tally.day.delete(days.shift());
				tally.expiredDays += 1;
			}
			return tally.prunedMinute;
		}

		/** 记一笔计数。`kind` 见 TALLY_FIELDS;认不出来就返回 null(不静默记错地方)。 */
		function bumpTally(kind, atMs, n) {
			const tally = state.watch.tally;
			const index = TALLY_FIELDS[kind];
			if (index === undefined) return null;
			const at = typeof atMs === 'number' && Number.isFinite(atMs) ? atMs : Date.now();
			const value = typeof n === 'number' && n > 0 ? n : 1;
			pruneTally(at);
			tallyBucketOf(tally.minute, Math.floor(at / TALLY_BUCKET_MS))[index] += value;
			tallyBucketOf(tally.day, tallyDayKey(at))[index] += value;
			// 30 天趋势里的"事故数"与这里的 triggered 是**同一处计数**(同一串只算一次),
			// 不在别处再数一遍 —— 两套口径会悄悄分叉。
			if (kind === 'triggered') historyIncident(at);
			markTallyDirty();
			return value;
		}

		/** 这个分钟/这一天里**最差的一次**——取 max 不是求和("最长一次"不是累计)。 */
		function noteTallySeverity(atMs, ms) {
			const tally = state.watch.tally;
			if (typeof ms !== 'number' || Number.isFinite(ms) === false || ms <= 0) return null;
			const at = typeof atMs === 'number' && Number.isFinite(atMs) ? atMs : Date.now();
			const minute = tallyBucketOf(tally.minute, Math.floor(at / TALLY_BUCKET_MS));
			const day = tallyBucketOf(tally.day, tallyDayKey(at));
			minute[TALLY_FIELDS.worstMs] = Math.max(minute[TALLY_FIELDS.worstMs], ms);
			day[TALLY_FIELDS.worstMs] = Math.max(day[TALLY_FIELDS.worstMs], ms);
			markTallyDirty();
			return ms;
		}

		/**
		 * 窗口聚合。窗口边界落在**分钟桶**上,所以实际覆盖范围是"从 now−ms 之后开始的那一分钟起" ——
		 * `coveredFromMs` / `coveredToMs` 一起给出来,让调用方能照实写范围,不用猜、也不用补造。
		 */
		function tallyWindow(ms, atMs) {
			const tally = state.watch.tally;
			const span = typeof ms === 'number' && ms > 0 ? ms : TALLY_MINUTES * TALLY_BUCKET_MS;
			const at = typeof atMs === 'number' && Number.isFinite(atMs) ? atMs : Date.now();
			const nowMinute = Math.floor(at / TALLY_BUCKET_MS);
			const oldest = Math.max(nowMinute - Math.floor(span / TALLY_BUCKET_MS) + 1, nowMinute - TALLY_MINUTES + 1);
			const bucket = tallyBlank();
			let worst = 0;
			let buckets = 0;
			for (let key = oldest; key <= nowMinute; key += 1) {
				const found = tally.minute.get(key);
				if (found === undefined) continue;
				buckets += 1;
				bucket[TALLY_FIELDS.triggered] += found[TALLY_FIELDS.triggered];
				bucket[TALLY_FIELDS.captured] += found[TALLY_FIELDS.captured];
				bucket[TALLY_FIELDS.coalesced] += found[TALLY_FIELDS.coalesced];
				bucket[TALLY_FIELDS.dropped] += found[TALLY_FIELDS.dropped];
				bucket[TALLY_FIELDS.failed] += found[TALLY_FIELDS.failed];
				bucket[TALLY_FIELDS.trimmed] += found[TALLY_FIELDS.trimmed];
				worst = Math.max(worst, found[TALLY_FIELDS.worstMs]);
			}
			bucket[TALLY_FIELDS.worstMs] = worst;
			const row = tallySum(bucket);
			row.buckets = buckets;
			row.kept = state.watch.incidents.length;      // 留存证据数 —— 和 detected 不是一个东西
			row.windowMs = span;
			row.coveredFromMs = oldest * TALLY_BUCKET_MS;
			row.coveredToMs = (nowMinute + 1) * TALLY_BUCKET_MS;
			return row;
		}

		/** 某一天的汇总(**本地日期**)。没有就是全 0 且 `exists:false`,不补造数字。 */
		function tallyOfDay(dayKey) {
			const row = tallySum(state.watch.tally.day.get(dayKey));
			row.day = dayKey;
			row.exists = state.watch.tally.day.has(dayKey);
			return row;
		}

		/** 悬停给完整口径:四个数各有各的名字,并写清"同一串算一次"与"留存受容量限制"。 */
		function tallyTitle(ms, atMs) {
			const row = tallyWindow(ms, atMs);
			const lines = [
				`${translate('watchDetected')} ${row.detected}${translate('times')}(${spanText(row.windowMs)}${translate('tallyScopeSuffix')})`,
				`${translate('tallyCoalesced')} ${row.coalesced}${translate('times')} —— ${translate('tallyCoalescedHint')}`,
				`${translate('watchKept')} ${row.kept}${translate('tallyUnit')} —— ${translate('tallyKeepHint')}`,
				`${translate('watchLost')} ${row.lost}${translate('tallyUnit')}`,
			];
			if (row.worstMs > 0) lines.push(`${translate('tallyWorst')} ${Math.round(row.worstMs)}ms`);
			return lines.join('\n');
		}

		/** 导出件里的那一份(整机导出与事故包共用):三个数与口径一起给出来。 */
		function tallyReport(atMs) {
			const at = typeof atMs === 'number' && Number.isFinite(atMs) ? atMs : Date.now();
			const row = tallyWindow(TALLY_MINUTES * TALLY_BUCKET_MS, at);
			return {
				at: new Date(at).toISOString(),
				windowMs: row.windowMs,
				coveredFrom: new Date(row.coveredFromMs).toISOString(),
				coveredTo: new Date(row.coveredToMs).toISOString(),
				detected: row.detected,
				triggered: row.triggered,
				captured: row.captured,
				coalesced: row.coalesced,
				unsettled: row.unsettled,
				kept: row.kept,
				lost: row.lost,
				dropped: row.dropped,
				trimmed: row.trimmed,
				failed: row.failed,
				worstMs: round1(row.worstMs),
				buckets: row.buckets,
				expiredBuckets: state.watch.tally.expiredBuckets,
				expiredDays: state.watch.tally.expiredDays,
				loadError: state.watch.tally.loadError,
				savedAt: state.watch.tally.savedAt > 0 ? new Date(state.watch.tally.savedAt).toISOString() : null,
				scope: 'detected = triggered:一次卡顿一串触发只算一次;coalesced 是同串里被并掉的触发数(密度,不是次数);captured = 切成了几份现场;kept 是留存证据份数,受容量限制,不等于 detected;lost = (triggered - captured) + dropped + trimmed + failed;窗口边界落在分钟桶上,实际范围以 coveredFrom / coveredTo 为准',
				sessionCounters: '这是导出时刻的滚动 24h 计数;本次会话的计数在 watch.captured 等字段里 —— 两者不是同一个窗口,别相加',
			};
		}

		/** 合并落盘:一次卡顿里 `coalesced` 会被连加很多次(每帧一次触发),不能每次都写盘。 */
		function markTallyDirty() {
			const tally = state.watch.tally;
			tally.dirty = true;
			if (tally.timer !== 0) return;
			tally.timer = natives.setTimeout(() => { tally.timer = 0; saveTally(); }, TALLY_SAVE_DELAY_MS);
		}

		/** 落盘。体积很小(稀疏桶),但写失败照实记 —— 计数丢了要在面板上说得出原因。 */
		function saveTally() {
			const tally = state.watch.tally;
			if (tally.dirty === false) return true;
			const payload = {
				v: 1,
				savedAt: Date.now(),
				expiredBuckets: tally.expiredBuckets,
				expiredDays: tally.expiredDays,
				minute: {},
				day: {},
			};
			for (const [key, value] of tally.minute) payload.minute[key] = value;
			for (const [key, value] of tally.day) payload.day[key] = value;
			try {
				localStorage.setItem(LS_TALLY, JSON.stringify(payload));
				tally.dirty = false;
				tally.savedAt = payload.savedAt;
				tally.loadError = null;
				return true;
			} catch (error) {
				tally.loadError = `save:${error instanceof Error ? error.message : String(error)}`;
				return false;
			}
		}

		/** 读回。形状不对的**整桶丢掉**并记原因 —— 不把坏数据当成 0 混进统计里。 */
		function restoreTally() {
			const tally = state.watch.tally;
			let parsed = null;
			try { parsed = JSON.parse(localStorage.getItem(LS_TALLY) ?? 'null'); } catch (error) {
				tally.loadError = `parse:${error instanceof Error ? error.message : String(error)}`;
				return null;
			}
			if (parsed === null || typeof parsed !== 'object') return null;
			const pick = (source, target, asNumber) => {
				if (source === null || typeof source !== 'object') return 0;
				let rejected = 0;
				for (const key of Object.keys(source)) {
					const raw = source[key];
					if (Array.isArray(raw) === false || raw.length !== tallyBlank().length) { rejected += 1; continue; }
					if (raw.every((value) => typeof value === 'number' && Number.isFinite(value)) === false) { rejected += 1; continue; }
					target.set(asNumber === true ? Number(key) : key, raw.slice());
				}
				return rejected;
			};
			const badMinutes = pick(parsed.minute, tally.minute, true);
			const badDays = pick(parsed.day, tally.day, false);
			if (typeof parsed.expiredBuckets === 'number') tally.expiredBuckets = parsed.expiredBuckets;
			if (typeof parsed.expiredDays === 'number') tally.expiredDays = parsed.expiredDays;
			tally.savedAt = typeof parsed.savedAt === 'number' ? parsed.savedAt : 0;
			tally.prunedMinute = -1;   // 让下一次 bump 重扫一遍窗口
			if (badMinutes + badDays > 0) tally.loadError = `shape:${badMinutes + badDays}`;
			return tally.savedAt;
		}

		/** 只清计数(与"清事故"、"清读数"都分开:三个问题不一样)。 */
		function clearTally() {
			const tally = state.watch.tally;
			tally.minute.clear();
			tally.day.clear();
			tally.expiredBuckets = 0;
			tally.expiredDays = 0;
			tally.prunedMinute = -1;
			tally.dirty = true;
			saveTally();
			return true;
		}

		// ───────────────────── 30 天日聚合(方向 5:不存原始帧)─────────────────────
		/**
		 * 一天的聚合长什么样(布局见 HISTORY_FIELDS / HISTORY_LEN):
		 *   活跃秒 / 活跃分钟 / 帧样本数 / 最差帧 / 事故数 / 流式秒 / 空闲秒 / 上一秒 / 上一分钟 / 直方图。
		 * 为什么用直方图而不是原始帧:p50 / p99 只需要"每个区间落了多少帧",30 天 × 10 档一共
		 * 300 个数,落盘只有几 KB;原始帧一天就是几十万条,与"不扩 3MB 事故留存"直接冲突。
		 * ⚠️ 分位是**桶的上沿**(例如 p99 落在 100–200ms 档就报 200ms)—— 粗参照,不是回归判定。
		 */
		function historyBlank() {
			const row = new Array(HISTORY_LEN).fill(0);
			row[HISTORY_FIELDS.lastSec] = -1;
			row[HISTORY_FIELDS.lastMin] = -1;
			return row;
		}

		function historyBucketOf(ms) {
			for (let index = 0; index < HISTORY_EDGES.length; index += 1) {
				if (ms <= HISTORY_EDGES[index]) return index;
			}
			return HISTORY_EDGES.length;
		}

		/** 30 个日历日窗口里最老的那一天(按本地日期;用正午再减天,避开夏令时把日期推前/推后)。 */
		function historyOldestKey(atMs) {
			const d = new Date(atMs);
			d.setHours(12, 0, 0, 0);
			d.setDate(d.getDate() - (HISTORY_DAYS - 1));
			return tallyDayKey(d.getTime());
		}

		/** 丢掉 30 个日历日之外的日聚合。同一天只扫一次;`expiredDays` 照实累计。 */
		function pruneHistory(atMs) {
			const history = state.watch.history;
			const dayKey = tallyDayKey(atMs);
			if (history.prunedDay === dayKey) return history.expiredDays;
			history.prunedDay = dayKey;
			const oldest = historyOldestKey(atMs);
			for (const key of [...history.day.keys()]) {
				if (key < oldest) { history.day.delete(key); history.expiredDays += 1; }
			}
			// 兜底:按日期字符串排序只留最近 HISTORY_DAYS 个(键是补零的 YYYY-MM-DD,排序即时间序)
			const keys = [...history.day.keys()].sort();
			while (keys.length > HISTORY_DAYS) { history.day.delete(keys.shift()); history.expiredDays += 1; }
			return history.expiredDays;
		}

		function historyDay(atMs) {
			const history = state.watch.history;
			const key = tallyDayKey(atMs);
			let row = history.day.get(key);
			if (row !== undefined) return row;
			pruneHistory(atMs);
			row = historyBlank();
			history.day.set(key, row);
			return row;
		}

		/**
		 * 记一帧(非间隙,或可见冻结)。`streaming` 决定场景分布;同一秒里只记一次活跃秒,
		 * 所以 `streamingSeconds + idleSeconds === activeSeconds` 恒成立(有断言)。
		 * 间隙(页面隐藏 / 时钟跳变)不算帧:它们不是"这一帧有多慢"。
		 */
		function historyFrame(ms, atMs, streaming) {
			if (typeof ms !== 'number' || Number.isFinite(ms) === false || ms <= 0) return null;
			const at = typeof atMs === 'number' && Number.isFinite(atMs) ? atMs : Date.now();
			const row = historyDay(at);
			row[HISTORY_FIELDS.hist + historyBucketOf(ms)] += 1;
			row[HISTORY_FIELDS.frames] += 1;
			if (ms > row[HISTORY_FIELDS.worstMs]) row[HISTORY_FIELDS.worstMs] = ms;
			const second = Math.floor(at / 1000);
			if (second !== row[HISTORY_FIELDS.lastSec]) {
				row[HISTORY_FIELDS.lastSec] = second;
				row[HISTORY_FIELDS.activeSec] += 1;
				row[streaming === true ? HISTORY_FIELDS.streaming : HISTORY_FIELDS.idle] += 1;
				const minute = Math.floor(at / 60000);
				if (minute !== row[HISTORY_FIELDS.lastMin]) {
					row[HISTORY_FIELDS.lastMin] = minute;
					row[HISTORY_FIELDS.activeMin] += 1;
				}
			}
			state.watch.history.dirty = true;
			return ms;
		}

		/** 一天里检测到几次卡顿 —— 与 bumpTally('triggered') 同一处计数,不另算一遍。 */
		function historyIncident(atMs) {
			const at = typeof atMs === 'number' && Number.isFinite(atMs) ? atMs : Date.now();
			const row = historyDay(at);
			row[HISTORY_FIELDS.incidents] += 1;
			state.watch.history.dirty = true;
			return row[HISTORY_FIELDS.incidents];
		}

		/**
		 * 直方图上的分位:nearest-rank,返回**桶的上沿**。最后一个桶(>2000ms)用真实最差帧,
		 * 不把 2000 当成上界。没有样本返回 null(不补 0)。
		 */
		function historyQuantile(counts, q, worstMs) {
			let total = 0;
			for (const count of counts) total += count;
			if (total === 0) return null;
			const rank = Math.max(1, Math.ceil(q * total));
			let seen = 0;
			for (let index = 0; index < counts.length; index += 1) {
				seen += counts[index];
				if (seen < rank) continue;
				if (index < HISTORY_EDGES.length) return HISTORY_EDGES[index];
				return Math.max(HISTORY_EDGES[HISTORY_EDGES.length - 1], typeof worstMs === 'number' ? worstMs : 0);
			}
			return null;
		}

		/** 最近 30 个日历日,一天一格;没有数据的那天 `exists:false`(留空,不补 0)。 */
		function historyCells(atMs) {
			const at = typeof atMs === 'number' && Number.isFinite(atMs) ? atMs : Date.now();
			const history = state.watch.history;
			const base = new Date(at);
			base.setHours(12, 0, 0, 0);
			const cells = [];
			for (let i = HISTORY_DAYS - 1; i >= 0; i -= 1) {
				const d = new Date(base.getTime());
				d.setDate(d.getDate() - i);
				const key = tallyDayKey(d.getTime());
				const row = history.day.get(key);
				if (row === undefined) { cells.push({ day: key, exists: false }); continue; }
				const counts = row.slice(HISTORY_FIELDS.hist, HISTORY_FIELDS.hist + HISTORY_EDGES.length + 1);
				const worst = row[HISTORY_FIELDS.worstMs];
				const p50 = historyQuantile(counts, 0.5, worst);
				const p99 = historyQuantile(counts, 0.99, worst);
				cells.push({
					day: key,
					exists: true,
					activeSeconds: row[HISTORY_FIELDS.activeSec],
					activeMinutes: row[HISTORY_FIELDS.activeMin],
					frames: row[HISTORY_FIELDS.frames],
					worstMs: round1(worst),
					p50Ms: p50 === null ? null : round1(p50),
					p99Ms: p99 === null ? null : round1(p99),
					streamingSeconds: row[HISTORY_FIELDS.streaming],
					idleSeconds: row[HISTORY_FIELDS.idle],
					incidents: row[HISTORY_FIELDS.incidents],
				});
			}
			return cells;
		}

		/** 导出件 / 面板共用的一份日聚合(只含真有样本的天;缺的天在 `historyCells` 里是空格)。 */
		function historyReport(atMs) {
			const at = typeof atMs === 'number' && Number.isFinite(atMs) ? atMs : Date.now();
			const cells = historyCells(at);
			const rows = cells.filter((cell) => cell.exists === true);
			return {
				at: new Date(at).toISOString(),
				days: HISTORY_DAYS,
				coveredFrom: cells.length === 0 ? null : cells[0].day,
				coveredTo: cells.length === 0 ? null : cells[cells.length - 1].day,
				daysWithData: rows.length,
				activeMinutes: rows.reduce((sum, row) => sum + row.activeMinutes, 0),
				savedAt: state.watch.history.savedAt > 0 ? new Date(state.watch.history.savedAt).toISOString() : null,
				expiredDays: state.watch.history.expiredDays,
				loadError: state.watch.history.loadError,
				rows,
				scope: '每天一条聚合,不存原始帧;p50 / p99 由固定直方图桶估出,报的是桶的上沿;activeMinutes = 有帧样本的分钟数;streamingSeconds + idleSeconds = activeSeconds(按帧所在秒记一次);可见冻结算一帧,页面隐藏 / 时钟跳变的间隙不算帧;incidents 与 tally 的 detected 同一处计数;只保留最近 30 个日历日。样本稀疏或场景混杂的日子不能直接比 —— 这是粗参照,不是回归判定',
			};
		}

		/** 落盘。历史不是事故:它只进新的 LS_HISTORY,不占 WATCH_PERSIST_MAX_BYTES 那 3MB。 */
		function saveHistory() {
			const history = state.watch.history;
			if (history.dirty === false) return true;
			const payload = { v: 1, savedAt: Date.now(), expiredDays: history.expiredDays, days: {} };
			for (const [key, value] of history.day) payload.days[key] = value;
			try {
				localStorage.setItem(LS_HISTORY, JSON.stringify(payload));
				history.dirty = false;
				history.savedAt = payload.savedAt;
				history.loadError = null;
				return true;
			} catch (error) {
				history.loadError = `save:${error instanceof Error ? error.message : String(error)}`;
				return false;
			}
		}

		/** 读回:形状不对的**整天丢掉**并记原因;键不存在 = 没有历史(不是 0)。 */
		function restoreHistory() {
			const history = state.watch.history;
			let parsed = null;
			try { parsed = JSON.parse(localStorage.getItem(LS_HISTORY) ?? 'null'); } catch (error) {
				history.loadError = `parse:${error instanceof Error ? error.message : String(error)}`;
				return null;
			}
			if (parsed === null || typeof parsed !== 'object') return null;
			let rejected = 0;
			if (parsed.days !== null && typeof parsed.days === 'object') {
				for (const key of Object.keys(parsed.days)) {
					const raw = parsed.days[key];
					// 日期键必须是补零的 YYYY-MM-DD:否则它会混进排序、把真的 30 天挤出去
					if (/^\d{4}-\d{2}-\d{2}$/.test(key) === false) { rejected += 1; continue; }
					if (Array.isArray(raw) === false || raw.length !== HISTORY_LEN) { rejected += 1; continue; }
					if (raw.every((value) => typeof value === 'number' && Number.isFinite(value)) === false) { rejected += 1; continue; }
					history.day.set(key, raw.slice());
				}
			}
			if (typeof parsed.expiredDays === 'number') history.expiredDays = parsed.expiredDays;
			history.savedAt = typeof parsed.savedAt === 'number' ? parsed.savedAt : 0;
			history.prunedDay = '';   // 让下一次记帧重扫一遍窗口
			pruneHistory(Date.now());
			if (rejected > 0) history.loadError = `shape:${rejected}`;
			return history.savedAt;
		}

		function clearHistory() {
			const history = state.watch.history;
			history.day.clear();
			history.expiredDays = 0;
			history.prunedDay = '';
			history.dirty = true;
			saveHistory();
			return true;
		}

		// ───────────────────────────── FPS:1 秒滚动窗口 ─────────────────────────────
		const SELF_RING = 600;
		const SELF_PHASE_RING = 240;   // 分相计时环:每秒一次的回调留最近 4 分钟

		/**
		 * A1:记录器自身开销。测量别人的东西必须先自证"我没让它变慢" —— 每帧给自己的
		 * rAF 回调计时,留最近 600 帧,面板与导出件都给 p99 与峰。
		 */
		function recordSelf(ms) {
			const ring = state.render.selfRing;
			if (ring.length < SELF_RING) ring.push(ms);
			else { ring[state.render.selfAt % SELF_RING] = ms; state.render.selfAt += 1; }
			state.render.selfCount += 1;
			if (ms > state.render.selfMax) state.render.selfMax = ms;
		}

		/**
		 * 分相自计时:frame 之外的常开定时器(sampleTick / sampleDom / flush)各留一个环。
		 * 每次调用都记,含"这次什么都没做"的 flush —— 它也要算进记录器自己的成本里。
		 */
		function recordSelfPhase(phase, ms) {
			const entry = state.render.selfPhases === undefined ? undefined : state.render.selfPhases[phase];
			if (entry === undefined) return;
			if (entry.ring.length < SELF_PHASE_RING) entry.ring.push(ms);
			else { entry.ring[entry.at % SELF_PHASE_RING] = ms; entry.at += 1; }
			entry.count += 1;
			if (ms > entry.max) entry.max = ms;
		}

		/**
		 * 一个分相环的 p99 / 峰 / 样本数;空环照实给 null,不编 0。
		 * `samples` 是**环内**样本数(≤ SELF_RING / SELF_PHASE_RING),与 p99 同分母;
		 * 累计调用次数在 `count` 里,不混进这个读数 —— 以前这里给的是累计数,长会话会印成
		 * 「p99 12.3ms · 峰 45.6ms · 200000」,让人误以为 p99 算在 20 万个样本上。
		 */
		function selfPhaseStats(entry) {
			if (entry === undefined || entry.ring.length === 0) return { p99: null, max: null, samples: 0 };
			const sorted = entry.ring.slice().sort((a, b) => a - b);
			return { p99: round1(percentile(sorted, 99)), max: round1(entry.max), samples: entry.ring.length };   // percentile 的 p 是百分数
		}

		function selfStats() {
			const frame = selfPhaseStats({
				ring: state.render.selfRing,
				max: state.render.selfMax,
				count: state.render.selfCount,
			});
			const phases = state.render.selfPhases;
			return {
				p99: frame.p99,
				max: frame.max,
				samples: frame.samples,
				// frame 之外的三个分相:常开档的主要成本在这里,不只报 rAF。
				phases: {
					frame,
					sampleTick: selfPhaseStats(phases === undefined ? undefined : phases.sampleTick),
					sampleDom: selfPhaseStats(phases === undefined ? undefined : phases.sampleDom),
					flush: selfPhaseStats(phases === undefined ? undefined : phases.flush),
				},
			};
		}

		function recorderText() {
			const stats = selfStats();
			// n= 写明这是**样本数**(环内,与 p99 同分母),不是裸数字 —— 不然读不出比例。
			return stats.p99 === null ? translate('none') : `p99 ${stats.p99}ms · ${translate('peak')} ${stats.max}ms · n=${stats.samples}`;
		}

		/**
		 * 长间隙分类(纯函数,便于离线复现):
		 *   hidden          —— 页面当时不可见(visibilitychange 记录或当前 state 不是 visible);
		 *   visible-freeze  —— 可见 + 时间源没有跳变,或有 longtask / LoAF 与这段重叠(直接证据);
		 *   time-jump       —— 可见但墙钟与性能时钟对不上,更像系统睡眠 / 时钟被改,不当冻结。
		 * 返回 null = 没到间隙线(短帧不进这个判据)。
		 * ⚠️ 不修改 gap:true 的语义:三种间隙都仍是 gap,只是多一个原因标签。
		 */
		function gapReasonFor(delta, visibility, hiddenOverlap, wallDelta, hasJsOverlap) {
			if (typeof delta !== 'number' || Number.isFinite(delta) === false || delta < WATCH_GAP_MS) return null;
			if (visibility !== 'visible' || hiddenOverlap === true) return 'hidden';
			if (hasJsOverlap === true) return 'visible-freeze';
			if (typeof wallDelta === 'number' && Number.isFinite(wallDelta) && Math.abs(wallDelta - delta) > WATCH_TIME_JUMP_MS) return 'time-jump';
			return 'visible-freeze';
		}

		// 跨帧的可见性 / 墙钟轨迹:不放进 state 四片 —— 它们只在 frame() 与 visibilitychange
		// 之间用,不是面板读数;stop() 会清掉,避免下次 start 把旧区间当成本次证据。
		let lastFrameWallAt = 0;
		let hiddenSince = 0;
		const hiddenRanges = [];
		const HIDDEN_RANGE_MAX = 16;
		function visibilityTrackStart() {
			lastFrameWallAt = 0;
			hiddenSince = document.visibilityState === 'hidden' ? performance.now() : 0;
			W.addEventListener('visibilitychange', rememberVisibility);
		}
		function visibilityTrackStop() {
			W.removeEventListener('visibilitychange', rememberVisibility);
			lastFrameWallAt = 0;
			hiddenSince = 0;
			hiddenRanges.length = 0;
		}
		function rememberVisibility() {
			if (document.visibilityState === 'hidden') {
				if (hiddenSince === 0) hiddenSince = performance.now();
				return;
			}
			if (hiddenSince === 0) return;
			hiddenRanges.push({ from: hiddenSince, to: performance.now() });
			if (hiddenRanges.length > HIDDEN_RANGE_MAX) hiddenRanges.shift();
			hiddenSince = 0;
		}
		/** 这段间隙里有没有"页面当时确实隐藏"的证据(只认与区间重叠的记录)。 */
		function hiddenOverlaps(start, end) {
			if (document.visibilityState === 'hidden') return true;
			if (hiddenSince !== 0 && hiddenSince < end) return true;
			for (const range of hiddenRanges) if (range.from < end && range.to > start) return true;
			return false;
		}
		/** 这段间隙里有没有 JS 直接证据(LoAF / longtask 与区间重叠)。 */
		function jsOverlaps(start, end) {
			for (const row of state.watch.loaf) if (row.t < end && row.t + row.dur > start) return true;
			for (const row of state.render.longTasks) if (row.at < end && row.at + row.ms > start) return true;
			return false;
		}

		function frame() {
			if (state.render.on === false) return;
			// 武装窗口的**超时兜底**:后台节流会把 setInterval/setTimeout 一起拖住,但只要页面还在
			// 跑 rAF,回到前台的第一帧就会走到这里 —— 到点必须还原,不能让临时插桩留在页面上。
			// 没武装时这里只多一次字符串比较,不做时钟读取。
			if (state.render.armed.phase === 'armed' && armedTickDue(state.render.armed, Date.now())) disarmArmed('timeout');
			const selfStarted = performance.now();
			const now = performance.now();
			const wallNow = Date.now();
			const busy = state.render.busyMs;
			state.render.busyMs = 0;
			state.render.windowFrames += 1;
			if (state.render.lastFrameAt !== 0) {
				const delta = now - state.render.lastFrameAt;
				// rAF 被挂起(标签页隐藏/系统休眠)后回来的第一帧,delta 可能是几百秒。
				// 那是间隙不是卡顿:以前它会直接顶成"最差帧",面板红一整秒(实测误导读数)。
				// 现在间隙只进守夜层的帧环(标记 gap),并且重置这一秒的窗口 —— 间隙期间
				// 我们本来就没在测量,不该拿它去算 FPS 与最差帧。
				// 但"间隙"不等于"页面隐藏":可见状态下的 2s 冻结也走这条路(实测 LoAF 能起
				// 捕获,summary.worstFrameMs 却只剩 16.7ms)。所以先分类再交给守夜层:
				// 可见冻结仍然进帧环、仍然 gap:true,但 gapReason 记下来,守夜层据此触发与汇总。
				const isGap = delta >= WATCH_GAP_MS;
				let gapReason = null;
				if (isGap) {
					const wallDelta = lastFrameWallAt === 0 ? null : wallNow - lastFrameWallAt;
					const start = now - delta;
					gapReason = gapReasonFor(delta, document.visibilityState,
						hiddenOverlaps(start, now), wallDelta, jsOverlaps(start, now));
					state.render.windowStart = now;
					state.render.windowFrames = 0;
					state.render.worstFrameMs = 0;
					state.render.unattrSum = 0;
					state.render.unattrCount = 0;
					state.render.unattrWorst = 0;
				} else {
					if (delta > state.render.worstFrameMs) state.render.worstFrameMs = delta;
					const idle = delta - busy;
					if (idle > 0) state.render.unattrSum += idle;
					state.render.unattrCount += 1;
					if (idle > state.render.unattrWorst) state.render.unattrWorst = idle;
				}
				watchFrame(now, delta, isGap, gapReason);
				// 30 天趋势:间隙(页面隐藏 / 时钟跳变)不算帧;可见冻结算"最差帧" ——
				// 它就是用户感到的那一下,不该因为进了 gap 分支就被静默排除。
				if (isGap === false || gapReason === 'visible-freeze') historyFrame(delta, wallNow, state.watch.streaming);
			}
			state.render.lastFrameAt = now;
			lastFrameWallAt = wallNow;
			const span = now - state.render.windowStart;
			if (span >= 1000) {
				state.render.fps = (state.render.windowFrames * 1000) / span;
				state.render.frameWorst = state.render.worstFrameMs;
				state.render.attributedPerSec = state.render.attributedMs;
				state.render.ltPerSec = state.render.ltThisSecond;
				state.render.ltThisSecond = 0;
				state.render.unattrAvg = state.render.unattrCount === 0 ? 0 : state.render.unattrSum / state.render.unattrCount;
				state.render.unattrPeak = state.render.unattrWorst;
				state.render.windowFrames = 0;
				state.render.worstFrameMs = 0;
				state.render.attributedMs = 0;
				state.render.unattrSum = 0;
				state.render.unattrCount = 0;
				state.render.unattrWorst = 0;
				state.render.windowStart = now;
			}
			recordSelf(performance.now() - selfStarted);
			state.render.fpsLoop = natives.requestAnimationFrame(frame);
		}

		// ───────────────────────────── Longtask + 元凶 ─────────────────────────────
		/** 哪段回调与这条 longtask 时间上重叠最多 —— 那就是最可能的元凶。 */
		function blame(start, duration) {
			const end = start + duration;
			const now = performance.now();
			let owner = null;
			let best = 0;
			const consider = (frame, to) => {
				const overlap = Math.min(to, end) - Math.max(frame.from, start);
				if (overlap > best) { best = overlap; owner = frame.owner; }
			};
			// 先看此刻仍在执行的回调:一口吃满 60ms 的那次,通常在 longtask 上报时还挂在栈上。
			for (const frame of state.render.stack) consider(frame, now);
			for (let i = state.render.recent.length - 1; i >= 0; i--) {
				const frame = state.render.recent[i];
				if (frame.to > start) consider(frame, frame.to);
			}
			return owner;
		}

		/** 这段时间里被采样到的 DOM 写入者组件(多数票)。fiber 那条只看到"容器变了"时,它才是线索。 */
		function recentWriteComponent(start, duration) {
			const end = start + duration + 200;
			const tally = new Map();
			for (const write of recentWrites) {
				if (write.at < start - 200 || write.at > end || write.component === null) continue;
				tally.set(write.component, (tally.get(write.component) ?? 0) + 1);
			}
			let top = null;
			for (const [name, count] of tally) if (top === null || count > top[1]) top = [name, count];
			return top === null ? null : top[0];
		}

		function addLongTask(entry) {
			const owner = blame(entry.startTime, entry.duration);
			const component = fiberOwner();
			const domComponent = recentWriteComponent(entry.startTime, entry.duration);
			const subtreeComponent = subtreeOwner();
			state.render.ltTotal += 1;
			state.render.ltThisSecond += 1;
			state.render.ltSeq += 1;
			state.render.longTasks.push({
				seq: state.render.ltSeq,
				t: Date.now(),
				at: round1(entry.startTime),
				ms: round1(entry.duration),
				owner,
				component,
				subtreeComponent,
				domComponent,
				source: owner === null ? (component === null ? 'none' : 'render') : (component === null ? 'scheduler' : 'scheduler+render'),
			});
			const record = state.render.longTasks[state.render.longTasks.length - 1];
			// 命中口径 = 三条腿任一非 none,与面板上的分布完全同一套判定
			// (旧版这里漏了 dom 腿:只有 DOM 写入归因的长任务进了分布、却没进命中数)
			if (legOf(record) !== 'none') state.render.ltBlamed += 1;
			applyLongTaskStats(record);
			if (state.render.longTasks.length > 200) {
				const dropped = state.render.longTasks.length - 200;
				state.render.longTasks.splice(0, dropped);
				state.render.ltDropped += dropped;
			}
			state.ui.displayKey = displayKey();
		}

		function startLongTask() {
			if (typeof W.PerformanceObserver !== 'function') return null;
			const supported = W.PerformanceObserver.supportedEntryTypes;
			if (Array.isArray(supported) && supported.indexOf('longtask') === -1) return null;
			try {
				const observer = new W.PerformanceObserver((list) => {
					for (const entry of list.getEntries()) addLongTask(entry);
				});
				observer.observe({ entryTypes: ['longtask'] });
				return observer;
			} catch (error) {
				return null; // 不支持 longtask 观测:其余三项照常工作
			}
		}

		function worstLongTask() {
			const cutoff = performance.now() - LT_WINDOW_MS;
			let worst = null;
			for (const item of state.render.longTasks) if (item.at >= cutoff && (worst === null || item.ms > worst.ms)) worst = item;
			return worst;
		}

		// ───────────────────────────────── DOM ─────────────────────────────────
		function nodeCount(root) {
			return root === null ? 0 : root.getElementsByTagName('*').length + 1;
		}

		function push(series, point) {
			series.push(point);
			if (series.length > 40) series.shift(); // 2 秒一点 ≈ 80 秒窗口(慢档 10 秒一点 ≈ 6.7 分钟;rate 用真实跨度算)
		}

		function sampleDom() {
			const selfStarted = performance.now();
			state.render.dom.total = document.getElementsByTagName('*').length - nodeCount(state.ui.root);
			push(state.render.dom.series, { t: performance.now(), n: state.render.dom.total });
			// 堆用量:非标准 API,只有 Chromium 系有;没有就不显示这一行。
			const memory = W.performance === undefined ? undefined : W.performance.memory;
			state.render.heap = memory === undefined ? null : memory.usedJSHeapSize;
			if (state.render.heap !== null) push(state.render.heapSeries, { t: performance.now(), n: state.render.heap });
			for (const target of TARGETS) {
				let entry = state.render.targets.get(target.id);
				if (entry === undefined) {
					entry = { nodes: null, series: [] };
					state.render.targets.set(target.id, entry);
				}
				const element = target.find() ?? null;
				entry.nodes = element === null ? null : nodeCount(element);
				if (entry.nodes !== null) push(entry.series, { t: performance.now(), n: entry.nodes });
			}
			recordSelfPhase('sampleDom', performance.now() - selfStarted);
		}

		/**
		 * DOM 采样的自适应调度:每次按**上一次量到的**节点数与折叠态决定下一次间隔
		 * (>5k 节点或折叠态 → 10 秒)。不用 setInterval,因为周期要能变;
		 * `series` 的语义不变,只是长会话里点更稀。
		 */
		function scheduleDomSample() {
			if (state.render.on === false) return;
			const delay = domSampleInterval(state.render.dom.total, state.ui.collapsed);
			state.render.domTimer = natives.setTimeout(() => {
				if (state.render.on === false) return;
				sampleDom();
				scheduleDomSample();
			}, delay);
		}

		/**
		 * 增速(个/分钟,堆那一路是字节/分钟)。默认只取最近 6 个采样点(≈12 秒):
		 * 用 80 秒窗口时页面早就停止增长了、读数还在慢慢衰减,看不出"空闲时是否还在涨"。
		 */
		function rate(series, points = 6) {
			const slice = series.length > points ? series.slice(-points) : series;
			if (slice.length < 2) return 0;
			const first = slice[0];
			const last = slice[slice.length - 1];
			const span = last.t - first.t;
			return span < 500 ? 0 : ((last.n - first.n) * 60000) / span;
		}

		// ───────────────────────── 归因表 / 采样 / 持久化 ─────────────────────────
		/**
		 * 每秒打一次"活桩":算每个插件这一秒的回调次数/耗时,再做 EMA 平滑。
		 * 单次便宜但高频(每 1.5 秒一次那种)在总和上不显眼,在"次/秒"上很显眼。
		 */
		function updateRates(now) {
			const seconds = state.render.lastTick === 0 ? 1 : Math.max((now - state.render.lastTick) / 1000, 0.2);
			state.render.lastTick = now;
			for (const entry of state.render.plugins.values()) {
				// 第一次只建立基线:若把基线当成"这一秒 0 次",EMA 会被 0 拖低。
				const first = entry.lastCount === undefined;
				const count = first ? 0 : entry.count - entry.lastCount;
				const ms = first ? 0 : entry.ms - entry.lastMs;
				entry.lastCount = entry.count;
				entry.lastMs = entry.ms;
				if (first) continue;
				const cps = count / seconds;
				const msps = ms / seconds;
				entry.cps = entry.cps === undefined ? cps : entry.cps * 0.6 + cps * 0.4;
				entry.msps = entry.msps === undefined ? msps : entry.msps * 0.6 + msps * 0.4;
				if (entry.cpsPeak === undefined || cps > entry.cpsPeak) entry.cpsPeak = cps;
			}
		}

		function pluginTable() {
			const rows = [];
			for (const [id, value] of state.render.plugins) {
				rows.push({
					id,
					count: value.count,
					ms: round1(value.ms),
					cps: round1(value.cps ?? 0),
					msps: round1(value.msps ?? 0),
					cpsPeak: round1(value.cpsPeak ?? 0),
				});
			}
			rows.sort((a, b) => b.ms - a.ms || b.count - a.count);
			return rows;
		}

		/** 窗口开始时的写入计数快照,用来算"这段时间谁真的写了节点"。 */
		function domWriteSnapshot() {
			const snapshot = new Map();
			for (const [id, entry] of state.render.domWrites) {
				snapshot.set(id, { count: entry.count, components: new Map(entry.components ?? new Map()) });
			}
			return snapshot;
		}

		/**
		 * 窗口内的写入增量。必须用增量:累计表会在"这一分钟一个节点都没加"的空闲窗口里
		 * 照样列出历史第一名(实测导出里就是这样冤枉了 ReasoningRow),那就等于没点名。
		 */
		function domWriteDelta(snapshot) {
			const rows = [];
			for (const [id, entry] of state.render.domWrites) {
				const before = snapshot.get(id);
				const gained = entry.count - (before === undefined ? 0 : before.count);
				if (gained <= 0) continue;
				const components = [];
				for (const [name, count] of entry.components ?? new Map()) {
					const base = before === undefined ? 0 : before.components.get(name) ?? 0;
					if (count - base > 0) components.push({ name, count: count - base });
				}
				components.sort((a, b) => b.count - a.count);
				rows.push({
					id,
					estimatedCount: gained,
					component: components.length === 0 ? null : components[0].name,
					components: components.slice(0, 2),
				});
			}
			rows.sort((a, b) => b.estimatedCount - a.estimatedCount);
			return rows;
		}

		/**
		 * 渲染型卡顿自测的结果:longtask / fiber / DOM 写入三条腿**各自**测到什么。
		 *
		 * 纯函数(输入 = 自测记账 + longtask 明细 + DOM 写入增量),面板、控制台与离线断言
		 * 读同一份结构;不再像旧版那样把三条腿揉成一句、让读的人猜哪条命中了。
		 */
		function stressReport(mark, longTasks, writes) {
			if (mark === null || mark === undefined) return null;
			const from = mark.at - 500;
			const to = mark.at + STRESS_OBSERVE_MS + 500;
			const rows = (Array.isArray(longTasks) ? longTasks : [])
				.filter((row) => row !== null && typeof row === 'object'
					&& typeof row.t === 'number' && row.t >= from && row.t <= to);
			let top = null;
			let fiber = null;
			for (const row of rows) {
				if (top === null || row.ms > top.ms) top = row;
				if (legOf(row) !== 'fiber') continue;
				if (fiber === null || row.ms > fiber.ms) fiber = row;
			}
			// DOM 写入腿:优先认自测夹具(PerfHudStress);它没被采样到,再退回这段时间写得最多的那个。
			// 两个都要照实标:退回来的那个**不是**自测自己,别让读的人以为夹具命中了。
			const list = Array.isArray(writes) ? writes : [];
			let write = null;
			let targeted = false;
			for (const row of list) {
				const components = Array.isArray(row.components) ? row.components : [];
				const named = components.some((item) => item !== null && item !== undefined && item.name === 'PerfHudStress');
				if (row.component === 'PerfHudStress' || named || String(row.id).indexOf('PerfHudStress') !== -1) { write = row; targeted = true; break; }
			}
			if (write === null && list.length > 0) write = list[0];
			// 采样行里的 component 是"写得最多的那个";命中自测时优先报夹具自己的名字。
			const writeNamed = write === null ? null
				: (write.components ?? []).find((item) => item !== null && item !== undefined && item.name === 'PerfHudStress') ?? null;
			const writeName = writeNamed === null ? (write === null ? null : write.component ?? null) : writeNamed.name;
			const legs = {
				longtask: {
					hit: top !== null,
					rows: rows.length,
					ms: top === null ? null : round1(top.ms),
					at: top === null ? null : round1(top.at),
					t: top === null ? null : round1(top.t),
					owner: top === null ? null : top.owner ?? null,
					component: top === null ? null : top.component ?? null,
					leg: top === null ? null : legOf(top),
				},
				fiber: {
					hit: fiber !== null,
					ms: fiber === null ? null : round1(fiber.ms),
					component: fiber === null ? null : fiber.component ?? null,
				},
				dom: {
					hit: write !== null && write.estimatedCount > 0,
					targeted,
					writes: write === null ? 0 : Math.round(write.estimatedCount),
					id: write === null ? null : write.id ?? null,
					component: writeName,
					components: write === null ? [] : (write.components ?? []).slice(0, 2),
				},
			};
			const base = {
				ok: mark.rendered !== false,
				state: mark.rendered === false ? 'no-render' : 'settled',
				at: mark.at,
				nodes: mark.nodes,
				burnMs: mark.burnMs,
				windowMs: STRESS_OBSERVE_MS,
				sync: mark.sync === true,
				commitMs: mark.commitMs === undefined ? null : mark.commitMs,
				legs,
			};
			if (mark.rendered === false) {
				return { ...base, text: `${translate('stressDone')}: ${translate('stressNoRender')}` };
			}
			const mode = mark.sync === true ? translate('stressSync') : translate('stressSliced');
			const flush = mark.flush === false ? ` · ${translate('stressNoFlush')}` : '';
			const burn = typeof mark.burnMs === 'number' && mark.burnMs > 0 ? ` · ${translate('stressBurn')} ${mark.burnMs}ms` : '';
			const commit = mark.commitMs === undefined || mark.commitMs === null ? '' : ` · ${translate('stressCommit')} ${mark.commitMs}ms(${mode}${burn}${flush})`;
			const longtask = legs.longtask.hit ? `${translate('stressLongTask')} ${legs.longtask.ms}ms` : `${translate('stressLongTask')} ${translate('stressNoTask')}(${round1(STRESS_OBSERVE_MS / 1000)}s)`;
			const fiberText = legs.fiber.hit ? legs.fiber.component : translate('none');
			const domText = legs.dom.hit ? `≈${legs.dom.writes}${legs.dom.component === null ? '' : `(${legs.dom.component})`}` : translate('none');
			return {
				...base,
				text: `${translate('stressDone')}: ${longtask} · ${translate('legFiber')} ${fiberText} · ${translate('stressFromDom')} ${domText}${commit}`,
			};
		}

		/**
		 * 渲染型卡顿自测:一次提交里塞进 N 个节点 + 显式燃烧,给 longtask / fiber / DOM 写入
		 * 三条腿造受控输入。返回 **Promise**:longtask 由观察器异步投递,不能同步给结果。
		 *
		 * 两个坑都踩过:① 清理定时器(原来 400ms)比面板重渲染间隔(500ms)还短,节点还没被渲染
		 * 就被清了 —— 表现是"点了毫无反应";② 节点在屏幕外,即使生效也没有任何可见反馈。
		 * 现在:立即触发一次重渲染,渲染完由子组件自己清空,并在面板/控制台上写明三条腿各测到什么。
		 */
		async function stressSelfTest(nodes, burnMs) {
			const count = typeof nodes === 'number' && nodes > 0 ? Math.min(Math.floor(nodes), STRESS_MAX_NODES) : STRESS_DEFAULT_NODES;
			// 实测:两万个节点连渲染带布局只要 ~28ms,靠节点数凑不出稳定的 >50ms 长任务。
			// 所以保留节点(给 DOM 写入归因用)再显式燃烧一段 —— 面板上会写明"含人为燃烧",
			// 这是仪器自检,不冒充自然卡顿。
			const burn = typeof burnMs === 'number' && burnMs >= 0 ? Math.min(burnMs, STRESS_MAX_BURN_MS) : STRESS_DEFAULT_BURN_MS;
			const mark = {
				at: Date.now(),
				nodes: count,
				burnMs: burn,
				sync: flushSync !== null,
				flush: flushSync !== null,
				rendered: typeof state.ui.requestRender === 'function',
				commitMs: undefined,
				writes0: domWriteSnapshot(),
				result: null,
				text: `${translate('stressRunning')}: ${count}${translate('nodesSuffix')} …`,
			};
			state.ui.stress = mark;
			state.render.stressNodes = count;
			state.ui.stressBurn = burn;
			const render = state.ui.requestRender;
			if (typeof render === 'function') {
				if (flushSync !== null) {
					// 一次同步提交:整个 N 节点都在同一个任务里,长任务与 fiber 归属才算数。
					try {
						flushSync(() => render());
					} catch (error) {
						mark.sync = false;   // flushSync 用不了就走普通重渲染
						mark.flush = false;
						render();
					}
				} else {
					render();
				}
			}
			// 先渲染再挂清理定时器:计时从"渲染完成"起算,5 秒足够覆盖下一次面板 tick。
			natives.setTimeout(() => { state.render.stressNodes = 0; }, 5000);
			if (mark.rendered === false) {
				const failed = stressReport(mark, state.render.longTasks, []);
				mark.result = failed;
				mark.text = failed.text;
				return failed;
			}
			await new Promise((resolve) => natives.setTimeout(resolve, STRESS_OBSERVE_MS));
			const report = stressReport(mark, state.render.longTasks, domWriteDelta(mark.writes0));
			mark.result = report;
			mark.text = report.text;
			// 期间又跑了一次自测:别拿旧结果覆盖新的那一份(结果仍从返回值给出)。
			if (state.ui.stress === mark) bump();
			if (typeof console !== 'undefined' && typeof console.log === 'function') console.log(report.text);
			return report;
		}

		/** DOM 写入估算表(命中者按采样步长折算)。 */
		function domWriteTable() {
			const rows = [];
			for (const [id, entry] of state.render.domWrites) {
				const components = [...(entry.components ?? new Map()).entries()].sort((a, b) => b[1] - a[1]);
				rows.push({
					id,
					estimatedCount: entry.count,
					sampled: entry.ops,
					component: components.length === 0 ? null : components[0][0],
					components: components.slice(0, 2).map(([name, count]) => ({ name, count })),
				});
			}
			rows.sort((a, b) => b.estimatedCount - a.estimatedCount);
			return rows;
		}

		function sampleTick() {
			const selfStarted = performance.now();
			updateRates(performance.now());
			idleTick(performance.now());
			const worst = worstLongTask();
			ring.push({
				t: Date.now(),
				fps: round1(state.render.fps),
				frameMs: round1(state.render.frameWorst),
				ltCount: state.render.ltPerSec,
				nodes: state.render.dom.total,
				heap: state.render.heap,
				streaming: state.watch.streaming,
				rtt: linkStats(10).p50,
				hostP99: hostP99(),
				attributedMsPerSec: round1(state.render.attributedPerSec),
				unattrMsPerFrame: [round1(state.render.unattrAvg), round1(state.render.unattrPeak)],
				lt: worst === null ? null : { at: new Date(worst.t).toISOString(), ms: round1(worst.ms), owner: worst.owner },
				top: pluginTable().slice(0, TOP_N).map((row) => [row.id, row.count, row.ms, row.cps]),
			});
			if (ring.length > RING_MAX) ring.splice(0, ring.length - RING_MAX);
			state.ui.displayKey = displayKey();
			dirty = true;
			// 后台宿主段:事故刚结算时立刻取一次。事故窗口常常正压在**刚采完的那一段**上,而导出
			// 是用户随时点的一瞬间 —— 等到宿主快照的下一个 10 秒才取,那一份包里就可能没有 timeline。
			// 只在"结算数变了"时发请求(一天几次),不是按秒轮询。
			if (state.render.ambient === true && state.watch.captured !== ambientCapturedSeen) {
				ambientCapturedSeen = state.watch.captured;
				void syncHostAmbient();
			}
			recordSelfPhase('sampleTick', performance.now() - selfStarted);
		}

		// 上次触发后台段取回时的事故结算数(只用来"变了才取";不属于四片状态,也不落盘)
		let ambientCapturedSeen = 0;

		/**
		 * 诊断上下文落盘 / 读回:看的是哪条事故、事故里的哪一帧、自动跟最差还是最近。
		 * **只存 id 与 t,不存数据本身** —— 数据在事故包里;读回时找不到那条事故 / 那一帧就
		 * 老老实实退回自动(与 selectedIncident / pickedLoaf 同一条规矩:不指着一个不存在的东西)。
		 */
		function saveWatchUI() {
			try {
				localStorage.setItem(LS_WATCHUI, JSON.stringify({
					v: 1,
					mode: state.watch.mode === 'incident' ? 'incident' : 'live',
					selId: state.watch.selId,
					frameT: state.watch.frameT,
					scope: state.watch.scope,
					onlyBad: state.watch.onlyBad === true,
				}));
			} catch (error) { /* 记不住就本次会话有效 */ }
		}

		/** 读回诊断上下文。事故清单还没读回来时**不能**判定 id 是否有效,所以先原样存着。 */
		function restoreWatchUI() {
			const watch = state.watch;
			let parsed = null;
			try { parsed = JSON.parse(localStorage.getItem(LS_WATCHUI) ?? 'null'); } catch (error) { parsed = null; }
			if (parsed === null || typeof parsed !== 'object') return;
			if (parsed.mode === 'incident') watch.mode = 'incident';
			if (parsed.scope === 'latest') watch.scope = 'latest';
			if (parsed.onlyBad === true) watch.onlyBad = true;
			if (typeof parsed.selId === 'string') watch.selId = parsed.selId;
			if (typeof parsed.frameT === 'number' && Number.isFinite(parsed.frameT)) watch.frameT = parsed.frameT;
			// 落盘的 id 已经不在留存清单里(被更差的挤掉了 / 另一台机器写的)→ 退回自动,
			// 并把模式退回实时:没有事故可看时停在"历史事故"上下文只会是一片空缺状态。
			if (watch.selId !== null && pickIncident(watch.selId) === null) {
				watch.selId = null;
				watch.frameT = null;
				watch.mode = 'live';
			}
			if (watch.incidents.length === 0) watch.mode = 'live';
		}

		function restore() {
			try {
				const raw = localStorage.getItem(LS_RING);
				const parsed = raw === null ? null : JSON.parse(raw);
				if (parsed !== null && Array.isArray(parsed.samples)) for (const sample of parsed.samples.slice(-RING_MAX)) ring.push(sample);
			} catch (error) { /* 历史损坏:丢弃,不阻塞启动 */ }
			try { state.render.want = localStorage.getItem(LS_ON) !== '0'; } catch (error) { state.render.want = true; }
			try { state.ui.collapsed = localStorage.getItem(LS_UI) === '1'; } catch (error) { state.ui.collapsed = false; }
			try { state.render.precise = localStorage.getItem(LS_PRECISE) === '1'; } catch (error) { state.render.precise = false; }
			try { state.render.deep = localStorage.getItem(LS_DEEP) === '1'; } catch (error) { state.render.deep = false; }
			// 后台宿主采样:**默认关**,没有这个键就是关(与 want 那条"默认开"故意相反)。
			try { state.render.ambient = localStorage.getItem(LS_AMBIENT) === '1'; } catch (error) { state.render.ambient = false; }
			// 深录关着的时候不该还挂着精确归因(那会白拉那份 12MB 的 map)
			if (state.render.deep === false) state.render.precise = false;
			try {
				const saved = JSON.parse(localStorage.getItem(LS_GROUPS) ?? 'null');
				if (saved !== null && typeof saved === 'object') {
					for (const key of Object.keys(state.ui.groups)) if (typeof saved[key] === 'boolean') state.ui.groups[key] = saved[key];
				}
			} catch (error) { /* 折叠状态记不住就用默认 */ }
			try {
				const parsed = JSON.parse(localStorage.getItem(LS_MARKS) ?? 'null');
				if (Array.isArray(parsed)) state.ui.marks = parsed.slice(-100);
			} catch (error) { /* 标记坏了就算了 */ }
			restoreIncidents();
			restoreTally();
			restoreHistory();
			restoreWatchUI();
			restoreView();
			restoreHudPos();
			// 老 rev 的 sourcemap 分段表可重建;启动时清一次,别让它静默吃满配额。
			pruneMapCache();
		}

		/**
		 * 落盘只留最近一段:先按条数截(max),再按**序列化后的大小**从最旧的丢到预算内。
		 * 纯函数(不读时钟、不碰 localStorage),离线断言条数上限与预算守卫。
		 * 返回的数组仍按时间升序,读方(restore)看到的格式与旧版完全一样。
		 */
		function persistTail(samples, max, budget) {
			const tail = [];
			let size = RING_ENVELOPE_OVERHEAD;
			for (let i = samples.length - 1; i >= 0 && tail.length < max; i -= 1) {
				const piece = JSON.stringify(samples[i]);
				if (typeof piece !== 'string') continue;
				if (size + piece.length + 1 > budget) break;
				size += piece.length + 1;
				tail.unshift(samples[i]);
			}
			return tail;
		}

		function flush(force) {
			const selfStarted = performance.now();
			try {
				// 计数有自己的 dirty 标记:强制落盘(页面隐藏/关闭)时一并写,平时由 markTallyDirty 的
				// 定时器合并写(一次卡顿里 coalesced 每帧都会加,不能每帧写盘)
				if (force === true) saveTally();
				// 30 天聚合每帧都会变,平时由 start() 里独立的 5 秒定时器落盘(historyTimer);
				// 这里保留一次补写:force(pagehide / visibilitychange:hidden / 关 HUD)时即时落盘,
				// 平时与 60 秒 flush 同拍也无妨 —— saveHistory 按 dirty 标记去重,重复调用不重复写。
				saveHistory();
				if (dirty === false && force !== true) return;
				dirty = false;
				try {
					// 60 秒写一次、只写最近 120 条(≈52KB);先量大小再写,超预算继续丢最旧的。
					const samples = persistTail(ring, RING_PERSIST_MAX, RING_PERSIST_BUDGET);
					localStorage.setItem(LS_RING, JSON.stringify({ v: 1, savedAt: Date.now(), samples }));
				} catch (error) { /* 配额满:持久化放弃,内存缓冲照常 */ }
			} finally {
				recordSelfPhase('flush', performance.now() - selfStarted);
			}
		}
		// ───────────────────────── A2:跨会话基线 ─────────────────────────
		/**
		 * 一次会话的帧分布(整段帧环,不排除任何窗口)。
		 *
		 * 事故包里的 `baseline` 只是**同一个会话**的其余部分 —— 换一个会话就没法回答"这台机器
		 * 平时是多少"。所以每个会话落一条,只进导出件(面板不显示:它不是"现在"的读数)。
		 */
		function sessionRecord() {
			const stats = frameRing.stats();
			if (stats === null) return null;   // 一帧都没采到:不编数字
			return {
				at: new Date().toISOString(),          // 这条记录最后一次更新的时刻
				since: new Date(state.render.since > 0 ? state.render.since : Date.now()).toISOString(),   // 会话身份
				frames: stats.frames,
				p50: stats.p50, p90: stats.p90, p99: stats.p99, worstMs: stats.worstMs,
				fps: stats.fps, spanMs: stats.spanMs, busyMs: stats.busyMs,
			};
		}

		/** 只读:把落盘的跨会话基线读回来。坏 JSON / 形状不对都当空 —— 不写盘,也不静默改数。 */
		function readSessionBaselines() {
			try {
				const parsed = JSON.parse(localStorage.getItem(LS_SESSIONS) ?? 'null');
				return parsed !== null && Array.isArray(parsed.sessions) ? parsed.sessions : [];
			} catch (error) { return []; }
		}

		/**
		 * 本次会话 + 已落盘的旧会话合并成一份(按 since 认人去重,只留最近 SESSION_KEEP 条)。
		 * ⚠️ **纯函数,不写盘** —— 导出件(`snapshot()`)是文档承诺的**只读** API,验收器每轮会调它
		 * 若干次;那时每调一次就重写一遍 localStorage 是错的语义。落盘只在 `saveSessionBaseline()`
		 * 里发生,而它只由 `pagehide` 触发。
		 */
		function mergeSessionBaseline() {
			const record = sessionRecord();
			if (record === null) return [];
			const kept = readSessionBaselines().filter((row) => row !== null && typeof row === 'object' && row.since !== record.since);
			kept.push(record);
			if (kept.length > SESSION_KEEP) kept.splice(0, kept.length - SESSION_KEEP);
			return kept;
		}

		/**
		 * 把本次会话的分布写进跨会话基线(同一个会话只占一条,按 since 认人)。
		 * 写失败不抛:拿不到跨会话基线不影响本次读数,导出件里就只是少一段。
		 */
		function saveSessionBaseline() {
			const kept = mergeSessionBaseline();
			if (kept.length === 0) return [];
			try {
				localStorage.setItem(LS_SESSIONS, JSON.stringify({ v: 1, savedAt: Date.now(), sessions: kept }));
			} catch (error) { /* 配额满:放弃持久化,不假装成功 */ }
			return kept;
		}

		/**
		 * 导出件里的跨会话基线。**口径必须写死在文件里**:它是"粗参照",不是回归判定 ——
		 * 会话之间的负载、视口、是否插桩都不同,帧数量级能差一个数量级(实测有的会话 5156 帧、
		 * 有的 184 帧),拿它当"变慢了"的证据会得出错误结论。
		 */
		function sessionBaselines() {
			return {
				note: '粗参照,不是回归判定:每个会话的分布只代表那一次(负载、视口、是否插桩都不同,帧数量级也可能差一个数量级);只用来看"这次是不是比平时差一个量级"',
				keep: SESSION_KEEP,
				sessions: mergeSessionBaseline(),
			};
		}

		// ───────────── D. 宿主事件循环 + 链路 RTT / 吞吐 ─────────────
		const sleep = (ms) => new Promise((resolve) => natives.setTimeout(resolve, ms));

		/**
		 * bundle 读写的两条通道:
		 *   1. 客户端 remote face(@deepseek-ai/dsh-api-remotes 提供的 ctx.remote.pluginManager)
		 *      —— 与插件管理器面板同一条路,不需要宿主重启;
		 *   2. 本插件的宿主路由 /api/dsh-perf-hud/host —— 宿主半加载后才有,兼作 D 的事件循环数据源。
		 * 面板与导出里都记 via,不假装知道数据从哪来。
		 */
		let remoteFace = null;

		async function bundleOp(op, args) {
			const manager = remoteFace === null ? null : remoteFace.pluginManager;
			if (manager !== null && manager !== undefined) {
				if (op === 'listBundles' && typeof manager.listBundles === 'function') {
					return { ok: true, via: 'remote', bundles: await manager.listBundles() };
				}
				if (op === 'setBundle' && typeof manager.setBundleEnabled === 'function') {
					return { ok: true, via: 'remote', result: await manager.setBundleEnabled(args.name, args.enabled) };
				}
			}
			// 宿主路由的写操作要一次性票据:先 arm,再把 ticket 带上。票据 30 秒有效、
			// 单次使用 —— confirm:true 只是调用方标志,宿主已经不认它了。
			// 票据不是授权边界(同源脚本可以自己 arm 取票),只挡盲 CSRF 与重放。
			if (op === 'setBundle') {
				const armed = await hostOp({ op: 'arm' }, FETCH_TIMEOUT_MS.bundle);
				if (armed.ok !== true || typeof armed.ticket !== 'string') {
					return { ...armed, via: 'route', ok: false, error: armed.error ?? '宿主没有签发一次性票据' };
				}
				const payload = await hostOp({ ...args, op: 'setBundle', ticket: armed.ticket }, FETCH_TIMEOUT_MS.bundle);
				return { ...payload, via: 'route' };
			}
			const payload = await hostOp(args, FETCH_TIMEOUT_MS.bundle);
			return { ...payload, via: 'route' };
		}

		/** 一次宿主请求:GET 兼作 RTT/吞吐探针,POST 走 op 分发。 */
		async function hostOp(body, ms = FETCH_TIMEOUT_MS.host) {
			const { data } = await fetchJsonWithin(HOST_ROUTE, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body),
				credentials: 'same-origin',
			}, ms);
			return data;
		}

		/** RTT 探针:请求带 1KB cache-buster(别缓存,也别让代理吞掉);吞吐探针多要 64KB。 */
		async function probeLink(kind) {
			const started = performance.now();
			// 后台采样开着时顺带续租约(`?ambient=1`):这条 GET 本来每 10 秒就有,不另加心跳请求。
			// 客户端停下(关 HUD / 页面关掉 / 插件卸载)之后宿主租约到点自己停。
			const ambientParam = state.render.ambient === true ? '&ambient=1' : '';
			const query = kind === 'load'
				? `?t=${Date.now()}&bytes=${LOAD_BYTES}${ambientParam}`
				: `?t=${Date.now()}&pad=${'x'.repeat(1024)}${ambientParam}`;
			try {
				const { response, data: payload } = await fetchJsonWithin(`${HOST_ROUTE}${query}`, { cache: 'no-store', credentials: 'same-origin' }, FETCH_TIMEOUT_MS.host);
				if (response.ok === false) throw new Error(`HTTP ${response.status}`);
				const rtt = round1(performance.now() - started);
				if (kind === 'load') {
					const bytes = payload.pad === undefined ? 0 : payload.pad.length;
					const kbps = rtt <= 0 ? 0 : round1(bytes / 1024 / (rtt / 1000));
					state.host.link.push({ t: Date.now(), kind, rtt, kbps });
					state.host.linkText = `${kbps}KiB/s`;
					state.host.loadKbps = kbps;
					state.host.loadState = 'ok';
				} else {
					state.host.link.push({ t: Date.now(), kind, rtt });
				}
				if (state.host.link.length > 300) state.host.link.shift();
				const recovered = state.host.hostError !== null;
				state.host.snapshot = payload.host ?? null;
				state.host.hostAt = Date.now();
				state.host.hostError = null;
				if (payload.host?.eventWatch !== undefined) state.host.hostEvents = payload.host.eventWatch;
				// 后台采样:回执照抄(开关 / 上次采到段 / 累计段数都从这一份读),并且只在
				// "宿主那边多了一段"时发一次 ambientGet —— 不按固定节拍拉 profile。
				const hostAmbient = payload.host?.ambient;
				if (hostAmbient !== null && hostAmbient !== undefined && typeof hostAmbient === 'object') {
					state.host.ambient = ambientReceipt(hostAmbient, Date.now());
					if (state.render.ambient === true) {
						if (ambientNeedsSync(hostAmbient)) void syncHostAmbient();
						// 租约把宿主侧停了(比如标签页被冻结过两分钟):开关还开着就补一次
						else if (hostAmbient.enabled !== true && hostAmbient.stopReason === 'lease-expired') void startHostAmbient();
					}
				}
				// 第一次探测时宿主半可能还没加载(404),不能因此永久放弃事件监听。
				if (recovered && state.host.hostEvents?.installed !== true) state.host.hostWatchAsked = false;
				await requestHostEventWatch();
			} catch (error) {
				// 用户关掉 HUD 时 abort 是预期动作,不记成宿主错误,也不伪造一条 RTT 样本。
				if (isAbortError(error)) return;
				state.host.hostError = fetchFailureText(error, FETCH_TIMEOUT_MS.host);
				if (kind === 'load') state.host.loadState = 'failed';
				state.host.link.push({ t: Date.now(), kind, rtt: null, error: state.host.hostError });
				if (state.host.link.length > 300) state.host.link.shift();
			}
		}

		/** nearest-rank 分位:输入必须已升序。p50 不能用 values[floor(n*0.5)] 近似,那样 4 个样本会取到第 3 个。 */
		function percentile(sorted, p) {
			if (sorted.length === 0) return null;
			const rank = Math.ceil((p / 100) * sorted.length) - 1;
			return sorted[Math.min(Math.max(rank, 0), sorted.length - 1)];
		}

		/**
		 * 让宿主装上 session/event 派发计时。每个页面会话只请求一次;
		 * 装没装上以宿主回执为准,面板与导出都照实显示。
		 */
		async function requestHostEventWatch() {
			if (state.host.hostWatchAsked || state.host.hostWatchOff) return;
			state.host.hostWatchAsked = true;
			try {
				const payload = await hostOp({ op: 'watchEvents', enable: true });
				state.host.hostEvents = payload.eventWatch ?? { installed: false, reason: '无回执', stats: {} };
			} catch (error) {
				// stop() 取消这一代时允许下次重新请求;真正的失败才记进面板。
				if (isAbortError(error)) {
					state.host.hostWatchAsked = false;
					return;
				}
				state.host.hostEvents = { installed: false, reason: fetchFailureText(error, FETCH_TIMEOUT_MS.host), stats: {} };
			}
			dirty = true;
		}

		// ───────────── D2. 宿主进程 CPU 采样(按需 / 单飞 / 不假装成功)─────────────
		/**
		 * 采样时长:非数字 / 非正数一律回默认 5 秒,再夹到 [0.1, 30] 并保留一位小数。
		 * 宿主半的 clampSeconds 做同一件事 —— 两边都夹,是因为"面板要采几秒"与"宿主接受几秒"
		 * 不该由调用方各自记一份口径。
		 */
		function clampHostProfileSeconds(raw) {
			const value = Number(raw);
			if (!Number.isFinite(value) || value <= 0) return HOST_PROFILE_SECONDS;
			return Math.round(Math.min(Math.max(value, HOST_PROFILE_MIN_SECONDS), HOST_PROFILE_MAX_SECONDS) * 10) / 10;
		}

		/** 发起采样的 POST body。**路由形状只有这一处** —— 面板按钮与控制台都从这里发,别各写一份。 */
		function hostCpuProfileStartBody(seconds) {
			return { op: 'profileStart', seconds: clampHostProfileSeconds(seconds) };
		}

		/**
		 * 宿主对 profileStart 的回执 → 新状态。**纯函数**(不读时钟、不碰闭包):成功/失败两条分支
		 * 与面板、事故包读的是同一份 —— 所以"宿主说开不起来、面板说采集中"在结构上不会发生。
		 * 失败时保留上一次采到的 profile(证据不因一次失败消失),只把 phase / error 照实改掉。
		 */
		function hostCpuProfileAfterStart(current, receipt, seconds, at) {
			const base = current === null || current === undefined ? {} : current;
			const next = { ...base, requestedAt: at, finishedAt: 0 };
			const fail = (error) => ({ ...next, phase: 'failed', error: String(error), finishedAt: at });
			if (receipt === null || typeof receipt !== 'object') return fail('宿主没有回执(路由不可达,或响应不是 JSON)');
			const collections = typeof receipt.collections === 'number' ? receipt.collections : (base.collections ?? 0);
			const requested = typeof receipt.seconds === 'number' ? receipt.seconds : seconds;
			if (receipt.ok !== true) {
				const text = typeof receipt.error === 'string' && receipt.error !== '' ? receipt.error : '宿主回了失败,但没给原因';
				return { ...next, phase: 'failed', error: text, seconds: requested, collections, finishedAt: at };
			}
			// ok:true 但 running 不是 true:不假装采起来了(V8 允许多会话并存,所以这里只信宿主的回执)
			if (receipt.running !== true) {
				return { ...next, phase: 'failed', error: '宿主回了 ok,但没有 running:true —— 不假装采起来了', seconds: requested, collections, finishedAt: at };
			}
			return { ...next, phase: 'running', error: '', seconds: requested, collections };
		}

		/**
		 * 宿主对 profileGet 的回执 → 新状态(同样是纯函数)。
		 * `running:true` 表示"还在采",不是失败 —— 轮询继续等。
		 */
		function hostCpuProfileAfterGet(current, receipt, at) {
			const base = current === null || current === undefined ? {} : current;
			const fail = (error) => ({ ...base, phase: 'failed', error: String(error), finishedAt: at });
			if (receipt === null || typeof receipt !== 'object') return fail('宿主没有回执(路由不可达,或响应不是 JSON)');
			const collections = typeof receipt.collections === 'number' ? receipt.collections : (base.collections ?? 0);
			if (receipt.ok !== true) {
				if (receipt.running === true) return { ...base, phase: 'running', collections };
				const text = typeof receipt.error === 'string' && receipt.error !== '' ? receipt.error : '宿主回了失败,但没给原因';
				return { ...base, phase: 'failed', error: text, collections, finishedAt: at };
			}
			const profile = receipt.profile;
			// 空对象 / 缺 nodes 不算采到:结构不对就照实报,不拿它冒充一份采样
			if (profile === null || typeof profile !== 'object' || !Array.isArray(profile.nodes)) {
				return { ...base, phase: 'failed', error: '回执里没有 profile.nodes —— 不拿空对象冒充采样结果', collections, finishedAt: at };
			}
			return {
				...base,
				phase: 'done',
				error: '',
				meta: receipt.meta === null || receipt.meta === undefined ? null : receipt.meta,
				profile,
				collections,
				finishedAt: at,
			};
		}

		/**
		 * 采一段宿主进程的 CPU profile:POST profileStart → 按 running 轮询 profileGet → 取回。
		 *
		 * 三条刻意的取舍:
		 *   1. **按需、单飞**:采样本身有开销,不常开;同一页面同时点两次会直接返回"已在进行中",
		 *      宿主的单飞是第二道闸。
		 *   2. **不假装成功**:开不起来 / 取不回 / 超时都写 `phase:'failed'` + 宿主回来的**错误原文**
		 *      (面板照原样显示);只有拿到 `profile.nodes` 才算 done。
		 *   3. **跨代丢弃**:stop() 会 abort 这一代请求,回执到了也不许再改状态(与其它异步读取同一条规矩)。
		 *
		 * 返回**最终状态**(不抛):控制台 `__perfHud.cpuProfile(5)` 用它拿回执。
		 */
		async function startHostCpuProfile(rawSeconds) {
			if (state.host.hostCpuProfile.phase === 'running') return state.host.hostCpuProfile;
			const seconds = clampHostProfileSeconds(rawSeconds);
			const epoch = state.render.epoch;
			const at = Date.now();
			state.host.hostCpuProfile = { ...state.host.hostCpuProfile, phase: 'running', seconds, requestedAt: at, finishedAt: 0, error: '' };
			bump();
			let receipt = null;
			try {
				receipt = await hostOp(hostCpuProfileStartBody(seconds));
			} catch (error) {
				if (state.render.epoch !== epoch) return state.host.hostCpuProfile;
				state.host.hostCpuProfile = { ...state.host.hostCpuProfile, phase: 'failed', error: fetchFailureText(error, FETCH_TIMEOUT_MS.host), finishedAt: Date.now() };
				bump();
				return state.host.hostCpuProfile;
			}
			if (state.render.epoch !== epoch) return state.host.hostCpuProfile;
			state.host.hostCpuProfile = hostCpuProfileAfterStart(state.host.hostCpuProfile, receipt, seconds, Date.now());
			bump();
			if (state.host.hostCpuProfile.phase !== 'running') return state.host.hostCpuProfile;
			const deadline = Date.now() + Math.round(state.host.hostCpuProfile.seconds * 1000) + HOST_PROFILE_POLL_GRACE_MS;
			let lastError = '';
			while (Date.now() < deadline) {
				await sleep(HOST_PROFILE_POLL_MS);
				if (state.render.epoch !== epoch) return state.host.hostCpuProfile;
				let got = null;
				try {
					got = await hostOp({ op: 'profileGet' });
				} catch (error) {
					// 取回失败 ≠ 采样失败:宿主那一侧可能已经采完,再轮一次就好(不在这里下结论)。
					if (state.render.epoch !== epoch) return state.host.hostCpuProfile;
					lastError = fetchFailureText(error, FETCH_TIMEOUT_MS.host);
					continue;
				}
				state.host.hostCpuProfile = hostCpuProfileAfterGet(state.host.hostCpuProfile, got, Date.now());
				bump();
				if (state.host.hostCpuProfile.phase !== 'running') return state.host.hostCpuProfile;
			}
			state.host.hostCpuProfile = {
				...state.host.hostCpuProfile,
				phase: 'failed',
				error: lastError === ''
					? `超时:${Math.round(state.host.hostCpuProfile.seconds * 1000) + HOST_PROFILE_POLL_GRACE_MS}ms 内宿主一直在采样(宿主单飞挡着,不会自己重试)`
					: `取回 profile 失败:${lastError}`,
				finishedAt: Date.now(),
			};
			bump();
			return state.host.hostCpuProfile;
		}

		// ───────────── D3. 武装窗口(方向 4:武装深录 + 方向 2 的按需版)─────────────
		/**
		 * 用户点一次「武装 60 秒」,只在这段时间里:
		 *   ① 客户端装上深录插桩 + 精确归因(与深录开关同一套装法,但**不写 localStorage**);
		 *   ② 宿主按 `ARMED_SEGMENT_SECONDS` 分段滚动采 CPU profile(窗口由这里给定、宿主到点自己停)。
		 * 窗口里下一次达到触发线的卡顿,导出时会带上 `incident.timeline[]`(复用 A4 的契约,不加键)。
		 *
		 * 三条还原路径(缺一条都会污染后续读数):
		 *   · **窗口结束**:`ARMED_TICK_MS` 的倒计时 tick 一到点就走 `disarmArmed('timeout')`;
		 *   · **超时兜底**:一次性 deadline + 每帧 rAF 里的 deadline 检查 —— 后台节流把定时器拖住时,
		 *     回到前台的第一帧一定还原;
		 *   · **关 HUD / 用户关深录**:`stop()` 与 `setDeep(false)` 都先走 `disarmArmed(...)`。
		 */
		function clampArmedWindow(raw) {
			const value = Number(raw);
			if (!Number.isFinite(value) || value <= 0) return ARMED_WINDOW_SECONDS;
			return Math.round(Math.min(Math.max(value, ARMED_MIN_WINDOW), ARMED_MAX_WINDOW) * 10) / 10;
		}

		function clampArmedSegment(raw) {
			const value = Number(raw);
			if (!Number.isFinite(value) || value <= 0) return ARMED_SEGMENT_SECONDS;
			return Math.round(Math.min(Math.max(value, ARMED_MIN_SEGMENT), ARMED_MAX_SEGMENT) * 10) / 10;
		}

		function armedActive() {
			return state.render.armed.phase === 'armed';
		}

		/** 开窗口时的状态。**纯函数**(不读时钟、不碰闭包):状态机本身可离线断言。 */
		function armedPlanStart(current, options, nowMs) {
			const prev = current === null || typeof current !== 'object' ? {} : current;
			const opts = options === null || typeof options !== 'object' ? {} : options;
			const windowSeconds = clampArmedWindow(opts.windowSeconds);
			return {
				phase: 'armed',
				windowSeconds,
				startedAt: nowMs,
				endsAt: nowMs + Math.round(windowSeconds * 1000),
				endedAt: 0,
				reason: '',
				wasDeep: opts.deep === true,
				wasPrecise: opts.precise === true,
				timer: 0,
				deadline: 0,
				syncTimer: 0,
				captured: 0,
				restored: typeof prev.restored === 'number' ? prev.restored : 0,
				hostReceipt: {
					phase: 'starting',
					active: false,
					segments: 0,
					kept: 0,
					windowSeconds,
					segmentSeconds: clampArmedSegment(opts.segmentSeconds),
					error: '',
					stopReason: '',
				},
			};
		}

		/** 关窗口时的状态。**纯函数**;`restored` 是"真的回到默认档了吗"的计数。 */
		function armedPlanEnd(current, reason, nowMs) {
			const prev = current === null || typeof current !== 'object' ? {} : current;
			const host = prev.hostReceipt === null || typeof prev.hostReceipt !== 'object' ? {} : prev.hostReceipt;
			return {
				...prev,
				phase: 'ended',
				endedAt: nowMs,
				reason: typeof reason === 'string' && reason !== '' ? reason : 'manual',
				timer: 0,
				deadline: 0,
				syncTimer: 0,
				restored: (typeof prev.restored === 'number' ? prev.restored : 0) + 1,
				hostReceipt: { ...host, active: false, phase: host.error === '' ? 'stopped' : 'failed' },
			};
		}

		/** 到点没有?**纯函数**。三条还原路径都读它,口径只有一处。 */
		function armedTickDue(armed, nowMs) {
			if (armed === null || typeof armed !== 'object' || armed.phase !== 'armed') return false;
			return Number.isFinite(armed.endsAt) && nowMs >= armed.endsAt;
		}

		// 路由形状只有一处:面板按钮、控制台、断言都从这里发,别各写一份。
		function armedHostStartBody(windowSeconds, segmentSeconds) {
			return { op: 'armedStart', windowSeconds: clampArmedWindow(windowSeconds), segmentSeconds: clampArmedSegment(segmentSeconds) };
		}

		function armedHostGetBody(since) {
			const value = Number(since);
			return { op: 'armedGet', since: Number.isFinite(value) ? Math.floor(value) : -1 };
		}

		function armedHostStopBody(reason) {
			return { op: 'armedStop', reason: typeof reason === 'string' && reason !== '' ? reason : 'client-stop' };
		}

		/**
		 * 宿主回执 → 面板/包里的状态。**纯函数**:成功/失败两条分支只在这一处判定,
		 * 所以"宿主说开不起来、面板说武装中"在结构上不会发生。
		 */
		function armedHostReceipt(receipt) {
			const base = {
				ok: false, phase: 'failed', active: false, collecting: false,
				segments: 0, kept: 0, windowSeconds: 0, segmentSeconds: 0,
				startedAt: 0, endsAt: 0, stopReason: '', error: '',
			};
			if (receipt === null || typeof receipt !== 'object') {
				return { ...base, error: '宿主没有回执(路由不可达,或响应不是 JSON)' };
			}
			if (receipt.ok !== true) {
				return {
					...base,
					error: typeof receipt.error === 'string' && receipt.error !== '' ? receipt.error : '宿主回了失败,但没给原因',
				};
			}
			const armed = receipt.armed === null || typeof receipt.armed !== 'object' ? null : receipt.armed;
			if (armed === null) return { ...base, error: '宿主回了 ok,但没有 armed 状态 —— 不假装武装上了' };
			const segments = Number(armed.segmentCount ?? armed.kept);
			const kept = Number(armed.kept);
			return {
				ok: true,
				phase: armed.active === true ? 'active' : (armed.stopReason === '' ? 'starting' : 'stopped'),
				active: armed.active === true,
				// 窗口停了但还有一段在收尾:客户端据此再等一次(最后一段常常正好压住事故)
				collecting: armed.collecting === true,
				segments: Number.isFinite(segments) ? segments : 0,
				kept: Number.isFinite(kept) ? kept : 0,
				windowSeconds: typeof armed.windowSeconds === 'number' ? armed.windowSeconds : 0,
				segmentSeconds: typeof armed.segmentSeconds === 'number' ? armed.segmentSeconds : 0,
				startedAt: typeof armed.startedAt === 'number' ? armed.startedAt : 0,
				endsAt: typeof armed.endsAt === 'number' ? armed.endsAt : 0,
				stopReason: typeof armed.stopReason === 'string' ? armed.stopReason : '',
				error: typeof armed.error === 'string' ? armed.error : '',
			};
		}

		/**
		 * 宿主回执里的段 → 本地的 profile 记录(只收**结构合法**的段:空对象 / 缺 nodes / 缺
		 * startedAt 一律跳过,不拿它冒充采样结果)。纯函数,便于断言"坏回执不会混进包里"。
		 *
		 * 武装窗口(`armedGet`)与后台采样(`ambientGet`)是同一种回执形状,所以校验只有这一份 ——
		 * 两边各写一份的话,"坏段"迟早能从另一条路混进包里。
		 */
		function hostSegmentRecords(receipt) {
			if (receipt === null || typeof receipt !== 'object' || receipt.ok !== true) return [];
			const rows = Array.isArray(receipt.segments) ? receipt.segments : [];
			const out = [];
			for (const row of rows) {
				if (row === null || typeof row !== 'object') continue;
				const profile = row.profile;
				const meta = row.meta === null || typeof row.meta !== 'object' ? null : row.meta;
				if (profile === null || typeof profile !== 'object' || !Array.isArray(profile.nodes)) continue;
				if (meta === null || !Number.isFinite(meta.startedAt) || !Number.isFinite(meta.endedAt)) continue;
				const index = Number(row.index);
				if (!Number.isFinite(index)) continue;
				out.push({
					index,
					requestedSeconds: typeof row.requestedSeconds === 'number' ? row.requestedSeconds : null,
					meta,
					profile,
				});
			}
			out.sort((a, b) => a.index - b.index);
			return out;
		}

		/** 面板 / 控制台 / 断言读的武装状态(不回 profile 本体,它有几万个节点)。 */
		function armedStatus() {
			const armed = state.render.armed;
			return {
				phase: armed.phase,
				windowSeconds: armed.windowSeconds,
				startedAt: armed.startedAt > 0 ? new Date(armed.startedAt).toISOString() : null,
				endsAt: armed.endsAt > 0 ? new Date(armed.endsAt).toISOString() : null,
				endedAt: armed.endedAt > 0 ? new Date(armed.endedAt).toISOString() : null,
				remainingMs: armed.phase === 'armed' ? Math.max(0, armed.endsAt - Date.now()) : 0,
				reason: armed.reason,
				captured: armed.captured,
				restored: armed.restored,
				instrumented: state.render.on === true && state.render.deep === true,
				precise: state.render.precise === true,
				host: { ...armed.hostReceipt },
				profiles: state.host.armedProfiles.length,
			};
		}

		// 宿主段是增量取的:同一时间只跑一次同步(再次触发只记一个"还要再取一次")。
		let armedSyncing = false;
		let armedSyncAgain = false;
		// 窗口关掉之后,宿主那一侧可能还有**最后一段**在收尾(段的边界不跟着窗口走)。
		// 定时器停了不能就此丢掉它:按宿主回执里的 collecting 再等几次,收完就停。
		let armedWakeTimer = 0;
		let armedWakeLeft = 0;
		function wakeArmedSync(attempts) {
			armedWakeLeft = attempts;
			if (armedWakeTimer !== 0) natives.clearTimeout(armedWakeTimer);
			armedWakeTimer = natives.setTimeout(() => {
				armedWakeTimer = 0;
				void syncHostArmed().then(() => {
					armedWakeLeft -= 1;
					if (armedWakeLeft > 0 && state.render.armed.hostReceipt.collecting === true) wakeArmedSync(armedWakeLeft);
				});
			}, ARMED_WAKE_MS);
		}

		async function startHostArmed(windowSeconds) {
			const epoch = state.render.epoch;
			const seconds = clampArmedWindow(windowSeconds);
			const segmentSeconds = clampArmedSegment(ARMED_SEGMENT_SECONDS);
			state.render.armed = {
				...state.render.armed,
				hostReceipt: { ...state.render.armed.hostReceipt, phase: 'starting', windowSeconds: seconds, segmentSeconds, error: '' },
			};
			bump();
			let receipt = null;
			try {
				receipt = await hostOp(armedHostStartBody(seconds, segmentSeconds));
			} catch (error) {
				if (state.render.epoch !== epoch) return null;
				if (isAbortError(error)) return null;
				const summary = armedHostReceipt(null);
				const host = { ...summary, error: fetchFailureText(error, FETCH_TIMEOUT_MS.host) };
				if (state.render.armed.phase === 'armed') state.render.armed = { ...state.render.armed, hostReceipt: host };
				bump();
				return host;
			}
			if (state.render.epoch !== epoch) return null;
			const summary = armedHostReceipt(receipt);
			if (state.render.armed.phase === 'armed') {
				state.render.armed = {
					...state.render.armed,
					hostReceipt: { ...summary, phase: summary.ok === true ? 'active' : 'failed', error: summary.error },
				};
			}
			bump();
			if (summary.ok === true) void syncHostArmed();
			return summary;
		}

		/** 增量取回宿主已完成的段(以及宿主那边的状态)。失败只记原因,不让武装窗口崩掉。 */
		async function syncHostArmed() {
			if (state.render.armed.startedAt === 0) return null;
			if (armedSyncing === true) { armedSyncAgain = true; return null; }
			armedSyncing = true;
			const epoch = state.render.epoch;
			try {
				for (;;) {
					armedSyncAgain = false;
					const last = state.host.armedProfiles.length === 0
						? -1
						: state.host.armedProfiles[state.host.armedProfiles.length - 1].index;
					let receipt = null;
					try {
						receipt = await hostOp(armedHostGetBody(last));
					} catch (error) {
						if (state.render.epoch !== epoch) return null;
						if (isAbortError(error) === false) {
							state.render.armed = {
								...state.render.armed,
								hostReceipt: { ...state.render.armed.hostReceipt, error: fetchFailureText(error, FETCH_TIMEOUT_MS.host) },
							};
							bump();
						}
						return null;
					}
					if (state.render.epoch !== epoch) return null;
					const summary = armedHostReceipt(receipt);
					const records = hostSegmentRecords(receipt);
					for (const record of records) {
						if (state.host.armedProfiles.some((row) => row.index === record.index)) continue;
						if (state.host.armedProfiles.length >= ARMED_SEGMENTS_MAX) break;
						state.host.armedProfiles.push({ ...record, receivedAt: Date.now() });
					}
					const previous = state.render.armed.hostReceipt;
					state.render.armed = {
						...state.render.armed,
						hostReceipt: {
							...previous,
							...summary,
							// 计数器只增不减:某次回执刚好落在两次段边界之间时,别把"已有 2 段"写成 0
							segments: Math.max(previous.segments ?? 0, summary.segments),
							kept: Math.max(previous.kept ?? 0, summary.kept),
							phase: state.render.armed.phase === 'armed'
								? (summary.active === true ? 'active' : previous.phase)
								: 'stopped',
						},
					};
					bump();
					if (armedSyncAgain !== true) break;
				}
				return state.render.armed.hostReceipt;
			} finally {
				armedSyncing = false;
			}
		}

		async function stopHostArmed(reason) {
			const epoch = state.render.epoch;
			state.render.armed = {
				...state.render.armed,
				hostReceipt: { ...state.render.armed.hostReceipt, phase: 'stopping' },
			};
			let receipt = null;
			try {
				receipt = await hostOp(armedHostStopBody(reason));
			} catch (error) {
				if (state.render.epoch !== epoch) return null;
				if (isAbortError(error) === false) {
					state.render.armed = {
						...state.render.armed,
						hostReceipt: { ...state.render.armed.hostReceipt, phase: 'failed', error: fetchFailureText(error, FETCH_TIMEOUT_MS.host) },
					};
					bump();
				}
				return null;
			}
			if (state.render.epoch !== epoch) return null;
			const summary = armedHostReceipt(receipt);
			state.render.armed = {
				...state.render.armed,
				hostReceipt: {
					...state.render.armed.hostReceipt,
					...summary,
					active: false,
					phase: summary.ok === true ? 'stopped' : 'failed',
				},
			};
			bump();
			return summary;
		}

		/**
		 * 开一个武装窗口:装临时插桩 + 让宿主分段采样。返回回执(控制台 `__perfHud.arm()` 读它)。
		 * HUD 关着时直接拒绝:插桩在"没在采"的状态下装上只会污染别人。
		 */
		function armNow(rawSeconds) {
			if (state.render.on !== true) {
				return { ok: false, state: 'disabled', reason: 'HUD 关着:插桩只在 HUD 开着时才有意义' };
			}
			const current = state.render.armed;
			if (current.phase === 'armed') {
				return { ok: true, state: 'already', windowSeconds: current.windowSeconds, remainingMs: Math.max(0, current.endsAt - Date.now()) };
			}
			const now = Date.now();
			const windowSeconds = clampArmedWindow(rawSeconds);
			// 上一轮关窗口后可能还挂着一个"等最后一段收尾"的唤醒:新窗口不要它再跑
			if (armedWakeTimer !== 0) { natives.clearTimeout(armedWakeTimer); armedWakeTimer = 0; armedWakeLeft = 0; }
			// 新窗口 = 新的一段证据:上一轮留下的宿主段属于另一个窗口,不该混进这一轮的事故包
			state.host.armedProfiles.length = 0;
			state.render.armed = armedPlanStart(current, {
				windowSeconds,
				segmentSeconds: ARMED_SEGMENT_SECONDS,
				deep: state.render.deep,
				precise: state.render.precise,
			}, now);
			// 临时插桩:与深录开关**同一套装法**,但不写 localStorage —— 刷新即还原,默认档不被污染
			state.render.deep = true;
			state.render.precise = true;
			primeBundleMaps();
			markResolved();
			applyProbeState();
			dirty = true;
			const armed = state.render.armed;
			armed.timer = natives.setInterval(armedTick, ARMED_TICK_MS);
			armed.deadline = natives.setTimeout(() => { disarmArmed('timeout'); }, Math.max(0, armed.endsAt - now));
			armed.syncTimer = natives.setInterval(() => { void syncHostArmed(); }, ARMED_SYNC_MS);
			bump();
			void startHostArmed(windowSeconds);
			return {
				ok: true,
				state: 'armed',
				windowSeconds,
				endsAt: new Date(armed.endsAt).toISOString(),
				host: 'starting',
			};
		}

		/**
		 * 还原:清定时器、回到武装前的档位、卸插桩,并让宿主停(它自己也会到点停)。
		 * 宿主那一侧再取一次已完成的段 —— 事故常常正好落在窗口末尾那一两段里。
		 */
		function disarmArmed(reason) {
			const armed = state.render.armed;
			if (armed.phase !== 'armed') return { ok: false, state: armed.phase };
			const text = typeof reason === 'string' && reason !== '' ? reason : 'manual';
			natives.clearInterval(armed.timer);
			natives.clearTimeout(armed.deadline);
			natives.clearInterval(armed.syncTimer);
			state.render.armed = armedPlanEnd(armed, text, Date.now());
			// 还原到窗口前的档位:用户本来就开着深录就保持开,本来关着就真的关回去
			state.render.deep = armed.wasDeep === true;
			state.render.precise = armed.wasPrecise === true;
			if (state.render.precise) primeBundleMaps();
			markResolved();
			applyProbeState();
			dirty = true;
			bump();
			void stopHostArmed(text).then(() => {
				void syncHostArmed();
				// 最后一段可能还在宿主里收尾:再等两三次把它取回来(收完自动停,不常开)
				wakeArmedSync(3);
			});
			return {
				ok: true,
				state: 'ended',
				reason: text,
				captured: armed.captured,
				profiles: state.host.armedProfiles.length,
				deep: state.render.deep === true,
				precise: state.render.precise === true,
			};
		}

		/** 倒计时 tick:到点就还原(正常结束路径);没到点只刷新面板上的剩余秒数。 */
		function armedTick() {
			const armed = state.render.armed;
			if (armed.phase !== 'armed') return;
			if (armedTickDue(armed, Date.now())) { disarmArmed('timeout'); return; }
			bump();
		}

		// ───────────── 后台宿主采样(方向 2 的常开版,默认关)─────────────
		/**
		 * 武装窗口是"用户开一个窗口等下一次卡顿";后台采样是"一直低占空比地采,卡顿发生时宿主那段
		 * 已经存在"。代价必须说清:采样本身有开销(V8 每次采样都要走 TickSample),所以**默认关**,
		 * 只有用户打开之后才有数据。
		 *
		 * 三条刻意的取舍:
		 *   ① **开关只存 localStorage**(`LS_AMBIENT`),不进 profile —— 与深录 / 精确归因同一条;
		 *      默认关,打开后刷新仍然开着(用户显式开的东西不该被刷新偷走)。
		 *   ② **间隔 / 段长 / 留几段只在宿主那一处**(index.js 的 AMBIENT_*):客户端不传、不复制,
		 *      面板与事故包都读宿主回执。少一份常量就少一次"文档说 5 分钟、代码采 5 秒"。
		 *   ③ **不假装成功**:宿主起不来就照实把错误原文写进回执(`phase: 'failed'`),开关会照用户
		 *      的意思留在"开",但状态行说清"宿主侧没起来"。
		 *
		 * 取回段只在两种时机:宿主快照说 `lastIndex` 涨了(那条 GET 本来每 10 秒就有),以及事故刚
		 * 结算时(事故窗口很可能正压在刚采完的那一段上)。**不按固定节拍拉 profile**,也不给采集侧
		 * 加定时器 —— 关掉开关时只清请求代际,宿主那边另有租约兜底。
		 */
		function ambientHostStartBody() {
			// 三个参数一个都不传:常量只有宿主那一处。
			return { op: 'ambientStart' };
		}

		function ambientHostGetBody(since) {
			const value = Number(since);
			return { op: 'ambientGet', since: Number.isFinite(value) ? Math.floor(value) : -1 };
		}

		function ambientHostStopBody(reason) {
			return { op: 'ambientStop', reason: typeof reason === 'string' && reason !== '' ? reason : 'client-stop' };
		}

		/**
		 * 宿主回执 → 面板 / 包读的那一份。**纯函数**(时钟也从参数进),两种形状都收:
		 * POST 的 `{ ok, ambient }` 与 GET 快照里那个 state 对象。两份判定迟早会漂成
		 * "面板说开、宿主说关",所以只有这一处。
		 */
		function ambientReceipt(receipt, nowMs) {
			const at = Number.isFinite(nowMs) ? nowMs : 0;
			const base = {
				ok: false, phase: 'failed', enabled: false,
				intervalSeconds: 0, segmentSeconds: 0, keep: 0,
				collected: 0, total: 0, lastAt: 0, lastIndex: -1, nextAt: 0,
				skipped: 0, yielded: 0, aborted: 0, stopReason: '', error: '', at,
			};
			if (receipt === null || typeof receipt !== 'object') {
				return { ...base, error: '宿主没有回执(路由不可达,或响应不是 JSON)' };
			}
			const raw = receipt.ambient !== null && typeof receipt.ambient === 'object' ? receipt.ambient : receipt;
			const ok = receipt.ok === undefined ? true : receipt.ok === true;
			if (ok !== true) {
				return { ...base, error: typeof receipt.error === 'string' && receipt.error !== '' ? receipt.error : '宿主回了失败,但没给原因' };
			}
			if (typeof raw.enabled !== 'boolean') {
				return { ...base, error: '宿主回了 ok,但没有采样状态 —— 不假装开起来了' };
			}
			const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
			return {
				ok: true,
				// 宿主"开着但没在采"(段与段之间的空档)也是 active:面板要显示的是"这个功能在跑",
				// 不是"这一刻恰好在采";`collecting` 由 ambientStatus 单独给。
				phase: raw.enabled === true ? 'active' : (raw.stopReason === '' ? 'idle' : 'stopped'),
				enabled: raw.enabled === true,
				intervalSeconds: num(raw.intervalSeconds),
				segmentSeconds: num(raw.segmentSeconds),
				keep: num(raw.keep) > 0 ? num(raw.keep) : 0,
				collected: num(raw.collected),
				total: num(raw.total),
				lastAt: num(raw.lastAt),
				lastIndex: Number.isFinite(Number(raw.lastIndex)) ? Number(raw.lastIndex) : -1,
				nextAt: num(raw.nextAt),
				skipped: num(raw.skipped),
				yielded: num(raw.yielded),
				aborted: num(raw.aborted),
				stopReason: typeof raw.stopReason === 'string' ? raw.stopReason : '',
				error: typeof raw.error === 'string' ? raw.error : '',
				at,
			};
		}

		/** 面板 / 控制台 / 断言读的后台采样状态(不回 profile 本体,段有几万个节点)。 */
		function ambientStatus() {
			const receipt = state.host.ambient;
			return {
				on: state.render.ambient === true,
				enabled: receipt !== null && receipt.enabled === true,
				phase: receipt === null ? 'idle' : receipt.phase,
				intervalSeconds: receipt === null ? 0 : receipt.intervalSeconds,
				segmentSeconds: receipt === null ? 0 : receipt.segmentSeconds,
				keep: receipt === null ? 0 : receipt.keep,
				collected: receipt === null ? 0 : receipt.collected,
				total: receipt === null ? 0 : receipt.total,
				lastAt: receipt === null || receipt.lastAt <= 0 ? null : new Date(receipt.lastAt).toISOString(),
				skipped: receipt === null ? 0 : receipt.skipped,
				yielded: receipt === null ? 0 : receipt.yielded,
				error: receipt === null ? '' : receipt.error,
				profiles: state.host.ambientProfiles.length,
			};
		}

		/** 秒数 → 人话(`300` → `5 分钟`、`0.5` → `0.5 秒`)。只给面板那一行用。 */
		function ambientSpanText(seconds) {
			const value = Number(seconds);
			if (!Number.isFinite(value) || value <= 0) return '';
			if (value >= 60) return `${round1(value / 60)}${translate('ambientMinute')}`;
			return `${round1(value)}${translate('ambientSecond')}`;
		}

		/**
		 * 设置页 / 开发者详情共用的状态行:**开 / 关 + 宿主回执**,不猜。
		 * 返回空字符串 = 这一行不该出现(宿主半没有这个 op,而且用户从没开过 —— 摆了也只是噪音)。
		 */
		function ambientStatusText() {
			const receipt = state.host.ambient;
			const on = state.render.ambient === true;
			if (on !== true && receipt === null) return '';
			const parts = [on ? translate('ambientOn') : translate('ambientOff')];
			if (receipt === null) {
				parts.push(on === true ? translate('ambientWaitHost') : translate('ambientNever'));
				return parts.join(' · ');
			}
			if (receipt.ok !== true) {
				parts.push(`${translate('ambientFailed')}: ${String(receipt.error).slice(0, 28)}`);
				return parts.join(' · ');
			}
			// 开关开着、宿主侧却没在采(租约被冻结的标签页放过期了 / 刚被顶掉):照实说,不装作在采
			if (on === true && receipt.enabled !== true) parts.push(translate('ambientHostSideOff'));
			// 频率只在真有两个数时给:0 是"宿主还没回这一项",不是"每 0 秒一次"
			if (receipt.intervalSeconds > 0 && receipt.segmentSeconds > 0) {
				parts.push(`${translate('ambientEvery')} ${ambientSpanText(receipt.intervalSeconds)} · ${translate('ambientSampleLabel')} ${ambientSpanText(receipt.segmentSeconds)}`);
			}
			parts.push(receipt.lastAt > 0 ? `${translate('ambientLast')} ${clock(receipt.lastAt)}` : translate('ambientNever'));
			parts.push(`${translate('ambientTotal')} ${receipt.total}${translate('ambientSegments')}`);
			return parts.join(' · ');
		}

		/** 打开 / 关闭这个开关(只存 localStorage,不进 profile)。 */
		function setAmbient(on) {
			const want = on === true;
			state.render.ambient = want;
			try { localStorage.setItem(LS_AMBIENT, want ? '1' : '0'); } catch (error) { /* 记不住就本次会话有效 */ }
			// 记住"这一代"的开关意图:在途回执只改状态,不改用户的意图
			if (want) void startHostAmbient();
			else void stopHostAmbient('disabled');
			bump();
			return want;
		}

		/** 让宿主进入后台采样。失败照实写进回执,开关按用户的意思留在"开"。 */
		async function startHostAmbient() {
			const epoch = state.render.epoch;
			let receipt = null;
			try {
				receipt = await hostOp(ambientHostStartBody());
			} catch (error) {
				if (isAbortError(error)) return null;
				if (state.render.epoch !== epoch) return null;
				state.host.ambient = { ...ambientReceipt(null, Date.now()), error: fetchFailureText(error, FETCH_TIMEOUT_MS.host) };
				bump();
				return null;
			}
			if (state.render.epoch !== epoch) return null;
			const summary = ambientReceipt(receipt, Date.now());
			state.host.ambient = summary;
			bump();
			// 宿主那边可能已经攒了几段(上一个页面会话采的):立刻取回来
			if (summary.ok === true) void syncHostAmbient();
			return summary;
		}

		/** 让宿主停下。宿主那边另有租约兜底,所以这个请求丢了也不会留下常开的采样。 */
		async function stopHostAmbient(reason) {
			const epoch = state.render.epoch;
			let receipt = null;
			try {
				receipt = await hostOp(ambientHostStopBody(reason));
			} catch (error) {
				if (isAbortError(error)) return null;
				if (state.render.epoch !== epoch) return null;
				const previous = state.host.ambient;
				state.host.ambient = {
					...(previous === null ? ambientReceipt(null, Date.now()) : previous),
					ok: previous === null ? false : previous.ok,
					enabled: false,
					phase: 'failed',
					error: fetchFailureText(error, FETCH_TIMEOUT_MS.host),
					at: Date.now(),
				};
				bump();
				return null;
			}
			if (state.render.epoch !== epoch) return null;
			state.host.ambient = ambientReceipt(receipt, Date.now());
			bump();
			return state.host.ambient;
		}

		let ambientSyncing = false;

		/** 增量取回后台段(以及宿主那边的状态)。失败只记原因,不清已经取回的段。 */
		async function syncHostAmbient() {
			if (ambientSyncing === true) return null;
			ambientSyncing = true;
			const epoch = state.render.epoch;
			try {
				const last = state.host.ambientProfiles.length === 0
					? -1
					: state.host.ambientProfiles[state.host.ambientProfiles.length - 1].index;
				let receipt = null;
				try {
					receipt = await hostOp(ambientHostGetBody(last));
				} catch (error) {
					if (isAbortError(error) === false && state.render.epoch === epoch) {
						const previous = state.host.ambient;
						state.host.ambient = {
							...(previous === null ? ambientReceipt(null, Date.now()) : previous),
							ok: false,
							phase: 'failed',
							error: fetchFailureText(error, FETCH_TIMEOUT_MS.host),
							at: Date.now(),
						};
						bump();
					}
					return null;
				}
				if (state.render.epoch !== epoch) return null;
				const summary = ambientReceipt(receipt, Date.now());
				state.host.ambient = summary;
				const records = hostSegmentRecords(receipt);
				// 客户端留几段以**宿主回执**为准(常量只有宿主那一处);没有回执才用兜底数。
				const keep = summary.keep > 0 ? summary.keep : AMBIENT_KEEP_FALLBACK;
				for (const record of records) {
					if (state.host.ambientProfiles.some((row) => row.index === record.index)) continue;
					state.host.ambientProfiles.push({ ...record, receivedAt: Date.now() });
				}
				state.host.ambientProfiles.sort((a, b) => a.index - b.index);
				while (state.host.ambientProfiles.length > keep) state.host.ambientProfiles.shift();
				bump();
				return summary;
			} finally {
				ambientSyncing = false;
			}
		}

		/** 宿主快照里已经有段了(而且是我们没见过的)→ 取一次。只在有新段时发请求。 */
		function ambientNeedsSync(snapshot) {
			if (snapshot === null || snapshot === undefined || typeof snapshot !== 'object') return false;
			const lastIndex = Number(snapshot.lastIndex);
			if (!Number.isFinite(lastIndex) || lastIndex < 0) return false;
			const known = state.host.ambientProfiles.length === 0
				? -1
				: state.host.ambientProfiles[state.host.ambientProfiles.length - 1].index;
			return lastIndex > known;
		}

		/** 只看状态、不回 profile 本体(它有几万个节点);要原始文件用 downloadHostCpuProfile()。 */
		function hostCpuProfileState() {
			const { profile, ...rest } = state.host.hostCpuProfile;
			return { ...rest, hasProfile: profile !== null, profileNodes: profile === null ? 0 : profile.nodes.length };
		}

		/** 把最近一次采到的 .cpuprofile 存成文件(**本地**文件:导出件里只有汇总)。 */
		function downloadHostCpuProfile() {
			const profile = state.host.hostCpuProfile.profile;
			if (profile === null) return false;
			const meta = state.host.hostCpuProfile.meta;
			const endedAt = meta !== null && meta !== undefined && typeof meta.endedAt === 'number' ? meta.endedAt : Date.now();
			const d = new Date(endedAt);
			const p = (n) => (String(n).length < 2 ? `0${n}` : String(n));
			const name = `perf-hud-host-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${round1(state.host.hostCpuProfile.seconds)}s.cpuprofile`;
			const url = URL.createObjectURL(new Blob([JSON.stringify(profile)], { type: 'application/json' }));
			const link = document.createElement('a');
			link.href = url;
			link.download = name;
			link.click();
			natives.setTimeout(() => URL.revokeObjectURL(url), 2000);
			return true;
		}

		/**
		 * 宿主快照的**四态**(外加路由不可达)。
		 * 参考官方 Inspector 的 `disconnected` 标记:保留最后的快照,但必须说明它已经过期 / 没采到,
		 * 不能把旧数字当成"现在" —— 零样本时更不能给出「链路已排除」。
		 */
		function hostFreshness(now = Date.now()) {
			const loop = state.host.snapshot === null || state.host.snapshot === undefined ? null : state.host.snapshot.eventLoop ?? null;
			if (state.host.hostError !== null) return { state: 'unreachable', loop: null, ageMs: null };
			if (loop === null) return { state: state.host.hostAt === 0 ? 'warming' : 'unsupported', loop: null, ageMs: null };
			const ageMs = state.host.hostAt > 0 ? Math.max(0, now - state.host.hostAt) : null;
			if (state.host.snapshot.eventLoopLive === false) return { state: 'unsupported', loop, ageMs };
			if (ageMs === null) return { state: 'warming', loop, ageMs };
			if (ageMs > HOST_STALE_MS) return { state: 'stale', loop, ageMs };
			if (loop.seconds === 0 || loop.p50 === null || loop.p99 === null) return { state: 'warming', loop, ageMs };
			return { state: 'live', loop, ageMs };
		}

		/**
		 * 宿主 event-loop 那一行的值。p50/p99/**max** 三个都给:只给 p99 会把偶发的秒级停顿
		 * 藏掉(max 才是"最坏卡了多久";宿主半每秒采一次,ring 保留 300 秒)。
		 * 老版本宿主半没有 max 字段 → 如实只给 p50/p99,不补 0。
		 */
		function hostLoopText(loop) {
			if (loop === null || loop === undefined) return translate('notYet');
			if (loop.p50 === null || loop.p50 === undefined || loop.p99 === null || loop.p99 === undefined) return translate('notYet');
			const head = `p50 ${loop.p50}ms · p99 ${loop.p99}ms`;
			return loop.max === undefined || loop.max === null ? head : `${head} · ${translate('maxLabel')} ${loop.max}ms`;
		}

		/** 宿主那一行的**带状态**文案:不可达 / 未采到 / 等样本 / 过期 / 正常。 */
		function hostLoopStateText() {
			const fresh = hostFreshness();
			if (fresh.state === 'unreachable') return `${translate('hostDown')}:${String(state.host.hostError).slice(0, 26)}`;
			if (fresh.state === 'unsupported') return translate('hostUnsupported');
			if (fresh.state === 'warming') return translate('hostWarming');
			const text = hostLoopText(fresh.loop);
			if (fresh.state === 'stale') return `${text} · ${translate('hostStale')} ${Math.max(1, Math.round(fresh.ageMs / 1000))}s`;
			return text;
		}

		function hostEventsText() {
			// 不叫 `watch`:那个名字在这一层是 `state.watch` 的别名(见「状态四片」断言),
			// 同名两种来源会让"它指向哪一片"变成运行时才能判断的事。
			const receipt = state.host.hostEvents;
			if (receipt === null) return translate('notYet');
			if (receipt.installed !== true) return `${translate('notInstalled')}${receipt.reason === undefined || receipt.reason === '' ? '' : `: ${String(receipt.reason).slice(0, 22)}`}`;
			const rows = Object.entries(receipt.stats ?? {}).sort((a, b) => b[1].ms - a[1].ms);
			if (rows.length === 0) return translate('waiting');
			return rows.slice(0, 2).map(([name, stat]) => `${name} ${stat.count}${translate('times')} · ${translate('cumulative')} ${stat.ms}ms · ${translate('peak')} ${stat.max}ms`).join(' / ');
		}

		/** 近 N 秒的 RTT 分位(只算成功的 RTT 探测,不含吞吐)。 */
		function linkStats(seconds = 60) {
			const cutoff = Date.now() - seconds * 1000;
			const values = state.host.link
				.filter((row) => row.kind === 'rtt' && row.t >= cutoff && typeof row.rtt === 'number')
				.map((row) => row.rtt)
				.sort((a, b) => a - b);
			if (values.length === 0) return { count: 0, p50: null, p99: null, max: null };
			return {
				count: values.length,
				p50: percentile(values, 50),
				p99: percentile(values, 99),
				max: percentile(values, 100),
			};
		}

		function hostP99() {
			return state.host.snapshot?.eventLoop?.p99 ?? null;
		}

		/** 吞吐显示:数值按 1024 进制折算(应用层字节 / 秒),所以标签用 KiB/s、>=1024 折 MiB/s(省一行宽度)。 */
		function throughputText() {
			if (state.host.loadState === 'pending') return translate('sampling');
			if (state.host.loadState === 'failed') return translate('failed');
			const kbps = state.host.loadKbps;
			if (typeof kbps !== 'number') return state.host.linkText;
			return kbps >= 1024 ? `${Math.round(kbps / 1024 * 10) / 10}MiB/s` : `${kbps}KiB/s`;
		}

		/**
		 * 一条长任务算哪条腿。
		 * 注意:fiber 腿要求"非外壳组件",被 looksLikeInfrastructure 挡掉的名字不算 fiber 腿,
		 * 会落到 dom 腿 —— 统计口径必须和展示口径一致,否则"命中"会和分布对不上。
		 */
		function legOf(row) {
			if ((row.component ?? null) !== null && looksLikeInfrastructure(row.component) === false) return 'fiber';
			if ((row.subtreeComponent ?? null) !== null) return 'subtree';
			if ((row.domComponent ?? null) !== null) return 'dom';
			if ((row.owner ?? null) !== null) return 'owner';
			return 'none';
		}

		/**
		 * 累计统计。刻意用独立的累计计数器,而不是回头去数 state.render.longTasks ——
		 * 后者有 200 条上限,会让"最多 X N×"与"命中 15/18"分属两个窗口(实测就是这么不一致的)。
		 */
		function applyLongTaskStats(row) {
			state.render.ltLegs[legOf(row)] += 1;
			const name = primaryBlame(row);
			if (name === null) return;
			state.render.ltNames.set(name, (state.render.ltNames.get(name) ?? 0) + 1);
			if (state.render.ltNames.size > 60) {
				// 名字种类过多时丢掉最少的那个,避免无限增长(明细仍有 200 条上限兜底)
				let least = null;
				for (const [key, count] of state.render.ltNames) if (least === null || count < least[1]) least = [key, count];
				if (least !== null) state.render.ltNames.delete(least[0]);
			}
		}

		/**
		 * 长任务归属分布。
		 *
		 * 一个"命中 23/24"说明不了任何事:DOM 写入那条腿在流式渲染时几乎必然命中,
		 * 命中率会被它抬得很高。真正要看的是**名字分布** —— 23 次里如果 20 次是同一个
		 * 名字,那说明命中很廉价;如果分散在 8 个名字上,那才说明这段时间到处都在渲染。
		 */
		function longTaskTally() {
			const legs = state.render.ltLegs;
			const top = [...state.render.ltNames.entries()].sort((a, b) => b[1] - a[1]);
			// B1:记录器自己从"谁的锅"里分出来单列 —— 它和插件混排会让人以为本 HUD 在拖慢页面,
			// 而它每帧都在跑、必然出现在这张表里。
			const self = top.filter(([name]) => isRecorderName(name));
			const others = top.filter(([name]) => isRecorderName(name) === false);
			return {
				fiber: legs.fiber, subtree: legs.subtree, dom: legs.dom, owner: legs.owner, none: legs.none,
				total: state.render.ltTotal, top: others, topNames: others.slice(0, 3),
				self, selfTotal: self.reduce((sum, row) => sum + row[1], 0),
			};
		}

		/**
		 * 一条长任务该怎么念。
		 *
		 * 两条腿:fiber 走查(component)与 DOM 写入(recentWriteComponent)。fiber 给到宿主
		 * 外壳组件(如 SlotOutlet)时不算答案,退到写入那条腿;两条都有且不同就都念出来,
		 * 让人自己判断 —— 不挑一个好看的报。
		 */
		/** 分布统计用的"主名字":fiber(非外壳)> DOM 写入 > 包名;都没有则 null。 */
		function primaryBlame(row) {
			if (row === null || row === undefined) return null;
			const fiber = row.component ?? null;
			// B1:候选按原来的优先级排一遍,然后**优先取非记录器**的那个 —— 记录器自己命中时,
			// 只要还有别的候选(子树 / DOM 写入 / 包名),元凶就不是它;一个别的候选都没有时
			// 照实返回它(标注由 blameText 做),不假装未归因。
			const candidates = [];
			if (fiber !== null && looksLikeInfrastructure(fiber) === false) candidates.push(fiber);
			const subtree = row.subtreeComponent ?? null;
			if (subtree !== null) candidates.push(subtree);
			const dom = row.domComponent ?? null;
			if (dom !== null) candidates.push(dom);
			if (fiber !== null) candidates.push(fiber);
			if (row.owner !== null && row.owner !== undefined) candidates.push(short(row.owner));
			for (const name of candidates) if (isRecorderName(name) === false) return name;
			return candidates.length === 0 ? null : candidates[0];
		}

		/** 名字 + (命中记录器自己时的标注);方括号是为了不跟"哪条腿"的圆括号混在一起。 */
		function blameName(name) {
			return isRecorderName(name) ? `${name}[${translate('recorder')}]` : name;
		}

		function blameText(row) {
			if (row === null || row === undefined) return translate('none');
			const fiber = row.component ?? null;
			const subtree = row.subtreeComponent ?? null;
			const dom = row.domComponent ?? null;
			// 祖先方向拿到的名字(容器)与子树方向拿到的名字同时给出:切视图这类"整棵挂载"
			// 场景,答案在子树里;而流式那种增量更新,答案在祖先方向。
			if (fiber !== null && looksLikeInfrastructure(fiber) === false) {
				const backup = subtree !== null && subtree !== fiber ? subtree : (dom !== null && dom !== fiber ? dom : null);
				if (backup === null) return blameName(fiber);
				const label = subtree !== null && subtree !== fiber ? translate('legSubtree') : translate('stressFromDom');
				return `${blameName(fiber)} / ${blameName(backup)}(${label})`;
			}
			if (subtree !== null) return `${blameName(subtree)}(${translate('legSubtree')})`;
			if (dom !== null) return `${blameName(dom)}(${translate('stressFromDom')})`;
			if (fiber !== null) return blameName(fiber);
			if (row.owner !== null && row.owner !== undefined) return blameName(short(row.owner));
			return translate('unblamed');
		}

		/** 链路那一行的整句:样本数必须露出来 —— n=1 时 p50 会等于 p99,看着像 bug。 */
		function linkRowText() {
			const stats = linkStats();
			if (stats.count === 0) return translate('notYet');
			return `p50 ${stats.p50}ms · p99 ${stats.p99}ms (n=${stats.count}) · ${throughputText()}${suspectLink() ? ` · ${translate('suspect')}` : ''}`;
		}

		/** RTT 尖峰而 FPS 正常 → 怀疑链路,而不是页面。 */
		function suspectLink() {
			const stats = linkStats();
			// 至少两个样本才表态:n=1 时"p50=p99=尖峰"分不清是抖动还是常态。
			return stats.p99 !== null && stats.count >= 2 && stats.p99 > 300 && state.render.fps >= 50;
		}

		// ───────────── E. 空闲基线 / 场景标记 / 验收自证 ─────────────
		/** 流式判定:ui-chat 的稳定钩子,不依赖类名与第三方插件。 */
		function isStreaming() {
			try {
				return document.querySelector('[data-chat-running]') !== null;
			} catch (error) {
				return false;
			}
		}

		/** 一个固定时长的测量窗口:每秒取一次读数,出窗口后汇总。 */
		async function measureWindow(label, ms) {
			const started = performance.now();
			const fps = [];
			const lt0 = state.render.ltTotal;
			const dom0 = state.render.dom.total;
			const writes0 = domWriteSnapshot();
			let ltPeak = 0;
			let samples = 0;
			let streamingSamples = 0;
			const unattr = [];
			while (performance.now() - started < ms) {
				await sleep(1000);
				samples += 1;
				if (state.watch.streaming) streamingSamples += 1;
				fps.push(state.render.fps);
				unattr.push(state.render.unattrAvg);
				ltPeak = Math.max(ltPeak, state.render.ltPerSec);
				if (experiment.aborted === true && label !== 'idle') break;
			}
			const seconds = Math.max((performance.now() - started) / 1000, 0.001);
			const domDelta = state.render.dom.total - dom0;
			return {
				label,
				t: Date.now(),
				seconds: Math.round(seconds * 10) / 10,
				fps: fps.length === 0 ? round1(state.render.fps) : round1(fps.reduce((sum, value) => sum + value, 0) / fps.length),
				fpsMin: fps.length === 0 ? round1(state.render.fps) : round1(Math.min.apply(null, fps)),
				longTasks: state.render.ltTotal - lt0,
				longTaskPeakPerSec: ltPeak,
				domDelta,
				domPerMin: round1((domDelta * 60000) / (seconds * 1000)),
				top: pluginTable().slice(0, 3).map((row) => ({ id: row.id, cps: row.cps, ms: row.ms })),
				// 只列这一段窗口里真的写过节点的插件/组件(累计表会冤枉空闲窗口)
				domTop: domWriteDelta(writes0).slice(0, 2),
				// 每帧"没被 JS 回调解释掉"的残差(样式/绘制/vsync)。负载不同时绝对 fps 没法比,
				// 但"同一帧里 JS 之外还要花多少"相对可比 —— 常驻动画/轮询那类固定开销在这里现形。
				unattrAvg: unattr.length === 0 ? 0 : round1(unattr.reduce((sum, value) => sum + value, 0) / unattr.length),
				unattrPeak: unattr.length === 0 ? 0 : round1(Math.max.apply(null, unattr)),
				samples,
				streamingSeconds: streamingSamples,
				streaming: streamingSamples > 0,
			};
		}

		/** 自动空闲基线:连续空闲 IDLE_GAP_MS 之后打一个 BASELINE_MS 的窗口,5 分钟内只打一次。 */
		function idleTick(now) {
			state.watch.streaming = isStreaming();
			if (state.watch.streaming) {
				state.watch.idleSince = 0;
				return;
			}
			if (state.watch.idleSince === 0) state.watch.idleSince = now;
			if (state.watch.baselineRunning || experiment.phase === 'running') return;
			if (now - state.watch.idleSince < IDLE_GAP_MS) return;
			if (state.watch.baselineAt !== 0 && now - state.watch.baselineAt < 5 * 60000) return;
			state.watch.baselineRunning = true;
			state.watch.baselineAt = now;
			measureWindow('idle', state.watch.baselineMs === null ? BASELINE_MS : state.watch.baselineMs).then((windowed) => {
				state.watch.idleBaseline = windowed;
				state.watch.baselineRunning = false;
				dirty = true;
			});
		}

		/** 场景标记:把"卡的那一下"和当时的读数绑在一起。 */
		function addMark(note) {
			const worst = worstLongTask();
			const stats = linkStats();
			state.ui.marks.push({
				t: Date.now(),
				iso: new Date().toISOString(),
				note: typeof note === 'string' ? note.slice(0, 200) : '',
				fps: round1(state.render.fps),
				frameMs: round1(state.render.frameWorst),
				nodes: state.render.dom.total,
				heap: state.render.heap,
				longTask: worst === null ? null : { ms: worst.ms, owner: worst.owner, component: worst.component ?? null },
				rttP99: stats.p99,
				hostP99: hostP99(),
				streaming: state.watch.streaming,
			});
			if (state.ui.marks.length > 100) state.ui.marks.shift();
			try { localStorage.setItem(LS_MARKS, JSON.stringify(state.ui.marks.slice(-100))); } catch (error) { /* 记不住就只留内存 */ }
			dirty = true;
			bump();
		}

		/**
		 * 「标记刚才」的回执:把 `capture()` 的**返回值**翻译成一句人话 —— 这一次到底留在哪。
		 *
		 * 只看返回值与留存清单(`list`),不重新推一遍;`state` 三态与 captureNow 同一份口径:
		 * settled = 已经切成事故(有 id / 清单位置),pending = 已排上还没结算,
		 * coalesced = 并进了别人正在等的那一次(本次备注没留下)。
		 */
		function captureReceiptText(result, list) {
			if (result === null || result === undefined || typeof result !== 'object') return null;
			if (result.state === 'settled' && result.incident !== null && result.incident !== undefined) {
				const incident = result.incident;
				const rows = Array.isArray(list) ? list : [];
				const index = rows.findIndex((row) => row !== null && row !== undefined && row.id === incident.id);
				const tier = incident.tier === 'recent' ? ` · ${translate('watchRecent')}`
					: (incident.tier === 'daily' || incident.tier === 'both' ? ` · ${translate('watchDaily')}` : '');
				if (index === -1) return `${translate('captureSaved')} ${incident.id}(${translate('captureNotKept')}${tier})`;
				return `${translate('captureSaved')} ${incident.id}(${translate('captureRow')} ${index + 1}${translate('captureRowSuffix')}${tier})`;
			}
			if (result.state === 'pending') {
				const wait = typeof result.waitMs === 'number' && Number.isFinite(result.waitMs) ? Math.max(1, Math.ceil(result.waitMs / 1000)) : 0;
				return `${translate('captureQueued')} ${wait}${translate('captureQueuedTail')}`;
			}
			if (result.state === 'coalesced') {
				const cause = result.pending === null || result.pending === undefined || result.pending.cause === undefined ? '' : `(${result.pending.cause})`;
				return `${translate('captureMerged')}${cause}`;
			}
			if (result.state === 'not-recording') return translate('captureOff');
			if (result.state === 'covered') return translate('captureCovered');
			return null;
		}

		function verification() {
			const seen = new Set();
			for (const id of state.render.plugins.keys()) seen.add(id);
			for (const id of state.render.domWrites.keys()) seen.add(id);
			const mapStates = { pending: 0, ready: 0, failed: 0 };
			for (const entry of bundleMaps.values()) mapStates[entry.state] += 1;
			const blamed = state.render.longTasks.filter((row) => row.owner !== null || row.component !== null);
			const withComponent = state.render.longTasks.filter((row) => (row.component ?? null) !== null || (row.domComponent ?? null) !== null);
			return {
				precise: {
					enabled: state.render.precise,
					bundles: bundleMaps.size,
					mapStates,
					seconds: Object.fromEntries([...bundleMaps.entries()].map(([key, entry]) => [bundleLabel(key), entry.state])),
				},
				// 精确归因是否真的还原出了**独立包名**(而不是只给合并包的 key):
				// 统计口径是"归因表与 DOM 写入表里出现过的、非合并键的 id"。
				independentPackages: (() => {
					const names = [...seen].filter((id) => id.startsWith(BUNDLE_PREFIX) === false).sort();
					return { count: names.length, sample: names.slice(0, 3) };
				})(),
				longTask: {
					total: state.render.ltTotal,
					attributed: state.render.ltBlamed,
					legs: longTaskTally(),
					withComponent: withComponent.length,
					last: blamed.length === 0 ? null : blamed[blamed.length - 1],
				},
				idle: {
					streaming: state.watch.streaming,
					baseline: state.watch.idleBaseline,
				},
				hostEvents: {
					installed: state.host.hostEvents === null ? null : state.host.hostEvents.installed === true,
					reason: state.host.hostEvents === null ? null : state.host.hostEvents.reason ?? '',
					eventNames: state.host.hostEvents === null ? [] : Object.keys(state.host.hostEvents.stats ?? {}),
				},
				exportSections: ['timeline', 'longTasks', 'isolation'],
			};
		}

		// ───────────── C. 自动插件隔离实验(因果,不是相关) ─────────────
		// 每一步都记宿主的真实回执(ChangeResult):没真的关掉就写 reason 跳过,不假装成功。
		// setBundle 会临时改 profile 的 bundle 选择(不是 cordis.patch.yml),所以:
		//   1) 必须先读原始列表; 2) 每步结束立刻恢复; 3) 全部结束后再读一次并逐项核验;
		//   4) 任何时刻都能中止,中止也会走恢复流程。
		/**
		 * 隔离实验的候选:从宿主真实的 bundle 列表里挑,**不写死任何插件名**。
		 * 判据:已启用 + 可移除 —— 宿主 listBundles 的 installed/removable 只对社区包为真
		 * (官方内核 bundle 两者都是 false),所以这一条天然把内核排掉;再排掉本插件自己。
		 * 按名字排序取前 EXPERIMENT_MAX_CANDIDATES 个:每个候选要 90 秒,列全了没人等。
		 */
		function pickExperimentCandidates(bundles, selfName) {
			if (Array.isArray(bundles) === false) return [];
			return bundles
				.filter((bundle) => bundle !== null && typeof bundle === 'object')
				.filter((bundle) => bundle.enabled === true && bundle.removable === true)
				.filter((bundle) => typeof bundle.name === 'string' && bundle.name !== '' && bundle.name !== selfName)
				.filter((bundle) => bundle.name.startsWith('@deepseek-ai/') === false)
				.map((bundle) => bundle.name)
				.sort()
				.slice(0, EXPERIMENT_MAX_CANDIDATES);
		}

		const experiment = {
			phase: 'idle',        // idle | running | done | aborted | failed
			message: '',
			candidates: [],
			results: [],
			original: null,
			candidateState: [],
			restored: null,
			baseline: null,
			noise: null,          // 基线之间的漂移,当噪声底
			drifts: [],
			loadTimer: 0,
			method: '所有窗口注入同一份合成负载(每 250ms 燃烧 8ms),再按 基线 → (关闭 → 窗口 → 恢复 → 恢复后基线) × N 对照;没有负载时比较毫无意义(Δ 必然≈0)',
			aborted: false,
			startedAt: 0,
			via: null,            // 'remote' | 'route' | null:数据实际从哪条通道来的
		};

		/** 两条通道给同一份人话:bundle 读写到底是走客户端 remote 还是本插件的宿主路由。 */
		function viaLabel(via) {
			if (via === 'remote') return `${translate('via')} ${translate('viaRemote')}`;
			if (via === 'route') return `${translate('via')} ${translate('viaRoute')}`;
			return `${translate('via')} ${translate('notYet')}`;
		}

		/** Δ 一律对照"紧邻的前一个基线窗口";缺任一侧就不写数字(宿主没真的关掉就不会走到这)。 */
		function experimentDelta(base, off) {
			if (base === null || base === undefined || off === null || off === undefined) return null;
			return {
				fps: round1(off.fps - base.fps),
				longTasks: off.longTasks - base.longTasks,
				domPerMin: round1(off.domPerMin - base.domPerMin),
				unattrAvg: round1((off.unattrAvg ?? 0) - (base.unattrAvg ?? 0)),
			};
		}

		/**
		 * 噪声底 = 「基线 → 基线」漂移的最大绝对值。
		 *
		 * 为什么必须有它:第一版实验每个候选都跟"最初那个基线"比,结果四个 Δfps 全是负的 ——
		 * 那是机器越跑越忙的系统性漂移,不是四个插件都有害。有了噪声底,任何小于它的 Δ
		 * 都标成噪声内,不把漂移包装成结论。
		 */
		function noiseFloor(drifts) {
			const pick = (key) => drifts.reduce((top, item) => Math.max(top, item === null || item === undefined ? 0 : Math.abs(item[key] ?? 0)), 0);
			return { fps: round1(pick('fps')), longTasks: pick('longTasks'), domPerMin: round1(pick('domPerMin')), unattrAvg: round1(pick('unattrAvg')) };
		}

		const pad = (value) => String(value).padStart(2, '0');
		const clock = (ms) => {
			const date = new Date(ms);
			return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
		};
		// MiB 数值(1024 进制)。**调用处的标签必须写 MiB**,不要印 MB(那是十进制,差 4.6%)。
		const mb = (bytes) => (bytes / 1048576).toFixed(1);

		/**
		 * 一段文本的 **UTF-8 字节数**(落盘裁剪与 localStorage 占用统计共用同一个口径)。
		 * `String.length` 是 UTF-16 码元数:CJK 一个字 1 码元、3 个 UTF-8 字节 ——
		 * 拿码元数去比字节上限,同一份数据会差到 3 倍。浏览器优先 TextEncoder(没有就 Blob),
		 * 两者都没有时退回码元 ×2(近似值:ASCII 偏高、CJK 偏低,但比裸码元数接近字节)。
		 */
		function utf8ByteLength(text) {
			if (typeof text !== 'string' || text.length === 0) return 0;
			if (typeof TextEncoder === 'function') return new TextEncoder().encode(text).length;
			if (typeof Blob === 'function') return new Blob([text]).size;
			return text.length * 2;
		}

		// ───────── 可能原因 / 诊断包 / 导出脱敏:实现在 client.model.js 分片里 ─────────
		const CAUSE_MAX = 3;

		// ───────────────────────── ZIP(store 模式,零依赖)─────────────────────────
		/**
		 * 为什么自己写:本仓库**零运行时依赖、无构建步骤**,不能引 JSZip;而 store(不压缩)模式的
		 * zip 只要三个结构 + CRC32,几十行就够,而且**字节结构可以离线断言**(见 logic.mjs)。
		 * 不压缩的理由:包里全是 JSON / Markdown,deflate 能省一半体积,但要么引依赖、要么
		 * 依赖 `CompressionStream`(异步 + Safari 老版本没有)—— 为了几十 KB 不值得。
		 *
		 * 三条硬性:① 文件名与内容都按 **UTF-8 字节**写,长度用**字节数**(不是字符数);
		 * ② 本地头与中央目录里的 CRC / 长度必须一致(否则任何解压器都报 bad CRC);
		 * ③ 结尾必须有 EOCD(没有它,文件根本不被认成 zip)。
		 */
		// ───────────── zip 包装 / 面板状态 / 选择上下文 / 启停 ─────────────
		// 这里只留同步包装:PerfHudGate 保证面板渲染前分片已到位,所以按钮 / 导出路径调用时
		// packApi 一定非 null;控制台在分片到位前调用会拿到明确的错误,不静默失败。
		function packGuard() {
			if (packApi === null) throw new Error('perf-hud: client.pack.js 还没加载完');
			return packApi;
		}
		function zipStore(files, atMs) { return packGuard().zipStore(files, atMs); }
		function zipBase64(bytes) { return packGuard().zipBase64(bytes); }

		/**
		 * 包是**数据**,不是界面文案:构建全在这几个纯函数里,UI 只负责下载。
		 * 好处很直接 —— 摘要、manifest、脱敏都能在离线套件里断言,不用开浏览器;
		 * 而且以后换界面、加 MCP,这份格式不用跟着动(产品计划 §3.B 要的就是这个解耦)。
		 *
		 * ⚠️ 包内**不含**聊天正文、提示词、Cookie、Token、请求头 —— 不是"筛掉了",是本来就没采
		 * (`capabilities` / `redactionReport` 里都照实写着)。
		 */
		// v2:incident 增加 `integrity`(captureComplete / loafDropped / longTaskDropped / reasons)。
		const PACK_SCHEMA_VERSION = 2;

		/**
		 * 导出件会被交到外部 AI / 同事手里,所以**先做减法,再把减了什么写进 `context.redaction`**。
		 * 三条铁律:
		 *   ① 页面地址只留 origin + path —— DSH 首屏是 `?token=…` 进来的,查询串是凭据最可能的藏身处;
		 *   ② 脚本 URL 只留路径 + `rev`(rev 是证据),敏感参数的值换成 `<redacted>`;
		 *   ③ 用户目录与完整 UA 属于"能定位到具体的人",一并降级。
		 * 这是**减法,不是匿名化**:`redactionReport()` 的 applied / kept / neverCollected 三个数组
		 * 如实交代做了什么、没做什么、本来就没采什么 —— 不许写成"已匿名化"。
		 */
		// 单行数组:离线套件按"整行"抽常量(见 tests/logic.mjs),多行会被截断
		const SECRET_PARAM_NAMES = ['token', 'accessToken', 'access_token', 'refresh_token', 'id_token', 'api_key', 'apikey', 'api-key', 'key', 'secret', 'client_secret', 'password', 'passwd', 'pwd', 'auth', 'authorization', 'bearer', 'session', 'sessionid', 'sid', 'sig', 'signature', 'credential', 'code'];
		const SECRET_PARAM = new RegExp(`^(?:${SECRET_PARAM_NAMES.join('|')})$`, 'i');
		const HOME_PATH = /(^|[^A-Za-z0-9._-])\/(?:Users|home)\/[^/\s"']+/g;
		const WIN_HOME_PATH = /[A-Za-z]:\\Users\\[^\\\s"']+/g;

		// 按键分派:页面地址与脚本地址的规则不同(前者丢查询串,后者要留 rev)
		const PAGE_KEYS = new Set(['page', 'href']);
		const SCRIPT_URL_KEYS = new Set(['url', 'urls', 'sourceURL', 'scriptUrl']);
		const FREE_TEXT_KEYS = new Set(['note']);

		/**
		 * 切换「自动」跟哪一条:最差 / 最近。**顺带清掉手选** —— 用户按这个按钮的意思就是
		 * "按这个口径来";手选还压着的话点了会像没反应(不要让两个字段抢同一件事)。
		 * 正在看历史事故时,换主体等于换了一整份窗口数据,所以把历史帧的选择也退回收起状态
		 * (退回自动 = 新主体的最差那一帧)。
		 */
		function setIncidentScope(scope) {
			state.watch.scope = scope === 'latest' ? 'latest' : 'worst';
			state.watch.selId = null;
			state.watch.frameT = null;
			state.ui.copyNote = null;
			saveWatchUI();
			bump();
		}

		/**
		 * 选中一条事故(工具箱清单 / 「最差事件」块共用)。选中即进入**历史事故**诊断上下文:
		 * 取证明细整块换成这条事故的窗口与历史帧,不再混实时帧的数据。
		 */
		function selectIncident(id) {
			const row = pickIncident(id);
			if (row === null) return false;
			state.watch.selId = row.id;
			state.watch.mode = 'incident';
			state.watch.frameT = null;
			state.ui.copyNote = null;
			saveWatchUI();
			bump();
			return true;
		}

		/** 选中一条历史帧(点帧条 / 翻帧共用)。 */
		function selectIncidentFrame(t) {
			state.watch.frameT = typeof t === 'number' && Number.isFinite(t) ? t : null;
			state.ui.copyNote = null;
			saveWatchUI();
			bump();
		}

		/** 「只看异常」开关:只是导航过滤器,不动选中的帧,也不动采集。 */
		function setOnlyBad(on) {
			state.watch.onlyBad = on === true;
			saveWatchUI();
			bump();
		}

		/**
		 * 「看这一帧」:切到**历史事故**这个诊断上下文 + 展开「取证明细」+ 选中这条事故里最差的
		 * 那一帧。数据全部来自事故包(`incident.frames` / `incident.loaf`),所以**跨会话读回的事故
		 * 也能逐帧回看** —— 不再依赖"当前帧环里有没有离它近的一帧"那种就近猜测。
		 * 实时那一侧的选中(`pickT`)**不动**:回到实时模式时,原来的实时帧上下文原样还在。
		 * 包里一条帧都没有(老包)时留一句如实说明,不假装有帧可看。
		 */
		function revealIncident(id) {
			const row = pickIncident(id);
			if (row === null) return false;
			state.watch.selId = row.id;
			state.watch.mode = 'incident';
			state.watch.frameT = null;      // 先回自动(最差那一帧),由 selectedIncidentFrame 定
			state.ui.copyNote = null;
			state.ui.groups.detail = true;
			saveGroups();
			if (incidentFrameRows(row).length === 0) {
				state.ui.pickNote = translate('pickNone');
			} else {
				state.ui.pickNote = null;
			}
			saveWatchUI();
			bump();
			return true;
		}

		/** 回到实时模式:不动实时采集数据,也不动历史那一侧的选中(来回切都还原样)。 */
		function showLiveMode() {
			state.watch.mode = 'live';
			state.ui.copyNote = null;
			state.ui.pickNote = null;
			saveWatchUI();
			bump();
		}

		/**
		 * 复制一段文本。**失败要如实说**:剪贴板 API 在非安全上下文、页面没聚焦、没权限时都会
		 * reject —— 按钮点了像成功是最糟的一种"假装成功"(见 AGENTS §1)。
		 */
		function copyText(text, label) {
			const done = () => { state.ui.copyNote = `${translate('copied')} · ${label}`; bump(); };
			const fail = (error) => {
				state.ui.copyNote = `${translate('copyFailed')}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 90);
				bump();
			};
			if (navigator.clipboard === undefined || navigator.clipboard === null || typeof navigator.clipboard.writeText !== 'function') {
				fail(new Error(translate('copyNoApi')));
				return;
			}
			try {
				const pending = navigator.clipboard.writeText(text);
				if (pending !== undefined && typeof pending.then === 'function') pending.then(done, fail);
				else done();
			} catch (error) {
				fail(error);
			}
		}

		function setEnabled(on) {
			try { localStorage.setItem(LS_ON, on ? '1' : '0'); } catch (error) { /* 记住开关是尽力而为 */ }
			if (on) start(); else stop();
			bump();
		}

		/**
		 * 插桩的装/卸。**只有深录档才装**(见 AGENTS §0.1 三种模式)—— 守夜与现场都不装,
		 * 面板上那几行回调归因在没装的时候如实写"未开插桩",而不是假装读数为 0。
		 * 还原时只在"当前仍是我们那份包装"时才写回,避免踩掉别人的包装(同 §5)。
		 */
		function applyProbeState() {
			const want = state.render.on === true && state.render.deep === true;
			if (want) {
				W.setTimeout = wrappers.timeout;
				W.setInterval = wrappers.interval;
				W.requestAnimationFrame = wrappers.raf;
				Node.prototype.appendChild = mutWrappers.appendChild;
				Node.prototype.insertBefore = mutWrappers.insertBefore;
				Element.prototype.setAttribute = mutWrappers.setAttribute;
				return;
			}
			if (W.setTimeout === wrappers.timeout) W.setTimeout = natives.setTimeout;
			if (W.setInterval === wrappers.interval) W.setInterval = natives.setInterval;
			if (W.requestAnimationFrame === wrappers.raf) W.requestAnimationFrame = natives.requestAnimationFrame;
			if (Node.prototype.appendChild === mutWrappers.appendChild) Node.prototype.appendChild = mutNatives.appendChild;
			if (Node.prototype.insertBefore === mutWrappers.insertBefore) Node.prototype.insertBefore = mutNatives.insertBefore;
			if (Element.prototype.setAttribute === mutWrappers.setAttribute) Element.prototype.setAttribute = mutNatives.setAttribute;
		}

		/** 深录开关:插桩 + 精确归因一起进出(两者是"要抓全"的同一件事)。 */
		function setDeep(on) {
			// 武装期间用户把深录关掉 = 明确不要插桩了:先还原窗口,否则"关了却还在插桩"。
			if (on !== true && state.render.armed.phase === 'armed') disarmArmed('deep-off');
			state.render.deep = on === true;
			try { localStorage.setItem(LS_DEEP, state.render.deep ? '1' : '0'); } catch (error) { /* 记不住就本次会话有效 */ }
			if (state.render.deep === false && state.render.precise === true) setPrecise(false);
			if (state.render.deep === true && state.render.precise === false) setPrecise(true);
			applyProbeState();
			dirty = true;
			bump();
		}

		function start() {
			if (state.render.on) return;
			state.render.on = true;
			// 新一代:上一代在途的 fetch 结果即使回来了也不许再改状态(fetchTextWithin 检查 epoch)。
			state.render.epoch += 1;
			state.render.abort = typeof AbortController === 'function' ? new AbortController() : null;
			applyProbeState();
			state.render.windowStart = performance.now();
			state.render.windowFrames = 0;
			state.render.lastFrameAt = 0;
			state.render.worstFrameMs = 0;
			visibilityTrackStart();
			state.render.fpsLoop = natives.requestAnimationFrame(frame);
			state.render.sampleTimer = natives.setInterval(sampleTick, 1000);
			state.render.flushTimer = natives.setInterval(() => flush(false), FLUSH_INTERVAL_MS);
			// 30 天聚合不搭 60 秒的 ring flush:它自己 5 秒写一次(saveHistory 按 dirty 去重,
			// 没有新帧时是空调用)。落盘粒度是 W5 承诺的"每 5 秒",不是 60 秒。
			state.render.historyTimer = natives.setInterval(saveHistory, HISTORY_FLUSH_MS);
			state.render.ltObserver = startLongTask();
			state.watch.on = true;
			startLoaf();
			startInteractions();
			startDomWatch();
			// 打开 / 切换耗时的起点只有一个:capture 阶段的 click(见 onSessionRowClick)
			startOpenCostWatch();
			sampleDom();              // 先量一次,拿到真实节点数
			scheduleDomSample();      // 再按节点数 / 折叠态决定下一次是 2s 还是 10s
			probeLink('rtt');
			// 吞吐探针原来是首个 60 秒才跑,面板那一格会空一分钟看着像被截断 —— 先补一次。
			natives.setTimeout(() => probeLink('load'), 3000);
			state.host.linkTimer = natives.setInterval(() => probeLink('rtt'), RTT_INTERVAL_MS);
			state.host.loadTimer = natives.setInterval(() => probeLink('load'), LOAD_INTERVAL_MS);
			// 后台宿主采样:用户开过(落盘了)就重新让宿主采起来。它在宿主进程里,与 HUD 开关解耦 ——
			// 但关 HUD(=插件不再采)时必须让它停(见 stop()),否则会留下"没人要的采样"。
			if (state.render.ambient === true) void startHostAmbient();
		}

		function stop() {
			if (state.render.on === false) return;
			// 武装窗口的第三条还原路径:关 HUD 必须同时卸掉临时插桩(否则"关了"却还在插桩),
			// 并让宿主停下(它到点也会自己停;这里只是不等窗口走完)。
			if (state.render.armed.phase === 'armed') disarmArmed('disabled');
			// 后台采样:关 HUD(= 插件不采了)就让宿主停下。**发在 abort 之前** —— 这一代作废之后
			// 请求会被取消。就算这次请求没送到,宿主那边的租约也会在 2 分钟内自己停(不会常开)。
			if (state.render.ambient === true) void stopHostAmbient('disabled');
			state.render.on = false;
			// 当前代作废:在途的宿主 / map / 脚本文本请求一律 abort,旧代结果不许再改状态。
			state.render.epoch += 1;
			if (state.render.abort !== null) {
				state.render.abort.abort();
				state.render.abort = null;
			}
			// 关掉 HUD 不能把插件留在"被隔离"的状态:正在跑的实验立刻走恢复流程。
			if (experiment.phase === 'running') abortExperiment();
			applyProbeState();   // state.render.on 已经置 false,这里必然走"卸"的分支
			natives.cancelAnimationFrame(state.render.fpsLoop);
			visibilityTrackStop();
			natives.clearInterval(state.render.sampleTimer);
			natives.clearTimeout(state.render.domTimer);   // DOM 采样是自适应 setTimeout,不是 setInterval
			natives.clearInterval(state.render.flushTimer);
			natives.clearInterval(state.render.historyTimer);
			state.render.historyTimer = 0;   // 置 0:再开 start() 不会叠出第二个定时器
			natives.clearInterval(state.host.linkTimer);
			natives.clearInterval(state.host.loadTimer);
			stopDomWatch();
			// 关 HUD 必须同时卸 click 监听并断掉在等的那一次的 observer(不许留着观察整棵树)
			stopOpenCostWatch();
			if (state.render.ltObserver !== null) { state.render.ltObserver.disconnect(); state.render.ltObserver = null; }
			// 守夜层同样要能停下来:观察器 disconnect、等后摇的定时器清掉。
			// 已经留存的事故**不清** —— 那是等了很久才抓到的东西,关一次 HUD 不该丢。
			state.watch.on = false;
			// 关 HUD 时把还没落盘的 30 天聚合写下去(独立 5 秒定时器已被上面清掉,最后几秒别丢)。
			saveHistory();
			if (state.watch.pendingTimer !== 0) { natives.clearTimeout(state.watch.pendingTimer); state.watch.pendingTimer = 0; }
			state.watch.pending = null;
			if (state.watch.loafObserver !== null) {
				state.watch.loafObserver.disconnect();
				state.watch.loafObserver = null;
				state.watch.loafState = 'stopped';
			}
			if (state.watch.eventObserver !== null) {
				state.watch.eventObserver.disconnect();
				state.watch.eventObserver = null;
				state.watch.eventState = 'stopped';
			}
			// 宿主 CPU 采样是在**宿主进程**里跑的:关 HUD 不会取消它,但这一代的回执不该再改状态。
			// 所以这里只把"还在等"照实标成已中止 —— 不假装采完了,也不删已经采到的那一份。
			if (state.host.hostCpuProfile.phase === 'running') {
				state.host.hostCpuProfile = {
					...state.host.hostCpuProfile,
					phase: 'failed',
					error: 'HUD 关闭时中止了这次等待(宿主那一侧仍会采完并缓存,重新开启后可再采一段)',
					finishedAt: Date.now(),
				};
			}
			state.render.fps = 0;
			flush(true);
		}

		// ═════════════ 现场「打开 / 切换会话」耗时(方向 3,1.1)═════════════
		// 为什么用 DOM 而不是事件 / 路由:本版本没有"会话打开 / 切换"事件可订阅(实测),SPA 换会话
		// 就是消息区整块替换。所以起点与终点都只在 DOM 上判:
		//   起点 = capture click 落在 `[data-row-key^="session:"]` 且该行不是当前选中行;
		//   终点 = `[data-conversation-content][data-conversation-session="<id>"]` 出现、
		//          正文 ≥ OPEN_MIN_CHARS 字符、该行 aria-selected=true。
		// 三个终点事实**同时**成立才算交付 —— 只看"节点出现了"会把骨架屏/旧会话内容记成终点。
		// 代价纪律:正文是虚拟化的(12K–51K 字符),所以字符数**只在行已选中时**读、每 OPEN_PROBE_MS
		// 最多一次;节点靠 MutationObserver 的新增子树找,文档级全扫只是 1 秒一次的兜底。
		//
		// 取消路径(共用 openCostRelease,不泄漏 observer / rAF / timer):
		//   ① 超时 OPEN_TIMEOUT_MS = 30s;② 又点了一次会话行(含点到已选中的行)= 切走;
		//   ③ HUD 被关(disable / 卸载)= stopped。三档都只加 canceled,不记样本。

		/** 点击落点 → 会话行。`data-row-key^="session:"` 只在这一个入口判定。 */
		function sessionRowOf(node) {
			const element = node !== null && typeof node === 'object' && node.nodeType === 3 ? node.parentElement : node;
			if (element === null || element === undefined || typeof element !== 'object') return null;
			if (typeof element.closest !== 'function') return null;
			return element.closest(OPEN_ROW_SELECTOR);
		}

		/** 会话行 → 会话 id(`data-row-key` 的后半段)。拿不到就 null:不猜、不补。 */
		function sessionRowId(row) {
			if (row === null || row === undefined || typeof row.getAttribute !== 'function') return null;
			const key = row.getAttribute('data-row-key');
			if (typeof key !== 'string' || key.startsWith(SESSION_ROW_PREFIX) === false) return null;
			const id = key.slice(SESSION_ROW_PREFIX.length);
			return id === '' ? null : id;
		}

		/** 这一行是不是"当前已选中":点它不会换会话,计时没有意义(还会把重新渲染记成一次打开)。 */
		function sessionRowSelected(row) {
			if (row === null || row === undefined || typeof row.getAttribute !== 'function') return false;
			return row.getAttribute('aria-selected') === 'true';
		}

		/** 一个节点**自己**是不是正文容器;是就回它的会话 id(不是就 null)。 */
		function openContentSession(node) {
			if (node === null || typeof node !== 'object' || node.nodeType !== 1) return null;
			if (typeof node.getAttribute !== 'function') return null;
			if (node.getAttribute('data-conversation-content') === null) return null;
			const id = node.getAttribute('data-conversation-session');
			return typeof id === 'string' && id !== '' ? id : null;
		}

		/** 在**新增子树**里找目标会话的正文节点(不扫整个文档:大段落挂进来时这一步很便宜)。 */
		function openContentWithin(node, sessionId) {
			if (openContentSession(node) === sessionId) return node;
			if (typeof node.querySelectorAll !== 'function') return null;
			const nodes = node.querySelectorAll(OPEN_CONTENT_SELECTOR);
			for (const child of nodes) if (openContentSession(child) === sessionId) return child;
			return null;
		}

		/** 文档级的兜底查找(只在点击时与 1 秒一次的兜底里走,不在每帧路径上)。 */
		function openContentNode(sessionId) {
			const nodes = document.querySelectorAll(OPEN_CONTENT_SELECTOR);
			for (const node of nodes) if (openContentSession(node) === sessionId) return node;
			return null;
		}

		/**
		 * 正文字符数 —— **只读长度,不读内容**:这是这一层唯一碰正文 DOM 的地方。
		 * 读到的数进样本(`chars`);文本本身不缓存、不比较、不进包、不落盘。
		 */
		function openContentChars(node) {
			if (node === null || typeof node !== 'object') return 0;
			const text = node.textContent;
			return typeof text === 'string' ? text.length : 0;
		}

		/** 一次等待的判定(纯函数):'done' / 'wait' / 'timeout'。 */
		function openCostVerdict(facts, limits) {
			const row = facts === null || typeof facts !== 'object' ? {} : facts;
			const cap = limits === null || typeof limits !== 'object' ? {} : limits;
			const elapsed = typeof row.elapsedMs === 'number' && Number.isFinite(row.elapsedMs) ? row.elapsedMs : 0;
			const timeoutMs = typeof cap.timeoutMs === 'number' && cap.timeoutMs > 0 ? cap.timeoutMs : OPEN_TIMEOUT_MS;
			// 超时先判:到了上限就不再把这一条算成样本(哪怕这一次恰好也达标),否则"等太久"会被
			// 记成一次很慢的成功打开,把 p95 变成假的。
			if (elapsed >= timeoutMs) return 'timeout';
			const minChars = typeof cap.minChars === 'number' && cap.minChars > 0 ? cap.minChars : OPEN_MIN_CHARS;
			const chars = typeof row.chars === 'number' && Number.isFinite(row.chars) ? row.chars : 0;
			if (row.present === true && row.selected === true && chars >= minChars) return 'done';
			return 'wait';
		}

		/** 环形缓冲:压一条样本,超过 max 就从头部淘汰(最近的淘汰最老的)。 */
		function openCostPush(rows, sample, max) {
			const list = Array.isArray(rows) ? rows : [];
			list.push(sample);
			const limit = typeof max === 'number' && max > 0 ? Math.floor(max) : OPEN_RING_MAX;
			while (list.length > limit) list.shift();
			return list;
		}

		/**
		 * 取消一次等待时**下一个状态**(纯函数)。DOM 侧的 observer.disconnect / cancelAnimationFrame /
		 * clearTimeout 由 openCostRelease 先做完再交给它 —— 它只保证状态里不残留
		 * pending / observer / raf / timer / poll 五个引用,并按原因记账。
		 * 只有"真的有一次在等"才计数:没有 pending 的 stopped 不算一次丢掉的样本。
		 */
		function openCostAbandon(open, reason) {
			const current = open === null || typeof open !== 'object' ? {} : open;
			const had = current.pending !== null && current.pending !== undefined;
			const label = typeof reason === 'string' && reason !== '' ? reason : 'canceled';
			return {
				...current,
				ring: Array.isArray(current.ring) ? current.ring : [],
				pending: null,
				observer: null,
				raf: 0,
				timer: 0,
				poll: 0,
				listening: current.listening === true,
				seq: typeof current.seq === 'number' ? current.seq : 0,
				completed: typeof current.completed === 'number' ? current.completed : 0,
				canceled: (typeof current.canceled === 'number' ? current.canceled : 0) + (had ? 1 : 0),
				canceledLast: had ? label : (typeof current.canceledLast === 'string' ? current.canceledLast : ''),
				last: current.last ?? null,
			};
		}

		/** 聚合成环的分位(最近秩,与 percentile 同一口径)。没有样本时给 null,不拿 0 冒充。 */
		function openCostStats(rows) {
			const values = (Array.isArray(rows) ? rows : [])
				.map((row) => (row === null || typeof row !== 'object' ? NaN : row.ms))
				.filter((ms) => typeof ms === 'number' && Number.isFinite(ms) && ms >= 0)
				.sort((a, b) => a - b);
			if (values.length === 0) return { n: 0, p50: null, p95: null };
			return { n: values.length, p50: round1(percentile(values, 50)), p95: round1(percentile(values, 95)) };
		}

		/**
		 * 事故包的 `context.openCost`(可选段)。**一条样本都没有就返回 null** —— 键不出现,
		 * 不是空对象、不是 0。形状固定 `{ note, n, p50, p95, last }`,
		 * `last` 只有 `{ ms, chars, warm, at }` 四个键:不带会话标题 / id / 哈希。
		 * 口径写进 note 里(读包的人不必来看代码):单次读数、跨运行噪声、last 是时间上最近的一次。
		 */
		function openCostContext(open) {
			const slice = open === null || typeof open !== 'object' ? {} : open;
			const rows = Array.isArray(slice.ring) ? slice.ring : [];
			const stats = openCostStats(rows);
			if (stats.n === 0) return null;
			const last = rows[rows.length - 1];
			return {
				note: '单次读数,不是回归证据:这是"点会话行 → 目标会话正文 ≥1200 字符且该行已选中"的端到端耗时(页面内直接观察 DOM;本版本没有打开/切换事件,也没有可用的路由)。同一次打开内它与 CDP 口径的差 ≤1 帧,但跨运行的中位本身就有 ±20~70ms 抖动 —— 可以和同机同版本的实验室曲线对照,别拿两次的差判回归。ring 只留最近 20 次;n 是样本数,p50/p95 是最近这 n 次的最近秩分位(n<20 时 p95 只是"看到过的下界");last 是**时间上最近**的一次(不是最差的)。chars 是正文字符数(**只读长度,不读内容**),warm 为真表示点击那一刻目标会话的正文节点已经在 DOM 里(切换,不是首次打开)。这一段是**导出时刻**的读数,不属于这条事故的窗口;不带会话标题 / ID / 哈希',
				n: stats.n,
				p50: stats.p50,
				p95: stats.p95,
				last: {
					ms: round1(Math.max(0, Number(last.ms) || 0)),
					chars: Math.max(0, Math.round(Number(last.chars) || 0)),
					warm: last.warm === true,
					at: typeof last.at === 'string' ? last.at : null,
				},
			};
		}

		/**
		 * 面板那一行:`打开 4.2s` / `open 4.2s`。没有样本返回 null(不摆一个 0,也不摆"暂无")。
		 * 1 秒以下给 ms:小会话的读数用秒读不出来(0.4s → 0.4s 与 0.42s 分不清)。
		 */
		function openCostText(rows) {
			const list = Array.isArray(rows) ? rows : [];
			const last = list[list.length - 1];
			if (last === null || last === undefined || typeof last.ms !== 'number' || Number.isFinite(last.ms) === false) return null;
			const ms = Math.max(0, last.ms);
			const rounded = Math.round(ms);
			// 分档看**取整后**的值:999.6ms 显示成 "1000ms" 比 "1.0s" 更难读
			const value = rounded >= 1000 ? `${(Math.round(ms / 100) / 10).toFixed(1)}s` : `${rounded}ms`;
			return `${translate('openCostLabel')} ${value}`;
		}

		/** 把一次等待的运行时引用全释放掉(observer / rAF / 超时 / 兜底节拍 / 补读定时器)。 */
		function openCostRelease(open) {
			const pending = open.pending;
			if (pending !== null && pending !== undefined && pending.probeTimer !== 0) {
				natives.clearTimeout(pending.probeTimer);
				pending.probeTimer = 0;
			}
			if (open.observer !== null) {
				open.observer.disconnect();
				open.observer = null;
			}
			if (open.raf !== 0) {
				natives.cancelAnimationFrame(open.raf);
				open.raf = 0;
			}
			if (open.timer !== 0) {
				natives.clearTimeout(open.timer);
				open.timer = 0;
			}
			if (open.poll !== 0) {
				natives.clearInterval(open.poll);
				open.poll = 0;
			}
		}

		/** 取消一次等待:先释放 DOM 侧引用,再落到纯函数算出来的下一个状态。 */
		function cancelOpenCost(reason) {
			const open = state.render.openCost;
			if (open.pending === null && open.observer === null && open.raf === 0 && open.timer === 0 && open.poll === 0) return false;
			openCostRelease(open);
			state.render.openCost = openCostAbandon(open, reason);
			return true;
		}

		/** 结算成一条样本。 */
		function finishOpenCost(now, chars) {
			const open = state.render.openCost;
			const pending = open.pending;
			if (pending === null) return;
			openCostRelease(open);
			const sample = {
				ms: round1(Math.max(0, now - pending.t0)),
				chars: Math.max(0, Math.round(chars)),
				warm: pending.warm === true,
				at: new Date().toISOString(),
			};
			openCostPush(open.ring, sample, OPEN_RING_MAX);
			open.last = sample;
			open.pending = null;
			open.completed = (typeof open.completed === 'number' ? open.completed : 0) + 1;
			bump();   // 主界面那一行要跟着变
		}

		/** 会话行节点:优先用点击时那一个;React 换了节点就按 data-row-key 重新找(列表很短)。 */
		function openRowNode(pending) {
			const row = pending.row;
			if (row !== null && row !== undefined && row.isConnected !== false) return row;
			const rows = document.querySelectorAll(OPEN_ROW_SELECTOR);
			for (const node of rows) {
				if (typeof node.getAttribute === 'function' && node.getAttribute('data-row-key') === pending.rowKey) {
					pending.row = node;
					return node;
				}
			}
			pending.row = null;
			return null;
		}

		/** 观察器回调:只做"要不要再看一眼",真正的判定全在 openCostTick 里(每帧最多一次)。 */
		function openCostMutations(records) {
			const pending = state.render.openCost.pending;
			if (pending === null) return;
			// 已经拿到正文节点:变更只可能改"行选中 / 字符数",合并到下一帧算,不再逐条扫。
			if (pending.content !== null) {
				scheduleOpenCheck();
				return;
			}
			for (const record of records) {
				if (record.type === 'attributes' || record.type === 'characterData') {
					scheduleOpenCheck();
					return;
				}
				if (record.type !== 'childList') continue;
				for (const node of record.addedNodes) {
					if (node === null || typeof node !== 'object' || node.nodeType !== 1) continue;
					const found = openContentWithin(node, pending.sessionId);
					if (found !== null) {
						pending.content = found;
						scheduleOpenCheck();
						return;
					}
				}
			}
		}

		/** 合并一次检查到下一帧(一帧里来一百批 DOM 变更也只算一次)。 */
		function scheduleOpenCheck() {
			const open = state.render.openCost;
			if (open.pending === null || open.raf !== 0) return;
			open.raf = natives.requestAnimationFrame(openCostTick);
		}

		/**
		 * 检查那一拍。顺序是**便宜的在前**:
		 *   ① 节点在不在(缓存引用,断开才重新找);② 行选中没有(一次属性读);
		 *   ③ 只有 ①② 都成立才读正文字符数 —— 每 OPEN_PROBE_MS 最多一次,且补一次定时补读
		 *      (页可能已经静止,等不到下一次 DOM 变更)。
		 */
		function openCostTick() {
			const open = state.render.openCost;
			open.raf = 0;
			const pending = open.pending;
			if (pending === null) return;
			const now = performance.now();
			if (pending.content === null || pending.content.isConnected === false) {
				if (now - pending.scannedAt >= OPEN_SCAN_MS) {
					pending.content = openContentNode(pending.sessionId);
					pending.scannedAt = now;
				}
			}
			const present = pending.content !== null && pending.content.isConnected !== false;
			const row = openRowNode(pending);
			const selected = sessionRowSelected(row);
			if (present === true && selected === true) {
				const since = now - pending.probedAt;
				if (since >= OPEN_PROBE_MS) {
					pending.chars = openContentChars(pending.content);
					pending.probedAt = now;
				} else if (pending.probeTimer === 0) {
					// 这一拍刚读过不久:排一次补读,别指望页面上恰好还有下一次 DOM 变更
					pending.probeTimer = natives.setTimeout(() => {
						pending.probeTimer = 0;
						scheduleOpenCheck();
					}, OPEN_PROBE_MS - since);
				}
			}
			const verdict = openCostVerdict(
				{ present, selected, chars: pending.chars, elapsedMs: now - pending.t0 },
				{ minChars: OPEN_MIN_CHARS, timeoutMs: OPEN_TIMEOUT_MS },
			);
			if (verdict === 'done') finishOpenCost(now, pending.chars);
			else if (verdict === 'timeout') cancelOpenCost('timeout');
		}

		/** 开始等一次打开 / 切换。调用方保证:行不是已选中的、id 拿得到。 */
		function startOpenCost(row, sessionId) {
			const open = state.render.openCost;
			const now = performance.now();
			// 点击那一瞬就查一次:命中 ⇒ 目标会话的正文节点已经在 DOM 里(这是**切换**,不是首次打开)
			const content = openContentNode(sessionId);
			open.pending = {
				sessionId,
				rowKey: `${SESSION_ROW_PREFIX}${sessionId}`,
				row,
				content,
				warm: content !== null,
				t0: now,
				probedAt: 0,
				scannedAt: now,
				chars: 0,
				probeTimer: 0,
			};
			open.seq = (typeof open.seq === 'number' ? open.seq : 0) + 1;
			open.observer = null;
			open.poll = 0;
			if (typeof W.MutationObserver === 'function') {
				const observer = new W.MutationObserver(openCostMutations);
				// 只要四类事实:新增子树(正文挂进来)/ 文本变化(正文长出来)/
				// aria-selected 变化(行切换)/ 其余属性不看(attributeFilter 收窄)。
				observer.observe(document.documentElement, {
					childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['aria-selected'],
				});
				open.observer = observer;
			} else {
				open.poll = natives.setInterval(scheduleOpenCheck, OPEN_POLL_MS);
			}
			// 超时是兜底而不是常规终点:rAF 在后台标签页会被挂起,但定时器不会
			open.timer = natives.setTimeout(() => cancelOpenCost('timeout'), OPEN_TIMEOUT_MS);
			scheduleOpenCheck();
		}

		/**
		 * capture 阶段的 click —— 起点只有这一处。**任何**一次会话行点击都先作废上一条等待
		 * (含点到已选中的行:那是用户放弃了原来那次);然后再决定要不要开新的。
		 */
		function onSessionRowClick(event) {
			if (state.render.on === false) return;
			const row = sessionRowOf(event === null || typeof event !== 'object' ? null : event.target);
			if (row === null) return;
			cancelOpenCost('superseded');
			if (sessionRowSelected(row)) return;
			const id = sessionRowId(row);
			if (id === null) return;
			startOpenCost(row, id);
		}

		/** 挂 capture click(只能在 start 之后挂:关着 HUD 时不该有任何监听)。 */
		function startOpenCostWatch() {
			if (state.render.openCost.listening === true) return;
			document.addEventListener('click', onSessionRowClick, true);
			state.render.openCost.listening = true;
		}

		/** 卸监听 + 取消在等的那一次(observer 必须一起断:否则关掉 HUD 还在观察整棵树)。 */
		function stopOpenCostWatch() {
			cancelOpenCost('stopped');
			if (state.render.openCost.listening === true) {
				document.removeEventListener('click', onSessionRowClick, true);
				state.render.openCost.listening = false;
			}
		}

		/**
		 * 控制台读数(`__perfHud.openCost()`):当前 ring + 聚合 + 正在等的那一次。
		 * 只给"等了多少毫秒 / 选中没有 / 字符数",**不给会话 id / 标题** —— 与进包的口径一致。
		 */
		function openCostStatus() {
			const open = state.render.openCost;
			const stats = openCostStats(open.ring);
			const pending = open.pending;
			return {
				ring: open.ring.map((row) => ({ ...row })),
				n: stats.n, p50: stats.p50, p95: stats.p95,
				last: open.last === null ? null : { ...open.last },
				pending: pending === null ? null : {
					elapsedMs: round1(performance.now() - pending.t0),
					warm: pending.warm === true,
					chars: pending.chars,
					selected: sessionRowSelected(openRowNode(pending)),
				},
				completed: open.completed,
				canceled: open.canceled,
				canceledLast: open.canceledLast,
				listening: open.listening === true,
			};
		}

		function round1(value) {
			return Math.round(value * 10) / 10;
		}

		/**
		 * 懒加载控制台工具分片。只有 `__perfHud.experiment()` 会走到这里 —— 不跑实验就
		 * 永远不下载 `client.tools.js`,也不占主文件。失败记进 `state.ui.errors` 并原样抛回,
		 * 让控制台看到原因,不静默变成"实验没反应"。
		 */
		function loadTools() {
			if (toolsApi !== null) return Promise.resolve(toolsApi);
			if (toolsLoading === null) {
				toolsLoading = require.async('./client.tools.js').then((module) => {
					toolsApi = module.createToolsApi({
						state, experiment, translate, PKG, bundleOp, measureWindow, sleep,
						pickExperimentCandidates, experimentDelta, noiseFloor, significance, natives,
						STEP_MS, BRACKET_MS, EXPERIMENT_IDLE_WAIT_MS, EXPERIMENT_LOAD_BURN_MS,
						EXPERIMENT_LOAD_PERIOD_MS, IDLE_GAP_MS,
					});
					return toolsApi;
				}, (error) => {
					toolsLoading = null;
					state.ui.errors.push({ at: Date.now(), where: 'tools-chunk', message: String(error) });
					throw error;
				});
			}
			return toolsLoading;
		}

		/** 中止实验:分片没加载过 ⇒ 没有在跑的实验,直接返回 false。 */
		function abortExperiment() {
			return toolsApi === null ? false : toolsApi.abortExperiment();
		}

		// 挂到 window:便于控制台/自动化取数,导出的 JSON 与 __perfHud.snapshot() 同源。
		W.__perfHud = {
			get enabled() { return state.render.on; },
			snapshot,
			export: exportJson,
			table: pluginTable,
			ring,
			longTasks: state.render.longTasks,
			// 守夜层(见 §G):watch 给状态,incidents 给摘要(按严重度降序,索引 0 最差),
			// incident(id 或索引)给完整事件包,capture 手动标记"刚刚卡了一下"。
			watch: watchStatus,
			/** 发生频次(跨刷新的时间桶):tally(ms?) 给窗口内的检测到 / 已保存 / 丢失三个数。 */
			tally: (ms) => tallyWindow(ms, Date.now()),
			tallyOfDay,
			/** 插件在 localStorage 里的占用(事故 / sourcemap 缓存 / 其余),只读。 */
			storage: storageReport,
			tallyTitle,
			clearTally,
			/** 30 天趋势(跨刷新的日聚合):history() 给最近 30 个日历日的行与口径。 */
			history: (atMs) => historyReport(atMs),
			historyOfDay: (dayKey) => historyCells().find((cell) => cell.day === dayKey) ?? null,
			clearHistory,
			incidents: () => state.watch.incidents.map((row) => ({
				id: row.id, severity: row.severity, cause: row.cause, at: row.at, note: row.note, kept: row.kept, summary: row.summary,
			})),
			incident: pickIncident,   // 数字 = 下标(0 最差)/ id / 'latest' = 时刻最新
			capture: captureNow,
			/** 外壳脚本 → 源码位置(要先用同一版本源码构建出 .map 放到 assets 下)。 */
			shellSource: ensureShellSource,
			/** 事故包:report(id) 拿对象(不下载),exportIncident(id) 触发下载。 */
			report: incidentReport,
			exportIncident,
			/** 能力矩阵:哪一层采到了、哪一层没有、为什么、属于哪一档出处。 */
			capabilities,
			/** 可能原因(候选假设):面板与诊断包读同一份,所以两边不会各说各话。 */
			causes: (id) => causeCandidates(pickIncident(id ?? 'latest')),
			/** 诊断包:pack(id) 拿对象、preview(id) 只看清单、exportPack(id) 下载一个 zip;zip(id) 给 base64 字节(验收用)。 */
			zip: (id, options) => {
				const pack = buildPack(id, options ?? { dropFreeText: true });
				return pack === null ? null : zipBase64(zipStore(pack.files));
			},
			pack: buildPack,
			preview: (id, options) => packPreview(id, options),
			exportPack,
			/** 只清事故,不动别的读数 —— 与 clear() 分开,免得手滑丢掉等了很久的证据。 */
			clearIncidents: clearIncidentsNow,
			clear() {
				// 注意:守夜层留存的事故**不在这里清** —— 那是等了很久才抓到的东西,
				// 清读数的手滑不该把它带走。要清用 clearIncidents()。
				// 30 天趋势(history)与发生频次(tally)同理:它们是跨会话的事实,要清得显式调
				// clearHistory() / clearTally()。
				ring.length = 0;
				// ⚠️ 帧环(`watch.loaf`)也是**读数**,原来漏了它 —— 于是 `clear()` 之后翻帧清单
				// 与「窗口:… 跨 …」纹丝不动("我清了怎么还是跨 3 分"的根因)。顺带把翻帧选择也退回自动。
				state.watch.loaf.length = 0;
				state.watch.pickT = null;
				state.render.longTasks.length = 0;
				state.render.plugins.clear();
				state.render.domWrites.clear();
				state.render.mutations = 0;
				state.render.ltTotal = 0;
				state.render.ltBlamed = 0;
				state.render.ltNames.clear();
				state.render.ltLegs = { fiber: 0, subtree: 0, dom: 0, owner: 0, none: 0 };
				state.render.recent.length = 0;
				recentWrites.length = 0;
				state.render.lastTick = 0;
				state.render.dom.series.length = 0;
				state.render.heapSeries.length = 0;
				for (const entry of state.render.targets.values()) entry.series.length = 0;
				dirty = true;
				flush(true);
				bump();
			},
			enable() { setEnabled(true); },
			disable() { setEnabled(false); },
			get precise() { return state.render.precise; },
			setPrecise(on) { setPrecise(on === true); },
			mark: addMark,
			/** 场景标记列表(只读):面板上「标记刚才」写进去的那一串。 */
			marks: () => state.ui.marks,
			experiment: (...args) => loadTools().then((tools) => tools.runExperiment(...args)),
			abortExperiment,
			baselines: () => ({ idle: state.watch.idleBaseline, experiment: experiment.baseline }),
			/**
			 * 渲染型卡顿自测:`await __perfHud.stress(nodes?, burnMs?)` 拿可读结果
			 * (`legs.longtask` / `legs.fiber` / `legs.dom` 各自测到什么 + 一句 `text`);
			 * 结果同时落在 `state.ui.stress` 里,面板「工具箱」那一行读同一份。
			 */
			stress: stressSelfTest,
			host: () => state.host.snapshot,
			hostEvents(on) {
				if (on === false) {
					state.host.hostWatchOff = true;
					hostOp({ op: 'watchEvents', enable: false }).catch(() => {});
					return;
				}
				state.host.hostWatchOff = false;
				state.host.hostWatchAsked = false;
				return requestHostEventWatch();
			},
			/**
			 * 宿主进程的 CPU 采样(按需):cpuProfile(seconds) 采一段并返回最终状态;
			 * hostCpuProfile() 只看状态(不含 profile 本体);downloadHostCpuProfile() 存 .cpuprofile。
			 * 它是**宿主进程**的采样,不是页面开销 —— 与 __perfHud.snapshot() 的帧数据不能相加。
			 */
			cpuProfile: startHostCpuProfile,
			hostCpuProfile: hostCpuProfileState,
			downloadHostCpuProfile,
			// 武装窗口(方向 4 + 方向 2 的按需版):arm(seconds?) 开一次窗口并返回回执,
			// armed() 看状态,disarm() 立刻还原。面板上那个「武装 60 秒」按的是同一条路。
			arm: (seconds) => armNow(seconds),
			armed: armedStatus,
			disarm: () => disarmArmed('manual'),
			/**
			 * 现场「打开 / 切换会话」耗时(方向 3):openCost() 给 ring(最近 20 次)+ 聚合
			 * (n / p50 / p95)+ 正在等的那一次的进度。**不含会话 id / 标题**。
			 * 口径:单次读数是粗参照,跨运行中位抖动 ±20~70ms —— 别拿单次差异当回归证据。
			 */
			openCost: openCostStatus,
			/**
			 * 后台宿主采样(方向 2,默认关):`ambient()` 看状态(开关 / 宿主回执 / 取回了几段),
			 * `ambientOn()` / `ambientOff()` 切开关。它是**宿主进程**的采样,不是页面开销;
			 * 与手动 `cpuProfile()` / `arm()` 共用同一台 profiler 的单飞,后台优先级最低。
			 */
			ambient: ambientStatus,
			ambientOn: () => { setAmbient(true); return ambientStatus(); },
			ambientOff: () => { setAmbient(false); return ambientStatus(); },
			link: () => state.host.link,
			verification,
		};

		/** ◀ ▶:在按 blocking 降序的清单里走一步(到头就停住)。 */
		function pickStep(delta) {
			const ranks = pickList().rows;
			if (ranks.length === 0) return;
			const current = pickedLoaf();
			const at = current === null ? -1 : ranks.findIndex((row) => row.t === current.t);
			const next = Math.min(ranks.length - 1, Math.max(0, (at === -1 ? 0 : at) + delta));
			state.watch.pickT = ranks[next].t;
			dirty = true;
			bump();
		}

		/** 回到自动(跟着最差那条走)。 */
		function pickAuto() {
			state.watch.pickT = null;
			dirty = true;
			bump();
		}

		// 面板上的 60 秒帧条:一格一秒。导出件那条 ASCII 条带是按事故窗口分格,这里按整秒 ——
		// "一格 = 那一段里最差的一帧"这个读法一致,阈值也逐条对应,所以两处能对着看。
		const SPARK_SECONDS = 60;
		const SPARK_HEIGHT = 18;
		const SPARK_REPLAY_HEIGHT = 24;   // 事故回放条的高度(窗口短,细节看得清一点)
		const SPARK_MAX_MS = 200;    // 画满高度的帧间隔(再高也只是画满)

		/**
		 * 事故**窗口**的脚本聚合(整份事故包里的脚本累计)。按事故 id 缓存 —— 每 tick 重算
		 * 几百条脚本会让面板自己变成新的开销(与实时窗口聚合同一个理由)。
		 */
		const incidentTallyCache = { id: null, value: null };
		/**
		 * 窗口聚合(最近 WATCH_LOAF_MAX 条 LoAF):按窗口指纹缓存 —— 每 tick 重算
		 * 200×12 条脚本,会让面板自己变成新的开销。
		 */
		const scriptTallyCache = { stamp: null, value: null };
		/**
		 * 60 秒帧条本体(铺满一行的 SVG,只用 theme token)。
		 * 每格:title 给墙钟时间与这一秒最差帧;**能导航过去的格子才可点**(见 sparkPickMap)。
		 */
		/** 帧条(实时 60 秒 / 事故回放)共用的一组 token:两处必须同一套颜色,否则同一档观感不一致。 */
		const SPARK_COLORS = {
			bad: 'var(--dsw-alias-state-error-primary)',
			warn: 'var(--dsw-alias-state-warn-primary)',
			ok: 'var(--dsw-alias-label-secondary)',
			gap: 'var(--dsw-alias-border-l2)',
		};

		/**
		 * 面板位置落盘:有自定义位置就写 `{ v: 1, left|right, bottom }`,回到默认位置就把键删掉 ——
		 * "没有键"必须等价于"停在右下角",否则恢复逻辑要分三种情况。
		 * 水平只存**贴得近的那一边**(见 hudPosMake):胶囊贴到最右时存 right,打开成面板右边缘不动。
		 * 宽度**不进这个键**:收起态宽度由内容决定,存下来的旧宽度只会让夹紧算错(见 hudPosClamp)。
		 */
		function saveHudPos() {
			try {
				if (state.ui.pos === null) localStorage.removeItem(LS_POS);
				else if (Number.isFinite(state.ui.pos.left)) localStorage.setItem(LS_POS, JSON.stringify({ v: 1, left: state.ui.pos.left, bottom: state.ui.pos.bottom }));
				else localStorage.setItem(LS_POS, JSON.stringify({ v: 1, right: state.ui.pos.right, bottom: state.ui.pos.bottom }));
			} catch (error) { /* 记不住就本次会话有效 */ }
		}

		/** 恢复位置:解析宽容 + 按当前视口夹一次(换过屏幕 / 改过窗口大小之后旧的坐标可能整个在外面)。 */
		function restoreHudPos() {
			let saved = null;
			try { saved = hudPosParse(localStorage.getItem(LS_POS)); } catch (error) { saved = null; }
			state.ui.pos = saved === null ? null : hudPosClamp(saved,
				{ w: panelWidthFor(W.innerWidth) },
				{ w: W.innerWidth, h: W.innerHeight },
				state.ui.collapsed ? HUD_POS_PILL_ROOM : HUD_POS_MIN_ROOM);
		}

		/** 折叠选择落盘(尽力而为:记不住就本次会话有效)。 */
		function saveGroups() {
			try { localStorage.setItem(LS_GROUPS, JSON.stringify(state.ui.groups)); } catch (error) { /* 记不住就本次会话有效 */ }
		}

		/** 折叠/展开一个分组,并把选择记住。 */
		function toggleGroup(key) {
			if (Object.hasOwn(state.ui.groups, key) === false) return;
			state.ui.groups[key] = state.ui.groups[key] !== true;
			saveGroups();
			bump();
		}

		/**
		 * 「全部折叠」:把取证/工具那几个组收起来,回到首屏。
		 * 与「恢复默认布局」的区别:它**不动**用户的两个上下文选择(翻帧钉住、事故选中)。
		 */
		function collapseAll() {
			for (const key of Object.keys(state.ui.groups)) state.ui.groups[key] = false;
			saveGroups();
			bump();
		}

		/**
		 * 「恢复默认布局」:回到干净的首屏 —— 组全收起(这是默认值),翻帧回自动,事故选中回自动。
		 * 面板可能被记成"全部展开"(展开状态是落盘的),这一条就是把它拉回来的一键。
		 */
		function resetLayout() {
			for (const key of Object.keys(state.ui.groups)) state.ui.groups[key] = false;
			state.watch.pickT = null;
			state.watch.selId = null;
			state.watch.scope = 'worst';
			// 诊断上下文也是"布局/上下文"的一部分:回到默认=回到实时那一支、历史帧退回自动
			state.watch.mode = 'live';
			state.watch.frameT = null;
			state.watch.onlyBad = false;
			// 两个"一次性说明"也清掉:布局都回到默认了,还挂着一句"帧环里没有…"只会让人以为又出错了
			state.ui.copyNote = null;
			state.ui.pickNote = null;
			// 位置也是布局的一部分:拖过之后回到右下角(键一起删掉,否则刷新又"复活")
			state.ui.pos = null;
			saveHudPos();
			saveGroups();
			saveWatchUI();
			bump();
		}

		/**
		 * 一个可折叠分组:收起时头部**必须**带一句话摘要 —— 收起不等于丢信息,
		 * 而是把"过程/取证"这类不常看的行换成一行结论。
		 *
		 * ⚠️ **children 是"先求值再传参"的**:以前写成 `...children` 时,组折叠着,调用方那一串
		 * IIFE(脚本按包 / 交叉表 / 帧条)照样每个渲染 tick 跑一遍 —— 「取证明细」里最贵的那几块
		 * 全是"算了但不显示"。所以现在支持传**一个函数**:折叠时连函数体都不进(见 AGENTS §5
		 * 关于"折叠组默认不做昂贵分析,由 group() 的 thunk 保证"那条)。
		 */
		function group(key, label, summary, ...children) {
			const isOpen = state.ui.groups[key] === true;
			// 惰性:唯一一个 child 且是函数 → 只有展开那一刻才调用它拿子节点
			const build = children.length === 1 && typeof children[0] === 'function' ? children[0] : null;
			return h('div', { style: S.sep },
				h('div', {
					style: { ...S.row, cursor: 'pointer' },
					title: isOpen ? translate('collapse') : translate('expand'),
					onClick: () => toggleGroup(key),
				},
					h('span', { style: S.label }, `${isOpen ? '▾' : '▸'} ${label}`),
					h('span', { style: S.num }, summary)),
				isOpen ? h('div', null, build === null ? children : build()) : null);
		}

		/** 精确归因开关:开启时立刻把已经见过的多包 URL 排队解析。 */
		function setPrecise(on) {
			state.render.precise = on === true;
			try { localStorage.setItem(LS_PRECISE, state.render.precise ? '1' : '0'); } catch (error) { /* 记不住就本次会话有效 */ }
			if (state.render.precise) primeBundleMaps();
			dirty = true;
			// 精确归因开关本身会改变"定名"的结果,窗口聚合的缓存要跟着失效(markResolved 的说明)
			markResolved();
			bump();
		}

		// ───────────────────────────────── 文案 ─────────────────────────────────
		// 词典在 client.i18n.js 分片里(纯数据);`translate` 保持晚绑定,注册后再指向真实现。
		let DICT = null;
		let translate = (key) => key;
		function loadI18n() {
			if (DICT !== null) return Promise.resolve(DICT);
			if (i18nPromise === null) {
				i18nPromise = require.async('./client.i18n.js').then((module) => {
					DICT = module.DICT;
					translate = fallback;
					return DICT;
				}, (error) => {
					i18nPromise = null;
					state.ui.errors.push({ at: Date.now(), where: 'i18n-chunk', message: String(error) });
					throw error;
				});
			}
			return i18nPromise;
		}
		let i18nPromise = null;
		/**
		 * 内置兜底:语言**跟文档走**。
		 *
		 * locale 服务不在(或接口变了)时用它。以前这里写死中文 —— 英文用户看到中文是 bug;
		 * 但简单反转(`DICT.en[key] ?? key`)同样错:中文用户会看到英文串。所以先看文档语言
		 * (`document.documentElement.lang`,取不到再退 `navigator.language`),是中文就用中文那本,
		 * 其余(含认不出来)用英文那本;两本字典**键集合由断言钉住一致**(见 tests/logic.mjs),
		 * 所以"取不到"只可能是语言认不出来,不是某本字典缺键。
		 */
		function docLang() {
			const html = document.documentElement;
			if (html !== null && html !== undefined && typeof html.lang === 'string' && html.lang !== '') return html.lang.toLowerCase();
			return typeof navigator === 'object' && navigator !== null && typeof navigator.language === 'string'
				? navigator.language.toLowerCase()
				: '';
		}

		function fallback(key) {
			if (docLang().startsWith('zh')) return DICT.zh[key] ?? DICT.en[key] ?? key;
			return DICT.en[key] ?? key;
		}

		// ─────────────────────────────── 面板(React) ───────────────────────────────
		// 面板排版:文案走 UI 字体、数字走等宽字体;关键字加粗,数值一律 600+ 权重;
		// 分割线用更实的 border-l2(原来的 l1 太淡);所有文字都允许换行,不做省略号截断。
		const UI_FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
		const MONO_FONT = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

		// 面板宽度**只有一个来源**(展开态与错误降级态都用它 —— 以前是 396 / 380 两个字面量),
		// 而且**随视口收**:真宽度走 `panelWidthFor(innerWidth)`(手机上 396 会溢出去)。
		const PANEL_WIDTH = 396;
		// 窄屏分界(< 这个宽度药丸转紧凑档、丢掉「检测 N 次」):整条读数实测要 ~425px,
		// 加两边各 12 的边距 → 放不下就得让一格。
		const PILL_COMPACT_BELOW = 480;
		// 面板再窄也得放得下标题与两个按钮。
		const MIN_PANEL_WIDTH = 240;
		// 拖动之后的位置:边距与默认停靠一致(12),另两个数是"拖到哪儿都还留得下的读数空间"。
		// 与 PANEL_WIDTH 同一条规矩:尺寸只有一个来源,渲染层与离线断言都从这些常量算。
		const HUD_POS_MARGIN = 12;
		const HUD_POS_MIN_ROOM = 220;     // 展开态:竖直至少留这么高,否则只剩标题栏
		const HUD_POS_PILL_ROOM = 48;     // 收起态:一行的高度

		const S = {
			root: (open, width) => ({
				position: 'fixed', right: 12, bottom: 12, zIndex: 60, pointerEvents: 'auto',
				// 整数 px + 整数权重:11.5px / 650 这种分数值在 125%~150% 显示缩放下会被
				// 浏览器合成加粗并重新栅格化,观感发糊 —— "糊糊的"最常见的来源。
				font: `13px/1.5 ${UI_FONT}`,
				background: 'var(--dsw-alias-bg-overlay)', color: 'var(--dsw-alias-label-primary)',
				border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 12,
				boxShadow: '0 10px 30px rgba(0,0,0,.28)', boxSizing: 'border-box',
				...(open
					? {
						width, maxHeight: '82vh', padding: '10px 12px',
						// **头部常驻**:面板自己**不滚**,只有正文那一块滚(见 S.scroll)。以前
						// `overflowY: auto` 挂在根节点上,滚轮滚走的是整块 —— 卡顿详情展开
						// 「技术细节」之后必然要滚,于是「收起 / 关闭」跟着标题栏一起滚没了。
						display: 'flex', flexDirection: 'column', overflow: 'hidden',
					}
					// 收起态/已关态**不设宽度**:内容多宽就多宽(chip 才是它该有的样子),
					// 只封顶 —— 药丸那一长条读数在宽屏上会比展开态还宽(实测 425),窄屏上不能溢出去。
					// ⚠️ 封顶值不能是展开态宽度:那样药丸会被挤成省略号(品牌名先让位,实测变成「性能 H…」)。
					: { maxWidth: Math.max(width, 460), padding: '6px 10px' }),
			}),
			// 正文滚动区:展开态唯一的滚动容器(`minHeight: 0` 是 flex 子项能滚起来的前提)。
			scroll: { flex: '1 1 auto', minHeight: 0, overflowY: 'auto', overflowX: 'hidden' },
			// ⚠️ **头部一行永不换行**(以前是 flexWrap: 'wrap'):那一行里每个元素都是 `flex: 0 0 auto`
			// (见下面 label / btn 那两条"不收缩"规则),一旦总宽超了就按 DOM 顺序把**尾部的控件整组**
			// 丢到第二行、还左对齐 —— 看上去像下面那一块的按钮。现在分成显式两组:左组可压缩
			// (标题 ellipsis 先让位),右组是不可让步的控件。分组也不再靠某个元素上的 margin-left:auto
			// (那个技巧只在它所在的那一行生效,一换行就散)。
			head: { display: 'flex', alignItems: 'center', gap: 6 },
			// 标题栏可拖动(拖动逻辑在 client.ui.js 的 startDrag):grab 光标 + 关闭文本选择,
			// touchAction 让触摸拖动不被页面滚动吃掉。按钮自己的 cursor:pointer 会盖掉 grab。
			drag: { cursor: 'grab', userSelect: 'none', touchAction: 'none' },
			headLeft: { display: 'flex', alignItems: 'center', gap: 6, flex: '1 1 auto', minWidth: 0, overflow: 'hidden' },
			headRight: { display: 'flex', alignItems: 'center', gap: 6, flex: '0 0 auto' },
			// 工具条的按钮比正文里的按钮窄一点(padding 8→6):这一行是不可换行的,省下的 4px × 3
			// 就是"标题还能不能完整显示"的差价(实测:不收紧时 zh 详情页差 14px,标题被裁到 48px)
			headBtn: { padding: '2px 6px' },
			// 标题栏的图标按钮:24×24、无边框 —— 文字按钮(设置/收起/关闭)在窄屏上就是"标题被裁"
			// 的来源;图标 + 悬停 tooltip 把这一行的宽度还给标题与读数。
			iconBtn: {
				width: 24, height: 24, padding: 0, display: 'grid', placeItems: 'center',
				background: 'transparent', border: '0', borderRadius: 6, cursor: 'pointer',
				color: 'var(--dsw-alias-label-secondary)', flex: '0 0 auto',
			},
			// 标题是这一行里唯一可以让步的元素:窄了出省略号,而不是把控件挤到第二行。
			brand: { fontWeight: 700, fontSize: 14, color: 'var(--dsw-alias-label-primary)', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
			row: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12, marginTop: 4 },
			// 标签不换行、不收缩(原来 flex:1 1 auto 会被长数值挤成一字一行);
			// 数值占满剩余宽度、右对齐、必要时在自己那一列换行。
			label: { color: 'var(--dsw-alias-label-secondary)', fontWeight: 700, flex: '0 0 auto', whiteSpace: 'nowrap', lineHeight: 1.5 },
			num: { fontFamily: MONO_FONT, fontWeight: 700, fontVariantNumeric: 'tabular-nums', flex: '1 1 auto', textAlign: 'right', whiteSpace: 'normal', overflowWrap: 'break-word', lineHeight: 1.5 },
			btn: {
				font: 'inherit', color: 'var(--dsw-alias-label-primary)', background: 'transparent',
				border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 7, padding: '2px 8px', cursor: 'pointer', flex: '0 0 auto',
			},
			sub: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12, marginTop: 3, lineHeight: 1.5, whiteSpace: 'normal', overflowWrap: 'break-word' },
			// 长文本不要塞进"标签左 / 数值右"的 flex 行:右对齐 + 换行会参差得像段落(实测被吐槽过)。
			// 块式:标签独占一行,值左对齐换行;pre-line 让 \n 成为受控断行。
			block: { display: 'block', marginTop: 2 },
			blockLabel: { color: 'var(--dsw-alias-label-secondary)', fontWeight: 700 },
			blockValue: { marginTop: 2, whiteSpace: 'pre-line', lineHeight: 1.5, overflowWrap: 'break-word', fontVariantNumeric: 'tabular-nums' },
			sep: { marginTop: 8, paddingTop: 8, borderTop: '1px solid var(--dsw-alias-border-l2)' },
			// 上下文标题栏(实时 / 历史事故):标题 + 核心耗时 + 右侧动作。它下面压一条低对比度分隔线,
			// 让"我现在看的是哪一支"从第一行就能读出来。
			ctxBar: {
				display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap',
				marginTop: 2, paddingBottom: 5, borderBottom: '1px solid var(--dsw-alias-border-l2)',
			},
			ctxTitle: { color: 'var(--dsw-alias-label-secondary)', fontWeight: 400, fontSize: 11, minWidth: 0, overflowWrap: 'break-word' },
			// 核心耗时:18px / 600 等宽数字(选中的那一帧的耗时,panel 上最大的那个数)
			hero: { fontFamily: MONO_FONT, fontWeight: 600, fontSize: 18, fontVariantNumeric: 'tabular-nums', lineHeight: 1.25, color: 'var(--dsw-alias-label-primary)' },
			// 卡片:紧凑、8px 圆角、细边框、次级背景(事故回放这类"自成一块"的内容用它)
			card: {
				marginTop: 8, padding: '8px 8px 6px', border: '1px solid var(--dsw-alias-border-l2)',
				borderRadius: 8, background: 'var(--dsw-alias-bg-layer-2)',
			},
			cardTitle: { color: 'var(--dsw-alias-label-primary)', fontWeight: 700, fontSize: 13, marginBottom: 2 },
			buttons: { display: 'flex', gap: 8, marginTop: 7, flexWrap: 'wrap' },
			// ── 主界面(2026-10-24 改版):大数 + 帧条 + 事故块 + 趋势,眉标全部撤掉 ──
			heroBlock: { marginTop: 10 },
			heroNum: {
				display: 'flex', alignItems: 'baseline', gap: 7, fontFamily: MONO_FONT,
				fontWeight: 600, fontSize: 46, lineHeight: 0.94, letterSpacing: '-0.03em', fontVariantNumeric: 'tabular-nums',
			},
			heroUnit: { fontSize: 11, fontWeight: 600, letterSpacing: '0.08em', color: 'var(--dsw-alias-label-secondary)' },
			heroState: { marginTop: 6, fontSize: 11, color: 'var(--dsw-alias-label-secondary)' },
			// 帧条下面压一条基准线:数据稀疏(刚刷新)时,没有它那几根柱子会像浮在空中的色块。
			stripWrap: { marginTop: 11, borderBottom: '1px solid var(--dsw-alias-border-l2)', paddingBottom: 3 },
			mixGrid: { display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '5px 8px', marginTop: 10 },
			mixCell: { display: 'flex', alignItems: 'baseline', gap: 5, minWidth: 0 },
			mixPct: { fontFamily: MONO_FONT, fontSize: 12, fontWeight: 600, fontVariantNumeric: 'tabular-nums', color: 'var(--dsw-alias-label-primary)' },
			mixLabel: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
			mixEmpty: { marginTop: 10, fontSize: 11, color: 'var(--dsw-alias-label-secondary)' },
			incBlock: { marginTop: 14, borderLeft: '2px solid transparent', paddingLeft: 11, cursor: 'pointer' },
			incMain: { display: 'flex', alignItems: 'baseline', gap: 7 },
			incDur: { fontFamily: MONO_FONT, fontSize: 24, fontWeight: 600, letterSpacing: '-0.02em', fontVariantNumeric: 'tabular-nums', lineHeight: 1.1 },
			incSev: { fontSize: 11, fontWeight: 600 },
			incUnit: { fontSize: 13, fontWeight: 600, marginLeft: 1, color: 'var(--dsw-alias-label-secondary)' },
			incMeta: { marginLeft: 'auto', fontSize: 10, color: 'var(--dsw-alias-label-secondary)', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
			causes: { marginTop: 8, display: 'flex', flexDirection: 'column', gap: 4 },
			cause: { display: 'flex', alignItems: 'baseline', gap: 7, fontSize: 12 },
			causeN: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)', width: 9, flex: '0 0 auto', fontVariantNumeric: 'tabular-nums' },
			causeText: { flex: '1 1 auto', minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
			causeStrength: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)', flex: '0 0 auto' },
			iconBtnSmall: {
				width: 20, height: 20, padding: 0, display: 'grid', placeItems: 'center',
				background: 'transparent', border: 0, borderRadius: 5, cursor: 'pointer',
				color: 'var(--dsw-alias-label-secondary)', flex: '0 0 auto',
			},
			trendRow: { display: 'flex', alignItems: 'center', gap: 9, marginTop: 12, paddingTop: 11, borderTop: '1px solid var(--dsw-alias-border-l2)' },
			trendText: { flex: '1 1 auto', minWidth: 0, fontSize: 12, fontVariantNumeric: 'tabular-nums', lineHeight: 1.5, whiteSpace: 'normal' },
			// 30 天趋势:一行轴标签 + 覆盖量,下面一条铺满的 sparkline(没有数据的天留白,不补 0)
			historyHead: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8, marginTop: 10 },
			historyLabel: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)', flex: '0 0 auto', whiteSpace: 'nowrap' },
			historyMeta: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)', flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' },
			historyStrip: { marginTop: 2, borderBottom: '1px solid var(--dsw-alias-border-l2)', paddingBottom: 2 },
			seg: { display: 'flex', gap: 2, padding: 2, borderRadius: 7, background: 'var(--dsw-alias-bg-layer-2)', flex: '0 0 auto' },
			segItem: { font: 'inherit', fontSize: 11, padding: '2px 8px', borderRadius: 5, border: 0, background: 'transparent', color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer' },
			segOn: { background: 'var(--dsw-alias-bg-overlay)', color: 'var(--dsw-alias-label-primary)', fontWeight: 600 },
			linkRow: { display: 'flex', justifyContent: 'flex-end', marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--dsw-alias-border-l2)' },
			linkBtn: { display: 'inline-flex', alignItems: 'center', gap: 3, border: 0, background: 'transparent', padding: 0, fontSize: 11, color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer' },
			emptyRow: { marginTop: 14, fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
			// 脚本证据的第二行:包内文件:行号(定位结果,不是推断)
			evPlace: {
				fontFamily: MONO_FONT, fontSize: 10, color: 'var(--dsw-alias-label-secondary)',
				whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', marginTop: 1,
			},
			evShare: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)', fontVariantNumeric: 'tabular-nums' },
			fileChip: {
				fontFamily: MONO_FONT, fontSize: 10, color: 'var(--dsw-alias-label-primary)',
				background: 'var(--dsw-alias-bg-layer-2)', borderRadius: 5, padding: '2px 6px',
			},
			// ── 卡顿详情:上下文行 + 主角耗时 + 两个动作 → 一行 ──
			heroRow: { display: 'flex', alignItems: 'baseline', gap: 8, marginTop: 10, flexWrap: 'wrap' },
			heroBig: { fontFamily: MONO_FONT, fontSize: 34, fontWeight: 600, lineHeight: 1, letterSpacing: '-0.02em', fontVariantNumeric: 'tabular-nums', color: 'var(--dsw-alias-label-primary)' },
			heroUnit: { fontFamily: MONO_FONT, fontSize: 13, fontWeight: 600, marginLeft: 1, color: 'var(--dsw-alias-label-secondary)' },
			heroActions: { display: 'flex', gap: 6, marginLeft: 'auto', flexWrap: 'wrap' },
			btnGhost: {
				font: 'inherit', fontSize: 11, color: 'var(--dsw-alias-label-secondary)', background: 'transparent',
				border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 6, padding: '1px 7px', cursor: 'pointer', flex: '0 0 auto',
			},
			metaLine: { marginTop: 8, fontSize: 11, color: 'var(--dsw-alias-label-secondary)', fontVariantNumeric: 'tabular-nums', whiteSpace: 'normal', lineHeight: 1.5 },
			// ── 设置页:一张表(行 = 键 + 值),不是三段文章 ──
			setRow: { display: 'flex', alignItems: 'center', gap: 10, height: 34, marginTop: 6 },
			setKey: { flex: '0 0 auto', fontSize: 11, color: 'var(--dsw-alias-label-secondary)', width: 44 },
			statRow: { display: 'flex', marginTop: 6 },
			statCell: { flex: '1 1 0', minWidth: 0, paddingLeft: 10, borderLeft: '1px solid var(--dsw-alias-border-l2)' },
			statCellFirst: { paddingLeft: 0, borderLeft: 0 },
			statValue: { display: 'block', fontSize: 20, fontWeight: 600, letterSpacing: '-0.02em', fontVariantNumeric: 'tabular-nums', lineHeight: 1.1, fontFamily: MONO_FONT },
			statLabel: { display: 'block', fontSize: 10, color: 'var(--dsw-alias-label-secondary)', marginTop: 3, whiteSpace: 'nowrap' },
			setValue: { flex: '1 1 auto', minWidth: 0, fontSize: 12, fontVariantNumeric: 'tabular-nums', textAlign: 'right', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
			kbd: { fontFamily: MONO_FONT, fontSize: 11, padding: '1px 5px', borderRadius: 4, background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)' },
			// ── 开发者详情的页签行:六个描边按钮 → 五个文字页签 + 一条下划线 ──
			tabs: { display: 'flex', alignItems: 'center', gap: 2, marginTop: 8, borderBottom: '1px solid var(--dsw-alias-border-l2)' },
			tab: {
				font: 'inherit', fontSize: 11, padding: '2px 6px 6px', border: 0, background: 'transparent',
				color: 'var(--dsw-alias-label-secondary)', borderBottom: '2px solid transparent', marginBottom: -1,
				cursor: 'pointer', whiteSpace: 'nowrap', flex: '0 0 auto',
			},
			tabOn: { color: 'var(--dsw-alias-label-primary)', fontWeight: 600, borderBottomColor: 'var(--dsw-alias-label-primary)' },
			deepSwitch: {
				marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 5, font: 'inherit',
				fontSize: 11, color: 'var(--dsw-alias-label-secondary)', background: 'transparent', border: 0,
				cursor: 'pointer', padding: '0 0 4px', flex: '0 0 auto',
			},
			deepDot: { width: 6, height: 6, borderRadius: 3, background: 'var(--dsw-alias-border-l2)', flex: '0 0 auto' },
			deepDotOn: { background: 'var(--dsw-alias-state-warn-primary)' },
			input: { font: 'inherit', color: 'var(--dsw-alias-label-primary)', background: 'transparent', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 7, padding: '2px 8px', flex: 1, minWidth: 0 },
		};

		/** 带符号的数值(Δ 用):非数字就原样转字符串。 */
		const signed = (value) => (typeof value === 'number' ? `${value >= 0 ? '+' : ''}${Math.round(value * 10) / 10}` : String(value));

		/**
		 * 面板自己捕获渲染错误。
		 *
		 * 外壳(dsh-client-ui-renderer 的 SlotErrorBoundary)一看到条目渲染抛错就把该条目
		 * **永久停用**(active:false,面板凭空消失,只能刷新页面)。实测点「自测」中过一次。
		 * 所以条目内部必须自带边界:出错降级成一块小面板,并把错误写进导出件 ——
		 * 否则连错误原文都拿不到。
		 */
		function recordError(error, info) {
			state.ui.errors.push({
				t: Date.now(),
				iso: new Date().toISOString(),
				name: error instanceof Error ? error.name : 'Error',
				message: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error && typeof error.stack === 'string' ? error.stack.split('\n').slice(0, 4).join(' | ').slice(0, 600) : '',
				where: typeof info?.componentStack === 'string' ? info.componentStack.split('\n').slice(1, 4).join(' | ').trim().slice(0, 300) : '',
			});
			if (state.ui.errors.length > 5) state.ui.errors.shift();
			dirty = true;
			flush(true);
		}

		class HudBoundary extends React.Component {
			constructor(props) {
				super(props);
				this.state = { error: null };
			}

			static getDerivedStateFromError(error) {
				return { error: error instanceof Error ? error : new Error(String(error)) };
			}

			componentDidCatch(error, info) {
				recordError(error, info);
			}

			render() {
				if (this.state.error === null) return this.props.children;
				return this.props.renderError(this.state.error, () => this.setState({ error: null }));
			}
		}

		/** 出错时的降级面板:错误摊在明面上,而且仍然能导出。 */
		function renderErrorView(error, retry) {
			const message = error instanceof Error ? error.message : String(error);
			return h('div', {
				ref: (element) => { state.ui.root = element; },
				id: ROOT_ID,
				style: S.root(true, panelWidthFor(W.innerWidth)),
			},
				h('div', { style: S.head },
					h('span', { style: S.brand }, translate('title')),
					h('span', { style: { ...S.label, color: 'var(--dsw-alias-state-error-primary)' }, title: translate('renderErrorHint') }, translate('renderError'))),
				h('div', { style: { ...S.sub, color: 'var(--dsw-alias-label-primary)' } }, `${error instanceof Error ? error.name : 'Error'}: ${message}`.slice(0, 500)),
				h('div', { style: S.buttons },
					h('button', { type: 'button', style: S.btn, onClick: retry }, translate('retry')),
					h('button', { type: 'button', style: S.btn, onClick: exportJson }, translate('exportJson'))));
		}

		/** 折叠组的标题:历史事故上下文里带上事故 id —— 折叠着也能看出正在看哪一条。 */
		/** 只清事故(证据),**不动计数桶**:清掉的是证据,不是事实。要清频次用 clearTally()。 */
		function clearIncidentsNow() {
			const watch = state.watch;
			watch.incidents.length = 0;
			watch.captured = 0;
			watch.coalesced = 0;
			watch.dropped = 0;
			watch.restored = 0;
			watch.trimmedByBytes = 0;
			watch.deduped = 0;
			// 回执指向的那条事故被清了:再留着"已记为 i42(清单第 3 条)"就是指着空气。
			state.ui.captureReceipt = null;
			saveIncidents();   // 落盘的那份也要清掉,否则刷新又"复活"
			bump();
			return true;
		}

		// ───────────────────── 视图模型(方案 1:整屏切换,不是把摘要贴在旧面板顶上)─────────────────────
		/**
		 * 四个视图,一次只渲染一个:`main` 回答问题 / `incident` 看一条事故 / `dev` 技术数据 /
		 * `settings` 设置与隐私。落盘只存"在看哪个视图"(`LS_VIEW`),不存任何读数 ——
		 * 所以刷新之后视图回来了,数据该是什么还是什么。
		 * `dev` 内部再分标签页:标签页**按现有分组照实映射**(不硬套概念图的名字):
		 * 帧与归因 / DOM 与堆 / 宿主与链路 / 工具箱 / 原始数据 —— 一个能力都没删,只是从
		 * "一屏铺开 + 五个折叠组"变成"选一个标签页看一组"。
		 */
		const VIEWS = ['main', 'incident', 'dev', 'settings'];
		const DEV_TABS = ['frames', 'dom', 'host', 'tools', 'raw'];

		function setView(name) {
			const next = VIEWS.indexOf(name) === -1 ? 'main' : name;
			// 进设置时记住来源:从开发者详情 / 卡顿详情点进设置,← 应该回到那一屏。
			if (next === 'settings' && state.ui.view !== 'settings') state.ui.settingsBack = state.ui.view;
			state.ui.view = next;
			saveView();
			bump();
		}

		function setDevTab(name) {
			state.ui.devTab = DEV_TABS.indexOf(name) === -1 ? 'frames' : name;
			saveView();
			bump();
		}

		function setTrendMs(ms) {
			state.ui.trendMs = ms === TALLY_TREND_LONG_MS ? TALLY_TREND_LONG_MS : TALLY_TREND_SHORT_MS;
			saveView();
			bump();
		}

		/** 只存视图名 / 标签页 / 趋势窗口 —— **不存读数**(读数有自己的键位与自己的一致性)。 */
		function saveView() {
			try {
				localStorage.setItem(LS_VIEW, JSON.stringify({ v: 1, view: state.ui.view, devTab: state.ui.devTab, trendMs: state.ui.trendMs }));
			} catch (error) { /* 记不住视图不影响任何读数 */ }
		}

		function restoreView() {
			try {
				const saved = JSON.parse(localStorage.getItem(LS_VIEW) ?? 'null');
				if (saved === null || typeof saved !== 'object') return;
				if (VIEWS.indexOf(saved.view) !== -1) state.ui.view = saved.view;
				if (DEV_TABS.indexOf(saved.devTab) !== -1) state.ui.devTab = saved.devTab;
				if (typeof saved.trendMs === 'number') state.ui.trendMs = saved.trendMs === TALLY_TREND_LONG_MS ? TALLY_TREND_LONG_MS : TALLY_TREND_SHORT_MS;
			} catch (error) { /* 坏了就用默认视图 */ }
		}

		/**
		 * "现在到底卡不卡" —— 主界面第一块,三档。
		 * ⚠️ **监测不可用不许伪装成正常**:HUD 关着 / LoAF 没装上时给的是"监测受限" + 原因,
		 * 而不是绿色的"运行流畅"。阈值与判色**同一个函数**(`frameLevel`),所以主界面与面板
		 * 不会各说各的。
		 */
		function healthVerdict() {
			const worst = worstLongTask();
			const worstMs = round1(Math.max(state.render.frameWorst, worst === null ? 0 : worst.ms));
			if (state.render.on === false) return { level: 'limited', fps: state.render.fps, worstMs, reason: translate('hudOff') };
			if (state.watch.loafState !== 'on') return { level: 'limited', fps: state.render.fps, worstMs, reason: `${translate('loafOff')}:${state.watch.loafState}` };
			const level = frameLevel(state.render.fps, state.render.frameWorst);
			return { level: level === 'ok' ? 'ok' : 'stall', fps: state.render.fps, worstMs, reason: '' };
		}

		function healthText(level) {
			if (level === 'ok') return translate('healthOk');
			if (level === 'stall') return translate('healthStall');
			return translate('healthLimited');
		}

		/**
		 * 留存清单里、**趋势窗口内**最常见的那个包名(≥2 次才算"重复")。
		 * 口径照实写:只数**留存下来**的事故(留存受容量限制),所以它是"重复线索"而不是"总次数"。
		 */
		function repeatedLead(ms, atMs) {
			const at = typeof atMs === 'number' && Number.isFinite(atMs) ? atMs : Date.now();
			const from = at - ms;
			const tally = new Map();
			for (const row of state.watch.incidents) {
				const when = Date.parse(row.at);
				if (Number.isFinite(when) === false || when < from || when > at) continue;
				const pkg = Array.isArray(row.packages) && row.packages.length > 0 ? row.packages[0].pkg : null;
				if (pkg === null || pkg === undefined) continue;
				tally.set(pkg, (tally.get(pkg) ?? 0) + 1);
			}
			const ranked = [...tally.entries()].sort((a, b) => b[1] - a[1]);
			return ranked.length === 0 || ranked[0][1] < 2 ? null : { name: ranked[0][0], count: ranked[0][1] };
		}

		function trendSummary(ms, atMs) {
			const row = tallyWindow(ms, atMs);
			return { detected: row.detected, kept: row.kept, lost: row.lost, worstMs: round1(row.worstMs), repeated: repeatedLead(ms, atMs) };
		}

		/** 主界面「最近趋势」那一行:次数 / 最长一次 / 重复线索 —— 三个数各有各的名字。
		 * `atMs` 只为可测:离线断言要固定基准时刻,不然窗口会跟着真实时钟飘。 */
		function trendText(ms, atMs) {
			const trend = trendSummary(ms, atMs);
			if (trend.detected === 0) return translate('trendNone');
			const parts = [`${trend.detected}${translate('times')}${translate('stallSuffix')}`];
			if (trend.worstMs > 0) parts.push(`${translate('tallyWorst')} ${Math.round(trend.worstMs)}ms`);
			// 「重复线索」也**不给包名**:它是普通用户那屏,包名属于展开区与开发者详情
			if (trend.repeated !== null) parts.push(`${translate('trendRepeat')}:${translate('trendRepeatPlain')}(${trend.repeated.count}${translate('times')})`);
			return parts.join(' · ');
		}

		/** 趋势那一行的**原始线索**(具体包名)—— 只在主界面的展开区里出。 */
		function trendRawText(ms, atMs) {
			const trend = trendSummary(ms, atMs);
			if (trend.repeated === null) return null;
			return `${translate('trendRepeat')}:${short(trend.repeated.name)}(${trend.repeated.count}${translate('times')}) · ${translate('provenanceInferred')}`;
		}

		/** 秒数写法(主界面的 hero):0.98 秒 —— 毫秒对普通用户读不出量级。 */
		function secondsText(ms) {
			return `${(Math.round(ms / 10) / 100).toFixed(2)}${translate('secondsUnit')}`;
		}

		/** 最近一次卡顿那一块的正文行(时间 + 现场是否保存) —— 一行说清,不摆原始字段。 */
		function lastStallSubText(row) {
			const at = Date.parse(row.at);
			const when = Number.isFinite(at) ? clock(at) : row.at;
			const saved = row.kept === 'kept' || row.kept === 'replaced';
			return `${when} · ${saved ? translate('stallSaved') : translate('stallNotSaved')}`;
		}

		/**
		 * 「最近一次卡顿」用的是**时间语义**(时刻最新那一条)。
		 * 开发者详情的「最差事件」用的是**严重度语义**(`selectedIncident()`,默认最差)。
		 * 两个视图复用同一批数据,但**语义不许混** —— 把最差那条显示成"最近一次"就是错的
		 * (最差常常是几小时前那次,而用户问的是"刚才卡的是哪一下")。
		 */
		function latestIncident() {
			return pickIncident('latest');
		}

		/**
		 * 候选原因给**普通用户**的那一行。刻意**不出现包名**:包名是内部实现细节,
		 * 对用户来说"某个脚本模块"才是他能理解、也能行动的信息;真实包名 / 毫秒 / 支持证据
		 * 放在「为什么这样判断?」展开区与开发者详情里(要查的时候够得着,平时不糊在脸上)。
		 * ⚠️ 只说**线索类别**,不编模块功能、也不暗示根因(那是 limits 那句的职责)。
		 */
		function causePlainLead(item) {
			if (item.kind === 'script') return translate('causePlainScript');
			if (item.kind === 'longtask') return translate('causePlainLongTask');
			if (item.kind === 'host') return translate('causePlainHost');
			return translate('causePlainUnknown');
		}

		/** 「为什么这样判断?」展开 / 收起:一次性披露,不落盘(刷新回到默认收起的形态)。 */
		function setCauseOpen(open) {
			state.ui.causeOpen = open === true;
			bump();
		}

		/** 状态图标(图形,不走词典 —— 它不是文案,是记号;颜色与文字两样一起给,见 docs/reading-panel.md)。 */
		function healthIcon(level) {
			if (level === 'ok') return '✓';
			if (level === 'stall') return '!';
			return '—';
		}

		/**
		 * 「技术细节」收起时的那一行摘要。
		 * **只从已经算好的 detail 里读**(不重新采、不重新解析):折叠组的摘要即使收起也会被求值
		 * (见 group() 的说明),所以它必须是常数级代价。真实量级下长度有预算(`tests/logic.mjs`)。
		 */
		function techSummary(detail) {
			const t = translate;
			if (detail === null || detail === undefined) return t('notYet');
			if (detail.split === null || detail.split === undefined) return t('techFrameNoneShort');
			const lt = Array.isArray(detail.longTasks) ? detail.longTasks.length : 0;
			return `${detail.split.total}ms · ${t('splitScript')} ${detail.split.js}ms · LT ${lt}`;
		}

		/**
		 * 阈值配色(越大越糟:帧耗时 / longtask):>= warn 变黄,>= bad 变红。
		 */
		function levelUp(value, warn, bad) {
			if (value >= bad) return 'var(--dsw-alias-state-error-primary)';
			if (value >= warn) return 'var(--dsw-alias-state-warn-primary)';
			return 'var(--dsw-alias-state-success-primary)';
		}

		/**
		 * 合并判色:FPS 与最差帧**任一触发即降色**。
		 * 只看 fps 会让 54.2fps 显示成绿的、而同期最差帧 130ms —— 绿点掩盖了卡顿。
		 */
		function frameLevel(fps, frameWorst) {
			if (fps <= 30 || frameWorst >= 200) return 'bad';
			if (fps <= 50 || frameWorst >= 120) return 'warn';
			return 'ok';
		}

		function levelFrame(fps, frameWorst) {
			const level = frameLevel(fps, frameWorst);
			if (level === 'bad') return 'var(--dsw-alias-state-error-primary)';
			if (level === 'warn') return 'var(--dsw-alias-state-warn-primary)';
			return 'var(--dsw-alias-state-success-primary)';
		}

		/**
		 * 只去掉 @scope/ 前缀,不截断 —— 截断过的包名根本认不出来("dsh-better-sideb…"),
		 * 放不下就换行(面板宽度 + overflowWrap 已经接得住)。
		 */
		function short(id) {
			// ⚠️ 必须防 null/undefined:id 来自"谁是最大那一格"这类推导,可能一个都没有 ——
			// 老写法 `id.replace(...)` 在这种情况下直接抛,把整块面板打成错误边界(实测被报"闪退")。
			return typeof id === 'string' ? id.replace(/^@[^/]+\//, '') : '';
		}

		/**
		 * 折叠**摘要**里的名字:超过 `max` 就省略号截断。
		 * 摘要是 group 那一行(`label` 不收缩 + `value` 右对齐),长名字会把值那一侧折成参差的两行;
		 * 完整名字在展开后的交叉表 / 堆叠条里都有,所以这里截断不丢信息。
		 */
		function clipName(name, max) {
			const text = typeof name === 'string' ? name : '';
			return text.length > max ? `${text.slice(0, max - 1)}…` : text;
		}

		const rateText = (series) => {
			const value = rate(series);
			return `${value >= 0 ? '+' : ''}${value.toFixed(0)}${translate('perMin')}`;
		};

		function worstSecondText() {
			const sample = worstSecond();
			if (sample === null) return translate('none');
			return `${clock(sample.t)} · ${sample.fps}fps · ${sample.frameMs}ms · LT×${sample.ltCount ?? 0}`;
		}

		/** 堆增速用 60 秒窗口(2 秒一采样 → 30 点):12 秒窗口会被 GC 锯齿放大成假数字。 */
		function heapRateText() {
			const perMin = rate(state.render.heapSeries, 30);
			return `${perMin >= 0 ? '+' : ''}${mb(perMin)}MiB${translate('perMin')}`;
		}

		/** DOM 写入者 Top N + 其余(数字带 ≈:采样估算)。 */
		function writeRows() {
			const rows = domWriteTable();
			const top = rows.slice(0, MUT_TOP);
			const rest = rows.slice(MUT_TOP);
			const restCount = rest.reduce((sum, row) => sum + row.estimatedCount, 0);
			return h('div', null,
				top.map((row, index) => h('div', { key: row.id },
					h('div', { style: S.row },
						h('span', { style: S.label, title: `${row.id} · ${row.sampled}${translate('samples')}` }, `${index + 1}. ${short(row.id)}`),
						h('span', { style: S.num }, `${translate('est')}${row.estimatedCount}`)),
					row.component === null ? null : h('div', { style: S.sub }, `${translate('component')}: ${row.component}`))),
				rest.length === 0 ? null : h('div', { style: S.row },
					h('span', { style: S.label }, `${translate('rest')} (${rest.length})`),
					h('span', { style: S.num }, `${translate('est')}${restCount}`)));
		}

		/**
		 * 面板自己的控件态样式(hover / focus-visible / disabled)。
		 *
		 * 只用一条**纯 CSS** 规则,不挂任何 React 鼠标事件 —— 2026-10-08 那次"鼠标指到交叉表
		 * 行标签,外壳就把整个条目停用"的根因至今没查出来,所以在复现之前**不加 per-element
		 * 鼠标状态**(渲染区里一个 per-element 鼠标事件处理都没有,有静态断言钉着)。CSS 的 :hover 不执行
		 * 任何 JS,与那次的事故形态不是一回事;它只给点击控件一个可见的反馈。
		 */
		function installStyle() {
			if (document.getElementById(STYLE_ID) !== null) return;
			try {
				const style = document.createElement('style');
				style.id = STYLE_ID;
				// ⚠️ 面板的控件样式**全在行内**(S.btn),行内样式优先于样式表 —— 所以这三条
				// 要覆盖它必须 `!important`。这是有意为之的例外,不是懒得改行内。
				style.textContent = [
					`#${ROOT_ID} button { transition: border-color .12s ease, color .12s ease; }`,
					`#${ROOT_ID} button:hover:not(:disabled) { border-color: var(--dsw-alias-state-business-primary) !important; color: var(--dsw-alias-state-business-primary) !important; }`,
					// 图标按钮没有边框,那条 hover 只把图标染蓝;给它一块底色更像"可点"。
					`#${ROOT_ID} button.picon:hover:not(:disabled) { color: var(--dsw-alias-label-primary) !important; background: var(--dsw-alias-bg-layer-2); }`,
					// 页签:悬停只提亮文字,不染成业务蓝(它不是在"触发动作",是在"换一副数据")。
					`#${ROOT_ID} button.ptab:hover:not(:disabled) { color: var(--dsw-alias-label-primary) !important; }`,
					`#${ROOT_ID} button:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 1px; }`,
					`#${ROOT_ID} button:disabled { opacity: .45 !important; cursor: default !important; }`,
				].join('\n');
				document.head.appendChild(style);
			} catch (error) { /* 样式装不上不影响功能,面板照旧可用 */ }
		}

		/**
		 * 分片闸门:**先把 `client.pack.js` 拉到位,再渲染面板**。
		 *
		 * 为什么不"先渲染、后台补 API":pack / zip / 导出是一批**同步**函数,面板上的按钮
		 * 点了就该有结果;先渲染再异步补 API,会在分片没到位时造出一排点了没反应的按钮。
		 * 加载失败不阻塞面板:错误记进 `state.ui.errors`(导出件里能读到),照常渲染主界面。
		 */
		function detailGroupLabel() {
			const row = diagMode() === 'incident' ? selectedIncident().row : null;
			return row === null ? translate('groupDetail') : `${translate('groupDetail')} · ${row.id}`;
		}

		function PerfHudGate() {
			const [ready, setReady] = React.useState(false);
			React.useEffect(() => {
				let alive = true;
				Promise.all([
					loadI18n(),
					loadModel(),
					loadWatch(),
					require.async('./client.pack.js'),
					require.async('./client.ui.js'),
				]).then(([, , modelApiReady, pack, ui]) => {
					packApi = pack;
					uiApi = ui.createUi({
						translate: (key) => translate(key),
						detailGroupLabel,
						EVIDENCE_MAX,
				LS_UI,
				MONO_FONT,
				panelWidthFor,
				pillCompact,
				PICK_MIN_MS,
				REPLAY_COLS,
				ROOT_ID,
				React,
				S,
				SPARK_COLORS,
				SPARK_MAX_MS,
				SPARK_REPLAY_HEIGHT,
				TALLY_BUCKET_MS,
				TALLY_MINUTES,
				TALLY_TREND_LONG_MS,
				TALLY_TREND_SHORT_MS,
				TARGETS,
				TOP_N,
				W,
				anyGroupOpen,
				// 武装窗口:按钮动作 + 窗口长度(按钮上的秒数只能来自这一处常量)
				ARMED_WINDOW_SECONDS,
				armNow,
				disarmArmed,
				// 后台宿主采样:开关动作 + 状态行(设置页与开发者详情读同一份文案)
				ambientStatusText,
				setAmbient,
				attrText,
				barSegments,
				blame,
				bump,
				bytesText,
				storageReport,
				causeCandidates,
				causePlainLead,
				captureReceiptText,
				clearIncidentsNow,
				clock,
				collapseAll,
				copyText,
				crossSummary,
				crossTable,
				detailContext,
				detailSummary,
				diagMode,
				displayKey,
				domSummary,
				eventEvidenceText,
				eventValueText,
				eventVerdictText,
				eventWindowText,
				evidenceFooter,
				evidenceFooterTitle,
				evidenceLine,
				evidenceGroupLine,
				evidenceName,
				evidenceScope,
				evidenceWhereText,
				evidenceZeroText,
				exportIncident,
				exportJson,
				exportPack,
				frame,
				frameArcs,
				frameMixNow,
				frameMixCountText,
				frameMixRows,
				frameRing,
				group,
				h,
				healthIcon,
				healthText,
				healthVerdict,
				heapRateText,
				hitText,
				hostEventsText,
				hostFreshness,
				hostLoopStateText,
				hostSummary,
				hostCpuProfileText,
				hostCpuProfileTopText,
				HOST_PROFILE_CHOICES,
				startHostCpuProfile,
				downloadHostCpuProfile,
				hudDodge,
				hudPosClamp,
				hudPosMake,
				hudPosMaxHeight,
				HUD_POS_MIN_ROOM,
				HUD_POS_PILL_ROOM,
				saveHudPos,
				incidentFrameHeadingText,
				incidentFrameStep,
				incidentLongTasksAt,
				incidentSummaryText,
				incidentVerdict,
				incidentWallClock,
				infraVerdict,
				jsBreakdownText,
				lastStallSubText,
				latestIncident,
				layoutDirty,
				levelFrame,
				levelUp,
				linkRowText,
				linkStats,
				liveFrameHeadingText,
				longTaskTally,
				mb,
				msPerSecText,
				natives,
				overviewLine1,
				overviewLine2,
				overviewTitle,
				// 主界面「最近趋势」下面那一行:最近一次"打开 / 切换"耗时(没有样本返回 null)
				openCostText,
				packPreview,
				pickAuto,
				pickList,
				pickStep,
				pickedLoaf,
				pluginTable,
				provenanceText,
				push,
				rateText,
				recordError,
				recorderText,
				renderErrorView,
				HudBoundary,
				replayCellTitle,
				replayColumns,
				replayScope,
				replaySummaryText,
				replayX,
				resetLayout,
				restTitleText,
				restValueText,
				revealIncident,
				ring,
				sceneChip,
				secondsText,
				selectIncident,
				selectIncidentFrame,
				selectedIncident,
				setCauseOpen,
				setDeep,
				setDevTab,
				setEnabled,
				setIncidentScope,
				setOnlyBad,
				shellSummary,
				longTaskLabel,
				evidenceLocatable,
				evidencePlace,
				shellSourceOf,
				ensureShellSource,
				crossSingleText,
				setTrendMs,
				setView,
				severityColor,
				severityLevel,
				severityText,
				short,
				showLiveMode,
				sparkStrip,
				// 30 天趋势(主界面「最近趋势」下面那一条)
				historyStrip,
				historyMetaText,
				historySummary,
				splitLegend,
				state,
				strengthText,
				suspectLink,
				tallyTitle,
				tallyWindow,
				techSummary,
				toolsSummary,
				trendRawText,
				trendSummary,
				trendText,
				unattrText,
				unexplainedFrame,
				verdictColor,
				watchFlagText,
				watchPanelText,
				watchRowText,
				watchSelectedText,
				whoRows,
				windowScopeText,
				worstLongTask,
				worstSecond,
				worstSecondText,
				writeRows,
			});
				}, (error) => {
					state.ui.errors.push({ at: Date.now(), where: 'ui-chunk', message: String(error) });
				}).catch((error) => {
					// createUi / deps 对象里的错误也要落账:否则面板空白、errors 却是空的。
					state.ui.errors.push({ at: Date.now(), where: 'ui-create', message: String(error) });
				}).then(() => {
					if (alive) setReady(true);
				});
				return () => { alive = false; };
			}, []);
			return ready && uiApi !== null ? h(uiApi.PerfHud) : null;
		}

		// ───────────────────────────────── 装配 ─────────────────────────────────
		function apply(ctx) {
			state.render.since = Date.now();
			installStyle();
			// remote face 只用于 bundle 读写(插件管理器同一条路);拿不到就退宿主路由。
			try {
				remoteFace = ctx.remote ?? ctx.get('remote') ?? null;
			} catch (error) {
				remoteFace = null;
			}

			// 字典在分片里:先把它拉到位,再注册 locale(服务不在就退回内置词典)。
			const locale = ctx.get('locale');
			const useLocale = locale !== undefined && typeof locale.register === 'function' && typeof locale.bind === 'function';

			// 页面隐藏/关闭前落盘,别丢最后 5 秒的样本。顺带记一条 A2 的跨会话基线:
			// 会话结束时的分布只在这一次机会里拿得到(下次打开就是新会话了)。
			const persist = () => { flush(true); saveSessionBaseline(); };
			const persistIfHidden = () => { if (document.visibilityState === 'hidden') flush(true); };
			W.addEventListener('pagehide', persist);
			W.addEventListener('visibilitychange', persistIfHidden);
			ctx.effect(() => () => {
				W.removeEventListener('pagehide', persist);
				W.removeEventListener('visibilitychange', persistIfHidden);
			}, 'perf-hud: persist on hide');

			// 顺序有依赖:词典要先注册(translate 晚绑定)、模型层在采集路径上、restore 会碰两者。
			Promise.all([loadI18n(), loadModel(), loadWatch()]).then(() => {
				if (useLocale) {
					try {
						const disposers = [locale.register(NS, 'zh', DICT.zh), locale.register(NS, 'en', DICT.en)];
						translate = locale.bind(NS);
						ctx.effect(() => () => {
							for (const dispose of disposers) dispose();
							translate = fallback;
						}, 'perf-hud: dictionaries');
					} catch (error) {
						translate = fallback;
					}
				}
				restore();
				if (state.render.want) start();
			}, () => {});
			ctx.effect(() => () => { stop(); }, 'perf-hud: instrumentation');

			// 快捷键:可选注入 —— shortcuts 服务不在时插件照常工作,只是没有这个键。
			// 走平台命令仲裁(而不是裸 keydown),这样输入框 / 终端 / 其它插件的绑定不会被抢。
			ctx.inject(['shortcuts'], (shortcutCtx) => {
				const shortcuts = shortcutCtx.shortcuts;
				if (shortcuts === null || shortcuts === undefined || typeof shortcuts.register !== 'function') return;
				shortcutCtx.effect(() => shortcuts.register({
					id: 'perf-hud.toggle',
					label: () => translate('shortcutToggle'),
					aliases: ['perf', 'hud', 'fps'],
					// Linux Web 的快捷键只允许极少数组合,不硬塞一个不可用的绑定;
					// macOS / Windows 用 Cmd/Ctrl+Alt+U。DSH 0.3 起 Cmd/Ctrl+Shift+U
					// 归 session.toggleRead,快捷键默认值冲突会让 ui-workspace 整条
					// 激活失败(实测 0.3.0-rc.2:web boot: 2 required entries did not activate)。
					defaults: {
						'web:macos': { code: 'KeyU', modifiers: ['primary', 'alt'] },
						'web:windows': { code: 'KeyU', modifiers: ['primary', 'alt'] },
					},
					regions: ['page', 'editable', 'terminal'],
					modals: [],
					resolve: () => ({
						status: 'handled',
						run: () => {
							if (typeof state.ui.toggleHud !== 'function') return;
							state.ui.toggleHud();
						},
					}),
				}), 'perf-hud: shortcut');
			});

			ctx.slots.inject('shell.overlay', () => ctx.slots.register({
				name: 'shell.overlay',
				id: PKG,
				order: 100,
			}, PerfHudGate));
		}

		return { inject: ['slots'], apply };
	},
});
