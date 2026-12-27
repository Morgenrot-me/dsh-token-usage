# DR: dsh-go 原生界面适配作为独立 Cordis entry

Status: implemented

## Problem

插件原来的宿主半侧只有 `token-usage`、`token-usage-quota`、`token-usage-context-health` 三条 entry，界面全部在 Web 客户端；dsh-go 手机 App 的原生界面不执行 Web 客户端代码，因此手机上完全看不到配额胶囊、今日用量与费用。把 `dshGo` 处理直接塞进现有 entry 又有两个副作用：没有 dsh-go 桥的宿主会多一层 `ctx.inject(['dshGo'], ...)` 等待；dsh-go 插件检查器会加载主入口并因主入口强依赖 `ctx.logger` 而失败。

## Decision

新增独立 entry `@laoyuehanni/dsh-token-usage/dsh-go`（`src/quota/dsh-go-entry.ts`），在 `cordis.patch.yml` 里注册，并通过 `./dsh-go` 子路径暴露；包根导出 `.` 仍指向主入口 `lib/index.js`，确保 `token-usage` 主 entry 注册 `tokenUsageCore`，让 `token-usage-context-health` 等子组件能正常注入。清单 `dshGo` 声明一条 `composer.strip` 与两个 `panels`（「供应商额度」「今日用量」），原生视图由 `src/quota/dsh-go.ts` 的 `buildNativeQuotaView` / `buildNativeStripText` / `buildNativeUsageView` 生成。数据不复制凭据链、适配器或费用计算：原生 entry 在 `ctx.inject(['dshGo'], ...)` 内通过 `ctx.get('tokenUsageCore')` 读取主插件暴露的 `getQuotaOverview()`（由 `token-usage-quota` entry 在进程内注入）与 `getSidebarSummary()`（今日汇总，即网页侧栏卡片那份数据），60 秒轮询一次，面板刷新按钮传 `forceRefresh` 绕过配额缓存；密钥仍只由 `token-usage-quota` entry 读取。`getSidebarSummary` 的计算从 `createStatsRoute` 的 `fields=sidebar-summary` 分支抽成 `src/sidebar-summary.ts` 的 `readSidebarSummary()`，网页路由与原生面板共用同一实现。

## Alternatives considered

- **在 `token-usage-quota` 的 `apply()` 里直接 `ctx.inject(['dshGo'], mountDshGoQuota)`**：复用内存中的 `QuotaService` 实例、少一次跳转，但主入口无法被 dsh-go 检查器加载，且所有宿主都会挂上一条等待桥接的注入。为让上游维护者能持续用检查器验证原生界面，选择独立 entry。
- **原生 entry 用 `fetch` 调本机 `/token-usage/quotas` 与 `/token-usage/stats`**：第一版这样做，真机上恒为空——宿主的 `connection.admit` 对没有浏览器会话 cookie 的请求一律 401，而原生处理函数拿不到 cookie，也不应去伪造。改走进程内 `tokenUsageCore` 服务后既不过鉴权，也省掉本机 HTTP。
- **在原生 entry 里复制一份今日汇总计算**：会与网页侧栏的统计口径漂移（费用、预算、峰谷判定都在变），改为从路由分支抽函数共用。
- **复刻配额 HTTP 客户端在原生 entry 里直连供应商**：可以脱离 `token-usage-quota` 运行，但会重复凭据解析、适配器与安全边界，违背「不读密钥」的隔离原则，且两边结果容易漂移。
- **只做 Web 适配**：用户仍无法在手机原生界面看到额度与用量，不满足需求。

## Consequences

- 得：手机原生界面出现额度状态条、「供应商额度」面板与「今日用量」面板（请求数 / 费用 / Token 拆分 / 缓存命中 / Top 供应商 / 预算 / 峰谷状态），前者展示 GLM Coding Plan 等全部已配置订阅的窗口、百分比、进度条与重置倒计时；网页路由与原生面板共用同一份今日汇总实现；未装 dsh-go 桥的宿主不加载原生代码。
- 失：原生 entry 依赖主插件的 `tokenUsageCore` 服务先于它挂载（Cordis 服务就绪后 `ctx.get` 才有值，之前显示空态）；`token-usage-quota` 未启用时额度面板显示「暂无可用额度」；`TokenUsageCoreService` 契约多了一个 `getSidebarSummary` 方法，宿主实现必须同步提供。
