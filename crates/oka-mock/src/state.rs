use std::sync::Arc;

use crate::uploads::{UploadError, UploadStore};
use chrono::Utc;
use oka_protocol::*;
use tokio::sync::{broadcast, RwLock};
use uuid::Uuid;

pub fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

pub fn new_id(prefix: &str) -> String {
    let raw = Uuid::new_v4().simple().to_string();
    format!("{prefix}_{}", &raw[..10])
}

pub struct MockState {
    pub server_mode: ServerMode,
    pub profile: UserProfile,
    pub messages: Vec<ChatMessage>,
    pub restored_message_ids: Vec<String>,
    pub tasks: Vec<TaskSummary>,
    pub decisions: Vec<DecisionCard>,
    pub inbox: Vec<InboxItem>,
    pub artifacts: Vec<Artifact>,
    pub snapshots: Vec<WorkspaceSnapshot>,
    pub schedules: Vec<Schedule>,
    pub schedule_runs: Vec<ScheduleRunRecord>,
    pub todos: Vec<TodoItem>,
    pub watchers: Vec<Watcher>,
    pub watcher_history: Vec<WatcherHistoryRecord>,
    pub memory_docs: Vec<MemoryDocDetail>,
    pub memory_snapshots: Vec<MemorySnapshot>,
    pub providers: Vec<ModelProviderConfig>,
    pub routing: ModelRoutingConfig,
    pub compaction: CompactionConfig,
    pub usage: UsageReport,
    pub mcp_servers: Vec<McpServerView>,
    pub skills: Vec<SkillView>,
    pub sandbox: SandboxPolicy,
    pub triage: TriagePolicy,
    pub channels: Vec<ChannelView>,
    pub remote: RemoteStatusView,
}

pub struct AppState {
    pub inner: RwLock<MockState>,
    pub uploads: UploadStore,
    pub events: broadcast::Sender<ServerEvent>,
}

impl AppState {
    #[cfg(test)]
    pub fn new(mode: ServerMode) -> Arc<Self> {
        Self::open(mode, std::path::Path::new(":memory:")).unwrap()
    }

    pub fn open(mode: ServerMode, path: &std::path::Path) -> Result<Arc<Self>, UploadError> {
        let (tx, _) = broadcast::channel(256);
        let (uploads, history) = UploadStore::open(path)?;
        let mut inner = MockState::seeded(mode);
        // Seed timestamps are relative to this launch, while recovered rows
        // keep their original times. A stable merge preserves send order for
        // uploads made in the same millisecond.
        inner.restored_message_ids = history.iter().map(|m| m.id.clone()).collect();
        inner.messages.extend(history);
        inner.messages.sort_by_key(|m| m.created_at);
        Ok(Arc::new(Self {
            inner: RwLock::new(inner),
            uploads,
            events: tx,
        }))
    }

    pub fn emit(&self, event: ServerEvent) {
        let _ = self.events.send(event);
    }
}

impl MockState {
    pub fn capabilities(&self) -> ServerCapabilities {
        ServerCapabilities {
            multi_user: self.server_mode == ServerMode::Server,
            e2ee_remote: true,
            local_cua: self.server_mode == ServerMode::Local,
            local_fs_watcher: self.server_mode == ServerMode::Local,
            speech_transcribe_ready: false,
        }
    }

    pub fn bootstrap(&self) -> BootstrapResponse {
        BootstrapResponse {
            version: env!("CARGO_PKG_VERSION").to_string(),
            server_mode: self.server_mode,
            is_mock: true,
            capabilities: self.capabilities(),
            profile: self.profile.clone(),
            remote_status: self.remote.clone(),
            account_id: None,
            workspace_id: None,
            role: None,
            auth_mode: None,
            model_config_locked: false,
            quota: None,
            embed_enabled: false,
        }
    }

    pub fn context_stats(&self) -> ContextStats {
        let count = self.messages.len() as u32;
        ContextStats {
            used_tokens: (count as u64) * 620 + 4_200,
            max_tokens: 128_000,
            message_count: count,
        }
    }

    pub fn seeded(server_mode: ServerMode) -> Self {
        let t0 = now_ms() - 3_600_000;
        let t1 = now_ms() - 1_800_000;

        let art_pdf = Artifact {
            id: "art_q4_report".into(),
            task_id: "task_seed_report".into(),
            task_title: "整理 Q4 运营复盘报告与明细表".into(),
            kind: ArtifactKind::File,
            title: "Q4 运营复盘报告.pdf".into(),
            rel_path: "output/q4-review.pdf".into(),
            mime: "application/pdf".into(),
            size: 1_842_310,
            preview_mode: ArtifactPreviewMode::PdfPages,
            download_url: "/v1/artifacts/art_q4_report/download".into(),
            thumbnail_url: None,
            page_count: Some(6),
            snapshot_id: Some("snap_pre_001".into()),
            created_at: t1,
            thread_id: None,
            message_id: None,
        };

        let art_sheet = Artifact {
            id: "art_q4_sheet".into(),
            task_id: "task_seed_report".into(),
            task_title: "整理 Q4 运营复盘报告与明细表".into(),
            kind: ArtifactKind::Sheet,
            title: "Q4 渠道成本与转化明细.xlsx".into(),
            rel_path: "output/q4-metrics.xlsx".into(),
            mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet".into(),
            size: 86_420,
            preview_mode: ArtifactPreviewMode::SheetTable,
            download_url: "/v1/artifacts/art_q4_sheet/download".into(),
            thumbnail_url: None,
            page_count: None,
            snapshot_id: Some("snap_pre_001".into()),
            created_at: t1 + 1_000,
            thread_id: None,
            message_id: None,
        };

        let art_md = Artifact {
            id: "art_meeting_md".into(),
            task_id: "task_seed_notes".into(),
            task_title: "整理周一产品评审纪要".into(),
            kind: ArtifactKind::File,
            title: "产品评审行动清单.md".into(),
            rel_path: "output/action-items.md".into(),
            mime: "text/markdown".into(),
            size: 4_820,
            preview_mode: ArtifactPreviewMode::Markdown,
            download_url: "/v1/artifacts/art_meeting_md/download".into(),
            thumbnail_url: None,
            page_count: None,
            snapshot_id: None,
            created_at: t0,
            thread_id: None,
            message_id: None,
        };

        let messages = vec![
            ChatMessage {
                id: "msg_seed_1".into(),
                role: MessageRole::User,
                status: MessageStatus::Complete,
                created_at: t1 - 30_000,
                thinking: None,
                blocks: vec![MessageBlock::Text {
                    markdown: "帮我把 Q4 渠道数据汇总一下，出个简洁复盘报告和明细表。".into(),
                }],
                attachments: vec![],
                reactions: vec![MessageReaction {
                    emoji: "👀".into(),
                    count: 1,
                    reacted_by_me: false,
                    actors: vec!["oka".into()],
                }],
                task_id: Some("task_seed_report".into()),
                reply_to_id: None,
                source_channel: None,
                thread_id: None,
                reaction_version: None,
            },
            ChatMessage {
                id: "msg_seed_2".into(),
                role: MessageRole::Assistant,
                status: MessageStatus::Complete,
                created_at: t1,
                thinking: Some("已完成数据核对、同比计算与异常渠道排查，通过 publish_artifact 发布最终报告与明细表。".into()),
                blocks: vec![
                    MessageBlock::ToolCapsule {
                        tool_name: "code_mode".into(),
                        label: "已聚合 4 个季度渠道表并校验合计无误差".into(),
                        state: ToolCapsuleState::Done,
                        detail: Some("42ms · rquickjs sandbox".into()),
                    },
                    MessageBlock::Text {
                        markdown: "已经整理好了。本季度自然流量转化率提升 **+18.4%**，付费投放 ROI 稳定在 **3.42**。详细报告和原始明细表已保存到资源库，点击卡片即可预览。".into(),
                    },
                    MessageBlock::Table {
                        title: Some("Q4 核心渠道概览".into()),
                        headers: vec!["渠道".into(), "获客成本".into(), "转化率".into(), "ROI".into()],
                        rows: vec![
                            vec!["自然搜索".into(), "¥12.40".into(), "6.8%".into(), "5.90".into()],
                            vec!["内容社区".into(), "¥24.10".into(), "4.9%".into(), "3.85".into()],
                            vec!["信息流广告".into(), "¥48.60".into(), "2.7%".into(), "2.14".into()],
                        ],
                    },
                    MessageBlock::Artifact {
                        artifact_id: art_pdf.id.clone(),
                        title: art_pdf.title.clone(),
                        kind: art_pdf.kind,
                        mime: art_pdf.mime.clone(),
                        size: art_pdf.size,
                        snapshot_id: art_pdf.snapshot_id.clone(),
                    },
                    MessageBlock::Artifact {
                        artifact_id: art_sheet.id.clone(),
                        title: art_sheet.title.clone(),
                        kind: art_sheet.kind,
                        mime: art_sheet.mime.clone(),
                        size: art_sheet.size,
                        snapshot_id: art_sheet.snapshot_id.clone(),
                    },
                ],
                attachments: vec![],
                reactions: vec![MessageReaction {
                    emoji: "👍".into(),
                    count: 1,
                    reacted_by_me: true,
                    actors: vec!["user".into()],
                }],
                task_id: Some("task_seed_report".into()),
                reply_to_id: Some("msg_seed_1".into()),
                source_channel: None,
                thread_id: None,
                reaction_version: None,
            },
        ];

        let tasks = vec![TaskSummary {
            task_id: "task_seed_report".into(),
            title: "整理 Q4 运营复盘报告与明细表".into(),
            state: TaskState::Done,
            step_label: "已发布 2 份成品".into(),
            tool_capsule: None,
            snapshot_id: Some("snap_pre_001".into()),
            updated_at: t1,
        }];

        let snapshots = vec![WorkspaceSnapshot {
            id: "snap_pre_001".into(),
            label: "auto:pre-write:task_seed_report".into(),
            auto_pre_write: true,
            files_changed: 2,
            created_at: t1 - 5_000,
        }];

        let mut schedules = vec![
            Schedule {
                id: "sch_morning".into(),
                title: "工作日早间简报".into(),
                prompt: "汇总昨日待办进展、重要监听告警以及今日日程重点。".into(),
                kind: ScheduleKind::Weekdays,
                expression: "08:30".into(),
                timezone: "Asia/Shanghai".into(),
                status: ScheduleStatus::Active,
                completed_at: None,
                next_run_at: None,
                last_run_at: Some(t0),
                delivery_target: Some("主对话 + 飞书".into()),
                created_at: t0 - 86_400_000,
            },
            Schedule {
                id: "sch_weekly".into(),
                title: "周五复盘与产出归档".into(),
                prompt: "整理本周资源库里的关键文档并输出下周行动清单。".into(),
                kind: ScheduleKind::Weekly,
                expression: "周五 17:30".into(),
                timezone: "Asia/Shanghai".into(),
                status: ScheduleStatus::Active,
                completed_at: None,
                next_run_at: None,
                last_run_at: None,
                delivery_target: Some("主对话".into()),
                created_at: t0 - 172_800_000,
            },
            Schedule {
                id: "sch_done_1".into(),
                title: "一次性提醒：提交季度预算".into(),
                prompt: "提醒我核对并提交下季度预算表。".into(),
                kind: ScheduleKind::Once,
                expression: "2026-12-28 15:00".into(),
                timezone: "Asia/Shanghai".into(),
                status: ScheduleStatus::Completed,
                completed_at: Some(t0 - 10_000_000),
                next_run_at: None,
                last_run_at: Some(t0 - 10_000_000),
                delivery_target: Some("主对话".into()),
                created_at: t0 - 20_000_000,
            },
        ];

        let now = now_ms();
        for schedule in &mut schedules {
            schedule.next_run_at = crate::goal_clock::next_run(schedule, now);
        }

        let todos = vec![
            TodoItem {
                id: "todo_1".into(),
                title: "确认 oka v0.1 NSH 视觉 Token 与四端布局".into(),
                note: None,
                category: None,
                parent_id: None,
                status: TodoStatus::Open,
                completed_at: None,
                due_at: Some(now_ms() + 86_400_000),
                snoozed_until: None,
                created_at: t0,
            },
            TodoItem {
                id: "todo_2".into(),
                title: "接入外部生图 MCP 服务做测试".into(),
                note: None,
                category: None,
                parent_id: None,
                status: TodoStatus::Open,
                completed_at: None,
                due_at: None,
                snoozed_until: None,
                created_at: t1,
            },
        ];

        let watchers = vec![
            Watcher {
                id: "wat_api_health".into(),
                name: "生产服务健康与延迟观测".into(),
                source_kind: WatcherSourceKind::Http,
                target: "https://status.example.org/health".into(),
                condition_summary: "状态码 != 200 或 p95 > 800ms 时告警".into(),
                status: WatcherStatus::Active,
                cooldown_sec: 300,
                active_window: Some("08:00-23:00".into()),
                silence_timeout_sec: Some(1800),
                last_checked_at: Some(now_ms() - 45_000),
                last_triggered_at: None,
                consecutive_errors: 0,
            },
            Watcher {
                id: "wat_webhook_ops".into(),
                name: "部署流水线 Webhook 监听".into(),
                source_kind: WatcherSourceKind::Webhook,
                target: "/v1/webhooks/deploy-notify".into(),
                condition_summary: "收到失败事件时自动汇总日志并推主对话".into(),
                status: WatcherStatus::Active,
                cooldown_sec: 60,
                active_window: None,
                silence_timeout_sec: None,
                last_checked_at: Some(now_ms() - 120_000),
                last_triggered_at: Some(t0),
                consecutive_errors: 0,
            },
        ];

        let watcher_history = vec![WatcherHistoryRecord {
            id: "wh_1".into(),
            watcher_id: "wat_api_health".into(),
            kind: "check".into(),
            summary: "HTTP 200 OK · p95=142ms（未触发告警）".into(),
            created_at: now_ms() - 45_000,
        }];

        let memory_docs = vec![
            MemoryDocDetail {
                summary: MemoryDocSummary {
                    path: "USER.md".into(),
                    title: "个人画像（USER.md）".into(),
                    category: MemoryDocCategory::User,
                    chars: 148,
                    revision: 3,
                    updated_at: t0,
                },
                content: "# 个人画像（USER.md）\n\n## 身份与角色\n- 独立系统架构师与产品构建者\n\n## 沟通与输出习惯\n- 结论先行，中文回复，表格优先\n- 少废话，重要数据给明确对比与来源\n".into(),
            },
            MemoryDocDetail {
                summary: MemoryDocSummary {
                    path: "RULES.md".into(),
                    title: "长期铁律（RULES.md）".into(),
                    category: MemoryDocCategory::Rules,
                    chars: 162,
                    revision: 2,
                    updated_at: t0,
                },
                content: "# 长期铁律（RULES.md）\n\n- 涉及金额和百分比计算时必须用精确小数校验，严禁估算\n- 中间草稿与脚本留在工作区，只用 publish_artifact 发布最终成品\n- 未经明确批准，严禁执行删除或外发敏感数据\n".into(),
            },
            MemoryDocDetail {
                summary: MemoryDocSummary {
                    path: "PLAYBOOK.md".into(),
                    title: "避坑与经验手册（PLAYBOOK.md）".into(),
                    category: MemoryDocCategory::Playbook,
                    chars: 146,
                    revision: 1,
                    updated_at: t1,
                },
                content: "# 避坑与经验手册（PLAYBOOK.md）\n\n## 表格导出\n- 避免：直接把未带 UTF-8 BOM 的 CSV 给 Excel 用户 → 正确做法：导出 CSV 统一附带 UTF-8 BOM，同时提供一键复制 TSV\n".into(),
            },
        ];

        let memory_snapshots = vec![MemorySnapshot {
            id: "msnap_001".into(),
            reason: "初始记忆基线".into(),
            doc_count: 3,
            created_at: t0,
        }];

        let providers = vec![
            ModelProviderConfig {
                id: "deepseek".into(),
                name: "DeepSeek".into(),
                api: "openai-completions".into(),
                base_url: "https://api.deepseek.com/v1".into(),
                has_key: true,
                enabled: true,
                models: vec![
                    ModelOption {
                        id: "deepseek-chat".into(),
                        label: "DeepSeek Chat".into(),
                        context_window: 128_000,
                        supports_vision: false,
                    },
                    ModelOption {
                        id: "deepseek-reasoner".into(),
                        label: "DeepSeek Reasoner".into(),
                        context_window: 128_000,
                        supports_vision: false,
                    },
                ],
            },
            ModelProviderConfig {
                id: "openai".into(),
                name: "OpenAI".into(),
                api: "openai-responses".into(),
                base_url: "https://api.openai.com/v1".into(),
                has_key: false,
                enabled: false,
                models: vec![ModelOption {
                    id: "gpt-4.1".into(),
                    label: "GPT-4.1".into(),
                    context_window: 1_000_000,
                    supports_vision: true,
                }],
            },
            ModelProviderConfig {
                id: "anthropic".into(),
                name: "Anthropic".into(),
                api: "anthropic-messages".into(),
                base_url: "https://api.anthropic.com".into(),
                has_key: false,
                enabled: false,
                models: vec![ModelOption {
                    id: "claude-sonnet-4".into(),
                    label: "Claude Sonnet 4".into(),
                    context_window: 200_000,
                    supports_vision: true,
                }],
            },
        ];

        let routing = ModelRoutingConfig::new_single(ModelRef {
            provider_id: "deepseek".into(),
            model_id: "deepseek-chat".into(),
        });

        let usage = UsageReport {
            total_input_tokens: 482_100,
            total_output_tokens: 91_400,
            total_cache_read_tokens: 318_900,
            total_cost_usd: 1.84,
            daily: vec![
                UsageDayPoint {
                    day: "2026-12-27".into(),
                    input_tokens: 142_000,
                    output_tokens: 28_500,
                    cache_read_tokens: 96_000,
                    cost_usd: 0.52,
                },
                UsageDayPoint {
                    day: "2026-12-28".into(),
                    input_tokens: 198_100,
                    output_tokens: 39_200,
                    cache_read_tokens: 132_900,
                    cost_usd: 0.78,
                },
                UsageDayPoint {
                    day: "2026-12-29".into(),
                    input_tokens: 142_000,
                    output_tokens: 23_700,
                    cache_read_tokens: 90_000,
                    cost_usd: 0.54,
                },
            ],
        };

        let mcp_servers = vec![
            McpServerView {
                name: "playwright-browser".into(),
                description: "受控浏览器代办与页面观测连接器（支持人机扫码接管）".into(),
                transport: "stdio".into(),
                enabled: true,
                connected: true,
                auto_approve_all: false,
                category: "automation".into(),
                tools: vec![
                    McpToolInfo {
                        name: "browser_navigate".into(),
                        description: "打开并读取指定网页".into(),
                        auto_approve: true,
                    },
                    McpToolInfo {
                        name: "browser_submit_order".into(),
                        description: "提交订单或触发敏感点击".into(),
                        auto_approve: false,
                    },
                ],
            },
            McpServerView {
                name: "media-studio-mcp".into(),
                description: "外置多模态创作 MCP（文生图 / 文生视频，成品自动保存到资源库）".into(),
                transport: "streamable-http".into(),
                enabled: false,
                connected: false,
                auto_approve_all: false,
                category: "media".into(),
                tools: vec![
                    McpToolInfo {
                        name: "generate_image".into(),
                        description: "按提示词生成图片并发布成品".into(),
                        auto_approve: true,
                    },
                    McpToolInfo {
                        name: "generate_video".into(),
                        description: "按提示词生成短视频并发布成品".into(),
                        auto_approve: false,
                    },
                ],
            },
        ];

        let skills = vec![
            SkillView {
                id: "office-suite".into(),
                name: "Office 文档加工".into(),
                description: "Word / Excel / PPT / PDF 排版与批量转换规范".into(),
                enabled: true,
                source: "builtin".into(),
            },
            SkillView {
                id: "meeting-notes".into(),
                name: "会议纪要与行动清单".into(),
                description: "将会议录音或文字整理成结构化结论、决策与责任人".into(),
                enabled: true,
                source: "builtin".into(),
            },
            SkillView {
                id: "contract-reader".into(),
                name: "合同条款审阅".into(),
                description: "提取关键义务、付款节点与潜在风险条款".into(),
                enabled: true,
                source: "builtin".into(),
            },
        ];

        let channels = vec![
            ChannelView {
                id: "feishu".into(),
                name: "飞书 / Lark".into(),
                enabled: true,
                connected: true,
                emoji_ack_enabled: true,
                pending_pairings: 0,
            },
            ChannelView {
                id: "wechat".into(),
                name: "微信".into(),
                enabled: false,
                connected: false,
                emoji_ack_enabled: false,
                pending_pairings: 0,
            },
            ChannelView {
                id: "telegram".into(),
                name: "Telegram".into(),
                enabled: false,
                connected: false,
                emoji_ack_enabled: true,
                pending_pairings: 0,
            },
        ];

        let remote = RemoteStatusView {
            enabled: server_mode == ServerMode::Local,
            relay_url: "wss://relay.oka.example/ws".into(),
            relay_connected: false,
            lan_addresses: vec!["192.168.1.24:3090".into()],
            online_devices: 0,
            pending_pairings: 0,
            devices: vec![],
        };

        Self {
            server_mode,
            profile: UserProfile {
                user_name: "你".into(),
                assistant_name: "oka".into(),
                communication_style: "结论先行、简洁专业、中文回复".into(),
                onboarding_completed: true,
            },
            messages,
            restored_message_ids: Vec::new(),
            tasks,
            decisions: vec![],
            inbox: vec![],
            artifacts: vec![art_pdf, art_sheet, art_md],
            snapshots,
            schedules,
            schedule_runs: vec![ScheduleRunRecord {
                id: "srun_1".into(),
                schedule_id: "sch_morning".into(),
                ran_at: t0,
                outcome: "ok".into(),
                summary: "已推送早间简报（含 2 项待办与 1 条监听状态）".into(),
                scheduled_for: None,
                task_id: None,
                message_id: None,
                error_code: None,
            }],
            todos,
            watchers,
            watcher_history,
            memory_docs,
            memory_snapshots,
            providers,
            routing,
            compaction: CompactionConfig {
                auto_compact_percent: 78,
                keep_recent_turns: 6,
            },
            usage,
            mcp_servers,
            skills,
            sandbox: SandboxPolicy {
                backend: if server_mode == ServerMode::Server {
                    "bwrap".into()
                } else {
                    "restricted_token".into()
                },
                deny_network: false,
                auto_snapshot_before_write: true,
                approval_mode: "ask_high_risk".into(),
            },
            triage: TriagePolicy {
                drop_self_origin: true,
                dedupe_window_sec: 60,
                thread_key_passthrough: true,
            },
            channels,
            remote,
        }
    }
}
