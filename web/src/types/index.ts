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
export type ThinkingLevelConfig = "off" | "minimal" | "low" | "medium" | "high" | "max";
export type WebSearchMode = "auto" | "native" | "tools_api" | "off";
export type ConnectorTransport = "http" | "mcp_http" | "mcp_stdio" | "cli_helper";
export type PermissionAction = "allow" | "ask" | "deny";
export type ChannelProviderId = "feishu" | "wechat";

export type MarketAuthFlow =
  | "none"
  | "api_key"
  | "oauth_redirect"
  | "delegated_auth"
  | "cli_local"
  | "custom_endpoint";

export interface ServerCapabilities {
  multiUser: boolean;
  localCua: boolean;
  localFsWatcher: boolean;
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

export interface AccountQuotaView {
  tokenLimit?: number | null;
  tokenUsed: number;
  tokenRemaining?: number | null;
  unlimited: boolean;
  budgetUsdMicros?: number | null;
  spentUsdMicros?: number;
  remainingUsdMicros?: number | null;
  remainingPercent?: number;
  billingMonth?: string;
  inputTokensUsed?: number;
  outputTokensUsed?: number;
  cacheReadTokensUsed?: number;
  cacheWriteTokensUsed?: number;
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
  budgetUsdMicros?: number;
  budgetUsd?: number;
  unlimited?: boolean;
  workspaceId?: string;
}

export interface UpdateAccountRequest {
  enabled?: boolean;
  role?: AccountRole;
  tokenLimit?: number;
  budgetUsdMicros?: number;
  budgetUsd?: number;
  unlimited?: boolean;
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

export interface RegisterRequest {
  username: string;
  password: string;
  inviteCode?: string;
}

export interface BootstrapResponse {
  version: string;
  serverMode: ServerMode;
  capabilities: ServerCapabilities;
  profile: UserProfile;
  accountId?: string;
  workspaceId?: string;
  role?: AccountRole;
  authMode?: AuthMode;
  modelConfigLocked?: boolean;
  quota?: AccountQuotaView;
  embedEnabled?: boolean;
  frameAncestors?: string[];
  debugMode?: boolean;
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
}

export type MessageBlock =
  | { type: "text"; markdown: string }
  | { type: "table"; title?: string; headers: string[]; rows: string[][] }
  | {
      type: "artifact";
      artifact_id: string;
      artifactId?: string;
      title: string;
      kind: ArtifactKind;
      mime: string;
      size: number;
      snapshot_id?: string;
    }
  | { type: "image"; artifact_id: string; artifactId?: string; url: string; alt?: string; width?: number; height?: number }
  | { type: "video"; artifact_id: string; artifactId?: string; url: string; title?: string; duration_sec?: number }
  | {
      type: "tool_capsule";
      tool_name: string;
      toolName?: string;
      label: string;
      state: "running" | "done" | "failed";
      detail?: string;
      call_id?: string;
      callId?: string;
    }
  | { type: "decision_ref"; decision_id: string; decisionId?: string };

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
  action: "resolved" | (string & {});
  messageId?: string;
  threadId?: string;
  taskId?: string;
  inboxId?: string;
  decisionId?: string;
}

export interface TaskSummary {
  taskId: string;
  title: string;
  state: TaskState;
  stepLabel: string;
  progress?: number;
  updatedAt: number;
  threadId?: string;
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

export interface InboxItem {
  id: string;
  taskId: string;
  text: string;
  kind: InboxKind;
  threadId?: string;
  createdAt: number;
}

export interface ReactionUpdateResponse {
  messageId: string;
  threadId?: string;
  reactionVersion?: number;
  reactions: MessageReaction[];
}

export interface ChatSnapshotResponse {
  threadId?: string;
  messages: ChatMessage[];
  tasks: TaskSummary[];
  decisions: DecisionCard[];
  inbox?: InboxItem[];
  snapshotSeq?: number;
  lastEventSeq?: number;
}

export interface Artifact {
  id: string;
  title: string;
  kind: ArtifactKind;
  mime: string;
  size: number;
  source?: "assistant" | "user";
  threadId?: string;
  messageId?: string;
  snapshotId?: string;
  downloadUrl?: string;
  previewUrl?: string;
  createdAt: number;
}

export interface SheetPreviewPage {
  artifactId?: string;
  name?: string;
  sheetNames?: string[];
  sheetIndex?: number;
  headers: string[];
  rows: string[][];
  offset?: number;
  totalRows?: number;
  hasMore?: boolean;
}

export interface PreviewSheet {
  name?: string;
  sheetNames?: string[];
  headers: string[];
  rows: string[][];
}

export interface PreviewPage {
  page: number;
  title?: string;
  text?: string;
  imageUrl?: string;
}

export interface DocumentPreviewPayload {
  artifactId: string;
  title: string;
  mode: ArtifactPreviewMode;
  mime: string;
  markdown?: string;
  text?: string;
  html?: string;
  imageUrl?: string;
  videoUrl?: string;
  pdfUrl?: string;
  downloadUrl?: string;
  sheet?: SheetPreviewPage;
  sheets?: PreviewSheet[];
  sheetNames?: string[];
  pages?: PreviewPage[];
  reason?: string;
}

export interface WorkspaceSnapshot {
  id: string;
  label: string;
  autoPreWrite?: boolean;
  filesChanged?: number;
  createdAt: number;
  fileCount?: number;
}

export type ScheduleKind = "once" | "daily" | "weekdays" | "weekly" | "monthly" | "cron";

export interface ActiveHours {
  start: string;
  end: string;
}

export interface Schedule {
  id: string;
  title: string;
  prompt: string;
  kind: ScheduleKind;
  expression: string;
  timezone: string;
  status: "active" | "paused" | "completed";
  completedAt?: number | null;
  nextRunAt?: number | null;
  lastRunAt?: number | null;
  deliveryTarget?: string | null;
  activeHours?: ActiveHours | null;
  autoDeliverIm?: boolean | null;
  createdAt?: number;
}

export interface CreateScheduleRequest {
  title: string;
  prompt: string;
  kind: ScheduleKind;
  expression: string;
  timezone?: string;
  deliveryTarget?: string | null;
  activeHours?: ActiveHours | null;
  autoDeliverIm?: boolean;
}

export interface UpdateScheduleRequest {
  kind?: ScheduleKind;
  title?: string;
  prompt?: string;
  status?: "active" | "paused" | "completed";
  expression?: string;
  timezone?: string;
  activeHours?: ActiveHours | null;
  clearActiveHours?: boolean;
  autoDeliverIm?: boolean;
  deliveryTarget?: string | null;
}

export interface ScheduleRun {
  id: string;
  scheduleId: string;
  ranAt: number;
  outcome: string;
  summary?: string;
  scheduledFor?: number | null;
  taskId?: string | null;
  messageId?: string | null;
  errorCode?: string | null;
  status?: string;
  startedAt?: number;
  finishedAt?: number;
}

export type TodoStatus = "open" | "done" | "snoozed" | "dropped";

export interface TodoItem {
  id: string;
  title: string;
  status: TodoStatus;
  note?: string | null;
  category?: string | null;
  parentId?: string | null;
  completedAt?: number | null;
  dueAt?: number | null;
  snoozedUntil?: number | null;
  createdAt?: number;
  completed?: boolean;
  notes?: string;
  priority?: "low" | "normal" | "high";
}

export interface WatcherItem {
  id: string;
  name: string;
  sourceKind: string;
  target: string;
  conditionSummary: string;
  status: string;
  cooldownSec?: number;
  activeWindow?: string | null;
  silenceTimeoutSec?: number | null;
  lastCheckedAt?: number | null;
  lastTriggeredAt?: number | null;
  consecutiveErrors?: number;
  title?: string;
  kind?: string;
  condition?: string;
  enabled?: boolean;
  createdAt?: number;
}

export interface WatcherHistoryEntry {
  id: string;
  watcherId: string;
  kind: string;
  summary: string;
  createdAt: number;
  triggeredAt?: number;
}

export interface WatcherDryRunResult {
  ok: boolean;
  matched: boolean;
  samplePreview: string;
  latencyMs: number;
  summary?: string;
}

export interface MemoryDocSummary {
  path: string;
  title?: string;
  category?: string;
  chars?: number;
  revision: number;
  updatedAt: number;
  size?: number;
}

export interface MemoryDocDetail {
  summary?: MemoryDocSummary;
  path?: string;
  content: string;
  revision?: number;
  updatedAt?: number;
}

export interface MemorySnapshot {
  id: string;
  reason: string;
  docCount: number;
  createdAt: number;
  label?: string;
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
  models?: ModelOption[];
}

export interface ModelRef {
  providerId: string;
  modelId: string;
}

export interface ModelRoutingConfig {
  primary?: ModelRef | null;
  planner?: ModelRef | null;
  executor?: ModelRef | null;
  fallback?: ModelRef | null;
  thinkingLevel?: ThinkingLevelConfig;
  webSearch?: WebSearchMode;
}

export interface CompactionConfig {
  autoCompactPercent: number;
  keepRecentTurns: number;
  enabled?: boolean;
  thresholdRatio?: number;
  keepRecentMessages?: number;
}

export interface UsageReport {
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens?: number;
  totalCostUsd: number;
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

export interface SkillView {
  id: string;
  name: string;
  title?: string;
  description: string;
  enabled: boolean;
  source?: string;
  category?: string;
  protectedPaths?: string[];
}

export interface SkillDetailView {
  id: string;
  name: string;
  title: string;
  description: string;
  category: string;
  includeInPrompt: boolean;
  enabled: boolean;
  aliases: string[];
  source: string;
  manualMarkdown: string;
  references: string[];
  protectedPaths?: string[];
}

export interface UpsertSkillRequest {
  name: string;
  title?: string;
  description?: string;
  category?: string;
  includeInPrompt?: boolean;
  enabled?: boolean;
  aliases?: string[];
  manualMarkdown?: string;
  protectedPaths?: string[];
}

export interface MarketConfigField {
  key: string;
  label: string;
  fieldType: "text" | "secret" | "url" | "select" | "boolean" | string;
  required: boolean;
  placeholder?: string;
  description?: string;
  defaultValue?: string;
  options?: string[];
}

export interface MarketConnectorEntry {
  id: string;
  title: string;
  description: string;
  category: string;
  transport: ConnectorTransport;
  authFlow: MarketAuthFlow;
  authNote?: string;
  authUrl?: string;
  endpoint?: string;
  command?: string;
  args?: string[];
  allowedDomains?: string[];
  authHeader: string;
  authPrefix: string;
  aliases?: string[];
  installFields?: MarketConfigField[];
  featured: boolean;
  installed: boolean;
  connected: boolean;
  exampleQueries?: string[];
}

export interface MarketCatalogResponse {
  categories: string[];
  total: number;
  items: MarketConnectorEntry[];
}

export interface ConnectorToolMeta {
  name: string;
  description?: string;
  access: "read" | "write" | string;
  destructiveHint?: boolean;
  requiresConfirmation?: boolean;
  source?: string;
}

export interface ConnectorTestResult {
  ok: boolean;
  message?: string;
  error?: string;
  tools?: Array<string | { name: string; description?: string }>;
  toolMetas?: ConnectorToolMeta[];
}

export interface MarketInstallRequest {
  id: string;
  fields: Record<string, string>;
  enabled?: boolean;
  readPolicy?: PermissionAction;
  writePolicy?: PermissionAction;
  defaultPolicy?: PermissionAction;
  methodPolicies?: Record<string, PermissionAction>;
}

export interface MarketInstallResponse {
  ok: boolean;
  connector: ConnectorView;
  authFlow: MarketAuthFlow;
  nextAction?: string;
  authUrl?: string;
  message: string;
}

export interface ConnectorView {
  id: string;
  title: string;
  description: string;
  transport: ConnectorTransport;
  endpoint?: string | null;
  command?: string | null;
  includeInPrompt: boolean;
  requireAuth: boolean;
  enabled: boolean;
  connected: boolean;
  aliases: string[];
  allowedDomains: string[];
  authVaultKey?: string | null;
  onlyReviewedTools: boolean;
  reviewedTools: string[];
  readPolicy?: PermissionAction;
  writePolicy?: PermissionAction;
  discoveredTools?: ConnectorToolMeta[];
  methodPolicies: Record<string, PermissionAction>;
  source: string;
}

export interface UpsertConnectorRequest {
  id: string;
  title: string;
  description: string;
  transport: ConnectorTransport;
  endpoint?: string;
  command?: string;
  args?: string[];
  includeInPrompt?: boolean;
  requireAuth?: boolean;
  enabled?: boolean;
  aliases?: string[];
  allowedDomains?: string[];
  authVaultKey?: string;
  authHeader?: string;
  authPrefix?: string;
  apiKey?: string;
  onlyReviewedTools?: boolean;
  reviewedTools?: string[];
  readPolicy?: PermissionAction;
  writePolicy?: PermissionAction;
  methodPolicies?: Record<string, PermissionAction>;
  manualMarkdown?: string;
}

export interface VaultSecretMeta {
  name: string;
}

export interface SandboxPolicy {
  backend: string;
  denyNetwork: boolean;
  autoSnapshotBeforeWrite: boolean;
  approvalMode: "strict" | "ask_unsafe" | "auto_allow" | string;
}

export interface SandboxStatus {
  os: string;
  arch: string;
  effectiveBackend?: string;
  activeBackend?: string;
  configuredBackend?: string;
  engine?: string;
  bwrapAvailable?: boolean;
  bwrapHint?: string;
  nodeAvailable?: boolean;
  nodeVersion?: string;
  pythonAvailable?: boolean;
  pythonVersion?: string;
  goAvailable?: boolean;
  goPath?: string;
  goVersion?: string;
  envSanitized?: boolean;
  secretEnvIsolated?: boolean;
  secretEnvRedacted?: boolean;
  networkIsolation?: string;
  denyNetwork?: boolean;
  summary?: string;
}

export interface SandboxTestCheck {
  id: string;
  name: string;
  passed: boolean;
  detail: string;
  ok?: boolean;
  message?: string;
  durationMs?: number;
}

export interface SandboxTestResult {
  ok: boolean;
  effectiveBackend?: string;
  runtimeUsed?: string;
  engine?: string;
  activeBackend?: string;
  durationMs?: number;
  error?: string;
  checks: SandboxTestCheck[];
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
  provider?: ChannelProviderId | string;
  status?: "disconnected" | "binding" | "bound" | "online" | "offline" | string;
  boundDisplayName?: string;
  boundExternalId?: string;
  lastHeartbeatAt?: number;
  mode?: "mock" | "live" | "production" | string;
}

export interface ChannelConfigView {
  provider?: ChannelProviderId | string;
  mode?: "mock" | "live" | "production" | string;
  appId?: string;
  hasAppSecret?: boolean;
  domain?: "feishu" | "lark" | string;
  configured?: boolean;
  mockAllowed?: boolean;
}

export interface UpdateChannelConfigRequest {
  mode?: "mock" | "live" | "production" | string;
  appId?: string;
  appSecret?: string;
  domain?: "feishu" | "lark" | string;
}

export interface ChannelQrStartResponse {
  sessionId: string;
  provider: ChannelProviderId | string;
  qrPayload: string;
  qrImageDataUrl?: string;
  bindCode?: string;
  bindInstruction?: string;
  expiresAtMs: number;
  mode: "mock" | "live" | "production" | string;
}

export interface ChannelQrStatusResponse {
  sessionId: string;
  provider: ChannelProviderId | string;
  status: "pending" | "scanned" | "confirmed" | "bound" | "online" | "expired" | "cancelled" | "failed" | string;
  boundDisplayName?: string;
  error?: string;
  expiresAtMs: number;
}

export interface ChannelMockSimulateRequest {
  action: "scan" | "confirm" | "get_feishu_card" | "feishu_card_click" | "list_wechat_codes" | "wechat_text_reply" | "simulate_inbound_chat";
  sessionId?: string;
  decisionId?: string;
  optionId?: string;
  text?: string;
  externalUserId?: string;
  displayName?: string;
}

export interface WeChatPendingCode {
  code: string;
  decisionId?: string;
  decision_id?: string;
  title: string;
  prompt: string;
  expiresAtMs?: number | null;
  expires_at_ms?: number | null;
}

export interface FeishuCardRecord {
  decision_id: string;
  resolved: boolean;
  resolution_label?: string | null;
  card_json: Record<string, unknown>;
}

export interface ApiErrorBody {
  status: number;
  error: string;
  code?: string;
  requestId?: string;
  quota?: AccountQuotaView;
  maxBytes?: number;
  retryAfterSec?: number;
}

export type ServerEvent =
  | {
      type: "hello";
      payload: {
        server_mode?: ServerMode;
        capabilities?: ServerCapabilities;
        active_task_ids?: string[];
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
  | { type: "system.status"; payload: { channels: ChannelView[] } }
  | {
      type: "thread.changed";
      payload: { thread_id: string; action: string; thread?: ChatThread };
    }
  | { type: "todo.changed"; payload: { todo_id: string; action: string } }
  | { type: "artifact.removed"; payload: { artifact_id: string; thread_id?: string } }
  | { type: "resync_required"; payload?: Record<string, unknown> }
  | { type: "channel.qr_status"; payload: ChannelQrStatusResponse }
  | {
      type: "usage.updated";
      payload: {
        usage?: UsageReport;
        quota?: AccountQuotaView | null;
      };
    }
  | {
      type: "stream_delta";
      payload: {
        message_id?: string;
        messageId?: string;
        thread_id?: string;
        threadId?: string;
        delta?: string;
        thinking_delta?: string;
        thinkingDelta?: string;
        kind?: string;
      };
    };

export interface ParsedMCPServer {
  id: string;
  title: string;
  transport: ConnectorTransport;
  endpoint?: string | null;
  command?: string | null;
  args?: string[];
  authHeader?: string;
  authPrefix?: string;
  hasSecret: boolean;
  conflict: boolean;
  summary: string;
  maskedEnvKeys?: string[];
}

export interface ParseMCPRequest {
  raw: string;
}

export interface ParseMCPResponse {
  servers: ParsedMCPServer[];
  errors?: string[];
}

export interface ImportMCPRequest {
  raw: string;
  selectedIds?: string[];
  overwrite?: boolean;
  readPolicy?: PermissionAction;
  writePolicy?: PermissionAction;
}

export interface ImportMCPResponse {
  imported: ConnectorView[];
  skipped?: string[];
  errors?: string[];
}

export interface ImportSkillRequest {
  source: "markdown" | "url";
  name?: string;
  rawMarkdown?: string;
  url?: string;
  protectedPaths?: string[];
}

export interface SkillFileContentResponse {
  path: string;
  content: string;
  isMarkdown: boolean;
}

export interface ImportProvidersRequest {
  raw: string;
}

export interface ImportProvidersResponse {
  imported: ModelProviderConfig[];
  errors?: string[];
}

export interface WorkspaceLiveStatus {
  runningTasks: TaskSummary[];
  pendingDecisions: DecisionCard[];
  queuedSchedules: number;
  activeChannels: string[];
}

export interface PluginShowcaseMedia {
  type: "image";
  url: string;
  alt?: string;
}

export interface PluginShowcaseItem {
  id: string;
  text: string;
  query: string;
  media?: PluginShowcaseMedia;
}

export interface PluginBundleView {
  id: string;
  name: string;
  displayName: string;
  version: string;
  description: string;
  author: string;
  category: string;
  iconUrl?: string;
  enabled: boolean;
  source: "builtin" | "bundle" | string;
  contentDigest?: string;
  connectorIds: string[];
  skillIds: string[];
  hostBindings?: string[];
  exampleQueries?: string[];
  showcases?: PluginShowcaseItem[];
  installedAt: number;
}

export interface ImportPluginBundleRequest {
  manifestJson: string;
  mcpJson?: string;
  skillMarkdown?: string;
}

export const STORAGE_KEYS = {
  SERVER_URL: "oka.serverUrl.v1",
  AUTH_TOKEN: "oka.auth.token",
  AUTH_MODE: "oka.auth.mode",
  BYOK_PROVIDERS: "oka.byok.providers.v1",
  BYOK_KEYS: "oka.byok.keys.v1",
  BYOK_ROUTING: "oka.byok.routing.v1",
  BYOK_USAGE: "oka.byok.usage.v1",
  LOCAL_THREADS: "oka.local.threads.v2",
  LOCAL_DATA: "oka.local.data.v2",
  THEME: "oka.theme",
  FONT_SCALE: "oka.fontScale",
  KEEP_THREADS: "oka.keepThreads",
} as const;
