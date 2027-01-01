import type {
  AccountView,
  Artifact,
  AuthMeResponse,
  BootstrapResponse,
  ChannelConfigView,
  ChannelMockSimulateRequest,
  ChannelProviderId,
  ChannelQrStartResponse,
  ChannelQrStatusResponse,
  ChannelView,
  ChatAttachmentRef,
  ChatMessage,
  ChatSnapshotResponse,
  ChatThread,
  CompactionConfig,
  ConnectorTestResult,
  ConnectorView,
  CreateAccountRequest,
  CreateScheduleRequest,
  DiscoverModelsRequest,
  DiscoverModelsResult,
  DocumentPreviewPayload,
  ImportMCPRequest,
  ImportMCPResponse,
  ImportPluginBundleRequest,
  ImportProvidersRequest,
  ImportProvidersResponse,
  ImportSkillRequest,
  LoginResponse,
  MarketCatalogResponse,
  MarketConnectorEntry,
  MarketInstallRequest,
  MarketInstallResponse,
  MemoryDocDetail,
  MemoryDocSummary,
  MemorySnapshot,
  ModelProviderConfig,
  ModelRoutingConfig,
  ParseMCPRequest,
  ParseMCPResponse,
  PluginBundleView,
  PromoteMode,
  ProviderTestResult,
  ReactionUpdateResponse,
  RegisterRequest,
  ResolveDecisionRequest,
  SandboxPolicy,
  SandboxStatus,
  SandboxTestResult,
  Schedule,
  ScheduleRun,
  SearchResponse,
  SendMessageRequest,
  SendMessageResponse,
  SkillDetailView,
  SkillFileContentResponse,
  SkillView,
  TodoItem,
  TriagePolicy,
  UpdateAccountRequest,
  UpdateChannelConfigRequest,
  UpdateProfileRequest,
  UpdateScheduleRequest,
  UpsertConnectorRequest,
  UpsertProviderRequest,
  UpsertSkillRequest,
  UsageReport,
  VaultSecretMeta,
  WatcherDryRunResult,
  WatcherHistoryEntry,
  WatcherItem,
  WorkspaceLiveStatus,
  WorkspaceSnapshot,
} from "../types/index.ts";
import { apiRequest, type HttpContext } from "./http.ts";

export function createEndpoints(ctx: HttpContext) {
  return {
    // System & Auth
    health: () => apiRequest<{ ok?: boolean; status?: string }>(ctx, "/health", {}, { skipAuth: true, timeoutMs: 2000 }),
    bootstrap: (baseOverride?: string) =>
      apiRequest<BootstrapResponse>(ctx, "/v1/bootstrap", {}, { skipAuth: true, timeoutMs: 3000, baseOverride }),
    login: (username: string, password: string) =>
      apiRequest<LoginResponse>(
        ctx,
        "/v1/auth/login",
        { method: "POST", body: JSON.stringify({ username, password }) },
        { skipAuth: true },
      ),
    register: (req: RegisterRequest) =>
      apiRequest<LoginResponse>(
        ctx,
        "/v1/auth/register",
        { method: "POST", body: JSON.stringify(req) },
        { skipAuth: true },
      ),
    logout: () => apiRequest<{ ok: boolean }>(ctx, "/v1/auth/logout", { method: "POST" }),
    me: () => apiRequest<AuthMeResponse>(ctx, "/v1/auth/me"),
    updateProfile: (req: UpdateProfileRequest) =>
      apiRequest<{ ok?: boolean }>(ctx, "/v1/profile", { method: "PATCH", body: JSON.stringify(req) }),

    // Admin RBAC
    listUsers: () => apiRequest<AccountView[]>(ctx, "/v1/admin/users"),
    createUser: (req: CreateAccountRequest) =>
      apiRequest<AccountView>(ctx, "/v1/admin/users", { method: "POST", body: JSON.stringify(req) }),
    updateUser: (id: string, req: UpdateAccountRequest) =>
      apiRequest<AccountView>(ctx, `/v1/admin/users/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(req) }),
    deleteUser: (id: string) =>
      apiRequest<{ ok: boolean }>(ctx, `/v1/admin/users/${encodeURIComponent(id)}`, { method: "DELETE" }),
    resetUserPassword: (id: string, password: string) =>
      apiRequest<{ ok: boolean }>(ctx, `/v1/admin/users/${encodeURIComponent(id)}/password`, { method: "POST", body: JSON.stringify({ password }) }),
    setUserQuota: (id: string, req: Partial<UpdateAccountRequest>) =>
      apiRequest<AccountView>(ctx, `/v1/admin/users/${encodeURIComponent(id)}/quota`, { method: "PATCH", body: JSON.stringify(req) }),

    // Chat & Threads
    chatSnapshot: (threadId?: string) =>
      apiRequest<ChatSnapshotResponse>(ctx, threadId && threadId !== "main" ? `/v1/chat/snapshot?threadId=${encodeURIComponent(threadId)}` : "/v1/chat/snapshot"),
    sendChat: (req: SendMessageRequest) =>
      apiRequest<SendMessageResponse>(ctx, "/v1/chat/send", { method: "POST", body: JSON.stringify(req) }),
    stopChat: (threadId?: string) =>
      apiRequest<{ ok: boolean }>(ctx, "/v1/chat/stop", { method: "POST", body: JSON.stringify(threadId ? { threadId } : {}) }),
    compactChat: (threadId?: string) =>
      apiRequest<{ ok: boolean }>(ctx, "/v1/chat/compact", { method: "POST", body: JSON.stringify(threadId ? { threadId } : {}) }),
    resetChat: () => apiRequest<{ ok: boolean }>(ctx, "/v1/chat/reset", { method: "POST" }),
    listThreads: () => apiRequest<{ items?: ChatThread[] } | ChatThread[]>(ctx, "/v1/threads"),
    createThread: (title?: string) =>
      apiRequest<ChatThread>(ctx, "/v1/threads", { method: "POST", body: JSON.stringify({ title: title || "新旁聊" }) }),
    updateThread: (id: string, patch: Partial<Pick<ChatThread, "title" | "pinned" | "archived">>) =>
      apiRequest<ChatThread>(ctx, `/v1/threads/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
    deleteThread: (id: string) =>
      apiRequest<{ ok: boolean }>(ctx, `/v1/threads/${encodeURIComponent(id)}`, { method: "DELETE" }),
    threadMessages: (id: string) =>
      apiRequest<{ items?: ChatMessage[] } | ChatMessage[]>(ctx, `/v1/threads/${encodeURIComponent(id)}/messages`),
    search: (q: string, signal?: AbortSignal) =>
      apiRequest<SearchResponse>(ctx, `/v1/search?q=${encodeURIComponent(q)}`, { signal }),
    toggleReaction: (messageId: string, emoji: string) =>
      apiRequest<ReactionUpdateResponse>(ctx, `/v1/messages/${encodeURIComponent(messageId)}/reactions`, { method: "POST", body: JSON.stringify({ emoji }) }),
    promoteInbox: (taskId: string, inboxId: string, mode: PromoteMode) =>
      apiRequest<{ ok: boolean }>(ctx, `/v1/tasks/${encodeURIComponent(taskId)}/inbox/${encodeURIComponent(inboxId)}/promote`, { method: "POST", body: JSON.stringify({ mode }) }),
    resolveDecision: (decisionId: string, req: ResolveDecisionRequest) =>
      apiRequest<{ ok: boolean }>(ctx, `/v1/decisions/${encodeURIComponent(decisionId)}/resolve`, { method: "POST", body: JSON.stringify(req) }),
    listSnapshots: () => apiRequest<WorkspaceSnapshot[]>(ctx, "/v1/snapshots"),
    restoreSnapshot: (id: string) =>
      apiRequest<{ ok: boolean }>(ctx, `/v1/snapshots/${encodeURIComponent(id)}/restore`, { method: "POST" }),

    // Uploads & Artifacts
    uploadFile: async (file: File) => {
      const form = new FormData();
      form.append("file", file);
      return apiRequest<ChatAttachmentRef>(ctx, "/v1/uploads", { method: "POST", body: form });
    },
    listArtifacts: () => apiRequest<Artifact[]>(ctx, "/v1/artifacts"),
    deleteArtifact: (id: string) => apiRequest<{ ok: boolean }>(ctx, `/v1/artifacts/${encodeURIComponent(id)}`, { method: "DELETE" }),
    batchDeleteArtifacts: (ids: string[]) =>
      apiRequest<{ ok: boolean }>(ctx, "/v1/artifacts/batch-delete", { method: "POST", body: JSON.stringify({ ids }) }),
    previewArtifact: (id: string, opts?: { sheetIndex?: number; offset?: number; limit?: number }) => {
      const sp = new URLSearchParams();
      if (opts?.sheetIndex != null) sp.set("sheetIndex", String(opts.sheetIndex));
      if (opts?.offset != null) sp.set("offset", String(opts.offset));
      if (opts?.limit != null) sp.set("limit", String(opts.limit));
      const qs = sp.toString();
      return apiRequest<DocumentPreviewPayload>(ctx, `/v1/artifacts/${encodeURIComponent(id)}/preview${qs ? `?${qs}` : ""}`);
    },

    // Automation
    workspaceStatus: () => apiRequest<WorkspaceLiveStatus>(ctx, "/v1/workspace/status"),
    listSchedules: () => apiRequest<Schedule[]>(ctx, "/v1/schedules"),
    createSchedule: (req: Partial<CreateScheduleRequest & Schedule>) =>
      apiRequest<Schedule>(ctx, "/v1/schedules", { method: "POST", body: JSON.stringify(req) }),
    updateSchedule: (id: string, req: Partial<UpdateScheduleRequest & Schedule>) =>
      apiRequest<Schedule>(ctx, `/v1/schedules/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(req) }),
    deleteSchedule: (id: string) => apiRequest<{ ok: boolean }>(ctx, `/v1/schedules/${encodeURIComponent(id)}`, { method: "DELETE" }),
    listScheduleRuns: (id: string) => apiRequest<ScheduleRun[]>(ctx, `/v1/schedules/${encodeURIComponent(id)}/runs`),
    listTodos: () => apiRequest<TodoItem[]>(ctx, "/v1/todos"),
    createTodo: (req: Partial<TodoItem>) => apiRequest<TodoItem>(ctx, "/v1/todos", { method: "POST", body: JSON.stringify(req) }),
    updateTodo: (id: string, req: Partial<TodoItem>) => apiRequest<TodoItem>(ctx, `/v1/todos/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(req) }),
    deleteTodo: (id: string) => apiRequest<{ ok: boolean }>(ctx, `/v1/todos/${encodeURIComponent(id)}`, { method: "DELETE" }),
    listWatchers: () => apiRequest<WatcherItem[]>(ctx, "/v1/watchers"),
    createWatcher: (req: Partial<WatcherItem>) => apiRequest<WatcherItem>(ctx, "/v1/watchers", { method: "POST", body: JSON.stringify(req) }),
    updateWatcher: (id: string, req: Partial<WatcherItem>) => apiRequest<WatcherItem>(ctx, `/v1/watchers/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(req) }),
    deleteWatcher: (id: string) => apiRequest<{ ok: boolean }>(ctx, `/v1/watchers/${encodeURIComponent(id)}`, { method: "DELETE" }),
    dryRunWatcher: (req: Partial<WatcherItem>) =>
      apiRequest<WatcherDryRunResult>(ctx, "/v1/watchers/dry-run", { method: "POST", body: JSON.stringify(req) }),
    listWatcherHistory: (id: string) => apiRequest<WatcherHistoryEntry[]>(ctx, `/v1/watchers/${encodeURIComponent(id)}/history`),

    // Memory
    listMemoryDocs: () => apiRequest<MemoryDocSummary[]>(ctx, "/v1/memory/docs"),
    readMemoryDoc: (path: string, signal?: AbortSignal) =>
      apiRequest<MemoryDocDetail>(ctx, `/v1/memory/docs/${encodeURIComponent(path)}`, { signal }),
    writeMemoryDoc: (path: string, content: string) =>
      apiRequest<MemoryDocDetail>(ctx, `/v1/memory/docs/${encodeURIComponent(path)}`, { method: "PUT", body: JSON.stringify({ content }) }),
    deleteMemoryDoc: (path: string) => apiRequest<{ ok: boolean }>(ctx, `/v1/memory/docs/${encodeURIComponent(path)}`, { method: "DELETE" }),
    searchMemory: (q: string) => apiRequest<MemoryDocSummary[]>(ctx, `/v1/memory/search?q=${encodeURIComponent(q)}`),
    reflectMemory: () => apiRequest<{ ok: boolean; summary?: string }>(ctx, "/v1/memory/reflect", { method: "POST" }),
    listMemorySnapshots: () => apiRequest<MemorySnapshot[]>(ctx, "/v1/memory/snapshots"),
    rollbackMemory: (id: string) => apiRequest<{ ok: boolean }>(ctx, `/v1/memory/snapshots/${encodeURIComponent(id)}/rollback`, { method: "POST" }),

    // Models & Usage
    listProviders: () => apiRequest<ModelProviderConfig[]>(ctx, "/v1/models/providers"),
    upsertProvider: (req: UpsertProviderRequest) =>
      apiRequest<ModelProviderConfig>(ctx, `/v1/models/providers/${encodeURIComponent(req.id)}`, { method: "PUT", body: JSON.stringify(req) }),
    deleteProvider: (id: string) => apiRequest<{ ok: boolean }>(ctx, `/v1/models/providers/${encodeURIComponent(id)}`, { method: "DELETE" }),
    testProvider: (id: string) => apiRequest<ProviderTestResult>(ctx, `/v1/models/providers/${encodeURIComponent(id)}/test`, { method: "POST" }),
    discoverModels: (req: DiscoverModelsRequest) =>
      apiRequest<DiscoverModelsResult>(ctx, "/v1/models/discover", { method: "POST", body: JSON.stringify(req) }),
    importProviders: (req: ImportProvidersRequest) =>
      apiRequest<ImportProvidersResponse>(ctx, "/v1/models/providers/import", { method: "POST", body: JSON.stringify(req) }),
    getRouting: () => apiRequest<ModelRoutingConfig>(ctx, "/v1/models/routing"),
    putRouting: (req: ModelRoutingConfig) => apiRequest<ModelRoutingConfig>(ctx, "/v1/models/routing", { method: "PUT", body: JSON.stringify(req) }),
    getCompaction: () => apiRequest<CompactionConfig>(ctx, "/v1/models/compaction"),
    putCompaction: (req: CompactionConfig) => apiRequest<CompactionConfig>(ctx, "/v1/models/compaction", { method: "PUT", body: JSON.stringify(req) }),
    usageReport: () => apiRequest<UsageReport>(ctx, "/v1/usage/report"),

    // Connectors & Market
    listConnectors: () => apiRequest<ConnectorView[]>(ctx, "/v1/connectors"),
    upsertConnector: (req: UpsertConnectorRequest) => apiRequest<ConnectorView>(ctx, "/v1/connectors", { method: "POST", body: JSON.stringify(req) }),
    deleteConnector: (id: string) => apiRequest<{ ok: boolean }>(ctx, `/v1/connectors/${encodeURIComponent(id)}`, { method: "DELETE" }),
    toggleConnector: (id: string) =>
      apiRequest<ConnectorView | (Partial<ConnectorView> & { id: string; enabled: boolean })>(ctx, `/v1/connectors/${encodeURIComponent(id)}/toggle`, { method: "POST" }),
    testConnector: (id: string) => apiRequest<ConnectorTestResult>(ctx, `/v1/connectors/${encodeURIComponent(id)}/test`, { method: "POST" }),
    parseMCP: (req: ParseMCPRequest) =>
      apiRequest<ParseMCPResponse>(ctx, "/v1/connectors/parse-mcp", { method: "POST", body: JSON.stringify(req) }),
    importMCP: (req: ImportMCPRequest) =>
      apiRequest<ImportMCPResponse>(ctx, "/v1/connectors/import-mcp", { method: "POST", body: JSON.stringify(req) }),
    listMarketConnectors: (params: { q?: string; category?: string; featured?: boolean; installed?: boolean; limit?: number } = {}, signal?: AbortSignal) => {
      const sp = new URLSearchParams();
      if (params.q) sp.set("q", params.q);
      if (params.category) sp.set("category", params.category);
      if (params.featured) sp.set("featured", "true");
      if (params.installed) sp.set("installed", "true");
      if (params.limit) sp.set("limit", String(params.limit));
      const qs = sp.toString();
      return apiRequest<MarketCatalogResponse>(ctx, `/v1/market/connectors${qs ? `?${qs}` : ""}`, { signal });
    },
    getMarketConnector: (id: string) => apiRequest<MarketConnectorEntry>(ctx, `/v1/market/connectors/${encodeURIComponent(id)}`),
    installMarketConnector: (req: MarketInstallRequest) =>
      apiRequest<MarketInstallResponse>(ctx, "/v1/market/connectors/install", { method: "POST", body: JSON.stringify(req) }),
    uninstallMarketConnector: (id: string) => apiRequest<{ ok: boolean }>(ctx, `/v1/market/connectors/${encodeURIComponent(id)}`, { method: "DELETE" }),

    // Skills & Vault
    listSkills: () => apiRequest<SkillView[]>(ctx, "/v1/skills"),
    getSkill: (id: string) => apiRequest<SkillDetailView>(ctx, `/v1/skills/${encodeURIComponent(id)}`),
    upsertSkill: (req: Partial<UpsertSkillRequest & SkillDetailView>) => apiRequest<SkillDetailView>(ctx, "/v1/skills", { method: "POST", body: JSON.stringify(req) }),
    importSkill: (req: ImportSkillRequest | FormData) =>
      req instanceof FormData
        ? apiRequest<SkillDetailView>(ctx, "/v1/skills/import", { method: "POST", body: req })
        : apiRequest<SkillDetailView>(ctx, "/v1/skills/import", { method: "POST", body: JSON.stringify(req) }),
    getSkillFile: (id: string, filePath: string) => {
      const encodedPath = filePath.split("/").map(encodeURIComponent).join("/");
      return apiRequest<SkillFileContentResponse>(
        ctx,
        `/v1/skills/${encodeURIComponent(id)}/files/${encodedPath}`,
      );
    },
    deleteSkill: (id: string) => apiRequest<{ ok: boolean }>(ctx, `/v1/skills/${encodeURIComponent(id)}`, { method: "DELETE" }),
    toggleSkill: (id: string) =>
      apiRequest<SkillView | (Partial<SkillView> & { id: string; enabled: boolean })>(ctx, `/v1/skills/${encodeURIComponent(id)}/toggle`, { method: "POST" }),
    listPlugins: () => apiRequest<PluginBundleView[]>(ctx, "/v1/plugins"),
    getPlugin: (id: string) => apiRequest<PluginBundleView>(ctx, `/v1/plugins/${encodeURIComponent(id)}`),
    importPlugin: (req: ImportPluginBundleRequest | FormData) =>
      req instanceof FormData
        ? apiRequest<PluginBundleView>(ctx, "/v1/plugins/import", { method: "POST", body: req })
        : apiRequest<PluginBundleView>(ctx, "/v1/plugins/import", { method: "POST", body: JSON.stringify(req) }),
    togglePlugin: (id: string) =>
      apiRequest<PluginBundleView | (Partial<PluginBundleView> & { id: string; enabled: boolean })>(ctx, `/v1/plugins/${encodeURIComponent(id)}/toggle`, { method: "POST" }),
    deletePlugin: (id: string) => apiRequest<{ ok: boolean }>(ctx, `/v1/plugins/${encodeURIComponent(id)}`, { method: "DELETE" }),
    listVaultSecrets: () => apiRequest<VaultSecretMeta[]>(ctx, "/v1/vault/secrets"),
    putVaultSecret: (name: string, value: string) =>
      apiRequest<{ ok: boolean }>(ctx, `/v1/vault/secrets/${encodeURIComponent(name)}`, { method: "PUT", body: JSON.stringify({ value }) }),
    deleteVaultSecret: (name: string) => apiRequest<{ ok: boolean }>(ctx, `/v1/vault/secrets/${encodeURIComponent(name)}`, { method: "DELETE" }),

    // Policies & Channels
    getSandbox: () => apiRequest<SandboxPolicy>(ctx, "/v1/sandbox/policy"),
    putSandbox: (req: SandboxPolicy) => apiRequest<SandboxPolicy>(ctx, "/v1/sandbox/policy", { method: "PUT", body: JSON.stringify(req) }),
    getSandboxStatus: () => apiRequest<SandboxStatus>(ctx, "/v1/sandbox/status"),
    runSandboxTest: (language?: "javascript" | "python" | "shell") =>
      apiRequest<SandboxTestResult>(ctx, "/v1/sandbox/test", { method: "POST", body: JSON.stringify(language ? { language } : {}) }),
    getTriage: () => apiRequest<TriagePolicy>(ctx, "/v1/triage/policy"),
    putTriage: (req: TriagePolicy) => apiRequest<TriagePolicy>(ctx, "/v1/triage/policy", { method: "PUT", body: JSON.stringify(req) }),
    listChannels: () => apiRequest<ChannelView[]>(ctx, "/v1/channels"),
    toggleChannel: (id: string) => apiRequest<ChannelView[] | ChannelView>(ctx, `/v1/channels/${encodeURIComponent(id)}/toggle`, { method: "POST" }),
    getChannelConfig: (provider: ChannelProviderId) =>
      apiRequest<ChannelConfigView>(ctx, `/v1/channels/${encodeURIComponent(provider)}/config`),
    putChannelConfig: (provider: ChannelProviderId, req: UpdateChannelConfigRequest) =>
      apiRequest<ChannelConfigView>(ctx, `/v1/channels/${encodeURIComponent(provider)}/config`, { method: "PUT", body: JSON.stringify(req) }),
    startChannelQr: (provider: ChannelProviderId) =>
      apiRequest<ChannelQrStartResponse>(ctx, `/v1/channels/${encodeURIComponent(provider)}/qr/start`, { method: "POST" }),
    pollChannelQr: (provider: ChannelProviderId, sessionId: string) =>
      apiRequest<ChannelQrStatusResponse>(ctx, `/v1/channels/${encodeURIComponent(provider)}/qr/${encodeURIComponent(sessionId)}`),
    disconnectChannel: (provider: ChannelProviderId) =>
      apiRequest<{ ok: boolean }>(ctx, `/v1/channels/${encodeURIComponent(provider)}/disconnect`, { method: "POST" }),
    simulateChannelMock: <T = Record<string, unknown>>(provider: ChannelProviderId, req: ChannelMockSimulateRequest) =>
      apiRequest<T>(ctx, `/v1/channels/mock/${encodeURIComponent(provider)}/simulate`, { method: "POST", body: JSON.stringify(req) }),
  };
}
