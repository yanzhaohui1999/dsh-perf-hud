# v1.1.0

1.1 是「把偶发卡顿抓得更全」的一版:默认采集档不变,导出包 `schemaVersion` 不变,无破坏性变更。

## 新增

- **可见冻结**:页面可见时 rAF 被挂起 ≥1s,不再被当成普通 gap 静默剔除;这类事故带 `gapReason:"visible-freeze"` 与 `summary.visibleFreezeMs / visibleFreezeFrames`,同批补 `refreshHz`(按非 gap 帧估的刷新率)和 `budgetMisses`。旧字段 `gap:true` / `worstFrameMs` / `hiddenGaps` 语义不变。
- **武装窗口**:卡顿详情里的「武装 60 秒」;窗口内临时打开深录 + 精确归因,宿主每 10 秒采一段 CPU profile(最多 12 段),下一次过线的卡顿自动带 `env.armed` 和文件 / 行号,宿主可用时再带 `incident.timeline[]`。超时、取消、关 HUD、关深录都会还原到窗口前的档位。
- **30 天趋势**:按天聚合活跃分钟、帧 p50/p99、最差帧、流式 / 空闲秒与事故数,只留 30 个日历日,存在独立键 `dsh-perf-hud:history:v1`;主界面「最近趋势」下画 30 天 sparkline。不存原始帧,不占 3MiB 事故留存。
- **打开耗时**:点会话行 → 正文就绪(正文节点出现 + ≥1200 字符 + 该行选中)的耗时;最近 20 次 + p50/p95,主界面显示一行 `打开 1.4s`。只读正文字符数,不读内容,也不记标题 / ID。
- **后台宿主采样**:设置页开关(默认关);宿主每 5 分钟采 1 秒、内存留最近 3 段,客户端每 10 秒续租约;事故取重叠段填 `timeline[].mode:"ambient"`。与手动采样 / 武装窗口单飞,优先级 手动 > 武装 > 后台。

## 修复

- **npm 页面裂图 / 死链**:`docs/` 不进包,1.0.0 起 npm 上的截图与相对链接一直是裂的。两份 README 的 8 处截图改 `raw.githubusercontent.com` 绝对 URL,41 处相对引用改 GitHub 绝对地址;新增 `tools/check-readme-links.mjs`(图 / 链接必须绝对或随包,页内锚点必须有同名标题),接进 CI 与 release 工作流。

## 未真机验证(照实标注)

1. **武装窗口**:宿主侧 `armed` 路由只有 `tests/host.mjs` 的假 inspector 证据;重启 `dsh web` 后的真实分段采样、开销与覆盖率还没跑。
2. **后台宿主采样**:真宿主重启后的实际开销、1 秒段对卡顿窗口的命中率、设置页排版未验。
3. **30 天趋势 / 打开耗时**:真页面观感、浏览器配额行为、36.7MB 会话端点与 7 天 dogfooding 未验;打开耗时只有一次 12.8K 字符会话的真页面样本。
4. **事故 `timeline` 双端现场**:REVIEW §2 #11 的老债,真实卡顿的宿主 + 页面双端现场仍未采到;现有证据来自夹具与自测。这条不是 1.1 新增,但同样没验。

## 门禁

- 943 条离线断言(attribution 11 / logic 806 / host 100 / compat 17 / replay 9)+ 离线渲染冒烟 + 文档 / README 链接 / 发货清单 / 前缀表全绿。
- `npm pack`:39 个文件(本地 502.2 kB / CI 打包 510.0 kB);发布由 `release.yml` 在 GitHub Release 上走 OIDC Trusted Publishing,带 provenance。

**完整变更**:https://github.com/yanzhaohui1999/dsh-perf-hud/compare/v1.0.0...v1.1.0
