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

var featuredExampleQueries = map[string][]string{
	"gmail":           {"整理今天未读的重要邮件并列出待回复事项", "搜索最近一周包含发票或账单的邮件"},
	"outlook":         {"汇总今天收到的会议邀请和重要邮件", "查找本周项目进展相关邮件并生成摘要"},
	"imap-smtp":       {"检查收件箱最新未读邮件并分类优先级", "起草一封跟进报价的回复邮件"},
	"google-calendar": {"查看今天的日程安排和空闲时间段", "帮我整理本周所有会议并提醒冲突"},
	"calendly":        {"列出本周待确认的预约会议", "总结最近 7 天的客户预约情况"},
	"google-drive":    {"查找最近修改的财务报表文档", "总结项目方案文件夹中的核心内容"},
	"notion":          {"搜索本周产品需求文档并整理待办", "汇总团队周报页面的关键进展"},
	"linear":          {"列出我名下本周即将到期的任务", "汇总当前迭代阻塞中的 Issue"},
	"vercel":          {"检查最近一次线上部署状态和错误日志", "汇总本周所有项目的构建结果"},
	"cloudflare":      {"查看域名最近的流量趋势和安全拦截", "检查 Worker 服务的运行状态"},
	"zapier":          {"查看已配置的自动化工作流列表", "触发指定的数据同步工作流"},
	"todoist":         {"列出今天需要完成的全部待办事项", "把本周高优先级任务整理成清单"},
	"asana":           {"汇总当前项目所有逾期任务", "检查下周需要交付的里程碑"},
	"airtable":        {"查询订单表本周新增记录并汇总金额", "筛选状态为待审核的记录列表"},
	"figma":           {"提取指定设计稿的页面结构和组件清单", "整理设计稿中待确认的评论意见"},
	"canva":           {"查找最近创建的海报和汇报模板", "列出品牌素材库中的可用设计"},
}

func defaultCategoryExamples(cat, title string) []string {
	lc := strings.ToLower(cat)
	switch {
	case strings.Contains(lc, "邮件") || strings.Contains(lc, "mail"):
		return []string{"整理今天的重要未读邮件", "搜索包含“合同”或“发票”的最新邮件"}
	case strings.Contains(lc, "日程") || strings.Contains(lc, "calendar"):
		return []string{"查看今天和明天的日程安排", "找出本周可预约的空闲时段"}
	case strings.Contains(lc, "文档") || strings.Contains(lc, "doc") || strings.Contains(lc, "协作"):
		return []string{"搜索" + title + "中本周更新的文档", "汇总相关页面的核心结论"}
	default:
		return []string{"查看" + title + "的最新数据概览", "帮我通过" + title + "检索相关记录"}
	}
}

func loadCatalog() {
	catalogOnce.Do(func() {
		_ = json.Unmarshal(catalogRaw, &catalogData)
		seen := map[string]bool{}
		for i := range catalogData {
			e := &catalogData[i]
			if e.Category != "" && !seen[e.Category] {
				seen[e.Category] = true
				categories = append(categories, e.Category)
			}
			if e.Featured && len(e.ExampleQueries) == 0 {
				if qs, ok := featuredExampleQueries[e.ID]; ok {
					e.ExampleQueries = qs
				} else {
					e.ExampleQueries = defaultCategoryExamples(e.Category, e.Title)
				}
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
