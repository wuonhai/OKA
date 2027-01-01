# OKA v2 架构与前后端共享契约（Go 纯净后端 + React/Vite/Tailwind Web 前端）

> 本文档为 OKA v2 重构的唯一权威契约，由总调度会话冻结发布。`后端设计` 与 `前端设计` 分别独立实现 `backend/` 与 `web/`，现有 `crates/`、`ui/`、`dist/oka-release/` 仅作**只读对照基线**，在联调与性能全面超越前禁止修改或删除。

---

## 一、目录归属（严格隔离）

| 目录 | 归属会话 | 技术栈 | 构建产物 |
| --- | --- | --- | --- |
| `backend/` | `后端设计` (`d0fb0e12-a652-4595-a045-fb0aad78032f`) | Go `1.27.5` (`CGO_ENABLED=0`)、标准库 `net/http` `ServeMux`、`modernc.org/sqlite`、`pgx/v5` | `dist/oka-go/oka-server.exe` |
| `web/` | `前端设计` (`989bff26-02dd-43ff-a54a-36c93817077d`) | React 19 + Vite + TypeScript + Tailwind CSS v4 | `web/dist/` |
| `crates/`、`ui/`、`dist/oka-release/` | **只读基线**（禁止修改） | Rust + NSH 0.12.0 | 仅用于契约核对与性能对比 |

- **开发代理**：`web/vite.config.ts` 将 `/v1` 与 `/health` 代理至 `http://127.0.0.1:7788`。
- **生产托管**：`backend` 通过 `--static-dir` 或 `OKA_STATIC_DIR`（默认自动探测 `./web/dist` 或可执行文件同级 `web/`）托管 `web/dist/`；未知 `/v1` 与 `/v1/*` 必须返回 JSON `404`（`{"error":"not found","code":"NOT_FOUND"}`），其余未匹配路径回退至 `index.html`（SPA 路由）。

---

## 二、协议与路由基线（相对 Rust/NSH 基线的精简与清理）

所有保留接口的 JSON 字段统一使用 **`camelCase`**，枚举值统一使用 **`snake_case`**，字段结构严格对齐 `crates/oka-protocol/src/*.rs` 与 `ui/protocol/types.ts`。

### 2.1 保留的完整活跃路由矩阵

| 分组 | 路由 |
| --- | --- |
| 系统与实时流 | `GET /health`、`GET /v1/bootstrap`、`GET /v1/events?after_seq=`（SSE） |
| 鉴权与管理 | `POST /v1/auth/register`、`POST /v1/auth/login`、`POST /v1/auth/logout`、`GET /v1/auth/me`、`POST /v1/auth/embed-token`、`POST /v1/auth/download-ticket`、`GET/POST /v1/admin/users`、`PATCH/DELETE /v1/admin/users/{id}`、`POST /v1/admin/users/{id}/password`、`PATCH/POST /v1/admin/users/{id}/quota`、`GET/PATCH /v1/profile` |
| 对话与任务 | `GET /v1/chat/snapshot`、`GET /v1/chat/search`、`POST /v1/chat/send`、`POST /v1/chat/stop`、`POST /v1/chat/compact`、`POST /v1/chat/reset`、`GET/POST /v1/threads`、`PATCH/DELETE /v1/threads/{id}`、`GET /v1/threads/{id}/messages`、`GET /v1/search`、`POST /v1/messages/{id}/reactions`、`PUT /v1/messages/{id}/reactions/me`、`GET /v1/tasks`、`POST /v1/tasks/{id}/inbox/{inbox_id}/promote`、`POST /v1/decisions/{id}/resolve`、`GET /v1/snapshots`、`POST /v1/snapshots/{id}/restore` |
| 文件与产物 | `POST /v1/uploads`（单文件上限 **50 MiB**）、`GET/DELETE /v1/uploads/{id}`、`GET /v1/artifacts`、`POST /v1/artifacts/batch-delete`、`DELETE /v1/artifacts/{id}`、`GET /v1/artifacts/{id}/preview`、`GET /v1/artifacts/{id}/download`（64 KiB 分块流式 + 60s 下载票据） |
| 自动化与监听 | `GET/POST /v1/schedules`、`PATCH/DELETE /v1/schedules/{id}`、`GET /v1/schedules/{id}/runs`、`GET/POST /v1/todos`、`PATCH/DELETE /v1/todos/{id}`、`GET/POST /v1/watchers`、`POST /v1/watchers/dry-run`、`PATCH/DELETE /v1/watchers/{id}`、`GET /v1/watchers/{id}/history` |
| 透明记忆 | `GET /v1/memory/docs`、`GET/PUT/DELETE /v1/memory/docs/{path...}`、`GET /v1/memory/search`、`POST /v1/memory/reflect`、`GET /v1/memory/snapshots`、`POST /v1/memory/snapshots/{id}/rollback` |
| 模型与用量 | `GET/POST/PUT /v1/models/providers`、`PUT/DELETE /v1/models/providers/{id}`、`POST /v1/models/providers/{id}/test`、`POST /v1/models/discover`、`GET/PUT /v1/models/routing`、`GET/PUT /v1/models/compaction`、`GET /v1/usage/report` |
| 扩展与市场 | `GET/POST /v1/connectors`、`GET/DELETE /v1/connectors/{id}`、`POST /v1/connectors/{id}/toggle`、`POST /v1/connectors/{id}/test`、`GET /v1/market/connectors`、`GET /v1/market/connectors/{id}`、`POST /v1/market/connectors/install`、`DELETE /v1/market/connectors/{id}`、`GET/POST /v1/skills`、`GET/DELETE /v1/skills/{id}`、`POST /v1/skills/{id}/toggle`、`GET /v1/vault/secrets`、`PUT/DELETE /v1/vault/secrets/{name}` |
| 策略与渠道 | `GET/PUT /v1/sandbox/policy`、`GET/PUT /v1/triage/policy`、`GET /v1/channels`、`POST /v1/channels/{id}/toggle`、`POST /v1/channels/{provider}/qr/start`、`GET /v1/channels/{provider}/qr/{session_id}`、`POST /v1/channels/{provider}/disconnect`、`POST /v1/channels/mock/{provider}/simulate` |
| Governor | `POST /v1/governor/trigger`、`POST /v1/governor/decide`、`POST /v1/governor/handback`、`POST /v1/governor/report`、`GET/PUT /v1/governor/policy`、`POST /v1/governor/pause`、`GET /v1/governor/tickets`、`GET /v1/governor/evals` |

> **关键细节约定**：
> 1. `GET /v1/events`：单调递增事件序号 `seq`；支持 `?after_seq=` 断点补发；流式增量帧（`stream_delta`）不写 SQLite；慢订阅者有界缓冲防阻塞；心跳注释帧 `: ping\n\n`。
> 2. `sandbox.approvalMode` 默认 `"ask_unsafe"`（可选 `"strict"` / `"ask_unsafe"` / `"auto_allow"`）。
> 3. **工具胶囊标签规范**：前端 `islandState.ts` 对 `(call_xxx)` / `(tc_xxx)` / `(toolu_xxx)` 做显示净化；后端 `tool_capsule.label` 尽量直接输出可读短名（内部匹配可另存 `callId` 或稳定键）。
> 4. **鉴权与嵌入式访问**：支持 `Authorization: Bearer <token>`、`#embed_token=<TOKEN>`（前端读取后立即用 `history.replaceState` 剥离 URL 片段）、`postMessage({ type: "oka:embed-token", token, baseUrl })`、以及 `CSP: frame-ancestors ...`。
> 5. **RBAC**：`owner` > `admin` > `user`；`user` 模型配置锁定且受 Token 配额限制，工作区数据严格隔离；所有密钥仅写入 AES-256-GCM 加密 Vault，接口永不回显明文。

### 2.2 本次 v2 必须清理 / 移除的死代码与不良设计

1. **移除假/未实现远程配对接口**：删除 `POST /v1/remote/pairing`、`GET /v1/remote/status` 及 `capabilities.e2eeRemote`、`remoteStatus` 死字段（原永远 `501` / `false`）。
2. **移除假/未实现语音与钱包占位**：删除 `POST /v1/audio/transcribe`、`capabilities.speechTranscribeReady`（原永远 `501` / `false`）、输入框假“模拟语音输入”菜单，以及设置页空壳“语音输入”“钱包”面板。
3. **合并重复 MCP 路由**：移除旧投影路由 `/v1/mcp/servers*`，前后端统一只走 `/v1/connectors*`。
4. **移除 Mock / Demo 残留**：删除 `isMock`、`oka-mock`、`demoFixtures.ts`、`UploadTest`、以及输入框右键“模拟扫码下单 / 模拟二维码”等虚假仿真剧本。
5. **移除后端内嵌 QuickJS（`rquickjs` CodeMode）**：常规聊天/工具链不使用，砍掉显著二进制与内存膨胀；保留完整的受控 Shell/文件/搜索/文档/连接器/Web 工具。
6. **大目录数据外置 `//go:embed`**：59+ 内置系统 Skill 与 368 项连接器市场目录改用独立 JSON/Markdown 资源文件 + Go `//go:embed` + `sync.Once` 懒加载解析，告别动辄数十 KB 的硬编码源文件。
7. **前端拆解单体文件**：将 250 KB `okaClient.ts` 拆分为 `web/src/api/*` + `web/src/store/*`；将 83 KB `SettingsView.tsx` 拆分为 `web/src/components/settings/*` 各页签组件；清除全部 NSH 专用垫片（`nsh/desktop`、`LayoutAnimation`、`PanResponder`、`safeAreaInsets`、`keyboardFrame`）。

---

## 三、配置与环境变量契约

`backend` 兼容读取现有 `config.toml`（或 `OKA_CONFIG` 指定路径）及以下环境变量覆盖（**绝不修改或提交用户真实 `config.toml`**）：

| 环境变量 | 说明 | 默认值 |
| --- | --- | --- |
| `OKA_CONFIG` | TOML 配置文件路径 | `./config.toml`（不存在则使用默认） |
| `OKA_BIND` | 监听地址 | `127.0.0.1:7788` |
| `OKA_MODE` | `local`（本机 BYOK）或 `server`（云端多用户托管） | `local` |
| `OKA_DATA_DIR` | 数据根目录 | `.oka-data` |
| `OKA_STATIC_DIR` | 静态前端目录（也支持 `--static-dir`） | 自动探测 `./web/dist` 或可执行文件旁 `web/` |
| `OKA_EMBED_SECRET` | 会话 / iframe 嵌入令牌 / 60s 下载票据 HMAC 密钥 | 进程内随机生成（生产必填固定值） |
| `OKA_FRAME_ANCESTORS` | CSP `frame-ancestors` 来源（逗号/空格分隔） | `'self'` |
| `OKA_ACCOUNT_DB_URL` | 云端 PostgreSQL 连接串（省略则用内置 SQLite） | 空（`{data_dir}/accounts.sqlite`） |
| `OKA_OWNER_USERNAME` | 预设 `owner` 账号用户名（`server` 模式） | 空 |
| `OKA_OWNER_PASSWORD` | 预设 `owner` 账号密码（`server` 模式） | 空 |

---

## 四、性能与体积对照基线（v2 目标必须全面超越）

| 指标 | Rust + NSH 基线（实测） | Go + React/Tailwind v2 目标 |
| --- | --- | --- |
| 后端全量发布编译耗时 | `3m 26s`（`hybrid10` fat-LTO） | **< 10s** |
| 后端发布二进制体积 | `24.31 MB`（`25,494,528 B`） | **< 20 MB**（`-ldflags="-s -w"`） |
| 后端空闲内存 RSS | 待同机实测对照 | **< 25 MB** |
| `/health` & `/v1/bootstrap` 延迟 | 待同机实测对照 | **< 2 ms**（P95 本机） |
| 前端打包耗时 | NSH Web `~2.1s`（但含庞大 runtime） | **< 5s**（Vite production build） |
| 前端静态产物体积 | `21.33 MB`（`565 KB` JS + runtime） | **< 2 MB** 总计（JS gzip **< 200 KB**） |
| 浏览器体验与控制台 | NSH Web 编译层（非原生 CSS 玻璃） | 原生 `backdrop-filter` 毛玻璃、60fps 灵动岛、**0 console error** |

---

## 五、交付与联调验收清单

1. **`后端设计` 完成后回报**：
   - `go vet ./...` 0 问题、`go test ./...` 全通过；
   - `CGO_ENABLED=0 go build -ldflags="-s -w" -o dist/oka-go/oka-server.exe ./cmd/oka-server` 成功；
   - 精确编译耗时、二进制字节数、本机启动空闲 RSS、`config.toml` 解析与全路由列表说明。
2. **`前端设计` 完成后回报**：
   - `npm run typecheck` 0 错误、`npm test` 全通过、`npm run build` 成功产出 `web/dist/`；
   - 精确构建耗时、`web/dist/` 总字节数、主 JS gzip 字节数、关键 `data-testid` 列表及与契约的任何偏差说明。
3. **总调度者联调**：启动 `dist/oka-go/oka-server.exe --static-dir web/dist`，用同机对比脚本测 Rust 基线 vs Go v2 的编译/体积/RSS/API 延迟，再用真实浏览器（`browser` 子代理）逐项走查所有功能、响应式布局、灵动岛与毛玻璃视觉；发现问题归因派回对应会话迭代修复，直到功能完整且性能与体验全面超越基线。
