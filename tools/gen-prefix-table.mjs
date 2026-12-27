#!/usr/bin/env node
/**
 * 从 `client.model.js` 生成诊断 Skill §2.6 的 `missing:` 分类表(1.0 / S5,交付 7;schema 4 升级)。
 *
 *   node tools/gen-prefix-table.mjs           # 重写 SKILL.md 里的表
 *   node tools/gen-prefix-table.mjs --check   # 只核:文件与生成结果不一致就退出 1(CI 用这条)
 *
 * 为什么要有它:这张表以前是手抄的,抄过就会漂 —— 2026-11-07 第一次加"代码 vs 表"的双向断言时
 * 就抓到 `host-snapshot:` 与 `loaf-pkg:` 从进代码起就没进过表。schema 4 把 `missing` 从
 * `前缀:说明` 自由字符串改成 `{ code, category, detail }` 结构化对象后,**代码和类别都只有一个来源**:
 * `capabilityMissing()` 里的 `gap('code', 'category', 'detail')`。生成器从调用点抽 code 与可能的
 * category(条件表达式里的每个字面量都算),按类别分组出表;分类的中文标题与读法写在下面 CATEGORIES 里。
 */
import { readFileSync, writeFileSync } from 'node:fs'

const START = '<!-- prefix-table:start(由 tools/gen-prefix-table.mjs 生成,别手改) -->'
const END = '<!-- prefix-table:end -->'
const MODEL = new URL('../client.model.js', import.meta.url)
const SKILL = new URL('../skills/dsh-perf-diagnosis/SKILL.md', import.meta.url)

/** 五类枚举与给人看的标题/读法。顺序就是表的行序。 */
const CATEGORIES = [
	['unsupported', '平台 / 浏览器不支持', '这一层本来就没有,换数据源(longtask / DevTools)'],
	['disabled', '没开', '下一次按 `howToAdd` 开对应档位再抓;**这一条补不了**'],
	['not-observed', '这个窗口没发生 / 没到阈值', '不是故障,也不等于"没有 JS / 用户没操作"'],
	['structural', '结构上不采', '要这些只能走 DevTools / Chrome trace / 别的机器;别假装包里有'],
	['incomplete', '采集丢了 / 还没采到', '这一条的证据不完整;`recorder-cost` 的 0 是"空",不是"零成本"'],
]
const CATEGORY_IDS = new Set(CATEGORIES.map(([id]) => id))

/** 个别 code 的补充注记(不是分类判断,分类完全来自代码)。 */
const NOTES = {
	'loaf-scripts': '这一帧没有脚本',
	'host': '没有宿主快照',
	'host-snapshot': '有快照,但采在事故之前 / 之后,未必覆盖卡顿瞬间',
	'loaf-pkg': '这几条脚本没定到包名,detail 是没定到的原因分布',
	'host-cpuprofile': '没自动采',
	'recorder-cost': '`samples = 0`',
	'element-timing': 'DSH DOM 上没有 elementtiming,恒 0',
	'baseline': '跨机器 / 跨浏览器基线',
}

/** 代码里的 code → 可能的 category 集合。 */
function codeGaps() {
	const source = readFileSync(MODEL, 'utf8')
	const pushRe = /missing\.push\(\s*gap\(\s*'([a-z][a-z0-9-]*)'\s*,\s*([^,]+),/g
	const matches = [...source.matchAll(pushRe)]
	const pushes = (source.match(/missing\.push\(/g) ?? []).length
	if (pushes !== matches.length) {
		throw new Error(`client.model.js 里有 ${pushes - matches.length} 处 missing.push( 不是 gap('code', 'category', …) —— 先修代码,生成器不猜`)
	}
	const out = new Map()
	for (const [, code, categoryExpr] of matches) {
		const cats = [...categoryExpr.matchAll(/'([a-z-]+)'/g)].map((m) => m[1])
		if (cats.length === 0) throw new Error(`gap('${code}', …) 的 category 里找不到字面量枚举`)
		for (const category of cats) {
			if (CATEGORY_IDS.has(category) === false) throw new Error(`gap('${code}', '${category}') 不在五类枚举里`)
		}
		const set = out.get(code) ?? new Set()
		for (const category of cats) set.add(category)
		out.set(code, set)
	}
	return out
}

function table(gaps) {
	const rows = CATEGORIES.map(([id, label, how]) => {
		const examples = [...gaps.entries()]
			.filter(([, cats]) => cats.has(id))
			.map(([code]) => {
				const note = NOTES[code]
				return note ? `\`${code}:\`(${note})` : `\`${code}:\``
			})
			.join('、')
		return `| ${label} | ${examples} | ${how} |`
	})
	return ['| 类别 | 例子 | 读法 |', '|---|---|---|', ...rows]
}

function render(skill, gaps) {
	const start = skill.indexOf(START)
	const end = skill.indexOf(END)
	if (start === -1 || end === -1 || end < start) throw new Error(`SKILL.md 里找不到 ${START} / ${END} 标记`)
	return `${skill.slice(0, start + START.length)}\n${table(gaps).join('\n')}\n${skill.slice(end)}`
}

const gaps = codeGaps()
for (const code of Object.keys(NOTES)) {
	if (gaps.has(code) === false) throw new Error(`NOTES 里的 ${code} 已不再由代码生成 —— 删掉它`)
}
const before = readFileSync(SKILL, 'utf8')
const after = render(before, gaps)
const CHECK = process.argv.includes('--check')

if (CHECK) {
	if (after === before) {
		console.log(`✅ 前缀表与 capabilityMissing() 一致(${gaps.size} 个 code)`)
		process.exit(0)
	}
	console.error('❌ §2.6 的前缀表与生成结果不一致 —— 跑 `node tools/gen-prefix-table.mjs` 重写它')
	const a = before.split('\n')
	const b = after.split('\n')
	for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
		if (a[i] === b[i]) continue
		console.error(`   ${i + 1}: - ${a[i] ?? '(缺行)'}`)
		console.error(`        + ${b[i] ?? '(缺行)'}`)
		if (i > 0 && a.slice(0, i).filter((line, index) => line !== b[index]).length > 4) break
	}
	process.exit(1)
}

if (after === before) {
	console.log(`前缀表已是最新(${gaps.size} 个 code)`)
	process.exit(0)
}
writeFileSync(SKILL, after)
console.log(`✅ 已重写 §2.6 前缀表(${gaps.size} 个 code)`)
