//! `oka-protocol` — Pure-Rust, zero-C-dependency contract shared across
//! `oka-mock`, `oka-server`, `oka-client`, `oka-relay`, and Web/Mobile WASM.

pub mod artifacts;
pub mod automation;
pub mod chat;
pub mod events;
pub mod memory;
pub mod settings;

pub use artifacts::*;
pub use automation::*;
pub use chat::*;
pub use events::*;
pub use memory::*;
pub use settings::*;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backward_compatible_deserialization_of_legacy_payloads() {
        let legacy_boot = r#"{
            "version": "0.1.0",
            "serverMode": "local",
            "isMock": true,
            "capabilities": {
                "multiUser": false,
                "e2eeRemote": true,
                "localCua": true,
                "localFsWatcher": true,
                "speechTranscribeReady": false
            },
            "profile": {
                "userName": "User",
                "assistantName": "oka",
                "communicationStyle": "concise",
                "onboardingCompleted": true
            },
            "remoteStatus": {
                "enabled": false,
                "relayUrl": "",
                "relayConnected": false,
                "lanAddresses": [],
                "onlineDevices": 0,
                "pendingPairings": 0,
                "devices": []
            }
        }"#;
        let bs: BootstrapResponse = serde_json::from_str(legacy_boot).unwrap();
        assert!(bs.account_id.is_none());
        assert!(!bs.model_config_locked);
        assert!(!bs.embed_enabled);

        let legacy_login = r#"{"token":"t1","username":"alice","role":"admin"}"#;
        let login: LoginResponse = serde_json::from_str(legacy_login).unwrap();
        assert_eq!(login.username, "alice");
        assert!(login.account_id.is_none());
        assert!(!login.model_config_locked);

        let legacy_upload = r#"{"id":"upl_1","name":"a.txt","mime":"text/plain","size":5,"status":"staged"}"#;
        let upl: UploadReceipt = serde_json::from_str(legacy_upload).unwrap();
        assert!(upl.url.is_none());

        let legacy_send = r#"{"text":"hi"}"#;
        let send: SendMessageRequest = serde_json::from_str(legacy_send).unwrap();
        assert!(send.thread_id.is_none());
        assert!(send.context_refs.is_empty());
    }

    #[test]
    fn new_protocol_types_roundtrip_json() {
        let account = AccountView {
            id: "acc_1".into(),
            username: "bob".into(),
            role: AccountRole::User,
            enabled: true,
            workspace_id: "00000000000000000000000000000002".into(),
            quota: AccountQuotaView {
                token_limit: Some(1000),
                token_used: 250,
                token_remaining: Some(750),
                unlimited: false,
            },
            created_at: 100,
            updated_at: 200,
            last_login_at: Some(150),
        };
        let raw = serde_json::to_string(&account).unwrap();
        assert!(raw.contains(r#""role":"user""#));
        assert!(raw.contains(r#""tokenLimit":1000"#));
        let back: AccountView = serde_json::from_str(&raw).unwrap();
        assert_eq!(back, account);

        let hit = SearchHit {
            kind: "message".into(),
            title: "Plan".into(),
            snippet: "Weekly plan".into(),
            thread_id: "main".into(),
            message_id: Some("msg_1".into()),
            resource_id: None,
            updated_at: 123,
        };
        let hit_raw = serde_json::to_string(&hit).unwrap();
        assert!(hit_raw.contains(r#""type":"message""#));
        let hit_back: SearchHit = serde_json::from_str(&hit_raw).unwrap();
        assert_eq!(hit_back, hit);

        let ev = ServerEvent::ThreadChanged {
            thread_id: "side_1".into(),
            action: "updated".into(),
            thread: Some(ChatThread {
                id: "side_1".into(),
                title: "Side".into(),
                updated_at: 500,
                pinned: true,
                archived: false,
                unread_count: Some(2),
            }),
        };
        let ev_raw = serde_json::to_string(&ev).unwrap();
        assert!(ev_raw.contains(r#""type":"thread.changed""#));
        let ev_back: ServerEvent = serde_json::from_str(&ev_raw).unwrap();
        assert_eq!(ev_back, ev);
    }
}
