use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes256Gcm, Nonce,
};
use rand::RngCore;
use rusqlite::{params, OptionalExtension, Transaction};

use crate::{error::StoreError, ids::WorkspaceId};

pub const NONCE_LEN: usize = 12;

/// AES-256-GCM cipher binding every credential to `(workspace_id, name)` via AAD.
#[derive(Clone)]
pub struct VaultCipher {
    cipher: Aes256Gcm,
    workspace_id: WorkspaceId,
}

impl VaultCipher {
    pub fn new(key: [u8; 32], workspace_id: WorkspaceId) -> Self {
        let cipher = Aes256Gcm::new_from_slice(&key).expect("32-byte key is valid for AES-256-GCM");
        Self {
            cipher,
            workspace_id,
        }
    }

    pub fn aad(&self, name: &str) -> Vec<u8> {
        format!("{:032x}:{name}", self.workspace_id.0).into_bytes()
    }

    pub fn encrypt(&self, name: &str, plaintext: &[u8]) -> Result<([u8; NONCE_LEN], Vec<u8>), StoreError> {
        let mut nonce_bytes = [0u8; NONCE_LEN];
        rand::thread_rng().fill_bytes(&mut nonce_bytes);
        let nonce = Nonce::from_slice(&nonce_bytes);
        let aad = self.aad(name);
        let ct = self
            .cipher
            .encrypt(nonce, Payload { msg: plaintext, aad: &aad })
            .map_err(|e| StoreError::Vault(e.to_string()))?;
        Ok((nonce_bytes, ct))
    }

    pub fn decrypt(&self, name: &str, nonce_bytes: &[u8], ciphertext: &[u8]) -> Result<Vec<u8>, StoreError> {
        if nonce_bytes.len() != NONCE_LEN {
            return Err(StoreError::Vault("invalid nonce length".into()));
        }
        let nonce = Nonce::from_slice(nonce_bytes);
        let aad = self.aad(name);
        self.cipher
            .decrypt(nonce, Payload { msg: ciphertext, aad: &aad })
            .map_err(|_| StoreError::Vault("decryption failed (wrong key, tampered data, or mismatched AAD)".into()))
    }
}

pub struct SqliteVault;

impl SqliteVault {
    pub fn put(
        tx: &Transaction<'_>,
        cipher: &VaultCipher,
        name: &str,
        plaintext: &[u8],
        now_ms: i64,
    ) -> Result<(), StoreError> {
        let (nonce, ct) = cipher.encrypt(name, plaintext)?;
        let mut stmt = tx.prepare_cached(
            "INSERT INTO vault_credentials (name, nonce, ciphertext, updated_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(name) DO UPDATE SET nonce = excluded.nonce, ciphertext = excluded.ciphertext, updated_at = excluded.updated_at",
        )?;
        stmt.execute(params![name, &nonce[..], ct, now_ms])?;
        Ok(())
    }

    pub fn get(
        tx: &Transaction<'_>,
        cipher: &VaultCipher,
        name: &str,
    ) -> Result<Option<Vec<u8>>, StoreError> {
        let mut stmt = tx.prepare_cached(
            "SELECT nonce, ciphertext FROM vault_credentials WHERE name = ?1",
        )?;
        let row: Option<(Vec<u8>, Vec<u8>)> = stmt
            .query_row(params![name], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?;
        match row {
            Some((nonce, ct)) => Ok(Some(cipher.decrypt(name, &nonce, &ct)?)),
            None => Ok(None),
        }
    }

    pub fn delete(tx: &Transaction<'_>, name: &str) -> Result<bool, StoreError> {
        let mut stmt = tx.prepare_cached("DELETE FROM vault_credentials WHERE name = ?1")?;
        let n = stmt.execute(params![name])?;
        Ok(n > 0)
    }

    pub fn list_names(tx: &Transaction<'_>) -> Result<Vec<String>, StoreError> {
        let mut stmt = tx.prepare_cached("SELECT name FROM vault_credentials ORDER BY name")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }
}
