# OKA — Always-On Personal Agent

OKA 是一个以 **Rust Durable 内核** + **NSH 0.12.0 跨端 UI（Windows / Web）** 构建的常驻型个人智能体（Always-On Personal Agent）。后端提供单二进制 HTTP / SSE 服务端（`oka-server`）、持久化任务与决策状态机、工作区隔离与加密凭证 Vault；前端通过一套 TSX 界面同时运行 Windows 桌面端与 Web 端，支持桌面宽屏、窄屏移动布局以及侧边栏 `iframe` 嵌入。

## 核心特性

- **Rust Durable 内核**：基于 `oka-durable`、`oka-governor`、`oka-context`、`oka-runtime`、`oka-store` 的持久化执行引擎，支持任务队列、断点恢复、决策卡片审批、写入前快照、上下文压缩与全文检索。
- **跨端 NSH 0.12.0 UI 与灵动岛状态栏**：顶部集成双态 **灵动岛（Dynamic Island）**，基于 NSH 0.12.0 原生 UI 线程动效（`sharedBounds` / `sharedElement` / 原生手势拖拽回弹），实时呈现思考、工具调用、任务进度、待审批与完成态。
- **本机 BYOK 模式与多模型管理**：无需登录即可在「离线 / BYOK 模式」下直连自定义供应商，支持一键探索上游 `/models` 列表、搜索多选、随时编辑/新增，并在「设置 → 模型中心」与侧边栏徽章中快速切换当前模型；密钥加密写入本地 SQLite Vault，接口绝不回传明文 Key。
- **8 大厂商官方协议路由与联网搜索**：统一适配 OpenAI Responses / OpenAI Completions / Anthropic Messages / DeepSeek 等协议，支持 `planner` / `executor` 分离路由、`thinking_level` 推理强度控制与 `web_search` 模式（自动复用供应商 BYOK 密钥或原生搜索）。
- **云端多用户托管与三级 RBAC**：在 `mode = "server"` 下支持 `owner` > `admin` > `user` 三级权限隔离、租户独立工作区、Token 配额限制与账密管理；账号库默认使用内置 `accounts.sqlite`，也支持切换为 PostgreSQL。
- **侧边栏 `iframe` 嵌入**：支持通过 `frame_ancestors` 下发 CSP，配合 `POST /v1/auth/embed-token` 与 URL `#embed_token=<TOKEN>`（或 `postMessage`）安全嵌入其他宿主应用，前端加载后自动剥离 URL 令牌片段。
- **内置文档引擎与大文件传输**：内置 `docs_engine` 支持 `.xlsx` / `.csv` / `.docx` / `.pdf` 解析、生成与多工作表分页预览；单文件上传上限 50 MiB，大文件云端下载采用 60 秒单资源作用域票据。

## 仓库结构

| 路径 | 说明 |
| --- | --- |
| `crates/oka-protocol` | 前后端共享数据契约、事件、配置、权限与路由类型 |
| `crates/oka-store` | SQLite 工作区存储、BLAKE3 快照索引与 AES-GCM 加密 Vault |
| `crates/oka-ai` | 多厂商 LLM HTTP/SSE 协议客户端、KV 前缀缓存与参数规范化 |
| `crates/oka-durable` | Durable 会话/任务状态机、分支、循环守卫与事务引擎 |
| `crates/oka-governor` | 目标、定时计划（`Asia/Shanghai`）、实时监听与治理模型 |
| `crates/oka-context` | 上下文预算、记忆与检索裁剪 |
| `crates/oka-runtime` | 本地受控执行环境、工具集（读/写/编辑/检索/Shell）与沙箱策略 |
| `crates/oka-server` | Axum 正式服务端（鉴权/RBAC、多租户工作区、SSE、文档引擎、静态 Web 托管） |
| `crates/oka-mock` | 本机离线演示与界面联调 Mock 服务 |
| `ui/` | NSH 0.12.0 TSX 跨端前端（Windows / Web 共用）、单测与图标资源 |
| `deploy/` | 本机 / 云端配置模板（`*.example.toml`）与部署说明 |
| `docs/` | 内核与前端集成规格书、前后端接口交接文档 |
| `scripts/` | 仅保留发布构建脚本 `build-release.ps1` 与 Web 本地化脚本 `localize-web.mjs` |

> 本仓库仅包含源代码与配置模板。构建产物（`target/`、`dist/`、`*.exe`、`*.dll`、`*.zip`）、本地配置文件（`config.toml`、`cloud-config.toml`、`.env`）、运行时数据库（`*.sqlite*`、`*.db`）以及本地评测/附件目录均已在 `.gitignore` 中忽略。

## 环境要求

- **Rust 工具链**：支持 Rust 2024 edition（Cargo）
- **NSH**：`0.12.0`（用于前端类型检查、测试、运行与打包）
- **Node.js**：用于运行 `scripts/localize-web.mjs`

## 配置说明

1. **本机 BYOK 模式**：将根目录 [config.example.toml](config.example.toml)（或 [deploy/config.example.toml](deploy/config.example.toml)）复制为 `config.toml`，按需填写监听地址或取消注释预置供应商。也可以直接不填写供应商，启动后在前端「设置 → 模型中心」中配置并加密保存。
2. **云端多用户托管模式**：将 [deploy/cloud-config.example.toml](deploy/cloud-config.example.toml) 复制为 `config.toml`，设置 `mode = "server"`、高强度 `embed_secret`、`[owner]` 账号密码及托管 `[[providers]]`。

> **安全提示**：`config.toml` 已被 `.gitignore` 忽略，切勿将任何真实 API Key、数据库密码或 `embed_secret` 提交至代码仓库。

### 环境变量覆盖

`oka-server` 支持通过以下环境变量覆盖 `config.toml` 中的对应项：

| 环境变量 | 说明 |
| --- | --- |
| `OKA_CONFIG` | 指定配置文件路径（默认读取当前目录 `./config.toml`） |
| `OKA_BIND` | 监听地址（默认 `127.0.0.1:7788`） |
| `OKA_MODE` | 运行模式：`local`（本机 BYOK）或 `server`（云端托管） |
| `OKA_DATA_DIR` | 数据根目录（默认 `.oka-data`） |
| `OKA_EMBED_SECRET` | 会话令牌、iframe 嵌入令牌与下载票据 HMAC 密钥 |
| `OKA_FRAME_ANCESTORS` | 允许通过 iframe 嵌入的宿主来源（逗号或空格分隔） |
| `OKA_ACCOUNT_DB_URL` | 云端账号库 PostgreSQL 连接串（省略时使用内置 SQLite） |
| `OKA_OWNER_USERNAME` | 预设 `owner` 用户名（`server` 模式） |
| `OKA_OWNER_PASSWORD` | 预设 `owner` 密码（`server` 模式） |

## 本地开发运行

启动正式服务端（默认监听 `http://127.0.0.1:7788`）：

```powershell
cargo run -p oka-server
```

另开终端启动前端开发模式（任选 Web 或 Windows）：

```powershell
Set-Location ui
nsh run . --target web
# 或 Windows 桌面端：
nsh run . --target windows
```

如需仅体验前端界面与演示数据，也可启动离线 Mock 服务（默认 `http://127.0.0.1:3090`）：

```powershell
cargo run -p oka-mock
```

## 测试与打包

运行 Rust 工作区测试：

```powershell
cargo test --workspace
```

运行前端类型检查与离线单元测试：

```powershell
Set-Location ui
nsh check
nsh test --offline
```

在本地生成完整发布包（输出至已被忽略的 `dist/oka-release/`，包含 `oka-server.exe`、`web/oka/`、`windows/oka/oka.exe` 与脱敏配置模板）：

```powershell
./scripts/build-release.ps1
```

## 文档索引

- [前后端内核集成规格书](docs/oka-kernel-frontend-integration-spec.md)
- [前后端接口交接规划](docs/oka-前后端接口交接规划.md)
- [部署与启动说明](deploy/启动说明.txt)
- [界面图标素材说明](ui/assets/README.md)

## 隐私与安全

- 所有真实配置文件、密钥、令牌、数据库与用户附件均仅保留在本地或受控部署环境中，不随源码仓库分发。
- 后端 Vault 使用 AES-GCM 加密保存供应商密钥，所有查询接口均只返回 `hasKey` 等脱敏状态。
- 云端部署请务必在 Nginx / Caddy 后使用 HTTPS，并为 `/v1/events` SSE 接口关闭响应缓冲（如 `proxy_buffering off;`）。

## License

MIT License，详见 [LICENSE](LICENSE)。
