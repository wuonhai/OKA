// Package protocol defines all JSON DTOs and snake_case enums shared across
// the OKA v2 Go backend and React/Vite/Tailwind Web frontend.
//
// Strictly matches docs/v2-go-web-contract.md (v2 removals applied:
// no RemoteStatusView, no E2EE remote / speech capabilities, no isMock).
package protocol

type ServerMode string

const (
	ServerModeServer ServerMode = "server"
	ServerModeLocal  ServerMode = "local"
)

type AccountRole string

const (
	RoleUser  AccountRole = "user"
	RoleAdmin AccountRole = "admin"
	RoleOwner AccountRole = "owner"
)

func (r AccountRole) Rank() int {
	switch r {
	case RoleOwner:
		return 3
	case RoleAdmin:
		return 2
	case RoleUser:
		return 1
	default:
		return 0
	}
}

func ParseAccountRole(s string) (AccountRole, bool) {
	switch s {
	case "owner", "OWNER", "Owner":
		return RoleOwner, true
	case "admin", "ADMIN", "Admin":
		return RoleAdmin, true
	case "user", "USER", "User", "general":
		return RoleUser, true
	default:
		return "", false
	}
}

type AuthMode string

const (
	AuthModeLocalByok     AuthMode = "local_byok"
	AuthModeAccountHosted AuthMode = "account_hosted"
)

type AccountQuotaView struct {
	TokenLimit           *uint64 `json:"tokenLimit,omitempty"`
	TokenUsed            uint64  `json:"tokenUsed"`
	TokenRemaining       *uint64 `json:"tokenRemaining,omitempty"`
	Unlimited            bool    `json:"unlimited"`
	BudgetUSDMicros      *uint64 `json:"budgetUsdMicros,omitempty"`
	SpentUSDMicros       uint64  `json:"spentUsdMicros"`
	RemainingUSDMicros   *uint64 `json:"remainingUsdMicros,omitempty"`
	RemainingPercent     uint8   `json:"remainingPercent"`
	BillingMonth         string  `json:"billingMonth,omitempty"`
	InputTokensUsed      uint64  `json:"inputTokensUsed"`
	OutputTokensUsed     uint64  `json:"outputTokensUsed"`
	CacheReadTokensUsed  uint64  `json:"cacheReadTokensUsed"`
	CacheWriteTokensUsed uint64  `json:"cacheWriteTokensUsed"`
}

type AccountView struct {
	ID          string           `json:"id"`
	Username    string           `json:"username"`
	Role        AccountRole      `json:"role"`
	Enabled     bool             `json:"enabled"`
	WorkspaceID string           `json:"workspaceId"`
	Quota       AccountQuotaView `json:"quota"`
	CreatedAt   int64            `json:"createdAt"`
	UpdatedAt   int64            `json:"updatedAt"`
	LastLoginAt *int64           `json:"lastLoginAt,omitempty"`
}

type CreateAccountRequest struct {
	Username        string       `json:"username"`
	Password        string       `json:"password"`
	Role            *AccountRole `json:"role,omitempty"`
	Enabled         *bool        `json:"enabled,omitempty"`
	TokenLimit      *uint64      `json:"tokenLimit,omitempty"`
	BudgetUSDMicros *uint64      `json:"budgetUsdMicros,omitempty"`
	BudgetUSD       *float64     `json:"budgetUsd,omitempty"`
	Unlimited       *bool        `json:"unlimited,omitempty"`
	WorkspaceID     *string      `json:"workspaceId,omitempty"`
}

type UpdateAccountRequest struct {
	Enabled         *bool        `json:"enabled,omitempty"`
	Role            *AccountRole `json:"role,omitempty"`
	TokenLimit      *uint64      `json:"tokenLimit,omitempty"`
	BudgetUSDMicros *uint64      `json:"budgetUsdMicros,omitempty"`
	BudgetUSD       *float64     `json:"budgetUsd,omitempty"`
	Unlimited       *bool        `json:"unlimited,omitempty"`
}

type ResetPasswordRequest struct {
	Password string `json:"password"`
}

type LoginRequest struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

type RegisterRequest struct {
	Username   string  `json:"username"`
	Password   string  `json:"password"`
	InviteCode *string `json:"inviteCode,omitempty"`
}

type LoginResponse struct {
	Token             string            `json:"token"`
	Username          string            `json:"username"`
	Role              string            `json:"role"`
	AccountID         *string           `json:"accountId,omitempty"`
	WorkspaceID       *string           `json:"workspaceId,omitempty"`
	ExpiresAtMs       *int64            `json:"expiresAtMs,omitempty"`
	Quota             *AccountQuotaView `json:"quota,omitempty"`
	ModelConfigLocked bool              `json:"modelConfigLocked,omitempty"`
}

type AuthMeResponse struct {
	Authenticated     bool              `json:"authenticated"`
	AccountID         *string           `json:"accountId,omitempty"`
	Username          *string           `json:"username,omitempty"`
	Role              *AccountRole      `json:"role,omitempty"`
	WorkspaceID       string            `json:"workspaceId"`
	AuthMode          AuthMode          `json:"authMode"`
	ModelConfigLocked bool              `json:"modelConfigLocked"`
	Quota             *AccountQuotaView `json:"quota,omitempty"`
	ExpiresAtMs       *int64            `json:"expiresAtMs,omitempty"`
}

type ServerCapabilities struct {
	MultiUser      bool `json:"multiUser"`
	LocalCua       bool `json:"localCua"`
	LocalFsWatcher bool `json:"localFsWatcher"`
}

type UserProfile struct {
	UserName            string `json:"userName"`
	AssistantName       string `json:"assistantName"`
	CommunicationStyle  string `json:"communicationStyle"`
	OnboardingCompleted bool   `json:"onboardingCompleted"`
}

type UpdateProfileRequest struct {
	UserName            *string `json:"userName,omitempty"`
	AssistantName       *string `json:"assistantName,omitempty"`
	CommunicationStyle  *string `json:"communicationStyle,omitempty"`
	OnboardingCompleted *bool   `json:"onboardingCompleted,omitempty"`
}

type BootstrapResponse struct {
	Version           string             `json:"version"`
	ServerMode        ServerMode         `json:"serverMode"`
	Capabilities      ServerCapabilities `json:"capabilities"`
	Profile           UserProfile        `json:"profile"`
	AccountID         *string            `json:"accountId,omitempty"`
	WorkspaceID       *string            `json:"workspaceId,omitempty"`
	Role              *AccountRole       `json:"role,omitempty"`
	AuthMode          *AuthMode          `json:"authMode,omitempty"`
	ModelConfigLocked bool               `json:"modelConfigLocked,omitempty"`
	Quota             *AccountQuotaView  `json:"quota,omitempty"`
	EmbedEnabled      bool               `json:"embedEnabled,omitempty"`
	DebugMode         bool               `json:"debugMode,omitempty"`
}

type ModelOption struct {
	ID             string `json:"id"`
	Label          string `json:"label"`
	ContextWindow  uint32 `json:"contextWindow"`
	SupportsVision bool   `json:"supportsVision,omitempty"`
}

type ModelProviderConfig struct {
	ID       string        `json:"id"`
	Name     string        `json:"name"`
	API      string        `json:"api"`
	BaseURL  string        `json:"baseUrl"`
	HasKey   bool          `json:"hasKey"`
	Enabled  bool          `json:"enabled"`
	Models   []ModelOption `json:"models"`
}

type UpsertProviderRequest struct {
	ID      string        `json:"id"`
	Name    string        `json:"name"`
	API     string        `json:"api"`
	BaseURL string        `json:"baseUrl"`
	APIKey  *string       `json:"apiKey,omitempty"`
	Enabled *bool         `json:"enabled,omitempty"`
	Models  []ModelOption `json:"models"`
}

type DiscoverModelsRequest struct {
	ProviderID *string `json:"providerId,omitempty"`
	API        string  `json:"api"`
	BaseURL    string  `json:"baseUrl"`
	APIKey     *string `json:"apiKey,omitempty"`
}

type ModelRef struct {
	ProviderID string `json:"providerId"`
	ModelID    string `json:"modelId"`
}

type ThinkingLevelConfig string

const (
	ThinkingOff     ThinkingLevelConfig = "off"
	ThinkingMinimal ThinkingLevelConfig = "minimal"
	ThinkingLow     ThinkingLevelConfig = "low"
	ThinkingMedium  ThinkingLevelConfig = "medium"
	ThinkingHigh    ThinkingLevelConfig = "high"
	ThinkingMax     ThinkingLevelConfig = "max"
)

type WebSearchMode string

const (
	WebSearchAuto     WebSearchMode = "auto"
	WebSearchNative   WebSearchMode = "native"
	WebSearchToolsAPI WebSearchMode = "tools_api"
	WebSearchOff      WebSearchMode = "off"
)

type ModelRoutingConfig struct {
	Primary       ModelRef            `json:"primary"`
	Planner       *ModelRef           `json:"planner,omitempty"`
	Executor      *ModelRef           `json:"executor,omitempty"`
	ThinkingLevel ThinkingLevelConfig `json:"thinkingLevel"`
	WebSearch     WebSearchMode       `json:"webSearch"`
}

func (c ModelRoutingConfig) EffectivePlanner() ModelRef {
	if c.Planner != nil && c.Planner.ProviderID != "" && c.Planner.ModelID != "" {
		return *c.Planner
	}
	return c.Primary
}

func (c ModelRoutingConfig) EffectiveExecutor() ModelRef {
	if c.Executor != nil && c.Executor.ProviderID != "" && c.Executor.ModelID != "" {
		return *c.Executor
	}
	return c.EffectivePlanner()
}

func (c ModelRoutingConfig) Normalized() ModelRoutingConfig {
	p := c.EffectivePlanner()
	c.Primary = p
	cp := p
	c.Planner = &cp
	if c.Executor != nil && *c.Executor == p {
		c.Executor = nil
	}
	if c.ThinkingLevel == "" {
		c.ThinkingLevel = ThinkingHigh
	}
	if c.WebSearch == "" {
		c.WebSearch = WebSearchAuto
	}
	return c
}

type CompactionConfig struct {
	AutoCompactPercent uint8 `json:"autoCompactPercent"`
	KeepRecentTurns    uint8 `json:"keepRecentTurns"`
}

type UsageDayPoint struct {
	Day              string  `json:"day"`
	InputTokens      uint64  `json:"inputTokens"`
	OutputTokens     uint64  `json:"outputTokens"`
	CacheReadTokens  uint64  `json:"cacheReadTokens"`
	CacheWriteTokens uint64  `json:"cacheWriteTokens,omitempty"`
	CostUSD          float64 `json:"costUsd"`
}

type UsageReport struct {
	TotalInputTokens      uint64          `json:"totalInputTokens"`
	TotalOutputTokens     uint64          `json:"totalOutputTokens"`
	TotalCacheReadTokens  uint64          `json:"totalCacheReadTokens"`
	TotalCacheWriteTokens uint64          `json:"totalCacheWriteTokens,omitempty"`
	TotalCostUSD          float64         `json:"totalCostUsd"`
	Daily                 []UsageDayPoint `json:"daily"`
}

// ---------- Chat / Threads / Tasks / Decisions ----------

type MessageRole string

const (
	RoleMsgUser      MessageRole = "user"
	RoleMsgAssistant MessageRole = "assistant"
	RoleMsgSystem    MessageRole = "system"
)

type MessageStatus string

const (
	StatusStreaming MessageStatus = "streaming"
	StatusComplete  MessageStatus = "complete"
	StatusStopped   MessageStatus = "stopped"
	StatusError     MessageStatus = "error"
)

type MessageReaction struct {
	Emoji       string   `json:"emoji"`
	Count       uint32   `json:"count"`
	ReactedByMe bool     `json:"reactedByMe"`
	Actors      []string `json:"actors,omitempty"`
}

type ChatAttachmentRef struct {
	ID   string  `json:"id"`
	Name string  `json:"name"`
	Mime string  `json:"mime"`
	Size uint64  `json:"size"`
	URL  *string `json:"url,omitempty"`
}

type ToolCapsuleState string

const (
	CapsuleRunning ToolCapsuleState = "running"
	CapsuleDone    ToolCapsuleState = "done"
	CapsuleFailed  ToolCapsuleState = "failed"
)

type ArtifactKind string

const (
	ArtifactFile  ArtifactKind = "file"
	ArtifactSheet ArtifactKind = "sheet"
	ArtifactImage ArtifactKind = "image"
	ArtifactVideo ArtifactKind = "video"
)

type ArtifactPreviewMode string

const (
	PreviewPdfPages     ArtifactPreviewMode = "pdf_pages"
	PreviewSheetTable   ArtifactPreviewMode = "sheet_table"
	PreviewMarkdown     ArtifactPreviewMode = "markdown"
	PreviewText         ArtifactPreviewMode = "text"
	PreviewHtml         ArtifactPreviewMode = "html"
	PreviewImage        ArtifactPreviewMode = "image"
	PreviewVideo        ArtifactPreviewMode = "video"
	PreviewDownloadOnly ArtifactPreviewMode = "download_only"
)

type MessageBlock struct {
	Type        string           `json:"type"`
	Markdown    string           `json:"markdown,omitempty"`
	Title       *string          `json:"title,omitempty"`
	Headers     []string         `json:"headers,omitempty"`
	Rows        [][]string       `json:"rows,omitempty"`
	ArtifactID  string           `json:"artifact_id,omitempty"`
	Kind        ArtifactKind     `json:"kind,omitempty"`
	Mime        string           `json:"mime,omitempty"`
	Size        uint64           `json:"size,omitempty"`
	SnapshotID  *string          `json:"snapshot_id,omitempty"`
	URL         string           `json:"url,omitempty"`
	Alt         *string          `json:"alt,omitempty"`
	Width       *uint32          `json:"width,omitempty"`
	Height      *uint32          `json:"height,omitempty"`
	DurationSec *float32         `json:"duration_sec,omitempty"`
	ToolName    string           `json:"tool_name,omitempty"`
	CallID      string           `json:"call_id,omitempty"`
	Label       string           `json:"label,omitempty"`
	State       ToolCapsuleState `json:"state,omitempty"`
	Detail      *string          `json:"detail,omitempty"`
	DecisionID  string           `json:"decision_id,omitempty"`
}

type ChatMessage struct {
	ID              string              `json:"id"`
	Role            MessageRole         `json:"role"`
	Status          MessageStatus       `json:"status"`
	CreatedAt       int64               `json:"createdAt"`
	Thinking        *string             `json:"thinking,omitempty"`
	Blocks          []MessageBlock      `json:"blocks"`
	Attachments     []ChatAttachmentRef `json:"attachments,omitempty"`
	Reactions       []MessageReaction   `json:"reactions,omitempty"`
	TaskID          *string             `json:"taskId,omitempty"`
	ReplyToID       *string             `json:"replyToId,omitempty"`
	SourceChannel   *string             `json:"sourceChannel,omitempty"`
	ThreadID        *string             `json:"threadId,omitempty"`
	ReactionVersion *uint64             `json:"reactionVersion,omitempty"`
}

type DispatchMode string

const (
	DispatchAuto      DispatchMode = "auto"
	DispatchQueue     DispatchMode = "queue"
	DispatchSteer     DispatchMode = "steer"
	DispatchInterrupt DispatchMode = "interrupt"
	DispatchNewTask   DispatchMode = "new_task"
)

type ChatThread struct {
	ID          string  `json:"id"`
	Title       string  `json:"title"`
	UpdatedAt   int64   `json:"updatedAt"`
	Pinned      bool    `json:"pinned"`
	Archived    bool    `json:"archived"`
	UnreadCount *uint32 `json:"unreadCount,omitempty"`
}

type ContextRef struct {
	Kind      string  `json:"kind"`
	ID        string  `json:"id"`
	MessageID *string `json:"messageId,omitempty"`
	ThreadID  *string `json:"threadId,omitempty"`
	Label     *string `json:"label,omitempty"`
	Version   *uint32 `json:"version,omitempty"`
	Page      *uint32 `json:"page,omitempty"`
	SheetName *string `json:"sheetName,omitempty"`
	CellRange *string `json:"cellRange,omitempty"`
	Excerpt   *string `json:"excerpt,omitempty"`
}

type SearchHit struct {
	Type       string  `json:"type"`
	Title      string  `json:"title"`
	Snippet    string  `json:"snippet"`
	ThreadID   string  `json:"threadId"`
	MessageID  *string `json:"messageId,omitempty"`
	ResourceID *string `json:"resourceId,omitempty"`
	UpdatedAt  int64   `json:"updatedAt"`
}

type SearchResponse struct {
	Items      []SearchHit `json:"items"`
	NextCursor *string     `json:"nextCursor,omitempty"`
}

type SendMessageRequest struct {
	Text           string              `json:"text"`
	Mode           DispatchMode        `json:"mode,omitempty"`
	Attachments    []ChatAttachmentRef `json:"attachments,omitempty"`
	ReplyToID      *string             `json:"replyToId,omitempty"`
	TargetTaskID   *string             `json:"targetTaskId,omitempty"`
	IdempotencyKey *string             `json:"idempotencyKey,omitempty"`
	ThreadID       *string             `json:"threadId,omitempty"`
	ContextRefs    []ContextRef        `json:"contextRefs,omitempty"`
}

type SendMessageResponse struct {
	Action     string  `json:"action"`
	MessageID  string  `json:"messageId"`
	ThreadID   *string `json:"threadId,omitempty"`
	TaskID     *string `json:"taskId,omitempty"`
	InboxID    *string `json:"inboxId,omitempty"`
	DecisionID *string `json:"decisionId,omitempty"`
}

type ToggleReactionRequest struct {
	Emoji string `json:"emoji"`
}

type SetMyReactionRequest struct {
	Emoji  string `json:"emoji"`
	Active bool   `json:"active"`
}

type ReactionUpdateResponse struct {
	MessageID       string            `json:"messageId"`
	ThreadID        *string           `json:"threadId,omitempty"`
	ReactionVersion uint64            `json:"reactionVersion"`
	Reactions       []MessageReaction `json:"reactions"`
}

type TaskState string

const (
	TaskQueued          TaskState = "queued"
	TaskRunning         TaskState = "running"
	TaskWaitingDecision TaskState = "waiting_decision"
	TaskDone            TaskState = "done"
	TaskFailed          TaskState = "failed"
	TaskCanceled        TaskState = "canceled"
)

type TaskSummary struct {
	TaskID      string    `json:"taskId"`
	Title       string    `json:"title"`
	State       TaskState `json:"state"`
	StepLabel   string    `json:"stepLabel"`
	ToolCapsule *string   `json:"toolCapsule,omitempty"`
	SnapshotID  *string   `json:"snapshotId,omitempty"`
	UpdatedAt   int64     `json:"updatedAt"`
	ThreadID    *string   `json:"threadId,omitempty"`
}

type InboxKind string

const (
	InboxQueue     InboxKind = "queue"
	InboxSteer     InboxKind = "steer"
	InboxInterrupt InboxKind = "interrupt"
)

type InboxItem struct {
	ID        string    `json:"id"`
	TaskID    string    `json:"taskId"`
	Text      string    `json:"text"`
	Kind      InboxKind `json:"kind"`
	Position  uint32    `json:"position"`
	CreatedAt int64     `json:"createdAt"`
	ThreadID  *string   `json:"threadId,omitempty"`
}

type PromoteInboxRequest struct {
	Mode string `json:"mode"`
}

type DecisionKind string

const (
	DecisionApproval       DecisionKind = "approval"
	DecisionAskUser        DecisionKind = "ask_user"
	DecisionDisambiguation DecisionKind = "disambiguation"
	DecisionNeedsReview    DecisionKind = "needs_review"
	DecisionQrTakeover     DecisionKind = "qr_takeover"
)

type DecisionStatus string

const (
	DecisionPending  DecisionStatus = "pending"
	DecisionResolved DecisionStatus = "resolved"
	DecisionExpired  DecisionStatus = "expired"
)

type DecisionOption struct {
	ID          string  `json:"id"`
	Label       string  `json:"label"`
	Description *string `json:"description,omitempty"`
	Tone        string  `json:"tone"`
}

type DecisionCard struct {
	DecisionID       string           `json:"decisionId"`
	TaskID           *string          `json:"taskId,omitempty"`
	Kind             DecisionKind     `json:"kind"`
	Status           DecisionStatus   `json:"status"`
	Title            string           `json:"title"`
	Body             string           `json:"body"`
	Risk             *string          `json:"risk,omitempty"`
	ScreenshotURL    *string          `json:"screenshotUrl,omitempty"`
	QrPayload        *string          `json:"qrPayload,omitempty"`
	AllowCustomInput bool             `json:"allowCustomInput"`
	Options          []DecisionOption `json:"options"`
	ResolutionLabel  *string          `json:"resolutionLabel,omitempty"`
	CreatedAt        int64            `json:"createdAt"`
	ExpiresAt        *int64           `json:"expiresAt,omitempty"`
	ThreadID         *string          `json:"threadId,omitempty"`
}

type ResolveDecisionRequest struct {
	OptionID   *string `json:"optionId,omitempty"`
	CustomText *string `json:"customText,omitempty"`
	Skip       bool    `json:"skip,omitempty"`
}

type ContextStats struct {
	UsedTokens   uint64 `json:"usedTokens"`
	MaxTokens    uint64 `json:"maxTokens"`
	MessageCount uint32 `json:"messageCount"`
}

type ChatSnapshotResponse struct {
	Messages    []ChatMessage  `json:"messages"`
	Tasks       []TaskSummary  `json:"tasks"`
	Decisions   []DecisionCard `json:"decisions"`
	Inbox       []InboxItem    `json:"inbox"`
	ContextStats ContextStats  `json:"contextStats"`
	SnapshotSeq *uint64        `json:"snapshotSeq,omitempty"`
}

type StopChatRequest struct {
	ThreadID *string `json:"threadId,omitempty"`
	TaskID   *string `json:"taskId,omitempty"`
}

type CreateThreadRequest struct {
	Title *string `json:"title,omitempty"`
}

type UpdateThreadRequest struct {
	Title    *string `json:"title,omitempty"`
	Pinned   *bool   `json:"pinned,omitempty"`
	Archived *bool   `json:"archived,omitempty"`
}

type ThreadsListResponse struct {
	Items      []ChatThread `json:"items"`
	NextCursor *string      `json:"nextCursor,omitempty"`
}

type ThreadMessagesResponse struct {
	Items      []ChatMessage `json:"items"`
	PrevCursor *string       `json:"prevCursor,omitempty"`
	NextCursor *string       `json:"nextCursor,omitempty"`
}

type WorkspaceSnapshot struct {
	ID           string `json:"id"`
	Label        string `json:"label"`
	AutoPreWrite bool   `json:"autoPreWrite"`
	FilesChanged uint32 `json:"filesChanged"`
	CreatedAt    int64  `json:"createdAt"`
}

// ---------- Artifacts & Uploads ----------

type Artifact struct {
	ID           string              `json:"id"`
	TaskID       string              `json:"taskId"`
	TaskTitle    string              `json:"taskTitle"`
	Kind         ArtifactKind        `json:"kind"`
	Title        string              `json:"title"`
	RelPath      string              `json:"relPath"`
	Mime         string              `json:"mime"`
	Size         uint64              `json:"size"`
	Source       string              `json:"source,omitempty"`
	PreviewMode  ArtifactPreviewMode `json:"previewMode"`
	DownloadURL  string              `json:"downloadUrl"`
	ThumbnailURL *string             `json:"thumbnailUrl,omitempty"`
	PageCount    *uint32             `json:"pageCount,omitempty"`
	SnapshotID   *string             `json:"snapshotId,omitempty"`
	CreatedAt    int64               `json:"createdAt"`
	ThreadID     *string             `json:"threadId,omitempty"`
	MessageID    *string             `json:"messageId,omitempty"`
}

type BatchDeleteArtifactsRequest struct {
	IDs []string `json:"ids"`
}

type UploadReceipt struct {
	ID     string  `json:"id"`
	Name   string  `json:"name"`
	Mime   string  `json:"mime"`
	Size   uint64  `json:"size"`
	Status string  `json:"status"`
	URL    *string `json:"url,omitempty"`
}

type SheetPreviewPage struct {
	ArtifactID string     `json:"artifactId"`
	SheetNames []string   `json:"sheetNames"`
	SheetIndex int        `json:"sheetIndex"`
	Headers    []string   `json:"headers"`
	Rows       [][]string `json:"rows"`
	Offset     int        `json:"offset"`
	TotalRows  int        `json:"totalRows"`
	HasMore    bool       `json:"hasMore,omitempty"`
}

type PreviewSheet struct {
	Name    string     `json:"name"`
	Headers []string   `json:"headers"`
	Rows    [][]string `json:"rows"`
}

type PreviewPage struct {
	Page     uint32  `json:"page"`
	Title    string  `json:"title,omitempty"`
	Text     string  `json:"text,omitempty"`
	ImageURL *string `json:"imageUrl,omitempty"`
}

type DocumentPreviewPayload struct {
	ArtifactID string              `json:"artifactId"`
	Title      string              `json:"title,omitempty"`
	Mode       ArtifactPreviewMode `json:"mode"`
	Mime       string              `json:"mime,omitempty"`
	Markdown   *string             `json:"markdown,omitempty"`
	Html       *string             `json:"html,omitempty"`
	Text       *string             `json:"text,omitempty"`
	PageCount  *uint32             `json:"pageCount,omitempty"`
	PageURLs   []string            `json:"pageUrls,omitempty"`
	PdfURL     *string             `json:"pdfUrl,omitempty"`
	Sheet      *SheetPreviewPage   `json:"sheet,omitempty"`
	Sheets     []PreviewSheet      `json:"sheets,omitempty"`
	Pages      []PreviewPage       `json:"pages,omitempty"`
	Reason     *string             `json:"reason,omitempty"`
}

// ---------- Automation: Schedules, Todos, Watchers ----------

type ScheduleKind string

const (
	ScheduleOnce     ScheduleKind = "once"
	ScheduleDaily    ScheduleKind = "daily"
	ScheduleWeekdays ScheduleKind = "weekdays"
	ScheduleWeekly   ScheduleKind = "weekly"
	ScheduleMonthly  ScheduleKind = "monthly"
	ScheduleCron     ScheduleKind = "cron"
)

type ScheduleStatus string

const (
	ScheduleActive    ScheduleStatus = "active"
	SchedulePaused    ScheduleStatus = "paused"
	ScheduleCompleted ScheduleStatus = "completed"
)

type ActiveHours struct {
	Start string `json:"start"` // "HH:MM"
	End   string `json:"end"`   // "HH:MM", supports cross-midnight e.g. "22:00" -> "06:00"
}

type Schedule struct {
	ID             string         `json:"id"`
	Title          string         `json:"title"`
	Prompt         string         `json:"prompt"`
	Kind           ScheduleKind   `json:"kind"`
	Expression     string         `json:"expression"`
	Timezone       string         `json:"timezone"`
	Status         ScheduleStatus `json:"status"`
	CompletedAt    *int64         `json:"completedAt,omitempty"`
	NextRunAt      *int64         `json:"nextRunAt,omitempty"`
	LastRunAt      *int64         `json:"lastRunAt,omitempty"`
	DeliveryTarget *string        `json:"deliveryTarget,omitempty"`
	ActiveHours    *ActiveHours   `json:"activeHours,omitempty"`
	AutoDeliverIM  *bool          `json:"autoDeliverIm,omitempty"`
	CreatedAt      int64          `json:"createdAt"`
}

type CreateScheduleRequest struct {
	Title          string       `json:"title"`
	Prompt         string       `json:"prompt"`
	Kind           ScheduleKind `json:"kind"`
	Expression     string       `json:"expression"`
	Timezone       string       `json:"timezone,omitempty"`
	DeliveryTarget *string      `json:"deliveryTarget,omitempty"`
	ActiveHours    *ActiveHours `json:"activeHours,omitempty"`
	AutoDeliverIM  *bool        `json:"autoDeliverIm,omitempty"`
}

type UpdateScheduleRequest struct {
	Kind             *ScheduleKind   `json:"kind,omitempty"`
	Title            *string         `json:"title,omitempty"`
	Prompt           *string         `json:"prompt,omitempty"`
	Status           *ScheduleStatus `json:"status,omitempty"`
	Expression       *string         `json:"expression,omitempty"`
	Timezone         *string         `json:"timezone,omitempty"`
	ActiveHours      *ActiveHours    `json:"activeHours,omitempty"`
	ClearActiveHours *bool           `json:"clearActiveHours,omitempty"`
	AutoDeliverIM    *bool           `json:"autoDeliverIm,omitempty"`
	DeliveryTarget   *string         `json:"deliveryTarget,omitempty"`
}

type ScheduleRunRecord struct {
	ID           string  `json:"id"`
	ScheduleID   string  `json:"scheduleId"`
	RanAt        int64   `json:"ranAt"`
	Outcome      string  `json:"outcome"`
	Summary      string  `json:"summary"`
	ScheduledFor *int64  `json:"scheduledFor,omitempty"`
	TaskID       *string `json:"taskId,omitempty"`
	MessageID    *string `json:"messageId,omitempty"`
	ErrorCode    *string `json:"errorCode,omitempty"`
}

type TodoStatus string

const (
	TodoOpen    TodoStatus = "open"
	TodoDone    TodoStatus = "done"
	TodoSnoozed TodoStatus = "snoozed"
	TodoDropped TodoStatus = "dropped"
)

type TodoItem struct {
	ID           string     `json:"id"`
	Title        string     `json:"title"`
	Note         *string    `json:"note,omitempty"`
	Category     *string    `json:"category,omitempty"`
	ParentID     *string    `json:"parentId,omitempty"`
	Status       TodoStatus `json:"status"`
	CompletedAt  *int64     `json:"completedAt,omitempty"`
	DueAt        *int64     `json:"dueAt,omitempty"`
	SnoozedUntil *int64     `json:"snoozedUntil,omitempty"`
	CreatedAt    int64      `json:"createdAt"`
}

type CreateTodoRequest struct {
	Title    string  `json:"title"`
	Note     *string `json:"note,omitempty"`
	Category *string `json:"category,omitempty"`
	ParentID *string `json:"parentId,omitempty"`
	DueAt    *int64  `json:"dueAt,omitempty"`
}

type UpdateTodoRequest struct {
	Title        *string     `json:"title,omitempty"`
	Note         *string     `json:"note,omitempty"`
	Category     *string     `json:"category,omitempty"`
	ParentID     *string     `json:"parentId,omitempty"`
	Status       *TodoStatus `json:"status,omitempty"`
	DueAt        *int64      `json:"dueAt,omitempty"`
	SnoozedUntil *int64      `json:"snoozedUntil,omitempty"`
}

type WatcherSourceKind string
type WatcherStatus string

type Watcher struct {
	ID                string            `json:"id"`
	Name              string            `json:"name"`
	SourceKind        WatcherSourceKind `json:"sourceKind"`
	Target            string            `json:"target"`
	ConditionSummary  string            `json:"conditionSummary"`
	Status            WatcherStatus     `json:"status"`
	CooldownSec       uint32            `json:"cooldownSec"`
	ActiveWindow      *string           `json:"activeWindow,omitempty"`
	SilenceTimeoutSec *uint32           `json:"silenceTimeoutSec,omitempty"`
	LastCheckedAt     *int64            `json:"lastCheckedAt,omitempty"`
	LastTriggeredAt   *int64            `json:"lastTriggeredAt,omitempty"`
	ConsecutiveErrors uint32            `json:"consecutiveErrors"`
}

type CreateWatcherRequest struct {
	Name              string            `json:"name"`
	SourceKind        WatcherSourceKind `json:"sourceKind"`
	Target            string            `json:"target"`
	ConditionSummary  string            `json:"conditionSummary"`
	CooldownSec       uint32            `json:"cooldownSec,omitempty"`
	ActiveWindow      *string           `json:"activeWindow,omitempty"`
	SilenceTimeoutSec *uint32           `json:"silenceTimeoutSec,omitempty"`
}

type UpdateWatcherRequest struct {
	SourceKind       *WatcherSourceKind `json:"sourceKind,omitempty"`
	Target           *string            `json:"target,omitempty"`
	CooldownSec      *uint32            `json:"cooldownSec,omitempty"`
	Name             *string            `json:"name,omitempty"`
	Status           *WatcherStatus     `json:"status,omitempty"`
	ConditionSummary *string            `json:"conditionSummary,omitempty"`
}

type WatcherHistoryRecord struct {
	ID        string `json:"id"`
	WatcherID string `json:"watcherId"`
	Kind      string `json:"kind"`
	Summary   string `json:"summary"`
	CreatedAt int64  `json:"createdAt"`
}

type WatcherDryRunResult struct {
	OK            bool   `json:"ok"`
	Matched       bool   `json:"matched"`
	SamplePreview string `json:"samplePreview"`
	LatencyMs     uint32 `json:"latencyMs"`
}

// ---------- Memory ----------

type MemoryDocCategory string

type MemoryDocSummary struct {
	Path      string            `json:"path"`
	Title     string            `json:"title"`
	Category  MemoryDocCategory `json:"category"`
	Chars     int               `json:"chars"`
	Revision  uint32            `json:"revision"`
	UpdatedAt int64             `json:"updatedAt"`
}

type MemoryDocDetail struct {
	Summary MemoryDocSummary `json:"summary"`
	Content string           `json:"content"`
}

type WriteMemoryDocRequest struct {
	Content string `json:"content"`
}

type MemorySnapshot struct {
	ID        string `json:"id"`
	Reason    string `json:"reason"`
	DocCount  uint32 `json:"docCount"`
	CreatedAt int64  `json:"createdAt"`
}

type MemorySearchHit struct {
	Path    string `json:"path"`
	Title   string `json:"title"`
	Snippet string `json:"snippet"`
	Score   uint32 `json:"score"`
}

type MemoryReflectionResult struct {
	RunID        string   `json:"runId"`
	UpdatedPaths []string `json:"updatedPaths"`
	Summary      string   `json:"summary"`
	CreatedAt    int64    `json:"createdAt"`
}

// ---------- Policy / Channels / Extensions / Market / Vault ----------

type SandboxPolicy struct {
	Backend                 string `json:"backend"`
	DenyNetwork             bool   `json:"denyNetwork"`
	AutoSnapshotBeforeWrite bool   `json:"autoSnapshotBeforeWrite"`
	ApprovalMode            string `json:"approvalMode"`
}

func DefaultSandboxPolicy() SandboxPolicy {
	return SandboxPolicy{
		Backend:                 "auto",
		DenyNetwork:             false,
		AutoSnapshotBeforeWrite: true,
		ApprovalMode:            "ask_unsafe",
	}
}

type TriagePolicy struct {
	DropSelfOrigin       bool   `json:"dropSelfOrigin"`
	DedupeWindowSec      uint32 `json:"dedupeWindowSec"`
	ThreadKeyPassthrough bool   `json:"threadKeyPassthrough"`
}

func DefaultTriagePolicy() TriagePolicy {
	return TriagePolicy{
		DropSelfOrigin:       true,
		DedupeWindowSec:      60,
		ThreadKeyPassthrough: true,
	}
}

type ChannelView struct {
	ID               string  `json:"id"`
	Name             string  `json:"name"`
	Enabled          bool    `json:"enabled"`
	Connected        bool    `json:"connected"`
	EmojiAckEnabled  bool    `json:"emojiAckEnabled"`
	PendingPairings  uint32  `json:"pendingPairings"`
	Provider         *string `json:"provider,omitempty"`
	Status           *string `json:"status,omitempty"`
	BoundDisplayName *string `json:"boundDisplayName,omitempty"`
	BoundExternalID  *string `json:"boundExternalId,omitempty"`
	LastHeartbeatAt  *int64  `json:"lastHeartbeatAt,omitempty"`
	Mode             *string `json:"mode,omitempty"`
}

type ChannelQrStartResponse struct {
	SessionID       string  `json:"sessionId"`
	Provider        string  `json:"provider"`
	QrPayload       string  `json:"qrPayload"`
	QrImageDataURL  *string `json:"qrImageDataUrl,omitempty"`
	BindCode        *string `json:"bindCode,omitempty"`
	BindInstruction *string `json:"bindInstruction,omitempty"`
	ExpiresAtMs     int64   `json:"expiresAtMs"`
	Mode            string  `json:"mode"`
}

type ChannelQrStatusResponse struct {
	SessionID        string  `json:"sessionId"`
	Provider         string  `json:"provider"`
	Status           string  `json:"status"`
	BoundDisplayName *string `json:"boundDisplayName,omitempty"`
	Error            *string `json:"error,omitempty"`
	ExpiresAtMs      int64   `json:"expiresAtMs"`
}

type ChannelMockSimulateRequest struct {
	Action         string  `json:"action"`
	SessionID      *string `json:"sessionId,omitempty"`
	DecisionID     *string `json:"decisionId,omitempty"`
	OptionID       *string `json:"optionId,omitempty"`
	Text           *string `json:"text,omitempty"`
	ExternalUserID *string `json:"externalUserId,omitempty"`
	DisplayName    *string `json:"displayName,omitempty"`
}

type PermissionAction string

const (
	PermAllow PermissionAction = "allow"
	PermAsk   PermissionAction = "ask"
	PermDeny  PermissionAction = "deny"
)

type ConnectorTransport string

const (
	TransportHTTP      ConnectorTransport = "http"
	TransportMCPHTTP   ConnectorTransport = "mcp_http"
	TransportMCPStdio  ConnectorTransport = "mcp_stdio"
	TransportCLIHelper ConnectorTransport = "cli_helper"
)

type ConnectorToolMeta struct {
	Name                 string `json:"name"`
	Description          string `json:"description,omitempty"`
	Access               string `json:"access"` // "read" | "write"
	DestructiveHint      bool   `json:"destructiveHint,omitempty"`
	RequiresConfirmation bool   `json:"requiresConfirmation,omitempty"`
	Source               string `json:"source,omitempty"` // "mcp_annotation" | "inferred"
}

type ConnectorView struct {
	ID                string                      `json:"id"`
	Title             string                      `json:"title"`
	Description       string                      `json:"description"`
	Transport         ConnectorTransport          `json:"transport"`
	Endpoint          *string                     `json:"endpoint,omitempty"`
	Command           *string                     `json:"command,omitempty"`
	IncludeInPrompt   bool                        `json:"includeInPrompt"`
	RequireAuth       bool                        `json:"requireAuth"`
	Enabled           bool                        `json:"enabled"`
	Connected         bool                        `json:"connected"`
	Aliases           []string                    `json:"aliases"`
	AllowedDomains    []string                    `json:"allowedDomains"`
	AuthVaultKey      *string                     `json:"authVaultKey,omitempty"`
	OnlyReviewedTools bool                        `json:"onlyReviewedTools"`
	ReviewedTools     []string                    `json:"reviewedTools"`
	MethodPolicies    map[string]PermissionAction `json:"methodPolicies"`
	ReadPolicy        PermissionAction            `json:"readPolicy,omitempty"`
	WritePolicy       PermissionAction            `json:"writePolicy,omitempty"`
	DiscoveredTools   []ConnectorToolMeta         `json:"discoveredTools,omitempty"`
	Source            string                      `json:"source"`
}

type UpsertConnectorRequest struct {
	ID                string                      `json:"id"`
	Title             string                      `json:"title"`
	Description       string                      `json:"description"`
	Transport         ConnectorTransport          `json:"transport"`
	Endpoint          *string                     `json:"endpoint,omitempty"`
	Command           *string                     `json:"command,omitempty"`
	Args              []string                    `json:"args,omitempty"`
	IncludeInPrompt   bool                        `json:"includeInPrompt"`
	RequireAuth       *bool                       `json:"requireAuth,omitempty"`
	Enabled           *bool                       `json:"enabled,omitempty"`
	Aliases           []string                    `json:"aliases,omitempty"`
	AllowedDomains    []string                    `json:"allowedDomains,omitempty"`
	AuthVaultKey      *string                     `json:"authVaultKey,omitempty"`
	AuthHeader        string                      `json:"authHeader,omitempty"`
	AuthPrefix        string                      `json:"authPrefix,omitempty"`
	APIKey            *string                     `json:"apiKey,omitempty"`
	OnlyReviewedTools bool                        `json:"onlyReviewedTools"`
	ReviewedTools     []string                    `json:"reviewedTools,omitempty"`
	MethodPolicies    map[string]PermissionAction `json:"methodPolicies,omitempty"`
	ReadPolicy        *PermissionAction           `json:"readPolicy,omitempty"`
	WritePolicy       *PermissionAction           `json:"writePolicy,omitempty"`
	ManualMarkdown    *string                     `json:"manualMarkdown,omitempty"`
}

type SkillView struct {
	ID             string   `json:"id"`
	Name           string   `json:"name"`
	Description    string   `json:"description"`
	Enabled        bool     `json:"enabled"`
	Source         string   `json:"source"`
	Category       *string  `json:"category,omitempty"`
	ProtectedPaths []string `json:"protectedPaths,omitempty"`
}

type SkillDetailView struct {
	ID              string   `json:"id"`
	Name            string   `json:"name"`
	Title           string   `json:"title"`
	Description     string   `json:"description"`
	Category        string   `json:"category"`
	IncludeInPrompt bool     `json:"includeInPrompt"`
	Enabled         bool     `json:"enabled"`
	Aliases         []string `json:"aliases"`
	Source          string   `json:"source"`
	ManualMarkdown  string   `json:"manualMarkdown"`
	References      []string `json:"references"`
	ProtectedPaths  []string `json:"protectedPaths,omitempty"`
}

type UpsertSkillRequest struct {
	Name            string   `json:"name"`
	Title           *string  `json:"title,omitempty"`
	Description     *string  `json:"description,omitempty"`
	Category        *string  `json:"category,omitempty"`
	IncludeInPrompt *bool    `json:"includeInPrompt,omitempty"`
	Enabled         *bool    `json:"enabled,omitempty"`
	Aliases         []string `json:"aliases,omitempty"`
	ManualMarkdown  string   `json:"manualMarkdown"`
	ProtectedPaths  []string `json:"protectedPaths,omitempty"`
}

type ParseMCPRequest struct {
	Raw string `json:"raw"`
}

type ParsedMCPServer struct {
	ID            string             `json:"id"`
	Title         string             `json:"title"`
	Transport     ConnectorTransport `json:"transport"`
	Endpoint      *string            `json:"endpoint,omitempty"`
	Command       *string            `json:"command,omitempty"`
	Args          []string           `json:"args,omitempty"`
	AuthHeader    string             `json:"authHeader,omitempty"`
	AuthPrefix    string             `json:"authPrefix,omitempty"`
	HasSecret     bool               `json:"hasSecret"`
	Conflict      bool               `json:"conflict"`
	Summary       string             `json:"summary"`
	MaskedEnvKeys []string           `json:"maskedEnvKeys,omitempty"`
}

type ParseMCPResponse struct {
	Servers []ParsedMCPServer `json:"servers"`
	Errors  []string          `json:"errors,omitempty"`
}

type ImportMCPRequest struct {
	Raw         string            `json:"raw"`
	SelectedIDs []string          `json:"selectedIds,omitempty"`
	Overwrite   bool              `json:"overwrite,omitempty"`
	ReadPolicy  *PermissionAction `json:"readPolicy,omitempty"`
	WritePolicy *PermissionAction `json:"writePolicy,omitempty"`
}

type ImportMCPResponse struct {
	Imported []ConnectorView `json:"imported"`
	Skipped  []string        `json:"skipped,omitempty"`
	Errors   []string        `json:"errors,omitempty"`
}

type ImportSkillRequest struct {
	Source         string   `json:"source"`
	Name           *string  `json:"name,omitempty"`
	RawMarkdown    *string  `json:"rawMarkdown,omitempty"`
	URL            *string  `json:"url,omitempty"`
	ProtectedPaths []string `json:"protectedPaths,omitempty"`
}

type SkillFileEntry struct {
	Path       string `json:"path"`
	Name       string `json:"name"`
	Size       int64  `json:"size"`
	IsMarkdown bool   `json:"isMarkdown"`
}

type SkillFileContentResponse struct {
	Path       string `json:"path"`
	Content    string `json:"content"`
	IsMarkdown bool   `json:"isMarkdown"`
}

type ImportProvidersRequest struct {
	Raw string `json:"raw"`
}

type ImportProvidersResponse struct {
	Imported []ModelProviderConfig `json:"imported"`
	Errors   []string              `json:"errors,omitempty"`
}

type VaultSecretMeta struct {
	Name string `json:"name"`
}

type PutVaultSecretRequest struct {
	Value string `json:"value"`
}

type MarketAuthFlow string

const (
	AuthFlowNone           MarketAuthFlow = "none"
	AuthFlowAPIKey         MarketAuthFlow = "api_key"
	AuthFlowOauthRedirect  MarketAuthFlow = "oauth_redirect"
	AuthFlowDelegatedAuth  MarketAuthFlow = "delegated_auth"
	AuthFlowCLILocal       MarketAuthFlow = "cli_local"
	AuthFlowCustomEndpoint MarketAuthFlow = "custom_endpoint"
)

type MarketConfigField struct {
	Key          string   `json:"key"`
	Label        string   `json:"label"`
	FieldType    string   `json:"fieldType"`
	Required     bool     `json:"required"`
	Placeholder  *string  `json:"placeholder,omitempty"`
	Description  *string  `json:"description,omitempty"`
	DefaultValue *string  `json:"defaultValue,omitempty"`
	Options      []string `json:"options,omitempty"`
}

type MarketConnectorEntry struct {
	ID             string              `json:"id"`
	Title          string              `json:"title"`
	Description    string              `json:"description"`
	Category       string              `json:"category"`
	Transport      ConnectorTransport  `json:"transport"`
	AuthFlow       MarketAuthFlow      `json:"authFlow"`
	AuthNote       *string             `json:"authNote,omitempty"`
	AuthURL        *string             `json:"authUrl,omitempty"`
	Endpoint       *string             `json:"endpoint,omitempty"`
	Command        *string             `json:"command,omitempty"`
	Args           []string            `json:"args,omitempty"`
	AllowedDomains []string            `json:"allowedDomains,omitempty"`
	AuthHeader     string              `json:"authHeader"`
	AuthPrefix     string              `json:"authPrefix"`
	Aliases        []string            `json:"aliases,omitempty"`
	InstallFields  []MarketConfigField `json:"installFields,omitempty"`
	Featured       bool                `json:"featured"`
	Installed      bool                `json:"installed"`
	Connected      bool                `json:"connected"`
	ExampleQueries []string            `json:"exampleQueries,omitempty"`
}

type MarketCatalogResponse struct {
	Categories []string               `json:"categories"`
	Total      int                    `json:"total"`
	Items      []MarketConnectorEntry `json:"items"`
}

type MarketInstallRequest struct {
	ID          string            `json:"id"`
	Fields      map[string]string `json:"fields,omitempty"`
	Enabled     *bool             `json:"enabled,omitempty"`
	ReadPolicy  *PermissionAction `json:"readPolicy,omitempty"`
	WritePolicy *PermissionAction `json:"writePolicy,omitempty"`
}

type MarketInstallResponse struct {
	OK         bool           `json:"ok"`
	Connector  ConnectorView  `json:"connector"`
	AuthFlow   MarketAuthFlow `json:"authFlow"`
	NextAction *string        `json:"nextAction,omitempty"`
	AuthURL    *string        `json:"authUrl,omitempty"`
	Message    string         `json:"message"`
}

// ---------- SSE ----------

type ServerEvent struct {
	Type    string `json:"type"`
	Payload any    `json:"payload"`
}

// ---------- Governor ----------

type GovernorPolicy struct {
	Paused               bool     `json:"paused"`
	DropSelfOrigin       bool     `json:"dropSelfOrigin"`
	DedupeWindowMs       int64    `json:"dedupeWindowMs"`
	MaxConcurrentTickets int      `json:"maxConcurrentTickets"`
	AllowedSources       []string `json:"allowedSources,omitempty"`
	AcceptMode           string   `json:"acceptMode,omitempty"` // "off" | "observe" | "auto"
}

type GovernorTicket struct {
	ID        string `json:"id"`
	Source    string `json:"source"`
	Summary   string `json:"summary"`
	State     string `json:"state"`
	CreatedAt int64  `json:"createdAt"`
	UpdatedAt int64  `json:"updatedAt"`
}

type GovernorEval struct {
	ID        string `json:"id"`
	TicketID  string `json:"ticketId"`
	Verdict   string `json:"verdict"`
	Reason    string `json:"reason"`
	CreatedAt int64  `json:"createdAt"`
}

// ---------- Workspace Live Status & Plugin Bundle V1 ----------

type WorkspaceLiveStatus struct {
	RunningTasks     []TaskSummary  `json:"runningTasks"`
	PendingDecisions []DecisionCard `json:"pendingDecisions"`
	QueuedSchedules  int            `json:"queuedSchedules"`
	ActiveChannels   []string       `json:"activeChannels"`
}

type PluginShowcaseMedia struct {
	Type string `json:"type"` // "image"
	URL  string `json:"url"`
	Alt  string `json:"alt,omitempty"`
}

type PluginShowcaseItem struct {
	ID    string               `json:"id"`
	Text  string               `json:"text"`
	Query string               `json:"query"`
	Media *PluginShowcaseMedia `json:"media,omitempty"`
}

type PluginBundleView struct {
	ID             string               `json:"id"`
	Name           string               `json:"name"`
	DisplayName    string               `json:"displayName"`
	Version        string               `json:"version"`
	Description    string               `json:"description"`
	Author         string               `json:"author"`
	Category       string               `json:"category"`
	IconURL        string               `json:"iconUrl,omitempty"`
	Enabled        bool                 `json:"enabled"`
	Source         string               `json:"source"` // "builtin" | "bundle"
	ContentDigest  string               `json:"contentDigest,omitempty"`
	ConnectorIDs   []string             `json:"connectorIds"`
	SkillIDs       []string             `json:"skillIds"`
	HostBindings   []string             `json:"hostBindings,omitempty"`
	ExampleQueries []string             `json:"exampleQueries,omitempty"`
	Showcases      []PluginShowcaseItem `json:"showcases,omitempty"`
	InstalledAt    int64                `json:"installedAt"`
}

type ImportPluginBundleRequest struct {
	ManifestJSON  string `json:"manifestJson"`
	MCPJSON       string `json:"mcpJson,omitempty"`
	SkillMarkdown string `json:"skillMarkdown,omitempty"`
}
