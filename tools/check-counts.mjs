/**
 * 真页面验收器:捕获计数(与留存分离)+ 导出脱敏。
 *
 *   node tools/check-counts.mjs
 *
 * 它挡的是离线套件结构上盖不到的两类事故:
 *   ① 计数只在内存里"看着对" —— 离线盒子里 `tallyWindow()` 绿,但真页面上
 *      `triggerCapture → settleCapture → 落盘 → 刷新` 这条路上少接了一环(比如漏了
 *      `restoreTally()`,或者 `markTallyDirty()` 的合并定时器根本没跑);
 *   ② 导出件把凭据带出去 —— 离线盒子里 `location` 是桩,只有真页面的 `location.href`
 *      才可能带着真凭据(所以下面用 `history.replaceState` 把凭据**塞进真 location**,
 *      否则这条断言是空的:DSH 启动之后自己会把 `?token=` 从地址栏抹掉)。
 *
 * ⚠️ 两条与"活页面"有关的写法,别改成死断言:
 *   - 真页面一直在跑,`coalesced` 会被真实的帧触发推着走 —— 所以只断言**口径**
 *     (`detected === captured + coalesced`)与"至少 +1",不断言具体等于 1;
 *   - 药丸是每 500ms 按指纹重绘的,读 DOM 时的数字**允许落后于** `tally()` 一笔 ——
 *     所以只断言"那一格在、且是检测到那个数",具体等于几由 `tally()` 负责。
 *
 * ⚠️ 不是离线门禁:要本机跑着 `dsh web` + 装着 Chrome(与 check-panel 同一套约定)。
 */
import { withPage } from './cdp.mjs';
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
	const hit = argv.find((row) => row.startsWith(`--${name}=`));
	return hit === undefined ? fallback : hit.slice(name.length + 3);
};

/**
 * 词典的键名:面板正文里出现任何一个,就说明它少了词条、界面上印出了 key(实测踩过 7 个)。
 * ⚠️ 必须**求出真对象**再取键:词典里一行常常有**多个**键(`title: '…', off: '…', turnOn: '…',`),
 * 行首正则只能数到第一个 —— 409 键会被数成 196,漏文案检测就只覆盖不到一半的键(同一个坑:
 * logic.mjs 的"死键 / 引用必须存在"两条断言用的是真对象,所以它们没被坑到)。
 */
const DICT_KEYS = (() => {
	// 词典已搬到 client.i18n.js 分片(纯数据)。
	const source = readFileSync(new URL('../client.i18n.js', import.meta.url), 'utf8');
	const start = source.indexOf('const DICT = {');
	const end = source.indexOf('\n\t\t};', start) + '\n\t\t};'.length;
	const DICT = new Function(`${source.slice(start, end)}\nreturn DICT;`)();
	return Object.keys(DICT.zh);
})();

/**
 * 「原始数据」屏**故意**把 localStorage 键位印在正文里,而键名与词典键会重名:
 * `sessions` 既是词典键(`sessions: '会话列表'`),又是 `dsh-perf-hud:sessions:v1` 这个键名 ——
 * 按字面比就是假阳性(实测)。**只放确实会被当真数据打印的名字**,不放宽成"按前缀忽略";
 * 表里的键也必须真的还在词典里(下面有一条断言钉住,否则它会悄悄过期)。
 */
const DATA_LIKE_KEYS = new Set(['sessions']);

/** 某个视图的正文里有没有漏成 key 的文案。
 * ⚠️ 要按**标识符边界**比:直接 `includes` 会把 `watchui` 里的 `watch` 也算成漏文案(实测的假阳性)。 */
const leakedKeys = (text) => DICT_KEYS.filter((key) => DATA_LIKE_KEYS.has(key) === false && new RegExp(`(^|[^A-Za-z0-9_$])${key}([^A-Za-z0-9_$]|$)`).test(text));

let failed = 0;
const check = (name, actual, expected) => {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) failed += 1;
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`}`);
};

/** 按可见文字点一个按钮(面板没有 test-id,按文案点最接近"用户真的点了它")。 */
const clickText = (evaluate, text) => evaluate(`(() => {
	const nodes = [...document.querySelectorAll('#dsh-perf-hud-root button')].filter((node) => node.textContent.trim() === ${JSON.stringify(text)});
	if (nodes.length === 0) return 'missing';
	if (nodes[0].disabled === true) return 'disabled';
	nodes[0].click();
	return 'clicked';
})()`);

/**
 * 按 aria-label 点一个按钮。⚠️ 2026-10-24 起主界面的「导出诊断报告」与「为什么这样判断?」
 * 是**图标按钮**:正文只剩图标,名字在 aria-label / title 上 —— 按 textContent 永远点不到
 * (旧的 3 条断言从那天起就一直红,而其它视图的断言都绿,所以没人发现)。
 */
const clickAria = (evaluate, label) => evaluate(`(() => {
	const nodes = [...document.querySelectorAll('#dsh-perf-hud-root button')].filter((node) => (node.getAttribute('aria-label') ?? '') === ${JSON.stringify(label)});
	if (nodes.length === 0) return 'missing';
	if (nodes[0].disabled === true) return 'disabled';
	nodes[0].click();
	return 'clicked';
})()`);
const clickBack = (evaluate) => evaluate(`(() => {
	// 返回键是图标按钮:正文为空,名字在 aria-label 上(2026-10-24 起)
	const nodes = [...document.querySelectorAll('#dsh-perf-hud-root button')].filter((node) => node.textContent.trim() === '←' || node.getAttribute('aria-label') === '←');
	if (nodes.length === 0) return 'missing';
	nodes[0].click();
	return 'clicked';
})()`);
const hasAria = (evaluate, label) => evaluate(`[...document.querySelectorAll('#dsh-perf-hud-root button')].some((node) => (node.getAttribute('aria-label') ?? '') === ${JSON.stringify(label)})`);

await withPage({ url: opt('url', undefined), port: Number(opt('port', '9373')) }, async ({ evaluate, reload, waitForHud }) => {
	await waitForHud();
	// 其它验收器 / 用户可能把 HUD 留在折叠态或非主界面;这里先归一,再重载。
	await evaluate(`(() => {
		localStorage.setItem('dsh-perf-hud:collapsed', '0');
		localStorage.setItem('dsh-perf-hud:view:v1', JSON.stringify({ v: 1, view: 'main', devTab: 'frames', trendMs: 3600000 }));
		return true;
	})()`);
	await reload();
	await waitForHud();
	// 白名单不许有过期条目(它按**键名**放行,键改名 / 撤下之后必须跟着收走)
	check('漏文案白名单没有过期条目(名字都还在词典里)',
		[...DATA_LIKE_KEYS].filter((key) => DICT_KEYS.includes(key) === false), []);
	check('HUD 挂上了', await evaluate(`typeof window.__perfHud === 'object'`), true);

	// ── 导出脱敏:把凭据塞进**真的** location,再看它会不会被带出去 ──
	const privacy = await evaluate(`(() => {
		const before = location.href;
		history.replaceState({}, '', '/?token=LEAK_PROBE_12345&api_key=LEAK_KEY_67890');
		const href = location.href;
		const snap = window.__perfHud.snapshot();
		const incident = window.__perfHud.incidents().length === 0 ? null : window.__perfHud.report(0);
		const text = JSON.stringify(snap) + (incident === null ? '' : JSON.stringify(incident));
		const out = {
			hrefHasSecrets: href.includes('LEAK_PROBE_12345') && href.includes('LEAK_KEY_67890'),
			snapHasSecrets: text.includes('LEAK_PROBE_12345') || text.includes('LEAK_KEY_67890'),
			page: snap.page,
			redactionApplied: Array.isArray(snap.context.redaction.applied) && snap.context.redaction.applied.length > 0,
			redactionSaysSubset: /做减法/.test(snap.context.redaction.rule ?? ''),
		};
		history.replaceState({}, '', new URL(before).pathname);
		return out;
	})()`);
	check('真 location 里确实有凭据(这条断言才有牙齿)', privacy.hrefHasSecrets, true);
	check('整机导出件 + 事故包里都没有那两个凭据', privacy.snapHasSecrets, false);
	check('导出件的 page 只剩 origin + path(查询串整段丢了)', /^http:\/\/127\.0\.0\.1:\d+\/?$/.test(privacy.page), true);
	check('导出件自带 redaction 声明,而且口径是"做减法"不是"已匿名化"',
		[privacy.redactionApplied, privacy.redactionSaysSubset], [true, true]);
	console.log(`     page = ${privacy.page}`);

	// ── 计数:清干净 → 手动标记一次 → 口径与落盘都要对 ──
	// ⚠️ 清计数之前先等守夜把 pending 结算掉:否则"触发"发生在 clearTally 之前、"结算"发生在之后,
	// 留存里多出一条而计数桶里没有它 —— `kept ≤ detected` 会在清空那一瞬假失败(实测偶发)。
	await evaluate(`(async () => {
		const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
		for (let i = 0; i < 20 && window.__perfHud.watch().pending !== null; i += 1) await sleep(300);
		return true;
	})()`);
	const before = await evaluate(`(() => {
		window.__perfHud.clearTally();
		window.__perfHud.clearIncidents();
		const row = window.__perfHud.tally(24 * 3600 * 1000);
		return { detected: row.detected, kept: row.kept, lost: row.lost };
	})()`);
	check('清干净之后:检测到 / 已保存 / 丢失 三个数都是 0', [before.detected, before.kept, before.lost], [0, 0, 0]);

	// 合并落盘是 2 秒一拍(markTallyDirty),所以这里要等过它 —— 等 1.2 秒会假失败。
	// 而"切现场"这一步(settleCapture)可能落在**这一拍之后**,所以等两拍(5 秒),
	// 否则读到的是上一次落盘那份(实测:存的是 coalesced,captured 还差一拍)。
	const after = await evaluate(`(async () => {
		const ok = window.__perfHud.capture('验收器:计数探针');
		await new Promise((resolve) => setTimeout(resolve, 5000));
		const row = window.__perfHud.tally(24 * 3600 * 1000);
		const stored = localStorage.getItem('dsh-perf-hud:tally:v1');
		const parsed = stored === null ? null : JSON.parse(stored);
		let storedCaptured = 0;
		for (const bucket of Object.values(parsed?.minute ?? {})) storedCaptured += bucket[1];
		return {
			captureOk: ok?.ok === true,
			detected: row.detected, triggered: row.triggered, captured: row.captured,
			coalesced: row.coalesced, kept: row.kept, lost: row.lost,
			storedBuckets: parsed === null ? 0 : Object.keys(parsed.minute ?? {}).length,
			storedCaptured,
		};
	})()`);
	check('口径在真页面上也成立:检测到 = triggered', [after.detected, after.triggered], [after.triggered, after.triggered]);
	// ⚠️ 这里原先用 `detected !== captured + coalesced` 来证明"两者不能相加" —— 数值一巧合就假红
	// (实测三轮里红一轮,而产品行为没问题)。改成直接钉**上下界**:切成现场的次数与留存条数
	// 都不可能超过检测次数;被并掉的触发(triggered)不在这里加一,两个数各有各的名字。
	check('切现场 / 留存的次数都不会超过检测次数',
		[after.captured <= after.detected, after.kept <= after.detected], [true, true]);
	check('真捕获进了桶(至少 +1)', [after.captured >= 1, after.detected >= 1], [true, true]);
	check('留存份数是另一个数:kept ≤ detected(它只多不少不了)', after.kept <= after.detected, true);
	check('计数落盘了(不是只在内存里)', after.storedBuckets >= 1 && after.storedCaptured >= 1, true);
	console.log(`     检测到 ${after.detected}(triggered ${after.triggered} · 切成现场 ${after.captured} · 同串触发 ${after.coalesced})· 已保存现场 ${after.kept} · 丢失 ${after.lost}`);

	// ── 诊断包:能力矩阵 / 候选原因 / 四个文件,而且凭据进不去 ──
	const pack = await evaluate(`(() => {
		const list = window.__perfHud.incidents();
		if (list.length === 0) return { none: true };
		const id = list[0].id;
		history.replaceState({}, '', '/?token=LEAK_PROBE_12345&api_key=LEAK_KEY_67890');
		const built = window.__perfHud.pack(id);
		const preview = window.__perfHud.preview(id);
		const text = built.files.map((file) => file.text).join(String.fromCharCode(10));
		const manifest = JSON.parse(built.files.find((file) => file.name === 'manifest.json').text);
		const incident = JSON.parse(built.files.find((file) => file.name === 'incident.json').text);
		const causes = window.__perfHud.causes(id);
		history.replaceState({}, '', '/');
		return {
			files: built.files.map((file) => file.name),
			hasSecret: text.includes('LEAK_PROBE_12345') || text.includes('LEAK_KEY_67890'),
			sections: ['## 1. 摘要', '## 2. 最可能的假设', '## 3. 缺失的证据', '## 4. 下一步验证', '## 5. 元信息']
				.filter((head) => built.files[1].text.includes(head)).length,
			manifest: [manifest.schemaVersion, manifest.capabilities.schema, manifest.redaction.applied.length > 0, manifest.notIncluded.length],
			incidentSchema: [incident.schema,
				Array.isArray(incident.context.missing) && incident.context.missing.every((item) => typeof item === 'object' && typeof item.code === 'string'),
				incident.context.diagnosis !== null && typeof incident.context.diagnosis === 'object',
				incident.evidence !== null && typeof incident.evidence.capabilities === 'object',
				incident.context.recorder === undefined && incident.incident.timeline === undefined],
			capLeaves: Object.keys(manifest.capabilities.renderer).length,
			previewFiles: preview.files.length,
			previewExcludes: preview.excludes.length,
			causeLeads: causes.map((item) => item.kind),
			causeShape: causes.every((item) => item.basis.length > 0 && item.limits.length > 0
				&& ['measured', 'inferred', 'unknown'].includes(item.provenance)),
		};
	})()`);
	check('诊断包:四个文件按固定顺序给出来', pack.files, ['manifest.json', 'summary.md', 'incident.json', 'README.md']);
	check('诊断包:凭据进不去(真 location 里塞了 token / api_key)', pack.hasSecret, false);
	check('诊断包:摘要五段齐全', pack.sections, 5);
	check('诊断包:manifest 带 schemaVersion / 能力矩阵 / 脱敏 / 不含清单',
		[pack.manifest[0], pack.manifest[1], pack.manifest[2], pack.manifest[3] > 0], [3, 2, true, true]);
	check('诊断包:能力矩阵 renderer 一组齐全(>= 6 个叶子)', pack.capLeaves >= 6, true);
	check('诊断包:真页面 incident.json 是 schema 4(结构化 missing / diagnosis / evidence,无旧路径)',
		pack.incidentSchema, [4, true, true, true, true]);
	check('诊断包:预览列出文件与排除项', [pack.previewFiles, pack.previewExcludes >= 3], [4, true]);
	check('诊断包:候选原因每条都带支持与限制、出处三档', pack.causeShape, true);
	console.log(`     包 = ${pack.files.join(' / ')} · 候选 ${JSON.stringify(pack.causeLeads)}`);

	// ── P1:ZIP 的真实字节验收(页面里生成的 ZIP 落盘,交给系统 unzip 判)──
	// 先造一条**带备注**的事故:否则"AI 包脱敏 / 完整包保留"这件事根本验不到。
	// ⚠️ 三件事都做过,才叫"样本真的落在手动标记这条路上":
	//   ① **先清掉页面里已有的事故**(`clearIncidents()`,不动计数桶):手动标记的 severity 是 **0**,
	//      而留存策略是"最差 10 + 每天最差 1" —— 上一轮验收器 / 上一张截图留下的 8~9 条真实卡顿
	//      会把这条标记**挤掉**(`keepIncident` → 'dropped'),那样样本根本不在清单里。
	//      ⚠️ 这一条正是"上次的残留让这次看起来对"的假绿灯:不清的话,`list.find(有备注的)` 会取到
	//      **别人留下的那条**,后面三条 ZIP 断言验的就不是这次的标记(实测:接在 shots.mjs 之后跑就翻车)。
	//   ② 手动标记会被**并进正在等的那一次**(`triggerCapture` 的 pending 分支),那样样本就没备注 ——
	//      产品代码把失败照实回出来了(`capture()` → `{ok:false, reason}`),所以**看返回值重试**,
	//      而不是"等 pending 空就立刻 capture"(等待期间守夜又自己触发一次,标记就被并掉)。
	//   ③ 取样本按 `capture().incident.id` 取回**刚标记那条**,不用"谁有备注就取谁"的启发式。
	await evaluate(`window.__perfHud.clearIncidents()`);
	const zipInfo = await evaluate(`(async () => {
		const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
		let row = null;
		// 冷启动的页面很忙:首屏卡顿会让守夜连续触发,pending 可能要挂十几秒才有空窗(实测最多 29 秒),
		// 所以上限给到 120 次(约 60 秒),而不是 30 秒就断言"抓不到"。
		for (let attempt = 0; attempt < 120 && row === null; attempt += 1) {
			// 先等自动捕获的后摇结束:手动标记会被并进 pending,那样样本不带备注。
			// 每次尝试前再清一次留存清单:severity=0 的手动标记会被"最差 10 条"挤掉。
			if (window.__perfHud.watch().pending !== null) {
				await sleep(500);
				continue;
			}
			window.__perfHud.clearIncidents();
			const result = window.__perfHud.capture('验收:带备注 token=SECRET_NOTE');
			if (result !== null && result !== undefined && result.ok === true && result.incident !== null && result.incident !== undefined) {
				// 结算(切片 → 留存 → 落盘)是异步的:手动标记回退 WATCH_REACTION_MS 之后还要等定时器。
				// 固定 sleep(300) 在繁忙页面里会抢跑 —— 轮询到它真的出现在留存清单里(最多 3 秒)。
				for (let wait = 0; wait < 20 && row === null; wait += 1) {
					await sleep(150);
					row = window.__perfHud.incidents().find((item) => item.id === result.incident.id) ?? null;
				}
			}
			if (row === null) await sleep(500);
		}
		if (row === null) return null;
		return { id: row.id, hasNote: row.note !== null && row.note !== undefined,
			ai: window.__perfHud.zip(row.id, { dropFreeText: true }), full: window.__perfHud.zip(row.id, { dropFreeText: false }) };
	})()`);
	check('ZIP:验收样本真的带备注(否则下面两条是空断言)', zipInfo === null ? false : zipInfo.hasNote, true);
	if (zipInfo !== null) {
		const aiPath = `${tmpdir()}/dsh-perf-hud-check-ai.zip`;
		const fullPath = `${tmpdir()}/dsh-perf-hud-check-full.zip`;
		writeFileSync(aiPath, Buffer.from(zipInfo.ai, 'base64'));
		writeFileSync(fullPath, Buffer.from(zipInfo.full, 'base64'));
		const probe = execFileSync('unzip', ['-t', aiPath], { encoding: 'utf8' });
		check('ZIP:系统 unzip 认它是合法压缩包(No errors detected)', /No errors detected/.test(probe), true);
		const listing = execFileSync('unzip', ['-l', aiPath], { encoding: 'utf8' });
		check('ZIP:包里就是那四份文件(顺序与清单一致)',
			['manifest.json', 'summary.md', 'incident.json', 'README.md'].filter((name) => listing.includes(name)),
			['manifest.json', 'summary.md', 'incident.json', 'README.md']);
		const aiIncident = execFileSync('unzip', ['-p', aiPath, 'incident.json'], { encoding: 'utf8' });
		const fullIncident = execFileSync('unzip', ['-p', fullPath, 'incident.json'], { encoding: 'utf8' });
		const aiSummary = execFileSync('unzip', ['-p', aiPath, 'summary.md'], { encoding: 'utf8' });
		check('ZIP:AI 包把备注置空并标 noteDropped,两个文件里都不出现原文',
			[JSON.parse(aiIncident).incident.note, JSON.parse(aiIncident).incident.noteDropped,
				/备注:已置空/.test(aiSummary), /SECRET_NOTE/.test(aiIncident + aiSummary)],
			[null, true, true, false]);
		check('ZIP:完整包保留备注正文,但里面粘的凭据照样被脱成占位符',
			[/验收:带备注/.test(fullIncident), /token=<redacted>/.test(fullIncident), /SECRET_NOTE/.test(fullIncident)],
			[true, true, false]);
		check('ZIP:两条路的包大小不一样(差的正是那段自由文本)', Buffer.from(zipInfo.full, 'base64').length > Buffer.from(zipInfo.ai, 'base64').length, true);
		console.log(`     真 zip:ai ${Buffer.from(zipInfo.ai, 'base64').length}B / full ${Buffer.from(zipInfo.full, 'base64').length}B · unzip -t 通过 · 四份文件齐全`);
	}

	// ── 本轮收尾:人话原因 / 展开区 / 两条导出路径 / 分享前预览 ──
	// 先把面板摆到主界面(这一屏才是普通用户看到的)
	await evaluate(`localStorage.setItem('dsh-perf-hud:collapsed','0'); localStorage.setItem('dsh-perf-hud:view:v1', JSON.stringify({ v: 1, view: 'main', devTab: 'frames', trendMs: 3600000 }))`);
	await reload();
	const mainText = await evaluate(`document.getElementById('dsh-perf-hud-root').innerText`);
	// 原因块有**两种如实形态**:给了人话线索,或者明确说"没有足够证据"。后者不是失败 ——
	// 手动标记的那条样本可能整段窗口都没有长任务 / LoAF(冷启动的空闲页就是这样),
	// 这时 `causeCandidates()` 返回空,面板按规则**不渲染**「为什么这样判断?」按钮(按钮按需出现)。
	// 以前这里假定"一定有候选",于是同一份代码在忙页面上绿、空闲页面上红(实测三轮两色)。
	const causeHuman = /某个脚本模块的耗时偏高|这一段时间里有较重的渲染任务|宿主进程那侧偏忙|缺少能解释这次停顿的 JS 证据/.test(mainText);
	const causeNone = mainText.includes('没有足够证据给出候选原因');
	// 原因块 2026-10-24 起没有「可能原因」眉标(从属关系由位置表达),所以改钉两件更有牙的事:
	// ① 两种形态互斥;② 「?」展开入口**按需出现** —— 有候选才有,没候选就没有。
	const whyShown = await hasAria(evaluate, '为什么这样判断?');
	check('主界面:原因块两种形态互斥,线索档与「?」展开入口同在,且不印包名',
		[causeHuman !== causeNone, whyShown === causeHuman, /@deepseek-ai\/|dsh-/.test(mainText)],
		[true, true, false]);

	if (causeHuman) {
		check('主界面:默认不铺展开区(支持 / 限制要先点开)',
			[mainText.includes('以下是原始证据'), whyShown], [false, true]);
		const why = await clickAria(evaluate, '为什么这样判断?');
		const expanded = await evaluate(`document.getElementById('dsh-perf-hud-root').innerText`);
		// 限制那一句**按候选类型不同**:脚本 / 长任务 / 宿主三类都带"不等于已定位根因",
		// 而「缺少 JS 证据」那条的限制是"没有 JS 证据",两者都算如实 —— 只钉住"限制存在且非空"。
		check('展开「为什么这样判断?」之后才给原始包名与支持 / 限制(要查的时候够得着)',
			[why, expanded.includes('以下是原始证据'), expanded.includes('支持:'), expanded.includes('限制:'),
				/不等于已定位根因/.test(expanded) || /没有 JS|证据不足|未归因/.test(expanded)],
			['clicked', true, true, true, true]);
		console.log(`     展开后片段 = ${JSON.stringify(expanded.slice(expanded.indexOf('以下是原始证据'), expanded.indexOf('以下是原始证据') + 120).replace(/\s+/g, ' '))}`);
	} else {
		check('没有候选原因时不渲染「为什么这样判断?」(按钮按需出现,不留点了没反应的动作)',
			[causeNone, mainText.includes('以下是原始证据'), whyShown], [true, false, false]);
	}

	// 分享前预览:点「导出诊断报告」不许直接下载,先摊清单(它是图标按钮,按 aria-label 点)
	const previewOpen = await clickAria(evaluate, '导出诊断报告');
	const previewText = await evaluate(`document.getElementById('dsh-perf-hud-root').innerText`);
	check('主界面导出先出预览:写明文件 / 备注已置空 / 本包不含,并给"生成并导出"与"取消"',
		[previewOpen, /导出预览/.test(previewText), /备注:已置空/.test(previewText), /manifest\.json/.test(previewText),
			previewText.includes('生成并导出'), previewText.includes('取消')],
		['clicked', true, true, true, true, true]);
	check('预览态不产生渲染错误', (await evaluate(`window.__perfHud.snapshot().errors.length`)), 0);
	const cancelled = await clickText(evaluate, '取消');
	const afterCancel = await evaluate(`document.getElementById('dsh-perf-hud-root').innerText`);
	check('取消之后预览收起(不留一个关不掉的卡片)', [cancelled, /导出预览/.test(afterCancel)], ['clicked', false]);

	// 两条导出路径在开发者详情里各有各的名字
	await clickText(evaluate, '开发者详情(技术数据)');
	await clickText(evaluate, '原始数据');
	const devText = await evaluate(`document.getElementById('dsh-perf-hud-root').innerText`);
	check('开发者详情把两条导出路径分开写:给 AI(脱敏、不含备注) / 完整技术导出(保留备注)',
		[/导出诊断包\(给 AI/.test(devText), /完整技术导出\(保留备注\)/.test(devText), devText.includes('复制导出预览')],
		[true, true, true]);

	// 面板正文里出现词典键名 = 那个文案少了词条(translate 退回 key)。逐视图扫一遍。
	const devLeaks = await evaluate(`document.getElementById('dsh-perf-hud-root').innerText`);
	check('开发者详情 / 原始数据这一屏没有漏成 key 的文案(引用的键都在词典里)',
		leakedKeys(devLeaks), []);
	await clickBack(evaluate);
	// 2026-10-24 起主界面没有「查看这次卡顿」按钮:整块事故行可点(`data-incident-open`)。
	const incidentOpen = await evaluate(`(() => {
		const node = document.querySelector('#dsh-perf-hud-root [data-incident-open]');
		if (node === null) return 'missing';
		node.click();
		return 'clicked';
	})()`);
	const incidentLeaks = await evaluate(`document.getElementById('dsh-perf-hud-root').innerText`);
	check('卡顿详情能从主界面的整块事故行进去(2026-10-24 起不再有「查看这次卡顿」按钮)', incidentOpen, 'clicked');
	check('卡顿详情这一屏也没有漏成 key 的文案',
		leakedKeys(incidentLeaks), []);
	await clickBack(evaluate);


	// ── 活过刷新:以**落盘的那份**为基准(活页面读数会继续涨) ──
	await reload();
	const revived = await evaluate(`(() => {
		const row = window.__perfHud.tally(24 * 3600 * 1000);
		return { detected: row.detected, captured: row.captured };
	})()`);
	check('刷新之后计数读回来了(跨刷新口径成立)',
		[revived.captured >= after.storedCaptured, revived.captured >= 1], [true, true]);

	// ── 折叠药丸那一格:说的是"检测 N 次",不是留存份数 ──
	await evaluate(`localStorage.setItem('dsh-perf-hud:collapsed', '1')`);
	await reload();
	const pill = await evaluate(`(() => {
		const text = document.querySelector('#dsh-perf-hud-root')?.innerText ?? '';
		const row = window.__perfHud.tally(24 * 3600 * 1000);
		const found = /检测 (\\d+) 次/.exec(text);
		return { text, detected: row.detected, kept: row.kept, shown: found === null ? null : Number(found[1]) };
	})()`);
	check('折叠药丸上出现「检测 N 次」那一格', pill.shown === null, false);
	check('药丸上的数与计数同一量级(DOM 允许落后一笔,但不会差一个数量级)',
		[pill.shown >= 1, pill.shown <= pill.detected + 5], [true, true]);
	console.log(`     药丸 = ${JSON.stringify(pill.text.replace(/\s+/g, ' ').trim())}`);

	check('全程面板 0 错误', await evaluate(`window.__perfHud.snapshot().errors.length`), 0);
	await evaluate(`localStorage.setItem('dsh-perf-hud:collapsed', '0')`);
});

console.log(failed === 0 ? 'ALL PASS(真页面)' : `FAILURES=${failed}`);
process.exitCode = failed === 0 ? 0 : 1;
