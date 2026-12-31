# oka 前后端接口交接规划

**适用范围**　NSH Web、Windows 客户端及两端的手机宽度和桌面聊天分栏。基线为仓库中的 `ui`、`oka-protocol`、`oka-mock` 与 `oka-server`，文档版本 1.1，供后端评审、拆单和联调。示例数据均为虚构。

**本轮补充 · 从实际页面验收**　先看[交互走查与缺口](#audit)，再按场景查[IM 收发](#im)、[内容生成和追问](#content)、[文档生成与修订](#produce)、[文件展示与定位](#render)、[目标与其他入口](#support)、[端到端验收](#examples)。第 12–18 节只规定用户输入、业务结果和失败后可继续的操作。第 1–11 节保留既有对接资料，第 10 节是仓库清单。若现有返回值小于能力要求，差额即为待补项。

**首轮交付标准**　用户在聊天中发文字或文件，Agent 能在这条用户消息上自动回应表情，再给出可停止、可引用的答复。用户能对答复点赞、加其他表情或撤回。重启后，消息、双方表情、已发送的文件原件和原消息定位仍然有效。用户描述目标后，Agent 真正保存它，目标页随之更新。

[优先级与职责](#scope) · [连接与通用约定](#common) · [聊天与决策](#chat) · [双向表情](#reactions) · [事件同步](#events) · [会话与搜索](#threads) · [附件与资源库](#library) · [目标与定时](#goals) · [资料与设置](#settings) · [接口总表](#inventory) · [联调验收](#acceptance)

<a id="scope"></a>
## 1. 先对齐交付边界

本文用 **现状** 描述可从代码确认的行为，用 **约定** 描述本次建议交付的契约，用 **新增** 标识仓库里还没有的接口或字段。接口总表中的“接入”表示已存在前端调用路径，服务端是否达到验收标准需单独判断。优先级及新增路径为建议，双方评审后冻结。

| 顺序 | 后端交付 | 前端配合 | 验收入口 |
|---|---|---|---|
| P0-1 | 确认服务地址、身份与工作区，返回启动信息和真实聊天快照 | 区分未登录、服务不可用与主动离线，清除示例数据混入 | 启动、帮助与支持 → 重新连接 |
| P0-2 | 消息幂等、引用与附件入模、真实内容生成、流式回复、停止、卡片决策，**Agent 自动表情和用户手动表情** | 区分排队与已接收，按消息 ID 合并正文与表情 | 主聊天、追问、审批、右键或长按消息 |
| P0-3 | 原件保存与下载，生成、预览和修订文档，关联来源消息 | 发送失败保留草稿，恢复缩略图，跳回对应会话 | 输入框、资源库、预览、原消息 |
| P0-4 | 对话创建目标、子目标、修改及完成，按时执行和投递 | 移除正式环境的模拟答复，刷新待办与计划 | 目标、已完成、设置 → 日程计划 |
| P1 | 外部 IM 渠道收发与投递核验、服务端旁聊、统一搜索、历史分页，设置、监听、记忆及配置开关 | 迁移本地索引，处理部分失败和冲突 | 聊天列表、搜索、设置 |
| 可选 | 空间与资料的账号级保存、语音识别 | 经产品确认后接入，保留本地使用方式 | 空间、头像资料、输入框 |
| 暂缓 | 通话、设备互联和实际支付 | 不增加入口，不依赖配对成功完成首屏 | 已有占位仅为兼容 |

四个主入口是聊天、搜索、目标、资源库。不同视口共用契约。抽屉、分栏、底栏、键盘避让、动效、文件选择、图片缩放、复制和高亮均由前端处理。目标页保留追踪、子目标和已完成管理，不增加探索或强制创建表单。

**对话优先**　点击“添加子目标”“重命名”“更换头像”“在聊天中讨论”等只打开会话和预填草稿。用户发送后才可能发生写入。对于需要澄清的指令，先问清楚，再执行一次。设置中的明确开关、勾选完成和表情点击可以直接提交。

<a id="common"></a>
## 2. 连接与通用约定

- **现状**　前端默认 `http://127.0.0.1:3090`，本机 mock 同时托管网页。`oka-server` 默认 `127.0.0.1:8787`，可用 `OKA_BIND` 更改。联调应显式选择 API 地址或设置代理，不能仅启动两个服务就假设前端已切换。`ui/nsh.json` 当前只放行本机主机，线上域名、HTTPS 下载及跨域策略需要同步配置。
- **启动顺序**　读本机状态 → `GET /v1/bootstrap` → `GET /v1/chat/snapshot` → 并行读取产物、计划、待办、监听、记忆目录、模型、用量、MCP、技能、沙箱、渠道、设备状态和分流策略。单个可选模块失败应展示该模块的空态或重试入口。验收时核对 `isMock:false` 和实际请求地址。
- **身份**　现有请求没有统一附带鉴权头。正式服务可解析嵌入令牌和工作区，但现有登录只检查非空并返回固定角色，默认工作区回退不能作为线上鉴权。建议本地单用户与部署模式明确区分。部署模式由受信任的账号系统签发凭证，API、事件流、预览和下载都校验同一用户及工作区。禁止从请求体认定操作者身份。`401` 触发重新认证，不能静默切到带示例数据的离线状态。嵌入令牌签发只允许受信服务调用。
- **数据形状**　UTF-8 JSON，成功时直接返回表中对象或数组。当前客户端将 `204` 视为成功，其他 2xx 尝试读取 JSON。创建可以用 `201`、异步接受用 `202`。错误返回非 2xx 和 JSON，不能对失败返回 `200 {"ok":false}`。二进制、multipart 和 SSE 另定。路径参数逐个 URL 编码。
- **标识及时间**　ID 为不透明字符串。时间用 Unix 毫秒，大小用字节，时区用 IANA 名称。字段一般为 camelCase，枚举值为 snake_case。例外是消息块和 SSE 直接载荷中的 `artifact_id`、`message_id` 等，详见第 3、5 节。`?` 表示可省略，`T[]` 表示数组。列表无记录返回 `[]`。
- **同步边界**　服务端以工作区、账号、会话和资源归属做权限校验。缓存按稳定的账号 ID 分区，建议 bootstrap 增加 `accountId`、`workspaceId`。本地旁聊、头像、草稿不会因联网而自动上传。跨设备互联不在本期范围。

### 2.1 启动响应示例

```json
{
  "version": "0.1.0",
  "serverMode": "local",
  "isMock": false,
  "capabilities": {
    "multiUser": false,
    "e2eeRemote": false,
    "localCua": false,
    "localFsWatcher": false,
    "speechTranscribeReady": false
  },
  "profile": {
    "userName": "小林",
    "assistantName": "oka",
    "communicationStyle": "简洁",
    "onboardingCompleted": true
  },
  "remoteStatus": {
    "enabled": false, "relayUrl": "", "relayConnected": false,
    "lanAddresses": [], "onlineDevices": 0, "pendingPairings": 0, "devices": []
  }
}
```

`serverMode` 取 `server` 或 `local`。它与是否模拟、客户端是否联网是三个独立状态。建议加可选能力标志 `reactionSet`、`eventReplay`、`threadApi`、`uploadDownload`，缺省按旧实现处理。

### 2.2 错误、并发与重试

保留现有 `error` 字符串，**新增约定**为可定位错误的 `code`、`requestId`、`retryable` 和可选 `field`。前端目前把非 2xx 折叠为 null，需先保留 HTTP 状态和响应体。

```json
{"error":"该决策已处理","code":"DECISION_CLOSED","requestId":"req_17","retryable":false}
```

| HTTP | 例子 | 客户端动作 |
|---|---|---|
| 400 / 422 | 空消息、非法表情、无效时间或越界参数 | 指明字段，保留输入 |
| 401 / 403 | 登录失效、无权访问 | 重新认证或拒绝操作，不回退到其他工作区 |
| 404 / 410 | 原消息已删除、暂存件过期 | 留在原页，提示不可用或重新上传 |
| 409 | 相同幂等键载荷冲突、版本落后、决策已关闭 | 取最新数据，保留未提交内容 |
| 413 / 507 | 文件超限、存储不足 | 指明失败文件，不发布残缺资料 |
| 429 / 5xx | 超限或临时不可用 | 遵循 Retry-After，带退避重试读取或有幂等保障的写入 |

发送使用已有 `idempotencyKey` 字段。其余新增写操作建议使用 `Idempotency-Key` 请求头，作用域包括工作区、用户、操作及资源。一次手势一次键，网络重试复用原键，同键同载荷返回原结果，同键异载荷返回 409。旧 toggle 操作超时先查状态，不能盲重试。

<a id="chat"></a>
## 3. 聊天、回复、任务与决策

### 3.1 发送、排队与停止

`POST /v1/chat/send` 请求示例。附件来自已成功上传的收据，`replyToId` 指被引用的同一会话原消息。普通文字可以省略附件和引用。只有附件时允许空文本，两者都为空应拒绝。

```json
{
  "text":"请按这份周报整理下周计划",
  "mode":"auto",
  "replyToId":"msg_a0",
  "attachments":[{"id":"upl_7","name":"周报.md","mime":"text/markdown","size":184,"url":"/v1/uploads/upl_7"}],
  "idempotencyKey":"send_001"
}
```

```json
{"action":"started","messageId":"msg_u1","taskId":"task_1"}
```

| 字段 / 分支 | 约定 |
|---|---|
| `mode` | 现 UI 发送 `auto`。协议还接受 `queue / steer / interrupt / new_task`，可选 `targetTaskId`。`mockReply` 仅为演示数据，正式服务不得据此代写回复。 |
| `started` | `messageId` 是持久化的用户消息 ID。首个快照或事件与发送回执可乱序，按 ID 去重。Agent 使用另一个稳定 ID，`replyToId=msg_u1`。 |
| `queued` | 返回 `inboxId` 和可用的 `taskId`，保留上传与引用。展示排队状态。未生成消息时不可拿临时 ID 当作可回应的气泡。 |
| `duplicate` | 返回首次提交的原始 ID 和当前处理状态，不能二次执行、加表情、生成附件或创建目标。 |
| 停止 | 当前 `POST /v1/chat/stop` 无请求体，作用于默认会话。多会话时增加 `threadId`、`taskId`，只停止目标回合。保留已生成文字，消息进入 `stopped`，任务进入 `canceled`，迟到片段不得重新激活。 |

**已知差异**　当前 UI 仅依赖 `messageId` 立即插入用户气泡，未发送幂等键。mock 排队时借用 inbox ID，正式路由在排队和重复分支仍可能生成没有对应消息的新 ID。建议正式端在接受排队时也落用户消息，并返回其真实 ID，前端按 `action` 分流。现正式任务提交主要传文本，需把附件引用、引用上下文和会话归属一起交给执行层。正式 worker 还需补齐可增量更新的回复以及答复指向用户原消息的关联。

### 3.2 快照与消息模型

`GET /v1/chat/snapshot` 返回 `{messages:ChatMessage[], tasks:TaskSummary[], decisions:DecisionCard[], inbox:InboxItem[], contextStats:{usedTokens,maxTokens,messageCount}}`。当前 UI 主要消费前三项。mock 有可选 `restoredMessageIds:string[]` 表示重启恢复的历史上传消息，避免误判还在等待回复。建议正式快照增加 `snapshotSeq` 与 `activeTurn?`，恢复时从任务和回合状态判断是否等待。

```json
{
  "id":"msg_a1","role":"assistant","status":"complete","createdAt":1800000000200,
  "taskId":"task_1","replyToId":"msg_u1",
  "blocks":[
    {"type":"text","markdown":"已整理好下周计划。"},
    {"type":"artifact","artifact_id":"art_8","title":"下周计划.md","kind":"file","mime":"text/markdown","size":520,"snapshot_id":"snap_8"}
  ],
  "reactions":[{"emoji":"👍","count":1,"reactedByMe":true,"actors":["user"]}]
}
```

`ChatMessage` 必填 `id, role, status, createdAt, blocks`。可选 `attachments[], reactions[], taskId, replyToId, sourceChannel, thinking`。`role` 为 `user / assistant / system`。`thinking` 只提供用户可见的处理摘要。`streaming` 可先返回空块，按同一 ID 更新到 `complete / stopped / error`。历史按 `createdAt` 升序，同毫秒用稳定序号排序。旧消息重新进入视口不应被当作新回复。

| `blocks[].type` | 其余字段 | 前端呈现 |
|---|---|---|
| `text` | `markdown` | 正文、复制与引用摘要 |
| `table` | `title?, headers:string[], rows:string[][]` | 表格，复制 TSV，Web 复制 CSV，桌面可保存 CSV |
| `artifact` | `artifact_id, title, kind, mime, size, snapshot_id?` | 文件卡片、预览、写前撤销 |
| `image` | `artifact_id, url, alt?, width?, height?` | 图片和资源库缩略图 |
| `video` | `artifact_id, url, title?, duration_sec?` | 视频卡片与播放 |
| `tool_capsule` | `tool_name, label, state, detail?` | 运行状态 `running / done / failed` |
| `decision_ref` | `decision_id` | 从对应会话的决策集合取卡片 |

### 3.3 任务与需要用户回答的卡片

- `TaskSummary` 包含 `taskId, title, state, stepLabel, updatedAt, toolCapsule?, snapshotId?`。状态为 `queued / running / waiting_decision / done / failed / canceled`。它是一次执行记录，不能与用户追踪的目标混用。
- `InboxItem` 包含 `id, taskId, text, kind, position, createdAt`，`kind` 为 `queue / steer / interrupt`。提级接口接收 `{"mode":"steer"}` 或 `{"mode":"interrupt"}`，更新队列并通知前端。
- `DecisionCard` 包含 `decisionId, taskId?, kind, status, title, body, risk?, allowCustomInput, options[], createdAt, resolutionLabel?, qrPayload?, screenshotUrl?, expiresAt?`。选项为 `{id,label,description?,tone?}`，样式 `primary / default / danger`。五种卡片分别为审批 `approval`、追问 `ask_user`、消歧 `disambiguation`、人工复核 `needs_review`、扫码接管 `qr_takeover`。二维码仅展示，不承担支付。
- `POST /v1/decisions/{id}/resolve` 传 `{"optionId":"approve"}` 或 `{"customText":"选第二个版本"}`，协议另有 `{"skip":true}`，三选一。先校验归属、有效期、可选项、自由输入许可和 `pending` 状态，再提交。返回 `resolved` 或 `expired` 后禁用按钮。重复或过期返回 409。正式路由当前可能在执行层返回 NotFound 时仍报成功，需修正。
- **新增约定**　如果用户提交的选项或自填内容作为回答展示，应在一次提交中创建一条 `role=user` 的回答，返回 `{ok:true,decisionId,messageId}`，触发第 4 节自动回应。没有可见用户消息的后台确认只更新卡片，不能把表情贴到 Agent 的提问上。
- “撤销修改”目前取首个产物块的 `snapshot_id`。有任务的 `snapshotId` 时应保持二者一致。恢复前校验快照作用域，建议先建保护点，再返回真实恢复统计并刷新相关产物。聊天清空、记忆回滚和工作区恢复是三种不同操作。

<a id="reactions"></a>
## 4. 双向表情回应 · P0

**一个表情属于一条原消息。** Agent 给用户的回答加 👀，用户给 Agent 的答复点赞，两件事使用同一份消息表情数据。都不发送额外的聊天气泡，不计为新一轮对话，不触发新任务。点赞、点踩是表情交互，不默认代表评分、模型训练授权或工单。

| 场景 | 操作者 | 目标消息 | 触发和结果 |
|---|---|---|---|
| Agent 收到用户请求 | 后端 Agent | 用户刚发出的 `msg_u1` | 消息成功入库后自动回应。建议默认 👀，表示已收到，文字回复可继续生成。 |
| 用户回答 Agent 的追问 | 后端 Agent | 新的用户回答 `msg_u2` | 包含直接文字、引用回答、形成气泡的选项和自填答复。响应这次回答，不能沿用上一条用户消息的 ID。 |
| 用户给 Agent 点赞或其他回应 | 已登录用户 | Agent 回复 `msg_a1` | 悬停笑脸、右键或长按打开菜单，选择 👍、❤️、😂、👀、⭐、👎。同一用户可给一条消息加不同表情。 |
| 点已有徽标 | 已登录用户 | 该徽标所在消息 | 当前用户没有此表情则参与，有则仅撤自己的。用户也可点自己消息上的 Agent 徽标。 |
| 离线、旁聊、本机资料对话 | 本机用户 | 本地消息 ID | 当前仅修改本机消息。未迁移的本机 ID 不得向在线主聊提交。 |

### 4.1 现有接口和统一结果

现有 `POST /v1/messages/{id}/reactions`，路径 ID 是目标消息，正文为 `{"emoji":"👍"}`。语义为切换当前用户自己的回应。**正式服务**返回 `{"reactions":[…]}`，**mock** 返回裸数组。当前客户端写后重拉快照。约定统一为对象，并允许以下新增定位字段和版本号，迁移时兼容裸数组。

```json
{
  "messageId":"msg_a1",
  "threadId":"main",
  "reactionVersion":1,
  "reactions":[{"emoji":"👍","count":1,"reactedByMe":true,"actors":["user"]}]
}
```

| 字段 | 约束 |
|---|---|
| `emoji` | 一个允许的完整 emoji 序列。按完整字符串处理 ❤️，不能按单个 UTF-16 单元截断。第一版支持上列六种。 |
| `count` | 对该表情有有效记录的不同操作者数。为 0 时删除这一组，全部撤销返回 `reactions:[]`。UI 只在大于 1 时显示数字。 |
| `reactedByMe` | 当前查看者是否点过该表情，由服务端按身份计算。Agent 单独回应时为 false。 |
| `actors?` | 单用户兼容字段，建议统一 `oka` 表示助手、`user` 表示本人。正式端现有 `me` 需映射。多人场景用稳定的授权标识，不能从显示名推断身份，也不可把一个人的 `reactedByMe` 广播给所有人。 |
| `reactionVersion` | 新增，按消息单调递增。每次返回这条消息的完整表情集合。旧版本、本地重复事件和更早的正文快照不能覆盖较新回应。 |

**新增建议**　支持幂等 `PUT /v1/messages/{id}/reactions/me`，请求 `{"emoji":"👍","active":true}` 设置，`active:false` 撤销，响应同上。优先由能力开关启用。旧 POST 保留到两端切换完成。并发点击按消息和表情串行提交或合并为最终目标值。失败时回退未确认的高亮并重新获取该消息，超时不能再切换一次。

### 4.2 Agent 自动回应的执行规则

1. 正式服务接受用户消息并确定真实 `messageId` 后，Agent 才能在该消息上回应。浏览器不得冒充 Agent。系统通知、Agent 自己的消息、表情事件、草稿和失败发送均不应触发回应。
2. 建议主聊默认启用“已收到”回应，覆盖普通消息、纯附件、后续回答与短回复。若要按语境选择其他表情，可由 Agent 选择允许集合内的一种或不回应。明确要求“只回复 OK”等严格输出场景建议保留现有静默例外。具体策略见第 11 节待确认项。
3. 表情及其变更应可恢复。同一工作区、会话、消息、操作者和表情只计一次。自动换表情时只替换该 Agent 的自动记录。发送重试、任务恢复、重放历史和重新打开窗口均不得重复加一。
4. 同一消息的表情与正文分别更新。用户能对流式答复操作时，后续正文更新必须保留已确认的表情。自动回应失败不阻塞正文，失败可在后台幂等补偿。取不到消息返回 404，越权拒绝，不能接受请求体指定 `actorId` 或 `reactedByMe`。
5. `ChannelView.emojiAckEnabled` 是渠道回执配置。它不控制主聊天的徽标，也不等价于用户的点赞。若以后需要偏好开关，单独增加主聊天配置，默认不引入新设置页面。

**实现差距**　mock 的 `spawn_mock_turn` 对普通消息追加 👀，短答、部分目标与 `mockReply` 路径会绕过。当前正式路由只有手动 toggle，已有聚合值与 actors 列表可能不同步。服务重启后还需重建消息及表情投影，不能依赖内存中的计数。不要把 mock 的直接 push 逻辑照搬为并发写入。

### 4.3 双向表情联调样例

| 顺序 | 行为 | 消息 | 验收值 |
|---|---|---|---|
| 1 | 用户答复“选择方案二”，Agent 自动回应 | `msg_u2` | 👀 ×1，`reactedByMe=false`，仅 oka |
| 2 | 用户也点一次 👀 | `msg_u2` | 👀 ×2，`reactedByMe=true` |
| 3 | 用户再点一次 👀 | `msg_u2` | 👀 ×1，`reactedByMe=false`，保留 oka |
| 4 | Agent 生成答复，用户点 👍 和 ❤️ | `msg_a2` | 两组各 ×1，双方消息彼此独立 |
| 5 | 用户撤回 👍 | `msg_a2` | 只余 ❤️，`msg_u2` 的 👀 不变 |
| 6 | 刷新、重连、重启、重放同一批事件 | 两条消息 | 与第 5 步完全一致，无重复气泡或新增任务 |

### 4.4 一次追问的消息与事件顺序

下图采用建议契约。HTTP 回执和 SSE 允许乱序到达，客户端按消息 ID、事件序号和表情版本去重。决策卡点击与直接发送文字选用其中一个入口，不能提交两次。

```mermaid
sequenceDiagram
    participant UI as 网页或客户端
    participant API as 会话服务
    participant Bot as Agent
    alt 用户直接回答
        UI->>API: POST /v1/chat/send
    else 用户回答可见的追问卡片
        UI->>API: POST /v1/decisions/{id}/resolve
    end
    API->>API: 提交用户回答 msg_u2
    API-->>UI: 返回 messageId 并推送 message.upsert
    API->>Bot: 接收本次回答
    Bot->>API: 为 msg_u2 添加自动回应 👀
    API-->>UI: message.reaction 命中 msg_u2
    Bot->>API: 生成答复 msg_a2
    API-->>UI: message.upsert 更新 msg_a2 到 complete
    UI->>API: 为 msg_a2 设置 👍
    API-->>UI: 返回并推送 msg_a2 的最新表情集合
```

<a id="events"></a>
## 5. 实时事件与恢复

**现状**　前端调用 `GET /v1/chat/snapshot`，流式或末条用户消息等待中约每 65 ms 轮询，空闲约 1800 ms。按零网络耗时估算，持续快轮询理论上约 923 次/分钟，超过正式服务默认的 600 次/分钟配额。建议改为一次快照加 SSE，断线时才退避轮询。mock 的广播没有正式服务的序号重放能力。

**连接**　`GET /v1/events?after_seq=41`，接受 `text/event-stream`。正式服务握手事件名为 `hello`，业务事件名为 `oka`，JSON 的 `type` 决定动作。正式服务用 `id` 携带序号，空闲约 15 秒保活。以下样例中 `reaction_version` 为新增字段，其余沿用现有大小写。

```text
id: 42
event: oka
data: {"type":"message.reaction","payload":{"message_id":"msg_u2","reaction_version":1,"reactions":[{"emoji":"👀","count":1,"reactedByMe":false,"actors":["oka"]}]}}

```

| JSON type | payload 中的字段 | UI 动作 |
|---|---|---|
| `hello` | `server_mode, is_mock, capabilities, active_task_ids, resyncRequired?` | 恢复任务，决定是否全量同步 |
| `message.upsert` | `message` | 按 ID 插入或更新整条消息，正文块不能重复拼接 |
| `message.reaction` | `message_id, reactions` | 只替换指定消息的表情集合，保留引用与正文 |
| `task.progress` | `task` | 任务状态、活动记录、停止按钮 |
| `decision.open / decision.resolved` | `decision` | 插入或关闭卡片 |
| `inbox.updated` | `task_id, items` | 更新对应任务的排队项 |
| `artifact.published` | `artifact` | 更新产物目录，与消息双向匹配后显示资源 |
| `schedule.changed` | `schedule_id, action` | 重取计划，同时刷新目标 |
| `watcher.event` | `watcher_id, kind, summary` | 刷新监听与相关历史 |
| `memory.changed` | `path, revision, source` | 更新目录，编辑中有冲突则保留草稿 |
| `system.status` | `channels, remote` | 更新状态摘要，不启动互联 |

**新增约定**　增加 `todo.changed`、`thread.changed`、`artifact.removed`，并在多会话事件携带 `thread_id` 或嵌套对象的 `threadId`。快照一起返回 `snapshotSeq`。客户端先应用快照，随后从该序号增量订阅，按工作区记录最后成功应用的序号。如果没有快照水位，先订阅并缓冲再拉快照。重复事件忽略，缺号、`resyncRequired:true` 或无法续传时重新拉快照与受影响目录。尚未收到原消息的表情先按 ID 缓存，获取原消息后应用。断线回补不得重复播放新消息动效。

<a id="threads"></a>
## 6. 旁聊、搜索与跳回原消息

当前 `main` 使用主聊接口。旁聊新建、改名、置顶、归档、恢复、删除和历史保存在本机。全局搜索在本机聚合会话、消息摘要、决策、文件标题、任务名和导航入口。`GET /v1/chat/search?q=…` 当前仅覆盖主聊文本，不能替代全局搜索。

### 建议新增的接口 · P1

| 操作 | 请求 | 结果 |
|---|---|---|
| `GET /v1/threads` | `archived?, q?, cursor?, limit?` | `{items:ChatThread[],nextCursor?}`，置顶优先，再按更新时间倒序 |
| `POST /v1/threads` | `{title?}` | 服务端生成 `ChatThread`，首条消息可补标题 |
| `PATCH /v1/threads/{id}` | `{title?,pinned?,archived?}` | 更新后的完整对象，恢复传 `archived:false` |
| `DELETE /v1/threads/{id}` | 无正文，页面确认后提交 | 204，禁止删除固定主聊，清理该会话索引和无引用原件 |
| `GET /v1/threads/{id}/messages` | `before?, after?, limit?` 或 `around=消息ID` | `{items:ChatMessage[],prevCursor?,nextCursor?}`，按时间正序，around 应包含目标消息 |
| `GET /v1/search` | `q, scope?, threadId?, archived?, cursor?, limit?` | `{items:[{type,title,snippet,threadId,messageId?,resourceId?,updatedAt}],nextCursor?}` |

`ChatThread={id,title,updatedAt,pinned?,archived?}`。搜索类型建议 `thread / message / decision / artifact / upload`，导航命令继续本地匹配。发送、停止、快照和事件新增可选 `threadId`，缺省主聊。消息 ID 如非工作区全局唯一，表情、决策和文件定位均需明确会话标识。

**定位流程**　保存当前草稿 → 打开来源会话 → 需要时按 `around` 取邻近消息 → 列表布局完成后居中并短暂高亮。不得被自动滚到底部覆盖。已删除或无权限时提示“原消息已不可用”，不要跳去另一条同名消息。分栏保持预览侧的筛选和浏览位置。选择文件、切换分类和创建未发送的草稿不产生服务端消息。

<a id="library"></a>
## 7. 上传、模型产物与资源库

### 7.1 原件生命周期

1. 用户选择、拖放、粘贴或移除附件时只处理本地草稿。点发送才逐个 `POST /v1/uploads`，请求为 `multipart/form-data`，文件字段 `file`。单个文件最大 **16 MiB（16,777,216 字节）**，multipart 包装开销另计。不要擅自设置前端未约定的文件个数上限。
2. 返回暂存收据。客户端检查 ID 和大小，全部成功后按原顺序随聊天提交。服务端检查归属、大小、有效期和原件存在性，自行生成下载地址。任一失败则整条发送失败，保留文字、引用与附件以便重试。
3. 在同一事务或可恢复流程中提交用户消息与附件关联。持久化原始字节、名称、MIME、大小、归属及 ID，按需保存校验值。任务层需能按授权读到原件，不能仅把文件名发给模型。成功发送后才进入资源库，排队期间固定对应收据，避免过期。
4. `GET /v1/uploads/{id}` 读回原件，返回二进制，保留 UTF-8 原名和字节数。下载用 `Content-Disposition: attachment`，对不可信内容禁用类型嗅探。未提交的文件可用 `DELETE /v1/uploads/{id}` 取消，已关联的文件禁止用暂存删除接口误删。过期暂存件应自动清理。
5. 首次打开资源库按需读缩略图或正文。刷新后依据消息内的 `attachments[].id/url` 重建，不依赖临时 `blob:` 链接。离线主聊和本机旁聊原件由前端保存在 Web OPFS 或 Windows 应用目录中。旧版仅剩元数据的记录提示原件不可用，不伪造预览。

**目标收据示例**　现有 Rust `UploadReceipt` 缺少 `url`，需补充。mock 已在返回 JSON 中追加该字段。

```json
{"id":"upl_7","name":"周报.md","mime":"text/markdown","size":184,"status":"staged","url":"/v1/uploads/upl_7"}
```

**阻塞项**　`oka-mock` 用 SQLite 持久化已发送附件和对应用户消息，暂存限额为 15 分钟、512 件、合计 128 MiB，这些是模拟配置。`oka-server` 当前保存内存收据、返回 `ready` 且没有 GET 原件路由。现有客户端仅认可形如 `/v1/uploads/{id}` 的同服务相对地址，ID 限字母、数字、下划线及连字符。正式端应先兼容此格式。Windows 纯本地另存原件当前限 8 MiB，在线大文件通过下载路由。若使用需要自定义请求头的鉴权，浏览器导航下载不能自动附带 Bearer，须使用受权下载或先认证读取再本地保存。

### 7.2 目录、预览与来源

资源库只汇总**聊天中可追溯的资料**。`source=user` 来自已发送附件，`source=assistant` 来自 Agent 消息块引用的产物。只出现在产物目录中的工作区文件不直接显示。过滤 system、error、streaming 消息。当前前端以 `artifact_id` 关联产物目录，以 `upload:会话ID:附件ID` 构造本机 UI 键。这个组合键不应作为服务端文件 ID。

| 对象 | 字段与约定 |
|---|---|
| `Artifact` | `id, taskId, taskTitle, kind, title, relPath, mime, size, previewMode, downloadUrl, createdAt`，可选 `thumbnailUrl, pageCount, snapshotId`。`relPath` 为展示用相对路径。`kind=file / sheet / image / video`，音频暂按文件与音频 MIME 识别。 |
| `LibraryItem` | 在资源字段上保留 `source, threadId, threadTitle, messageId, createdAt` 及 `attachmentId?`。前端推导 `metadataOnly, downloadable`，禁止下发其他用户磁盘路径。重复引用当前取最新消息，建议保留完整引用关系。 |
| `DocumentPreviewPayload` | `artifactId, mode, text?, pageCount?, pageUrls?, sheet?`。`imageUrl` 在当前 UI 也用于本地对象 URL，不作为持久化指针。 |
| `SheetPreviewPage` | `artifactId, sheetNames[], sheetIndex, headers[], rows[][], offset, totalRows`。索引和偏移从 0 开始，行单元格为字符串，第一版至少返回首张表的有效数据。 |

- `GET /v1/artifacts/{id}/preview` 的模式为 `pdf_pages / sheet_table / markdown / text / html / image / video / download_only`。现有 PDF 示例按 `\f` 分开各页正文，当前表格读取 `sheet`。若正式端用 `pageUrls` 或缩略图 URL，前端需一起实现逐页加载。建议支持 `sheetIndex, offset, limit` 分页，保留旧无参数首屏。正式端目前对二进制按文本转换，尚未提供实际 PDF 页面和表格解析。
- 上传的 UTF-8 文本当前预览开头最多 48 KiB，支持 Markdown 和源文切换。图片可缩放和切换，媒体播放取决于宿主解码。未知格式、缺少预览或未解析的二进制显示信息和可用的“保存原件”。不能把 HTML 当可执行内容加载。生成文件按 `downloadUrl` 下载，预览失败不应破坏原件。
- 现 UI 已有分类、关键词、来源筛选、按最近/名称/大小排序、多选及空间。空间只存引用。移出空间、删除空间都不能删除聊天附件。`DELETE /v1/artifacts/{id}` 与批量删除只针对模型产物，若开放入口需独立确认和授权。删除后旧消息仍保留，文件卡显示已移除。
- “查看原消息”使用 `threadId + messageId`。“展开预览聊天”保留当前聊天和页码。“在聊天中讨论”只带入草稿，正式发送时建议增加 `contextRefs:[{kind,id,messageId}]` 以避免同名文件选错，由服务端复核访问权。新建文档、图片等沿用对话发送，生成成功发布 `artifact.published` 和消息块。

### 可选服务端索引与空间接口

当快照分页后，不能只扫描当前屏幕加载的消息。建议新增 `GET /v1/library?kind=documents&source=all&sort=recent&q=…&cursor=…`，返回 `{items:LibraryItem[],nextCursor?}`。`kind` 可选 `all / documents / image / video / audio`，`source` 可选 `all / user / assistant`，`sort` 可选 `recent / name / size`。建议用 `resourceType=upload / artifact` 和 `resourceId` 消除 ID 歧义。对可能重名的文件，索引和搜索均应提供同一组来源字段。

空间当前由客户端存储。若迁移，新增 `GET /v1/spaces` 列表、`POST /v1/spaces` 传 `{name,items?}` 建立、`PUT /v1/spaces/{id}/items` 传 `{add?,remove?,revision}` 更新引用，`DELETE /v1/spaces/{id}` 只解散空间。引用为 `{resourceType,resourceId,threadId,messageId}`，写入回 `{id,name,items,revision}`，同账号重名返回 409。

<a id="goals"></a>
## 8. 目标、子目标、日程与监听

### 8.1 一套数据，两种入口

| 业务 | 数据来源 | 状态转换 |
|---|---|---|
| 普通目标、个人目标、子目标 | `todos` 中 `open / done`，与轻待办共享记录 | 勾选 `open → done`，恢复 `done → open`。`snoozed / dropped` 仅轻待办管理。 |
| 周期目标 | `schedules` 中 `kind != once`，与日程共享记录 | `active ↔ paused`。完成切为 `completed` 并停止调度，恢复一律为 `paused`，需明确启用。 |
| 一次性日程 | `schedules` 中 `kind=once` | 在日程中管理，不进入重复目标列表。 |
| 实时监听 | `watchers` | `active / paused / error`，独立于目标完成状态。 |

- `TodoItem={id,title,note?,category?,parentId?,status,completedAt?,dueAt?,snoozedUntil?,createdAt}`。创建传 `title` 和可选 `note,category,parentId,dueAt`。更新传 `title?,status?,snoozedUntil?`。个人目标保留分类值，子目标默认继承普通父目标分类。父 ID 可指普通或周期目标，需校验同账号、父存在、防循环。若 ID 不全局唯一，建议增 `parentType`。父项完成或删除后未完成子项仍可见，删除时建议解除父引用，不能默认级联删除。
- `Schedule={id,title,prompt,kind,expression,timezone,status,deliveryTarget?,createdAt,completedAt?,nextRunAt?,lastRunAt?}`。创建时上送标题、任务描述、类型、时间、时区、投递目标。当前 PATCH 为 `title?,prompt?,kind?,expression?,status?`。默认 `Asia/Shanghai`、`主聊天`，多会话改用稳定 ID。每次修改类型、表达式或状态需重算下一次执行时间。
- UI 创建时可能附带临时 `id/status`，完成时可能附带客户端时间。服务端生成 ID 和生效时间，写入成功返回**完整记录**。进入完成状态只在首次写 `completedAt`，恢复时清空。已完成按月份分组，自动排序、辅助字幕与勾选动画属于本机偏好。
- 当前无独立 `/goals` 数据库接口，不需要重复建表。点击“讨论”只发起会话。界面明确勾选、恢复、删除可直接 PATCH 或 DELETE。对话中要求创建、改名、补充子目标或设定提醒，由 Agent 调用同一业务服务。创建相同未完成目标的重试按账号、父目标和操作 ID 去重，无法区分同名父目标时先追问。

### 8.2 对话写入示例

用户发送“给每周精读加一个子目标，列提纲”。匹配唯一父项后，Agent 内部执行等价于以下 `POST /v1/todos` 的操作。成功写库后发 `todo.changed`，前端重取待办，Agent 再说明执行结果。用户仅询问“能否添加子目标”或取消输入时无写操作。

```json
{"title":"列提纲","parentId":"todo_12","category":"兴趣"}
```

用户说“每个工作日早上八点半总结昨天的进展”，等价的 `POST /v1/schedules` 为

```json
{"title":"工作日早报","prompt":"总结昨天的进展","kind":"weekdays","expression":"08:30","timezone":"Asia/Shanghai","deliveryTarget":"主聊天"}
```

| `kind` | 兼容当前前端的 `expression` | 建议规则 |
|---|---|---|
| `once` | `2027-01-15 08:30` | 按时区解析有效的未来时间，仅触发一次 |
| `daily` / `weekdays` | `08:30` | 每天 / 周一至周五，节假日政策另议 |
| `weekly` | `周五 17:30` | 按实际星期计算，支持周日和周天 |
| `monthly` | `15日 08:30` | 按日历计算，无对应日期的月份建议跳过 |
| `cron` | `30 8 * * 1-5` | 五段，校验范围，无法解析返回 422 |

**现状与缺口**　前端只在 `isMock` 且无附件、无引用时识别部分目标指令，发送后另行保存，可能出现答复与保存结果不一致。正式对话需要返回实际生效的目标，避免前端再写一次。正式服务已对加载的工作区启动到期检查，具备计划保存和触发能力。时间计算仍有近似处理，历史只反映触发结果，尚不能据此确认任务成功或已按指定渠道送达。详见[目标与执行](#support)。

调度按 `(scheduleId,scheduledFor)` 去重，核对仍为 active → 创建任务 → 记录成功、失败或跳过 → 按投递目标发送结果 → 更新 `lastRunAt/nextRunAt`。任务入队和执行成功应可区分。运行记录 `{id,scheduleId,ranAt,outcome,summary}` 建议增加 `scheduledFor,taskId,messageId,errorCode?`，重启后继续可查。暂停、完成、删除后禁止新触发。

### 8.3 监听

`Watcher` 包括 `id,name,sourceKind,target,conditionSummary,status,cooldownSec,activeWindow?,silenceTimeoutSec?,lastCheckedAt?,lastTriggeredAt?,consecutiveErrors`。来源为 `http / web_socket / sse / webhook / filesystem / browser_cdp`。创建传配置字段，更新取可编辑子集。现正式更新协议接受 `name,sourceKind,target,conditionSummary,cooldownSec,status`，时间窗和静默配置如需编辑须补字段。

试运行传 `{name,sourceKind,target,conditionSummary}`，返回 `{ok,matched,samplePreview,latencyMs}`。验证和采样必须受能力、授权范围及资源限制约束，不启动持续监听。历史行 `{id,watcherId,kind,summary,createdAt}`。当前部分试运行仅校验配置，不能展示为真实命中。

<a id="settings"></a>
## 9. 头像资料、设置与本机偏好

| 模块 | 当前契约与责任 |
|---|---|
| 资料 | `UserProfile={userName,assistantName,communicationStyle,onboardingCompleted}`。启动读取，现有 GET/PATCH 可读写这些字段。界面显示名称优先本机覆盖，否则取有效 `userName`，空值或“你”回退至 `assistantName` 或 oka。建议用独立的 `displayNameOverride?` 表达跟随账号，清空覆盖即可恢复，不能因给助手改名改掉账号姓名。 |
| 更换头像或名称 | 资料页生成聊天草稿，支持补问、取消、恢复默认。设置可直接配置。名称 1–32 字，头像单张 JPEG、PNG、GIF 或 WebP，选择器最长边 384，处理后上限 768 KiB。当前头像和资料修改回合仅在本机处理，头像不走普通附件上传。若未来明确启用账号头像保存，建议单独 `PUT /v1/profile/avatar` 传 multipart `file` 回 `{avatarId,url,revision}`，`DELETE /v1/profile/avatar` 恢复默认。 |
| 活动 | 当前利用任务更新时间、目标、日程和本机资料对话合成。需要服务端历史时再加 `GET /v1/activity?cursor=…`，每项返回 `{id,kind,title,createdAt,threadId?,messageId?,entityId?}`。 |
| 透明记忆 | `MemoryDocSummary={path,title,category,chars,revision,updatedAt}`，类别 `user / rules / playbook / topic / daily`。正文 `{summary,content}`。PUT 传 `{content}` 返回完整正文与新版本。建议加 `If-Match` 或 `expectedRevision`，冲突保留本地草稿。反思完成后重读目录与选中文档。 |
| 模型与用量 | `Provider={id,name,api,baseUrl,hasKey,enabled,models:[{id,label,contextWindow,supportsVision?}]}`。禁止返回密钥。用量为 `{totalInputTokens,totalOutputTokens,totalCacheReadTokens,totalCostUsd,daily?}`，当前只读。 |
| MCP / 技能 / 渠道 | `McpServer={name,description,transport,enabled,connected,category,tools?,autoApproveAll?}`，`Skill={id,name,description,enabled,source?}`，`Channel={id,name,enabled,connected,emojiAckEnabled,pendingPairings?}`。切换需回完整对象，`enabled` 与 `connected` 分别表示配置和连接事实。 |
| 沙箱与消息分流 | `SandboxPolicy={backend,denyNetwork,autoSnapshotBeforeWrite,approvalMode}`，`TriagePolicy={dropSelfOrigin,dedupeWindowSec,threadKeyPassthrough}`。两者 PUT 完整策略，返回生效值。当前去重窗口选项为 0、30、60、300 秒。 |
| 纯本机 | 主题、字体、会话栏折叠、目标排序、辅助字幕、窗口草稿、滚动位置、复制与导出。问题报告只复制描述与版本，退出设置仅关闭页面。 |
| 占位或暂缓 | 浏览器、文件权限、语言、钱包、安全存储、数据控制等当前为本机示例。语音输入只插入示例文字。电脑使用显示能力状态。保留设备接口清单以解释启动依赖，不要求接通互联、打电话或支付。 |

**需解决的契约差异**　正式 MCP、技能和渠道 toggle 只返回 `{ok,enabled}`，客户端直接替换整行会丢失 ID、名称和连接状态。优先与 mock 对齐返回完整对象，兼容期由前端重新获取列表。模型与 MCP 测试存在固定成功响应。记忆反思当前仅记录已消费信号，正式端 GET 记忆快照还会创建快照，应改为只读查询。不能把占位响应当作生产能力。

<a id="inventory"></a>
## 10. v1 接口总表

本表以 **HTTP 方法 + 路径** 为单位。正式服务声明 79 项，mock 声明 70 项。将记忆文档的两种路径匹配语法归为同一操作后，共 80 项。只统计当前仓库路由，不把第 4、6、7、9 节的新增建议算进去。**声明路由、前端发起调用和通过业务验收是三种不同状态。**

| 标记 | 读法 |
|---|---|
| 接入 | 已有 UI 调用路径，仍需逐项验证正式端行为 |
| 仅模拟 | UI 已需要，只有 mock 有对应路由 |
| 客户端 | 有客户端方法，但当前页面没有常规调用入口 |
| 待接 / 预留 | 后端有路由，前端未来接入或改用其他方式 |
| 占位 / 暂缓 / 内部 | 未交付真实能力、本期不做，或不开放给普通客户端 |

“—”表示除路径参数和通用请求头外不需要参数。URL 查询参数位于请求列。`{*path}` 是正式服务捕获文档路径的写法，mock 写成 `{path}`。前端将整个文档路径编码为一个参数，例如 `topics%2Fproject.md`。文档读写必须限制在本账号的记忆目录内。

### 10.1 服务、会话身份与资料

| 方法与路径 | 标记 | 触发或用途 | 请求 | 响应及差异 |
|---|---|---|---|---|
| `GET /health` | 预留 | 服务探活 | — | {status,service,version} |
| `GET /v1/bootstrap` | 接入 | 启动、重新连接 | — | BootstrapResponse，见第 2.1 节 |
| `GET /v1/events` | 待接 | 实时事件 | after_seq?，正式端支持 | SSE，见第 5 节 |
| `POST /v1/auth/login` | 占位 | 账号登录 | `{username,password}` | {token,username,role}，登录校验待补 |
| `POST /v1/auth/embed-token` | 内部 | 嵌入身份，仅正式端 | `{workspaceId,subject,ttlSec?,scopes?}` | {token,expiresAtMs} |
| `GET /v1/profile` | 预留 | 读取账号资料 | — | UserProfile |
| `PATCH /v1/profile` | 待接 | 更新资料 | `四个基本资料字段的可选子集` | UserProfile，现 UI 的覆盖值保存在本机 |

### 10.2 聊天、表情、决策与撤销

| 方法与路径 | 标记 | 触发或用途 | 请求 | 响应及差异 |
|---|---|---|---|---|
| `GET /v1/chat/snapshot` | 接入 | 聊天同步 | — | ChatSnapshotResponse，见第 3.2 节 |
| `GET /v1/chat/search` | 预留 | 主聊文本搜索 | `q?` | ChatMessage[]，全局搜索需求见第 6 节 |
| `POST /v1/chat/send` | 接入 | 发送、引用、仅发附件 | SendMessageRequest，见第 3.1 节 | {action,messageId,taskId?,inboxId?,decisionId?} |
| `POST /v1/chat/stop` | 接入 | 停止当前回复 | — | 正式端 {ok,abortedInbox}，停止后刷新快照 |
| `POST /v1/chat/compact` | 预留 | 上下文压缩 | — | 正式端 {ok,contextStats}，当前只读统计 |
| `POST /v1/chat/reset` | 预留 | 清空当前聊天 | — | {ok}，mock 还会清除主聊附件，勿用于普通退出 |
| `POST /v1/messages/{id}/reactions` | 接入 | 用户手动表情 | `{emoji}` | 正式端 {reactions}，mock 裸数组，见第 4 节 |
| `GET /v1/tasks` | 预留 | 任务列表 | — | TaskSummary[]，已随快照获取 |
| `POST /v1/tasks/{id}/inbox/{inbox_id}/promote` | 预留 | 队列提级 | {mode}，steer 或 interrupt | 正式端 {ok}，mock 更新后的 InboxItem |
| `POST /v1/decisions/{id}/resolve` | 接入 | 提交决策或追问回答 | `{optionId} 或 {customText} 或 {skip:true}` | 正式端 {ok,delivery}，mock DecisionCard，见第 3.3 节 |
| `GET /v1/snapshots` | 预留 | 工作区快照列表 | — | {id,label,autoPreWrite,filesChanged,createdAt}[] |
| `POST /v1/snapshots/{id}/restore` | 接入 | 撤销文件修改 | — | 正式端 {ok,restoredFiles,deletedExtraFiles}，mock {ok,restored,safetyPoint} |

### 10.3 附件与模型产物

| 方法与路径 | 标记 | 触发或用途 | 请求 | 响应及差异 |
|---|---|---|---|---|
| `POST /v1/uploads` | 接入 | 上传草稿文件 | `multipart 字段 file` | {id,name,mime,size,status,url?}，正式端缺 url 与原件 |
| `GET /v1/uploads/{id}` | 仅模拟 | 按 ID 下载用户原件，前端已调用 | — | 原始字节，正式端 P0 必补 |
| `DELETE /v1/uploads/{id}` | 预留 | 清理未提交附件 | — | 正式端 {ok}，仅移除收据，未见绑定保护。mock 204，保护已绑定文件 |
| `GET /v1/artifacts` | 接入 | 模型产物目录 | — | Artifact[]，按引用合并 |
| `POST /v1/artifacts/batch-delete` | 预留 | 批量删除产物 | `{ids:string[]}` | {deleted,ok?}，正式端按请求数返回，需改为实际移除数和逐项结果 |
| `DELETE /v1/artifacts/{id}` | 客户端 | 删除单个产物 | — | {ok} 或 204，当前空间移除不调用 |
| `GET /v1/artifacts/{id}/preview` | 接入 | 预览产物 | — | DocumentPreviewPayload，见第 7 节 |
| `GET /v1/artifacts/{id}/download` | 接入 | 下载产物 | `同源 downloadUrl` | 二进制，mock 导出 Markdown 或 TSV |

### 10.4 计划、待办与监听

| 方法与路径 | 标记 | 触发或用途 | 请求 | 响应及差异 |
|---|---|---|---|---|
| `GET /v1/schedules` | 接入 | 日程列表 | — | Schedule[] |
| `POST /v1/schedules` | 接入 | 创建计划 | `{title,prompt,kind,expression,timezone?,deliveryTarget?}` | Schedule |
| `PATCH /v1/schedules/{id}` | 接入 | 修改、暂停、完成或恢复 | `{title?,prompt?,kind?,expression?,status?}` | Schedule |
| `DELETE /v1/schedules/{id}` | 接入 | 删除计划 | — | {ok} 或 204，失败需非 2xx |
| `GET /v1/schedules/{id}/runs` | 预留 | 执行历史 | — | ScheduleRunRecord[]，见第 8 节 |
| `GET /v1/todos` | 接入 | 轻待办与追踪目标 | — | TodoItem[] |
| `POST /v1/todos` | 接入 | 创建普通目标或子目标 | `{title,note?,category?,parentId?,dueAt?}` | TodoItem |
| `PATCH /v1/todos/{id}` | 接入 | 更名或完成与恢复 | `{title?,status?,snoozedUntil?}` | TodoItem |
| `DELETE /v1/todos/{id}` | 接入 | 删除待办 | — | {ok} 或 204 |
| `GET /v1/watchers` | 接入 | 监听列表 | — | Watcher[] |
| `POST /v1/watchers` | 接入 | 新建监听 | 监听配置，见第 8.3 节 | Watcher |
| `POST /v1/watchers/dry-run` | 接入 | 试运行 | 与创建字段相同，冷却等可选 | {ok,matched,samplePreview,latencyMs} |
| `PATCH /v1/watchers/{id}` | 接入 | 修改或启停 | `监听配置的可更新字段及 status` | Watcher |
| `DELETE /v1/watchers/{id}` | 接入 | 删除监听 | — | {ok} 或 204 |
| `GET /v1/watchers/{id}/history` | 预留 | 监听历史 | — | WatcherHistoryRecord[]，见第 8.3 节 |

### 10.5 记忆

| 方法与路径 | 标记 | 触发或用途 | 请求 | 响应及差异 |
|---|---|---|---|---|
| `GET /v1/memory/docs` | 接入 | 记忆目录 | — | MemoryDocSummary[] |
| `GET /v1/memory/docs/{*path}` | 接入 | 读取记忆 | `编码后的文档路径` | {summary,content} |
| `PUT /v1/memory/docs/{*path}` | 接入 | 保存记忆 | `{content}` | {summary,content} |
| `DELETE /v1/memory/docs/{*path}` | 预留 | 删除记忆 | `编码后的文档路径` | {ok} 或 204 |
| `GET /v1/memory/search` | 预留 | 搜索记忆 | `q?` | {path,title,snippet,score}[] |
| `POST /v1/memory/reflect` | 接入 | 反思并重读目录 | — | {runId,updatedPaths,summary,createdAt} |
| `GET /v1/memory/snapshots` | 预留 | 记忆快照 | — | {id,reason,docCount,createdAt}[]，当前 GET 有副作用 |
| `POST /v1/memory/snapshots/{id}/rollback` | 预留 | 回滚记忆 | — | {ok}，重新读取目录和正文 |

### 10.6 模型、用量、集成与策略

| 方法与路径 | 标记 | 触发或用途 | 请求 | 响应及差异 |
|---|---|---|---|---|
| `GET /v1/models/providers` | 接入 | 提供商与模型列表 | — | Provider[] |
| `POST /v1/models/providers/{id}/test` | 占位 | 测试提供商 | — | {ok,providerId,latencyMs} |
| `GET /v1/models/routing` | 预留 | 模型选择规则 | — | ModelRoutingConfig |
| `PUT /v1/models/routing` | 预留 | 更新模型规则 | `ModelRoutingConfig` | 更新后完整配置 |
| `GET /v1/models/compaction` | 预留 | 读取压缩配置 | — | {autoCompactPercent,keepRecentTurns} |
| `PUT /v1/models/compaction` | 预留 | 更新压缩配置 | `{autoCompactPercent,keepRecentTurns}` | 更新后完整配置 |
| `GET /v1/usage/report` | 接入 | 用量统计 | — | UsageReport，见第 9 节 |
| `GET /v1/mcp/servers` | 接入 | MCP 服务列表 | — | McpServer[] |
| `POST /v1/mcp/servers/{name}/toggle` | 接入 | 启停 MCP 服务 | — | 目标返回 McpServer，正式端需补全 |
| `POST /v1/mcp/servers/{name}/test` | 占位 | 测试 MCP 服务 | — | {ok,name} |
| `GET /v1/skills` | 接入 | 技能列表 | — | Skill[] |
| `POST /v1/skills/{id}/toggle` | 接入 | 启停技能 | — | 目标返回 Skill，正式端需补全 |
| `GET /v1/sandbox/policy` | 接入 | 读取沙箱 | — | SandboxPolicy |
| `PUT /v1/sandbox/policy` | 接入 | 保存沙箱 | `SandboxPolicy` | SandboxPolicy |
| `GET /v1/triage/policy` | 接入 | 读取消息分流 | — | TriagePolicy |
| `PUT /v1/triage/policy` | 接入 | 保存消息分流 | `TriagePolicy` | TriagePolicy |
| `GET /v1/channels` | 接入 | 渠道状态和回执信息 | — | Channel[] |
| `POST /v1/channels/{id}/toggle` | 接入 | 启停渠道 | — | 目标返回 Channel，正式端需补全 |

### 10.7 设备占位、语音与内部触发

| 方法与路径 | 标记 | 触发或用途 | 请求 | 响应及差异 |
|---|---|---|---|---|
| `GET /v1/remote/status` | 暂缓 | 设备摘要，启动时仍读取 | — | RemoteStatusView，见第 2.1 节 |
| `POST /v1/remote/pairing` | 暂缓 | 模拟配对入口，当前可调用 | — | {sessionId,manualCode,qrUri,expiresAt}，仅占位 |
| `POST /v1/audio/transcribe` | 占位 | 语音转写 | `尚未约定音频请求` | 当前 501，未来 {text,language?} |
| `POST /v1/governor/trigger` | 内部 | 渠道触发，仅正式端 | `GovernorTriggerRequest` | {ok,outcome,slotAcquired,dispatchedTasks} |
| `POST /v1/governor/decide` | 内部 | 接单、追加、停止或忽略 | 评估 ID、策略版本、动作，按需提供工单、原因等 | 实际决定及关联工单、会话、任务、执行名额状态 |
| `POST /v1/governor/handback` | 内部 | 交还跟进消息 | 工单、触发记录、原因、是否释放名额 | 是否重新评估、占用名额数 |
| `POST /v1/governor/report` | 内部 | 报告执行进展或结束 | 工单、阶段、是否需关注及结束信息 | 工单、阶段、名额释放与占用情况 |
| `GET /v1/governor/policy` | 内部 | 查询接单策略 | — | 策略、版本、暂停状态 |
| `PUT /v1/governor/policy` | 内部 | 修改接单策略 | 完整策略 | 新版本、暂停状态、受通知工单 |
| `POST /v1/governor/pause` | 内部 | 暂停或恢复接单 | {paused} | 生效状态、策略版本 |
| `GET /v1/governor/tickets` | 内部 | 查询工单 | — | 工单列表、占用名额数 |
| `GET /v1/governor/evals` | 内部 | 查询触发评估 | — | 评估记录列表 |

模型规则 `ModelRoutingConfig={primary,fast?,strong?,taskOverrides,fallbacks}`。模型引用为 `{providerId,modelId}`，`taskOverrides` 按任务类型映射，`fallbacks` 为有序引用列表。内部渠道触发 `GovernorTriggerRequest` 的必填项为 `sourceId,scope,externalId,threadKey,actorId,payloadText`，可选 `secondaryThreads,actorIsBot,addressed,isSelfOrigin,channelKey`。这组内部操作不面向普通 UI，也不能证明外部 IM 已接通。

<a id="acceptance"></a>
## 11. 联调与验收

**核查范围**　本轮对照两套路由声明复核第 10 节。上版对本机 mock 只读抽查的启动信息、聊天快照和 13 项并行查询均返回 HTTP 200，核对范围为顶层字段。上述检查不验证生产写入、模型结果、外部投递及重启持久化。

**以下为待执行的正式服务验收清单。** 使用独立测试账号和临时数据目录。每次写入记录 `requestId`、消息 ID、任务 ID 与最后事件序号，检查 HTTP 回执、SSE 和重载快照是否一致。

| 编号 | 操作 | 通过条件 |
|---|---|---|
| P0-01 | 启动正式服务，断线重连，再切换测试账号 | 显示真实状态，不同账号无消息、文件、表情、草稿和配置串用 |
| P0-02 | 发送含引用和附件的请求，模拟超时后用相同幂等键重试 | 一条用户消息、一个任务、一次文件提交，可按原消息 ID 引用 |
| P0-03 | 生成中再发一条请求，并停止当前回复 | 排队项身份稳定，无虚假气泡，停止只影响对应回合，迟到事件不会续写 |
| P0-04 | Agent 提问，用户文字回答、引用回答、选项回答和自填回答 | 每条已接受且可见的用户回答都能获得正确的自动表情，不落到提问或上一个回合 |
| P0-05 | 在 Agent 回复上逐个添加并撤回六种表情 | 各自独立，计数不负，同一用户不重复，单点 👍 可取消，❤️ 保留完整字形 |
| P0-06 | 执行第 4.3 节的双向叠加场景，流式更新、刷新和重启 | 用户撤回后 Agent 的 👀 仍在，消息更新不丢表情，重放不加一 |
| P0-07 | 两个客户端同时点同一表情，另一测试账号尝试访问无权消息 | 同一身份只计一次，越权被拒，每个查看者的选中态正确 |
| P0-08 | 模拟断流、重复序号、事件早于发送回执、序号缺口 | 无重复消息，表情和文件最终一致，缺口重拉快照 |
| P0-09 | 提交审批、追问、消歧、人工复核与接管卡片，二次提交已关闭卡片 | 有效提交只执行一次，失效时明确提示，不能把后端失败显示成成功 |
| P0-10 | 发送纯附件、中文同名文件、多附件、恰好 16 MiB 和超过 1 字节的文件 | 合法文件按原顺序保存，超限返回 413，失败不入库，用户草稿可重试 |
| P0-11 | 关闭所有窗口并重启正式服务，重新预览、下载 | 原件字节或 SHA-256 与源文件一致，不能只验证文件名、大小，隔离账号不能读到该原件 |
| P0-12 | 生成文档、表格、图片和视频，切换来源，打开资料后定位早期消息 | 分类和来源正确，旧气泡高亮且未被顶栏遮住，文件无预览时仍能另存原件 |
| P0-13 | 对话创建、追问补全、同名消歧、添加子项、改名、完成和恢复 | 仅实际发送后写一次，完成时间正确，未完成子项不丢，周期目标恢复后暂停 |
| P0-14 | 测每日、工作日、周、月、单次和 Cron，跨日、重启、暂停后检查投递 | 按时区执行，每个到期点至多一次，运行历史可追溯到任务及投递消息 |
| P1-01 | 建两个旁聊，切换、置顶、归档、搜索并从附件返回 | 无串聊，定位正确，尚未迁移的本机记录不被覆盖 |
| P1-02 | 创建空间、加入两份资料、移出资料、删除空间 | 原件和消息仍在，移除只改变集合 |
| P1-03 | 资料页更名、更换头像、取消和恢复默认 | 原草稿保留，本机头像没有发到附件或聊天接口 |
| P1-04 | 保存记忆、模拟并发写入，启停 MCP、渠道和技能 | 冲突可恢复，更新后名称、说明、连接和回执字段不丢 |
| P1-05 | 试运行监听、修改策略、查看模型与用量 | 实际能力和失败状态准确，试运行不创建常驻任务，敏感配置不回显 |

### 首轮评审建议确认

1. **自动表情策略**　建议普通消息和用户的后续回答默认使用 👀 表示收到，严格指定输出的短答保留静默例外。语境化的其他表情后续通过同一接口扩展。是否允许多种自动表情由产品确认。
2. **多会话顺序**　建议先验证默认主聊和两个方向的表情，再迁移旁聊。迁移前只读本地历史，不把已有隐私资料批量上传。
3. **身份与下载**　确定单机和部署模式的认证方式、同源服务地址、文件保留策略与删除权限。重启恢复需覆盖持久化数据和查询投影，不能仅验证进程内表现。
4. **交付件**　建议后端输出可运行的测试环境、版本化 OpenAPI、脱敏事件样例和上述案例的测试记录，前端同步更新 TypeScript 类型、错误处理、能力开关和事件订阅。

### 代码定位

| 核对内容 | 文件 |
|---|---|
| 前端类型、HTTP 请求、轮询、待办及表情切换 | [types.ts](../ui/protocol/types.ts) · [okaClient.ts](../ui/client/okaClient.ts) |
| 输入框、消息菜单、引用和决策卡 | [ChatComposer.tsx](../ui/modules/ChatComposer.tsx) · [ChatView.tsx](../ui/modules/ChatView.tsx) · [ChatBlocks.tsx](../ui/modules/ChatBlocks.tsx) |
| 文件原件、索引、空间和预览 | [attachmentFiles.ts](../ui/client/attachmentFiles.ts) · [library.ts](../ui/client/library.ts) · [LibraryView.tsx](../ui/modules/LibraryView.tsx) · [PreviewModal.tsx](../ui/modules/PreviewModal.tsx) · [MediaViewer.tsx](../ui/modules/MediaViewer.tsx) |
| 会话、搜索、资料和目标 | [App.tsx](../ui/App.tsx) · [Search.tsx](../ui/modules/Search.tsx) · [profileChat.ts](../ui/client/profileChat.ts) · [goals.ts](../ui/client/goals.ts) · [SchedulesView.tsx](../ui/modules/SchedulesView.tsx) · [SettingsView.tsx](../ui/modules/SettingsView.tsx) |
| Rust 传输对象、事件名称及序列化 | [协议目录](../crates/oka-protocol/src/) · [chat.rs](../crates/oka-protocol/src/chat.rs) · [events.rs](../crates/oka-protocol/src/events.rs) |
| mock 路由、自动 👀、上传存储 | [routes.rs](../crates/oka-mock/src/routes.rs) · [scenarios.rs](../crates/oka-mock/src/scenarios.rs) · [uploads.rs](../crates/oka-mock/src/uploads.rs) |
| 正式服务、回复生成与计划执行 | [routes.rs](../crates/oka-server/src/routes.rs) · [effect_worker.rs](../crates/oka-server/src/effect_worker.rs) · [alwayson.rs](../crates/oka-server/src/alwayson.rs) |

<a id="audit"></a>
## 12. 交互走查与 Mock 缺口

**结论**　目前能用样例走完“发消息 → 收到报告 → 打开文件”，但尚不能把用户上传的指定原件交给真实模型，按其内容产出可下载、可定位、可继续修改的 PDF、Excel 或 Word，再可靠地送回指定 IM 会话。这条路径应按下表分段验收。仅检查请求成功、出现气泡、显示文件名或出现“已送达”字样都会漏掉问题。

### 12.1 四条首先要补的能力

| 能力 | 当前能看到什么 | 正式接入还差什么 | 最小验收证据 |
|---|---|---|---|
| [IM 接入](#im) | 渠道列表、开关、连接与表情回执标识，内部可处理触发和分发 | 真实账号授权、收件、用户与话题映射、附件、按原地址回复、渠道回执及失败恢复 | 在测试渠道收到指定线程里的回复，能从外部消息追到站内消息及回执 |
| [内容生成](#content) | 本机和 mock 有固定话术、分段动画、工具与决策演示。正式端具备有条件的模型调用 | 区分真实模型与模拟，消费引用、附件、选区和多轮回答，产出可中断正文、依据、工具结果和真实影音 | 换掉原始数据后答案随之改变，能指出依据，输入不足会追问 |
| [文档生成](#produce) | 资源库“创建”预填指令，样例会话展示固定报告和表格卡 | 按指定资料生成正确格式的原件，逐件交付、校验、关联来源、按版本修改 | 外部阅读器能打开下载文件，指定内容可核对，改错后原版可取回 |
| [文档展示](#render) | 样例文本翻页、首表数据、图片缩放、本地文本预览 | 上传件和生成件都能按格式读页、工作表、正文与坐标，区分无法显示和无法提取内容 | 同一文件从消息和资源库打开一致，能指定第几页或哪个单元格继续讨论 |

### 12.2 按入口核对现状

下表记录当前可达路径。**本机有效**表示操作在当前设备真的有效。**模拟**包括固定样例、脚本和仅改变演示状态的开关。**部分**表示已有真实读写或运行通路，右列列出尚缺的结果。**未接**表示该操作未走到对应业务能力，即使仓库里有同名路由。一个入口可以同时具备多种状态。

| 用户操作 | 当前代码实际行为 | 需要补齐或维持的边界 |
|---|---|---|
| 首次打开、刷新、重新连接、切换服务 | **部分**。先有本机数据，启动查询成功即显示连接。其余请求失败多变成空返回，模块可能沿用旧值 | 识别账号、工作区、服务和每个模块的数据来源。区分确实为空、尚未加载、读取失败、离线副本，切换身份不能混入上次数据 |
| 主聊天发文字、引用、只发附件、边生成边追加 | **部分**。正式端显示记录可带引用与附件，提交执行时主要取文字。排队可能只剩文字，重复或排队回执可能给出尚未落在历史里的新消息号 | 明确是否受理、入队还是重复，保留完整上下文。快照中能找回同一条消息，避免插入刷新后消失的临时气泡 |
| 看逐字回复、工具状态、停止、断线回来 | **部分**。客户端轮询消息、任务和决策，未消费完整事件、队列和上下文。模拟端有分段效果，正式聊天记录以最终答复为主 | 区分模型正在输出、工具等待、已停止和失败。切换会话不改变停止对象，重连补齐缺失内容 |
| 长按或右击加号选择演示 | **模拟**。季度报告、扫码下单、高危审批、多选追问、任务选择、中断核实六个入口直接发预置文字。入口未严格按模拟环境隔离 | 正式环境不能把演示按钮当成真实下单、删除或审批授权。演示不触发外部副作用，不占用真实草稿的附件和引用 |
| 追问、选项、自填、拒绝、复核、扫码 | **部分 / 模拟**。卡片可交互，mock 有剧本。正式端未见完整发卡链，未找到决策也可能回成功。选项标识与界面文案可能不一致 | 真实待办事项、允许操作、截止时间、选中内容、对应用户回答和后续任务结果。扫码样例不能作为支付结果 |
| Agent 回应用户、用户点赞或撤回 | **部分 / 模拟**。部分 mock 消息自动加 👀，正式端有手动切换，未见主动回应。旁聊和资料回合只在本机改 | 两种操作者、原消息与可见回答都要能追踪。聚合计数、参与者和我的选中态一致，详见[第 4 节](#reactions) |
| 新建旁聊、改名、置顶、归档、恢复、删除、切换 | **本机有效**。仅在线主聊走服务。旁聊即使联网也使用本机历史和模拟回答 | 若接入服务，需要完整会话归属、独立历史及同等发送能力。未经用户选择不迁移现有本机内容 |
| 全局搜索、最近聊天、从搜索结果跳转 | **本机有效**。匹配已加载的会话、摘要、资料标题、任务名和入口。“日程”可打开页面，不代表搜到日程正文 | 跨历史的命中类型、摘要、位置、权限及相邻消息。设备内导航命令继续本地匹配 |
| 选择、拖放、粘贴、移除、重发附件 | **本机有效 / 部分**。选择和草稿真实可用。mock 保存已提交原件。正式端只留收据，客户端有本机回退 | 分清暂存、绑定消息、原件可读、模型可读、可预览。重启后从服务恢复原件，不能依赖发送设备的缓存 |
| 资源库切换文件与影音、按来源筛选、排序、多选、空间 | **本机有效**。从已加载消息构造资料，空间使用本机公共存储键。生成的影音样例可能只有信息 | 完整授权范围内的资料索引、全部引用、真实封面和原件。空间需隔离账号，是否跨端同步可另定 |
| 打开资料、另存、看原消息、分栏讨论 | **部分**。预览取决于来源和格式。重复引用偏向最新消息，讨论只带标题 | 保留本次打开的消息、具体文件版本和选区，支持定位未加载的原消息。预览失败仍可按权限取原件 |
| 在资源库创建文档、图片、视频或音频 | **模拟 / 未接**。创建只预填草稿。样例可显示成品，未见正式生成、发布、重新打开的完整路径 | 等用户发送才生成，返回真正可用的独立产物与失败项。只需要文字时不建文件 |
| 消息内复制、复制链接、表格复制或导出 | **本机有效**。使用已有文本和表格行列，部分平台复制 CSV | 服务提供准确正文、链接、列和行以及是否截断。复制可见表格与下载完整工作簿需分开标明 |
| 点击“撤销修改” | **部分**。界面取首个带快照的产物。mock 只记操作，正式恢复可能影响整个工作区及额外文件 | 先明确目标、版本和影响文件，区分撤销单份文档、恢复工作区与回滚记忆。不能让用户以为只改了当前卡片 |
| 目标讨论、改名、添加子目标、直接说出新任务 | **模拟 / 部分**。按标题预填，模拟模式识别部分纯文字再另行写入。提示成功与保存结果可能分离 | 对话要带目标身份、父级和修改意图，返回实际保存结果。等待补充和取消都不写入 |
| 勾选完成、恢复、删除、看已完成，管理日程和轻待办 | **部分**。有增删改查，普通待办在正式端仍为内存数据。周期完成时间、下次运行和删除结果可能不一致 | 同一条记录在聊天、目标和日程里一致，重启可查。推迟、取消目前可筛选，不代表已有对应操作入口 |
| 计划自动执行、监听试跑与启停 | **部分**。已有到期检查。部分时间规则近似，部分监听只检查格式或返回预设命中 | 返回真实下一次执行、触发、完成与投递结果。监听要区分参数有效、采样成功、规则命中、已发起任务 |
| 头像和名称、在线状态、动态、预定任务 | **本机有效 / 模拟**。资料指令本机拦截，设置中可直接改。在线字样固定，动态由现有任务、目标和本机资料回合拼合 | 保留本机照片隐私。若需真实状态、活动历史或按描述生成头像，分别提供可核实的能力 |
| 记忆、模型、用量、集成、沙箱、渠道、分流和示例偏好 | **部分 / 模拟**。含真实读取、本机演示、内存开关及固定成功响应 | [第 17 节](#support)逐项区分保存配置与实际生效，不能用统一的“设置已接入”验收 |

**不用新增后台能力的部分**　聊天、搜索、目标、资源库是四个主入口。手机宽度底栏、桌面侧栏与聊天分栏共用业务结果。展开收起、动效、键盘避让、选中与高亮、草稿暂存、复制、主题、字号、排序和字幕偏好均可留在前端。日程可从设置或搜索进入。旧事件流、点子和目标探索没有挂到当前主导航，不据此增加需求。设备互联、通话、支付仍暂缓，外部 IM 的收发另行验收。

### 12.3 交接时怎样划分工作

按用户能取得的结果分工。同一行可能同时缺少后端能力和前端入口。优先级沿用第 1 节，P1 的外部 IM 可用独立测试账号与站内功能并行验证。

| 工作范围 | 尚缺的业务能力 | 已有能力要补全 | 前端尚未传入或展示 |
|---|---|---|---|
| 主聊与反馈 · P0 | Agent 主动回应、可定位的卡片回答、真实内容与工具结果联动 | 发送去重、排队关联、上下文传递、停止范围、重启恢复、本人表情状态 | 实际受理结果、队列、增量与中断原因、卡片失效处理 |
| 原件与资料 · P0 | 正式端按标识读回上传件、模型读取指定版本、按格式生成和修订 | 原件持久化、产物发布与下载、真实页图和工作表、来源引用及访问范围 | 选中文件和位置、版本、切表、逐页读取、逐件失败与重试 |
| 目标与日程 · P0 | 从自然语言到已保存记录的可验证结果 | 周期语义、重启恢复、完成与恢复、执行和投递历史 | 预填时携带对象身份，按实际变更刷新，区分触发与完成 |
| IM · P1 | 平台身份、外部事件与附件接收、回到原话题、真实平台回执 | 复用已有消息治理能力，区分站内可见和外部送达 | 授权、能力差异、重连、每项投递状态 |
| 旁聊、检索与设置 · P1 | 多会话历史与检索、跨消息定位、所选来源的真实监听 | 配置持久生效、记忆历史、模型可用性、实际用量、名单与权限 | 按账号隔离、模块错误、重试和版本冲突，不把演示开关当成授权 |

**每次失败需要给前端足够的信息。** 说明失败发生在哪个对象、版本或步骤，哪些结果已生效，哪一部分仍未知，以及下一步可否重试、补传、改选、重新授权或取消。比如“原件已保存，第 3 页无法解析”可以重试该页。“原件不存在”要让用户补传。“已发往平台，回执未知”要先查结果。三者不能只返回同一句“处理失败”。

<a id="im"></a>
## 13. IM 收发与回执

**现在能确认的范围**　站内主聊、站内旁聊和外部即时通讯是三条不同路径。飞书、微信、Telegram 是样例渠道，不能据此承诺已支持这些平台。正式端默认渠道为 Web，设置页可切换启用，连接和表情回执只是读数。内部已经能接收触发、判断跟进、分发工作和记录投递。未接外部渠道时，站内收件箱更新也可能被记作已送达。验收外部投递必须有对应渠道的证据。

| 用户或渠道提供的输入 | 后端应给出的业务结果 | 前端据此继续处理 |
|---|---|---|
| 选择渠道和工作区，申请连接、续权、停用或解除授权 | 已绑定身份的脱敏摘要、操作权限、启用意愿、实际连接状态、最近成功时间、故障原因、下一步授权动作及有效期 | 区分未配置、待授权、已连接、断线、已停用。授权失败保留原配置，不显示在线 |
| 查询某账号能否发文件、回表情、回复话题、接收编辑或撤回 | 每项能力是否可用、限制原因、文字及附件限制、支持的回执层级 | 不支持的动作明确提示，不伪造已读，不擅自改用私聊或公开链接 |
| 私聊或群聊新消息，携带平台账号、外部消息号、群或会话、话题、发件人、时间、提及、被引用消息、正文及附件 | 归属工作区、站内会话和消息、可追溯的外部原消息、是否接单、关联任务或忽略原因。保留能回到原话题的目标 | 同一外部消息重投仅出现一次。正文相同但消息号不同的两条消息可区分。自己发出的消息不会循环触发 |
| 追加说明、回复旧消息、编辑或撤回，或同一群中并发多个话题 | 匹配到的原消息、版本、任务和处理决定。无法唯一识别时返回授权范围内的候选，标明已发生且无法撤销的操作 | 只改正确的会话。缺权限、原消息已删、来源不明时禁止跨会话猜测 |
| 渠道图片、语音、文件，或附件尚未取到 | 逐件给出可读原件、媒体类型、大小、来源、读取状态和原因。语音可转写时附带可核对的文字 | 显示已取到与缺失项目，允许重取或改由用户补传。不得凭文件名回答内容 |
| 将回复、表情或生成文件送回原对话，或计划指定了渠道 | 每一项返回关联站内消息、目标渠道与话题、尝试时间、平台消息号或回执、可确认的最远阶段、失败原因及能否重试 | 文字成功而附件失败时只补附件。平台仅确认受理时显示“平台已受理”。超时结果未知时先核对，避免重发 |
| 连接中断后恢复或用户撤销授权 | 恢复范围、未补齐时段、待确认投递及最终结果。撤权后说明哪些任务无法继续投递 | 保留站内已生成结果，提示重新授权或由用户另选去向，不能转投其他渠道 |

**三类确认要独立显示。** Agent 在站内给用户的 👀 属于某条消息。渠道的表情回执要有平台对原消息的操作结果。发送文件的投递状态则针对该份文件。三者互不推导。渠道不支持表情时可继续站内反馈，不能把 👀 当作文件送达、用户同意执行或任务成功。

<a id="content"></a>
## 14. 内容生成、追问与反馈

**现状**　本机旁聊和离线回复按关键词复用话术和季度样例。mock 的报告、工具步骤和选项分支可演示流程。正式服务默认模型为 `Faux Local`，有配置真实提供方后的调用通路，也有无可用请求时的通用完成文案。当前不能仅凭 `isMock=false`、工具显示运行中或一段流畅文字就认定模型看过资料并完成任务。

### 14.1 一轮请求的输入与可观察结果

| 阶段 | 输入或动作 | 必须能拿到的结果 |
|---|---|---|
| 指定上下文 | 当前会话、用户原话、被引用消息、已选附件与先后顺序、当前资料版本和选区、相关目标或前一轮答案，用户要求的语言、格式和禁改范围 | 本轮实际采纳的引用与资料，未读、无权、截断或不支持的项及原因。若必要材料缺失，先要求补充。只发附件且意图不明时可询问处理方式 |
| 接受或排队 | 首次提交、超时重发、生成中追加、更正或明确停止 | 稳定的用户消息、所属会话、对应任务、正在处理或排队的位置、重复提交对应的原结果。未接受时说明哪些草稿内容可以保留 |
| 生成中 | 任务继续、执行工具、请求用户确认、断线后回来 | 有顺序的可展示正文或最新正文、过程阶段、关联调用、工具的简要结果与成功或失败状态、待确认事项。只展示必要业务进度，不要求返回内部推理 |
| 最终回答 | 简答、长文、清单、比较表、基于资料的问答或操作指令 | 答复归属的用户消息，完整正文、独立表格与媒体或文件、引用位置、已完成和未完成事项。写入操作另附实际变更对象与生效结果 |
| 继续修订 | “上一段改短”“只改第二行”“撤回刚才对标题的改动” | 指明基于哪一版、修改范围、修订后完整可展示结果、变化摘要、保留内容。旧答案仍可访问。存在多份候选或版本已变时先澄清 |
| 停止、失败与恢复 | 停止某个任务、权限被拒、模型不可用、工具超时、重开页面 | 最终状态、保留的部分结果、已经发生的外部动作、尚未完成的步骤、可重试范围。停止后迟到内容不得覆盖终态，重试不得重复已完成的外部动作 |

### 14.2 按用户话术验收

| 示例输入 | 期望结果 | 信息不足时 |
|---|---|---|
| “只回复 OK” | 正文只有 `OK`，没有示例报告、过程套话或额外文件。是否附表情遵循第 4 节策略 | 模型不可用时明确失败，不拿脚本回显冒充正式生成 |
| “引用上周复盘，用三点解释转化下降，标出证据” | 三条基于指定版本的结论，各自对应引用消息、页、段落或表格范围。数字、推断和建议可区分 | 没有上期数据时说明无法计算变化，提示缺哪期、哪列 |
| “把第一条写成给客户看的 100 字以内通知，保留日期” | 只改选定条目，返回可直接复制的成稿，保留原日期和约束，仍能回到此前答案 | “第一条”指向多个列表时先给出候选 |
| “按渠道列出访问数、成交数、转化率，只要表格” | 返回有序列名、行、单位、显示值、合计口径、来源及完整性。聊天可直接渲染和复制，未要求文件时不创建文档 | 分母为零或缺失时注明不可计算，不能编造 0% |
| “用这张图做横版封面，标题不变”“把第二段配成普通话音频”“把视频裁成前十秒” | 返回各自独立的媒体成品，带来源和版本、真实格式、宽高或时长、封面、可预览内容和可保存原件。修改时标明依据的原图、文本或时间段 | 说明不支持的媒体类型、无法保留的要求或缺失素材，允许改规格和单项重试，不返回空媒体卡 |
| “把这段讨论加入每周复盘，并提醒我” | 区分建议与已保存动作。返回真实任务名称、引用、频率、下次时间和投递对象 | 没有时间、存在两个同名计划或权限不足时先追问，不提前宣称已加入 |

### 14.3 卡片回答、工具与表情必须能对上同一回合

1. **请求用户确认。** 审批需说明对象、风险和后果。选项追问要列出可选项，并说明是否允许自填。任务消歧给出可识别的候选。中断复核说明已执行到哪一步。人工接管说明接管目的、有效期与完成依据。演示二维码不产生真实授权。
2. **回答。** 用户选择“只生成 Excel”或自填“只保留明细页”后，返回原卡状态、选项标识和可显示的中文答案、实际接续的任务。形成用户气泡时给该回答独立消息号。已处理、已过期、已取消和无权限各有具体结果，重新打开不会重复执行。
3. **自动与手动回应。** Agent 的自动表情落在刚接受的用户回答。用户在 Agent 回复上点 👍、❤️、😂、👀、⭐、👎 或撤回时，返回目标消息、表情、参与者、人数及当前用户是否选中。重复提交同一意图只算一次。撤销本人 👀 时保留 Agent 的 👀。正文更新和重启都不丢徽标。
4. **工具收尾。** 每个可见步骤都要有对应结果，标明成功、失败、取消或仍待用户操作。正式端当前聊天展示路径可出现工具调用而缺少结果，不能让工具卡永久显示“运行中”。执行失败不能仅以一段道歉正文结束，前端要知道可以重试哪个步骤。

<a id="produce"></a>
## 15. 文档生成、校验和定向修改

**现状**　mock 的 PDF 用换页符分隔样例文本，XLSX 样例给出两个表名和一组首表数据。相应下载内容是 Markdown、TSV。离线关键词回复也会复用固定数据。正式端有产物目录、预览和下载操作，但当前主聊生成路径未见把真实办公文件及其内容发布到这些入口的完整流程。**回答里出现“已生成”、能点开卡片、下载文件的扩展名正确，三者都不足以验收。**

### 15.1 用户描述需求后应得到什么

| 步骤 | 给后端的业务输入 | 后端交付给前端的结果 |
|---|---|---|
| 选资料 | 用户原话、明确选中的一份或多份源文件及版本、来源消息、页或表范围、模板、使用顺序 | 已读取的资料范围、读不到的部分、使用的表头和关键字段、缺失或冲突内容。必要时问清楚以哪份为准 |
| 定义交付物 | 输出种类和数量、读者、语言、章节、表名、指标口径、版式、是否保留公式、只改哪些位置 | 本次应交付的清单及每件的状态。需求清楚时直接处理，缺关键约束时只追问必要内容，不要求用户填写构造表单 |
| 生成与检查 | 原始数据、确认过的口径和版式限制 | 每件的当前阶段、可验证的内容摘要、数据范围、遗漏和校验告警。至少核对能否以声明格式打开、要求的页或工作表是否存在、关键数字是否一致 |
| 交付 | 一份或多份已完成的原件 | 逐件返回文件身份与版本、原名、真实类型、大小、创建时间、任务、产出消息、来源资料版本、可取回的原件、预览状态及可用操作。聊天和资源库指向同一版 |
| 部分失败或取消 | 指定失败项、已有成功项、原请求和用户补充 | 列出已完成、待补、已取消各项及原因。用户可只补缺失项，保留成功文件与原回复。文件已生成但预览失败时只重试预览 |
| 后续修改 | 目标版本、定位、修改要求、不得变化的范围、是否同步其他关联文档 | 受影响的位置、旧值和新值、变化摘要、重新核对结果、新版本、仍引用旧版数据的关联文件。原始上传件和旧版可追溯 |

### 15.2 各格式的交付标准

| 用户要求 | 可验收的文件内容 | 必须披露的限制 |
|---|---|---|
| “做一页 PDF，含标题、图表和结论” | 真正可打开的 PDF，页数符合要求，中文与数值可辨，图表、页边和分页完整，预览与下载对应同一文件 | 超页、字体缺失、图表截断或只有扫描图时说明具体影响，不能拿 Markdown 当成 PDF 原件 |
| “生成 Excel，明细、汇总分表，保留公式” | 可编辑工作簿，表名和顺序可核对，数值、百分比、货币和日期类型正确，公式与引用有效，合计结果可复核 | 哪些值为静态值、哪些为公式、是否已重算、是否有外部依赖或计算错误。CSV、TSV 单独标明 |
| “生成可修改的 Word 复盘” | DOCX 原件可编辑，标题层级、段落、列表、表格、图片与页眉页脚按要求保留，能定位到正文继续改 | 旧版 DOC 的读取、转存和原格式写回分别声明。只能转 DOCX 时先说明差异，不能把纯文本改后缀 |
| “同时给我三份文件” | 各件能独立预览、另存、追问和重试，关键数字引用同一组资料和口径，知道每份基于哪一版 | 一件失败要说明具体文件与原因。既有产物不得因重试而重复发布或丢失 |

### 15.3 修订、修复与撤销的边界

- **内容修订**　例如“只把第二页『增长 18%』改成『增长 8%』，不要改图”。输入中要能指定文件版本、页码、原文和范围。结果应能定位到修改前后位置，列出差异、新页数及图是否保留。若该句有两处或数字与数据源冲突，先提示选择或核对依据。
- **源文件修复**　例如“这个工作簿打不开，尽可能保住公式”。先给出受损范围、可读取的工作表、无法确定的内容和可恢复程度。允许修复时交付单独副本、恢复清单、丢失项和打开校验结果。没有原件、受保护或无法恢复时，明确告知要补什么，不编造缺失行。
- **版本冲突**　用户在旧页发起修改而文件已更新时，返回正在看的版本、最新版本、冲突位置和可选操作。用户可继续基于旧版生成副本，或重新定位到新版。不能按同名文件或过期坐标直接覆盖。
- **撤销**　“回到上一版”应明确指向哪一份文件。若只能恢复整个工作区，先返回影响清单，特别标出会覆盖或删除的其他文件，获得对应确认后再执行。完成后返回实际结果与可打开的版本。聊天、记忆和其他无关资料保持原状。

<a id="render"></a>
## 16. 原件、解析、展示和返回原消息

### 16.1 文件要分别回答五个问题

1. **是否保存了原件？** 接收文件后逐件返回名称、实际类型、大小、标识、暂存期限、是否已随消息提交。上一件成功而下一件失败时列明可复用与需重传项。已提交的原件在清空设备缓存、服务重启后仍能按权限取回，第 7.1 节给出当前大小限制。
2. **用户能否打开或下载？** 返回能否下载、预览、复制、讨论和修改，分别说明受限原因。访问凭据过期可再次获取，原件缺失需补传，权限撤回不得靠旧链接绕过。预览失败时仍应允许有权用户保存原件。
3. **模型读到了哪些内容？** 标明完整、局部、等待解析、无法提取或需补充授权，列出已读和未读页、表或时间段。用户只要求全量统计时，不能用前端截取的首屏、缩略图或前几行代替全量内容。
4. **这次预览看的是哪里？** 返回预览对应的文件与版本、格式、范围、总量、当前片段、前后可取范围及是否降级。翻页或切表后，来自旧选区的迟到结果不能覆盖当前画面。
5. **回到哪条消息？** 一份资料可在多处出现。返回上传或首次产出位置，以及每次引用对应的会话和消息。从旧气泡进入再返回应回到旧气泡。从资源库可定位所选来源。未加载、被移除、无权访问需给出不同结果。

### 16.2 格式级展示能力

同样的格式，无论由用户上传还是 Agent 生成，都使用以下验收条件。阅读、提取、修改和生成原格式是四项独立能力。支持其中一项时，其他项仍需明确可用性。

| 输入和用户动作 | 后端需提供的可展示内容和定位信息 | 失败或降级时 |
|---|---|---|
| PDF 打开、翻至第 2 页、放大、引用某段 | 真实总页数、各页尺寸和方向、请求页画面、可提取文本及其页内位置。逐页可读，引用能回到对应页和段落 | 扫描件可先看页面。若提供文字识别，应标注识别来源、疑似错误和未识别页。加密、损坏、空白、单页失败分别提示 |
| XLS、XLSX 切工作表、横向滚动、选一块区域 | 可访问表的标识、名称、顺序、有效行列范围、当前行列坐标、单元格原值和显示值、类型、格式、合并范围、公式与结果、错误与重算情况。能说明隐藏行列、图表的展示范围 | 大表分段读取并明确剩余范围。空单元格、数值零和公式出错应能区分。旧格式、图表或公式不支持时给出保留原件的降级方式 |
| DOC、DOCX 阅读、按标题跳转、选段或表格继续问 | 可阅读的排版或明确标注的简化版，标题目录、顺序段落、列表、表格单元格、图片和可定位的段落标识。若提供分页，指明对应的版面版本 | 字体替换、分页变化、批注或修订不可见时说明。只有纯文本时不能承诺第几页与原版一致 |
| CSV、TSV、Markdown、纯文本、代码 | 编码、分隔符、表头、引号内换行、读到的行范围、是否截断。文本返回可续读的正文与行号，保留原文供切换和复制 | 编码或分隔符有歧义时提供候选，不能用乱码做总结。未知文件和无法安全展示的网页内容保留信息及原件 |
| 图片、音频、视频预览和保存 | 缩略图或封面、真实媒体类型、尺寸和方向、时长、可播放内容及原件。对指定画面或片段提问时保留区域或起止时间 | 封面、播放、转写和原件下载分别报状态。解码不支持时保留原件，不用图标表示已经播放或识别 |
| 其他格式 | 给出实际格式、大小、来源、支持的操作和限制 | 不承诺完整预览。资料可保存时明确显示“仅支持下载”，不能显示空白正文充作成功 |

### 16.3 当前前端也要同步补的部分

- **真实预览**　目前预览器按文本分页或显示一张字符串表。正式预览把已有字节尝试转为文字，没有提供有效页图或工作表内容。Rust 有缩略图与页地址字段，当前前端类型和阅读器未完整消费。用户上传的文本只预览开头最多 48 KiB，办公文件常只显示信息。需补真实页面、切表、按区间加载、Word 阅读和局部错误提示。
- **资料来源**　列表目前只汇总已载入的消息，重复引用保留靠后的一个位置。正式结果应保留本次打开的引用，区分同名不同文件、同一文件多次引用和同一文件的不同版本。移出空间只改变归类，删除原件要逐件确认实际删除或拒绝的结果。
- **带着选区继续讨论**　当前“在聊天中讨论”只预填标题。应保留文件身份、版本、原消息、选区及用户要求。PDF 用用户看到的页码与文字位置，Word 用章节和段落，Excel 用表名和区域如“明细!B2:D8”，视频用起止时间。页码和单元格按用户读法回显。展开分栏、退出或取消草稿不提交任务。
- **影音与原件**　当前媒体更多依赖本机图片或上传件，生成图片所需的预览内容不完整，音频主要靠文件类型识别。需按实际能力显示缩略图、播放、另存和不可用原因。即使设备已有本地副本，也要单测换设备后能从服务读回原件。

<a id="support"></a>
## 17. 其余入口的能力规格

### 17.1 启动、会话、搜索和资料

| 输入或操作 | 需要返回什么 | 当前缺口与前端处理 |
|---|---|---|
| 使用当前身份打开工作区、重新连接或切换账号 | 稳定账号及工作区、身份有效性、权限、服务模式、模型及各模块真实可用性、数据更新时间和读取失败范围 | 登录仍有非空即通过的占位行为。客户端多把请求失败折成空值。登录失效应重新认证，某一模块失败只重试该项，不能以样例或上个账号内容填充 |
| 新建、切换、重命名、置顶、归档、恢复或删除旁聊 | 用户可访问的有序会话及摘要、变更后的完整会话、归档和删除结果、对资料引用的影响、独立的消息与任务历史 | 目前本机可用。引入在线会话后，快速切换时只更新对应列表。删除前能确认作用范围，其他会话仍在引用的文件不得连带删除 |
| 搜索关键词或打开历史命中 | 命中类型、标题、上下文摘要、时间、归属会话、确切消息或文件版本、更多结果和可定位的相邻历史 | 主聊文本检索无法覆盖所有这些对象。部分范围不可搜索要说明，导航命令与业务命中分组，不能把“前往日程”当成匹配日程 |
| 打开助手资料、查看动态和预定任务 | 默认名、覆盖名、名称来源、当前可用状态与核实时间、可追溯的活动和关联的计划、任务、消息 | 目前资料按本机用户名区分，在线状态与历史不可靠。无状态依据时显示未知，空活动与加载失败可区分。相同用户名不可共享私有资料 |
| “改名为小岚”“恢复跟随账号”“换这张头像” | 本机操作返回本机结果。若明确启用账号级保存，需返回作用范围、修改前后值、版本、冲突或拒绝原因。若要求生成新头像，先交付候选并等待选择 | 现有资料对话由本机处理，支持补问和取消，尚不能按描述画头像。设置里直接选照片承诺仅本机保存，不能自动上传、送入模型或收进资源库 |

### 17.2 目标、计划与监听

| 场景输入 | 后端应返回的事实 | 必须处理的例外 |
|---|---|---|
| “追踪新品发布，在下面加一个整理反馈的子目标” | 父子标识、标题、分类、层级、状态、来源对话与实际创建结果。讨论和重命名已有目标时沿用选中对象 | 同名时列候选，等待补充时不写入。父项已创建而子项失败时保留父项，仅补子项。普通目标不自动变成周期任务 |
| 点完成、恢复、删除父项或子项 | 变更后的对象、完成时间、仍可见的子项、受影响的日程和下一次执行。删除须确认实际删除了哪一项 | 重复点击不重复计数。周期目标完成即停止新触发，恢复到暂停后需用户启用。删除失败保留原行，不能仅凭请求返回就移除 |
| “每周五 17:30 按上海时间汇总本周反馈，发到主聊”或设置中编辑日程 | 任务内容、频率、当地时间与时区、投递去向、下次执行时间、启停状态。每日、工作日、每周、每月、指定日期和 Cron 均需回显真实含义 | 非法日期、已过时间、短月缺少指定日期、夏令时重复或跳过的时刻要给出处理结果或要求选择，不能静默改为另一时间 |
| 到期、断网恢复、查看执行历史、补跑失败项 | 每个到期点的计划时间、实际开始和结束、跳过原因、任务及结果消息、产物、目标渠道、投递状态、失败原因和可重试阶段 | 区分已触发、生成中、已生成、已投递。恢复后不能重复执行同一到期点。只有发送失败时复用原结果 |
| 选择文件、HTTP、WebSocket、SSE、Webhook 或浏览器来源，输入条件和冷却时间，试运行 | 所测配置、可达性、权限、采样时间、脱敏样例、条件是否命中与原因、耗时、错误。被动来源可以明确“等待样本” | 配置合法、拿到样本、规则命中分别显示。试跑不创建持续监听或发真实消息，不把未采样显示为未命中 |
| 保存、编辑、启停或删除监听，之后发生真实事件 | 实际生效的条件、时间窗、静默与冷却规则、最近检查和触发时间、错误次数、抑制原因、任务及消息来源 | 已暂停、重复、自身写入、静默与超时可区分。当前时间窗和静默超时只展示。启动失败不能标为监听中 |

**需优先纠正的现状。** 正式到期检查以 UTC 为基础，未完整解释页面提供的当地时间。无法识别的单次表达式可能变成一分钟后，周计划可能丢失星期或钟点，每月和 Cron 分别有固定 30 天和 1 小时的替代行为。当前运行记录不能证明结果已送至所选目标。计划和监听的部分保存失败、删除未命中，以及手动完成后的时间字段仍需核实。普通待办及部分运行历史缺少重启后的可靠恢复。

监听中，文件来源有实际匹配，几类网络来源只验证地址前缀，Webhook 的默认命中不能证明收到真实事件。虽然有处理事件的能力，仍需各来源实际采集与条件判定的证据。页面试跑没有完整传递当前冷却设置，也未充分区分成功和命中，前后端需一起补齐。

### 17.3 设置中有真实调用但结果仍不完整的项目

| 入口及现状 | 用户输入 | 必须可核实的输出 |
|---|---|---|
| 透明记忆 · 能读写已有文档，新账号可能无可编辑项 | 打开目录和正文、首次保存、带原版本保存改动 | 空账号可用的首份文档或创建结果，正文及修订、最后修改时间、保存结果。读取失败不以空正文覆盖，冲突给出新版并保留我的草稿 |
| “保存并打快照”、反思 · 保存未证明已留快照，查询快照可能产生新快照，反思仅消费信号 | 指定文档和修改、请求反思或恢复某一版 | 保存是否有可恢复的版本，查看历史不创建新版本。反思返回有变化的条目及摘要、明确无变化或失败。恢复后返回当前正文和修订 |
| 模型中心 · 当前以只读信息为主，测试有固定成功值 | 查看提供方、模型、上下文容量、可处理的资料类型及当前选用项 | 已配置、已启用、可实际调用及模拟状态分别给出。若提供测试，给出本次实测时间和失败原因，无凭据时不能声称可用 |
| 用量与账单 · 有部分内存计数，未见完整账单 | 查询账号、工作区与统计时段 | 输入、输出、缓存读取、统计口径、更新时间，若有费用给出币种和估算或结算性质。未计费、金额未知与零费用分开显示 |
| 连接器、技能、消息渠道 · 正式切换回执不完整，部分仅内存开关 | 指定对象及期望启停状态，必要时重新授权 | 返回完整条目、配置与实际连接、可用工具或能力、授权范围、生效时间及异常。重复请求不反转。下次启动能验证，真实调用或收发可证实生效 |
| 电脑使用 · 页面只读 | 查看本机操作、文件监听和语音转写 | 区分环境不支持、缺授权、未配置和可用。查看能力不主动控制电脑 |
| 权限、沙箱与写前快照 · 保存值未证明实际执行 | 修改联网限制或写前保护，查看审批策略 | 请求值与执行时的有效值、何时生效、被拒原因。实际受限任务有对应拒绝结果，受保护的修改能查到对应恢复点 |
| 事件路由策略 · 有配置回显 | 忽略自身写入、继续原话题、重复事件间隔选不合并或 30、60、300 秒 | 实际使用的策略、该次事件被忽略、合并或接续到何处及原因。关闭时间合并也不应让同一平台消息重投两次执行 |

### 17.4 七项本机演示和暂缓功能

下列偏好现在只影响示例预览。若后续开放真实功能，至少要满足右列，当前不能向用户报告已经执行。

| 入口 | 现在能做什么 | 若开放，输入 → 可验证结果 |
|---|---|---|
| 浏览器插件 | 页面内容或仅标题的示例 | 用户授权的网站和可读范围 → 实际取得的标题或正文、来源、摘要、被拦截或失效原因 |
| 文件系统访问权限 | 演示文档或图片开关 | 指定授权对象、文件范围和读写意图 → 实际有效权限、到期或撤销状态、越界拒绝。与用户主动上传的单个文件分开 |
| 语音输入 | 普通话或英语示例，聊天里插入固定文本，不用麦克风 | 用户主动提交音频及语言偏好 → 可编辑转写、识别语言、不能确定的片段或失败原因。取消不发送，识别完也不自动提交消息 |
| 语言 | 中英示例消息互换 | 原消息和目标语言 → 对应译文、原文关联和失败原因，原消息不改写。界面语言本地化另计 |
| 安全存储 | 遮罩和 1 或 5 分钟锁定演示 | 用户授权范围和锁定偏好 → 可核实的锁定状态、是否需要重新验证、操作结果，不在列表回显敏感内容 |
| 数据控制 | 保留示例历史 7 或 30 天 | 选择保留对象、时间及确认范围 → 生效日期、涉及的消息和文件范围、已处理数量、例外和失败项。演示开关不能删除真实资料 |
| 钱包 | 示例余额和币种 | 暂缓。将来若开放查询，需授权账户、真实余额、币种、更新时间与不可用原因。当前无真实支付需求 |

**其他边界**　帮助中的版本、地址和重新连接依赖服务状态。问题报告当前仅复制文本，退出设置只关闭页面，均不代表提交工单或注销账号。设备页的模拟配对与提示不作为可互联的证明。

<a id="examples"></a>
## 18. 用同一批输入做端到端验收

以下是**待正式联调的验收样例**。建议先让前后端用同样的虚构数据对齐期望结果，再用真实测试渠道、模型和可打开的原件取证。演示响应只验证交互。

### 18.1 一份工作簿，从首次上传到改错

准备两份同名的“渠道.xlsx”，使用不同内容。选中的第一份在“明细”工作表中有下列数据，另一份故意使用不同数值。工作表首行为表头。

| A 渠道 | B 访问数 | C 成交数 |
|---|---:|---:|
| 自然搜索 | 100 | 3 |
| 内容社区 | 100 | 5 |

| 步骤与用户输入 | 可以直接核对的通过条件 |
|---|---|
| ① 只发送第一份，刷新后从旧消息打开，再发第二份 | 两份可按来源区分。退出客户端、清除测试端缓存并重启服务后，第一份原件仍能取回。旧气泡没有跳到第二份 |
| ② 引用第一份说“只告诉我整体转化率，给出依据” | 回答 8 次成交、200 次访问、4%。依据是所选版本“明细”B2:C3，无额外文件。修改一个输入数字再测时答案随之改变 |
| ③ “做一份可编辑 Word 复盘、一页 PDF、一个有明细和汇总两张表的 Excel，转化率保留公式” | 三个能实际打开的文件，数字一致。两行转化率分别为 3% 和 5%，合计为 4%。Excel 能切表，Word 保留可编辑正文，PDF 显示完整一页 |
| ④ 在生成的 Excel 中选中“明细!C3”，说“把 5 改成 7，更新汇总，暂时别改其他文件” | 明确修改的是生成的工作簿。内容社区的转化率变成 7%，合计 10 次成交、5%。返回新版本与受影响的单元格，旧版仍是 4%。源文件、Word 和 PDF 保持不变 |
| ⑤ “按刚才修正的结果同步更新 Word 和 PDF”，让 PDF 生成失败一次 | Word 新版为 5%。PDF 保留旧版并显示本次失败原因。重试只补 PDF，成功后两份新版都为 5%，原 Excel 不重复生成 |
| ⑥ 从旧 PDF 预览说“只改这一页的标题” | 明确旧版与新版差异，先确认基于哪一版。预览聊天保留页码和草稿，返回原消息准确定位该次分享 |
| ⑦ 换成不可读的加密文件、缺少成交列的表格、损坏的 DOC，各执行一次 | 分别返回需要可读副本、缺少指定列、可恢复范围或无法恢复的原因。三种情况下都不能返回固定季度报告或编造统计值 |

### 18.2 消息、目标和设置的异常场景

| 场景 | 输入与干扰 | 合格结果 |
|---|---|---|
| IM 收发 | 测试群两个话题并行，在其中一个发文件并要求“只在本话题回复”，平台重复投递一次；模拟附件回投超时 | 一个站内任务、一条同话题回复，正文与文件回执独立。核实文件结果后只补未送达项，另一个话题没有收到内容 |
| 追问与双方表情 | Agent 问“按哪个月份”，用户自填“11 月”。用户点自己回答上的 👀 再撤回，并在 Agent 的回复上点 👍 和 ❤️ | 回答有独立消息。👀 在默认启用时由 1 变 2 再变 1，仅剩 Agent。回复上的两种表情独立，刷新、重放后不重复 |
| 目标和计划 | 同名目标各一条，在选中的目标下添加子目标。另设上海时间每周五 17:30 的计划，完成后恢复 | 仅正确父项被更新，取消无写入。核实下次当地时间，检查真实生成和投递。完成后不再触发，恢复时先暂停 |
| 监听与设置 | 同一来源分别提供匹配、不匹配、未授权样本。关闭某技能后重新打开应用并尝试使用 | 试跑区分命中、未命中和无权限，不执行任务。开关重启后仍正确，实际行为与显示一致 |
| 记忆、身份和离线 | 新账号首次保存、两端并发修改、断开服务后换账号 | 能保存首份文档，冲突保留草稿，快照可恢复。新账号不继承旧账号的消息、资料、空间、记忆或头像 |

### 18.3 交接时保留的证据

每个场景记录运行环境和真实或模拟来源、输入与版本、可定位的消息或任务、预期值、实际结果和失败后的续办结果。文件类同时留可打开的样本和修订前后对照，IM 类留脱敏平台回执。**某项只能用 mock 展示时，标为“仅交互通过”，不得计入真实能力已交付。**

本轮复核范围为代码走查、静态路由对照和本机离线前端测试。全套 102 项通过。另在 Web、Windows 无头环境各跑同一组 64 项交互测试，均通过。三组存在重叠，不合并计算独立用例数。未使用真实外部 IM、生产模型或正式办公文档处理服务执行上述验收。

| 补充走查依据 | 源文件 |
|---|---|
| 四个主入口、资料页和本机身份 | [Navigation](../ui/modules/Navigation.tsx) · [ProfileSheet](../ui/modules/ProfileSheet.tsx) · [Companion](../ui/modules/Companion.tsx) · [identity](../ui/client/identity.ts) |
| 目标动作、已完成和日程 | [GoalRow](../ui/modules/GoalRow.tsx) · [GoalMenu](../ui/modules/GoalMenu.tsx) · [Goals](../ui/modules/Goals.tsx) · [SchedulesView](../ui/modules/SchedulesView.tsx) |
| 资料缩略图、媒体和格式边界 | [ArtifactThumbnail](../ui/modules/ArtifactThumbnail.tsx) · [LibraryItems](../ui/modules/LibraryItems.tsx) · [产物协议](../crates/oka-protocol/src/artifacts.rs) |
| 正式服务启动、默认能力、调度与投递 | [启动入口](../crates/oka-server/src/main.rs) · [默认配置](../crates/oka-server/src/host_pool.rs) · [调度与投递](../crates/oka-server/src/alwayson.rs) · [执行与答复](../crates/oka-server/src/effect_worker.rs) |
| 模拟渠道、固定样例和下载差异 | [初始数据](../crates/oka-mock/src/state.rs) · [对话剧本](../crates/oka-mock/src/scenarios.rs) · [模拟下载](../crates/oka-mock/src/routes.rs) |
