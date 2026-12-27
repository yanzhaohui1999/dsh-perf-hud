#!/usr/bin/env node
/**
 * 把一份事故包(`perf-hud-incident-*.json`)渲染成人能读的样子。
 *
 *   node tools/inspect-incident.mjs <file.json> [--width 96] [--allow-slice]
 *
 * 两种输入都吃:
 *   ① **完整事故包**(`perf-hud-incident-*.json`,`kind: "perf-hud-incident"`):
 *      `incident` + `context`(阈值 / 缺失声明 / 补齐办法 / 读取说明)全在,四块输出都满;
 *   ② **事故切片**:只有 `{ incident, thresholds, redaction }` 三个键 —— 仓库自带的
 *      `tests/fixtures/incident-real.json` 就是这个形状(真页面 capture → report → 脱敏的切片)。
 *      工具**按形状自动识别**并照常渲染,但会先打一行"这是切片":切片里没有
 *      `context.missing` / `howToAdd` / `howToRead`,那几段空着**不代表这份证据没有缺口**。
 *      形状不在上面两种之内时按错误退出;确认它确实是切片(比如多带了备注键)再加 `--allow-slice`。
 *
 * 只读文件、不联网、不依赖任何包。输出四块:
 *   1. 头部与口径(触发原因、严重度、阈值、缺失声明、守夜层状态)
 *   2. 一条 ASCII 帧条带(█ >100ms · ▒ 50–100ms · · 正常 · _ rAF 挂起 · 空白 没采到)
 *   3. 三张表:窗口内的 longtask、LoAF 长动画帧、按耗时排序的脚本
 *   4. 末尾一句话汇总
 *
 * 它**不做归因推断** —— 只把事故包里的东西摊开,结论留给读的人(或 agent)。
 */
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const file = args.find((a) => a.startsWith('-') === false);
const widthFlag = args.indexOf('--width');
const WIDTH = widthFlag === -1 ? 96 : Math.max(40, Number(args[widthFlag + 1]) || 96);
const ALLOW_SLICE = args.includes('--allow-slice');

if (file === undefined) {
	console.error('用法:node tools/inspect-incident.mjs <perf-hud-incident-*.json | 事故切片.json> [--width 96] [--allow-slice]');
	process.exit(2);
}

let report;
try {
	report = JSON.parse(readFileSync(file, 'utf8'));
} catch (error) {
	console.error(`读不了这份文件:${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
}
const isObject = (value) => value !== null && typeof value === 'object' && Array.isArray(value) === false;
// 两种合法输入:完整包(kind 自描述)与切片({incident, thresholds, redaction})。切片要**明确标出来** ——
// 它没有 context.missing,静默当完整包渲染会让人把"切片没带这一栏"读成"这份证据没有缺口"。
const SLICE_KEYS = ['incident', 'thresholds', 'redaction'];
const isPack = isObject(report) && report.kind === 'perf-hud-incident';
const hasIncident = isObject(report) && isObject(report.incident);
const sliceShaped = hasIncident && Object.keys(report).every((key) => SLICE_KEYS.includes(key));
const slice = isPack === false && hasIncident && (sliceShaped || ALLOW_SLICE);
if (isPack === false && slice === false) {
	const kind = isObject(report) ? JSON.stringify(report.kind) : String(report);
	const keys = isObject(report) ? JSON.stringify(Object.keys(report)) : '—';
	console.error(`这不是事故包,也不是事故切片(kind=${kind},顶层键=${keys})。`);
	console.error('完整包要有 kind="perf-hud-incident" 与 incident 对象;');
	console.error(`切片是 {${SLICE_KEYS.join(', ')}} 三个键(仓库自带的 tests/fixtures/incident-real.json 就是它)。`);
	console.error('形状对不上、但确认它就是切片时,加 --allow-slice 强制按切片读。');
	process.exit(1);
}
if (isPack === true && hasIncident === false) {
	console.error('kind 写着 perf-hud-incident,但里面没有 incident 对象 —— 这份包不完整,先别按它下结论。');
	process.exit(1);
}

const incident = report.incident ?? {};
// 切片把 thresholds / redaction 放在**顶层**(它本来是 context 的两段);按同一形状喂给下面,
// 渲染代码只有一条路。切片没有 missing / howToAdd / howToRead —— 那三段后面会显式写"切片里没有"。
const context = slice === true
	? { thresholds: isObject(report.thresholds) ? report.thresholds : {}, redaction: report.redaction }
	: report.context ?? {};
const summary = incident.summary ?? {};
const frames = Array.isArray(incident.frames) ? incident.frames : [];
const loaf = Array.isArray(incident.loaf) ? incident.loaf : [];
const longTasks = Array.isArray(incident.longTasks) ? incident.longTasks : [];

const liveRows = frames.filter((row) => row.gap !== true);
const live = liveRows.map((row) => row.ms).sort((a, b) => a - b);
const busyMs = liveRows.reduce((sum, row) => sum + row.ms, 0);
// 包里没有 worstFrameJs / suspectedThrottle(改动之前采的、或从落盘读回的老包)就自己算一遍 ——
// 判据与 client.js 里那份一致,免得老证据只剩一堆数字。
const worstLive = liveRows.slice().sort((a, b) => b.ms - a.ms)[0];
const worstJs = (() => {
	if (worstLive === undefined) return 'none';
	const start = worstLive.t - worstLive.ms;
	const end = worstLive.t;
	const hasJs = longTasks.some((row) => row.at < end && row.at + row.ms > start)
		|| loaf.some((row) => row.t < end && row.t + row.dur > start);
	return hasJs ? 'js' : 'none';
})();
const neighboursMs = (() => {
	if (worstLive === undefined) return null;
	const index = frames.indexOf(worstLive);
	const around = frames.slice(Math.max(0, index - 5), index).concat(frames.slice(index + 1, index + 6))
		.filter((row) => row.gap !== true).map((row) => row.ms).sort((a, b) => a - b);
	return around.length === 0 ? null : Math.round(around[Math.floor(around.length / 2)] * 10) / 10;
})();
const suspectedThrottle = summary.suspectedThrottle !== undefined
	? summary.suspectedThrottle
	: worstLive !== undefined && worstLive.ms >= 500 && worstJs === 'none' && neighboursMs !== null && neighboursMs < 100;
const jsFromPack = summary.worstFrameJs !== undefined;

const pad = (text, size, align = 'left') => {
	const s = String(text);
	return s.length >= size ? s : align === 'right' ? s.padStart(size, ' ') : s.padEnd(size, ' ');
};
// 包里记了时区就用它;没记(改动之前采的旧包)就退回**读的人这台机器**的时区,并明确标出来 ——
// 猜时区比不显示更糟,但同一台机器上读自己的包时它是准的。
const packOffset = typeof incident.env?.utcOffsetMin === 'number' ? incident.env.utcOffsetMin : null;
const utcOffsetMin = packOffset === null ? -new Date().getTimezoneOffset() : packOffset;
/** ISO → 当时的本地墙上钟时间。包里没记时区(旧包)时返回 null,不猜。 */
const localTime = (iso) => {
	if (utcOffsetMin === null || typeof iso !== 'string') return null;
	const ms = Date.parse(iso);
	if (Number.isNaN(ms)) return null;
	return new Date(ms + utcOffsetMin * 60000).toISOString().slice(0, 19).replace('T', ' ');
};
const tzLabel = ` (UTC${utcOffsetMin >= 0 ? '+' : '-'}${Math.abs(utcOffsetMin) / 60}${packOffset === null ? ', 按本机时区折算 —— 包里没记' : ''})`;
/** 毫秒 → 人能读的时长(短了就秒,长了就小时)。 */
const spanText = (ms) => (ms >= 3600000 ? `${num(ms / 3600000, 1)} 小时` : `${num(ms / 1000, 0)}s`);
const num = (value, digits = 1) => (typeof value === 'number' ? String(Math.round(value * 10 ** digits) / 10 ** digits) : '—');
const sec = (ms) => `${ms >= 0 ? '+' : ''}${(ms / 1000).toFixed(1)}s`;
const rule = (title) => `\n── ${title} ${'─'.repeat(Math.max(0, WIDTH - title.length - 4))}`;

/** 脚本的 URL 现在放在 incident.urls 里(scripts[].u 是下标);旧包还是内联的 url。 */
function scriptUrl(script) {
	if (script === null || script === undefined) return '';
	if (typeof script.url === 'string') return script.url;
	const table = Array.isArray(incident.urls) ? incident.urls : [];
	return typeof script.u === 'number' && script.u >= 0 && script.u < table.length ? table[script.u] : '';
}

/** 合并批次 URL 太长:只留第一个包名 + 包数。 */
function shortUrl(url) {
	if (typeof url !== 'string' || url === '') return '—';
	const marker = url.indexOf('/plugins/??');
	if (marker === -1) return url.replace(/^https?:\/\/[^/]+/, '');
	const head = url.slice(marker + '/plugins/??'.length).split('&')[0];
	const parts = head.split(',');
	if (parts.length === 1) return `plugins/??${parts[0]}`;
	return `plugins/??${parts[0]}…(+${parts.length - 1} 包)`;
}

// ── 1. 头部 ────────────────────────────────────────────────────────────
const window0 = incident.window ?? {};
console.log(`\n事故 ${incident.id ?? '?'}${incident.restored === true ? '(读回)' : ''}  ·  ${localTime(incident.at) ?? incident.at ?? '?'}${tzLabel}${report.schema === undefined ? '' : `  ·  schema ${report.schema}`}`);
if (localTime(incident.at) !== null) console.log(`(机器可读的同一个时刻:${incident.at}  ·  导出于 ${report.exportedAt ?? '?'})`);
console.log(`${file}`);
if (slice === true) {
	console.log('⚠️ 这是**事故切片**(incident + thresholds + redaction),不是完整事故包:没有 manifest / context.missing / howToAdd / howToRead。');
	console.log('   下面「口径与缺失声明」那三段是**空的,不等于这份证据没有缺口** —— 要判读缺口请用完整包(面板「导出诊断包」或「导出诊断报告」)。');
}
console.log(rule('发生了什么'));
console.log(`触发原因   ${incident.cause ?? '?'}${incident.cause === 'loaf' ? '(长动画帧的 blockingDuration 超线)' : incident.cause === 'frame' ? '(帧间隔超线)' : incident.cause === 'manual' ? '(手动标记)' : ''}`);
console.log(`触发时刻   ${localTime(incident.at) ?? incident.at ?? '?'}${tzLabel}  ·  perf ${num(incident.atPerfMs)}ms`);
console.log(`严重度     ${num(incident.severity)}ms${incident.restored === true ? '   ⚠️ 这份是上次会话落盘读回的,perf 毫秒按 env.perfOrigin 对齐' : ''}`);
console.log(`窗口       ${window0.from ?? '?'} → ${window0.to ?? '?'}  (前摇 ${num(window0.preMs, 0)}ms + 后摇 ${num(window0.postMs, 0)}ms)`);
console.log(`保留状态   ${incident.kept ?? '?'}${incident.note === null || incident.note === undefined ? '' : `  ·  标记:${incident.note}`}`);
console.log(rule('汇总'));
console.log(`帧         ${num(summary.frames, 0)} 帧  ·  最差 ${num(summary.worstFrameMs)}ms${summary.worstFrameAt === undefined ? '' : ` @ ${summary.worstFrameAt}`}`);
console.log(`超线帧     >50ms ${num(summary.framesOver50Ms, 0)}  ·  >100ms ${num(summary.framesOver100Ms, 0)}  ·  rAF 挂起 ${num(summary.hiddenGaps, 0)}`);
console.log(`长动画帧   ${num(summary.loafEntries, 0)} 条  ·  累计 blocking ${num(summary.blockingMs)}ms`);
console.log(`longtask   窗口内 ${num(summary.longTasksInWindow, 0)} 条`);
console.log(`最差帧解释 ${worstJs === 'js' ? '有 longtask / LoAF 与它重叠' : '没有任何 longtask / LoAF 与它重叠'}  ·  前后帧中位 ${num(neighboursMs)}ms${jsFromPack ? '' : '  (包里没有这一栏,是本工具现算的)'}`);
if (suspectedThrottle === true) {
	console.log('⚠️ 疑似节流  最差这一帧没有 JS 证据、前后又都是健康帧 —— 更像浏览器把 rAF 节流/挂起了一次(遮挡、省电),而不是页面真的忙了这么久');
}
console.log(`页面       场景 ${summary.streaming === true ? '流式' : '空闲'}  ·  可见性 ${summary.visibility ?? '?'}  ·  DOM ${num((incident.env ?? {}).domNodes, 0)} 节点  ·  堆 ${num(((incident.env ?? {}).heapUsedBytes ?? 0) / 1048576)}MB  ·  插桩 ${(incident.env ?? {}).instrumented === true ? '开' : '关'}  ·  精确归因 ${(incident.env ?? {}).precise === true ? '开' : '关'}`);
const env = incident.env ?? {};
if (env.viewport !== undefined) console.log(`渲染环境   视口 ${env.viewport}  ·  DPR ${num(env.devicePixelRatio, 2)}  ·  逻辑核 ${num(env.hardwareConcurrency, 0)}  ·  UA ${String(context.userAgent ?? '').slice(0, 56)}`);

// ── 2. 帧条带 ──────────────────────────────────────────────────────────
console.log(rule(`帧条带(每个字符一格,共 ${WIDTH} 格 ≈ ${((window0.toMs - window0.fromMs) / WIDTH / 1000).toFixed(2)} 秒/格)`));
const from = window0.fromMs ?? 0;
const to = window0.toMs ?? 0;
const span = Math.max(1, to - from);
const cells = new Array(WIDTH).fill(null);
for (const row of frames) {
	const index = Math.min(WIDTH - 1, Math.max(0, Math.floor(((row.t - from) / span) * WIDTH)));
	const cell = cells[index];
	if (cell === null) cells[index] = { ms: row.gap ? 0 : row.ms, gap: row.gap === true, n: 1 };
	else {
		cell.n += 1;
		if (row.gap === true) cell.gap = true;
		else if (row.ms > cell.ms) cell.ms = row.ms;
	}
}
const bar = cells.map((cell) => {
	if (cell === null) return ' ';
	if (cell.gap === true && cell.ms === 0) return '_';
	if (cell.ms >= 100) return '█';
	if (cell.ms >= 50) return '▒';
	return '·';
}).join('');
console.log(bar);
{
	const at = incident.atPerfMs ?? 0;
	const axis = new Array(WIDTH).fill(' ');
	const put = (text, index) => {
		const start = Math.max(0, Math.min(WIDTH - text.length, index));
		for (let i = 0; i < text.length; i += 1) axis[start + i] = text[i];
	};
	put(sec(from - at), 0);
	put('▲ 触发', Math.max(0, Math.round(((at - from) / span) * WIDTH) - 3));
	put(sec(to - at), WIDTH - sec(to - at).length);
	console.log(axis.join('').trimEnd());
}
console.log('图例:█ >100ms · ▒ 50–100ms · · <50ms · _ rAF 挂起(不是卡顿)· 空白 没采到');

let windowP50 = null;
if (live.length > 0) {
	const pick = (p) => live[Math.min(live.length - 1, Math.floor(p * live.length))];
	windowP50 = pick(0.5);
	console.log(`分位: p50 ${num(pick(0.5))}ms · p90 ${num(pick(0.9))}ms · p99 ${num(pick(0.99))}ms · max ${num(live[live.length - 1])}ms · 在跑 ${num(busyMs / 1000)}s → ${num(busyMs > 0 ? Math.round((live.length * 1000 / busyMs) * 10) / 10 : 0)}fps${summary.p50 === undefined ? '' : `  (包内 summary: p50 ${num(summary.p50)} / p90 ${num(summary.p90)} / p99 ${num(summary.p99)})`}`);
}
// 会话基线:没有它,"最差帧 325ms" 判不出是这一段真的变坏了,还是这台机器一直这样
{
	const baseline = incident.baseline;
	if (baseline === null || baseline === undefined) {
		console.log('会话基线   (没有:旧版本的事故包不带这个字段)');
	} else {
		// 两种形状要分开判:尖刺看最差帧的倍数,慢性劣化看 p50。只看 p50 会把 983ms 的
		// 单帧尖刺判成"与平时一致"(实测踩过)。
		const p50Ratio = windowP50 === null || !(baseline.p50 > 0) ? null : windowP50 / baseline.p50;
		const worstRatio = typeof summary.worstFrameMs === 'number' && baseline.worstMs > 0 ? summary.worstFrameMs / baseline.worstMs : null;
		const spike = worstRatio !== null && worstRatio >= 2 && (p50Ratio === null || p50Ratio < 1.15);
		const verdict = spike ? `**单帧尖刺**:本窗口最差 ${num(summary.worstFrameMs)}ms 是会话其余部分最差(${num(baseline.worstMs)}ms)的 ×${worstRatio.toFixed(1)},而 p50 与平时一致`
			: worstRatio !== null && worstRatio >= 1.5 ? `明显差于平时(最差 ×${worstRatio.toFixed(1)})`
				: p50Ratio !== null && p50Ratio >= 1.5 ? `整段慢性劣化(p50 ×${p50Ratio.toFixed(2)})`
					: p50Ratio !== null && p50Ratio >= 1.15 ? `略差于平时(p50 ×${p50Ratio.toFixed(2)})`
						: '与本会话其余部分基本一致';
		console.log(`会话基线   其余 ${num(baseline.frames, 0)} 帧 · 覆盖 ${spanText(baseline.spanMs ?? 0)}(其中真的在跑 ${spanText(baseline.busyMs ?? baseline.spanMs ?? 0)} → ${num(baseline.fps)}fps)· p50 ${num(baseline.p50)}ms · p90 ${num(baseline.p90)}ms · 最差 ${num(baseline.worstMs)}ms`);
		if ((baseline.spanMs ?? 0) > 600000) {
			console.log(`⚠️ 基线横跨 ${spanText(baseline.spanMs)} 的墙上钟时间(中间有 rAF 挂起/后台时段),它是"这台机器这些帧的样子",不是一段连续观察 —— 倍数看趋势,别当精确值`);
		}
		// 基线太薄时(刚刷新不久)那个倍数没有意义 —— 明确说出来,别让人拿着 ×19 去改代码
		const thin = typeof baseline.frames === 'number' && baseline.frames < 200;
		console.log(`对比       ${verdict}${thin ? `\n⚠️ 基线只有 ${num(baseline.frames, 0)} 帧(刚刷新不久),这个倍数不可信 —— 隔几分钟再看这一段的绝对值` : ''}`);
	}
}

// ── 3. 表 ──────────────────────────────────────────────────────────────
console.log(rule('窗口内的 longtask(既有四条腿的明细)'));
if (longTasks.length === 0) console.log('(没有)');
for (const row of longTasks) {
	console.log(`  ${pad(sec(row.at - (incident.atPerfMs ?? 0)), 7, 'right')}  ${pad(`${num(row.ms)}ms`, 8, 'right')}  组件 ${pad(row.component ?? '—', 18)} 调度方 ${pad(row.owner ?? '—', 20)} 来源 ${row.source ?? '—'}`);
	if (row.subtreeComponent !== undefined && row.subtreeComponent !== null) console.log(`     子树腿 ${row.subtreeComponent}${row.domComponent === null || row.domComponent === undefined ? '' : `  ·  DOM 写入腿 ${row.domComponent}`}`);
}

console.log(rule('LoAF 长动画帧(blocking 才是"挡了多久")'));
if (loaf.length === 0) console.log('(没有:LoAF 未装,或这段窗口里没有长动画帧)');
const worstLoaf = loaf.slice().sort((a, b) => b.blocking - a.blocking).slice(0, 12);

// 长动画帧的时间去向(LoAF 的三个时间点)。这里重写一份是刻意的:工具要能单独跑,
// 不能 import client.js;判据与 client.js 的 frameSplit 一致。
const splitOf = (row) => {
	const total = typeof row.dur === 'number' && row.dur > 0 ? row.dur : null;
	if (total === null) return null;
	const renderStart = typeof row.renderStart === 'number' && row.renderStart > row.t ? row.renderStart : null;
	const styleStart = typeof row.styleAndLayoutStart === 'number' && row.styleAndLayoutStart > row.t ? row.styleAndLayoutStart : null;
	const head = renderStart === null ? total : renderStart - row.t;
	const render = renderStart === null ? 0 : (styleStart === null ? total - head : styleStart - renderStart);
	return { total, head, render, tail: Math.max(0, total - head - render) };
};
const pctOf = (part, total) => `${Math.round((part / total) * 100)}%`;
const splitBar = (split) => {
	const cells = 10;
	const n = (part) => Math.round((part / split.total) * cells);
	return `${'#'.repeat(n(split.head))}${'='.repeat(n(split.render))}${'.'.repeat(Math.max(0, cells - n(split.head) - n(split.render)))}`;
};
for (const row of worstLoaf) {
	const split = splitOf(row);
	const parts = split === null ? '' : `  拆 ${splitBar(split)} 脚本侧 ${pctOf(split.head, split.total)} · 渲染 ${pctOf(split.render, split.total)} · 样式+布局+绘制 ${pctOf(split.tail, split.total)}`;
	console.log(`  ${pad(sec(row.t - (incident.atPerfMs ?? 0)), 7, 'right')}  dur ${pad(`${num(row.dur)}ms`, 8, 'right')}  blocking ${pad(`${num(row.blocking)}ms`, 8, 'right')}  脚本 ${row.scripts.length} 个${parts}`);
}
if (loaf.length > worstLoaf.length) console.log(`  …共 ${loaf.length} 条,上面按 blocking 取前 ${worstLoaf.length} 条`);

{
	const totals = loaf.map(splitOf).filter(Boolean).reduce((acc, split) => ({
		total: acc.total + split.total, head: acc.head + split.head, render: acc.render + split.render, tail: acc.tail + split.tail,
	}), { total: 0, head: 0, render: 0, tail: 0 });
	if (totals.total > 0) {
		console.log(`  合计 ${splitBar(totals)} 脚本侧 ${pctOf(totals.head, totals.total)} · 渲染 ${pctOf(totals.render, totals.total)} · 样式+布局+绘制 ${pctOf(totals.tail, totals.total)}   (${num(totals.total)}ms,${loaf.length} 条)`);
	}
	console.log('       图例:# 脚本侧(任务+同步 JS)= 渲染(rAF 回调). 样式+布局+绘制 —— 绘制与合成**分不开**,最后一段是"剩下的都在这儿",别读成"样式布局占多少";要分开只能录 Chrome trace');
}

console.log(rule('按包汇总(脚本耗时归到包名)—— 这一层才是"是谁"'));
const packages = Array.isArray(incident.packages) ? incident.packages : [];
if (packages.length === 0) {
	console.log('(一条都没定到包名:看下面的 pkgVia 与缺失声明)');
} else {
	const coverage = summary.pkgCoverage;
	for (const row of packages.slice(0, 8)) {
		console.log(`  ${pad(`${num(row.ms)}ms`, 9, 'right')}  ${pad(`×${row.count}`, 5, 'right')}  ${row.pkg}`);
	}
	if (packages.length > 8) console.log(`  …共 ${packages.length} 个包`);
	if (coverage !== undefined) console.log(`  覆盖率 ${coverage.resolved}/${coverage.total} 条脚本有包名${coverage.resolved === coverage.total ? '' : ' —— 没定到的那几条见脚本表'}`);
}

console.log(rule('脚本(按耗时排序,取前 10)—— 这是"谁"'));
const scripts = [];
for (const row of loaf) for (const script of row.scripts) scripts.push({ at: row.t, ...script });
scripts.sort((a, b) => b.ms - a.ms);
if (scripts.length === 0) console.log('(没有脚本级归因:见下面的缺失声明)');
for (const script of scripts.slice(0, 10)) {
	const pkg = typeof script.pkg === 'string' && script.pkg !== '' ? script.pkg : null;
	const why = script.pkg === undefined || script.pkg === null ? (script.pkgVia === undefined ? '' : `[${script.pkgVia}]`) : '';
	console.log(`  ${pad(`${num(script.ms)}ms`, 8, 'right')}  ${pad(script.invokerType ?? '—', 16)}  ${pkg === null ? `${why} ${shortUrl(scriptUrl(script))}` : pkg}`);
	console.log(`            invoker ${script.invoker ?? '—'}${script.fn === null || script.fn === undefined ? '' : `  ·  fn ${script.fn}`}${script.charPos === null || script.charPos === undefined ? '' : `  ·  charPos ${script.charPos}`}${script.forcedMs > 0 ? `  ·  强制样式布局 ${num(script.forcedMs)}ms` : ''}`);
}

// ── 4. 口径与缺失 ──────────────────────────────────────────────────────
console.log(rule('口径与缺失声明'));
const thresholds = context.thresholds ?? {};
console.log(`阈值       触发 ${num(thresholds.triggerMs, 0)}ms  ·  间隙 ${num(thresholds.gapMs, 0)}ms  ·  前摇 ${num(thresholds.preMs, 0)}ms  ·  后摇 ${num(thresholds.postMs, 0)}ms  ·  保留 ${num(thresholds.keep, 0)} 次  ·  手动回退 ${num(thresholds.reactionMs, 0)}ms`);
const watch = context.watch ?? {};
console.log(`守夜层     录制 ${watch.recording === true ? '中' : '停'}  ·  LoAF ${watch.loaf ?? '?'}  ·  帧样本 ${num(watch.frameSamples, 0)}/${num(watch.frameBudget, 0)}(覆盖 ${num((watch.coveredMs ?? 0) / 1000)}s)  ·  捕获 ${num(watch.captured, 0)} 次(归并 ${num(watch.coalesced, 0)} · 丢弃 ${num(watch.dropped, 0)} · 读回 ${num(watch.restored, 0)})`);
console.log(`宿主       ${incident.host === null || incident.host === undefined ? '(没有宿主数据)' : `p99 ${num((incident.host.eventLoop ?? {}).p99)}ms  ·  快照年龄 ${num(incident.host.snapshotAgeMs, 0)}ms(正数=比事故更早采到)  ·  ${incident.host.at ?? '?'}`}`);
// 三段"包里带了什么"的清单:空数组与"根本没有这一栏"要分开说 —— 切片切掉了 context,
// 静默跳过会让人把"没带"读成"没有缺口"(这正是切片最容易造成的误读)。
const listOf = (value) => (Array.isArray(value) ? value : []);
const noneText = slice === true ? '(切片里没有这一栏 —— 不是"没有缺口")' : '(这份包没有给出这一栏)';
const missingLines = listOf(context.missing).map((item) => (typeof item === 'string' ? item : `${item.code}[${item.category}]:${item.detail}`));
const addLines = listOf(context.howToAdd);
const readLines = listOf(context.howToRead);
console.log('这次**没有**拿到:');
for (const line of missingLines) console.log(`  · ${line}`);
if (missingLines.length === 0) console.log(`  ${noneText}`);
console.log('要补的话:');
for (const line of addLines) console.log(`  · ${line}`);
if (addLines.length === 0) console.log(`  ${noneText}`);
console.log('读取说明:');
for (const line of readLines) console.log(`  · ${line}`);
if (readLines.length === 0) console.log(`  ${noneText}`);
console.log('');
