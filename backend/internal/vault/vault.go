// Package vault implements AES-256-GCM encryption bound to (workspaceID, name)
// via AAD over SQLite `vault_credentials`. Plaintext secrets never leave the
// backend over HTTP responses or config files.
package vault

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"strings"
)

const NonceLen = 12

var ErrDecrypt = errors.New("vault decryption failed: wrong key, tampered data, or mismatched AAD")

// DeriveKey derives a domain-separated 32-byte key from a master secret using HMAC-SHA256.
func DeriveKey(masterSecret []byte, purpose string) [32]byte {
	mac := hmac.New(sha256.New, masterSecret)
	mac.Write([]byte("oka-v2:" + purpose))
	var out [32]byte
	copy(out[:], mac.Sum(nil))
	return out
}

// Cipher binds every encrypted credential to (workspaceID, name) via AAD.
type Cipher struct {
	aead        cipher.AEAD
	workspaceID string
}

func NewCipher(key [32]byte, workspaceID string) (*Cipher, error) {
	block, err := aes.NewCipher(key[:])
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return &Cipher{aead: aead, workspaceID: workspaceID}, nil
}

func (c *Cipher) aad(name string) []byte {
	return []byte(c.workspaceID + ":" + name)
}

func (c *Cipher) Encrypt(name string, plaintext []byte) (nonce, ciphertext []byte, err error) {
	nonce = make([]byte, NonceLen)
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return nil, nil, err
	}
	ct := c.aead.Seal(nil, nonce, plaintext, c.aad(name))
	return nonce, ct, nil
}

func (c *Cipher) Decrypt(name string, nonce, ciphertext []byte) ([]byte, error) {
	if len(nonce) != NonceLen {
		return nil, ErrDecrypt
	}
	pt, err := c.aead.Open(nil, nonce, ciphertext, c.aad(name))
	if err != nil {
		return nil, ErrDecrypt
	}
	return pt, nil
}

// ValidateSecretName checks that a vault secret key is non-empty and safe.
func ValidateSecretName(name string) error {
	n := strings.TrimSpace(name)
	if n == "" || len(n) > 128 {
		return fmt.Errorf("invalid vault secret name length")
	}
	for _, r := range n {
		if r < 0x20 || r == '/' || r == '\\' {
			return fmt.Errorf("invalid character in vault secret name")
		}
	}
	return nil
}

const SchemaDDL = `
CREATE TABLE IF NOT EXISTS vault_credentials (
	name       TEXT PRIMARY KEY,
	nonce      BLOB NOT NULL,
	ciphertext BLOB NOT NULL,
	updated_at INTEGER NOT NULL
);`

type SQLiteVault struct{}

func (SQLiteVault) InitSchema(db *sql.DB) error {
	_, err := db.Exec(SchemaDDL)
	return err
}

func (SQLiteVault) Put(db *sql.DB, c *Cipher, name string, plaintext []byte, nowMs int64) error {
	if err := ValidateSecretName(name); err != nil {
		return err
	}
	nonce, ct, err := c.Encrypt(name, plaintext)
	if err != nil {
		return err
	}
	_, err = db.Exec(
		`INSERT INTO vault_credentials (name, nonce, ciphertext, updated_at)
		 VALUES (?, ?, ?, ?)
		 ON CONFLICT(name) DO UPDATE SET nonce = excluded.nonce, ciphertext = excluded.ciphertext, updated_at = excluded.updated_at`,
		name, nonce, ct, nowMs,
	)
	return err
}

func (SQLiteVault) PutTx(tx *sql.Tx, c *Cipher, name string, plaintext []byte, nowMs int64) error {
	if err := ValidateSecretName(name); err != nil {
		return err
	}
	nonce, ct, err := c.Encrypt(name, plaintext)
	if err != nil {
		return err
	}
	_, err = tx.Exec(
		`INSERT INTO vault_credentials (name, nonce, ciphertext, updated_at)
		 VALUES (?, ?, ?, ?)
		 ON CONFLICT(name) DO UPDATE SET nonce = excluded.nonce, ciphertext = excluded.ciphertext, updated_at = excluded.updated_at`,
		name, nonce, ct, nowMs,
	)
	return err
}

func (SQLiteVault) Get(db *sql.DB, c *Cipher, name string) ([]byte, bool, error) {
	var nonce, ct []byte
	err := db.QueryRow(`SELECT nonce, ciphertext FROM vault_credentials WHERE name = ?`, name).Scan(&nonce, &ct)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	pt, err := c.Decrypt(name, nonce, ct)
	if err != nil {
		return nil, false, err
	}
	return pt, true, nil
}

func (SQLiteVault) Delete(db *sql.DB, name string) (bool, error) {
	res, err := db.Exec(`DELETE FROM vault_credentials WHERE name = ?`, name)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

func (SQLiteVault) DeleteTx(tx *sql.Tx, name string) (bool, error) {
	res, err := tx.Exec(`DELETE FROM vault_credentials WHERE name = ?`, name)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

func (SQLiteVault) ListNames(db *sql.DB) ([]string, error) {
	rows, err := db.Query(`SELECT name FROM vault_credentials ORDER BY name ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return nil, err
		}
		out = append(out, name)
	}
	return out, rows.Err()
}
