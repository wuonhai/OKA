# OKA — Always-On Personal Agent

OKA 是一个采用 **Go 单二进制后端** 与 **React 19 / TypeScript / Tailwind CSS v4 前端** 构建的常驻型个人智能体（Always-On Personal Agent）。后端围绕零 C 依赖部署、低内存多租户隔离、持久化执行状态机与全链路安全边界重新设计；前端提供统一响应式的 Web 工作台，支持桌面宽屏、窄屏移动视图以及宿主应用侧边栏 `iframe` 嵌入。

## 核心工程优势（Go 重构架构）

相比重型编译链路与复杂的跨端绑定层，Go 重构版 `oka-server` 在开发效率、运行开销与工程可靠性上带来直接收益：

- **极速编译与零 C 依赖单二进制**：使用 `CGO_ENABLED=0`（纯 Go `modernc.org/sqlite`），本地全量构建仅需 **~1.3 秒**，产出单一静态可执行文件（**19.63 MB**），无需安装 C 工具链、动态库或运行时环境即可在 Windows / Linux 上开箱运行。
- **高并发低开销多租户架构**：借助 Go 原生 Goroutine 调度与引用计数租户池（`HostPool`），每工作区按需懒加载独立 SQLite WAL 读写分离连接池（4 读 + 1 写），空闲自动驱逐并回收事件环形缓冲区，100 租户冷启动仅 **~968 ms**（**9.68 ms / 租户**）。
- **微秒级提示词前缀与高吞吐事件总线**：通过原子版本号驱动的内存 `WirePrefixCache`，~100K Token 上下文的命中装配低至 **4.30 µs / op（3 次分配，零 SQL 查询）**；内置循环缓冲区 + 字节预算的 SSE `EventRingHub` 在 128 订阅 × 2,000 帧扇出测试下可达 **606 万投递/秒**。
- **流式低内存 I/O 与安全隔离**：64 MiB 大文件上传采用 `MultipartReader` 单趟直落盘（峰值堆内存增量 **0.66 MiB**，零临时文件泄漏）；配合 Go 原生 `os.OpenRoot` 工作区边界、DNS-pinning 防 SSRF 客户端与跨平台沙箱，将安全边界直接收敛进服务端内核。
- **极简运维与双模部署**：支持 `local`（单机 BYOK 直连）与 `server`（云端多用户托管 + 三级 RBAC + 原子配额预扣）两种模式，内置 `accounts.sqlite`，也可无缝切换至 PostgreSQL。

## 整体架构

```mermaid
flowchart LR
  subgraph Client["Web 前端 (React 19 + TS + Tailwind v4)"]
    UI["聊天工作台 / 灵动岛 / 预览弹窗 / 设置中心"]
    Store["细粒度 Store + rAF 流式合批 + 会话隔离"]
    SSE["SSE 客户端 (after_seq / Last-Event-ID / resync)"]
  end

  subgraph Server["Go 服务端 (oka-server, CGO_ENABLED=0)"]
    API["HTTP API & SSE 网关 (严格 CORS / Gzip / 限流)"]
    Auth["三级 RBAC + 原子配额预扣 + 会话/嵌入令牌"]
    Agent["持久化执行引擎 (turn_entries / CallMemo / 压缩)"]
    Gov["主动事件治理 + CJK BM25 记忆 + 定时唤醒"]
    Runtime["跨平台沙箱 / os.OpenRoot 工具 / SSRF 防护"]
    Docs["64 MiB 流式文档引擎 (TXT/CSV/MD/DOCX/XLSX/PDF)"]
    Channels["渠道网关 (个人微信 iLink / 飞书 WebSocket)"]
    Pool["多租户 HostPool (SQLite WAL 读写分离 + Vault)"]
  end

  UI --> Store
  Store --> API
  SSE <--> API
  API --> Auth
  API --> Agent
  API --> Gov
  API --> Docs
  API --> Channels
  Agent --> Runtime
  Agent --> Docs
  Agent --> Pool
  Gov --> Pool
  Channels --> Agent
```

## 核心设计亮点

### 1. 持久化执行引擎与崩溃恢复
- **事务化运行日志**：通过 `turn_entries`、`call_memos`、`idempotency_keys` 与 `thread_compactions` 表将每轮对话、工具参数、工具结果与幂等键持久化落盘；重复提交同一 `idempotencyKey` 直接返回缓存结果，避免重复执行与重复扣费。
- **分级工具调用与重启恢复**：将工具划分为安全只读类与副作用/外发类。执行前提交 `intent_committed` 意图记录，执行后回写结果；若进程在副作用工具执行中途异常退出，重启恢复时自动挂起为待人工确认决策卡片，绝不盲目重复执行。
- **线程级串行与优雅停机**：按 `(workspaceID, threadID)` 串行化运行令牌并包裹异常恢复，避免并发回合重叠；收到停机信号后按「停 HTTP 监听 → 取消根上下文 → 关闭渠道长连接 → 排空活跃任务 → 关闭数据库连接」顺序退出。

### 2. 稳定提示词前缀与非破坏性上下文压缩
- **字节稳定前缀缓存**：系统静态指令与排序后的工具定义固定不变，附件形态在入库时冻结，动态上下文（称呼、已启用技能摘要、有界记忆片段）统一追加在尾部 `<system-reminder>`；结合原子版本号缓存，显著提升上游 KV-Cache 命中率并降低热路径装配开销。
- **非破坏性压缩与熔断保护**：压缩不删除用户可见聊天记录，而是推进 `active_head_seq` 并自动对齐工具调用与工具结果配对边界；内置上下文溢出紧急压缩重试、截断输出保护、规范化参数循环守卫与流式退化熔断。

### 3. 多租户存储、原子配额与安全边界
- **SQLite WAL 读写分离与连接自愈**：全部 PRAGMA 固化在 DSN 连接串内，配备 4 连接只读池与单连接写入池，补齐热点索引与过期会话定时清理；`EventRing` 支持 SQLite `event_log` 回放、2 MiB 字节上限与慢消费者 `resync_required` 缺口通知。
- **原子配额与认证加固**：回合启动前通过 `BEGIN IMMEDIATE` / `FOR UPDATE` 执行 `ReserveQuota` 预扣并限制单账号并发回合，回合结束按实际消耗结算；支持登录限流（剥离 TCP 端口）、常量时间口令验证、Vault 加密存储与主密钥持久化（`.oka_master.key`）。
- **纵深防御**：
  - 使用 Go 原生 `os.OpenRoot` 与路径规范化校验杜绝符号链接/目录逃逸，并拦截 `.env`、`id_rsa`、`*.pem` 等敏感文件；
  - 共享 DNS-pinning + 跳转重校验 HTTP 客户端统一拦截内网、回环、链路本地、IPv4 映射 IPv6 与 `100.64.0.0/10` 地址；
  - 跨平台沙箱：Linux 优先使用 `bwrap`（最小 `/etc` 只读挂载、`--cap-drop ALL`、`--unshare-net`），Windows 使用 Win32 Job Object（进程数/内存上限与关闭回收）+ 环境变量严格白名单 + 运行时断网守卫；
  - 回合级污点外发屏障：读取不可信网页或外部附件后，如尝试触发命令执行、文件写入或外发动作，自动挂起待审批卡片。

### 4. 主动事件治理、透明记忆与常驻定时任务
- **事件治理器**：内置纯同步治理状态机，支持暂停开关、来源白名单、去重窗口、并发票据上限、人类优先执行槽位与事务化 Outbox 退避投递。
- **透明 Markdown 记忆**：支持 `SHA-256` 内容哈希、14 天删除墓碑、中英文 bigram BM25 检索、写/删前自动全量快照与事务级真实回滚；工作区写前快照同步支持真实文件恢复。
- **常驻定时唤醒**：支持一次性、周期与 Cron 表达式，启动时自动扫描工作区恢复唤醒索引，到期任务可自动唤醒已闲置淘汰的租户并批量抢占执行窗口。

### 5. 大文件流式文档引擎、多渠道接入与现代 Web 前端
- **64 MiB 文档与多格式预览**：上传流式直落盘，大文件仅向模型注入紧凑句柄并配合 `inspect_document` 按关键词流式检索；DOCX/XLSX 内置 ZIP 炸弹检测（260 MiB 伪造/膨胀包 `< 1 ms` 拦截）、稀疏坐标解析与工作表分页预览，支持生成并一键保存 `TXT / CSV / Markdown / DOCX / XLSX / PDF`。
- **多账号独立渠道绑定**：内置个人微信 iLink Bot（直连 `ilinkai.weixin.qq.com` 实时扫码与后台长轮询，HTTP/1.1 + TLS 1.2 自动重试）与飞书 Bot（WebSocket 长连接 + `/bind` 绑定码 + 加密凭证面板），按账号隔离存储并修复跨租户二维码会话越权风险。
- **React 19 高性能前端**：采用细粒度 store selector、`React.memo`、`requestAnimationFrame` 流式合批、全覆盖 `ErrorBoundary` 与 `React.lazy` 按需分包；支持 BYOK 模型列表探索与多模型快速切换、灵动岛实时状态条、严格校验 `ev.origin` / `ev.source` 的 `iframe` 嵌入，并通过自动化测试持续核验 Go ↔ TypeScript 路由、SSE 事件与 DTO 契约一致性。

## 离线基准测试实测

测试环境：Windows 11 / Intel Core Ultra 7 155H / `go1.27.5 windows/amd64` / Node.js + Vitest 3.2.7（100% 离线 Mock，无真实模型调用）。

| 模块 / 基准项 | 实测结果 | 关键资源 / 指标 |
| :--- | :--- | :--- |
| `SQLitePublishDurable`（串行 / 8 并发） | **23,028 / 21,592 ops/s** | 43.4 / 46.3 µs/op，`event_log` 自动修剪 |
| `SQLiteWAL_ReadWriteContention`（32 并发读 + 写） | **142,290 reads/s + 29,465 writes/s** | 4.7 KiB/op，无锁争抢阻塞 |
| `SSEFanout`（128 订阅 × 2,000 帧） | **6,061,754 deliveries/s** | 43.42 ms/op，零关通道竞态 |
| `HostPool_100Tenants_ColdOpen` | **968.0 ms**（9.68 ms / 租户） | 空闲驱逐同步清理环形缓冲 |
| `WireContextAssembly`（~100K Token，冷 / 热） | **1.78 ms / 4.30 µs** | 热命中 3 allocs/op，零 SQL 查询 |
| `ConcurrentMultiTenantTurns`（32 并发租户，2 步工具回合） | **1,387 turns/s** | 23.07 ms/op，含日志与 `CallMemo` |
| `GovernorTriggerIngest`（5,000 触发 / 100 线程） | **21,182 triggers/s** | 236.3 ms/op，含去重与 Outbox 排空 |
| `Compaction`（200 条目非破坏性压缩） | **1.23 ms/op** | 工具配对原子对齐 |
| `MemorySearchCJK`（500 篇中英混合 BM25） | **2.24 ms/op** | UTF-8 安全摘要 |
| `SchedulerFanout`（4,000 到期任务批量抢占） | **50,294 schedules/s** | 79.65 ms/op |
| `Upload_64MiB_Streaming` | **509.32 MB/s** | 峰值堆增量 **0.66 MiB**，**0** 临时文件泄漏 |
| `Docs_64MiB`（摘要 / 预览页 / 流式检索） | **86.8 µs / 37.0 µs / 120.4 ms** | 流式读取，不载入整文件 |
| 前端 `streamingPerf.bench`（100 消息 × 500 delta） | **2.40 ms commit**（7.36 ms 墙钟） | 已完成消息与侧边栏重渲染均为 **0** |

## 仓库目录结构

| 路径 | 说明 |
| --- | --- |
| `backend/cmd/oka-server/` | Go 服务端入口、主密钥加载、后台唤醒与优雅停机编排 |
| `backend/internal/agent/` | 持久化回合执行引擎、`turn_entries` / `call_memos`、前缀缓存与上下文压缩 |
| `backend/internal/auth/` | SQLite / PostgreSQL 账号库、三级 RBAC、会话令牌、限流与原子配额 |
| `backend/internal/automation/` | 定时计划调度器、Cron 解析与批量抢占唤醒 |
| `backend/internal/channels/` | 个人微信 iLink Bot、飞书 WebSocket 长连接与二维码会话管理 |
| `backend/internal/config/` | TOML 配置加载与环境变量覆盖 |
| `backend/internal/docs/` | 多格式文档解析、生成、预览与 ZIP 炸弹防护 |
| `backend/internal/extensions/` | Skills 技能目录与 MCP / HTTP 连接器管理 |
| `backend/internal/governor/` | 纯同步主动事件治理、策略裁决与人类优先槽位 |
| `backend/internal/httpapi/` | REST API、SSE 推流、流式上传、CORS 与安全中间件 |
| `backend/internal/llm/` | 多协议模型流式适配、用量计费与退化输出熔断 |
| `backend/internal/memory/` | 透明记忆文档、墓碑、中英文 BM25 检索与快照回滚 |
| `backend/internal/protocol/` | 后端统一数据结构与前后端契约定义 |
| `backend/internal/store/` | 多租户 `HostPool`、SQLite WAL 连接池与 `EventRingHub` |
| `backend/internal/tools/` | 工作区工具集、`os.OpenRoot` 约束、SSRF 防护、沙箱与写前快照 |
| `backend/internal/vault/` | AES-256-GCM 凭证加密存储与主密钥文件管理 |
| `web/` | React 19 + Vite 6 + TypeScript + Tailwind CSS v4 前端与 Vitest 套件 |
| `deploy/` | 本机与云端托管配置模板（`*.example.toml`）及部署说明 |
| `docs/` | 前后端接口契约与工程文档 |
| `crates/` | 历史 Rust 后端参考代码 |
| `scripts/build-release.ps1` | 使用 PowerShell 7 打包 Go 服务端和 React 网页，输出到 `dist/oka-web-release/` |

> 本仓库仅包含源代码与配置模板。实际配置（`config.toml`、`cloud-config.toml`、`.env`）、运行时数据库（`*.sqlite*`、`*.db`）、主密钥（`.oka_master.key`）以及构建产物（`dist/`、`web/dist/`、`target/`、`*.exe`）均已被 `.gitignore` 忽略。

## 环境要求

- **Go**：`1.27+`（以 `backend/go.mod` 为准，推荐启用 `CGO_ENABLED=0`）
- **Node.js**：`22+`（含 npm，用于 `web/` 构建与 Vitest 测试）

## 快速开始

### 1. 准备配置文件

服务端默认读取**运行它的系统账号**下的 `~/.oka/config.toml`。Windows 对应 `%USERPROFILE%\.oka\config.toml`，Linux 和 macOS 对应 `$HOME/.oka/config.toml`。访问同一台服务器的网页用户无需各自准备此文件。

新安装时可在项目根目录运行以下命令创建本机配置。已有数据时请保留原来的数据目录。

```powershell
$dir = Join-Path $HOME ".oka"
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$file = Join-Path $dir "config.toml"
if (!(Test-Path -LiteralPath $file)) { Copy-Item config.example.toml $file }
```

```bash
mkdir -p "$HOME/.oka"
test -e "$HOME/.oka/config.toml" || (umask 077 && cp config.example.toml "$HOME/.oka/config.toml")
```

指定 `--config` 时只读该文件，否则只查 `~/.oka/config.toml`。默认文件不存在时使用内置默认值。显式文件不存在、文件无法读取或格式错误时启动报错。配置项支持同名环境变量覆盖，命令行参数优先。

配置中的相对 `data_dir` 和 `static_dir` 从配置文件所在目录起算，默认数据目录为 `~/.oka/data`。已有数据时保留原数据目录的绝对路径、主密钥和账号库。

#### 首次创建 owner 和管理员

多用户模式也使用 `~/.oka/config.toml`。可参考 [托管配置模板](deploy/cloud-config.example.toml)。下面是新安装的最小示例。已有配置时修改原有的 `mode`，保留原数据目录，并在独立的 `[owner]` 段设置真实凭据。

```toml
mode = "server"
data_dir = "./oka-cloud-data"

[owner]
username = "owner"
password = "REPLACE_WITH_YOUR_PRIVATE_PASSWORD"
```

1. 从项目根目录运行 `pwsh -File ./scripts/build-release.ps1`，然后在 Windows 上运行 `.\dist\oka-web-release\oka-server.exe`。Linux 运行 `./dist/oka-web-release/oka-server`。
2. 服务会在数据目录下自动初始化 `accounts.sqlite` 并创建 owner，无需手动执行 SQL。使用外部账号库时仍由服务同步。请保持工作目录和数据路径稳定。
3. 打开 [本机网页](http://127.0.0.1:7788/)，选择“登录账号”，使用配置的 owner 凭据登录。进入 **设置 → 账号管理 → 创建新账号**，选择 **admin（管理员）**，输入用户名、初始密码（至少 8 位），按需设置额度，点击“创建账号”。
4. owner 可管理 admin 和普通 user，admin 只能管理普通 user。开放注册只创建 user。账号管理页不能创建第二个 owner。

每次启动时，服务会用配置同步同一个 owner。更换密码时修改配置并重启。也可在服务进程中同时设置 `OKA_OWNER_USERNAME` 和 `OKA_OWNER_PASSWORD` 覆盖配置文件。不要把实际凭据写进前端、示例文件或版本库。对外部署前还需设置实际模型服务和 HTTPS 入口。

### 2. 构建前端与启动 Go 服务端

```powershell
# 构建前端静态资源（输出至 web/dist/）
Set-Location web
npm ci
npm run build

# 回到根目录构建并启动 Go 单二进制服务端
Set-Location ..\backend
$env:CGO_ENABLED = "0"
go build -ldflags="-s -w" -o ..\dist\oka-go\oka-server.exe .\cmd\oka-server
Set-Location ..
.\dist\oka-go\oka-server.exe
```

Linux / macOS 同样可直接交叉或本地编译：

```bash
cd web && npm ci && npm run build
cd ../backend && CGO_ENABLED=0 go build -ldflags="-s -w" -o ../oka-server ./cmd/oka-server
cd .. && ./oka-server
```

默认监听 `http://127.0.0.1:7788`（静态资源默认指向 `./web/dist`）。

### 3. Docker Compose 生产部署

仓库根目录已提供完整的 [Dockerfile](Dockerfile)、[docker-compose.yml](docker-compose.yml)、[.env.example](.env.example) 与 [Nginx HTTPS 模板](deploy/nginx-oka.conf.example)。镜像基于 `debian:bookworm-slim`（非 root `uid=1000`），内置以下运行时与组件：

- **沙箱与执行运行时**：`bubblewrap`（`bwrap` Linux namespace 沙箱）、`Python 3`（含 `pip` / `venv`）、`Node.js 22 LTS`（含 `npm` / `npx`）、`Go`（与 `backend/go.mod` 版本一致）
- **数据与工具链**：`sqlite3`、`postgresql-client`（`psql`）、`git`、`curl`、`jq`、`ca-certificates`、`tzdata`
- **默认 `--release` 生产模式**：不注入任何测试/模拟模型（如 `Faux Local`），不开放渠道「本地模拟」，远程通道仅包含外部 IM（飞书 / 微信），`Web 聊天` 为内置常开入口。仅在显式传入 `--debug` 或设置 `OKA_DEBUG=true` 时才启用调试模拟能力。

```bash
cp .env.example .env
cp deploy/cloud-config.example.toml config.toml
# 编辑 config.toml，填入 embed_secret 与 [owner] 账号密码（模型可留空，登录后在「设置 -> 模型中心」配置）

# 默认内置 SQLite 账号库：
docker compose up -d --build

# 如需同时启动 PostgreSQL 账号库（记得在 .env 设置 POSTGRES_PASSWORD 并在 config.toml 配置 account_db_url）：
docker compose --profile postgres up -d --build
```

> **提示**：`docker-compose.yml` 已为非 root `bubblewrap` 配置 `security_opt: [apparmor:unconfined, seccomp:unconfined, systempaths:unconfined]`（无需 `--privileged` 或 `SYS_ADMIN`）。生产公网访问请置于 Nginx / Caddy HTTPS 反代之后，可直接使用 [deploy/nginx-oka.conf.example](deploy/nginx-oka.conf.example)。

### 4. 开发模式

```powershell
# 后端
Set-Location backend
go run ./cmd/oka-server

# 前端（另开终端，Vite 开发服务器）
Set-Location web
npm run dev
```

## 环境变量覆盖

| 环境变量 | 说明 |
| --- | --- |
| `OKA_BIND` | 服务监听地址（默认 `127.0.0.1:7788`） |
| `OKA_MODE` | 运行模式：`local`（本机 BYOK）或 `server`（云端托管） |
| `OKA_DATA_DIR` | 数据根目录（默认 `~/.oka/data`） |
| `OKA_STATIC_DIR` | 前端静态资源目录（如 `./web/dist`） |
| `OKA_EMBED_SECRET` | 会话令牌、iframe 嵌入令牌与下载票据签名密钥 |
| `OKA_FRAME_ANCESTORS` | 允许嵌入 iframe 的宿主来源（逗号或空格分隔） |
| `OKA_ALLOWED_ORIGINS` | 允许跨域访问的明确来源白名单（默认严格同源） |
| `OKA_TRUST_PROXY` | 是否信任反代转发头（如 `X-Forwarded-For`） |
| `OKA_ACCOUNT_DB_URL` | 账号库 PostgreSQL 连接串（省略时使用内置 SQLite） |
| `OKA_OWNER_USERNAME` | 预设 `owner` 用户名（`server` 模式） |
| `OKA_OWNER_PASSWORD` | 预设 `owner` 密码（`server` 模式） |
| `OKA_SIGNUP_MODE` | 注册策略控制 |
| `OKA_INVITE_CODES` | 邀请码列表（`server` 模式启用邀请注册时） |
| `OKA_CHANNEL_MOCK_ENABLED` | 是否允许本地模拟消息渠道联调（默认随 `--debug` 开启，`--release` 关闭） |
| `OKA_DEBUG` | 是否以调试模式启动（`true` 等价 `--debug`，默认 `false` 即 `--release`） |

## 测试、基准与 CI 门禁

```powershell
# Go 静态检查、全量离线测试与基准测试
Set-Location backend
go vet ./...
go test -count=1 ./...
go test '-run=^$' '-bench=.' -benchmem -count=1 ./internal/store ./internal/auth ./internal/agent ./internal/governor ./internal/memory ./internal/automation ./internal/httpapi ./internal/docs ./internal/tools ./internal/channels

# 前端类型检查、离线测试（含 Go ↔ TS 契约一致性校验）与生产构建
Set-Location ..\web
npm run typecheck
npm test
npm run build
```

GitHub Actions 门禁（[.github/workflows/ci.yml](.github/workflows/ci.yml)）包含仓库卫生与密钥扫描、Go（Linux + Windows）编译/静态检查/测试、Web 前端类型检查/测试/构建以及既有参考工程校验。

## 文档索引

- [Go 后端与 Web 前端契约说明](docs/v2-go-web-contract.md)
- [MiniMax Code 源码分析与 OKA 分阶段实施方案](docs/oka-mcode-implementation-plan.md)
- [云端托管配置模板](deploy/cloud-config.example.toml)
- [本机配置模板](config.example.toml)
- [部署与启动说明](deploy/启动说明.txt)

## 安全与隐私

- 切勿向版本库提交真实 `config.toml`、`*.sqlite*`、`.oka_master.key` 或任何明文 API Key。
- 所有供应商密钥、连接器凭证与渠道令牌均经 AES-256-GCM 加密写入 Vault，接口响应不回传明文。
- 云端生产部署请置于 Nginx / Caddy HTTPS 反向代理之后，并为 `/v1/events` SSE 接口关闭响应缓冲（`proxy_buffering off;`）。

## License

MIT License，详见 [LICENSE](LICENSE)。
