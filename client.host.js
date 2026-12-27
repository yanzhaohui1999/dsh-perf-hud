/**
 * dsh-perf-hud 的包内分片:宿主半客户端(事件循环 / 链路 / CPU 采样 / 武装窗口 / 后台采样)。
 *
 * 宿主路由的 POST 形状、回执判定与还原路径都只在这一处;拿不到宿主时照实写原因,
 * 不假装成功。依赖由 client.js 经 createHost(deps) 显式注入,状态仍读写 state 四片。
 */
window.__ModuleLoader__.load({
	id: 'dsh-perf-hud',
	chunk: 'client.host.js',
	factory: (require) => {
		const exports = {};
		exports.createHost = (deps) => {
			const { state, natives, round1, percentile, clock, translate, bump, markDirty, markResolved, primeBundleMaps, setDeep, stop, applyProbeState, fetchJsonWithin, fetchFailureText, isAbortError, machines, recordSelfPhase, HOST_ROUTE, FETCH_TIMEOUT_MS, HOST_STALE_MS, LOAD_BYTES, RTT_INTERVAL_MS, LOAD_INTERVAL_MS, HOST_PROFILE_POLL_MS, HOST_PROFILE_POLL_GRACE_MS, ARMED_SEGMENTS_MAX, ARMED_SEGMENT_SECONDS, ARMED_SYNC_MS, ARMED_TICK_MS, ARMED_WAKE_MS, AMBIENT_KEEP_FALLBACK, LS_AMBIENT, PKG } = deps;
			const {
				clampHostProfileSeconds, hostCpuProfileStartBody, hostCpuProfileAfterStart, hostCpuProfileAfterGet,
				clampArmedWindow, clampArmedSegment, armedPlanStart, armedPlanEnd, armedTickDue,
				armedHostStartBody, armedHostGetBody, armedHostStopBody, armedHostReceipt, hostSegmentRecords,
				ambientHostStartBody, ambientHostGetBody, ambientHostStopBody, ambientReceipt,
			} = machines;
			function setRemoteFace(face) { remoteFace = face; }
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
				// 自计时只量同步派发段:await 之后的回执处理由网络时序决定,不是一段连续的阻塞回调。
				const selfStarted = performance.now();
				let query;
				try {
					// 后台采样开着时顺带续租约(`?ambient=1`):这条 GET 本来每 10 秒就有,不另加心跳请求。
					// 客户端停下(关 HUD / 页面关掉 / 插件卸载)之后宿主租约到点自己停。
					const ambientParam = state.render.ambient === true ? '&ambient=1' : '';
					query = kind === 'load'
						? `?t=${Date.now()}&bytes=${LOAD_BYTES}${ambientParam}`
						: `?t=${Date.now()}&pad=${'x'.repeat(1024)}${ambientParam}`;
				} finally {
					recordSelfPhase('probeLink', performance.now() - selfStarted);
				}
				const started = performance.now();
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
				markDirty();
			}
	
			// ───────────── D2. 宿主进程 CPU 采样(按需 / 单飞 / 不假装成功)─────────────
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
			 * 窗口里下一次达到触发线的卡顿,导出时会带上 `evidence.timeline[]`(复用 A4 的契约,不加键)。
			 *
			 * 三条还原路径(缺一条都会污染后续读数):
			 *   · **窗口结束**:`ARMED_TICK_MS` 的倒计时 tick 一到点就走 `disarmArmed('timeout')`;
			 *   · **超时兜底**:一次性 deadline + 每帧 rAF 里的 deadline 检查 —— 后台节流把定时器拖住时,
			 *     回到前台的第一帧一定还原;
			 *   · **关 HUD / 用户关深录**:`stop()` 与 `setDeep(false)` 都先走 `disarmArmed(...)`。
			 */
	
	
			function armedActive() {
				return state.render.armed.phase === 'armed';
			}
	
			/** 开窗口时的状态。**纯函数**(不读时钟、不碰闭包):状态机本身可离线断言。 */
	
			/** 关窗口时的状态。**纯函数**;`restored` 是"真的回到默认档了吗"的计数。 */
	
			/** 到点没有?**纯函数**。三条还原路径都读它,口径只有一处。 */
	
			// 路由形状只有一处:面板按钮、控制台、断言都从这里发,别各写一份。
	
	
	
			/**
			 * 宿主回执 → 面板/包里的状态。**纯函数**:成功/失败两条分支只在这一处判定,
			 * 所以"宿主说开不起来、面板说武装中"在结构上不会发生。
			 */
	
			/**
			 * 宿主回执里的段 → 本地的 profile 记录(只收**结构合法**的段:空对象 / 缺 nodes / 缺
			 * startedAt 一律跳过,不拿它冒充采样结果)。纯函数,便于断言"坏回执不会混进包里"。
			 *
			 * 武装窗口(`armedGet`)与后台采样(`ambientGet`)是同一种回执形状,所以校验只有这一份 ——
			 * 两边各写一份的话,"坏段"迟早能从另一条路混进包里。
			 */
	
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
				markDirty();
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
				markDirty();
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
	
	
	
			/**
			 * 宿主回执 → 面板 / 包读的那一份。**纯函数**(时钟也从参数进),两种形状都收:
			 * POST 的 `{ ok, ambient }` 与 GET 快照里那个 state 对象。两份判定迟早会漂成
			 * "面板说开、宿主说关",所以只有这一处。
			 */
	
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
	
	
			return { setRemoteFace, sleep, bundleOp, hostOp, probeLink, requestHostEventWatch, startHostCpuProfile, armedActive, armedStatus, wakeArmedSync, startHostArmed, syncHostArmed, stopHostArmed, armNow, disarmArmed, armedTick, ambientStatus, ambientSpanText, ambientStatusText, setAmbient, startHostAmbient, stopHostAmbient, syncHostAmbient, ambientNeedsSync, hostCpuProfileState, downloadHostCpuProfile, hostFreshness, hostLoopText, hostLoopStateText, hostEventsText, linkStats, hostP99, throughputText };
			};
		return exports;
	},
});
