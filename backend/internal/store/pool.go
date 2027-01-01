package store

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/sync/singleflight"

	"github.com/wuonhai/oka/internal/governor"
	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/vault"
)

const (
	DefaultLocalWorkspaceID = "00000000000000000000000000000001"
	ServerModelsWorkspaceID = "00000000000000000000000000000000"
	ServerModelsDBFile      = "server_models.db"
	MainThreadID            = "main"

	MetaProviders       = "tenant_providers"
	MetaDeletedProvs    = "tenant_deleted_providers"
	MetaRouting         = "tenant_routing"
	MetaCompaction      = "tenant_compaction"
	MetaProfile         = "tenant_profile"
	MetaSandbox         = "tenant_sandbox"
	MetaTriage          = "tenant_triage"
	MetaGovernorPolicy  = "governor_policy"
	MetaDisabledSkills  = "tenant_disabled_skills"
	MetaDisabledConns   = "tenant_disabled_connectors"
	MetaChannelOverride = "tenant_channel_overrides"
	MetaChannelBindings = "channel_bindings"
	MetaChannelConfigs  = "channel_configs"
	MetaOwnerAccountID  = "owner_account_id"
	MetaEventSeq        = "event_seq"
	VaultProviderPrefix = "provider_key:"
)

type ServerModelState struct {
	Providers        []protocol.ModelProviderConfig
	ProviderKeys     map[string]string
	DeletedProviders []string
	Routing          protocol.ModelRoutingConfig
}

func (s ServerModelState) Clone() ServerModelState {
	provs := make([]protocol.ModelProviderConfig, len(s.Providers))
	for i, p := range s.Providers {
		cp := p
		cp.Models = slices.Clone(p.Models)
		provs[i] = cp
	}
	keys := make(map[string]string, len(s.ProviderKeys))
	for k, v := range s.ProviderKeys {
		keys[k] = v
	}
	return ServerModelState{
		Providers:        provs,
		ProviderKeys:     keys,
		DeletedProviders: slices.Clone(s.DeletedProviders),
		Routing:          s.Routing.Normalized(),
	}
}

func MergeModelState(
	startupProvs []protocol.ModelProviderConfig,
	startupKeys map[string]string,
	startupRouting protocol.ModelRoutingConfig,
	persistedProvs []protocol.ModelProviderConfig,
	deletedProvs []string,
	persistedRouting *protocol.ModelRoutingConfig,
	vaultedKeys map[string]string,
) ServerModelState {
	keys := make(map[string]string, len(startupKeys)+len(vaultedKeys))
	for k, v := range startupKeys {
		if !slices.Contains(deletedProvs, k) {
			keys[k] = v
		}
	}
	for k, v := range vaultedKeys {
		keys[k] = v
	}

	startupHasFaux := slices.ContainsFunc(startupProvs, func(p protocol.ModelProviderConfig) bool {
		return p.ID == "faux" || strings.EqualFold(p.API, "faux")
	})

	var provs []protocol.ModelProviderConfig
	for _, p := range startupProvs {
		if !slices.Contains(deletedProvs, p.ID) {
			cp := p
			cp.Models = slices.Clone(p.Models)
			provs = append(provs, cp)
		}
	}
	for _, saved := range persistedProvs {
		if !startupHasFaux && (saved.ID == "faux" || strings.EqualFold(saved.API, "faux")) {
			continue
		}
		idx := slices.IndexFunc(provs, func(p protocol.ModelProviderConfig) bool { return p.ID == saved.ID })
		if idx >= 0 {
			provs[idx] = saved
		} else {
			provs = append(provs, saved)
		}
	}
	for i := range provs {
		provs[i].HasKey = strings.EqualFold(provs[i].API, "faux") || strings.TrimSpace(keys[provs[i].ID]) != ""
	}

	routing := startupRouting.Normalized()
	if persistedRouting != nil && persistedRouting.Primary.ProviderID != "" {
		routing = persistedRouting.Normalized()
	}
	if !startupHasFaux {
		if routing.Primary.ProviderID == "faux" {
			routing.Primary = protocol.ModelRef{}
		}
		if routing.Planner != nil && routing.Planner.ProviderID == "faux" {
			routing.Planner = nil
		}
		if routing.Executor != nil && routing.Executor.ProviderID == "faux" {
			routing.Executor = nil
		}
		if routing.Primary.ProviderID == "" {
			for _, p := range provs {
				if p.Enabled && p.HasKey && p.ID != "faux" && len(p.Models) > 0 {
					routing.Primary = protocol.ModelRef{ProviderID: p.ID, ModelID: p.Models[0].ID}
					break
				}
			}
		}
		routing = routing.Normalized()
	}
	return ServerModelState{
		Providers:        provs,
		ProviderKeys:     keys,
		DeletedProviders: slices.Clone(deletedProvs),
		Routing:          routing,
	}
}

type Tenant struct {
	Slots       *governor.WorkerSlots
	WorkspaceID string
	Dir         string
	UploadsDir  string
	ArtDir      string
	SnapDir     string
	DB          *sql.DB // single-writer WAL connection (MaxOpenConns=1)
	ReadDB      *sql.DB // concurrent WAL reader pool (MaxOpenConns=4, query_only=1)
	Cipher      *vault.Cipher
	Ring        *EventRing

	mu         sync.RWMutex
	Providers  []protocol.ModelProviderConfig
	ProvKeys   map[string]string
	Routing    protocol.ModelRoutingConfig
	Compaction protocol.CompactionConfig
	Profile    protocol.UserProfile
	Sandbox    protocol.SandboxPolicy
	Triage     protocol.TriagePolicy
	AccountID  string

	lastActive atomic.Int64
	activeOps  atomic.Int64

	TurnEntryRev atomic.Uint64
	MemoryRev    atomic.Uint64
	SkillRev     atomic.Uint64
	ProfileRev   atomic.Uint64
}

func (t *Tenant) Touch(nowMs int64) { t.lastActive.Store(nowMs) }
func (t *Tenant) AddActiveOp(d int64) {
	t.activeOps.Add(d)
	t.Touch(NowMs())
}
func (t *Tenant) ActiveOps() int64  { return t.activeOps.Load() }
func (t *Tenant) LastActive() int64 { return t.lastActive.Load() }

func (t *Tenant) Reader() *sql.DB {
	if t.ReadDB != nil {
		return t.ReadDB
	}
	return t.DB
}

func (t *Tenant) SetAccountID(id string) {
	id = strings.TrimSpace(id)
	if id == "" {
		return
	}
	t.mu.Lock()
	prev := t.AccountID
	t.AccountID = id
	t.mu.Unlock()
	if prev != id && t.DB != nil {
		_ = SetMetaJSON(t.DB, MetaOwnerAccountID, id)
	}
}

func (t *Tenant) GetAccountID() string {
	t.mu.RLock()
	defer t.mu.RUnlock()
	return t.AccountID
}

func (t *Tenant) SnapshotModelState() ServerModelState {
	t.mu.RLock()
	defer t.mu.RUnlock()
	return ServerModelState{
		Providers:    slices.Clone(t.Providers),
		ProviderKeys: cloneStringMap(t.ProvKeys),
		Routing:      t.Routing.Normalized(),
	}
}

func (t *Tenant) ApplyModelState(s ServerModelState) {
	t.mu.Lock()
	t.Providers = slices.Clone(s.Providers)
	t.ProvKeys = cloneStringMap(s.ProviderKeys)
	t.Routing = s.Routing.Normalized()
	t.mu.Unlock()
}

func (t *Tenant) GetProfile() protocol.UserProfile {
	t.mu.RLock()
	defer t.mu.RUnlock()
	return t.Profile
}

func (t *Tenant) GetSandbox() protocol.SandboxPolicy {
	t.mu.RLock()
	defer t.mu.RUnlock()
	return t.Sandbox
}

func (t *Tenant) GetTriage() protocol.TriagePolicy {
	t.mu.RLock()
	defer t.mu.RUnlock()
	return t.Triage
}

func (t *Tenant) GetCompaction() protocol.CompactionConfig {
	t.mu.RLock()
	defer t.mu.RUnlock()
	return t.Compaction
}

func (t *Tenant) Close() error {
	var firstErr error
	if t.ReadDB != nil {
		if err := t.ReadDB.Close(); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	if t.DB != nil {
		if err := t.DB.Close(); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

type Pool struct {
	ServerMode     protocol.ServerMode
	DataRoot       string
	VaultKey       [32]byte
	Hub            *EventRingHub
	modelMu        sync.RWMutex
	modelWriteMu   sync.Mutex
	serverModels   ServerModelState
	serverModelsDB *sql.DB
	serverCipher   *vault.Cipher

	sf      singleflight.Group
	mu      sync.RWMutex
	tenants map[string]*Tenant
	onEvict func(wsID string)

	schedMu     sync.Mutex
	schedWakeup map[string]int64 // wsID -> earliest active next_run_at (ms)
}

func NewPool(
	mode protocol.ServerMode,
	dataRoot string,
	vaultKey [32]byte,
	startupProvs []protocol.ModelProviderConfig,
	startupKeys map[string]string,
	startupRouting protocol.ModelRoutingConfig,
) (*Pool, error) {
	if err := os.MkdirAll(dataRoot, 0o755); err != nil {
		return nil, err
	}
	var (
		state     ServerModelState
		srvDB     *sql.DB
		srvCipher *vault.Cipher
	)
	if mode == protocol.ServerModeServer {
		var err error
		state, srvDB, srvCipher, err = loadServerModels(dataRoot, vaultKey, startupProvs, startupKeys, startupRouting)
		if err != nil {
			return nil, fmt.Errorf("load server_models.db: %w", err)
		}
	} else {
		state = MergeModelState(startupProvs, startupKeys, startupRouting, nil, nil, nil, nil)
	}
	return &Pool{
		ServerMode:     mode,
		DataRoot:       dataRoot,
		VaultKey:       vaultKey,
		Hub:            NewEventRingHub(),
		serverModels:   state,
		serverModelsDB: srvDB,
		serverCipher:   srvCipher,
		tenants:        make(map[string]*Tenant),
		schedWakeup:    make(map[string]int64),
	}, nil
}

func (p *Pool) CurrentServerModels() ServerModelState {
	p.modelMu.RLock()
	defer p.modelMu.RUnlock()
	return p.serverModels.Clone()
}

func (p *Pool) Open(wsID string) (*Tenant, error) {
	wsID = sanitizeWS(wsID)
	p.mu.RLock()
	if t, ok := p.tenants[wsID]; ok {
		p.mu.RUnlock()
		t.Touch(NowMs())
		return t, nil
	}
	p.mu.RUnlock()

	v, err, _ := p.sf.Do(wsID, func() (any, error) {
		p.mu.RLock()
		if t, ok := p.tenants[wsID]; ok {
			p.mu.RUnlock()
			t.Touch(NowMs())
			return t, nil
		}
		p.mu.RUnlock()

		t, err := p.openTenantFromDisk(wsID)
		if err != nil {
			return nil, err
		}
		p.mu.Lock()
		p.tenants[wsID] = t
		p.mu.Unlock()
		return t, nil
	})
	if err != nil {
		return nil, err
	}
	return v.(*Tenant), nil
}

// Acquire opens (if needed) and pins a tenant with an activeOps ref-count so
// EvictIdle cannot close its DB handles while a request or SSE stream is active.
func (p *Pool) Acquire(wsID string) (*Tenant, func(), error) {
	wsID = sanitizeWS(wsID)
	for {
		p.mu.RLock()
		if t, ok := p.tenants[wsID]; ok {
			t.AddActiveOp(1)
			p.mu.RUnlock()
			var once sync.Once
			return t, func() { once.Do(func() { t.AddActiveOp(-1) }) }, nil
		}
		p.mu.RUnlock()

		_, err, _ := p.sf.Do(wsID, func() (any, error) {
			p.mu.RLock()
			if _, ok := p.tenants[wsID]; ok {
				p.mu.RUnlock()
				return nil, nil
			}
			p.mu.RUnlock()

			t, err := p.openTenantFromDisk(wsID)
			if err != nil {
				return nil, err
			}
			p.mu.Lock()
			if _, exists := p.tenants[wsID]; exists {
				p.mu.Unlock()
				_ = t.Close()
				return nil, nil
			}
			p.tenants[wsID] = t
			p.mu.Unlock()
			return t, nil
		})
		if err != nil {
			return nil, nil, err
		}
	}
}

func (p *Pool) openTenantFromDisk(wsID string) (*Tenant, error) {
	dir := filepath.Join(p.DataRoot, "ws_"+wsID)
	upDir := filepath.Join(p.DataRoot, "uploads_"+wsID)
	artDir := filepath.Join(p.DataRoot, "artifacts_"+wsID)
	snapDir := filepath.Join(p.DataRoot, "snaps_"+wsID)
	for _, d := range []string{dir, upDir, artDir, snapDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			return nil, err
		}
	}
	dbPath := filepath.Join(p.DataRoot, wsID+".sqlite")
	db, err := OpenSQLite(dbPath)
	if err != nil {
		return nil, err
	}
	readDB, err := OpenSQLiteReadOnly(dbPath)
	if err != nil {
		_ = db.Close()
		return nil, err
	}
	cipher, err := vault.NewCipher(p.VaultKey, wsID)
	if err != nil {
		_ = readDB.Close()
		_ = db.Close()
		return nil, err
	}

	// Ensure default main thread exists
	now := NowMs()
	_, _ = db.Exec(
		`INSERT OR IGNORE INTO threads (id, title, pinned, archived, updated_at) VALUES (?, ?, 0, 0, ?)`,
		MainThreadID, "主聊天", now,
	)

	srvModels := p.CurrentServerModels()
	var provs []protocol.ModelProviderConfig
	var keys map[string]string
	var routing protocol.ModelRoutingConfig
	if p.ServerMode == protocol.ServerModeServer {
		// Server mode ALWAYS uses unified server-wide model config
		provs = srvModels.Providers
		keys = srvModels.ProviderKeys
		routing = srvModels.Routing
	} else {
		var savedProvs []protocol.ModelProviderConfig
		var deleted []string
		var savedRouting protocol.ModelRoutingConfig
		var hasRouting bool
		_, _ = GetMetaJSON(db, MetaProviders, &savedProvs)
		_, _ = GetMetaJSON(db, MetaDeletedProvs, &deleted)
		hasRouting, _ = GetMetaJSON(db, MetaRouting, &savedRouting)
		var rp *protocol.ModelRoutingConfig
		if hasRouting {
			rp = &savedRouting
		}
		vaultKeys := readVaultProviderKeys(db, cipher)
		merged := MergeModelState(srvModels.Providers, srvModels.ProviderKeys, srvModels.Routing, savedProvs, deleted, rp, vaultKeys)
		provs = merged.Providers
		keys = merged.ProviderKeys
		routing = merged.Routing
	}

	comp := protocol.CompactionConfig{AutoCompactPercent: 80, KeepRecentTurns: 8}
	_, _ = GetMetaJSON(db, MetaCompaction, &comp)
	profile := protocol.UserProfile{UserName: "你", AssistantName: "oka", CommunicationStyle: "concise", OnboardingCompleted: true}
	_, _ = GetMetaJSON(db, MetaProfile, &profile)
	sandbox := protocol.DefaultSandboxPolicy()
	_, _ = GetMetaJSON(db, MetaSandbox, &sandbox)
	triage := protocol.DefaultTriagePolicy()
	_, _ = GetMetaJSON(db, MetaTriage, &triage)

	// Restore last event seq and owning account ID so SSE seq & schedule quota survive restarts
	var lastSeq uint64
	_, _ = GetMetaJSON(db, MetaEventSeq, &lastSeq)
	var ownerAccID string
	_, _ = GetMetaJSON(db, MetaOwnerAccountID, &ownerAccID)
	ring := p.Hub.GetOrCreate(wsID, lastSeq)

	policy := governor.DefaultPolicy()
	_, _ = GetMetaJSON(db, MetaGovernorPolicy, &policy)
	t := &Tenant{
		Slots:       governor.NewWorkerSlots(policy.MaxConcurrentTickets),
		WorkspaceID: wsID,
		Dir:         dir,
		UploadsDir:  upDir,
		ArtDir:      artDir,
		SnapDir:     snapDir,
		DB:          db,
		ReadDB:      readDB,
		Cipher:      cipher,
		Ring:        ring,
		Providers:   provs,
		ProvKeys:    keys,
		Routing:     routing,
		Compaction:  comp,
		Profile:     profile,
		Sandbox:     sandbox,
		Triage:      triage,
		AccountID:   ownerAccID,
	}
	t.Touch(now)
	return t, nil
}

func (p *Pool) LoadedTenants() []*Tenant {
	p.mu.RLock()
	defer p.mu.RUnlock()
	out := make([]*Tenant, 0, len(p.tenants))
	for _, t := range p.tenants {
		out = append(out, t)
	}
	return out
}

func (p *Pool) LoadedCount() int {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return len(p.tenants)
}

func (p *Pool) GetLoaded(wsID string) *Tenant {
	wsID = sanitizeWS(wsID)
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.tenants[wsID]
}

func (p *Pool) HasWorkspaceDB(wsID string) bool {
	wsID = sanitizeWS(wsID)
	_, err := os.Stat(filepath.Join(p.DataRoot, wsID+".sqlite"))
	return err == nil
}

// SetScheduleWakeup records the earliest pending schedule timestamp for wsID
// (0 clears it) so AlwaysOn ticks can wake evicted tenants via Pool.Acquire.
func (p *Pool) SetScheduleWakeup(wsID string, nextRunAtMs int64) {
	wsID = sanitizeWS(wsID)
	p.schedMu.Lock()
	if nextRunAtMs <= 0 {
		delete(p.schedWakeup, wsID)
	} else {
		p.schedWakeup[wsID] = nextRunAtMs
	}
	p.schedMu.Unlock()
}

// RefreshTenantScheduleWakeup recomputes wsID's earliest active schedule timestamp.
func (p *Pool) RefreshTenantScheduleWakeup(t *Tenant) {
	if t == nil || t.DB == nil {
		return
	}
	var next sql.NullInt64
	_ = t.Reader().QueryRow(`SELECT MIN(next_run_at) FROM schedules WHERE status = 'active' AND next_run_at IS NOT NULL`).Scan(&next)
	if next.Valid {
		p.SetScheduleWakeup(t.WorkspaceID, next.Int64)
	} else {
		p.SetScheduleWakeup(t.WorkspaceID, 0)
	}
}

// ListWorkspaceIDs returns all workspace IDs that have a .sqlite file in DataRoot.
func (p *Pool) ListWorkspaceIDs() []string {
	entries, err := os.ReadDir(p.DataRoot)
	if err != nil {
		return nil
	}
	var out []string
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		name := e.Name()
		if !strings.HasSuffix(name, ".sqlite") || name == "accounts.sqlite" || name == ServerModelsDBFile {
			continue
		}
		out = append(out, strings.TrimSuffix(name, ".sqlite"))
	}
	return out
}

// HydrateScheduleWakeups scans existing workspace SQLite files on startup using
// short-lived read-only handles to rebuild the in-memory AlwaysOn wakeup index
// without keeping idle tenants loaded in RAM.
func (p *Pool) HydrateScheduleWakeups() int {
	entries, err := os.ReadDir(p.DataRoot)
	if err != nil {
		return 0
	}
	hydrated := 0
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		name := e.Name()
		if !strings.HasSuffix(name, ".sqlite") {
			continue
		}
		if name == "accounts.sqlite" || name == ServerModelsDBFile {
			continue
		}
		wsID := strings.TrimSuffix(name, ".sqlite")
		fullPath := filepath.Join(p.DataRoot, name)
		ro, err := OpenSQLiteReadOnly(fullPath)
		if err != nil {
			continue
		}
		var next sql.NullInt64
		qerr := ro.QueryRow(`SELECT MIN(next_run_at) FROM schedules WHERE status = 'active' AND next_run_at IS NOT NULL`).Scan(&next)
		_ = ro.Close()
		if qerr == nil && next.Valid && next.Int64 > 0 {
			p.SetScheduleWakeup(wsID, next.Int64)
			hydrated++
		}
	}
	return hydrated
}

// DueScheduleWorkspaces returns all loaded or evicted workspace IDs with schedules due <= nowMs.
func (p *Pool) DueScheduleWorkspaces(nowMs int64) []string {
	seen := map[string]bool{}
	var out []string
	p.schedMu.Lock()
	for ws, ts := range p.schedWakeup {
		if ts > 0 && ts <= nowMs && !seen[ws] {
			seen[ws] = true
			out = append(out, ws)
		}
	}
	p.schedMu.Unlock()
	p.mu.RLock()
	for ws := range p.tenants {
		if !seen[ws] {
			seen[ws] = true
			out = append(out, ws)
		}
	}
	p.mu.RUnlock()
	return out
}

func (p *Pool) EvictIdle(nowMs, idleTTLMs int64) int {
	p.mu.Lock()
	var evicted []*Tenant
	for id, t := range p.tenants {
		if t.ActiveOps() == 0 && (t.Ring == nil || t.Ring.SubscriberCount() == 0) && nowMs-t.LastActive() >= idleTTLMs {
			evicted = append(evicted, t)
			delete(p.tenants, id)
		}
	}
	p.mu.Unlock()
	for _, t := range evicted {
		p.RefreshTenantScheduleWakeup(t)
		p.Hub.RemoveIfNoSubscribers(t.WorkspaceID)
		_ = t.Close()
		if p.onEvict != nil {
			p.onEvict(t.WorkspaceID)
		}
	}
	return len(evicted)
}

func (p *Pool) TotalActiveOps() int64 {
	p.mu.RLock()
	defer p.mu.RUnlock()
	var total int64
	for _, t := range p.tenants {
		total += t.ActiveOps()
	}
	return total
}

func (p *Pool) WaitActiveOps(timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if p.TotalActiveOps() == 0 {
			return true
		}
		time.Sleep(25 * time.Millisecond)
	}
	return p.TotalActiveOps() == 0
}

func (p *Pool) CloseAll() {
	p.mu.Lock()
	all := make([]*Tenant, 0, len(p.tenants))
	for _, t := range p.tenants {
		all = append(all, t)
	}
	clear(p.tenants)
	p.mu.Unlock()
	for _, t := range all {
		_ = t.Close()
	}
	p.modelWriteMu.Lock()
	if p.serverModelsDB != nil {
		_ = p.serverModelsDB.Close()
		p.serverModelsDB = nil
	}
	p.modelWriteMu.Unlock()
}

// ---------- Model Center CRUD (server_models.db in Server mode, tenant DB in Local BYOK) ----------

func (p *Pool) UpsertProvider(t *Tenant, req protocol.UpsertProviderRequest) (protocol.ModelProviderConfig, error) {
	id := strings.TrimSpace(req.ID)
	if id == "" || len(id) > 64 {
		return protocol.ModelProviderConfig{}, fmt.Errorf("invalid provider id")
	}
	api := strings.TrimSpace(req.API)
	if api == "" {
		return protocol.ModelProviderConfig{}, fmt.Errorf("provider api must not be empty")
	}
	baseURL := strings.TrimSpace(req.BaseURL)
	if !strings.EqualFold(api, "faux") && baseURL == "" {
		return protocol.ModelProviderConfig{}, fmt.Errorf("baseUrl must not be empty")
	}
	name := strings.TrimSpace(req.Name)
	if name == "" {
		name = id
	}
	enabled := true
	if req.Enabled != nil {
		enabled = *req.Enabled
	}
	newKey := ""
	if req.APIKey != nil {
		newKey = strings.TrimSpace(*req.APIKey)
	}

	if p.ServerMode == protocol.ServerModeServer {
		p.modelWriteMu.Lock()
		defer p.modelWriteMu.Unlock()
		next := p.CurrentServerModels()
		models := req.Models
		if len(models) == 0 {
			for _, ex := range next.Providers {
				if ex.ID == id {
					models = slices.Clone(ex.Models)
					break
				}
			}
		}
		hasKey := strings.EqualFold(api, "faux") || newKey != "" || strings.TrimSpace(next.ProviderKeys[id]) != ""
		entry := protocol.ModelProviderConfig{ID: id, Name: name, API: api, BaseURL: baseURL, HasKey: hasKey, Enabled: enabled, Models: models}
		upsertIntoSlice(&next.Providers, entry)
		next.DeletedProviders = slices.DeleteFunc(next.DeletedProviders, func(d string) bool { return d == id })
		if newKey != "" {
			next.ProviderKeys[id] = newKey
		}
		if err := p.persistServerModelsLocked(next, id, newKey, ""); err != nil {
			return protocol.ModelProviderConfig{}, err
		}
		p.modelMu.Lock()
		p.serverModels = next.Clone()
		p.modelMu.Unlock()
		p.propagateServerModels(next)
		return entry, nil
	}

	// Local BYOK mode: hold write lock across DB write + in-memory state swap
	t.mu.Lock()
	defer t.mu.Unlock()
	models := req.Models
	if len(models) == 0 {
		for _, ex := range t.Providers {
			if ex.ID == id {
				models = slices.Clone(ex.Models)
				break
			}
		}
	}
	hasKey := strings.EqualFold(api, "faux") || newKey != "" || strings.TrimSpace(t.ProvKeys[id]) != ""
	entry := protocol.ModelProviderConfig{ID: id, Name: name, API: api, BaseURL: baseURL, HasKey: hasKey, Enabled: enabled, Models: models}
	nextProvs := slices.Clone(t.Providers)
	upsertIntoSlice(&nextProvs, entry)

	if err := persistTenantModels(t, nextProvs, id, newKey, ""); err != nil {
		return protocol.ModelProviderConfig{}, err
	}
	t.Providers = nextProvs
	if newKey != "" {
		t.ProvKeys[id] = newKey
	}
	return entry, nil
}

func (p *Pool) DeleteProvider(t *Tenant, id string) (bool, error) {
	id = strings.TrimSpace(id)
	if p.ServerMode == protocol.ServerModeServer {
		p.modelWriteMu.Lock()
		defer p.modelWriteMu.Unlock()
		next := p.CurrentServerModels()
		before := len(next.Providers)
		next.Providers = slices.DeleteFunc(next.Providers, func(pr protocol.ModelProviderConfig) bool { return pr.ID == id })
		if len(next.Providers) == before {
			return false, nil
		}
		delete(next.ProviderKeys, id)
		if !slices.Contains(next.DeletedProviders, id) {
			next.DeletedProviders = append(next.DeletedProviders, id)
		}
		if err := p.persistServerModelsLocked(next, "", "", id); err != nil {
			return false, err
		}
		p.modelMu.Lock()
		p.serverModels = next.Clone()
		p.modelMu.Unlock()
		p.propagateServerModels(next)
		return true, nil
	}

	t.mu.Lock()
	defer t.mu.Unlock()
	nextProvs := slices.Clone(t.Providers)
	before := len(nextProvs)
	nextProvs = slices.DeleteFunc(nextProvs, func(pr protocol.ModelProviderConfig) bool { return pr.ID == id })
	if len(nextProvs) == before {
		return false, nil
	}
	if err := persistTenantModels(t, nextProvs, "", "", id); err != nil {
		return false, err
	}
	t.Providers = nextProvs
	delete(t.ProvKeys, id)
	return true, nil
}

func (p *Pool) UpdateRouting(t *Tenant, cfg protocol.ModelRoutingConfig) (protocol.ModelRoutingConfig, error) {
	cfg = cfg.Normalized()
	if p.ServerMode == protocol.ServerModeServer {
		p.modelWriteMu.Lock()
		defer p.modelWriteMu.Unlock()
		next := p.CurrentServerModels()
		next.Routing = cfg
		if err := p.persistServerModelsLocked(next, "", "", ""); err != nil {
			return protocol.ModelRoutingConfig{}, err
		}
		p.modelMu.Lock()
		p.serverModels = next.Clone()
		p.modelMu.Unlock()
		p.propagateServerModels(next)
		return cfg, nil
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if err := SetMetaJSON(t.DB, MetaRouting, cfg); err != nil {
		return protocol.ModelRoutingConfig{}, err
	}
	t.Routing = cfg
	return cfg, nil
}

func (p *Pool) propagateServerModels(next ServerModelState) {
	for _, t := range p.LoadedTenants() {
		t.ApplyModelState(next)
	}
}

func (t *Tenant) UpdateCompaction(cfg protocol.CompactionConfig) error {
	if err := SetMetaJSON(t.DB, MetaCompaction, cfg); err != nil {
		return err
	}
	t.mu.Lock()
	t.Compaction = cfg
	t.mu.Unlock()
	return nil
}

func (t *Tenant) UpdateProfile(req protocol.UpdateProfileRequest) (protocol.UserProfile, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	cur := t.Profile
	if req.UserName != nil {
		cur.UserName = strings.TrimSpace(*req.UserName)
	}
	if req.AssistantName != nil && strings.TrimSpace(*req.AssistantName) != "" {
		cur.AssistantName = strings.TrimSpace(*req.AssistantName)
	}
	if req.CommunicationStyle != nil && strings.TrimSpace(*req.CommunicationStyle) != "" {
		cur.CommunicationStyle = strings.TrimSpace(*req.CommunicationStyle)
	}
	if req.OnboardingCompleted != nil {
		cur.OnboardingCompleted = *req.OnboardingCompleted
	}
	if err := SetMetaJSON(t.DB, MetaProfile, cur); err != nil {
		return cur, err
	}
	t.Profile = cur
	t.ProfileRev.Add(1)
	return cur, nil
}

func (t *Tenant) UpdateSandbox(pol protocol.SandboxPolicy) error {
	if pol.ApprovalMode == "" {
		pol.ApprovalMode = "ask_unsafe"
	}
	if err := SetMetaJSON(t.DB, MetaSandbox, pol); err != nil {
		return err
	}
	t.mu.Lock()
	t.Sandbox = pol
	t.mu.Unlock()
	return nil
}

func (t *Tenant) UpdateTriage(pol protocol.TriagePolicy) error {
	if err := SetMetaJSON(t.DB, MetaTriage, pol); err != nil {
		return err
	}
	t.mu.Lock()
	t.Triage = pol
	t.mu.Unlock()
	return nil
}

func loadServerModels(
	dataRoot string,
	vaultKey [32]byte,
	startupProvs []protocol.ModelProviderConfig,
	startupKeys map[string]string,
	startupRouting protocol.ModelRoutingConfig,
) (ServerModelState, *sql.DB, *vault.Cipher, error) {
	path := filepath.Join(dataRoot, ServerModelsDBFile)
	if _, err := os.Stat(path); err != nil {
		if os.IsNotExist(err) {
			return MergeModelState(startupProvs, startupKeys, startupRouting, nil, nil, nil, nil), nil, nil, nil
		}
		return ServerModelState{}, nil, nil, err
	}
	db, err := OpenSQLite(path)
	if err != nil {
		return ServerModelState{}, nil, nil, err
	}
	cipher, err := vault.NewCipher(vaultKey, ServerModelsWorkspaceID)
	if err != nil {
		_ = db.Close()
		return ServerModelState{}, nil, nil, err
	}
	var savedProvs []protocol.ModelProviderConfig
	var deleted []string
	var savedRouting protocol.ModelRoutingConfig
	_, _ = GetMetaJSON(db, MetaProviders, &savedProvs)
	_, _ = GetMetaJSON(db, MetaDeletedProvs, &deleted)
	hasRouting, _ := GetMetaJSON(db, MetaRouting, &savedRouting)
	var rp *protocol.ModelRoutingConfig
	if hasRouting {
		rp = &savedRouting
	}
	vaultKeys := readVaultProviderKeys(db, cipher)
	return MergeModelState(startupProvs, startupKeys, startupRouting, savedProvs, deleted, rp, vaultKeys), db, cipher, nil
}

func (p *Pool) persistServerModelsLocked(state ServerModelState, putID, putKey, delID string) error {
	if p.serverModelsDB == nil {
		path := filepath.Join(p.DataRoot, ServerModelsDBFile)
		db, err := OpenSQLite(path)
		if err != nil {
			return err
		}
		cipher, err := vault.NewCipher(p.VaultKey, ServerModelsWorkspaceID)
		if err != nil {
			_ = db.Close()
			return err
		}
		p.serverModelsDB = db
		p.serverCipher = cipher
	}
	return writeModelTx(p.serverModelsDB, p.serverCipher, state.Providers, state.DeletedProviders, &state.Routing, putID, putKey, delID)
}

func persistTenantModels(t *Tenant, provs []protocol.ModelProviderConfig, putID, putKey, delID string) error {
	var deleted []string
	_, _ = GetMetaJSON(t.DB, MetaDeletedProvs, &deleted)
	if delID != "" && !slices.Contains(deleted, delID) {
		deleted = append(deleted, delID)
	}
	if putID != "" {
		deleted = slices.DeleteFunc(deleted, func(d string) bool { return d == putID })
	}
	return writeModelTx(t.DB, t.Cipher, provs, deleted, nil, putID, putKey, delID)
}

func writeModelTx(
	db *sql.DB,
	cipher *vault.Cipher,
	provs []protocol.ModelProviderConfig,
	deleted []string,
	routing *protocol.ModelRoutingConfig,
	putID, putKey, delID string,
) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	var v vault.SQLiteVault
	if putID != "" && putKey != "" {
		if err := v.PutTx(tx, cipher, VaultProviderPrefix+putID, []byte(putKey), NowMs()); err != nil {
			return err
		}
	}
	if delID != "" {
		_, _ = v.DeleteTx(tx, VaultProviderPrefix+delID)
	}
	if err := SetMetaJSONTx(tx, MetaProviders, provs); err != nil {
		return err
	}
	if err := SetMetaJSONTx(tx, MetaDeletedProvs, deleted); err != nil {
		return err
	}
	if routing != nil {
		if err := SetMetaJSONTx(tx, MetaRouting, routing); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func readVaultProviderKeys(db *sql.DB, cipher *vault.Cipher) map[string]string {
	out := make(map[string]string)
	var v vault.SQLiteVault
	names, err := v.ListNames(db)
	if err != nil {
		return out
	}
	for _, nm := range names {
		if pid, ok := strings.CutPrefix(nm, VaultProviderPrefix); ok {
			if pt, found, err := v.Get(db, cipher, nm); err == nil && found {
				out[pid] = string(pt)
			}
		}
	}
	return out
}

func upsertIntoSlice(dst *[]protocol.ModelProviderConfig, entry protocol.ModelProviderConfig) {
	for i := range *dst {
		if (*dst)[i].ID == entry.ID {
			(*dst)[i] = entry
			return
		}
	}
	*dst = append(*dst, entry)
}

func cloneStringMap(m map[string]string) map[string]string {
	out := make(map[string]string, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}

func sanitizeWS(raw string) string {
	var b strings.Builder
	for _, r := range strings.TrimSpace(raw) {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		}
	}
	if b.Len() == 0 {
		return DefaultLocalWorkspaceID
	}
	return b.String()
}

// RecordDailyUsage accumulates DSH 4-bucket tokens and micro-USD cost for a workspace day.
func (t *Tenant) RecordDailyUsage(day string, inTok, outTok, cacheRead, cacheWrite, costMicros uint64) error {
	_, err := t.DB.Exec(
		`INSERT INTO usage_daily (day, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd_micros)
		 VALUES (?, ?, ?, ?, ?, ?)
		 ON CONFLICT(day) DO UPDATE SET
		   input_tokens = input_tokens + excluded.input_tokens,
		   output_tokens = output_tokens + excluded.output_tokens,
		   cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
		   cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
		   cost_usd_micros = cost_usd_micros + excluded.cost_usd_micros`,
		day, inTok, outTok, cacheRead, cacheWrite, costMicros,
	)
	return err
}

func (t *Tenant) GetUsageReport() (protocol.UsageReport, error) {
	rows, err := t.DB.Query(
		`SELECT day, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd_micros
		 FROM usage_daily ORDER BY day ASC`,
	)
	if err != nil {
		return protocol.UsageReport{}, err
	}
	defer rows.Close()
	rep := protocol.UsageReport{Daily: []protocol.UsageDayPoint{}}
	for rows.Next() {
		var pt protocol.UsageDayPoint
		var micros uint64
		if err := rows.Scan(&pt.Day, &pt.InputTokens, &pt.OutputTokens, &pt.CacheReadTokens, &pt.CacheWriteTokens, &micros); err != nil {
			return rep, err
		}
		pt.CostUSD = float64(micros) / 1_000_000.0
		rep.TotalInputTokens += pt.InputTokens
		rep.TotalOutputTokens += pt.OutputTokens
		rep.TotalCacheReadTokens += pt.CacheReadTokens
		rep.TotalCacheWriteTokens += pt.CacheWriteTokens
		rep.TotalCostUSD += pt.CostUSD
		rep.Daily = append(rep.Daily, pt)
	}
	return rep, rows.Err()
}

// Helper for quick JSON marshal errors
func MustMarshalJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}
