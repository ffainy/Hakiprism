<div align="center">
  <img src="./assets/logo.svg" alt="Hakiprism Logo" width="112" height="112" />
  <h1>Hakiprism</h1>
  <p><em>把每一次 Antigravity 对话折射成清晰可读的上下文棱镜——token 去向、提示词预算、文件与命令足迹、多代理舰队，一眼看个明白。</em></p>
  <p><strong>简体中文</strong> · <a href="./README.en.md">English</a></p>
</div>

调模型、改提示词、盯上下文的时候，最让人心里没底的就是「这一轮到底吃掉了多少 token、又被谁吃掉的」。**Hakiprism**（`Haki` + `prism`）是 **Haki\*** 家族的第三位成员，与 **Hakiaura**（界面/主题/小宠）和 **Hakimem**（跨会话记忆）并列，专为 Antigravity（App 2.0）打造原生、零 CDP 的上下文棱镜与诊断视图：它不碰 DevTools / CDP，也不依赖宿主 DOM 内部结构，直接读取 Antigravity 本地会话数据与 Language Server 状态，把跨会话的全局用量、当前对话的上下文棱镜、提示词预算体检、文件/命令活动和多代理舰队折射成清晰可读的工程洞察；想随手看一眼时，在任意对话里敲一句 `/prism`，就能把当前会话的上下文快照内联渲染在聊天里。

---

## 它能给你带来什么

- **全局全页总览（`MCP App · global`）**：`Today` / `7D` / `30D` / `All` 时间范围切换，Desktop / CLI 来源筛选（只读纳入 Antigravity CLI 会话）；6 项 KPI（总 Token、缓存命中率、会话与轮次、工具执行、活跃时长、API 参考估值）、按日堆叠 / 冰山 token 用量图、可点击筛选的 16 周活动热力图与 15 分钟活跃打卡图、Token 构成环图与前五模型分布、Top 工具/MCP、Top 技能、Top Shell 程序，以及 FTS5 全文检索会话墙与原地钻取；当 Language Server 提供配额数据时，还会显示账户配额斜线耗尽预测与重置周期视图（5h / 周窗口切片与模型明细），并支持独立「请求日志」视图（日期/模型/缓存档位/来源筛选、TTFT/综合与流式 TPS、单次成本）与本地自定义费率覆盖。

- **当前会话驾驶舱（`Sidecar · AUX_PANE`）**：自动锁定当前活跃的 `conversationId`（`assets/toolbar-icon.svg` 已按 Hakiaura 顶栏钉选规格备好），运行时以 2.5s 可见性感知 + ETag 增量刷新；上下文 / Token / 时延三组统计、缓存热/温/冷分级与冷启动恢复轨迹、异常告警条（HTTP 429 / 重试 / 首 Token 与工具长等待）、六段式当前上下文棱镜条（系统提示、工具 Schema、用户输入、注入/技能、思考/回复、工具结果），以及可叠加缓存命中率、TTFT、TPS、模型耗时并支持滚轮缩放 / 拖拽平移的 Step/Turn 总量与增量 SVG 时间线，自动标注压缩检查点、子代理/蜂群与工具退出码等里程碑。

- **请求日志与上下文压缩同步**：单会话与全局均提供独立请求日志表；`/compact` 压缩后通过修订缓存即时同步宿主状态流；宿主 `maxContextTokens` 作为窗口压力唯一分母，模型目录仅作参考注明。

- **`agy` CLI 状态栏适配器**：`scripts/statusline.mjs` 遵循官方 statusLine 契约，保守展示上下文占用、当前请求缓存率（含原因码）与配额分组，支持预览、安装、状态检查与安全卸载恢复，详见 [docs/CLI.md](docs/CLI.md)。

- **Context DNA 浏览器与 AGY 提示词预算审计**：按阅读顺序排布的 DNA 频谱条、分页分类浏览器与按需完整步骤展开；对最新 `gen_metadata` 做只读 protobuf 解码，结合宿主 `GetTokenBase` 精确数据与宿主 tokenGroups，拆解系统提示、工具 Schema、全局与插件规则（`AGENTS.md`）、系统提示章节、注入技能与 MCP 服务器的固定提示词开销，看清预算到底被谁吃掉。

- **文件活动、命令历史与多代理舰队**：聚合 Read / Write / Edit / Search 次数与估算 `+added/-removed` 行数，内置文件预览并屏蔽凭据等敏感文件；Shell 命令执行日志与程序分布（成功 / 失败 / 后台、退出码、输出预览）；子代理家族树（含任务合计 Token 与参考估值）、Swarm 面板视图与跨会话钻取。

- **内联聊天快照（`/prism`）**：在任意对话里敲 `/prism`，通过 `prism_snapshot` 把当前会话的上下文棱镜快照卡片直接渲染在消息上方，即时查看上下文压力、Token 拆分、缓存命中率与提示词开销。

- **双语界面与双主题实时同步**：内置 **English** 与 **简体中文**（`zh-CN`）两套文案，语言标签可随时切换并同步 `<html lang>`；同时响应 Antigravity 原生主题事件与 Hakiaura 的 `hakiaura-theme-vars` 实时主题桥，在深浅主题与现代 CSS 色彩空间之间保持同步。

---

## 安装与技术速览

- **环境要求**：Node.js `>= 22.5`（纯 ESM + 内置 `node:sqlite`，后端零运行时 npm 依赖、零原生编译；前端仅构建期使用 Preact + TypeScript + esbuild）。

- **校验、构建与测试**：

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm test
pnpm validate    # 等价于 agy plugin validate --strict .
```

- **本地开发挂载**：`dist/` 与 `sidecars/prism/public/` 是构建产物（已 gitignore），克隆后先执行 `pnpm build`。随后在 `~/.gemini/config/plugins.json` 中直挂源码父目录（Windows 下 Antigravity Language Server 会跳过 NTFS Junction，勿用 `mklink /J`）：

```json
{
  "entries": [
    {
      "path": "G:/_dev",
      "include_only": ["Hakiprism"]
    }
  ]
}
```

也可以直接 `agy plugin install .` 安装到本地 Antigravity 全局插件目录。

- **改完代码之后**：
  - 编辑 `src/ui/`：执行 `pnpm build` 后重新打开面板/视图即可，无需重启应用。
  - 编辑 `scripts/mcp-server.mjs`：在 MCP 设置中重载 `Hakiprism_prism`，或执行 `RefreshMcpServers`。
  - 编辑 `sidecars/prism/main.mjs`：把插件关掉再打开，或重启 Antigravity 以重启 sidecar 进程。

- **内部结构**（前后端共享一套 Preact 视图，经 esbuild 拆成 Sidecar 与 MCP App 两种传输产物）：
  - `src/core/`：纯 Node.js 数据引擎 —— `paths`、`pricing`、`summaries`、`transcript`、`ls-client`、`proto-wire`、`activity`、`index-db`、`quota`、`rate-quality`、`cli-usage`、`alerts`、`cache-health`、`context-ref`、`service`
  - `src/ui/`：共享的 Preact + TypeScript 界面 —— 双传输层（`transport-sidecar.ts`、`transport-mcp.ts`）、主题桥（`theme-sync.ts`）、i18n（`i18n/`，`zh-CN.ts` 会按 `en.ts` 全量键做类型检查）与各视图组件
  - `scripts/`：`build.mjs`（双 esbuild 流水线，同时产出 Sidecar 静态 UI 与单文件 MCP App HTML）、`mcp-server.mjs`（零依赖 stdio MCP 服务）与 `statusline.mjs`（`agy` CLI 状态栏适配器）
  - `sidecars/prism/`：`sidecar.json` 与 `main.mjs`（`sidecar_sdk` HTTP API、ETag、`/healthz` 看门狗）
  - `skills/prism/SKILL.md`：`/prism` 内联快照技能
  - `tests/`：`node:test` 单元、集成与 360 步压力测试
  - `assets/`：插件图标 `logo.svg` 与 Hakiaura 顶栏图标 `toolbar-icon.svg`

- **MCP 工具与技能**：`prism_open`（打开全局总览，可用 `conversationId` 直达指定会话）、`prism_snapshot`（在当前对话内联渲染上下文快照卡片）、`prism_query`（仅 App 内部使用的查询分发器）；技能 `/prism`。

- **构建体积与懒加载**：Sidecar 静态 UI 约 201 KB，单文件 MCP App HTML 约 712 KB；本地 WAL 增量索引位于 `${PLUGIN_DATA}/hakiprism-index.db`（默认 `~/.gemini/config/plugin-data/hakiprism/hakiprism-index.db`），3 会话有界 LRU 明细缓存（空闲 5 分钟淘汰），隐藏或空闲时零后台轮询；transcript 扫描按 64 KiB 分块与字节偏移增量续扫（25ms 时间片让出），遇到回退或截断自动重扫；SQLite 迁移走 `BEGIN IMMEDIATE` 就地升级并保留兄弟表。

- **界面语言（i18n）**：UI 文案位于 `src/ui/i18n/en.ts` 与 `src/ui/i18n/zh-CN.ts`，通过 `t('key', { vars })` 读取；核心引擎返回的固定文本在渲染时经 `src/ui/i18n/core-text.ts` 映射为本地化文案。初始语言按以下顺序决定：

  1. `?lang=zh` / `?lang=en` 查询参数（自动归一化 `zh-*` / `en-*`）
  2. `localStorage` 中的 `hakiprism.locale`
  3. 浏览器 `navigator.language`（无法识别时回退 `en`）

- **常用环境变量**：`HAKIPRISM_DATA_DIR`（覆盖插件数据目录，默认回退到 `PLUGIN_DATA`）、`HAKIPRISM_AGY_ROOT`（默认 `~/.gemini/antigravity`）、`HAKIPRISM_AGY_CLI_ROOT`（默认 `~/.gemini/antigravity-cli`）、`ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN`（Language Server RPC，默认 `127.0.0.1:5387`）、`HAKIPRISM_APP_HTML`（覆盖 MCP App HTML 路径）。

- **数据准确边界**：
  - **精确的宿主事实**：输入 / 缓存读取 / 缓存写入 / 输出 Token、思考与回复的输出拆分（经本地 LS RPC）、TTFT、仅按回复统计的流式 TPS（异常样本自动隔离）、并行工具墙钟时间并集、退出码、压缩检查点与子代理父子链接。
  - **近似值（`≈`）**：系统提示与消息内部子块的 Token 归因（会与提供方总数对齐），以及等价的 API 参考费用估算。
  - **宿主保留边界**：Antigravity 只在 `conversations/<id>.db` 最新的一行 `gen_metadata` 上保留完整的系统提示与工具 Schema；历史轮次仍可通过 `transcript*.jsonl` 与 LS 元数据查看。
  - **上下文分母唯一原则**：当前请求宿主回报的 `maxContextTokens` 是窗口压力百分比的唯一分母；模型厂商的上下文上限（如 Gemini 1M、Claude 4.6/5.5 1M 参考标签、GPT-OSS 120B 128K）仅作为独立参考注明，宿主未返回或返回非法值时百分比保持 `—`，绝不拿静态目录冒充分母，切模型后也不沿用旧模型上限。

- **文档**：指标口径与边界见 [docs/METRICS.md](docs/METRICS.md)，长对话与存储稳健性见 [docs/ROBUSTNESS.md](docs/ROBUSTNESS.md)，`agy` CLI 状态栏适配器见 [docs/CLI.md](docs/CLI.md)。

---

## Credits & 致谢

- **Haki\* 家族**：[Hakiaura](https://github.com/ffainy/Hakiaura)（Antigravity 界面 / 主题 / 小宠套件）与 [Hakimem](https://github.com/ffainy/Hakimem)（跨会话全局记忆插件）是 Hakiprism 的两位同门。界面实时深浅主题同步接入了 Hakiaura 的 `hakiaura-theme-vars` 主题桥，`assets/toolbar-icon.svg` 也按 Hakiaura 顶栏钉选规格准备；提示词预算审计还能识别 Hakimem 的 `SessionStart` / `PreInvocation` 注入与反思块。
