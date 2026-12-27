/**
 * dsh-perf-hud 的包内分片:宿主采样 / 武装窗口 / 后台采样 / 打开耗时的纯状态机。
 *
 * 这些函数只吃显式参数与常量,不读时钟、不碰 state;从 client.js 搬到这里是为了
 * 测试能经假 __ModuleLoader__ 装载真实现(而不是按函数头从源码文本里抽),
 * 也是 P3 按域拆片的第一块。常量仍由 client.js 单一持有,经 createStateMachines(deps) 注入。
 */
window.__ModuleLoader__.load({
	id: 'dsh-perf-hud',
	chunk: 'client.state-machine.js',
	factory: (require) => {
		const exports = {};
		exports.createStateMachines = (deps) => {
			const { HOST_PROFILE_SECONDS, HOST_PROFILE_MIN_SECONDS, HOST_PROFILE_MAX_SECONDS, ARMED_WINDOW_SECONDS, ARMED_SEGMENT_SECONDS, ARMED_MIN_WINDOW, ARMED_MAX_WINDOW, ARMED_MIN_SEGMENT, ARMED_MAX_SEGMENT, SESSION_ROW_PREFIX, OPEN_ROW_SELECTOR, OPEN_CONTENT_SELECTOR, OPEN_MIN_CHARS, OPEN_TIMEOUT_MS, OPEN_RING_MAX, round1, percentile } = deps;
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

			function armedTickDue(armed, nowMs) {
				if (armed === null || typeof armed !== 'object' || armed.phase !== 'armed') return false;
				return Number.isFinite(armed.endsAt) && nowMs >= armed.endsAt;
			}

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

			function sessionRowOf(node) {
				const element = node !== null && typeof node === 'object' && node.nodeType === 3 ? node.parentElement : node;
				if (element === null || element === undefined || typeof element !== 'object') return null;
				if (typeof element.closest !== 'function') return null;
				return element.closest(OPEN_ROW_SELECTOR);
			}

			function sessionRowId(row) {
				if (row === null || row === undefined || typeof row.getAttribute !== 'function') return null;
				const key = row.getAttribute('data-row-key');
				if (typeof key !== 'string' || key.startsWith(SESSION_ROW_PREFIX) === false) return null;
				const id = key.slice(SESSION_ROW_PREFIX.length);
				return id === '' ? null : id;
			}

			function sessionRowSelected(row) {
				if (row === null || row === undefined || typeof row.getAttribute !== 'function') return false;
				return row.getAttribute('aria-selected') === 'true';
			}

			function openContentSession(node) {
				if (node === null || typeof node !== 'object' || node.nodeType !== 1) return null;
				if (typeof node.getAttribute !== 'function') return null;
				if (node.getAttribute('data-conversation-content') === null) return null;
				const id = node.getAttribute('data-conversation-session');
				return typeof id === 'string' && id !== '' ? id : null;
			}

			function openContentChars(node) {
				if (node === null || typeof node !== 'object') return 0;
				const text = node.textContent;
				return typeof text === 'string' ? text.length : 0;
			}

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

			function openCostPush(rows, sample, max) {
				const list = Array.isArray(rows) ? rows : [];
				list.push(sample);
				const limit = typeof max === 'number' && max > 0 ? Math.floor(max) : OPEN_RING_MAX;
				while (list.length > limit) list.shift();
				return list;
			}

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

			function openCostStats(rows) {
				const values = (Array.isArray(rows) ? rows : [])
					.map((row) => (row === null || typeof row !== 'object' ? NaN : row.ms))
					.filter((ms) => typeof ms === 'number' && Number.isFinite(ms) && ms >= 0)
					.sort((a, b) => a - b);
				if (values.length === 0) return { n: 0, p50: null, p95: null };
				return { n: values.length, p50: round1(percentile(values, 50)), p95: round1(percentile(values, 95)) };
			}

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
			return { clampHostProfileSeconds, hostCpuProfileStartBody, hostCpuProfileAfterStart, hostCpuProfileAfterGet, clampArmedWindow, clampArmedSegment, armedPlanStart, armedPlanEnd, armedTickDue, armedHostStartBody, armedHostGetBody, armedHostStopBody, armedHostReceipt, hostSegmentRecords, ambientHostStartBody, ambientHostGetBody, ambientHostStopBody, ambientReceipt, sessionRowOf, sessionRowId, sessionRowSelected, openContentSession, openContentChars, openCostVerdict, openCostPush, openCostAbandon, openCostStats, openCostContext };
		};
		return exports;
	},
});
