# nuwaxcode 自定义功能清单

> 相对于 opencode 官方 (anomalyco/opencode dev 分支) 的所有差异
> 更新于 2026-06-13，基于 v1.17.4 合并

---

## 1. Sandbox 安全模块（10 文件，全部自建）

沙箱环境下的路径隔离、工具权限控制、bash 命令守卫。

| 文件 | 说明 |
|------|------|
| `packages/opencode/src/sandbox/bash-helper.ts` | Bash 命令沙箱辅助 |
| `packages/opencode/src/sandbox/env.ts` | 解析 `NUWAX_AGENT_SANDBOX_CONFIG` 环境变量 |
| `packages/opencode/src/sandbox/error.ts` | 沙箱错误类型（`SandboxPathError`） |
| `packages/opencode/src/sandbox/index.ts` | 沙箱入口，导出所有子模块 |
| `packages/opencode/src/sandbox/path.ts` | 路径隔离：`resolveWritableRoots`、`isPathWritable` |
| `packages/opencode/src/sandbox/policy-sync.ts` | 同步沙箱策略（非 Effect 版） |
| `packages/opencode/src/sandbox/policy.ts` | Effect 版沙箱策略，`getSandboxPolicySync` |
| `packages/opencode/src/sandbox/tool-guard.ts` | 工具调用前的路径权限守卫 |
| `packages/opencode/src/config/sandbox.ts` | `Info` 类型定义（`sandbox_mode`, `writable_roots`） |
| `packages/opencode/script/verify-sandbox.ts` | 沙箱验证脚本 |
| `packages/opencode/test/sandbox/path.test.ts` | 路径测试 |
| `packages/opencode/test/sandbox/policy.test.ts` | 策略测试 |
| `packages/opencode/test/config/sandbox-schema.test.ts` | Schema 测试 |

## 2. ACP 系统提示（3 文件修改 + 1 新建）

通过 `_meta.systemPrompt` 在 ACP session 创建时传入自定义系统提示。

**数据流**：客户端 → `_meta.systemPrompt = { append: "..." }` → `newSession` 提取 → session state → `prompt` 传给 SDK

| 文件 | 类型 | 说明 |
|------|------|------|
| `packages/opencode/src/acp/types.ts` | 新建 | `ACPSystemPromptMeta` 类型（`string \| { append: string }`） |
| `packages/opencode/src/acp/session.ts` | 修改 | `Info` / `StoreInput` 加 `systemPrompt` 字段 |
| `packages/opencode/src/acp/service.ts` | 修改 | `newSession` 提取 `_meta`；`prompt` 传递 `system` 给 SDK |

## 3. 自定义系统提示词（9 文件修改）

`packages/opencode/src/session/prompt/` 下的提示词文件：

| 文件 | 说明 |
|------|------|
| `anthropic.txt` | Anthropic 模型专用 |
| `beast.txt` | Beast 模式 |
| `codex.txt` | Codex 模型专用 |
| `copilot-gpt-5.txt` | Copilot GPT-5 专用 |
| `default.txt` | 默认提示词 |
| `gemini.txt` | Gemini 模型专用 |
| `gpt.txt` | GPT 模型专用 |
| `kimi.txt` | Kimi 模型专用 |
| `trinity.txt` | Trinity 模型专用 |

## 4. 模型 & Provider 自定义（4 文件新建）

| 文件 | 说明 |
|------|------|
| `packages/opencode/src/provider/models-source.ts` | 自定义模型源加载逻辑 |
| `packages/opencode/src/provider/models.ts` | 自定义模型列表 |
| `packages/opencode/src/provider/schema.ts` | `ProviderID` / `ModelID` branded types |
| `packages/opencode/src/provider/index.ts` | Provider barrel re-export |

## 5. 实例 & 工具模块（2 文件新建/恢复）

| 文件 | 说明 |
|------|------|
| `packages/opencode/src/project/instance.ts` | `Instance` 对象（上游已删除），从 ALS context 暴露 `directory` / `worktree` |
| `packages/opencode/src/util/effect-zod.ts` | Effect-Zod schema 桥接 |

## 6. Barrel 文件（4 文件新建/恢复）

上游删除了 barrel re-exports，我们保留以支持旧 import 路径：

| 文件 | 说明 |
|------|------|
| `packages/opencode/src/config/index.ts` | Config barrel（re-export 所有 config 子模块） |
| `packages/opencode/src/util/index.ts` | Util barrel |
| `packages/opencode/src/util/log.ts` | 日志模块（上游迁移到 Effect services） |
| `packages/opencode/src/util/schema.ts` | Schema 工具 |

## 7. CI/CD & 发布脚本（11 文件）

| 文件 | 说明 |
|------|------|
| `.github/workflows/build-release.yml` | 标签触发（`v[0-9]*`）的全平台构建发布 |
| `.github/workflows/beta.yml` | 每小时自动同步 beta |
| `.github/workflows/publish.yml` | npm 发布工作流 |
| `release.sh` | 本地全量发版脚本 |
| `scripts/release-publish.sh` | npm 发布段脚本 |
| `scripts/sync-npmmirror.sh` | npmmirror 同步 |
| `scripts/update-models.ts` | 模型数据更新 |
| `packages/opencode/script/check-version-consistency.ts` | 版本一致性校验 |
| `packages/opencode/script/pkg-aliases.cjs` | 包别名 |
| `packages/opencode/script/verify-registry-complete.ts` | 注册表完整性校验 |
| `packages/opencode/script/postinstall.mjs` | 自定义 postinstall |

## 8. 文档（7 文件）

| 文件 | 说明 |
|------|------|
| `CHANGELOG-nuwaxcode.md` | 版本变更记录 |
| `CONFIGURATION.zh-CN.md` | 中文配置文档 |
| `README.zh.md` | 中文 README |
| `docs/NUWAXCODE-CUSTOM-FEATURES.md` | 本文件 |
| `docs/PERF-*.md` | 性能优化文档 |
| `docs/FILEWATCHER-INOTIFY-HANG-2026-12-01.md` | 文件监听（inotify 配额耗尽）导致 agent 启动卡死的排查记录与修复 |
| `packages/opencode/docs/model-acp-replay-retention.md` | ACP 模型回放保留文档（Batch 5 + 1.5c + 6：OPENCODE_MODEL 覆盖 / loaders / 信任选择 / provider 注册 + 回测） |

## 9. 环境变量支持

| 变量 | 文件 | 说明 |
|------|------|------|
| `OPENCODE_MODEL` | `src/config/config.ts` | **关键**：指定默认模型，见下方详细说明 |
| `OPENCODE_API_BASE` | `src/provider/provider.ts` | 自定义 API 基础 URL |
| `OPENCODE_API_KEY` | `src/provider/provider.ts` | 自定义 API Key |
| `OPENCODE_LOG_DIR` | `src/config/config.ts` | 日志目录 |
| `NUWAX_AGENT_SANDBOX_CONFIG` | `src/sandbox/env.ts` | 沙箱配置 JSON |
| `OPENCODE_MODELS_URL` | `packages/core/src/models-dev.ts` | 自定义模型列表 URL。只有设置了它才会从网络刷新模型目录，可用于内网镜像 |
| `OPENCODE_MODELS_PATH` | `packages/core/src/models-dev.ts` | 自定义模型列表本地路径 |
| `OPENCODE_ENABLE_PLUGIN_INSTALL` | `packages/core/src/flag/flag.ts` | 默认关闭。开启后启动时把 `@opencode-ai/plugin` 安装到各配置目录（访问 npm registry） |
| `OPENCODE_ENABLE_PARSER_DOWNLOAD` | `packages/core/src/flag/flag.ts` | 默认关闭。开启后 TUI 从 GitHub 下载 tree-sitter 语法用于代码块高亮 |
| `OPENCODE_ENABLE_RIPGREP_DOWNLOAD` | `packages/core/src/flag/flag.ts` | 默认关闭。开启后机器上没有 `rg` 时从 GitHub 下载 ripgrep |
| `OPENCODE_MAX_CONTEXT_TOKENS` | `src/provider/provider.ts` | 全局覆盖所有模型的上下文窗口（同时限制 `limit.input`）；优先级低于 provider/model 的 `max_context_tokens` options |
| `OPENCODE_MAX_OUTPUT_TOKENS` | `src/provider/provider.ts`、`src/effect/runtime-flags.ts` | 全局覆盖所有模型的输出 token 上限；优先级低于 provider/model 的 `max_tokens` options，与 `OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX` 同时存在时取较小值。旧名 `OPENCODE_MAX_TOKENS` 继续兼容 |
| `OPENCODE_CONFIG_CONTENT` | `src/config/config.ts` | JSON 格式的内联配置（mcp/permission 等）。nuwaxcode 路径下**不含 provider 块**——provider/model 由 nuwaxcode 从 `OPENCODE_MODEL` 注册（见下） |

### 模型下发流程（4 处自定义，易丢失，合并时必查）

**作用**：nuwaclaw 通过 `OPENCODE_MODEL` 下发引擎模型（如 `openai-compatible/glm-5`）。完整链路（选模型 + 执行）由 4 处自定义改动组成，缺一不可——丢失任一会报 `没有可用的模型：尚未配置任何模型提供方`（2026-12-12 之前是回退 `opencode/big-pickle`，见第 12 节）或执行报 `Internal error: OpenCode service failure`。upstream v1.17.4 sync 曾一次性冲掉全部 4 处。

> 前提：nuwaclaw nuwaxcode 路径下发的是原始 model（无 `provider/` 前缀）+ `OPENCODE_CONFIG_CONTENT` 不含 provider 块，故 provider/model 注册必须在 nuwaxcode 侧完成。

**改动位置**：

| 文件 | 改动 | 丢失症状 |
|------|------|----------|
| `src/config/config.ts` | `loadInstanceState` 末尾：`OPENCODE_MODEL` 覆盖 `result.model` + 注册 `result.provider[pid].models[mid]` | 选模型报“没有可用的模型” / 执行 service failure |
| `src/provider/provider.ts` | `custom()` 含 `openai-compatible` / `anthropic-compatible` loader（从 env autoload + getModel） | provider 不实例化 |
| `src/acp/service.ts` | `defaultModelFromConfig` 信任 configured 优先返回（v1.2.0 行为） | 选模型报“没有可用的模型” |

**合并检查清单**：
- [ ] `config.ts` 末尾同时设 `result.model` + 注册 `provider[pid].models[mid]`
- [ ] `provider.ts` `custom()` 含两个 compatible loader
- [ ] `service.ts` `defaultModelFromConfig` 信任 configured 优先
- [ ] 全用 Effect API；环境变量不存在时行为不变

**回测 + 详细代码片段**：见 `packages/opencode/docs/model-acp-replay-retention.md`（Batch 5 + 1.5c + 6，含每处代码 + 6.3 回测：无 provider 块跑握手断言 `currentValue=glm-5` + `stopReason=end_turn`）

## 10. 依赖版本差异

| 包 | opencode 官方 | nuwaxcode | 原因 |
|----|--------------|-----------|------|
| `effect` | 4.0.0-beta.74 | 4.0.0-beta.74 | 已同步 |
| `drizzle-orm` | 1.0.0-rc.2 | 1.0.0-rc.2 | 已同步 |
| `@opentui/core` | 0.3.4 | 0.3.4 | 已同步 |
| `@ai-sdk/amazon-bedrock` | 4.0.112 | 4.0.112 | 已同步 |
| `@ff-labs/fff-bun` | 0.9.4 | 0.9.4 | 已同步 |
| `effect` (root deps) | 无 | `catalog:` | 强制 hoisting，解决 bundler 解析 |

## 11. 其他差异

| 类别 | 文件数 | 说明 |
|------|--------|------|
| DB migration | ~40 | nuwaclaw 集成产生的 migration（upstream 没有） |
| i18n | 18 | console 多语言文件有微调 |
| UI theme | 8 | 主题颜色/样式微调 |
| SDK gen | 3 | SDK 重新生成的类型文件 |
| bun.lock | 1 | lockfile 差异（registry URL、hoisting） |

## 12. 默认零第三方网络请求（政企版，2026-12-12）

上游在启动和运行时会主动访问 models.dev、registry.npmjs.org、GitHub、opencode.ai，或在存在历史登录/历史会话状态时暗中绕过内网配置，政企环境不允许。下面改动把默认行为和历史状态路径收口为零隐藏外联，需要联网的行为都改成显式开关。合并上游后逐项核对。

| 行为 | 上游默认 | nuwaxcode 默认 | 改动位置 | 重新开启 / 说明 |
|------|----------|---------------|----------|----------|
| 刷新 models.dev 模型目录 | 读缓存，之后每小时刷新 | 只用编译期内嵌快照（设了 `OPENCODE_MODELS_PATH` 则读该文件） | `packages/core/src/models-dev.ts` | 设置 `OPENCODE_MODELS_URL` 指向内网镜像 |
| 启动时把 `@opencode-ai/plugin` 装进各配置目录 | 每次启动后台 npm install | 不安装 | `packages/opencode/src/config/config.ts`、`config/tui.ts` | `OPENCODE_ENABLE_PLUGIN_INSTALL=1` |
| 无显式配置时加载 `opencode` / `opencode-go` 提供方 | 无凭据时自动加载免费模型，且设 `OPENCODE_API_KEY` 会同时自动加载 `opencode` 与 `opencode-go`（请求发往 opencode.ai） | 均不自动加载（包括仅设 `OPENCODE_API_KEY` 用于 `openai-compatible` 时）；没有可用模型时 `ProviderNoProvidersError` 报中文原因 | `packages/opencode/src/provider/provider.ts`、`src/acp/service.ts` | 在 `opencode.json` 显式写 `provider.opencode` / `provider["opencode-go"]` 配置块或通过 `auth.json` 登录 |
| 历史 OAuth / 凭据在非目标提供方触发模型枚举或刷新 | 仅检查 `disabled_providers`，`enabled_providers` 在 `provider.models` 等 hook 之后才过滤；未配提供方或混合自定义端点配置时，历史 Copilot/DigitalOcean/GitLab 凭据仍触发公网模型发现或 token 刷新 | `enabled_providers` / `disabled_providers` 前置生效；列表期远程模型发现与 GitLab OAuth 主动刷新改为 opt-in（仅当配置显式引用该提供方、未配置显式 `options.apiKey` 或环境变量 API key 且既无自定义提供方端点也无任意单模型自定义端点时执行） | `packages/opencode/src/provider/provider.ts`、`src/plugin/github-copilot/copilot.ts` | 在 `provider`/`model`/`enabled_providers` 中显式配置且指向官方端点、未设 API key 时执行 |
| OpenAI / Anthropic / xAI / Copilot / GitLab 历史凭据劫持与网关逃逸 | 存在历史 OAuth 或混合配置时，自定义端点或显式 `options.apiKey`/环境变量 API key（`OPENAI_API_KEY`/`XAI_API_KEY`/`GITLAB_TOKEN` 等）仍会被 OAuth 劫持；启用 `OPENCODE_EXPERIMENTAL_NATIVE_LLM=true` 时 native runtime 忽略 `OPENAI_BASE_URL`/`ANTHROPIC_BASE_URL`（含使用 `@ai-sdk/openai`/`@ai-sdk/anthropic` 的自定义 `opencode-*` 提供方）并可能对单模型自定义端点复用 OAuth fetch；自建 GitLab（及使用 `gitlab-ai-provider` 的提供方级或单模型级 `models.<id>.provider.npm` 别名如 `gitlab-team`）仅配 `instanceUrl`/`GITLAB_INSTANCE_URL`、同时残留旧 `baseURL`/`api`、目录快照带 `gitlab.api`（`OPENCODE_MODELS_PATH`）、省略 `provider.env` 且存在旧 `auth.json` key 或仅在单模型 `models.<id>.provider.api` 配内网地址时仍会发往 `gitlab.com` / `cloud.gitlab.com` 或发送旧密钥；`OPENAI_BASE_URL`/`ANTHROPIC_BASE_URL` + `*_API_KEY` 会被 `auth.json` 旧 `api` 凭据或目录默认公网 `api`（含自定义 SDK 别名）覆盖；`provider.<id>.api` 搭配单模型公网覆盖时 `getSmallModel` 仍选到公网小模型 | 统一由 `providerConfiguredEndpoint`（GitLab 及 `gitlab-ai-provider` 别名优先 `instanceUrl`，兼容目录与模型级 `npm`）、`resolveModelBaseURL` / `resolveModelEndpoint` 与按提供方 / SDK `npm` 包匹配的 `Provider.envBaseURL` / `envApiKey` 决定有效端点与环境密钥；native LLM（`native-runtime.ts`/`session/llm.ts`，保持 `native-request.ts` 为纯转换）按 `model.api.npm` 同步解析 `OPENAI_BASE_URL`/`ANTHROPIC_BASE_URL` 及 `${ENV}` 模板（含自定义 `opencode-*` 提供方），并在自定义端点下禁用 OAuth `providerFetch`；存在更高优先级提供方端点或 SDK 环境变量端点时，按模型 `m.api.npm` 清除目录继承的官方公网 `model.api.url`（含仅在 `models.<id>.provider.npm` 声明 `gitlab-ai-provider` 的别名，同时在仅配 `provider.<id>.api` 时保留该内网 `api` 而不被环境变量覆盖），仅保留显式单模型 `models.<id>.provider.api` 与非官方托管网关（如 `opencode` 的 `https://opencode.ai/zen/v1`）；显式 `options.apiKey`、环境变量 API key（含省略 `provider.env` 时 SDK 原生读取的 `GITLAB_TOKEN`/`OPENAI_API_KEY`/`ANTHROPIC_API_KEY`）或自定义端点均优先于历史 OAuth/旧 `auth.json` 凭据；自建 GitLab 及所有 `gitlab-ai-provider` 别名未显式配置 `aiGatewayUrl`/`GITLAB_AI_GATEWAY_URL` 时均自动将内网实例派生为 `aiGatewayUrl`，显式配置的 `aiGatewayUrl` 即使与 `instanceUrl` 同值也在单模型覆写 `provider.api` 时保留；GitLab 双端点（`instanceUrl` + `aiGatewayUrl`）同时纳入 `getSmallModel`、OAuth 剥离与 `modelEndpointOrigin` 判定 | `packages/opencode/src/provider/provider.ts`、`src/session/llm.ts`、`src/session/llm/native-runtime.ts`、`src/session/llm/native-request.ts`、`src/session/prompt.ts`、`src/plugin/openai/codex.ts`、`src/plugin/xai.ts`、`src/plugin/github-copilot/copilot.ts` | 指向官方端点且未配 `options.apiKey` 或环境变量 API key 时仍走 OAuth |
| 会话分享默认关闭（阻断历史已分享会话后台上传） | 缺省视为 `"manual"`，且仅环境变量 `OPENCODE_DISABLE_SHARE` 生效；旧库里曾分享过的会话在省略 `share` 或配置 `share: "disabled"` 时仍会向 `opncd.ai` 后台同步 | 默认关闭分享（须显式配置 `share: "manual"` / `"auto"` 或 `OPENCODE_AUTO_SHARE=1` 才启用），`ShareNext`、`SessionShare` 与 TUI 命令菜单统一收敛，旧共享会话不再自动同步 | `packages/opencode/src/share/share-next.ts`、`src/share/session.ts`、`packages/tui/src/routes/session/index.tsx` | 显式设置 `share: "manual"` 或 `"auto"`（`OPENCODE_DISABLE_SHARE=1` 始终强制关闭） |
| 默认模型、会话恢复与服务端配置重载同步 | 空配置下残留 `auth.json` 登录会自动成为默认模型；禁用提供方、切换内网配置、仅改动默认模型端点（模型 ID 不变）或重载/关闭期间并发调用 `prompt`、`setSessionConfigOption`/`setSessionMode`、`loadSession`/`resumeSession`/`closeSession`、同名 MCP 在 A→B→A 间来回切换、跨时钟偏移/混版客户端乱序、`closeSession` 传输失败、服务端重启换 epoch 或关闭后延迟到达/在途回退 SSE 的 `POST /mcp` 时，旧会话或已打开的 ACP 连接仍可能继续使用/回写旧公网模型、跳过切回内网 MCP、用旧公网 MCP 覆盖服务端配置、在关闭后继续发出回退 SSE GET 或复活已关闭会话 | 空配置下仅 `config`/`env` 来源提供方参与自动默认选择；ACP `resolveRestoredModel` 与服务端 `SessionPrompt.currentModel` 共享 `Provider.customEndpointModelsFromConfig` / `Provider.modelEndpointOrigin`（含环境变量端点、`${ENV}` 展开与官方默认源归一化），先校验模型仍在可用目录再保留同提供方同端点切模型选择；ACP `Agent` 正确实现 `@agentclientprotocol/sdk` 所需的 `unstable_resumeSession` / `unstable_closeSession` 协议入口以接通 `session/resume` 与 `session/close`；ACP `Directory` 使用 `FSUtil.resolve` 规范化目录键并以四元组 epoch 独立追踪全局/目录失效（避免 `server.instance.disposed` 后 `global.disposed` 被吞），订阅 `GlobalBus` 与远端 SSE 的失效事件（含 SSE 重连）即时失效缓存；`snapshotConfigSignature`/`snapshotConfigChanged` 同时追踪默认模型端点 origin、活动模型端点 origin 与提供方 `source` 变化；`ACPService` 通过会话级 `KeyedMutex`、独立拆分的 `snapshotSeq`/`stateOpSeq`/`mcpOpSeq` 与无淘汰上限的在途取消令牌 `inFlightSessionOps` 在锁内重读最新会话状态、避免模式/effort/prompt 变更误压制并发 `load/resume` 的内网 MCP 注册，并阻止已被超越或早于 `closeSession` 的迟到操作覆盖状态、注册旧 MCP 或复活已关闭会话；`registerMcpServers` 取消跨调用历史去重集合（改为单次调用内按名称去重），确保 A→B→A 切回正常重注册；服务端 `mcpOrderLayer` 在请求入口统一签发进程内单调 `(x-opencode-mcp-epoch, x-opencode-mcp-seq)` 响应头（彻底摆脱客户端时钟偏移），ACP 在操作开始时选取同一 `epoch` 内的最早票据，并在读取历史消息前确定注册代次。有票据的旧操作在服务端重启后会收到 409，重新发起 ACP 会话操作后才能用新票据注册，并在 `closeSession` 发送 `x-opencode-mcp-close: 1` 由服务端自签关闭水位，且已下发 MCP 的会话在 `/abort` 失败时拒绝静默确认并保留 `pendingCloseAborts` 供重试；服务端 `MCP.add`/`invalidateSession` 严格隔离服务端代次域与旧版墙钟域（旧版墙钟关闭水位不阻塞新版 `resume`，而一旦服务端代次注册或关闭生效，触及已受保护注册或关闭范围的旧版及无版本请求，以及过期 `epoch` 请求，均以 HTTP 409 Conflict 快速失败，绝不覆盖内网配置、不穿越关闭水位、也不假成功返回 200），并在关闭或新版本到来时立即中止在途 MCP 连接（含握手、`tools/list` 与本地 stdio 握手），通过受控 `fetch` 与传输/工具列举前守卫彻底阻断关闭后的回退 SSE `GET` 与 `tools/list`；该中止只作用于在途注册，已注册成功的目录级 MCP 客户端不因注册它的会话关闭而失效，`x-opencode-mcp-close-seq` 为空白时视为未携带关闭水位 | `packages/opencode/src/acp/agent.ts`、`src/acp/directory.ts`、`src/acp/event.ts`、`src/acp/service.ts`、`src/mcp/index.ts`、`src/server/routes/instance/httpapi/server.ts`、`src/server/routes/instance/httpapi/groups/mcp.ts`、`src/server/routes/instance/httpapi/handlers/mcp.ts`、`src/server/routes/instance/httpapi/handlers/session.ts`、`src/provider/provider.ts`、`src/session/prompt.ts` | 显式声明 `provider`/`model`/`enabled_providers`、设置环境变量或在会话内显式切模型时生效；注：已在重载前离开 ACP 发出并在途延迟的带显式 `model` HTTP prompt 请求超出 ACP 本地锁边界，若需在重载瞬间阻断仍保留在目录中的公网模型，需在配置中禁用/移除对应公网提供方或由服务端协议增加配置版本校验 |
| TUI 启动约 1 秒后检查更新 | 开启（`autoupdate` 不写视为开启），检查和安装的都是上游 opencode | 关闭 | `packages/opencode/src/cli/upgrade.ts` | 配置 `autoupdate: true` 或 `"notify"` |
| TUI 代码块高亮从 GitHub 下载 tree-sitter wasm | 注册后按需下载 | 不注册（markdown / js / ts 用内置 parser，不受影响） | `packages/tui/src/parsers-config.ts` | `OPENCODE_ENABLE_PARSER_DOWNLOAD=1` |
| 机器上没有 `rg` 时从 GitHub 下载 ripgrep | 自动下载 | 直接报错，提示安装或开开关 | `packages/core/src/ripgrep/binary.ts` | `OPENCODE_ENABLE_RIPGREP_DOWNLOAD=1` |

另外 arm64 Linux 的 ripgrep 改用 musl 静态版，并同步将内置下载版本从 15.1.0 升到 15.2.0（15.1.0 没有 `aarch64-unknown-linux-musl` 资产，上游原用 glibc 版在 Alpine 上下载后跑不起来）。

没有改动、仍然由用户配置或显式操作触发的联网行为：通过 `opencode auth login <url>` 写入的 `wellknown` 远端配置源（`config.ts` 启动时会拉取 `<url>/.well-known/opencode`，属显式企业配置源授权）、在 `opencode.json` 显式引用且指向官方端点且未配 `options.apiKey` 的提供方（如 GitHub Copilot、DigitalOcean、GitLab）的模型枚举、LSP / formatter 下载（配置里启用才会发生；`OPENCODE_DISABLE_LSP_DOWNLOAD=1` 对 TypeScript / Biome 的 npm 自动安装同样生效）、用户配置的 MCP server 和外部插件、`opencode auth login` 这类显式命令、agent 自己调用 webfetch（websearch 工具只在启用 exa / parallel 或使用 `opencode` 提供方时才注册）。

以下历史状态/配置也被视为用户显式授权，会继续自动联网（合并上游时不要误删，但需要知道它们的存在）：

- **console 账号登录**：通过 `opencode account login` 主动登录后，启动/读取配置会使用该登录状态刷新 token 并拉取账号远程配置（`/api/config`、`/api/orgs`、`/api/user`），TUI 启动也会读取账号组织列表。这属于用户主动登录授权的账号功能，不是隐藏外联。
- **`config.references` 的 git 来源**：PluginBoot 时会对配置的仓库执行 `git clone/fetch`（未指定时默认 `https://github.com/...`）。
- **`config.instructions` 的 http/https URL、`config.skills.urls`**：配置了远端地址后，处理 prompt / 构建 skill 目录时会抓取。
- **未内置于二进制的 provider npm SDK**：显式配置或启用此类提供方后，首次构造语言模型时会从 npm registry 安装该 SDK（内置 SDK 列表见 `BUNDLED_PROVIDERS`）。

---

## 合并策略

1. **自建文件**（sandbox、types、instance 等）→ 保留 ours
2. **上游核心代码** → 整体取 upstream（`git checkout upstream/dev -- packages/opencode/src/`），再放回自定义文件
3. **上游删除但我们依赖的模块** → 从 git 历史恢复或重建
4. **依赖版本** → catalog 与 upstream 对齐
5. **自定义文件只有 ~20 个**，其余 200+ 差异来自 migration、i18n、lockfile 等
