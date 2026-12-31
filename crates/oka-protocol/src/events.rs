use serde::{Deserialize, Serialize};
use crate::{
    Artifact, ChannelView, ChatMessage, ChatThread, DecisionCard, InboxItem, MessageReaction,
    RemoteStatusView, ServerCapabilities, ServerMode, TaskSummary,
};

/// Single unified Server -> Client real-time event stream (`GET /v1/events`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", content = "payload")]
pub enum ServerEvent {
    #[serde(rename = "hello")]
    Hello {
        server_mode: ServerMode,
        is_mock: bool,
        capabilities: ServerCapabilities,
        active_task_ids: Vec<String>,
    },
    #[serde(rename = "message.upsert")]
    MessageUpsert { message: ChatMessage },
    #[serde(rename = "message.reaction")]
    MessageReaction {
        message_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        thread_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reaction_version: Option<u64>,
        reactions: Vec<MessageReaction>,
    },
    #[serde(rename = "task.progress")]
    TaskProgress { task: TaskSummary },
    #[serde(rename = "decision.open")]
    DecisionOpen { decision: DecisionCard },
    #[serde(rename = "decision.resolved")]
    DecisionResolved { decision: DecisionCard },
    #[serde(rename = "inbox.updated")]
    InboxUpdated {
        task_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        thread_id: Option<String>,
        items: Vec<InboxItem>,
    },
    #[serde(rename = "artifact.published")]
    ArtifactPublished { artifact: Artifact },
    #[serde(rename = "schedule.changed")]
    ScheduleChanged {
        schedule_id: String,
        action: String,
    },
    #[serde(rename = "watcher.event")]
    WatcherEvent {
        watcher_id: String,
        kind: String,
        summary: String,
    },
    #[serde(rename = "memory.changed")]
    MemoryChanged {
        path: String,
        revision: u32,
        source: String,
    },
    #[serde(rename = "system.status")]
    SystemStatus {
        channels: Vec<ChannelView>,
        remote: RemoteStatusView,
    },
    #[serde(rename = "thread.changed")]
    ThreadChanged {
        thread_id: String,
        action: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        thread: Option<ChatThread>,
    },
    #[serde(rename = "todo.changed")]
    TodoChanged {
        todo_id: String,
        action: String,
    },
    #[serde(rename = "artifact.removed")]
    ArtifactRemoved {
        artifact_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        thread_id: Option<String>,
    },
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{MessageBlock, MessageRole, MessageStatus};

    #[test]
    fn event_roundtrips_json() {
        let ev = ServerEvent::MessageUpsert {
            message: ChatMessage {
                id: "m1".into(),
                role: MessageRole::Assistant,
                status: MessageStatus::Complete,
                created_at: 1_700_000_000_000,
                thinking: Some("分析需求...".into()),
                blocks: vec![MessageBlock::Text {
                    markdown: "你好，我是 **oka**。".into(),
                }],
                attachments: vec![],
                reactions: vec![MessageReaction {
                    emoji: "👍".into(),
                    count: 1,
                    reacted_by_me: true,
                    actors: vec!["user".into()],
                }],
                task_id: None,
                reply_to_id: None,
                source_channel: None,
                thread_id: None,
                reaction_version: None,
            },
        };
        let raw = serde_json::to_string(&ev).expect("serialize");
        assert!(raw.contains(r#""type":"message.upsert""#));
        let back: ServerEvent = serde_json::from_str(&raw).expect("deserialize");
        assert_eq!(back, ev);
    }
}
