use std::{sync::Arc, time::Duration};

use oka_protocol::*;
use tokio::time::sleep;

use crate::state::{new_id, now_ms, AppState};

fn quoted_goal(text: &str) -> Option<(&str, &str)> {
    let mut chars = text.trim_start().chars();
    let end = match chars.next()? {
        '“' => '”',
        '"' => '"',
        '「' => '」',
        '『' => '』',
        _ => return None,
    };
    let (title, rest) = chars.as_str().split_once(end)?;
    (!title.trim().is_empty()).then_some((title.trim(), rest.trim_start()))
}

// Match prompts from the goals page before generic triggers such as 问我 and 报告.
fn goal_reply(text: &str) -> Option<String> {
    let text = text.trim();
    if let Some(rest) = text.strip_prefix("我们来聊聊我的目标") {
        let (title, _) = quoted_goal(rest)?;
        return Some(format!("关于「{title}」，你最近做到了哪一步？我们可以从最难推进的地方开始。"));
    }
    if let Some(rest) = text.strip_prefix("我想为") {
        let (title, rest) = quoted_goal(rest)?;
        let step = rest.strip_prefix("创建关于以下内容的子目标")?.trim_start()
            .strip_prefix(['：', ':'])?.trim();
        return Some(if step.is_empty() {
            format!("为了推进「{title}」，你想先完成哪一件具体的事？")
        } else {
            format!("可以把「{step}」作为「{title}」的一步。你希望什么时候完成这一步？")
        });
    }
    let line = text.trim_end_matches(['。', '！', '!']);
    let draft = line.strip_prefix("我想设定一个").and_then(|s| {
        s.split_once("目标，关于")
            .or_else(|| s.split_once("目标。先问我几个问题").map(|(category, _)| (category, "")))
    });
    let body = draft.map_or(line, |(_, s)| s.trim().trim_start_matches(['：', ':']).trim());
    if let Some(rest) = body.strip_prefix('请').unwrap_or(body).strip_prefix("创建一个名为") {
        let (title, suffix) = quoted_goal(rest)?;
        let suffix = suffix.replace(',', "，").replace(' ', "");
        return match suffix.as_str() {
            "的目标，不设提醒，不执行任务" => Some(format!("「{title}」只用于追踪进度，不设提醒，不执行任务。")),
            "的目标" => Some(format!("关于「{title}」，你希望先完成哪一步？")),
            _ => None,
        };
    }
    let (category, _) = draft?;
    let question = match category {
        "健康" => "你最想先改善睡眠、饮食、运动，还是其他方面？",
        "人际关系" => "你希望和谁建立更密切的联系？",
        "金融" => "你想先为哪件事存钱，或改善哪一类支出？",
        "职业" => "接下来三个月，你最想在工作中取得什么进展？",
        "兴趣" => "你想开始尝试或继续练习哪项爱好？",
        "效率提升" => "你每天最想在哪件事上节省时间？",
        "" => "你最希望在接下来的一个月里实现什么变化？",
        _ => return None,
    };
    if !body.is_empty() && !body.contains(['?', '？', '\r', '\n']) && !body.ends_with(['吗', '呢'])
        && !["取消", "不要", "不用", "如何", "怎么", "是否"].iter().any(|s| body.starts_with(s))
    {
        return Some(format!("关于「{body}」，你希望先完成哪一步？"));
    }
    Some(question.into())
}

pub fn spawn_text_reply(state: Arc<AppState>, user_msg_id: String, markdown: String) {
    tokio::spawn(async move {
        let mut reply = ChatMessage {
            id: new_id("msg"),
            role: MessageRole::Assistant,
            status: MessageStatus::Streaming,
            created_at: now_ms(),
            thinking: None,
            blocks: vec![],
            attachments: vec![],
            reactions: vec![],
            task_id: None,
            reply_to_id: Some(user_msg_id),
            source_channel: None,
            thread_id: None,
            reaction_version: None,
        };
        upsert_message(&state, reply.clone()).await;
        sleep(Duration::from_millis(850)).await;
        reply.status = MessageStatus::Complete;
        reply.blocks.push(MessageBlock::Text { markdown });
        upsert_message(&state, reply).await;
    });
}

/// Drives realistic asynchronous streaming replies, tool capsules, artifact publications,
/// and all 5 `DecisionCard` scenarios so the NSH UI can be developed and verified end-to-end
/// against real HTTP + SSE events before the Rust kernel replaces `oka-mock`.
pub fn spawn_mock_turn(state: Arc<AppState>, user_msg_id: String, text: String) {
    tokio::spawn(async move {
        let lower = text.to_lowercase();

        // The short acknowledgement is also used to compare timing with local
        // side chats. Publish an empty streaming row so the UI can stop it.
        let only_ok = lower.trim().strip_prefix("只回复").is_some_and(|rest| {
            rest.trim_start_matches(|c: char| c.is_whitespace() || matches!(c, ':' | '：'))
                .trim_start_matches(['“', '"', '「'])
                .trim_end_matches(['”', '"', '」', '.', '。', '!', '！'])
                == "ok"
        });
        if let Some(markdown) = only_ok.then(|| "OK".into()).or_else(|| goal_reply(&text)) {
            spawn_text_reply(state, user_msg_id, markdown);
            return;
        }

        // Acknowledge receipt with an assistant reaction on the user message.
        {
            let mut guard = state.inner.write().await;
            if let Some(m) = guard.messages.iter_mut().find(|m| m.id == user_msg_id) {
                m.reactions.push(MessageReaction {
                    emoji: "👀".into(),
                    count: 1,
                    reacted_by_me: false,
                    actors: vec!["oka".into()],
                });
                let reactions = m.reactions.clone();
                state.emit(ServerEvent::MessageReaction {
                    message_id: user_msg_id.clone(),
                    thread_id: None,
                    reaction_version: None,
                    reactions,
                });
            }
        }

        if lower.contains("咖啡") || lower.contains("扫码") || lower.contains("支付") {
            run_decision_scenario(
                state,
                user_msg_id,
                DecisionKind::QrTakeover,
                "微信扫码确认支付 · 冰美式（大杯）",
                "已为你选好门店与最优优惠券（原价 ¥20.00 → 券减 ¥3.40 → 实付 ¥16.60）。请确认扫码或取消本次下单：",
                Some("wechat://pay/mock-qr-oka-1660".into()),
                vec![
                    DecisionOption {
                        id: "paid".into(),
                        label: "我已扫码完成支付".into(),
                        description: Some("确认后 oka 会继续跟进取餐码并回传".into()),
                        tone: DecisionOptionTone::Primary,
                    },
                    DecisionOption {
                        id: "cancel".into(),
                        label: "取消订单".into(),
                        description: None,
                        tone: DecisionOptionTone::Danger,
                    },
                ],
                false,
            )
            .await;
            return;
        }

        if lower.contains("审批") || lower.contains("删除") || lower.contains("高危") {
            run_decision_scenario(
                state,
                user_msg_id,
                DecisionKind::Approval,
                "需要授权：批量清理过期归档文件",
                "即将通过沙箱工具删除 `archive/2025/` 下 14 个临时文件。执行前已自动准备写前快照，是否允许？",
                None,
                vec![
                    DecisionOption {
                        id: "allow_once".into(),
                        label: "仅允许这一次".into(),
                        description: Some("执行前自动创建写前快照，可随时一键回滚".into()),
                        tone: DecisionOptionTone::Primary,
                    },
                    DecisionOption {
                        id: "deny".into(),
                        label: "拒绝操作".into(),
                        description: None,
                        tone: DecisionOptionTone::Danger,
                    },
                ],
                false,
            )
            .await;
            return;
        }

        if lower.contains("歧义") || lower.contains("两个任务") {
            run_decision_scenario(
                state,
                user_msg_id,
                DecisionKind::Disambiguation,
                "这条补充指令要发给哪个任务？",
                "当前有多个相关任务，请点选目标任务以便精准投递：",
                None,
                vec![
                    DecisionOption {
                        id: "task_seed_report".into(),
                        label: "整理 Q4 运营复盘报告与明细表".into(),
                        description: Some("已完成 · 含 PDF 报告与 Excel 明细".into()),
                        tone: DecisionOptionTone::Primary,
                    },
                    DecisionOption {
                        id: "new_task".into(),
                        label: "作为全新的独立任务处理".into(),
                        description: Some("不混入历史任务上下文".into()),
                        tone: DecisionOptionTone::Default,
                    },
                ],
                false,
            )
            .await;
            return;
        }

        if lower.contains("核实") || lower.contains("中断") || lower.contains("恢复") {
            run_decision_scenario(
                state,
                user_msg_id,
                DecisionKind::NeedsReview,
                "中断副作用核实（needs_review）",
                "上一轮调用外部连接器 `feishu.send_message` 时发生网络断开，无法确认对端是否已收到。请核实后选择继续方式：",
                None,
                vec![
                    DecisionOption {
                        id: "already_succeeded".into(),
                        label: "已确认对方收到（标记成功并继续）".into(),
                        description: None,
                        tone: DecisionOptionTone::Primary,
                    },
                    DecisionOption {
                        id: "retry_call".into(),
                        label: "对方未收到（重新执行一次）".into(),
                        description: None,
                        tone: DecisionOptionTone::Default,
                    },
                ],
                false,
            )
            .await;
            return;
        }

        if lower.contains("选择") || lower.contains("方案") || lower.contains("问我") || lower.contains("选项") {
            run_decision_scenario(
                state,
                user_msg_id,
                DecisionKind::AskUser,
                "这次交付你更偏好哪种呈现形式？",
                "选定后我会直接按对应结构生成成品并归入资源库：",
                None,
                vec![
                    DecisionOption {
                        id: "pdf_exec".into(),
                        label: "高层一页纸总结 PDF".into(),
                        description: Some("结论 + 核心指标表，适合快速汇报".into()),
                        tone: DecisionOptionTone::Primary,
                    },
                    DecisionOption {
                        id: "sheet_detail".into(),
                        label: "可筛选明细 Excel 表格".into(),
                        description: Some("保留逐条明细与汇总公式".into()),
                        tone: DecisionOptionTone::Default,
                    },
                ],
                true,
            )
            .await;
            return;
        }

        if lower.contains("报告") || lower.contains("pdf") || lower.contains("表格") || lower.contains("产出") {
            run_artifact_delivery_scenario(state, user_msg_id, text).await;
            return;
        }

        // Default: fast clean streaming response.
        run_streaming_chat_scenario(state, user_msg_id, text).await;
    });
}

async fn run_streaming_chat_scenario(state: Arc<AppState>, reply_to_id: String, prompt: String) {
    let msg_id = new_id("msg");
    let created_at = now_ms();
    let chunks = [
        "收到",
        "「",
        &prompt,
        "」。",
        "当前是模拟对话。",
        "你可以让我生成一份季度报告，",
        "也可以试试「帮我点杯咖啡」",
        "或「给我几个方案」。",
    ];

    let mut acc = String::new();
    for (idx, chunk) in chunks.iter().enumerate() {
        acc.push_str(chunk);
        let msg = ChatMessage {
            id: msg_id.clone(),
            role: MessageRole::Assistant,
            status: if idx + 1 == chunks.len() {
                MessageStatus::Complete
            } else {
                MessageStatus::Streaming
            },
            created_at,
            thinking: Some("快速识别意图：常规问答，无需拉起重量级后台沙箱。".into()),
            blocks: vec![MessageBlock::Text {
                markdown: acc.clone(),
            }],
            attachments: vec![],
            reactions: vec![],
            task_id: None,
            reply_to_id: Some(reply_to_id.clone()),
            source_channel: None,
            thread_id: None,
            reaction_version: None,
        };
        upsert_message(&state, msg).await;
        sleep(Duration::from_millis(75)).await;
    }
}

async fn run_artifact_delivery_scenario(state: Arc<AppState>, reply_to_id: String, prompt: String) {
    let task_id = new_id("task");
    let msg_id = new_id("msg");
    let snap_id = new_id("snap");
    let created_at = now_ms();

    let mut task = TaskSummary {
        task_id: task_id.clone(),
        title: format!("生成交付成品：{}", prompt.chars().take(18).collect::<String>()),
        state: TaskState::Running,
        step_label: "正在收集并校验数据...".into(),
        tool_capsule: Some("rquickjs · 聚合计算与小数校验".into()),
        snapshot_id: None,
        updated_at: created_at,
    };
    upsert_task(&state, task.clone()).await;

    let streaming = ChatMessage {
        id: msg_id.clone(),
        role: MessageRole::Assistant,
        status: MessageStatus::Streaming,
        created_at,
        thinking: Some("后台任务已启动：先在工作区完成数据计算，再通过 publish_artifact 发布最终成品。".into()),
        blocks: vec![MessageBlock::ToolCapsule {
            tool_name: "code_mode".into(),
            label: "正在后台整理数据并生成文档...".into(),
            state: ToolCapsuleState::Running,
            detail: Some("沙箱隔离中".into()),
        }],
        attachments: vec![],
        reactions: vec![],
        task_id: Some(task_id.clone()),
        reply_to_id: Some(reply_to_id.clone()),
        source_channel: None,
        thread_id: None,
        reaction_version: None,
    };
    upsert_message(&state, streaming).await;

    sleep(Duration::from_millis(650)).await;

    let art_id = new_id("art");
    let artifact = Artifact {
        id: art_id.clone(),
        task_id: task_id.clone(),
        task_title: task.title.clone(),
        kind: ArtifactKind::File,
        title: "oka 专项分析报告.pdf".into(),
        rel_path: format!("output/{art_id}.pdf"),
        mime: "application/pdf".into(),
        size: 942_180,
        preview_mode: ArtifactPreviewMode::PdfPages,
        download_url: format!("/v1/artifacts/{art_id}/download"),
        thumbnail_url: None,
        page_count: Some(4),
        snapshot_id: Some(snap_id.clone()),
        created_at: now_ms(),
        thread_id: None,
        message_id: None,
    };

    {
        let mut guard = state.inner.write().await;
        if !guard.tasks.iter().any(|t| t.task_id == task_id && t.state == TaskState::Running) {
            return;
        }
        guard.artifacts.insert(0, artifact.clone());
        guard.snapshots.insert(
            0,
            WorkspaceSnapshot {
                id: snap_id.clone(),
                label: format!("auto:pre-write:{task_id}"),
                auto_pre_write: true,
                files_changed: 1,
                created_at: now_ms(),
            },
        );
    }
    state.emit(ServerEvent::ArtifactPublished {
        artifact: artifact.clone(),
    });

    task.state = TaskState::Done;
    task.step_label = "已发布 1 份成品".into();
    task.tool_capsule = None;
    task.snapshot_id = Some(snap_id.clone());
    task.updated_at = now_ms();
    upsert_task(&state, task).await;

    let done_msg = ChatMessage {
        id: msg_id,
        role: MessageRole::Assistant,
        status: MessageStatus::Complete,
        created_at,
        thinking: Some("已通过 publish_artifact 发布最终成品，中间临时脚本保留在私有工作区。".into()),
        blocks: vec![
            MessageBlock::ToolCapsule {
                tool_name: "publish_artifact".into(),
                label: "已生成报告并保存写前快照".into(),
                state: ToolCapsuleState::Done,
                detail: Some("点击卡片即可预览，或一键撤销本次文件修改".into()),
            },
            MessageBlock::Text {
                markdown: "任务已完成，成品已保存到 **资源库**，点击下方卡片即可预览。".into(),
            },
            MessageBlock::Artifact {
                artifact_id: artifact.id,
                title: artifact.title,
                kind: artifact.kind,
                mime: artifact.mime,
                size: artifact.size,
                snapshot_id: Some(snap_id),
            },
        ],
        attachments: vec![],
        reactions: vec![],
        task_id: Some(task_id),
        reply_to_id: Some(reply_to_id),
        source_channel: None,
        thread_id: None,
        reaction_version: None,
    };
    upsert_message(&state, done_msg).await;
}

#[allow(clippy::too_many_arguments)]
async fn run_decision_scenario(
    state: Arc<AppState>,
    reply_to_id: String,
    kind: DecisionKind,
    title: &str,
    body: &str,
    qr_payload: Option<String>,
    options: Vec<DecisionOption>,
    allow_custom_input: bool,
) {
    let task_id = new_id("task");
    let dec_id = new_id("dec");
    let msg_id = new_id("msg");
    let ts = now_ms();

    let task = TaskSummary {
        task_id: task_id.clone(),
        title: title.into(),
        state: TaskState::WaitingDecision,
        step_label: "等待你确认".into(),
        tool_capsule: None,
        snapshot_id: None,
        updated_at: ts,
    };
    upsert_task(&state, task).await;

    let card = DecisionCard {
        decision_id: dec_id.clone(),
        task_id: Some(task_id.clone()),
        kind,
        status: DecisionStatus::Pending,
        title: title.into(),
        body: body.into(),
        risk: if kind == DecisionKind::Approval {
            Some("high".into())
        } else {
            None
        },
        screenshot_url: None,
        qr_payload,
        allow_custom_input,
        options,
        resolution_label: None,
        created_at: ts,
        expires_at: Some(ts + 600_000),
        thread_id: None,
    };

    {
        let mut guard = state.inner.write().await;
        guard.decisions.push(card.clone());
    }
    state.emit(ServerEvent::DecisionOpen { decision: card });

    let msg = ChatMessage {
        id: msg_id,
        role: MessageRole::Assistant,
        status: MessageStatus::Complete,
        created_at: ts,
        thinking: None,
        blocks: vec![MessageBlock::DecisionRef {
            decision_id: dec_id,
        }],
        attachments: vec![],
        reactions: vec![],
        task_id: Some(task_id),
        reply_to_id: Some(reply_to_id),
        source_channel: None,
        thread_id: None,
        reaction_version: None,
    };
    upsert_message(&state, msg).await;
}

pub async fn finish_after_decision(
    state: Arc<AppState>,
    decision: DecisionCard,
    chosen_label: String,
) {
    if let Some(task_id) = decision.task_id.clone() {
        let task = TaskSummary {
            task_id: task_id.clone(),
            title: decision.title.clone(),
            state: TaskState::Done,
            step_label: format!("已处理：{chosen_label}"),
            tool_capsule: None,
            snapshot_id: None,
            updated_at: now_ms(),
        };
        upsert_task(&state, task).await;
    }

    let msg = ChatMessage {
        id: new_id("msg"),
        role: MessageRole::Assistant,
        status: MessageStatus::Complete,
        created_at: now_ms(),
        thinking: None,
        blocks: vec![MessageBlock::Text {
            markdown: format!(
                "已收到你的决定：**{chosen_label}**，相关后续步骤已经收尾完成。"
            ),
        }],
        attachments: vec![],
        reactions: vec![],
        task_id: decision.task_id,
        reply_to_id: None,
        source_channel: None,
        thread_id: None,
        reaction_version: None,
    };
    upsert_message(&state, msg).await;
}

async fn upsert_message(state: &Arc<AppState>, mut msg: ChatMessage) {
    {
        let mut guard = state.inner.write().await;
        if let Some(existing) = guard.messages.iter_mut().find(|m| m.id == msg.id) {
            // An in-flight producer must not overwrite a manual stop or a new reaction.
            if existing.status == MessageStatus::Stopped {
                return;
            }
            msg.reactions = existing.reactions.clone();
            *existing = msg.clone();
        } else {
            guard.messages.push(msg.clone());
        }
    }
    state.emit(ServerEvent::MessageUpsert { message: msg });
}

async fn upsert_task(state: &Arc<AppState>, task: TaskSummary) {
    {
        let mut guard = state.inner.write().await;
        if let Some(existing) = guard.tasks.iter_mut().find(|t| t.task_id == task.task_id) {
            if existing.state == TaskState::Canceled {
                return;
            }
            *existing = task.clone();
        } else {
            guard.tasks.insert(0, task.clone());
        }
    }
    state.emit(ServerEvent::TaskProgress { task });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn goals_ask_for_details_without_claiming_a_save() {
        let empty = goal_reply("我想为“跑步”创建关于以下内容的子目标：  ").unwrap();
        assert!(empty.contains("跑步") && empty.ends_with('？'));
        let step = goal_reply(r#"我想为"跑步"创建关于以下内容的子目标: 每周跑两次"#).unwrap();
        assert!(step.contains("跑步") && step.contains("每周跑两次") && !step.contains("已保存"));
        assert!(goal_reply("我想为“跑步”写报告").is_none());
        assert!(goal_reply("我想设定一个职业目标。先问我几个问题，一起确定具体的目标和时间安排。")
            .unwrap().contains("工作"));
        assert!(goal_reply("我想设定一个目标。先问我几个问题").unwrap().ends_with('？'));
    }

    #[test]
    fn goals_from_composer_respond_without_triggering_generic_tasks() {
        assert!(goal_reply("我想设定一个健康目标，关于").unwrap().contains("睡眠"));
        assert!(goal_reply("我想设定一个职业目标，关于撰写季度报告").unwrap().contains("「撰写季度报告」"));
        let passive = goal_reply("请创建一个名为『界面验证』的目标，不设提醒，不执行任务。").unwrap();
        assert_eq!(passive, "「界面验证」只用于追踪进度，不设提醒，不执行任务。");
        assert!(goal_reply("请创建一个名为『界面验证』的目标吗？").is_none());
    }

    #[tokio::test]
    async fn discussing_goals_takes_precedence_over_scenario_keywords() {
        let state = AppState::new(ServerMode::Server);
        let mut events = state.events.subscribe();
        spawn_mock_turn(state, "user".into(), "我们来聊聊我的目标“减少咖啡摄入”。".into());
        let first = events.recv().await.unwrap();
        let ServerEvent::MessageUpsert { message } = first else { panic!("expected text reply") };
        assert_eq!(message.status, MessageStatus::Streaming);
        let ServerEvent::MessageUpsert { message } = events.recv().await.unwrap() else { panic!("expected goal reply") };
        assert_eq!(message.status, MessageStatus::Complete);
        assert!(matches!(&message.blocks[..], [MessageBlock::Text { markdown }] if markdown.contains("减少咖啡摄入")));
    }
}
