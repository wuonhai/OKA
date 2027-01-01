package vault

import (
	"crypto/rand"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
)

const MasterKeyFileName = ".oka_master.key"

// LoadOrCreateMasterKey loads a persistent 32-byte master key from
// <dataDir>/.oka_master.key (mode 0600), generating and writing it once if absent.
func LoadOrCreateMasterKey(dataDir string) ([]byte, error) {
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		return nil, err
	}
	p := filepath.Join(dataDir, MasterKeyFileName)
	if raw, err := os.ReadFile(p); err == nil {
		trimmed := strings.TrimSpace(string(raw))
		if decoded, derr := hex.DecodeString(trimmed); derr == nil && len(decoded) >= 32 {
			return decoded, nil
		}
		if len(raw) >= 32 {
			return raw, nil
		}
	}
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return nil, err
	}
	hexKey := hex.EncodeToString(buf)
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, []byte(hexKey+"\n"), 0o600); err != nil {
		return nil, err
	}
	if err := os.Rename(tmp, p); err != nil {
		_ = os.Remove(tmp)
		return nil, err
	}
	return buf, nil
}
