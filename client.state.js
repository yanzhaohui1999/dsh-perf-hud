/**
 * dsh-perf-hud 的包内分片:状态四片单一真源。
 *
 * 四片 state 的字面量只在这里出现一次;client.js 通过 loadState() 装载后持有同一份对象,
 * 测试(状态守卫 / 渲染冒烟 / 归因)直接装载本分片拿真对象,不再从源码文本里抽 state 字面量。
 * 字段归属、片级白名单与字段数断言仍由 tests/logic.mjs 钉住,但判据从"缩进正则"升级为
 * 真实对象的键集合 —— 改了嵌套缩进或写法都不会再影响守卫。
 */
window.__ModuleLoader__.load({
	id: 'dsh-perf-hud',
	chunk: 'client.state.js',
	factory: (require) => {
		const exports = {};
		exports.createState = (deps) => {
			const { TALLY_TREND_SHORT_MS } = deps;
			return {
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
				// 打开之后宿主按自己的低占空比滚动采段;事故出包时取与窗口重叠的那段填 `evidence.timeline[]`。
				ambient: false,
				selfRing: [],          // 最近 SELF_RING 次自身 rAF 回调耗时(A1 自证开销)
				selfAt: 0,
				selfCount: 0,
				selfMax: 0,
				// 采集分相自计时:start() 装的全部常开回调都计入 —— frame 之外还有
				// 定时器 / 观察器 / 可见性回调,否则「落盘 + 全 DOM 遍历」花了多少时间永远看不见。
				selfPhases: {
					sampleTick: { ring: [], at: 0, count: 0, max: 0 },
					sampleDom: { ring: [], at: 0, count: 0, max: 0 },
					flush: { ring: [], at: 0, count: 0, max: 0 },
					saveHistory: { ring: [], at: 0, count: 0, max: 0 },
					probeLink: { ring: [], at: 0, count: 0, max: 0 },
					longTask: { ring: [], at: 0, count: 0, max: 0 },
					loaf: { ring: [], at: 0, count: 0, max: 0 },
					event: { ring: [], at: 0, count: 0, max: 0 },
					domWatch: { ring: [], at: 0, count: 0, max: 0 },
					visibility: { ring: [], at: 0, count: 0, max: 0 },
					openCost: { ring: [], at: 0, count: 0, max: 0 },
				},
				// 超预算降频闭环的档位:0=全速,1/2=逐级降频。lastMs 记当前这一秒各分相的累计耗时,
				// 由 sampleTick 每秒结算一次;快降(连续 3 秒超预算)慢升(连续 30 秒在预算内)。
				selfBudget: { level: 0, overSeconds: 0, calmSeconds: 0, lastMs: 0, msPerSec: 0 },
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
				// 出包时按事故窗口挑重叠的段填 `evidence.timeline[]`。新开一次武装 = 清空(上一轮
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
		};
		return exports;
	},
});
