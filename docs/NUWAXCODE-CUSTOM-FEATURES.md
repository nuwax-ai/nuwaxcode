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
| 历史 OAuth / 凭据在白名单外触发模型枚举 | 仅检查 `disabled_providers`，`enabled_providers` 在 `provider.models` 等 hook 之后才过滤，导致被排除的 Copilot/DigitalOcean 仍发起外联请求 | `enabled_providers` / `disabled_providers` 在插件 `models` hook、环境变量、凭据与 custom loader 之前生效 | `packages/opencode/src/provider/provider.ts` | 将对应提供方放入允许列表（未限制时按显式登录行为执行） |
| OpenAI / xAI 历史 OAuth 劫持显式 `baseURL` | 存在 `openai` / `xai` OAuth 时，会注入 `oauth-dummy-key`、刷新第三方 OAuth token、把 OpenAI 请求改写到 `chatgpt.com/backend-api/codex/responses` 并裁掉非 Codex 模型 | 仅目标为官方 `https://api.openai.com` / `https://api.x.ai` 时启用 OAuth 传输与过滤；显式配置内网 `baseURL` 时保留原地址、原鉴权与完整模型列表 | `packages/opencode/src/plugin/openai/codex.ts`、`src/plugin/xai.ts`、`src/provider/provider.ts` | 使用默认官方地址时仍走 OAuth |
| `share: "disabled"` 对历史分享会话生效 | 仅环境变量 `OPENCODE_DISABLE_SHARE` 生效，数据库里曾分享过的旧会话在 `share: "disabled"` 下仍继续同步到 `opncd.ai` | `ShareNext` 同时检查配置 `share === "disabled"`，阻断初始化、同步、刷新与创建/删除远端请求 | `packages/opencode/src/share/share-next.ts` | 上游默认仍为 `"manual"`；政企内网建议在配置中显式设置 `"share": "disabled"` 或 `OPENCODE_DISABLE_SHARE=1` |
| 声明 `provider` 后的默认模型选择 | ACP 默认模型和服务端 `defaultModel()` 最近记录不限制为配置声明的 `provider`，存在残留 `opencode` 登录或 `model.json` 记录时会选中外部提供方 | 配置声明了 `provider` 时，ACP 与服务端 `defaultModel()`（含 `recent`）均只在声明的提供方中选默认模型 | `packages/opencode/src/acp/service.ts`、`src/provider/provider.ts` | 通过 `model` 字段或会话内显式切换仍可使用其他已加载提供方 |
| TUI 启动约 1 秒后检查更新 | 开启（`autoupdate` 不写视为开启），检查和安装的都是上游 opencode | 关闭 | `packages/opencode/src/cli/upgrade.ts` | 配置 `autoupdate: true` 或 `"notify"` |
| TUI 代码块高亮从 GitHub 下载 tree-sitter wasm | 注册后按需下载 | 不注册（markdown / js / ts 用内置 parser，不受影响） | `packages/tui/src/parsers-config.ts` | `OPENCODE_ENABLE_PARSER_DOWNLOAD=1` |
| 机器上没有 `rg` 时从 GitHub 下载 ripgrep | 自动下载 | 直接报错，提示安装或开开关 | `packages/core/src/ripgrep/binary.ts` | `OPENCODE_ENABLE_RIPGREP_DOWNLOAD=1` |

另外 arm64 Linux 的 ripgrep 改用 musl 静态版，并同步将内置下载版本从 15.1.0 升到 15.2.0（15.1.0 没有 `aarch64-unknown-linux-musl` 资产，上游原用 glibc 版在 Alpine 上下载后跑不起来）。

没有改动、仍然由用户配置或显式登录触发的联网行为：已通过 `auth.json` 登录且未被 `enabled_providers`/`disabled_providers` 排除的提供方（如 GitHub Copilot、DigitalOcean）的模型枚举、LSP / formatter 下载（配置里启用才会发生）、用户配置的 MCP server 和外部插件、`opencode auth login` 这类显式命令、agent 自己调用 webfetch（websearch 工具只在启用 exa / parallel 或使用 `opencode` 提供方时才注册）。

---

## 合并策略

1. **自建文件**（sandbox、types、instance 等）→ 保留 ours
2. **上游核心代码** → 整体取 upstream（`git checkout upstream/dev -- packages/opencode/src/`），再放回自定义文件
3. **上游删除但我们依赖的模块** → 从 git 历史恢复或重建
4. **依赖版本** → catalog 与 upstream 对齐
5. **自定义文件只有 ~20 个**，其余 200+ 差异来自 migration、i18n、lockfile 等
