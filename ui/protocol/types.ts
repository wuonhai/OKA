export type ServerMode = "server" | "local";
export type AccountRole = "user" | "admin" | "owner";
export type AuthMode = "local_byok" | "account_hosted";

export type MessageRole = "user" | "assistant" | "system";
export type MessageStatus = "streaming" | "complete" | "stopped" | "error";
export type ArtifactKind = "file" | "sheet" | "image" | "video";
export type ArtifactPreviewMode =
  | "pdf_pages"
  | "sheet_table"
  | "markdown"
  | "text"
  | "html"
  | "image"
  | "video"
  | "download_only";
export type DecisionKind = "approval" | "ask_user" | "disambiguation" | "needs_review" | "qr_takeover";
export type DecisionStatus = "pending" | "resolved" | "expired";
export type DecisionOptionTone = "primary" | "default" | "danger";
export type DispatchMode = "auto" | "queue" | "steer" | "interrupt" | "new_task";
export type TaskState = "queued" | "running" | "waiting_decision" | "done" | "failed" | "canceled";
export type InboxKind = "queue" | "steer" | "interrupt";
export type PromoteMode = "steer" | "interrupt";

export interface AccountQuotaView {
  tokenLimit?: number | null;
  tokenUsed: number;
  tokenRemaining?: number | null;
  unlimited: boolean;
}

export interface AccountView {
  id: string;
  username: string;
  role: AccountRole;
  enabled: boolean;
  workspaceId: string;
  quota: AccountQuotaView;
  createdAt: number;
  updatedAt: number;
  lastLoginAt?: number | null;
}

export interface CreateAccountRequest {
  username: string;
  password: string;
  role?: AccountRole;
  enabled?: boolean;
  tokenLimit?: number;
  unlimited?: boolean;
  workspaceId?: string;
}

export interface UpdateAccountRequest {
  enabled?: boolean;
  role?: AccountRole;
  tokenLimit?: number;
  unlimited?: boolean;
}

export interface ResetPasswordRequest {
  password: string;
}

export interface AuthMeResponse {
  authenticated: boolean;
  accountId?: string | null;
  username?: string | null;
  role?: AccountRole | null;
  workspaceId: string;
  authMode: AuthMode;
  modelConfigLocked: boolean;
  quota?: AccountQuotaView | null;
  expiresAtMs?: number | null;
}

export interface LoginRequest {
  username: string;
  password: string;
}

export interface LoginResponse {
  token: string;
  username: string;
  role: string;
  accountId?: string;
  workspaceId?: string;
  expiresAtMs?: number;
  quota?: AccountQuotaView;
  modelConfigLocked?: boolean;
}

export interface MessageReaction {
  emoji: string;
  count: number;
  reactedByMe: boolean;
  actors?: string[];
}

export interface ChatAttachmentRef {
  id: string;
  name: string;
  mime: string;
  size: number;
  url?: string;
}

export interface ChatThread {
  id: string;
  title: string;
  updatedAt: number;
  pinned?: boolean;
  archived?: boolean;
  unreadCount?: number;
  legacyLocal?: boolean;
}

export type MessageBlock =
  | { type: "text"; markdown: string }
  | { type: "table"; title?: string; headers: string[]; rows: string[][] }
  | {
      type: "artifact";
      artifact_id: string;
      title: string;
      kind: ArtifactKind;
      mime: string;
      size: number;
      snapshot_id?: string;
    }
  | { type: "image"; artifact_id: string; url: string; alt?: string; width?: number; height?: number }
  | { type: "video"; artifact_id: string; url: string; title?: string; duration_sec?: number }
  | {
      type: "tool_capsule";
      tool_name: string;
      label: string;
      state: "running" | "done" | "failed";
      detail?: string;
    }
  | { type: "decision_ref"; decision_id: string };

export interface ChatMessage {
  id: string;
  role: MessageRole;
  status: MessageStatus;
  createdAt: number;
  thinking?: string;
  blocks: MessageBlock[];
  attachments?: ChatAttachmentRef[];
  reactions?: MessageReaction[];
  taskId?: string;
  replyToId?: string;
  sourceChannel?: string;
  threadId?: string;
  reactionVersion?: number;
}

export interface ContextRef {
  kind: string;
  id: string;
  messageId?: string;
  threadId?: string;
  label?: string;
  version?: number;
  page?: number;
  sheetName?: string;
  cellRange?: string;
  excerpt?: string;
}

export interface SearchHit {
  type: string;
  title: string;
  snippet: string;
  threadId: string;
  messageId?: string;
  resourceId?: string;
  updatedAt: number;
}

export interface SearchResponse {
  items: SearchHit[];
  nextCursor?: string;
}

export interface SendMessageRequest {
  text: string;
  mode?: DispatchMode;
  attachments?: ChatAttachmentRef[];
  replyToId?: string;
  targetTaskId?: string;
  idempotencyKey?: string;
  threadId?: string;
  contextRefs?: ContextRef[];
}

export interface SendMessageResponse {
  action: string;
  messageId: string;
  threadId?: string;
  taskId?: string;
  inboxId?: string;
  decisionId?: string;
}

export interface ToggleReactionRequest {
  emoji: string;
}

export interface SetMyReactionRequest {
  emoji: string;
  active: boolean;
}

export interface ReactionUpdateResponse {
  messageId: string;
  threadId?: string;
  reactionVersion: number;
  reactions: MessageReaction[];
}

export interface TaskSummary {
  taskId: string;
  title: string;
  state: TaskState;
  stepLabel: string;
  toolCapsule?: string;
  snapshotId?: string;
  updatedAt: number;
}

export interface InboxItem {
  id: string;
  taskId: string;
  text: string;
  kind: InboxKind;
  position: number;
  createdAt: number;
  threadId?: string;
}

export interface PromoteInboxRequest {
  mode: PromoteMode;
}

export interface DecisionOption {
  id: string;
  label: string;
  description?: string;
  tone?: DecisionOptionTone;
}

export interface DecisionCard {
  decisionId: string;
  taskId?: string;
  kind: DecisionKind;
  status: DecisionStatus;
  title: string;
  body: string;
  risk?: string;
  screenshotUrl?: string;
  qrPayload?: string;
  allowCustomInput: boolean;
  options: DecisionOption[];
  resolutionLabel?: string;
  createdAt: number;
  expiresAt?: number;
  threadId?: string;
}

export interface ResolveDecisionRequest {
  optionId?: string;
  customText?: string;
  skip?: boolean;
}

export interface ContextStats {
  usedTokens: number;
  maxTokens: number;
  messageCount: number;
}

export interface ChatSnapshotResponse {
  restoredMessageIds?: string[];
  messages: ChatMessage[];
  tasks: TaskSummary[];
  decisions: DecisionCard[];
  inbox?: InboxItem[];
  contextStats: ContextStats;
  snapshotSeq?: number;
}

export interface StopChatRequest {
  threadId?: string;
  taskId?: string;
}

export interface CreateThreadRequest {
  title?: string;
}

export interface UpdateThreadRequest {
  title?: string;
  pinned?: boolean;
  archived?: boolean;
}

export interface ThreadsListResponse {
  items: ChatThread[];
  nextCursor?: string;
}

export interface ThreadMessagesResponse {
  items: ChatMessage[];
  prevCursor?: string;
  nextCursor?: string;
}

export interface WorkspaceSnapshot {
  id: string;
  label: string;
  autoPreWrite: boolean;
  filesChanged: number;
  createdAt: number;
}

export interface Artifact {
  id: string;
  taskId: string;
  taskTitle: string;
  kind: ArtifactKind;
  title: string;
  relPath: string;
  mime: string;
  size: number;
  previewMode: ArtifactPreviewMode;
  downloadUrl: string;
  thumbnailUrl?: string;
  pageCount?: number;
  snapshotId?: string;
  createdAt: number;
  threadId?: string;
  messageId?: string;
}

export interface BatchDeleteArtifactsRequest {
  ids: string[];
}

export interface UploadReceipt {
  id: string;
  name: string;
  mime: string;
  size: number;
  status: string;
  url?: string;
}

export interface SheetPreviewPage {
  artifactId: string;
  sheetNames: string[];
  sheetIndex: number;
  headers: string[];
  rows: string[][];
  offset: number;
  totalRows: number;
}

export interface DocumentPreviewPayload {
  artifactId: string;
  mode: ArtifactPreviewMode;
  /** Local object URL for a picture selected in this window. Never persisted. */
  imageUrl?: string;
  text?: string;
  pageCount?: number;
  pageUrls?: string[];
  sheet?: SheetPreviewPage;
  reason?: string;
}

export interface Schedule {
  id: string;
  title: string;
  prompt: string;
  kind: "once" | "daily" | "weekdays" | "weekly" | "monthly" | "cron";
  expression: string;
  timezone: string;
  status: "active" | "paused" | "completed";
  completedAt?: number;
  nextRunAt?: number;
  lastRunAt?: number;
  deliveryTarget?: string;
  createdAt?: number;
}

export interface ScheduleRunRecord {
  id: string;
  scheduleId: string;
  ranAt: number;
  outcome: string;
  summary: string;
  scheduledFor?: number;
  taskId?: string;
  messageId?: string;
  errorCode?: string;
}

export interface TodoItem {
  id: string;
  title: string;
  category?: string;
  note?: string;
  parentId?: string;
  status: "open" | "done" | "snoozed" | "dropped";
  completedAt?: number;
  dueAt?: number;
  snoozedUntil?: number;
  createdAt?: number;
}

export interface Watcher {
  id: string;
  name: string;
  sourceKind: "http" | "web_socket" | "sse" | "webhook" | "filesystem" | "browser_cdp";
  target: string;
  conditionSummary: string;
  status: "active" | "paused" | "error";
  cooldownSec: number;
  activeWindow?: string;
  silenceTimeoutSec?: number;
  lastCheckedAt?: number;
  lastTriggeredAt?: number;
  consecutiveErrors?: number;
}

export interface WatcherHistoryRecord {
  id: string;
  watcherId: string;
  kind: string;
  summary: string;
  createdAt: number;
}

export interface WatcherDryRunResult {
  ok: boolean;
  matched: boolean;
  samplePreview: string;
  latencyMs: number;
}

export interface MemoryDocSummary {
  path: string;
  title: string;
  category: "user" | "rules" | "playbook" | "topic" | "daily";
  chars: number;
  revision: number;
  updatedAt: number;
}

export interface MemoryDocDetail {
  summary: MemoryDocSummary;
  content: string;
}

export interface MemorySnapshot {
  id: string;
  reason: string;
  docCount: number;
  createdAt: number;
}

export interface MemorySearchHit {
  path: string;
  title: string;
  snippet: string;
  score: number;
}

export interface MemoryReflectionResult {
  runId: string;
  updatedPaths: string[];
  summary: string;
  createdAt: number;
}

export interface ModelOption {
  id: string;
  label: string;
  contextWindow: number;
  supportsVision?: boolean;
}

export interface ModelProviderConfig {
  id: string;
  name: string;
  api: string;
  baseUrl: string;
  hasKey: boolean;
  enabled: boolean;
  models: ModelOption[];
}

export interface UpsertProviderRequest {
  id: string;
  name: string;
  api: string;
  baseUrl: string;
  apiKey?: string;
  enabled?: boolean;
  models: ModelOption[];
}

export interface ModelRef {
  providerId: string;
  modelId: string;
}

export type ThinkingLevelConfig = "off" | "minimal" | "low" | "medium" | "high" | "max";
export type WebSearchMode = "auto" | "native" | "tools_api" | "off";

export interface ModelRoutingConfig {
  /** Backward-compatible alias kept synchronized with `planner`. */
  primary: ModelRef;
  /** Orchestrator planner model (handles user turns, tool errors, and final synthesis). */
  planner?: ModelRef | null;
  /** Orchestrator executor model (handles healthy tool-result continuation turns). Null/omitted = same as planner. */
  executor?: ModelRef | null;
  /** Reasoning / thinking effort level (defaults to "high"). */
  thinkingLevel?: ThinkingLevelConfig;
  /** Web search integration mode (defaults to "auto", reusing the provider BYOK key whenever supported). */
  webSearch?: WebSearchMode;
}

export interface CompactionConfig {
  autoCompactPercent: number;
  keepRecentTurns: number;
}

export interface UsageDayPoint {
  day: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;
}

export interface UsageReport {
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCostUsd: number;
  daily?: UsageDayPoint[];
}

export interface McpToolInfo {
  name: string;
  description: string;
  autoApprove: boolean;
}

export interface McpServerView {
  name: string;
  description: string;
  transport: string;
  enabled: boolean;
  connected: boolean;
  autoApproveAll?: boolean;
  category: string;
  tools?: McpToolInfo[];
}

export interface SkillView {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  source?: string;
}

export interface SandboxPolicy {
  backend: string;
  denyNetwork: boolean;
  autoSnapshotBeforeWrite: boolean;
  approvalMode: string;
}

export interface TriagePolicy {
  dropSelfOrigin: boolean;
  dedupeWindowSec: number;
  threadKeyPassthrough: boolean;
}

export interface ChannelView {
  id: string;
  name: string;
  enabled: boolean;
  connected: boolean;
  emojiAckEnabled: boolean;
  pendingPairings?: number;
}

export interface RemotePairedDevice {
  deviceId: string;
  name: string;
  platform: string;
  online: boolean;
  lastSeenAt: number;
}

export interface RemoteStatusView {
  enabled: boolean;
  relayUrl: string;
  relayConnected: boolean;
  lanAddresses: string[];
  onlineDevices: number;
  pendingPairings: number;
  devices?: RemotePairedDevice[];
}

export interface RemotePairingSession {
  sessionId: string;
  manualCode: string;
  qrUri: string;
  expiresAt: number;
}

export interface ServerCapabilities {
  multiUser: boolean;
  e2eeRemote: boolean;
  localCua: boolean;
  localFsWatcher: boolean;
  speechTranscribeReady: boolean;
}

export interface UserProfile {
  userName: string;
  assistantName: string;
  communicationStyle: string;
  onboardingCompleted: boolean;
}

export interface UpdateProfileRequest {
  userName?: string;
  assistantName?: string;
  communicationStyle?: string;
  onboardingCompleted?: boolean;
}

export interface BootstrapResponse {
  version: string;
  serverMode: ServerMode;
  isMock: boolean;
  capabilities: ServerCapabilities;
  profile: UserProfile;
  remoteStatus: RemoteStatusView;
  accountId?: string;
  workspaceId?: string;
  role?: AccountRole;
  authMode?: AuthMode;
  modelConfigLocked?: boolean;
  quota?: AccountQuotaView;
  embedEnabled?: boolean;
}

export interface ProviderTestResult {
  ok: boolean;
  providerId?: string;
  status?: number | null;
  latencyMs?: number;
  error?: string;
  message?: string;
}

export interface DiscoverModelsRequest {
  api: string;
  baseUrl: string;
  apiKey?: string;
  providerId?: string;
}

export interface DiscoverModelsResult {
  ok: boolean;
  models: ModelOption[];
  status?: number | null;
  latencyMs?: number;
  error?: string;
}

export interface ApiErrorBody {
  status: number;
  error: string;
  code?: string;
  requestId?: string;
  quota?: AccountQuotaView;
  maxBytes?: number;
}

/** Single unified Server -> Client real-time event stream (`GET /v1/events`).
 * Note: ServerEvent payload top-level keys are snake_case matching Rust `oka-protocol`. */
export type ServerEvent =
  | {
      type: "hello";
      payload: {
        server_mode: ServerMode;
        is_mock: boolean;
        capabilities: ServerCapabilities;
        active_task_ids: string[];
        resyncRequired?: boolean;
      };
    }
  | { type: "message.upsert"; payload: { message: ChatMessage } }
  | {
      type: "message.reaction";
      payload: {
        message_id: string;
        thread_id?: string;
        reaction_version?: number;
        reactions: MessageReaction[];
      };
    }
  | { type: "task.progress"; payload: { task: TaskSummary } }
  | { type: "decision.open"; payload: { decision: DecisionCard } }
  | { type: "decision.resolved"; payload: { decision: DecisionCard } }
  | {
      type: "inbox.updated";
      payload: { task_id: string; thread_id?: string; items: InboxItem[] };
    }
  | { type: "artifact.published"; payload: { artifact: Artifact } }
  | { type: "schedule.changed"; payload: { schedule_id: string; action: string } }
  | { type: "watcher.event"; payload: { watcher_id: string; kind: string; summary: string } }
  | { type: "memory.changed"; payload: { path: string; revision: number; source: string } }
  | { type: "system.status"; payload: { channels: ChannelView[]; remote: RemoteStatusView } }
  | {
      type: "thread.changed";
      payload: { thread_id: string; action: string; thread?: ChatThread };
    }
  | { type: "todo.changed"; payload: { todo_id: string; action: string } }
  | { type: "artifact.removed"; payload: { artifact_id: string; thread_id?: string } };
