// Package market lazily loads the embedded 368-entry connector market catalog
// via //go:embed + sync.Once and provides search, filtering, and one-click
// installation backed exclusively by the encrypted SQLite Vault.
package market

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"sync"

	"github.com/wuonhai/oka/internal/extensions"
	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
)

//go:embed data/catalog.json
var catalogRaw []byte

var (
	catalogOnce sync.Once
	catalogData []protocol.MarketConnectorEntry
	categories  []string
)

func loadCatalog() {
	catalogOnce.Do(func() {
		_ = json.Unmarshal(catalogRaw, &catalogData)
		seen := map[string]bool{}
		for _, e := range catalogData {
			if e.Category != "" && !seen[e.Category] {
				seen[e.Category] = true
				categories = append(categories, e.Category)
			}
		}
	})
}

func Catalog(t *store.Tenant, query, category string, featuredOnly, installedOnly bool) protocol.MarketCatalogResponse {
	loadCatalog()
	installedMap := map[string]protocol.ConnectorView{}
	for _, c := range extensions.ListConnectors(t) {
		installedMap[c.ID] = c
	}
	ql := strings.ToLower(strings.TrimSpace(query))
	cl := strings.TrimSpace(category)
	items := make([]protocol.MarketConnectorEntry, 0, len(catalogData))
	for _, base := range catalogData {
		e := base
		if inst, ok := installedMap[e.ID]; ok {
			e.Installed = true
			e.Connected = inst.Connected
		}
		if featuredOnly && !e.Featured {
			continue
		}
		if installedOnly && !e.Installed {
			continue
		}
		if cl != "" && e.Category != cl {
			continue
		}
		if ql != "" {
			hay := strings.ToLower(e.ID + " " + e.Title + " " + e.Description + " " + e.Category + " " + strings.Join(e.Aliases, " "))
			if !strings.Contains(hay, ql) {
				continue
			}
		}
		items = append(items, e)
	}
	return protocol.MarketCatalogResponse{
		Categories: slices.Clone(categories),
		Total:      len(items),
		Items:      items,
	}
}

func GetEntry(t *store.Tenant, id string) (*protocol.MarketConnectorEntry, bool) {
	loadCatalog()
	for _, base := range catalogData {
		if base.ID == id {
			e := base
			if inst, ok := extensions.GetConnector(t, id); ok {
				e.Installed = true
				e.Connected = inst.Connected
			}
			return &e, true
		}
	}
	return nil, false
}

func Install(t *store.Tenant, req protocol.MarketInstallRequest) (protocol.MarketInstallResponse, error) {
	entry, ok := GetEntry(t, strings.TrimSpace(req.ID))
	if !ok {
		return protocol.MarketInstallResponse{}, fmt.Errorf("market connector %q not found", req.ID)
	}
	var secretVal string
	for _, f := range entry.InstallFields {
		if f.FieldType == "secret" {
			if val := strings.TrimSpace(req.Fields[f.Key]); val != "" {
				secretVal = val
			}
		}
	}
	ep := entry.Endpoint
	if customEP := strings.TrimSpace(req.Fields["endpoint"]); customEP != "" {
		ep = &customEP
	}
	var apiKeyPtr *string
	if secretVal != "" {
		apiKeyPtr = &secretVal
	}
	reqAuth := entry.AuthFlow != protocol.AuthFlowNone
	view, err := extensions.SaveConnector(t, protocol.UpsertConnectorRequest{
		ID:             entry.ID,
		Title:          entry.Title,
		Description:    entry.Description,
		Transport:      entry.Transport,
		Endpoint:       ep,
		Command:        entry.Command,
		Args:           entry.Args,
		RequireAuth:    &reqAuth,
		Enabled:        req.Enabled,
		Aliases:        entry.Aliases,
		AllowedDomains: entry.AllowedDomains,
		AuthHeader:     entry.AuthHeader,
		AuthPrefix:     entry.AuthPrefix,
		APIKey:         apiKeyPtr,
		ReadPolicy:     req.ReadPolicy,
		WritePolicy:    req.WritePolicy,
	})
	if err != nil {
		return protocol.MarketInstallResponse{}, err
	}
	msg := fmt.Sprintf("已安装 %s", entry.Title)
	var nextAction *string
	if entry.AuthFlow == protocol.AuthFlowOauthRedirect && secretVal == "" {
		na := "authorize"
		nextAction = &na
		msg = fmt.Sprintf("已安装 %s，请完成授权并回填令牌", entry.Title)
	}
	return protocol.MarketInstallResponse{
		OK:         true,
		Connector:  view,
		AuthFlow:   entry.AuthFlow,
		NextAction: nextAction,
		AuthURL:    entry.AuthURL,
		Message:    msg,
	}, nil
}
