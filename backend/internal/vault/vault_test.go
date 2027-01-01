package vault

import (
	"bytes"
	"database/sql"
	"testing"

	_ "modernc.org/sqlite"
)

func TestVaultRoundtripAndAADIsolation(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	var v SQLiteVault
	if err := v.InitSchema(db); err != nil {
		t.Fatal(err)
	}
	master := DeriveKey([]byte("test-master-secret"), "vault")
	c1, err := NewCipher(master, "ws_1")
	if err != nil {
		t.Fatal(err)
	}
	c2, err := NewCipher(master, "ws_2")
	if err != nil {
		t.Fatal(err)
	}

	secret := []byte("sk-super-secret-value")
	if err := v.Put(db, c1, "provider_key:openai", secret, 1000); err != nil {
		t.Fatal(err)
	}
	got, ok, err := v.Get(db, c1, "provider_key:openai")
	if err != nil || !ok || !bytes.Equal(got, secret) {
		t.Fatalf("unexpected get: ok=%v err=%v", ok, err)
	}
	// Wrong workspace AAD must fail decryption
	if _, _, err := v.Get(db, c2, "provider_key:openai"); err == nil {
		t.Fatal("expected AAD mismatch error")
	}
	names, err := v.ListNames(db)
	if err != nil || len(names) != 1 || names[0] != "provider_key:openai" {
		t.Fatalf("unexpected names: %v err=%v", names, err)
	}
	// Ciphertext must not contain plaintext
	var rawCt []byte
	if err := db.QueryRow(`SELECT ciphertext FROM vault_credentials WHERE name = 'provider_key:openai'`).Scan(&rawCt); err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(rawCt, secret) {
		t.Fatal("plaintext leaked in ciphertext")
	}
	del, err := v.Delete(db, "provider_key:openai")
	if err != nil || !del {
		t.Fatalf("expected delete true, got %v err=%v", del, err)
	}
}
