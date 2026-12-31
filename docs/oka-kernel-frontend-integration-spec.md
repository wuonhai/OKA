# oka 内核前端接入技术规格书（v0.1）

**文档定位**：本文档为 **oka Rust 正式内核（`oka-server` v0.1.0）** 对外接入技术规格书，面向 Web、Desktop（Windows/macOS）、Mobile 及嵌入式宿主前端研发团队，用于指导协议对接、实时事件流消费、鉴权租户隔离、治理接入及联调排错。

**配套文档**：业务功能边界、UI 交互流与首批 P0/P1 验收用例请配合 [oka-前后端接口交接规划.md](./oka-前后端接口交接规划.md) 共同评审。本文档所有路由、字段名、状态码、配额与行为均严格对齐当前仓库源码（`oka-protocol`、`oka-server`、`oka-store`、`oka-durable`、`oka-governor`、`oka-context`、`oka-runtime`、`oka-ai`、`oka-mock`、`ui/`），不虚构未实现接口；内核与 Mock/UI 之间的现存差异均在第 7 节逐项标注。

---

## 目录

1. [内核架构总览与部署入口](#1-内核架构总览与部署入口)
2. [传输协议、身份认证、多租户与配额约定](#2-传输协议身份认证多租户与配额约定)
3. [实时事件流与断线续传协议（SSE）](#3-实时事件流与断线续传协议sse)
4. [全量 HTTP API 参考（79 个端点）](#4-全量-http-api-参考79-个端点)
5. [核心数据结构与 TypeScript 契约定义](#5-核心数据结构与-typescript-契约定义)
6. [核心业务流程与前端接入指南](#6-核心业务流程与前端接入指南)
7. [现实现与 Mock / UI 差异及联调避坑清单](#7-现实现与-mock--ui-差异及联调避坑清单)
8. [本地启动与最小化联调验收](#8-本地启动与最小化联调验收)

---

<a id="1-内核架构总览与部署入口"></a>
## 1. 内核架构总览与部署入口

### 1.1 Workspace Crate 职责划分

`oka` 内核采用 9 个职责解耦的 Rust Crate 组成；其中前端最直接交互的契约定义在纯 Rust、零 C 依赖的 `oka-protocol` 中，可直接编译为 `wasm32` 或供服务端复用：

| Crate | 职责摘要 | 是否可编译 WASM / 前端复用 |
|---|---|---|
| `oka-protocol` | 纯数据契约与零 C 依赖传输模型（Chat / Events / Artifacts / Automation / Memory / Settings） | 是（支持 `wasm32-unknown-unknown`） |
| `oka-store` | SQLite Schema v1、紧凑 ID 类型、`postcard`+`zstd` 二进制信封、AES-256-GCM Vault、零拷贝内存环形缓冲 `EventRing` | 仅宿主/服务端（`default-features=false` 时纯 ID 可复用） |
| `oka-ai` | 静态分发多模型协议层（OpenAI Completions / Responses、Anthropic Messages、DeepSeek、Faux）、零拷贝 SSE 解析、`WirePrefixCache`、重复循环/失控工具熔断 | 宿主/服务端 |
| `oka-durable` | 持久化状态机内核（Effect Sandwich / Park+Signal / CallMemo 重放、`NeedsReview` 崩溃恢复、单写者分片组提交 `CoreShardPool`） | 宿主/服务端 |
| `oka-governor` | 纯同步零 I/O 双轨治理引擎（Track A 订阅扇出 / Track B 延迟合并 Eval、三维准入表 `AdmissionTable`、版本化不可篡改 `Policy` / `Mandate`、9 级 `TicketStage`、FIFO Outbox、`WorkerSlots` 人类保留槽位） | 纯计算层，无 Tokio/SQLite |
| `oka-context` | 静态前缀 + `<system-reminder>` 尾注上下文拼装（KV 缓存友好）、L2 裁剪/L3 摘要防抖、透明 Markdown 记忆文档库 | 纯计算层，无 Tokio/SQLite |
| `oka-runtime` | 隔离工作区沙箱（`FsGuard` 路径逃逸防护）、静态分发 7 大内置工具、进程内 `grep-searcher` + `ignore` 搜索、`blake3` 增量写前快照、`rquickjs` Durable Code Mode | 宿主/服务端 |
| `oka-server` | 基于 Axum 0.8 的多租户正式 HTTP + SSE 宿主服务（`HostPool`、`EffectWorker`、`AlwaysOn` 后台循环、79 个 v1 端点） | 服务端二进制入口 |
| `oka-mock` | 本机独立模拟服务器（托管静态资源与示例场景数据，仅供前期纯 UI 开发联调；**不可用于生产**） | 仅开发/测试环境 |

### 1.2 数据流与控制流

```mermaid
flowchart LR
    UI["前端应用 (Web / Desktop / Mobile / Embed)"] -->|HTTPS REST / Multipart| Axum["Axum 0.8 Router (oka-server)"]
    UI -->|GET /v1/events?after_seq=| SSE["SSE 推送与断点重放"]
    Axum --> Auth["resolve_tenant (Embed Token / X-Oka-Workspace / 默认租户)"]
    Auth --> Quota["QuotaLedger (600 RPM / 32 并发任务 / 日 Token 上限)"]
    Quota --> Pool["HostPool (按 WorkspaceId 隔离 TenantState)"]
    Pool --> Core["CoreShardPool (单写者 SQLite Group Commit)"]
    Pool --> Ring["EventRingHub (2048 帧或 4 MiB 内存环 + SQLite event_log)"]
    Ring --> SSE
    Core -->|EffectJob| Worker["EffectWorker (Tokio 无状态执行器)"]
    Worker --> AI["oka-ai (OpenAI / Anthropic / DeepSeek / Faux)"]
    Worker --> RT["oka-runtime (内置工具 / 沙箱 / blake3 快照 / rquickjs)"]
    Worker -->|LlmDone / ToolDone / CodeModeDone| Core
    AlwaysOn["spawn_alwayson_loop (1s 节拍)"] --> Schedules["到期定时任务 run_due_schedules"]
    AlwaysOn --> Gov["GovernorEngine (Eval 评估与 Outbox 投递)"]
    Schedules --> Gov
    Gov --> Core
```

### 1.3 启动参数与环境变量

`oka-server` 二进制入口位于 `crates/oka-server/src/main.rs`，全部通过环境变量配置：

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `OKA_BIND` | `127.0.0.1:8787` | HTTP + SSE 监听地址（注意：Mock 默认监听 `127.0.0.1:3090`，正式内核为 `8787`） |
| `OKA_DATA_DIR` | `.oka-data` | 多租户持久化根目录，按 `{ws_id}.sqlite`、`ws_{ws_id}/`、`snaps_{ws_id}/` 隔离存放 |
| `OKA_MODE` | `local` | 运行模式：`server` 映射为 `ServerMode::Server`，其余值均为 `ServerMode::Local` |
| `OKA_EMBED_SECRET` | 随机生成（每进程不同） | BLAKE3 keyed-MAC 签名密钥；**部署嵌入式多租户时必须显式固定**，否则重启后旧 Embed Token 失效 |
| `RUST_LOG` | 默认 `tracing` filter | 日志级别，例如 `oka_server=debug,tower_http=info` |
| Provider API Keys | 无 | 未在租户内存 `provider_keys` 显式写入时按优先级回退读取：DeepSeek 系读 `DEEPSEEK_API_KEY` -> `OKA_API_KEY`；Anthropic 系读 `ANTHROPIC_API_KEY` -> `DEEPSEEK_API_KEY` -> `OKA_API_KEY`；OpenAI 系读 `OPENAI_API_KEY` -> `OKA_API_KEY` |

---

<a id="2-传输协议身份认证多租户与配额约定"></a>
## 2. 传输协议、身份认证、多租户与配额约定

### 2.1 租户解析优先级（`resolve_tenant`）

`oka-server` 所有业务与治理接口（除 `GET /health`、`POST /v1/auth/login`、`POST /v1/auth/embed-token` 及无租户的测试/配对占位接口外）在进入业务逻辑前都会执行 `resolve_tenant`：

1. **优先读取 `Authorization: Bearer <token>`**：
   - 若 `<token>` 包含 `.`（格式 `<hex(EmbedTokenClaims)>.<hex(blake3_keyed_mac_32B)>`），内核使用 `EmbedTokenSigner::verify` 做常量时间 MAC 校验与 `now_ms < expiresAtMs` 过期检查；
   - **验签失败或已过期直接返回 `401 Unauthorized`**：`{"error":"invalid or expired embed token"}`；
   - 验签通过后解析 `claims.workspaceId`（允许带 `-` 或纯 32 位十六进制字符串）映射至独立 `TenantState`；
   - 若 `<token>` **不包含 `.`**（例如 `/v1/auth/login` 返回的 `oka_tok_...`），当前实现回退至默认本地工作区 `00000000000000000000000000000001`。
2. **其次读取 `X-Oka-Workspace` 请求头**：
   - 若为合法 32-hex UUID（允许含 `-`），直接作为 `WorkspaceId`；
   - 否则对原始头字符串做 `blake3::hash(raw.as_bytes())` 取前 16 字节派生确定性 `WorkspaceId`。
3. **兜底回退**：
   - 两者均未携带时使用 `DEFAULT_LOCAL_WORKSPACE_ID`（`WorkspaceId(1)`）。

> **安全提示**：`POST /v1/auth/login` 当前仅做用户名非空与密码非空校验并签发无签名随机 ID，属于**本地联调占位**。跨用户部署必须由受信任后端调用受保护的 `POST /v1/auth/embed-token` 签发短期嵌入令牌，并用网关隔离 `/v1/auth/embed-token` 与 `/v1/governor/*` 管理端点。

### 2.2 租户配额与限流策略（`TenantQuota`）

每个 `TenantState` 独立维护 `QuotaLedger`，默认值与触发行为如下：

| 配额项 | 默认值 | 计数口径 | 超限响应 |
|---|---|---|---|
| `max_requests_per_min` | `600` 次/分钟 | 每经过 `60,000 ms` 重置窗口，每次进入 `resolve_tenant` 计数 +1（包括 SSE 握手、快照轮询） | HTTP `429`: `{"error":"tenant request rate quota exceeded"}` |
| `max_concurrent_tasks` | `32` 个并发任务 | `POST /v1/chat/send` 在启动执行时占用 1 槽；`Queued`/`Duplicate`/终态完成或 `/v1/chat/stop` 释放 | HTTP `429`: `{"error":"tenant concurrent task quota exceeded"}` |
| `max_daily_tokens` | `10,000,000` tokens/日 | 按 UTC 自然日桶累计输入+输出 Token | 由配额账本记录并限制后续预算 |

> **关键集成要求**：现前端 `ui/client/okaClient.ts` 在连接状态下使用 `65 ms` 快轮询 `GET /v1/chat/snapshot`（理论速率 ~923 req/min），**会直接击穿 `600/min` 限流**。接入 `oka-server` 时**必须改为“首屏快照 + `GET /v1/events` 长连接事件流”**，仅在 SSE 断线降级期使用低频退避重同步。

### 2.3 安全响应头（CORS & CSP）

- **CORS**：通过 `tower_http::cors::CorsLayer` 默认允许任意 Origin / Method / Header（正式上线建议通过反向代理收敛允许域名）。
- **CSP**：所有响应自动注入 `Content-Security-Policy: frame-ancestors 'self'`（可通过后端 `CspConfig.frame_ancestors` 配置嵌入式宿主的白名单 Origin）。

### 2.4 JSON 命名规范与 Serde 例外（前端反序列化必读）

虽然顶层 DTO 普遍遵循 **字段 `camelCase` + 枚举 `snake_case`**，但为了与既有客户端历史载荷完全二进制/文本兼容，源码中存在以下 **3 处必须严格遵守的序列化例外**：

1. **`MessageBlock` 各变体内部字段为 `snake_case`**：
   - `artifact`：`artifact_id`、`title`、`kind`、`mime`、`size`、`snapshot_id?`
   - `image`：`artifact_id`、`url`、`alt?`、`width?`、`height?`
   - `video`：`artifact_id`、`url`、`title?`、`duration_sec?`
   - `tool_capsule`：`tool_name`、`label`、`state`、`detail?`
   - `decision_ref`：`decision_id`
2. **`ServerEvent` 各变体 `payload` 的顶层属性为 `snake_case`**：
   - 例如 `hello` 中的 `server_mode`、`is_mock`、`active_task_ids`；`message.reaction` 中的 `message_id`；`inbox.updated` 中的 `task_id`；`schedule.changed` 中的 `schedule_id`；`watcher.event` 中的 `watcher_id`。
   - **唯一驼峰注入字段**：断线无法补齐时，内核向 `hello.payload` 动态注入 **`resyncRequired: true`**（camelCase），以及事件载荷内嵌的完整 DTO（如 `message` 内部 `createdAt`、`reactedByMe`）仍为 `camelCase`。
3. **`/v1/governor/*` 治理结构体使用原生 Rust 命名**：
   - `/v1/governor/policy`、`tickets`、`evals` 返回的 `Policy`、`TicketRecord`、`EvalRecord` 等底层结构体字段使用 `snake_case`，枚举变体使用 `PascalCase`（如 `AcceptMode::Auto` 序列化为 `"Auto"`，`Stage` 为调试字符串）；但 HTTP 包装壳字段为 `camelCase`（如 `policyVersion`、`activeWorkerSlots`、`slotAcquired`）。

### 2.5 通用 HTTP 状态码约定

| HTTP 状态码 | 典型 JSON 响应体 | 含义与前端处理建议 |
|---|---|---|
| `200 OK` | 各端点约定对象或数组 | 请求成功；空列表统一返回 `[]` |
| `400 Bad Request` | `{"error":"..."}` | 参数缺漏或非法枚举值（如 `login` 空账号、`governor` 未知动作、非法 `Policy` 配置） |
| `401 Unauthorized` | `{"error":"invalid or expired embed token"}` | Embed Token 验签失败或已过期，需重新签发，禁止静默降级至 Mock 数据 |
| `404 Not Found` | `{"error":"..."}` | 消息、Todo、Schedule、Watcher、Snapshot、Memory Doc、MCP Server、Skill、Channel 或治理对象不存在 |
| `409 Conflict` | `{"error":"..."}` | 乐观并发冲突、过期 `policyVersion`、关闭或被用户终止的 `Ticket`/Eval、Memory 写入冲突 |
| `429 Too Many Requests` | `{"error":"tenant ... quota exceeded"}` | 触发租户分钟级请求配额或并发任务上限，需退避并提醒减少高频轮询 |
| `500 Internal Server Error` | `{"error":"..."}` | 存储/分片内部错误 |
| `501 Not Implemented` | `{"error":"speech transcription adapter not configured"}` | `/v1/audio/transcribe` 预留占位接口 |

---

<a id="3-实时事件流与断线续传协议sse"></a>
## 3. 实时事件流与断线续传协议（SSE）

### 3.1 连接建立与帧格式

- **端点**：`GET /v1/events` 或 `GET /v1/events?after_seq=<u64>`
- **请求头**：`Accept: text/event-stream`（支持携带 `Authorization: Bearer ...` 或 `X-Oka-Workspace`）
- **响应头**：`Content-Type: text/event-stream`、`Cache-Control: no-cache`
- **保活**：每 **15 秒** 发送一次空注释保活帧 `: ping`。
- **事件分类**：
  1. **`event: hello`**（每次连接建立后首个发送，**不带 `id`**）：携带 `ServerEvent::Hello` JSON；当断线期间丢失事件无法补全时，`payload.resyncRequired` 为 `true`。
  2. **`event: oka`**（所有业务变更与重放事件，**必定携带递增整型 `id: <seq>`**）：`data` 为 `ServerEvent` JSON（`{"type":"...","payload":{...}}`）。

### 3.2 双层缓冲重放与缺口恢复机制

```mermaid
sequenceDiagram
    participant UI as 前端客户端
    participant Srv as oka-server /v1/events
    participant Ring as 内存 EventRing (2048帧 / 4 MiB)
    participant DB as SQLite event_log

    Note over UI,Srv: 场景 A：冷启动 / 无 after_seq
    UI->>Srv: GET /v1/bootstrap & GET /v1/chat/snapshot
    UI->>Srv: GET /v1/events (不传 after_seq，游标设为 ring.latest_seq)
    Srv-->>UI: event: hello (is_mock=false, active_task_ids)
    Srv-->>UI: event: oka, id: 101 (实时流从新事件开始)

    Note over UI,Srv: 场景 B：短时断线重连 (after_seq = 101)
    UI->>Srv: GET /v1/events?after_seq=101
    Srv->>Ring: replay_after(101)
    Ring-->>Srv: ReplayResult::Frames([102..108])
    Srv-->>UI: event: hello (无 resyncRequired)
    Srv-->>UI: event: oka id=102..108 逐帧补发后切入实时流

    Note over UI,Srv: 场景 C：长时离线，环形队列已覆盖淘汰
    UI->>Srv: GET /v1/events?after_seq=5
    Srv->>Ring: replay_after(5) -> GapDetected
    Srv->>DB: read_events_after(5, limit=2000)
    alt SQLite first_seq <= 6 且能接续
        Srv-->>UI: event: hello (无 resyncRequired) + event: oka 补发历史帧
    else 历史已清理或超出 2000 条存在缺口
        Srv-->>UI: event: hello (payload.resyncRequired = true)
        UI->>Srv: 重新拉取 GET /v1/chat/snapshot 及受影响目录
    end
```

### 3.3 全部 12 种 `ServerEvent` 定义与 Payload 示例

所有事件统一封装为 `{"type": "<event_type>", "payload": { ... }}`：

| `type` | `event` 名 | 触发时机 | `payload` 字段（精确命名） |
|---|---|---|---|
| `hello` | `hello` | 每次 SSE 连接首帧 | `server_mode, is_mock, capabilities, active_task_ids, resyncRequired?` |
| `message.upsert` | `oka` | 用户发消息、Agent 回复生成、状态更新 | `message: ChatMessage` |
| `message.reaction` | `oka` | 调用 `/v1/messages/{id}/reactions` 后 | `message_id: string, reactions: MessageReaction[]` |
| `task.progress` | `oka` | 任务开始、阶段推进、结束/失败/取消、Governor 工单更新 | `task: TaskSummary` |
| `decision.open` | `oka` | 内核打开人工确认/追问/消歧/复核/扫码接管卡片 | `decision: DecisionCard` |
| `decision.resolved` | `oka` | 调用 `/v1/decisions/{id}/resolve` 解决卡片 | `decision: DecisionCard` |
| `inbox.updated` | `oka` | 发送消息进入 `queued`、队列提级 `promote`、Governor Outbox SSE 回落投递 | `task_id: string, items: InboxItem[]` |
| `artifact.published` | `oka` | 产物发布到目录 | `artifact: Artifact` |
| `schedule.changed` | `oka` | 日程创建（`created`）或到期触发（`fired`） | `schedule_id: string, action: string` |
| `watcher.event` | `oka` | Watcher 探活或触发事件 | `watcher_id: string, kind: string, summary: string` |
| `memory.changed` | `oka` | `PUT /v1/memory/docs/{*path}` 写入成功 | `path: string, revision: number, source: string` |
| `system.status` | `oka` | 渠道或远端状态变更广播 | `channels: ChannelView[], remote: RemoteStatusView` |

**典型帧实样**：

```text
event: hello
data: {"type":"hello","payload":{"server_mode":"local","is_mock":false,"capabilities":{"multiUser":false,"e2eeRemote":true,"localCua":true,"localFsWatcher":true,"speechTranscribeReady":false},"active_task_ids":["task_42"]}}

id: 42
event: oka
data: {"type":"message.upsert","payload":{"message":{"id":"msg_0193abcdef","role":"assistant","status":"complete","createdAt":1800000000500,"thinking":"分析请求...","blocks":[{"type":"text","markdown":"已完成处理。"}],"taskId":"task_42"}}}

id: 43
event: oka
data: {"type":"message.reaction","payload":{"message_id":"msg_0193abcdef","reactions":[{"emoji":"👍","count":1,"reactedByMe":true,"actors":["me"]}]}}
```

---

<a id="4-全量-http-api-参考79-个端点"></a>
## 4. 全量 HTTP API 参考（79 个端点）

下表列出 `crates/oka-server/src/routes.rs` 注册的**全部 79 个 HTTP 接口**（共 65 个路由路径），按功能划分为 7 组。除非另行说明，所有 `/v1/*` 接口均经过 `resolve_tenant` 并受 `TenantQuota` 约束；路径中的参数均须做 URL 编码。

### 4.1 健康检查、启动引导、认证与资料（7 个）

| # | Method & Path | Query / Body | 成功响应 | 说明 |
|---|---|---|---|---|
| 1 | `GET /health` | — | `{"status":"ok","service":"oka-server","version":"0.1.0"}` | 探活接口，不走 `resolve_tenant` |
| 2 | `GET /v1/bootstrap` | — | `BootstrapResponse`（见 §5） | 首屏启动必调，`isMock: false` |
| 3 | `GET /v1/events` | `?after_seq=<u64>` | SSE 流（`hello` + `oka`） | 实时事件流，15s 心跳 |
| 4 | `POST /v1/auth/login` | `{"username":"...","password":"..."}` | `{"token":"oka_tok_...","username":"...","role":"admin"}` | **占位**：仅检非空，不校验真实密码；空串返回 400 |
| 5 | `POST /v1/auth/embed-token` | `{"workspaceId":"...","subject":"...","ttlSec?":3600,"scopes?":[]}` | `{"token":"<hex>.<mac>","expiresAtMs":1800003600000}` | **内部签发端点**：`ttlSec` 下限 10s；生产应在网关层保护 |
| 6 | `GET /v1/profile` | — | `UserProfile` | 读取当前工作区资料 |
| 7 | `PATCH /v1/profile` | `UpdateProfileRequest`（4 个字段均可省略） | 更新后完整 `UserProfile` | 增量修改用户名、助手名、沟通风格、引导标记 |

### 4.2 聊天、表情、任务队列、HITL 决策与工作区快照（12 个）

| # | Method & Path | Query / Body | 成功响应 | 触发 SSE / 说明 |
|---|---|---|---|---|
| 8 | `GET /v1/chat/snapshot` | — | `ChatSnapshotResponse` | 含 `messages, tasks, decisions, inbox, contextStats` |
| 9 | `GET /v1/chat/search` | `?q=<keyword>` | `ChatMessage[]` | 仅匹配 `MessageBlock::Text.markdown`（忽略大小写）；空 `q` 返回全部 |
| 10 | `POST /v1/chat/send` | `SendMessageRequest` | `SendMessageResponse`（见下方说明） | 主入口。`mode`: `auto \| queue \| steer \| interrupt \| new_task` |
| 11 | `POST /v1/chat/stop` | —（无 Body） | `{"ok":true,"abortedInbox":0}` | 中断默认会话运行中/排队任务，相关 `tasks` 标为 `canceled` |
| 12 | `POST /v1/chat/compact` | —（无 Body） | `{"ok":true,"contextStats":{...}}` | 当前版本返回最新上下文 token 统计（尚未触发摘要改写） |
| 13 | `POST /v1/chat/reset` | —（无 Body） | `{"ok":true}` | 清空当前租户内存 `messages`、`tasks`、`inbox` |
| 14 | `POST /v1/messages/{id}/reactions` | `{"emoji":"👍"}` | `{"reactions": MessageReaction[]}` | 按操作者 `"me"` 切换表情，计数降为 0 自动移除；未知 `id` 返回 404；触发 `message.reaction` |
| 15 | `GET /v1/tasks` | — | `TaskSummary[]` | 返回当前任务摘要列表 |
| 16 | `POST /v1/tasks/{id}/inbox/{inbox_id}/promote` | `{"mode":"steer" \| "interrupt"}` | `{"ok":true}` | 将排队项提级为 `steer` 或 `interrupt`，广播 `inbox.updated` |
| 17 | `POST /v1/decisions/{id}/resolve` | `{"optionId?":"...","customText?":"...","skip?":false}` | `{"ok":true,"delivery":"..."}` | 唤醒 `CoreShardPool` 挂起的审批/追问任务；若卡片在内存中存在则触发 `decision.resolved` |
| 18 | `GET /v1/snapshots` | — | `WorkspaceSnapshot[]` | 列出 `LocalExecutionEnv` 的 BLAKE3 增量写前快照 |
| 19 | `POST /v1/snapshots/{id}/restore` | —（无 Body） | `{"ok":true,"restoredFiles":3,"deletedExtraFiles":1}` | 回滚工作区文件到指定快照；不存在返回 404 |

**`POST /v1/chat/send` 三分支返回值说明**：
- **新任务启动**：`action: "started"`，`messageId` 为服务端生成 ID，`taskId: "task_<u64>"`，同时广播 `message.upsert`（User）与 `task.progress`（`running`），并在底层派发至 `EffectWorker`。
- **进入任务收件箱排队**：`action: "queued"`，`inboxId: "inbox_<u64>"`，`taskId: null`（同时释放本请求刚占用的并发任务配额并广播 `inbox.updated`）。
- **幂等键命中重复**：`action: "duplicate"`，返回原 `taskId` / `inboxId`，不重复执行（建议前端所有写发送均生成并重传 `idempotencyKey`）。

### 4.3 文件上传与产物管理（7 个）

| # | Method & Path | Query / Body | 成功响应 | 说明 |
|---|---|---|---|---|
| 20 | `POST /v1/uploads` | `multipart/form-data` | `UploadReceipt`（`status: "ready"`） | Body 限制 `DefaultBodyLimit::max(17 MiB)`；无字段返回 400。**注意**：当前 `oka-server` 不含 `url` 字段且仅存元数据收据 |
| 21 | `DELETE /v1/uploads/{id}` | — | `{"ok":true}` | 从暂存列表中移除上传收据 |
| 22 | `GET /v1/artifacts` | — | `Artifact[]` | 列出当前租户产物目录 |
| 23 | `POST /v1/artifacts/batch-delete` | `{"ids":["art_1","art_2"]}` | `{"ok":true,"deleted":2}` | **注意**：当前返回 `req.ids.len()`（即使部分 ID 不存在） |
| 24 | `DELETE /v1/artifacts/{id}` | — | `{"ok":true}` | 删除单个产物记录及内存字节 |
| 25 | `GET /v1/artifacts/{id}/preview` | — | `DocumentPreviewPayload` | 返回 `text`（对存储字节按 UTF-8 有损解码）、`pageCount?`；当前版本未提供服务端 XLSX `sheet` 解析或 PDF 渲染图 `pageUrls` |
| 26 | `GET /v1/artifacts/{id}/download` | — | 原始字节流 | 按产物 `mime` 返回二进制内容，未知 `id` 返回 404 |

> **关键缺口说明**：当前 `oka-server` 尚未实现 `GET /v1/uploads/{id}` 原件下载路由，参见第 7 节差异清单 #6。

### 4.4 日程计划、待办目标与实时监听（15 个）

**日程计划（`schedules`，持久化于 `{ws_id}.sqlite` 并由 `AlwaysOn` 循环每 1 秒检查驱动）**：

| # | Method & Path | Query / Body | 成功响应 | 说明 |
|---|---|---|---|---|
| 27 | `GET /v1/schedules` | — | `Schedule[]` | 从 SQLite 事务读取当前计划 |
| 28 | `POST /v1/schedules` | `CreateScheduleRequest` | 完整 `Schedule` | 服务端生成 `sched_...` ID 并计算 `nextRunAt`，广播 `schedule.changed` (`created`) |
| 29 | `PATCH /v1/schedules/{id}` | `UpdateScheduleRequest` | 更新后 `Schedule` | 修改 `kind`/`expression` 会重算 `nextRunAt`；不存在返回 404 |
| 30 | `DELETE /v1/schedules/{id}` | — | `{"ok":true \| false}` | 从 SQLite 删除计划 |
| 31 | `GET /v1/schedules/{id}/runs` | — | `ScheduleRunRecord[]` | 按 `scheduleId` 过滤返回触发记录 |

**待办与目标（`todos`，`open`/`done` 对应普通/个人/子目标）**：

| # | Method & Path | Query / Body | 成功响应 | 说明 |
|---|---|---|---|---|
| 32 | `GET /v1/todos` | — | `TodoItem[]` | 列出当前租户全部待办项 |
| 33 | `POST /v1/todos` | `CreateTodoRequest` | 完整 `TodoItem` | 服务端生成 `todo_...` ID，`status` 初始为 `open` |
| 34 | `PATCH /v1/todos/{id}` | `UpdateTodoRequest` | 更新后 `TodoItem` | 状态改为 `done` 时自动填 `completedAt`，否则清空；不存在返回 404 |
| 35 | `DELETE /v1/todos/{id}` | — | `{"ok":true}` | 删除指定待办项 |

**实时监听（`watchers`，持久化于 `{ws_id}.sqlite`）**：

| # | Method & Path | Query / Body | 成功响应 | 说明 |
|---|---|---|---|---|
| 36 | `GET /v1/watchers` | — | `Watcher[]` | 从 SQLite 读取全部监听器 |
| 37 | `POST /v1/watchers` | `CreateWatcherRequest` | 完整 `Watcher` | `cooldownSec` 默认 300s，状态初始 `active` |
| 38 | `POST /v1/watchers/dry-run` | `CreateWatcherRequest` | `WatcherDryRunResult` | 走 `alwayson::dry_run_watcher` 探测目标，不新建持久监听 |
| 39 | `PATCH /v1/watchers/{id}` | `UpdateWatcherRequest` | 更新后 `Watcher` | 修改类型、目标、冷却、名称、状态、条件摘要；不存在返回 404 |
| 40 | `DELETE /v1/watchers/{id}` | — | `{"ok":true \| false}` | 从 SQLite 删除监听器 |
| 41 | `GET /v1/watchers/{id}/history` | — | `WatcherHistoryRecord[]` | 查询该监听器触发历史 |

### 4.5 透明记忆系统（8 个）

记忆文档路径支持任意层级斜杠（Axum 使用通配捕获 `{*path}`，例如 `rules/style.md` 或 `topics/oka.md`）。写入时内核自动按前缀识别分类：
- `rules/*` -> `rules`（且强制为常驻/核心规则）
- `playbooks/*` -> `playbook`
- `user/*` -> `user`
- `daily/*` -> `daily`
- 其余前缀 -> `topic`

| # | Method & Path | Query / Body | 成功响应 | 说明 |
|---|---|---|---|---|
| 42 | `GET /v1/memory/docs` | — | `MemoryDocSummary[]` | 列出所有有效（未软删）记忆文档摘要 |
| 43 | `GET /v1/memory/docs/{*path}` | — | `MemoryDocDetail` (`{summary, content}`) | 读取指定路径；不存在返回 404 |
| 44 | `PUT /v1/memory/docs/{*path}` | `{"content":"..."}` | `MemoryDocDetail` | 写入并递增 `revision`，标题取首个非空行（去 `#`），冲突返回 409；广播 `memory.changed` (`source="api"`) |
| 45 | `DELETE /v1/memory/docs/{*path}` | — | `{"ok":true \| false}` | 软删或移除文档 |
| 46 | `GET /v1/memory/search` | `?q=<query>` | `MemorySearchHit[]` | 最多返回 20 条匹配片段 |
| 47 | `POST /v1/memory/reflect` | —（无 Body） | `MemoryReflectionResult` | 消费待处理认知信号并记录一次反思结果 |
| 48 | `GET /v1/memory/snapshots` | — | `[MemorySnapshot]` | **注意**：当前实现每次 GET 会创建一条 `reason="manual_list"` 的新快照并返回单元素数组 |
| 49 | `POST /v1/memory/snapshots/{id}/rollback` | —（无 Body） | `{"ok":true}` | 回滚记忆库至指定快照；不存在返回 404 |

### 4.6 模型路由、压缩配置、集成、策略、远程与语音（21 个）

| # | Method & Path | Query / Body | 成功响应 | 说明 |
|---|---|---|---|---|
| 50 | `GET /v1/models/providers` | — | `ModelProviderConfig[]` | 仅返回元信息与 `hasKey: boolean`，绝不回传明文密钥 |
| 51 | `POST /v1/models/providers/{id}/test` | — | `{"ok":true,"providerId":"...","latencyMs":12}` | **占位实现**：固定返回成功，待接真实连通探测 |
| 52 | `GET /v1/models/routing` | — | `ModelRoutingConfig` | 读取 `primary` / `fast?` / `strong?` / `taskOverrides` / `fallbacks` |
| 53 | `PUT /v1/models/routing` | `ModelRoutingConfig` | `ModelRoutingConfig` | **即时生效**：根据匹配的启用 Provider `api` 更新 `CoreShardPool` 默认会话模型与内置 7 工具 Schema |
| 54 | `GET /v1/models/compaction` | — | `CompactionConfig` | 默认 `{"autoCompactPercent":80,"keepRecentTurns":6}` |
| 55 | `PUT /v1/models/compaction` | `CompactionConfig` | `CompactionConfig` | 保存上下文压缩触发阈值 |
| 56 | `GET /v1/usage/report` | — | `UsageReport` | 实时累计每次 LLM 调用的 input / output / cacheRead Token |
| 57 | `GET /v1/mcp/servers` | — | `McpServerView[]` | 列出已配置 MCP 服务与工具目录 |
| 58 | `POST /v1/mcp/servers/{name}/toggle` | — | `{"ok":true,"enabled":bool}` | 启停 MCP 服务（**注意**：非完整对象，见第 7 节） |
| 59 | `POST /v1/mcp/servers/{name}/test` | — | `{"ok":true,"name":"..."}` | **占位实现**：固定返回成功 |
| 60 | `GET /v1/skills` | — | `SkillView[]` | 列出内置/本地技能列表 |
| 61 | `POST /v1/skills/{id}/toggle` | — | `{"ok":true,"enabled":bool}` | 启停技能（**注意**：非完整对象，见第 7 节） |
| 62 | `GET /v1/sandbox/policy` | — | `SandboxPolicy` | 读取当前工作区沙箱策略 |
| 63 | `PUT /v1/sandbox/policy` | `SandboxPolicy` | `SandboxPolicy` | 更新并由 `RuntimeSandboxPolicy::from_protocol` 校验应用 |
| 64 | `GET /v1/triage/policy` | — | `TriagePolicy` | 读取多渠道去重分流策略 |
| 65 | `PUT /v1/triage/policy` | `TriagePolicy` | `TriagePolicy` | 更新分流策略 |
| 66 | `GET /v1/channels` | — | `ChannelView[]` | 读取渠道接入与 `emojiAckEnabled` 配置 |
| 67 | `POST /v1/channels/{id}/toggle` | — | `{"ok":true,"enabled":bool}` | 启停渠道（**注意**：非完整对象，见第 7 节） |
| 68 | `GET /v1/remote/status` | — | `RemoteStatusView` | 读取远端中继与配对设备概览 |
| 69 | `POST /v1/remote/pairing` | — | `RemotePairingSession` | 生成占位配对码与过期时间（`manualCode: "123-456"`, +300s） |
| 70 | `POST /v1/audio/transcribe` | — | HTTP `501`: `{"error":"speech transcription adapter not configured"}` | 语音转写预留口 |

### 4.7 Governor 双轨治理管理面（9 个）

本组接口属于 **`oka-governor` 控制平面**（多渠道入站评估、人工审批接管工单、Policy 热更新、Worker 并发槽位监控），**不应直接暴露给普通终端消费者浏览器**，供管理后台（Admin Console）或外部渠道适配器/Router 服务调用：

| # | Method & Path | Request Body | 成功 / 冲突响应 | 说明 |
|---|---|---|---|---|
| 71 | `POST /v1/governor/trigger` | `GovernorTriggerRequest`（必填 `sourceId, scope, externalId, threadKey, actorId, payloadText`） | `{"ok":true,"outcome":"...","slotAcquired":bool,"dispatchedTasks":u64[]}` | 将外部渠道事件注入 Track A（跟进投递已有 Ticket）或 Track B（入队合并 Eval） |
| 72 | `POST /v1/governor/decide` | `{"evalId":u64,"policyVersion":u64,"action":"accept\|attach\|stop\|ignore", ...}` | `{"ok":true,"applied":"...","ticketId?":u64,"conversationId?":u64,"taskId?":u64,"slotAcquired":bool}` | 对活跃 Eval 提交决策；`policyVersion` 过期/重复裁决/被用户终止均返回 **409** |
| 73 | `POST /v1/governor/handback` | `{"ticketId":u64,"triggerId":u64,"reason?":"","releaseSlot?":false}` | `{"ok":true,"requeuedForEval":bool,"activeWorkerSlots":usize}` | 将无权/错投的跟进触发器交还给 Eval 重新评估 |
| 74 | `POST /v1/governor/report` | `{"ticketId":u64,"kind":"progress\|waiting\|ready\|blocked\|failed\|dropped","hasAttention?":false,"completeOnReady?":false,"endCause?":"completed\|stopped_by_person\|dropped\|merged_or_closed"}` | `{"ok":true,"ticket":TicketRecord?,"stage":String?,"slotReleased":bool,"activeWorkerSlots":usize}` | 执行器回报 Ticket 阶段，触发 `ready/failed/dropped/waiting` 或 `endCause` 时自动释放 Worker 槽位 |
| 75 | `GET /v1/governor/policy` | — | `{"policy":Policy,"policyVersion":u64,"paused":bool}` | 读取当前版本化 `Policy`（注意内部为 `snake_case` + `PascalCase` 枚举） |
| 76 | `PUT /v1/governor/policy` | `Policy` JSON | `{"ok":true,"policyVersion":u64,"paused":bool,"notifiedTickets":u64[]}` | 校验不变量（**未 `@` 单元格不可为 `Explicit`**，否则 400）并重算 BLAKE3 `policyVersion` |
| 77 | `POST /v1/governor/pause` | `{"paused":bool}` | `{"ok":true,"paused":bool,"policyVersion":u64}` | 全局暂停/恢复治理 Eval 与 Outbox 投递（不改动 `policyVersion`） |
| 78 | `GET /v1/governor/tickets` | — | `{"tickets":TicketRecord[],"activeWorkerSlots":usize}` | 列出所有工单及当前已占用 Worker 并发槽位（默认普通 4 槽 + 1 人类消息优先槽） |
| 79 | `GET /v1/governor/evals` | — | `{"evals":EvalRecord[]}` | 列出当前活跃待评估批 |

---

<a id="5-核心数据结构与-typescript-契约定义"></a>
## 5. 核心数据结构与 TypeScript 契约定义

以下 TypeScript 定义与 `crates/oka-protocol/src/*.rs` 的 `serde` 输出 **逐字段完全一致**（已包含前述 3 处 `snake_case` 例外），可直接替换或扩展 `ui/protocol/types.ts`：

```typescript
// =========================
// 1. 基础枚举与聊天主模型
// =========================
export type ServerMode = "server" | "local";
export type MessageRole = "user" | "assistant" | "system";
export type MessageStatus = "streaming" | "complete" | "stopped" | "error";
export type DispatchMode = "auto" | "queue" | "steer" | "interrupt" | "new_task";
export type TaskState = "queued" | "running" | "waiting_decision" | "done" | "failed" | "canceled";
export type InboxKind = "queue" | "steer" | "interrupt";
export type PromoteMode = "steer" | "interrupt";
export type DecisionKind = "approval" | "ask_user" | "disambiguation" | "needs_review" | "qr_takeover";
export type DecisionOptionTone = "primary" | "default" | "danger";
export type DecisionStatus = "pending" | "resolved" | "expired";
export type ArtifactKind = "file" | "sheet" | "image" | "video";
export type ArtifactPreviewMode =
  | "pdf_pages"
  | "sheet_table"
  | "markdown"
  | "text"
  | "html"
  | "image"
  | "video"
  | "download_only";

export interface MessageReaction {
  emoji: string;
  count: number;
  reactedByMe: boolean;
  actors?: string[];
}

export interface ChatAttachmentRef {
  id: string;
  name: string;
  mime: string;
  size: number;
  url?: string;
}

// 注意：MessageBlock 内部属性为 snake_case（与 Rust oka-protocol 完全一致）
export type MessageBlock =
  | { type: "text"; markdown: string }
  | { type: "table"; title?: string; headers: string[]; rows: string[][] }
  | {
      type: "artifact";
      artifact_id: string;
      title: string;
      kind: ArtifactKind;
      mime: string;
      size: number;
      snapshot_id?: string;
    }
  | {
      type: "image";
      artifact_id: string;
      url: string;
      alt?: string;
      width?: number;
      height?: number;
    }
  | {
      type: "video";
      artifact_id: string;
      url: string;
      title?: string;
      duration_sec?: number;
    }
  | {
      type: "tool_capsule";
      tool_name: string;
      label: string;
      state: "running" | "done" | "failed";
      detail?: string;
    }
  | { type: "decision_ref"; decision_id: string };

export interface ChatMessage {
  id: string;
  role: MessageRole;
  status: MessageStatus;
  createdAt: number;
  thinking?: string;
  blocks: MessageBlock[];
  attachments?: ChatAttachmentRef[];
  reactions?: MessageReaction[];
  taskId?: string;
  replyToId?: string;
  sourceChannel?: string;
}

export interface SendMessageRequest {
  text: string;
  mode?: DispatchMode;
  attachments?: ChatAttachmentRef[];
  replyToId?: string;
  targetTaskId?: string;
  idempotencyKey?: string;
}

export interface SendMessageResponse {
  action: "started" | "queued" | "duplicate" | string;
  messageId: string;
  taskId?: string;
  inboxId?: string;
  decisionId?: string;
}

export interface TaskSummary {
  taskId: string;
  title: string;
  state: TaskState;
  stepLabel: string;
  toolCapsule?: string;
  snapshotId?: string;
  updatedAt: number;
}

export interface InboxItem {
  id: string;
  taskId: string;
  text: string;
  kind: InboxKind;
  position: number;
  createdAt: number;
}

export interface DecisionOption {
  id: string;
  label: string;
  description?: string;
  tone?: DecisionOptionTone;
}

export interface DecisionCard {
  decisionId: string;
  taskId?: string;
  kind: DecisionKind;
  status: DecisionStatus;
  title: string;
  body: string;
  risk?: string;
  screenshotUrl?: string;
  qrPayload?: string;
  allowCustomInput: boolean;
  options: DecisionOption[];
  resolutionLabel?: string;
  createdAt: number;
  expiresAt?: number;
}

export interface ResolveDecisionRequest {
  optionId?: string;
  customText?: string;
  skip?: boolean;
}

export interface ContextStats {
  usedTokens: number;
  maxTokens: number;
  messageCount: number;
}

export interface ChatSnapshotResponse {
  messages: ChatMessage[];
  tasks: TaskSummary[];
  decisions: DecisionCard[];
  inbox: InboxItem[];
  contextStats: ContextStats;
}

export interface WorkspaceSnapshot {
  id: string;
  label: string;
  autoPreWrite: boolean;
  filesChanged: number;
  createdAt: number;
}

// =========================
// 2. 上传与产物模型
// =========================
export interface UploadReceipt {
  id: string;
  name: string;
  mime: string;
  size: number;
  status: string;
}

export interface Artifact {
  id: string;
  taskId: string;
  taskTitle: string;
  kind: ArtifactKind;
  title: string;
  relPath: string;
  mime: string;
  size: number;
  previewMode: ArtifactPreviewMode;
  downloadUrl: string;
  thumbnailUrl?: string;
  pageCount?: number;
  snapshotId?: string;
  createdAt: number;
}

export interface SheetPreviewPage {
  artifactId: string;
  sheetNames: string[];
  sheetIndex: number;
  headers: string[];
  rows: string[][];
  offset: number;
  totalRows: number;
}

export interface DocumentPreviewPayload {
  artifactId: string;
  mode: ArtifactPreviewMode;
  text?: string;
  pageCount?: number;
  pageUrls?: string[];
  sheet?: SheetPreviewPage;
}

// =========================
// 3. 日程、待办、监听与记忆
// =========================
export type ScheduleKind = "once" | "daily" | "weekdays" | "weekly" | "monthly" | "cron";
export type ScheduleStatus = "active" | "paused" | "completed";
export type TodoStatus = "open" | "done" | "snoozed" | "dropped";
export type WatcherSourceKind = "http" | "web_socket" | "sse" | "webhook" | "filesystem" | "browser_cdp";
export type WatcherStatus = "active" | "paused" | "error";

export interface Schedule {
  id: string;
  title: string;
  prompt: string;
  kind: ScheduleKind;
  expression: string;
  timezone: string;
  status: ScheduleStatus;
  completedAt?: number;
  nextRunAt?: number;
  lastRunAt?: number;
  deliveryTarget?: string;
  createdAt: number;
}

export interface ScheduleRunRecord {
  id: string;
  scheduleId: string;
  ranAt: number;
  outcome: string;
  summary: string;
}

export interface TodoItem {
  id: string;
  title: string;
  note?: string;
  category?: string;
  parentId?: string;
  status: TodoStatus;
  completedAt?: number;
  dueAt?: number;
  snoozedUntil?: number;
  createdAt: number;
}

export interface Watcher {
  id: string;
  name: string;
  sourceKind: WatcherSourceKind;
  target: string;
  conditionSummary: string;
  status: WatcherStatus;
  cooldownSec: number;
  activeWindow?: string;
  silenceTimeoutSec?: number;
  lastCheckedAt?: number;
  lastTriggeredAt?: number;
  consecutiveErrors: number;
}

export interface WatcherHistoryRecord {
  id: string;
  watcherId: string;
  kind: string;
  summary: string;
  createdAt: number;
}

export interface WatcherDryRunResult {
  ok: boolean;
  matched: boolean;
  samplePreview: string;
  latencyMs: number;
}

export type MemoryDocCategory = "user" | "rules" | "playbook" | "topic" | "daily";

export interface MemoryDocSummary {
  path: string;
  title: string;
  category: MemoryDocCategory;
  chars: number;
  revision: number;
  updatedAt: number;
}

export interface MemoryDocDetail {
  summary: MemoryDocSummary;
  content: string;
}

export interface MemorySnapshot {
  id: string;
  reason: string;
  docCount: number;
  createdAt: number;
}

export interface MemorySearchHit {
  path: string;
  title: string;
  snippet: string;
  score: number;
}

export interface MemoryReflectionResult {
  runId: string;
  updatedPaths: string[];
  summary: string;
  createdAt: number;
}

// =========================
// 4. 启动引导、设置与集成
// =========================
export interface ServerCapabilities {
  multiUser: boolean;
  e2eeRemote: boolean;
  localCua: boolean;
  localFsWatcher: boolean;
  speechTranscribeReady: boolean;
}

export interface UserProfile {
  userName: string;
  assistantName: string;
  communicationStyle: string;
  onboardingCompleted: boolean;
}

export interface RemotePairedDevice {
  deviceId: string;
  name: string;
  platform: string;
  online: boolean;
  lastSeenAt: number;
}

export interface RemoteStatusView {
  enabled: boolean;
  relayUrl: string;
  relayConnected: boolean;
  lanAddresses: string[];
  onlineDevices: number;
  pendingPairings: number;
  devices: RemotePairedDevice[];
}

export interface BootstrapResponse {
  version: string;
  serverMode: ServerMode;
  isMock: boolean;
  capabilities: ServerCapabilities;
  profile: UserProfile;
  remoteStatus: RemoteStatusView;
}

export interface ModelOption {
  id: string;
  label: string;
  contextWindow: number;
  supportsVision: boolean;
}

export interface ModelProviderConfig {
  id: string;
  name: string;
  api: string;
  baseUrl: string;
  hasKey: boolean;
  enabled: boolean;
  models: ModelOption[];
}

export interface ModelRef {
  providerId: string;
  modelId: string;
}

export type ThinkingLevelConfig = "off" | "minimal" | "low" | "medium" | "high" | "max";
export type WebSearchMode = "auto" | "native" | "tools_api" | "off";

export interface ModelRoutingConfig {
  /** 向后兼容别名，与 planner 保持同步。 */
  primary: ModelRef;
  /** Orchestrator 规划模型（负责用户回合、工具报错与最终总结）。 */
  planner?: ModelRef | null;
  /** Orchestrator 执行模型（仅在健康的工具结果续跑回合切换；默认 null 表示与 planner 为同一模型）。 */
  executor?: ModelRef | null;
  /** 思考/推理强度（默认 "high"）。 */
  thinkingLevel?: ThinkingLevelConfig;
  /** 联网搜索策略（默认 "auto"，优先复用当前供应商自己的 BYOK Key）。 */
  webSearch?: WebSearchMode;
}

export interface CompactionConfig {
  autoCompactPercent: number;
  keepRecentTurns: number;
}

export interface UsageDayPoint {
  day: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;
}

export interface UsageReport {
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCostUsd: number;
  daily: UsageDayPoint[];
}

export interface McpToolInfo {
  name: string;
  description: string;
  autoApprove: boolean;
}

export interface McpServerView {
  name: string;
  description: string;
  transport: string;
  enabled: boolean;
  connected: boolean;
  autoApproveAll: boolean;
  category: string;
  tools: McpToolInfo[];
}

export interface SkillView {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  source: string;
}

export interface SandboxPolicy {
  backend: "off" | "workspace_write" | "restricted" | "oci_ephemeral" | "oci_sticky" | string;
  denyNetwork: boolean;
  autoSnapshotBeforeWrite: boolean;
  approvalMode: string;
}

export interface TriagePolicy {
  dropSelfOrigin: boolean;
  dedupeWindowSec: number;
  threadKeyPassthrough: boolean;
}

export interface ChannelView {
  id: string;
  name: string;
  enabled: boolean;
  connected: boolean;
  emojiAckEnabled: boolean;
  pendingPairings: number;
}

export interface RemotePairingSession {
  sessionId: string;
  manualCode: string;
  qrUri: string;
  expiresAt: number;
}

// =========================
// 5. SSE 实时事件流联合类型（注意 payload 一级字段名）
// =========================
export type ServerEvent =
  | {
      type: "hello";
      payload: {
        server_mode: ServerMode;
        is_mock: boolean;
        capabilities: ServerCapabilities;
        active_task_ids: string[];
        resyncRequired?: boolean;
      };
    }
  | { type: "message.upsert"; payload: { message: ChatMessage } }
  | { type: "message.reaction"; payload: { message_id: string; reactions: MessageReaction[] } }
  | { type: "task.progress"; payload: { task: TaskSummary } }
  | { type: "decision.open"; payload: { decision: DecisionCard } }
  | { type: "decision.resolved"; payload: { decision: DecisionCard } }
  | { type: "inbox.updated"; payload: { task_id: string; items: InboxItem[] } }
  | { type: "artifact.published"; payload: { artifact: Artifact } }
  | { type: "schedule.changed"; payload: { schedule_id: string; action: string } }
  | { type: "watcher.event"; payload: { watcher_id: string; kind: string; summary: string } }
  | { type: "memory.changed"; payload: { path: string; revision: number; source: string } }
  | { type: "system.status"; payload: { channels: ChannelView[]; remote: RemoteStatusView } };
```

---

<a id="6-核心业务流程与前端接入指南"></a>
## 6. 核心业务流程与前端接入指南

### 6.1 启动建连与全量同步（推荐时序）

1. **地址选择**：将正式环境默认地址从 `127.0.0.1:3090` 切换为 `127.0.0.1:8787`（或通过环境变量/构建配置注入）；若以嵌入式形式集成，先由宿主获取 Embed Token，随所有请求带 `Authorization: Bearer <token>` 或在本地调试带 `X-Oka-Workspace`。
2. **引导检测**：调用 `GET /v1/bootstrap`。若返回 `isMock === false`，禁用前端本地 Mock 自动写入旁路（如 `goalTurn` 解析并代调 `/v1/todos`、`/v1/schedules`）；若返回 `401`，弹出登录/重认证而不切回离线样例数据。
3. **首屏快照与资源拉取**：调用 `GET /v1/chat/snapshot`，随后并发拉取 `/v1/artifacts`、`/v1/schedules`、`/v1/todos`、`/v1/watchers`、`/v1/memory/docs`、`/v1/models/providers`、`/v1/usage/report`、`/v1/mcp/servers`、`/v1/skills`、`/v1/sandbox/policy`、`/v1/channels`、`/v1/triage/policy`（注意总请求仅 ~15 次，远低于 600 次/分钟配额）。
4. **建立 SSE 长连接**：调用 `GET /v1/events`（如有本地记录的最后 `seq`，附带 `?after_seq=<seq>`）；收到 `hello.payload.resyncRequired === true` 时重新执行第 3 步全量同步，同时在 UI 移除 `65 ms` 快轮询，仅当 `EventSource` 异常重连失败期间启用退避慢轮询（例如 >= 3000 ms）。

### 6.2 消息发送、幂等、排队、打断与停止

- **生成幂等键**：每次用户点击发送生成稳定 UUID/时间戳键作为 `idempotencyKey`；超时或网络错误重试时复用**同一个** `idempotencyKey`，防止同一轮用户消息被 `CoreShardPool` 重复建任务。
- **队列模式选择（`DispatchMode`）**：
  - `auto`（默认）：空闲直接开启任务（返回 `started`），正忙则自动进 Inbox 排队（返回 `queued`）；
  - `queue`：显式追加到收件箱末尾；
  - `steer`：要求 Agent 在下一次检查点调向纠偏；
  - `interrupt`：高优插队；
  - 发送后返回 `queued` 时，可调用 `POST /v1/tasks/{id}/inbox/{inbox_id}/promote` 将其提升为 `steer` 或 `interrupt`。
- **手动停止**：点击停止调用 `POST /v1/chat/stop`；内核下发 `CoreCommand::AbortConversation` 并将活跃任务标记为 `canceled`。

### 6.3 统一 5 类 HITL 决策卡（`DecisionCard`）

内核将所有需要人工干预的中断统一收敛为 `DecisionCard`（通过 `decision.open` 推送或随 `snapshot.decisions` 返回，并在消息流里以 `{ "type": "decision_ref", "decision_id": "..." }` 引用）：

| `kind` | 场景含义 | 关键扩展字段 |
|---|---|---|
| `approval` | 高危工具（如 `ssh` / `cua` / 敏感命令）执行授权 | `risk`（风险说明） |
| `ask_user` | 参数缺失或需求澄清追问 | `allowCustomInput: true` + `options` |
| `disambiguation` | 多任务/重名目标消歧 | `options` |
| `needs_review` | 崩溃恢复后未决的 `UnsafeExternal` 副作用核验 | `options` + `body` |
| `qr_takeover` | 浏览器扫码或人工接管登录 | `qrPayload` / `screenshotUrl` |

调用 `POST /v1/decisions/{id}/resolve` 提交 `{ "optionId": "..." }`、`{ "customText": "..." }` 或 `{ "skip": true }` 之一；收到响应或 `decision.resolved` 后将卡片状态置为 `resolved` 并禁用交互按钮。

### 6.4 工作区写前快照与一键撤销

`oka-runtime` 的 `LocalExecutionEnv` 在 `SandboxPolicy.autoSnapshotBeforeWrite == true` 时会在写入工作区文件前自动生成增量 BLAKE3 快照。
- 前端可通过 `GET /v1/snapshots` 获取快照列表，或从消息块 `artifact.snapshot_id` / 任务 `snapshotId` 取目标快照 ID；
- 用户触发“撤销修改”时调用 `POST /v1/snapshots/{id}/restore`，随后根据返回的 `restoredFiles` 与 `deletedExtraFiles` 刷新提示并同步文件状态。

### 6.5 内置工具清单、Orchestrator 路由与 8 家官方 API 兼容矩阵

在运行真实大模型前，管理端或设置页可通过 `PUT /v1/models/routing` 配置模型路由、思考强度（默认 `high`）与联网搜索策略（默认 `auto`）。

- **Orchestrator 模型路由**：采用 Google 式 `planner` + `executor` 双角色架构，**默认二者为同一个模型**（`executor: null`）。仅当用户显式配置了不同的 `executor` 时，健康的工具结果续跑回合会切到 `executor`（支持跨供应商与独立 Key）；用户新消息、工具报错、与强制收尾回合始终回到 `planner`。旧字段 `fast` / `strong` / `taskOverrides` / `fallbacks` 已移除（反序列化自动忽略以保持兼容）。
- **内置工具（默认 14 个，启用搜索/抓取时最多 16 个）**：`ask_user`、`create_office_doc`、`edit`、`find`、`grep`、`inspect_document`、`ls`、`manage_schedule`、`manage_todo`、`publish_artifact`、`react_message`、`read`、`shell`、`write`（严格按字母序排列并在发送给 LLM 前执行递归 `normalize_tool_schema`）。在 DeepSeek / Kimi 的 `auto` 或 `tools_api` 模式下额外注入 `web_search` 与 `web_fetch`；在其他供应商且 `sandbox.deny_network == false` 时注入 `web_fetch`（受 SSRF 私网拦截保护）。
- **Option A 联网权限边界**：供应商托管的联网能力（8 家原生 Server Search，以及 DeepSeek / Kimi 复用同一 BYOK Key 的 `/v1/tools/search` 与 `/v1/tools/fetch`）**仅受 `routing.webSearch != "off"` 控制，不被默认 `sandbox.deny_network: true` 阻断**；任意 URL 直连 HTTP `web_fetch` 回退与 OS `shell` 子进程网络仍严格受 `!sandbox.deny_network` 与私网 SSRF 校验限制。
- **支持的 `ModelProviderConfig.api` 值**：`openai-completions`、`anthropic-messages`（或 `anthropic`）、`openai-responses`、`deepseek`、`faux`（离线确定性桩）。

| 供应商 | 官方思考参数 | 多轮 `reasoning_content` 回传 | 联网搜索方式（BYOK 同 Key） | 关键约束 |
|---|---|---|---|---|
| **DeepSeek** | Chat: `thinking` + `reasoning_effort`（R1/reasoner 跳过 `thinking`）；Anthropic: `thinking` + `output_config.effort`；Responses: `reasoning.effort` | **必需**（带 `tools` 时所有 assistant 回合） | Agent（有本地工具）用 `/v1/tools/search` + `/v1/tools/fetch`；纯对话/强制 `native` 用 `deepseek_web_search` + `deepseek_read_url` | 官方硬约束：**原生搜索工具禁止与自定义函数工具混用**（否则 HTTP 400） |
| **Qwen / DashScope** | Chat: `enable_thinking` + 正整数 `thinking_budget`（2048/8192/16384/32768） | **必需** | Chat: `enable_search: true` + `search_options.search_strategy: "turbo"`（可与自定义工具共存） | 开启思考时必须传正整数 `thinking_budget` |
| **Kimi / Moonshot** | 仅传顶层 `reasoning_effort`（`off`/`minimal` → `low`） | **必需**（缺失返回 400） | Agent 用 `/v1/tools/search`（`text_query`/`limit`）+ `/v1/tools/fetch`；Responses 用 `{"type":"web_search"}` | K3+ **禁止**发送 `thinking` 对象 |
| **MiniMax** | Anthropic: `output_config.effort`；Chat: `reasoning_effort`；Responses: `reasoning.effort` | **必需** | Anthropic: `web_search_20250305`；Responses: `{"type":"web_search"}` | 默认常开 adaptive 思考 |
| **OpenAI** | Responses: `reasoning.effort`；Chat: `reasoning_effort` | 无需 | Responses: `{"type":"web_search"}` | 推荐 `/v1/responses` |
| **Anthropic / Claude** | Claude 5+ / Opus 4.7+: `thinking: {"type":"adaptive"}` + `output_config.effort`；旧版: `budget_tokens` | 无需 | Messages: `{"type":"web_search_20250305","name":"web_search"}` | `max_tokens` 需大于 `budget_tokens` |
| **Grok / xAI** | `reasoning_effort` / `reasoning.effort`（`low`/`medium`/`high`） | 无需 | Responses: `{"type":"web_search"}` | 最高档收敛为 `high` |
| **Meta / Muse & Llama** | `reasoning_effort` / `reasoning.effort` | 无需 | Responses: `{"type":"web_search"}` | `"none"` 会返回 HTTP 400，需收敛为 `"minimal"` |

---

<a id="7-现实现与-mock--ui-差异及联调避坑清单"></a>
## 7. 现实现与 Mock / UI 差异及联调避坑清单

以下 11 项均经过源码逐行核对，是前端接入 `oka-server` 当前版本时**最容易踩坑的地方**与内核侧待对齐的缺口：

| 序号 | 领域 | `oka-server` 现实现 | `oka-mock` / 前端 `ui/` 现况 | 前端联调避坑建议 & 内核补齐优先级 |
|---|---|---|---|---|
| 1 | **默认监听端口与主机** | 默认 `127.0.0.1:8787`（`OKA_BIND` 可改）；未静态托管前端 HTML | Mock 默认 `127.0.0.1:3090`；`okaClient.ts` 硬编码 `DEFAULT_BASE_URL = "http://127.0.0.1:3090"` | **立即处理**：前端支持运行时或构建期配置 `baseUrl` 指向 `8787`（或通过反向代理/CSP 配置放行） |
| 2 | **聊天同步方式与 429 限流** | 强制 `600 req/min` 租户限流；提供标准 SSE `GET /v1/events?after_seq=` | `okaClient.ts` 当前每 `65 ms` 快轮询 `/v1/chat/snapshot`（~923 req/min） | **P0 必改**：接入 `oka-server` 前必须切为 `/v1/events` SSE 增量更新，否则会立即触发 429 |
| 3 | **流式逐字增量事件** | `EffectWorker` 通过 `CoreCommand::StreamDelta` 把片段送入引擎，但对前端广播 `ServerEvent::MessageUpsert` **目前在整轮 LLM 结束后发送**（`status="complete"`） | Mock 在流式期间每轮递增 `status="streaming"` 切片给前端轮询渲染 | **P0 待齐**：正式内核需补充节流切片广播 `MessageUpsert (streaming)`，前端在此期间展示等待态即可 |
| 4 | **用户气泡 `replyToId` 与附件穿透** | `send_chat` 暂将 `req.attachments` 与 `replyToId` 记入 UI 内存消息，但提交给 `CoreShardPool::submit_input` 时仅传 `req.text` 字节；Agent 回复暂无 `replyToId` 指向用户消息，重启后内存消息投影待统一 | Mock 在内存中完整保留并自动生成回复 `replyToId` | **P0 待齐**：内核需把附件内容摘要/路径及引用上下文传入执行 Prompt，并在重启时从 SQLite 重建 `ChatMessage[]` 视图 |
| 5 | **表情返回结构与自动 👀** | `POST /v1/messages/{id}/reactions` 返回 **`{"reactions":[...]}`**，操作者暂记 `"me"`；**未内置**接受用户消息后自动给该消息加 👀 | Mock 返回**裸数组** `MessageReaction[]`；`okaClient.ts` 写后重拉快照；Mock 在普通场景自动加 `"👀"`（`actors:["oka"]`） | **P0 必知**：前端解析反应接口时需同时兼容 `{reactions}` 对象和裸数组；自动 👀 与 `"user"`/`"oka"` 规范需在内核补齐 |
| 6 | **文件上传收据与原件下载** | `POST /v1/uploads` 返回 `UploadReceipt`（`status:"ready"`，**无 `url` 字段**），且仅内存记录列表不保存文件字节；**缺少 `GET /v1/uploads/{id}` 路由** | Mock 返回含 `url: "/v1/uploads/{id}"`（`status:"staged"`），并用 SQLite 持久化上传字节及提供 `GET /v1/uploads/{id}` 下载 | **P0 阻塞项**：内核需补充 SQLite 上传存储、`UploadReceipt.url` 及 `GET /v1/uploads/{id}`；前端在内核补齐前若发送附件会无法从服务端回读原件 |
| 7 | **三个 Toggle 响应体形状** | `/v1/mcp/servers/{name}/toggle`、`/v1/skills/{id}/toggle`、`/v1/channels/{id}/toggle` 返回 **`{"ok":true,"enabled":bool}`** | Mock 均返回更新后的**完整对象**（`McpServerView` / `SkillView` / `ChannelView`） | **P1 避坑**：前端收到 `{ok, enabled}` 时**切勿直接覆盖整条记录**，应局部只更新 `enabled` 字段或重拉对应列表 |
| 8 | **Resolve / Promote / Delete 响应** | `/decisions/{id}/resolve` 回 `{"ok":true,"delivery":"..."}`；`/promote` 回 `{"ok":true}`；各 `DELETE` 回 `{"ok":bool}` | Mock 分别返回完整 `DecisionCard`、完整 `InboxItem`、HTTP `204` | **P1 避坑**：前端根据 HTTP 2xx 配合 SSE 事件更新本地状态，不强依赖 HTTP Body 返回完整实体；内核侧对 `NotFound` 决定返回 404/409 |
| 9 | **产物预览能力范围** | `GET /v1/artifacts/{id}/preview` 仅对内存字节做 `from_utf8_lossy` 填 `text`，`sheet` 始终 `null`、`pageUrls` 为空 | Mock 对 `sheet_table` 返回完整模拟 `SheetPreviewPage`，对 `pdf_pages` 返回 `\f` 分页文本 | **P1 避坑**：二进制/表格文件需引导走 `/v1/artifacts/{id}/download` 另存，待内核接入表格/PDF 解析器后再开启内嵌分页预览 |
| 10 | **记忆快照查询副作用 & 日程表达式** | `GET /v1/memory/snapshots` 每次查询会**新建一条快照**；`compute_next_run_at` v0.1 中 `Monthly` 固定 `+30d`、`Cron` 固定 `+1h` 且按 UTC 计算 | Mock 返回历史快照列表并按上海时区解析四类日程 | **P1 待齐**：将 `GET /v1/memory/snapshots` 改为纯只读，并补全时区与 Cron 解析 |
| 11 | **多会话（旁聊）& 账号认证** | `/v1/chat/*` 操作租户单一默认会话 `default_conv_id`；`/v1/auth/login` 仅占位非空检查；无 `/v1/threads`、`/v1/search`、`/v1/library` | 前端本地持久化 `sideChats` 并自维护全局搜索与空间 | **P1/长期演进**：旁聊与全局搜索暂留前端本机，待第二阶段开放 `/v1/threads` 等端点后再迁移 |

---

<a id="8-本地启动与最小化联调验收"></a>
## 8. 本地启动与最小化联调验收

### 8.1 本地启动 `oka-server`

在 Windows PowerShell 中启动正式内核服务（以监听 `127.0.0.1:8787` 为例）：

```powershell
$env:OKA_BIND = "127.0.0.1:8787"
$env:OKA_DATA_DIR = ".\.oka-data-dev"
$env:OKA_MODE = "local"
$env:OKA_EMBED_SECRET = "dev-local-embed-secret-change-me"
$env:RUST_LOG = "oka_server=info"
# 如需驱动真实模型（配合后续 PUT /v1/models/routing），设置对应 Key：
# $env:OPENAI_API_KEY = "<your-api-key>"

cargo run --release -p oka-server
```

### 8.2 最小化接口连通验证命令

启动成功后，可在另一终端执行以下命令核验核心握手、配额、SSE 实时流及发送链路是否就绪：

```powershell
# 1. 健康探活
Invoke-RestMethod -Uri "http://127.0.0.1:8787/health"

# 2. 启动引导信息（确认 isMock 为 False）
Invoke-RestMethod -Uri "http://127.0.0.1:8787/v1/bootstrap"

# 3. 验证 SSE 事件流握手帧（event: hello）
curl.exe -N -m 3 http://127.0.0.1:8787/v1/events

# 4. 发送测试消息（默认 Faux 模型将确定性回复并通过 SSE message.upsert 推送）
$body = @{
    text = "你好 oka，确认内核连通状态"
    mode = "auto"
    idempotencyKey = "smoke-check-001"
} | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:8787/v1/chat/send" `
    -ContentType "application/json; charset=utf-8" -Body $body

# 5. 检查聊天快照中的用户与助手消息记录
Invoke-RestMethod -Uri "http://127.0.0.1:8787/v1/chat/snapshot"
```
