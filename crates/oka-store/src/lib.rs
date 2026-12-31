//! `oka-store` — Shared compact IDs plus optional SQLite Schema v1 storage,
//! postcard+zstd binary envelopes, AES-256-GCM vault, and zero-copy `EventRing`.
//!
//! Disable default features (`default-features = false`) when depending only on
//! IDs and error types from pure zero-I/O crates such as `oka-governor`.

pub mod error;
pub mod ids;

#[cfg(feature = "sqlite")]
pub mod codec;
#[cfg(feature = "sqlite")]
pub mod db;
#[cfg(feature = "sqlite")]
pub mod event_ring;
#[cfg(feature = "sqlite")]
pub mod schema;
#[cfg(feature = "sqlite")]
pub mod vault;

pub use error::StoreError;
pub use ids::*;

#[cfg(feature = "sqlite")]
pub use codec::*;
#[cfg(feature = "sqlite")]
pub use db::*;
#[cfg(feature = "sqlite")]
pub use event_ring::*;
#[cfg(feature = "sqlite")]
pub use schema::SCHEMA_VERSION;
#[cfg(feature = "sqlite")]
pub use vault::*;

#[cfg(all(test, feature = "sqlite"))]
mod tests {
    use super::*;
    use bytes::Bytes;
    use serde::{Deserialize, Serialize};
    use std::sync::Arc;
    use tempfile::tempdir;

    #[derive(Debug, PartialEq, Serialize, Deserialize)]
    struct Sample {
        id: u64,
        text: String,
    }

    #[test]
    fn envelope_roundtrips_small_and_compressed_large() {
        let small = Sample {
            id: 7,
            text: "hello".into(),
        };
        let enc_small = encode_envelope(1, &small).unwrap();
        assert_eq!(enc_small[0], 1);
        assert_eq!(enc_small[1], 0);
        let (ver, dec): (u8, Sample) = decode_envelope(&enc_small).unwrap();
        assert_eq!(ver, 1);
        assert_eq!(dec, small);

        let large = Sample {
            id: 9,
            text: "repeated_segment_".repeat(120),
        };
        let enc_large = encode_envelope(2, &large).unwrap();
        assert_eq!(enc_large[0], 2);
        assert_eq!(enc_large[1], FLAG_ZSTD);
        assert!(enc_large.len() < large.text.len());
        let (ver, dec): (u8, Sample) = decode_envelope(&enc_large).unwrap();
        assert_eq!(ver, 2);
        assert_eq!(dec, large);
    }

    #[test]
    fn envelope_rejects_corrupt_header() {
        assert!(decode_envelope::<Sample>(&[]).is_err());
        assert!(decode_envelope::<Sample>(&[1, 0x02]).is_err());
    }

    #[test]
    fn sqlite_wal_schema_and_atomic_rollback() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("ws.sqlite");
        let ws = WorkspaceId::new_v7();
        let mut db = WorkspaceDb::open_file(&path, &DbConfig::new(ws)).unwrap();
        assert_eq!(db.journal_mode().unwrap().to_lowercase(), "wal");

        // Failed transaction rolls back next_seq and event_log atomically.
        let res: Result<(), StoreError> = db.atomic_tx(|tx| {
            let s = next_seq(tx)?;
            assert_eq!(s, Seq(1));
            append_event_log(tx, s, "test", br#"{"ok":true}"#, 100)?;
            Err(StoreError::Conflict("boom".into()))
        });
        assert!(res.is_err());

        db.atomic_tx(|tx| {
            assert_eq!(peek_next_seq(tx)?, Seq(1));
            let s = next_seq(tx)?;
            assert_eq!(s, Seq(1));
            append_event_log(tx, s, "test", br#"{"ok":true}"#, 101)?;
            Ok(())
        })
        .unwrap();

        let ro = db.read_only_handle().unwrap();
        let rows = read_event_log_after(&ro, 0, 10).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].0, 1);
    }

    #[test]
    fn vault_roundtrip_and_aad_tamper_rejected() {
        let ws = WorkspaceId::new_v7();
        let cipher = VaultCipher::new([42u8; 32], ws);
        let mut db = WorkspaceDb::open_memory(&DbConfig::new(ws)).unwrap();
        db.atomic_tx(|tx| {
            SqliteVault::put(tx, &cipher, "OPENAI_API_KEY", b"sk-secret-123", 1000)?;
            let got = SqliteVault::get(tx, &cipher, "OPENAI_API_KEY")?.unwrap();
            assert_eq!(got, b"sk-secret-123");
            assert_eq!(SqliteVault::list_names(tx)?, vec!["OPENAI_API_KEY"]);
            Ok(())
        })
        .unwrap();

        // Wrong workspace ID or wrong secret name fails AAD check.
        let wrong_ws = VaultCipher::new([42u8; 32], WorkspaceId::new_v7());
        let (nonce, ct) = cipher.encrypt("k1", b"val").unwrap();
        assert!(wrong_ws.decrypt("k1", &nonce, &ct).is_err());
        assert!(cipher.decrypt("k2", &nonce, &ct).is_err());
    }

    #[test]
    fn event_ring_replay_and_gap_detection() {
        let ring = EventRing::new(4, 1024);
        for s in 1..=6u64 {
            ring.publish(s, format_sse_frame("oka", s, br#"{"n":1}"#));
        }
        assert_eq!(ring.frame_count(), 4);
        match ring.replay_after(1) {
            ReplayResult::GapDetected { oldest_seq } => assert_eq!(oldest_seq, 3),
            _ => panic!("expected gap"),
        }
        match ring.replay_after(3) {
            ReplayResult::Frames(frames) => {
                let seqs: Vec<u64> = frames.iter().map(|f| f.seq).collect();
                assert_eq!(seqs, vec![4, 5, 6]);
            }
            _ => panic!("expected frames"),
        }
        let hub = Arc::new(EventRingHub::default());
        let ws = WorkspaceId::new_v7();
        {
            let sub = hub.subscribe_managed(ws);
            sub.ring().publish(1, Bytes::from_static(b"data: 1\n\n"));
            assert_eq!(hub.active_workspace_count(), 1);
        }
        assert_eq!(hub.active_workspace_count(), 0);
    }
}
