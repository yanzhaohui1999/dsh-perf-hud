/**
 * dsh-perf-hud 的包内分片:探针与归因(调度点 / DOM 写入 / React fiber)。
 *
 * 只在深录档装插桩,applyProbeState() 负责装载与**按原生引用原样还原**;
 * 常开守夜档不碰任何原型。依赖由 client.js 经 createProbe(deps) 显式注入。
 */
window.__ModuleLoader__.load({
	id: 'dsh-perf-hud',
	chunk: 'client.probe.js',
	factory: (require) => {
		const exports = {};
		exports.createProbe = (deps) => {
			const { W, PKG, state, natives, MUT_WINDOW_MS, MUT_SAMPLE, RECENT_MAX, REACT_INTERNAL, looksLikeInfrastructure, ownerFromStack, recordSelfPhase } = deps;
			const FIBER_SCAN_MAX = 64;   // 每次 longtask 最多试 64 个入口:够用,且不会变成新的长任务
			const DESCEND_MAX = 200;     // 往子树里找时最多访问 200 个 fiber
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
					const selfStarted = performance.now();
					try {
						const now = performance.now();
						for (const record of records) changedNodes.push({ node: record.target, at: now });
						trimChangedNodes(now);
					} finally {
						recordSelfPhase('domWatch', performance.now() - selfStarted);
					}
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
			return {
				changedNodes, recentWrites, RECENT_WRITES_MAX,
				trimChangedNodes, startDomWatch, stopDomWatch,
				fiberOf, componentOf, descendantComponentOf, subtreeOwner, usableComponentName, fiberOwner,
				measure, scheduleWrapper, wrappers, mutationWrapper, mutWrappers, mutNatives, applyProbeState,
			};
		};
		return exports;
	},
});
