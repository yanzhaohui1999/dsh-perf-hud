# dsh-perf-hud · 2026-11-15
**前提修正**:已发 **1.0.0**(11-08,tag + GitHub Release + npm provenance),不是 0.9.0;未推提交 **9 个**(不是 4),`origin/main` 落后 0。

## 待办
**能立刻做(≈1 小时,都在发版路径上)**
1. `version` 1.0.0 → **1.1.0**(v1.0.0 之后 32 提交:7 feat / 5 fix,不能走 patch)
2. CHANGELOG `## [Unreleased]` → `## [1.1.0] - 2026-11-15`(内容已齐,含 943 条)
3. README 徽章 `v1.0.0 已发布` → v1.1.0(2 min);REVIEW §1 #5 包体 433.9 kB → 495.7 kB
4. `README_EN` 补 1.1 五项(武装窗口 / 30 天趋势 / 打开耗时 / 后台宿主采样 / 可见冻结),现 0 覆盖 ≈40 min

**需真机 / 需设计(发布后可补,Release note 须照实写)**
5. 武装窗口 `armedStart/armedGet/armedStop` 真宿主验证(须重启 `dsh web`,1 h)
6. 后台宿主采样真开销与现场命中率(2 h)
7. 30 天趋势 / 打开耗时 真页面 + 7 天 dogfooding(数天)
8. REVIEW §2 #11 `incident.timeline` 双端现场(需可复现卡顿,半天起)
**不做**:状态守卫正则改 AST(AGENTS 明写「靠评审,不靠断言」)· 上游 423ms `Response.json`(rc.3 已不可复现)· 每插件 CPU/堆(perf-lens 地盘)

## 就绪度
| 维度 | 结论 |
|---|---|
| 版本号 | ❌ 停在已发布的 1.0.0,未 bump |
| CHANGELOG | ⚠️ 内容齐(943 条)但头是 `[Unreleased]`,无版本标题 |
| 测试 | ✅ 943 条全绿(11/806/100/17/9)+ 冒烟,0 skip;两半 `node --check` OK |
| 打包 | ✅ 38 文件 / 495.7 kB;无截图、`tests/`、node_modules、.e2e |
| 文档 | ⚠️ 中文 README 齐;`README_EN` 缺 5 项;徽章停在 1.0.0 |
| CI | ⚠️ 有 ci + release,`origin/main` 全绿(末次 11-08);但 9 个未推提交改了 ci/release.yml + 新增 `scripts/check-plugin-manifest.mjs`,**从没在 CI 跑过** |
| 未推提交 | 9 个(11-08~11-13):fix 2 / docs 4 / chore 2 / ci 1;比上次的 4 个多 5 个(11-12~11-13),0 behind,可快进 |

## 结论:差几步就能发(≈1 小时)
1. 改 1–4 → `npm test` + `npm pack --dry-run` 复跑(本地已全绿)
2. 推 11 个提交(**需你点头**,外发先问)
3. 打 `v1.1.0` tag → GitHub Release → `release.yml` OIDC 自动 publish
4. Release note 照实列第 5–8 条「真机未验证」,不写成已验证

**建议版本号 1.1.0**(minor:5 个新特性、0 破坏性变更、`schemaVersion` 未升)
