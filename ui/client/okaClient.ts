import { writeFile } from "fs/promises";
import { appInfo, batch, computed, openUrl, platform, signal, Storage, UrlScheme, type Accessor, type Signal } from "nsh";
import { FileDialog } from "nsh/desktop";
import { loadOriginal, MAX_ATTACHMENT_BYTES } from "./attachmentFiles";
import { identityKey, PhotoError } from "./identity";
import { chatLibrary, LibraryUploads } from "./library";
import { applyProfileRequest, ProfileChat, profileIntent, profileRequest } from "./profileChat";
import {
  continueGoalPrompt, editQuestion, goalDiscussion, isFinished, parseGoalEdit,
  parseGoalPrompt, parseGoalRequest, type Goal,
} from "./goals";
import type {
  AccountQuotaView,
  AccountRole,
  AccountView,
  ApiErrorBody,
  Artifact,
  AuthMeResponse,
  BootstrapResponse,
  ChannelView,
  ChatAttachmentRef,
  ChatMessage,
  ChatSnapshotResponse,
  ChatThread,
  ContextRef,
  CreateAccountRequest,
  DecisionCard,
  DiscoverModelsRequest,
  DiscoverModelsResult,
  DispatchMode,
  DocumentPreviewPayload,
  InboxItem,
  LoginResponse,
  McpServerView,
  MemoryDocDetail,
  MemoryDocSummary,
  MessageBlock,
  MessageReaction,
  MessageStatus,
  ModelOption,
  ModelProviderConfig,
  ModelRoutingConfig,
  PromoteMode,
  ProviderTestResult,
  ReactionUpdateResponse,
  RemotePairingSession,
  RemoteStatusView,
  SandboxPolicy,
  Schedule,
  SearchHit,
  SearchResponse,
  SendMessageRequest,
  SendMessageResponse,
  ServerEvent,
  SkillView,
  ThinkingLevelConfig,
  WebSearchMode,
  TaskSummary,
  ThreadMessagesResponse,
  ThreadsListResponse,
  TodoItem,
  TriagePolicy,
  UpdateAccountRequest,
  UpsertProviderRequest,
  UsageDayPoint,
  UsageReport,
  Watcher,
} from "../protocol/types";

const MAIN = "main";
const UNTITLED = "新旁聊";
const SIDE_CHATS = "oka.side-chats.v1";
const OFFLINE_DATA = "oka.offline.v1";
const OFFLINE_SETTINGS = "oka.offline-settings.v1";
const RELEASE_SIDE_CHATS = "oka.release.side-chats.v1";
const RELEASE_DATA = "oka.release.data.v1";
const RELEASE_SETTINGS = "oka.release.settings.v1";
const BYOK_PROVIDERS_KEY = "oka.byok.providers.v1";
const BYOK_KEYS_KEY = "oka.byok.keys.v1";
const BYOK_ROUTING_KEY = "oka.byok.routing.v1";
const BYOK_USAGE_KEY = "oka.byok.usage.v1";
const SERVER_URL_KEY = "oka.serverUrl.v1";
const AUTH_TOKEN_KEY = "oka.auth.token";
const AUTH_MODE_KEY = "oka.auth.mode";
const LEGACY_MOCK_URL = "http://127.0.0.1:3090";

export function detectReleaseBuild(): boolean {
  try {
    return appInfo().development === false;
  } catch {
    return false;
  }
}

export function emptyReleaseBootstrap(): BootstrapResponse {
  return {
    version: "0.1.0",
    serverMode: "local",
    isMock: false,
    authMode: "local_byok",
    modelConfigLocked: false,
    capabilities: {
      multiUser: false,
      e2eeRemote: false,
      localCua: false,
      localFsWatcher: false,
      speechTranscribeReady: false,
    },
    profile: {
      userName: "你",
      assistantName: "oka",
      communicationStyle: "结论先行、简洁专业、中文回复",
      onboardingCompleted: true,
    },
    remoteStatus: {
      enabled: false,
      relayUrl: "",
      relayConnected: false,
      lanAddresses: [],
      onlineDevices: 0,
      pendingPairings: 0,
    },
  };
}

function zeroUsageReport(): UsageReport {
  return {
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheReadTokens: 0,
    totalCostUsd: 0,
    daily: [],
  };
}

export type ByokVendor =
  | "deepseek"
  | "qwen"
  | "kimi"
  | "minimax"
  | "openai"
  | "anthropic"
  | "grok"
  | "meta"
  | "generic";

export function detectByokVendor(
  provider: Pick<ModelProviderConfig, "id" | "api" | "baseUrl">,
  modelId: string,
): ByokVendor {
  const p = provider.id.trim().toLowerCase();
  const a = provider.api.trim().toLowerCase();
  const b = provider.baseUrl.trim().toLowerCase();
  const m = modelId.trim().toLowerCase();
  if (a === "deepseek" || b.includes("deepseek.com") || p.includes("deepseek") || m.startsWith("deepseek") || m.includes("/deepseek")) {
    return "deepseek";
  }
  if (b.includes("dashscope") || b.includes("aliyuncs.com") || p.includes("qwen") || p.includes("dashscope") || m.startsWith("qwen") || m.includes("/qwen")) {
    return "qwen";
  }
  if (b.includes("moonshot") || b.includes("kimi.com") || b.includes("kimi.ai") || p.includes("kimi") || p.includes("moonshot") || m.startsWith("kimi") || m.startsWith("moonshot") || m.includes("/kimi")) {
    return "kimi";
  }
  if (b.includes("minimax") || p.includes("minimax") || m.startsWith("minimax") || m.includes("/minimax")) {
    return "minimax";
  }
  if (b.includes("grok.com") || b.includes("x.ai") || p.includes("grok") || p.includes("xai") || m.startsWith("grok") || m.includes("/grok")) {
    return "grok";
  }
  if (b.includes("meta.ai") || p === "meta" || p.startsWith("meta-") || p.includes("llama") || m.startsWith("muse-") || m.startsWith("llama") || m.startsWith("meta-llama") || m.includes("/llama") || m.includes("/muse-")) {
    return "meta";
  }
  if (b.includes("anthropic.com") || p.includes("anthropic") || p.includes("claude") || m.startsWith("claude") || m.includes("/claude") || a.includes("anthropic")) {
    return "anthropic";
  }
  if (b.includes("openai.com") || p.includes("openai") || m.startsWith("gpt-") || m.startsWith("o1") || m.startsWith("o3") || m.startsWith("o4") || a === "openai-responses") {
    return "openai";
  }
  return "generic";
}

function sameModelRef(a?: { providerId: string; modelId: string } | null, b?: { providerId: string; modelId: string } | null): boolean {
  if (!a || !b) return false;
  return a.providerId === b.providerId && a.modelId === b.modelId;
}

function normalizeRoutingConfig(cfg: ModelRoutingConfig, prev?: ModelRoutingConfig | null): ModelRoutingConfig {
  const planner =
    cfg.planner && cfg.primary && !sameModelRef(cfg.planner, cfg.primary) && sameModelRef(prev?.planner, cfg.planner)
      ? cfg.primary
      : (cfg.planner ?? cfg.primary);
  const executor = cfg.executor && !sameModelRef(cfg.executor, planner) ? cfg.executor : null;
  return {
    primary: planner,
    planner,
    ...(executor ? { executor } : {}),
    thinkingLevel: cfg.thinkingLevel ?? "high",
    webSearch: cfg.webSearch ?? "auto",
  };
}

export function joinProviderUrl(baseUrl: string, path: string): string {
  let cleanBase = baseUrl.trim().replace(/\/+$/, "");
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  const leafMatch = cleanPath.match(/^\/v1(\/(?:messages|responses|chat\/completions|models))$/i);
  const opSuffix = leafMatch ? leafMatch[1] : cleanPath;

  if (/\/(?:chat\/completions|responses|messages|models)$/i.test(cleanBase)) {
    if (cleanBase.toLowerCase().endsWith(opSuffix.toLowerCase())) {
      return cleanBase;
    }
    cleanBase = cleanBase.replace(/\/(?:chat\/completions|responses|messages|models)$/i, "");
  }

  if (/^\/v1\//i.test(cleanPath)) {
    if (/\/v\d+$/i.test(cleanBase)) {
      return `${cleanBase}${cleanPath.slice(3)}`;
    }
    if (
      /^\/v1\/(?:responses|chat\/completions|models)$/i.test(cleanPath) &&
      /\/v\d+(?:alpha|beta)?\/openai$/i.test(cleanBase)
    ) {
      return `${cleanBase}${cleanPath.slice(3)}`;
    }
  }
  return `${cleanBase}${cleanPath}`;
}

export function parseDiscoveredModels(payload: unknown): ModelOption[] {
  let rawItems: unknown[] = [];
  if (Array.isArray(payload)) {
    rawItems = payload;
  } else if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj.data)) rawItems = obj.data;
    else if (Array.isArray(obj.models)) rawItems = obj.models;
  }
  const seen = new Set<string>();
  const out: ModelOption[] = [];
  for (const item of rawItems) {
    if (typeof item === "string") {
      const id = item.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({ id, label: id, contextWindow: 128000, supportsVision: true });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rawId = typeof rec.id === "string" ? rec.id : typeof rec.name === "string" ? rec.name : "";
    const id = rawId.trim().replace(/^models\//, "");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label =
      typeof rec.display_name === "string" && rec.display_name.trim()
        ? rec.display_name.trim()
        : typeof rec.label === "string" && rec.label.trim()
          ? rec.label.trim()
          : typeof rec.name === "string" &&
              rec.name.trim() &&
              rec.name.trim().replace(/^models\//, "") !== id
            ? rec.name.trim()
            : id;
    const rawCtx =
      typeof rec.context_window === "number"
        ? rec.context_window
        : typeof rec.context_length === "number"
          ? rec.context_length
          : typeof rec.max_context_length === "number"
            ? rec.max_context_length
            : typeof rec.contextWindow === "number"
              ? rec.contextWindow
              : 0;
    const contextWindow = Number.isFinite(rawCtx) && rawCtx > 0 ? Math.floor(rawCtx) : 128000;
    out.push({ id, label, contextWindow, supportsVision: true });
  }
  return out;
}

export function detectDefaultBaseUrl(originOverride?: string | null): string {
  if (originOverride !== undefined) {
    if (typeof originOverride === "string" && /^https?:\/\//i.test(originOverride)) {
      return originOverride.replace(/\/+$/, "");
    }
    return "http://127.0.0.1:7788";
  }
  const fromLocation = (globalThis as { location?: { origin?: string } }).location?.origin;
  if (typeof fromLocation === "string" && /^https?:\/\//i.test(fromLocation)) {
    return fromLocation.replace(/\/+$/, "");
  }
  try {
    const schemeUrl = UrlScheme?.url?.();
    if (typeof schemeUrl === "string" && /^https?:\/\//i.test(schemeUrl)) {
      return new URL(schemeUrl).origin;
    }
  } catch {
    // ignore UrlScheme unavailable in unit harness
  }
  try {
    if (platform.os === "web" && typeof import.meta?.url === "string" && /^https?:\/\//i.test(import.meta.url)) {
      return new URL(import.meta.url).origin;
    }
  } catch {
    // ignore
  }
  return "http://127.0.0.1:7788";
}

export function extractEmbedTokenFromHash(
  hash: string | undefined | null,
  pathname = "/",
  search = "",
): { token: string | null; cleanUrl: string | null } {
  if (!hash || (!hash.includes("embed_token=") && !hash.includes("embedToken="))) {
    return { token: null, cleanUrl: null };
  }
  const params = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash);
  const token = (params.get("embed_token") ?? params.get("embedToken") ?? "").trim() || null;
  params.delete("embed_token");
  params.delete("embedToken");
  const rest = params.toString();
  const cleanUrl = `${pathname || "/"}${search || ""}${rest ? "#" + rest : ""}`;
  return { token, cleanUrl };
}

export function normalizeServerUrl(raw: string): string | null {
  const cleaned = raw.trim().replace(/\/+$/, "");
  if (!/^https?:\/\/[^/\s]+/i.test(cleaned)) return null;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return `${parsed.origin}${parsed.pathname === "/" ? "" : parsed.pathname}`.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export function isLocalServerUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

type ChatData = Pick<ChatSnapshotResponse, "messages" | "tasks" | "decisions">;
type SideChat = ChatThread & ChatData;
type OfflineData = {
  chat: ChatData;
  artifacts: Artifact[];
  schedules: Schedule[];
  todos: TodoItem[];
  watchers: Watcher[];
};
type OfflineSettings = {
  triage: TriagePolicy;
  sandbox: SandboxPolicy;
  memoryDocs: MemoryDocSummary[];
  memoryContents: [string, string][];
  mcpServers: McpServerView[];
  channels: ChannelView[];
  skills: SkillView[];
};
type OfflineSession = OfflineData & OfflineSettings & {
  bootstrap: BootstrapResponse;
  remote: RemoteStatusView;
  pairing: RemotePairingSession | null;
  providers: ModelProviderConfig[];
  usage: UsageReport;
};

type DetailedResult<T> =
  | { ok: true; status: number; data: T }
  | {
      ok: false;
      status: number;
      error: string;
      code?: string;
      requestId?: string;
      quota?: AccountQuotaView;
      networkError?: boolean;
      stubMissing?: boolean;
    };

const uploadAccount = (boot: BootstrapResponse) =>
  boot.accountId
    ? `oka.account.${boot.accountId}`
    : boot.authMode === "account_hosted" && boot.workspaceId
      ? `oka.workspace.${boot.workspaceId}`
      : boot.profile
        ? identityKey(boot.profile)
        : "oka.identity.local";

let localSequence = 0;
function localId(prefix: string) {
  return `${prefix}_${Date.now()}_${++localSequence}`;
}

function makeIdempotencyKey() {
  try {
    const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    if (typeof c?.randomUUID === "function") return c.randomUUID();
  } catch {
    // ignore
  }
  return `idem_${Date.now()}_${++localSequence}_${Math.random().toString(36).slice(2, 8)}`;
}

function isStubMissingError(err: unknown): boolean {
  const msg = String((err as { message?: string })?.message ?? err ?? "");
  return msg.includes("no response is listed for it");
}

function mergeReactionsWithVersion(
  existing: ChatMessage | undefined,
  reactions: MessageReaction[],
  incomingVersion?: number,
): { reactions: MessageReaction[]; reactionVersion?: number; accepted: boolean } {
  const curVer = existing?.reactionVersion;
  if (curVer != null && incomingVersion != null && incomingVersion < curVer) {
    return { reactions: existing?.reactions ?? [], reactionVersion: curVer, accepted: false };
  }
  if (curVer != null && incomingVersion == null) {
    return { reactions: existing?.reactions ?? [], reactionVersion: curVer, accepted: false };
  }
  return {
    reactions,
    reactionVersion: incomingVersion ?? curVer,
    accepted: true,
  };
}

export class OkaStore {
  readonly releaseBuild: boolean;
  readonly baseUrl = signal(detectDefaultBaseUrl());
  readonly connected = signal(false);
  readonly toast = signal<string | null>(null);
  readonly bootstrap = signal<BootstrapResponse>(emptyReleaseBootstrap());

  readonly authMode = signal<"account" | "byok" | null>(null);
  readonly authScreenVisible = signal(false);
  readonly booting = signal(true);
  readonly byokModalOpen = signal(false);
  readonly editingProvider = signal<ModelProviderConfig | null>(null);
  readonly authError = signal<string | null>(null);
  readonly authInfo = signal<AuthMeResponse | null>(null);
  readonly hasAuthToken = signal(false);
  readonly lastHttpError = signal<ApiErrorBody | null>(null);
  readonly managedUsers = signal<AccountView[]>([]);
  readonly routing = signal<ModelRoutingConfig | null>(null);
  readonly inbox = signal<InboxItem[]>([]);
  readonly sseConnected = signal(false);

  private readonly main = signal<ChatData>({ messages: [], tasks: [], decisions: [] });
  private readonly sideChats = signal<SideChat[]>([]);
  private readonly serverThreads = signal<SideChat[]>([]);
  readonly activeThreadId = signal(MAIN);
  readonly jumpMessageId = signal<string | null>(null);

  readonly legacyThreads = computed<ChatThread[]>(() => {
    if (!this.supportsServerThreads()) return [];
    return this.sideChats()
      .filter((s) => s.id !== "side_demo" || this.hasPersistedSideChats)
      .map(({ id, title, updatedAt, pinned, archived }) => ({
        id,
        title,
        updatedAt,
        pinned,
        archived,
        legacyLocal: true,
      }));
  });

  readonly threads = computed<ChatThread[]>(() => {
    const mainThread: ChatThread = {
      id: MAIN,
      title: "主聊天",
      updatedAt: this.main().messages.at(-1)?.createdAt ?? 0,
    };
    if (!this.supportsServerThreads()) {
      return [
        mainThread,
        ...this.sideChats().map(({ id, title, updatedAt, pinned, archived, unreadCount }) => ({
          id, title, updatedAt, pinned, archived, unreadCount,
        })),
      ];
    }
    const remote = this.serverThreads()
      .filter((t) => t.id !== MAIN)
      .map(({ id, title, updatedAt, pinned, archived, unreadCount }) => ({
        id, title, updatedAt, pinned, archived, unreadCount,
      }));
    return [mainThread, ...remote, ...this.legacyThreads()];
  });

  private readonly activeChat = computed(() => this.chatData(this.activeThreadId()) ?? this.main());
  private readonly profiles = new ProfileChat();
  readonly messages = computed(() => this.messagesForThread(this.activeThreadId()));

  private readonly localPreview = signal<{ id: string; blocks: MessageBlock[] } | null>(null);
  private previewTimer: ReturnType<typeof setTimeout> | undefined;
  readonly visibleMessages = computed<ChatMessage[]>(() => {
    const history = this.messages();
    const preview = this.localPreview();
    if (!preview || history.at(-1)?.id !== preview.id) return history;
    const reply = history.at(-1)!;
    return [...history.slice(0, -1), { ...reply, status: "streaming", blocks: preview.blocks }];
  });
  readonly generating = computed(() => this.visibleMessages().some((m) => m.status === "streaming"));
  private readonly restoredTail = signal<string | undefined>();
  readonly awaitingReply = computed(() => {
    const chat = this.activeChat();
    const last = this.messages().at(-1);
    if (!this.useServerChat() || last?.role !== "user" || last.id === this.restoredTail() || this.generating()) {
      return false;
    }
    if (!this.bootstrap().isMock && last.taskId) {
      const task = chat.tasks.find((t) => t.taskId === last.taskId);
      if (task && (task.state === "done" || task.state === "failed" || task.state === "canceled")) {
        return false;
      }
    }
    return true;
  });
  readonly tasks = computed(() => this.activeChat().tasks);
  readonly decisions = computed(() => this.activeChat().decisions);
  readonly artifacts = signal<Artifact[]>([]);
  private readonly uploads = new LibraryUploads();
  readonly library = computed(() => {
    const isServer = this.supportsServerThreads();
    const threadsForLib = isServer
      ? [
          { id: MAIN, title: "主聊天", messages: this.main().messages },
          ...this.serverThreads(),
          ...this.sideChats()
            .filter((s) => s.id !== "side_demo" || this.hasPersistedSideChats)
            .map((s) => ({ ...s, legacyLocal: true })),
        ]
      : [{ id: MAIN, title: "主聊天", messages: this.main().messages }, ...this.sideChats()];
    return chatLibrary(
      threadsForLib,
      this.artifacts(),
      this.uploads,
      this.bootstrap().isMock,
      this.connected(),
      uploadAccount(this.bootstrap()),
    );
  });

  readonly schedules = signal<Schedule[]>([]);
  readonly todos = signal<TodoItem[]>([]);
  readonly goals = computed<Goal[]>(() => [
    ...this.todos().filter((t) => t.status === "open" || t.status === "done"),
    ...this.schedules().filter((s) => s.kind !== "once"),
  ]);
  readonly watchers = signal<Watcher[]>([]);
  readonly memoryDocs = signal<MemoryDocSummary[]>([]);
  readonly memoryContents = new Map<string, string>();
  readonly providers = signal<ModelProviderConfig[]>([]);
  readonly usage = signal<UsageReport>(zeroUsageReport());
  readonly mcpServers = signal<McpServerView[]>([]);
  readonly skills = signal<SkillView[]>([]);
  readonly triage = signal<TriagePolicy>({ dropSelfOrigin: true, dedupeWindowSec: 60, threadKeyPassthrough: true });
  readonly sandbox = signal<SandboxPolicy>({
    backend: "bwrap",
    denyNetwork: false,
    autoSnapshotBeforeWrite: true,
    approvalMode: "ask_high_risk",
  });
  readonly channels = signal<ChannelView[]>([]);
  readonly remote = signal<RemoteStatusView>(emptyReleaseBootstrap().remoteStatus);
  readonly pairing = signal<RemotePairingSession | null>(null);

  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private sseRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private sseAbort: AbortController | null = null;
  private sseBackoffMs = 3000;
  private lastEventSeq = 0;
  private sseGeneration = 0;
  private disposed = false;
  private snapshotVersion = 0;
  private connectionVersion = 0;
  private offlineSession: OfflineSession | null = null;
  private enteredStandaloneByok = false;

  private authToken: string | null = null;
  private isEmbed = false;
  private savedAuthMode: "account" | "byok" | null = null;
  private customServerUrlLoaded = false;
  private hasPersistedSideChats = false;
  private pendingSendKey: { signature: string; key: string } | null = null;
  private byokKeys: Record<string, string> = {};
  private byokProvidersCache: ModelProviderConfig[] | null = null;
  private byokRoutingCache: ModelRoutingConfig | null = null;
  private byokUsageCache: UsageReport | null = null;
  private readonly byokStreams = new Map<string, { abort: AbortController; messageId: string }>();
  private readonly syncedThreads = new Set<string>();
  private readonly ownedPreviewUrls = new Set<string>();
  private readonly loaded: Promise<void>;
  private readonly messageTargets: Array<{
    removeEventListener?: (t: string, fn: (e: unknown) => void) => void;
  }> = [];
  private readonly messageHandler: ((event: unknown) => void) | null = null;

  constructor(options?: { releaseBuild?: boolean }) {
    this.releaseBuild = options?.releaseBuild ?? detectReleaseBuild();
    if (this.releaseBuild) {
      this.authScreenVisible.set(true);
    } else {
      batch(() => {
        const boot = seedBootstrap();
        this.bootstrap.set(boot);
        this.main.set({ messages: seedMessages(), tasks: seedTasks(), decisions: [] });
        this.sideChats.set(seedSideChats());
        this.artifacts.set(seedArtifacts());
        this.schedules.set(seedSchedules());
        this.todos.set(seedTodos());
        this.watchers.set(seedWatchers());
        this.memoryDocs.set(seedMemoryDocs());
        for (const [k, v] of seedMemoryContentEntries()) this.memoryContents.set(k, v);
        this.providers.set(seedProviders());
        this.usage.set({
          totalInputTokens: 482100,
          totalOutputTokens: 91400,
          totalCacheReadTokens: 318900,
          totalCostUsd: 1.84,
        });
        this.mcpServers.set(seedMcp());
        this.skills.set(seedSkills());
        this.channels.set(seedChannels());
        this.remote.set(boot.remoteStatus);
      });
    }
    this.consumeLocationEmbedToken();
    this.messageHandler = this.attachEmbedMessageListener();
    this.loaded = this.loadLocalData();
  }

  private consumeLocationEmbedToken() {
    try {
      const g = globalThis as {
        location?: { hash?: string; pathname?: string; search?: string };
        history?: { replaceState?: (data: unknown, unused: string, url?: string | null) => void };
      };
      const { token, cleanUrl } = extractEmbedTokenFromHash(
        g.location?.hash,
        g.location?.pathname,
        g.location?.search,
      );
      if (cleanUrl) {
        try {
          g.history?.replaceState?.(null, "", cleanUrl);
        } catch {
          // ignore replaceState restriction in non-standard contexts
        }
        if (token) {
          this.authToken = token;
          this.isEmbed = true;
          this.hasAuthToken.set(true);
          this.authMode.set("account");
          this.authScreenVisible.set(false);
        }
        return;
      }

      const schemeUrl = UrlScheme?.url?.();
      if (typeof schemeUrl === "string" && (schemeUrl.includes("embed_token=") || schemeUrl.includes("embedToken="))) {
        try {
          const parsed = new URL(schemeUrl);
          const { token: urlToken, cleanUrl: cleanPath } = extractEmbedTokenFromHash(
            parsed.hash,
            parsed.pathname,
            parsed.search,
          );
          if (cleanPath) {
            try {
              UrlScheme.setUrl(`${parsed.origin}${cleanPath}`, { history: "replace" });
            } catch {
              // ignore setUrl failure
            }
          }
          if (urlToken) {
            this.authToken = urlToken;
            this.isEmbed = true;
            this.hasAuthToken.set(true);
            this.authMode.set("account");
            this.authScreenVisible.set(false);
          }
        } catch {
          // ignore malformed UrlScheme URL
        }
      }
    } catch {
      // ignore
    }
  }

  processEmbedMessage(payload: unknown): boolean {
    if (this.disposed) return false;
    const data = payload as {
      type?: unknown;
      token?: unknown;
      baseUrl?: unknown;
    } | null;
    if (!data || typeof data !== "object" || data.type !== "oka:embed-token") return false;
    if (typeof data.token !== "string" || !data.token.trim()) return false;
    if (typeof data.baseUrl === "string") {
      const norm = normalizeServerUrl(data.baseUrl);
      if (norm) {
        this.baseUrl.set(norm);
        this.customServerUrlLoaded = true;
      }
    }
    this.authToken = data.token.trim();
    this.isEmbed = true;
    this.hasAuthToken.set(true);
    this.authMode.set("account");
    this.authError.set(null);
    this.authScreenVisible.set(false);
    void this.connect();
    return true;
  }

  private attachEmbedMessageListener() {
    try {
      type WinLike = {
        addEventListener?: (t: string, fn: (e: unknown) => void) => void;
        removeEventListener?: (t: string, fn: (e: unknown) => void) => void;
        parent?: WinLike;
        location?: { href?: string };
      };
      const g = globalThis as { window?: WinLike } & WinLike;
      const start: WinLike | undefined = g.window ?? (typeof g.addEventListener === "function" ? g : undefined);
      if (!start?.addEventListener) return null;
      const handler = (ev: unknown) => {
        this.processEmbedMessage((ev as { data?: unknown })?.data);
      };
      start.addEventListener("message", handler);
      this.messageTargets.push(start);

      // NSH Web executes app modules inside a hidden same-origin child iframe whose `window.parent`
      // is the outer `index.html` window that external portal parents postMessage into.
      let cur: WinLike | undefined = start;
      for (let depth = 0; depth < 4 && cur?.parent && cur.parent !== cur; ++depth) {
        const next: WinLike = cur.parent;
        try {
          void next.location?.href;
          if (typeof next.addEventListener === "function" && !this.messageTargets.includes(next)) {
            next.addEventListener("message", handler);
            this.messageTargets.push(next);
          }
          cur = next;
        } catch {
          break;
        }
      }
      return handler;
    } catch {
      return null;
    }
  }

  isEmbedSession() {
    return this.isEmbed;
  }

  isModelConfigLocked(): boolean {
    if (this.authMode() === "byok") return false;
    return Boolean(this.authInfo()?.modelConfigLocked ?? this.bootstrap().modelConfigLocked);
  }

  accountRole(): AccountRole | null {
    return this.authInfo()?.role ?? this.bootstrap().role ?? null;
  }

  accountQuota(): AccountQuotaView | null {
    return this.authInfo()?.quota ?? this.bootstrap().quota ?? null;
  }

  accountUsername(): string | null {
    return this.authInfo()?.username ?? (this.bootstrap().profile?.userName || null);
  }

  isAdminPanelVisible(): boolean {
    if (!this.connected() || this.isEmbed || this.authMode() !== "account") return false;
    const hosted = (this.authInfo()?.authMode ?? this.bootstrap().authMode) === "account_hosted";
    const role = this.accountRole();
    return hosted && (role === "owner" || role === "admin");
  }

  accountCacheScope(): string {
    return uploadAccount(this.bootstrap());
  }

  scopedStorageKey(base: string): string {
    const boot = this.bootstrap();
    const aid = this.authInfo()?.accountId ?? boot.accountId;
    if (aid) return `${base}.${aid}`;
    const wid =
      this.authInfo()?.workspaceId ?? (boot.authMode === "account_hosted" ? boot.workspaceId : undefined);
    if (wid) return `${base}.ws.${wid}`;
    return base;
  }

  supportsServerThreads(): boolean {
    return this.connected() && !this.bootstrap().isMock && !!this.bootstrap().authMode;
  }

  isLegacyReadOnlyThread(id: string): boolean {
    if (!this.supportsServerThreads() || id === MAIN) return false;
    if (this.serverThreads().some((t) => t.id === id)) return false;
    return this.sideChats().some((s) => s.id === id);
  }

  isServerThread(id: string): boolean {
    if (!this.connected()) return false;
    if (id === MAIN) return true;
    return this.supportsServerThreads() && this.serverThreads().some((t) => t.id === id);
  }

  hasRealActiveProvider(list = this.providers()): boolean {
    return list.some(
      (p) => p.enabled && p.hasKey && p.api.trim().toLowerCase() !== "faux" && p.id !== "faux",
    );
  }

  async setServerUrl(raw: string): Promise<boolean> {
    const norm = normalizeServerUrl(raw);
    if (!norm) return false;
    this.baseUrl.set(norm);
    this.customServerUrlLoaded = true;
    await Storage.setItem(SERVER_URL_KEY, norm).catch(() => {});
    return true;
  }

  libraryFile(artifact: Artifact) {
    return this.uploads.get(artifact)?.file;
  }

  async readLibraryFile(artifact: Artifact): Promise<File | undefined> {
    const current = () =>
      this.library().find(
        (file) =>
          file.attachmentId &&
          file.id === artifact.id &&
          file.size === artifact.size &&
          "messageId" in artifact &&
          file.messageId === artifact.messageId,
      );
    const item = current();
    if (!item || this.disposed) return;
    const version = this.connectionVersion;
    try {
      return await this.uploads.read(
        item,
        (path) => this.fetchUpload(path),
        () => {
          if (this.disposed || version !== this.connectionVersion) return false;
          const active = current();
          return !!active && item.localKey === active.localKey && item.downloadUrl === active.downloadUrl;
        },
      );
    } catch {
      return;
    }
  }

  protected authHeaders(): Record<string, string> {
    return this.authToken ? { Authorization: `Bearer ${this.authToken}` } : {};
  }

  protected async fetchUpload(path: string): Promise<Uint8Array | undefined> {
    if (!this.connected() || !/^\/v1\/uploads\/[a-zA-Z0-9_-]+$/.test(path)) return;
    const response = await fetch(this.baseUrl() + path, {
      headers: this.authHeaders(),
      redirect: "error",
    });
    if (response.status === 401 && this.authMode() === "account") {
      await this.handleUnauthorized();
      return;
    }
    if (response.ok) return new Uint8Array(await response.arrayBuffer());
  }

  private storageKeyFor(key: typeof SIDE_CHATS | typeof OFFLINE_DATA | typeof OFFLINE_SETTINGS): string {
    if (!this.releaseBuild) return key;
    if (key === SIDE_CHATS) return RELEASE_SIDE_CHATS;
    if (key === OFFLINE_SETTINGS) return RELEASE_SETTINGS;
    return RELEASE_DATA;
  }

  private sanitizeProviderConfig(raw: ModelProviderConfig): ModelProviderConfig {
    const api = typeof raw.api === "string" ? raw.api.trim() : "";
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    return {
      id,
      name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : id,
      api,
      baseUrl: typeof raw.baseUrl === "string" ? raw.baseUrl.trim() : "",
      hasKey: api.toLowerCase() === "faux" || Boolean(this.byokKeys[id]?.trim()),
      enabled: raw.enabled !== false,
      models: Array.isArray(raw.models) ? raw.models : [],
    };
  }

  private abortAllByokStreams() {
    for (const entry of this.byokStreams.values()) {
      try {
        entry.abort.abort();
      } catch {
        // ignore
      }
    }
    this.byokStreams.clear();
  }

  private resetToEmptyReleaseState(showAuth = true) {
    this.abortAllByokStreams();
    this.lastEventSeq = 0;
    this.syncedThreads.clear();
    this.clearOwnedPreviewUrls();
    this.uploads.clear();
    this.finishPreview();
    this.offlineSession = null;
    this.enteredStandaloneByok = false;
    this.hasPersistedSideChats = false;
    this.main.set({ messages: [], tasks: [], decisions: [] });
    this.sideChats.set([]);
    this.serverThreads.set([]);
    this.artifacts.set([]);
    this.schedules.set([]);
    this.todos.set([]);
    this.watchers.set([]);
    this.memoryDocs.set([]);
    this.memoryContents.clear();
    this.mcpServers.set([]);
    this.skills.set([]);
    this.channels.set([]);
    this.providers.set([]);
    this.routing.set(null);
    this.usage.set(zeroUsageReport());
    this.pairing.set(null);
    this.inbox.set([]);
    this.activeThreadId.set(MAIN);
    this.connected.set(false);
    this.bootstrap.set(emptyReleaseBootstrap());
    this.remote.set(emptyReleaseBootstrap().remoteStatus);
    this.authScreenVisible.set(showAuth);
  }

  private settlePersistedMessages(messages: ChatMessage[]): ChatMessage[] {
    let changed = false;
    const next = messages.map((m) => {
      if (m.status === "streaming") {
        changed = true;
        return { ...m, status: "stopped" as const };
      }
      return m;
    });
    return changed ? next : messages;
  }

  private async loadPersistedChatAndSettings() {
    try {
      const raw = await Storage.getItem(this.storageKeyFor(SIDE_CHATS));
      if (raw && !this.disposed) {
        const chats = JSON.parse(raw) as SideChat[];
        if (Array.isArray(chats)) {
          this.hasPersistedSideChats = true;
          const early = this.sideChats().filter((s) => s.id !== "side_demo");
          this.sideChats.set([
            ...early,
            ...chats
              .filter(
                (s) =>
                  s &&
                  s.id !== MAIN &&
                  typeof s.title === "string" &&
                  Array.isArray(s.messages) &&
                  Array.isArray(s.tasks) &&
                  Array.isArray(s.decisions),
              )
              .map((s) => ({ ...s, messages: this.settlePersistedMessages(s.messages) })),
          ]);
        }
      }
    } catch {
      // ignore corrupt side-chats cache
    }
    try {
      const offline = await Storage.getItem(this.storageKeyFor(OFFLINE_DATA));
      if (offline && !this.disposed) {
        const data = JSON.parse(offline) as OfflineData;
        if (
          Array.isArray(data.chat?.messages) &&
          Array.isArray(data.chat?.tasks) &&
          Array.isArray(data.chat?.decisions)
        ) {
          this.main.set({
            ...data.chat,
            messages: this.settlePersistedMessages(data.chat.messages),
          });
        }
        if (Array.isArray(data.artifacts)) this.artifacts.set(data.artifacts);
        if (Array.isArray(data.schedules)) this.schedules.set(data.schedules);
        if (Array.isArray(data.todos)) this.todos.set(data.todos);
        if (Array.isArray(data.watchers)) this.watchers.set(data.watchers);
      }
    } catch {
      // ignore corrupt main data cache
    }
    try {
      const settings = await Storage.getItem(this.storageKeyFor(OFFLINE_SETTINGS));
      if (settings && !this.disposed) {
        const data = JSON.parse(settings) as OfflineSettings;
        if (data.triage) this.triage.set(data.triage);
        if (data.sandbox) this.sandbox.set(data.sandbox);
        if (Array.isArray(data.memoryDocs)) this.memoryDocs.set(data.memoryDocs);
        if (Array.isArray(data.memoryContents)) {
          for (const [path, content] of data.memoryContents) this.memoryContents.set(path, content);
        }
        if (Array.isArray(data.mcpServers)) this.mcpServers.set(data.mcpServers);
        if (Array.isArray(data.channels)) this.channels.set(data.channels);
        if (Array.isArray(data.skills)) this.skills.set(data.skills);
      }
    } catch {
      // ignore corrupt settings cache
    }
  }

  private async loadByokStorageData(applyToSignals: boolean) {
    const [keysRaw, providersRaw, routingRaw, usageRaw] = await Promise.all([
      Storage.getItem(BYOK_KEYS_KEY).catch(() => null),
      Storage.getItem(BYOK_PROVIDERS_KEY).catch(() => null),
      Storage.getItem(BYOK_ROUTING_KEY).catch(() => null),
      Storage.getItem(BYOK_USAGE_KEY).catch(() => null),
    ]);
    if (this.disposed) return;

    const nextKeys: Record<string, string> = {};
    if (keysRaw) {
      try {
        const parsed = JSON.parse(keysRaw) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed)) {
            if (typeof v === "string" && v.trim()) nextKeys[k] = v.trim();
          }
        }
      } catch {
        // ignore corrupt keys cache
      }
    }
    this.byokKeys = nextKeys;

    let nextProviders: ModelProviderConfig[] | null = null;
    if (providersRaw) {
      try {
        const parsed = JSON.parse(providersRaw) as ModelProviderConfig[];
        if (Array.isArray(parsed)) {
          nextProviders = parsed
            .filter((p) => p && typeof p.id === "string" && p.id.trim())
            .map((p) => this.sanitizeProviderConfig(p));
        }
      } catch {
        // ignore
      }
    }
    this.byokProvidersCache = nextProviders;

    let nextRouting: ModelRoutingConfig | null = null;
    if (routingRaw) {
      try {
        const parsed = JSON.parse(routingRaw) as ModelRoutingConfig;
        if (parsed?.primary?.providerId && parsed?.primary?.modelId) {
          nextRouting = parsed;
        }
      } catch {
        // ignore
      }
    }
    this.byokRoutingCache = nextRouting;

    let nextUsage: UsageReport | null = null;
    if (usageRaw) {
      try {
        const parsed = JSON.parse(usageRaw) as Partial<UsageReport>;
        if (parsed && typeof parsed === "object") {
          nextUsage = {
            totalInputTokens: Number(parsed.totalInputTokens ?? 0) || 0,
            totalOutputTokens: Number(parsed.totalOutputTokens ?? 0) || 0,
            totalCacheReadTokens: Number(parsed.totalCacheReadTokens ?? 0) || 0,
            totalCostUsd: Number(parsed.totalCostUsd ?? 0) || 0,
            daily: Array.isArray(parsed.daily) ? parsed.daily : [],
          };
        }
      } catch {
        // ignore
      }
    }
    this.byokUsageCache = nextUsage;

    if (applyToSignals && !this.connected()) {
      this.providers.set(nextProviders ?? []);
      this.routing.set(nextRouting ?? null);
      this.usage.set(nextUsage ?? zeroUsageReport());
    }
  }

  private async loadLocalData() {
    try {
      const [savedUrl, savedToken, savedMode] = await Promise.all([
        Storage.getItem(SERVER_URL_KEY),
        Storage.getItem(AUTH_TOKEN_KEY),
        Storage.getItem(AUTH_MODE_KEY),
      ]);
      if (this.disposed) return;
      if (savedUrl && !this.isEmbed && !this.customServerUrlLoaded) {
        const norm = normalizeServerUrl(savedUrl);
        if (norm) {
          this.baseUrl.set(norm);
          this.customServerUrlLoaded = true;
        }
      }
      if (!this.isEmbed) {
        if (savedMode === "account" || savedMode === "byok") {
          this.savedAuthMode = savedMode;
        }
        if (savedToken && savedToken.trim()) {
          this.authToken = savedToken.trim();
          this.hasAuthToken.set(true);
          this.authMode.set("account");
        } else if (this.savedAuthMode === "byok") {
          this.authMode.set("byok");
        }
      }

      await this.loadPersistedChatAndSettings();
      if (this.disposed) return;
      await this.loadByokStorageData(this.releaseBuild || this.savedAuthMode === "byok");
    } catch {
      this.showToast("本机历史记录无法读取");
    }
  }

  private offlineSettings(): OfflineSettings {
    return {
      triage: this.triage(),
      sandbox: this.sandbox(),
      memoryDocs: this.memoryDocs(),
      memoryContents: [...this.memoryContents],
      mcpServers: this.mcpServers(),
      channels: this.channels(),
      skills: this.skills(),
    };
  }

  private offlineData(): OfflineData {
    return {
      chat: this.main(),
      artifacts: this.artifacts(),
      schedules: this.schedules(),
      todos: this.todos(),
      watchers: this.watchers(),
    };
  }

  private enterServerSession(boot: BootstrapResponse) {
    this.abortAllByokStreams();
    this.enteredStandaloneByok = false;
    this.syncedThreads.clear();
    if (uploadAccount(this.bootstrap()) !== uploadAccount(boot)) this.uploads.clear();
    else this.uploads.clear(MAIN);
    if (this.activeThreadId() === MAIN) this.finishPreview();
    if (!this.offlineSession && (!this.releaseBuild || !this.bootstrap().isMock)) {
      this.offlineSession = {
        ...this.offlineData(),
        ...this.offlineSettings(),
        bootstrap: this.bootstrap(),
        remote: this.remote(),
        pairing: this.pairing(),
        providers: this.providers(),
        usage: this.usage(),
      };
      this.memoryContents.clear();
      this.pairing.set(null);
    }
    const normalizedBoot: BootstrapResponse =
      boot.isMock === undefined
        ? { ...boot, isMock: !this.releaseBuild && !boot.authMode }
        : boot;
    this.bootstrap.set(normalizedBoot);
    this.remote.set(
      normalizedBoot.remoteStatus ??
        (this.releaseBuild || !normalizedBoot.isMock
          ? emptyReleaseBootstrap().remoteStatus
          : seedBootstrap().remoteStatus),
    );
    if (!normalizedBoot.isMock) {
      this.main.set({ messages: [], tasks: [], decisions: [] });
      this.serverThreads.set([]);
      this.artifacts.set([]);
      this.schedules.set([]);
      this.todos.set([]);
      this.watchers.set([]);
      this.memoryDocs.set([]);
      this.providers.set([]);
      this.routing.set(null);
      this.usage.set(zeroUsageReport());
      this.mcpServers.set([]);
      this.skills.set([]);
      this.channels.set([]);
      this.inbox.set([]);
    }
    this.connected.set(true);
  }

  private restoreOfflineSession() {
    if (this.releaseBuild) {
      const local = this.offlineSession;
      if (local && !local.bootstrap.isMock) {
        this.offlineSession = null;
        this.main.set(local.chat);
        this.serverThreads.set([]);
        this.artifacts.set(local.artifacts);
        this.schedules.set(local.schedules);
        this.todos.set(local.todos);
        this.watchers.set(local.watchers);
        this.memoryContents.clear();
        for (const [path, content] of local.memoryContents) this.memoryContents.set(path, content);
        this.memoryDocs.set(local.memoryDocs);
        this.mcpServers.set(local.mcpServers);
        this.skills.set(local.skills);
        this.channels.set(local.channels);
        this.triage.set(local.triage);
        this.sandbox.set(local.sandbox);
        this.bootstrap.set({ ...local.bootstrap, isMock: false });
        this.remote.set(local.remote);
        this.pairing.set(local.pairing);
        this.providers.set(this.byokProvidersCache ?? local.providers);
        this.routing.set(this.byokRoutingCache);
        this.usage.set(this.byokUsageCache ?? local.usage);
        this.connected.set(false);
        return;
      }
      this.resetToEmptyReleaseState(this.authScreenVisible());
      if (this.byokProvidersCache) this.providers.set(this.byokProvidersCache);
      if (this.byokRoutingCache) this.routing.set(this.byokRoutingCache);
      if (this.byokUsageCache) this.usage.set(this.byokUsageCache);
      return;
    }
    const local = this.offlineSession;
    if (!local) {
      this.connected.set(false);
      return;
    }
    if (uploadAccount(this.bootstrap()) !== uploadAccount(local.bootstrap)) this.uploads.clear();
    else this.uploads.clear(MAIN);
    this.offlineSession = null;
    this.main.set(local.chat);
    this.serverThreads.set([]);
    this.artifacts.set(local.artifacts);
    this.schedules.set(local.schedules);
    this.todos.set(local.todos);
    this.watchers.set(local.watchers);
    this.memoryContents.clear();
    for (const [path, content] of local.memoryContents) this.memoryContents.set(path, content);
    this.memoryDocs.set(local.memoryDocs);
    this.mcpServers.set(local.mcpServers);
    this.skills.set(local.skills);
    this.channels.set(local.channels);
    this.triage.set(local.triage);
    this.sandbox.set(local.sandbox);
    this.bootstrap.set(local.bootstrap);
    this.remote.set(local.remote);
    this.pairing.set(local.pairing);
    this.providers.set(local.providers);
    this.usage.set(local.usage);
    this.connected.set(false);
  }

  releasePreviewUrl(url?: string | null) {
    if (!url || !this.ownedPreviewUrls.delete(url)) return;
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
  }

  private clearOwnedPreviewUrls() {
    for (const url of this.ownedPreviewUrls) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
    }
    this.ownedPreviewUrls.clear();
  }

  private clearAccountSessionData() {
    this.abortAllByokStreams();
    this.stopEventStream();
    this.lastEventSeq = 0;
    this.syncedThreads.clear();
    this.clearOwnedPreviewUrls();
    this.uploads.clear();
    this.finishPreview();
    this.main.set({ messages: [], tasks: [], decisions: [] });
    this.serverThreads.set([]);
    this.artifacts.set([]);
    this.schedules.set([]);
    this.todos.set([]);
    this.watchers.set([]);
    this.memoryDocs.set([]);
    this.memoryContents.clear();
    this.managedUsers.set([]);
    this.providers.set([]);
    this.routing.set(null);
    this.usage.set(zeroUsageReport());
    this.inbox.set([]);
    this.authInfo.set(null);
    this.lastHttpError.set(null);
    this.pendingSendKey = null;
    this.bootstrap.update((b) => ({
      ...b,
      accountId: undefined,
      workspaceId: undefined,
      role: undefined,
      quota: undefined,
      modelConfigLocked: false,
    }));
    this.offlineSession = null;
    this.enteredStandaloneByok = false;
    this.activeThreadId.set(MAIN);
    this.connected.set(false);
  }

  private async handleUnauthorized() {
    if (this.disposed) return;
    this.authToken = null;
    this.isEmbed = false;
    this.hasAuthToken.set(false);
    this.savedAuthMode = null;
    this.authMode.set("account");
    await Storage.removeItem(AUTH_TOKEN_KEY).catch(() => {});
    await Storage.removeItem(AUTH_MODE_KEY).catch(() => {});
    if (this.disposed) return;
    batch(() => {
      this.clearAccountSessionData();
      this.authError.set("登录已过期，请重新登录");
      this.authScreenVisible.set(true);
    });
  }

  private saveLocal(key: typeof SIDE_CHATS | typeof OFFLINE_DATA | typeof OFFLINE_SETTINGS) {
    const value =
      key === SIDE_CHATS
        ? this.sideChats()
        : key === OFFLINE_SETTINGS
          ? this.offlineSettings()
          : this.offlineData();
    return Storage.setItem(this.storageKeyFor(key), JSON.stringify(value))
      .then(() => {
        if (key === SIDE_CHATS) this.hasPersistedSideChats = true;
        return true;
      })
      .catch(() => {
        if (!this.disposed) this.showToast("本机存储空间不足，本次更改仅在当前窗口生效");
        return false;
      });
  }

  private chatData(id: string): ChatData | undefined {
    if (id === MAIN) return this.main();
    return this.serverThreads().find((s) => s.id === id) ?? this.sideChats().find((s) => s.id === id);
  }

  messagesForThread(id: string) {
    const data = this.chatData(id);
    return data ? this.profiles.merge(this.profileKey(id), data.messages) : [];
  }

  decisionsForThread(id: string) {
    return this.chatData(id)?.decisions ?? [];
  }

  selectThread(id: string) {
    if (!this.chatData(id)) return;
    batch(() => {
      if (this.activeThreadId() !== id) this.finishPreview();
      this.jumpMessageId.set(null);
      this.activeThreadId.set(id);
    });
    if (
      this.useServerChat(id) &&
      !this.hasCustomRequestOverride() &&
      (!this.sseConnected() || !this.syncedThreads.has(id))
    ) {
      void this.syncThreadSnapshot(id);
    }
  }

  jumpToMessage(id: string, messageId: string): void | Promise<void> {
    if (this.messagesForThread(id).some((m) => m.id === messageId)) {
      batch(() => {
        this.selectThread(id);
        this.jumpMessageId.set(messageId);
      });
      return;
    }
    if (this.supportsServerThreads() && !this.isLegacyReadOnlyThread(id)) {
      return this.fetchAndJumpToMessage(id, messageId);
    }
  }

  private async fetchAndJumpToMessage(threadId: string, messageId: string) {
    const res = await this.requestDetailed<ThreadMessagesResponse>(
      `/v1/threads/${encodeURIComponent(threadId)}/messages?around=${encodeURIComponent(messageId)}&limit=50`,
    );
    if (!res.ok || this.disposed) return;
    const incoming = res.data.items ?? [];
    if (!this.chatData(threadId)) {
      await this.syncThreads();
      if (this.disposed) return;
      if (!this.chatData(threadId)) {
        const lastTime = incoming.at(-1)?.createdAt ?? Date.now();
        this.serverThreads.update((list) => [
          ...list,
          { id: threadId, title: UNTITLED, updatedAt: lastTime, messages: [], tasks: [], decisions: [] },
        ]);
      }
    }
    this.mergeThreadMessages(threadId, incoming);
    if (!this.messagesForThread(threadId).some((m) => m.id === messageId)) return;
    batch(() => {
      if (this.activeThreadId() !== threadId) this.finishPreview();
      this.activeThreadId.set(threadId);
      this.jumpMessageId.set(messageId);
    });
  }

  private mergeThreadMessages(threadId: string, incoming: ChatMessage[]) {
    const mergeList = (existing: ChatMessage[]) => {
      const map = new Map<string, ChatMessage>();
      for (const m of existing) map.set(m.id, m);
      for (const m of incoming) {
        const old = map.get(m.id);
        if (old) {
          const merged = mergeReactionsWithVersion(old, m.reactions ?? [], m.reactionVersion);
          map.set(m.id, {
            ...m,
            reactions: merged.reactions,
            reactionVersion: merged.reactionVersion,
          });
        } else {
          map.set(m.id, m);
        }
      }
      return Array.from(map.values()).sort((a, b) => a.createdAt - b.createdAt);
    };
    if (threadId === MAIN) {
      this.main.update((data) => ({ ...data, messages: mergeList(data.messages) }));
    } else {
      this.serverThreads.update((list) =>
        list.map((t) => (t.id === threadId ? { ...t, messages: mergeList(t.messages) } : t)),
      );
    }
  }

  createThread(title?: string): string {
    const chat: SideChat = {
      id: localId("side"),
      title: title?.trim() || UNTITLED,
      updatedAt: Date.now(),
      messages: [],
      tasks: [],
      decisions: [],
    };
    this.sideChats.update((list) => [chat, ...list]);
    this.selectThread(chat.id);
    this.saveLocal(SIDE_CHATS);
    return chat.id;
  }

  async createServerThread(title?: string): Promise<ChatThread | null> {
    if (!this.supportsServerThreads()) {
      const id = this.createThread(title);
      return { id, title: title?.trim() || UNTITLED, updatedAt: Date.now() };
    }
    const res = await this.requestDetailed<ChatThread>("/v1/threads", {
      method: "POST",
      body: JSON.stringify({ title: title?.trim() || undefined }),
    });
    if (!res.ok) {
      this.showToast(res.error || "新建旁聊失败");
      return null;
    }
    const thread = res.data;
    const side: SideChat = { ...thread, messages: [], tasks: [], decisions: [] };
    this.syncedThreads.add(thread.id);
    this.serverThreads.update((list) => [side, ...list.filter((t) => t.id !== thread.id)]);
    this.selectThread(thread.id);
    return thread;
  }

  private async editServerThread(
    id: string,
    changes: Partial<Pick<ChatThread, "title" | "pinned" | "archived">>,
  ) {
    const res = await this.requestDetailed<ChatThread>(`/v1/threads/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(changes),
    });
    if (!res.ok) {
      this.showToast(res.error || "更新对话失败");
      return;
    }
    const updated = res.data;
    this.serverThreads.update((list) =>
      list.map((t) => (t.id === id ? { ...t, ...updated } : t)),
    );
  }

  private editThread(id: string, changes: Partial<Pick<ChatThread, "title" | "pinned" | "archived">>) {
    if (id === MAIN || !this.chatData(id)) return;
    if (this.isLegacyReadOnlyThread(id)) {
      this.showToast("本机旧存档为只读，无法修改");
      return;
    }
    if (this.supportsServerThreads() && this.serverThreads().some((t) => t.id === id)) {
      void this.editServerThread(id, changes);
      return;
    }
    this.sideChats.update((list) => list.map((s) => (s.id === id ? { ...s, ...changes } : s)));
    this.saveLocal(SIDE_CHATS);
  }

  renameThread(id: string, title: string) {
    if (title.trim()) this.editThread(id, { title: title.trim() });
  }

  pinThread(id: string, pinned: boolean) {
    this.editThread(id, { pinned });
  }

  archiveThread(id: string, archived: boolean) {
    this.editThread(id, { archived });
  }

  async deleteThread(id: string) {
    if (id === MAIN) return;
    if (this.supportsServerThreads() && this.serverThreads().some((t) => t.id === id)) {
      const res = await this.requestDetailed<unknown>(`/v1/threads/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        this.showToast(res.error || "删除对话失败");
        return;
      }
      if (this.activeThreadId() === id) this.selectThread(MAIN);
      this.profiles.remove(this.profileKey(id));
      this.uploads.clear(id);
      this.dismissedQuestions.delete(id);
      this.serverThreads.update((list) => list.filter((s) => s.id !== id));
      return;
    }
    const running = this.byokStreams.get(id);
    if (running) {
      this.byokStreams.delete(id);
      try {
        running.abort.abort();
      } catch {
        // ignore
      }
    }
    const messages = this.sideChats().find((s) => s.id === id)?.messages ?? [];
    const account = uploadAccount(this.bootstrap());
    if (this.activeThreadId() === id) this.selectThread(MAIN);
    this.profiles.remove(this.profileKey(id));
    this.uploads.clear(id);
    this.dismissedQuestions.delete(id);
    this.sideChats.update((list) => list.filter((s) => s.id !== id));
    return this.saveLocal(SIDE_CHATS)
      .then(async (saved) => {
        if (!saved) return;
        for (const message of messages) {
          if (message.attachments?.length) {
            await this.uploads.erase(account, id, message.id, message.attachments);
          }
        }
      })
      .catch(() => this.showToast("聊天已删除，部分附件原件未能清理"));
  }

  private useServerChat(threadId = this.activeThreadId()) {
    if (!this.connected()) return false;
    if (threadId === MAIN) return true;
    return this.supportsServerThreads() && this.serverThreads().some((t) => t.id === threadId);
  }

  private finishPreview() {
    clearTimeout(this.previewTimer);
    this.localPreview.set(null);
  }

  private revealReply(reply: ChatMessage) {
    this.finishPreview();
    const block = reply.blocks[0];
    if (reply.blocks.length !== 1 || block?.type !== "text") return;
    const chars = Array.from(block.markdown);
    const step = Math.max(3, Math.ceil(chars.length / 14));
    let count = 0;
    const advance = () => {
      count += step;
      if (count >= chars.length) return this.finishPreview();
      this.localPreview.set({
        id: reply.id,
        blocks: [{ type: "text", markdown: chars.slice(0, count).join("") }],
      });
      this.previewTimer = setTimeout(advance, 55);
    };
    this.localPreview.set({ id: reply.id, blocks: [] });
    this.previewTimer = setTimeout(advance, chars.length <= 3 ? 850 : 240);
  }

  private updateLocalChat(changes: Partial<ChatData>, firstLine?: string, id = this.activeThreadId()) {
    if (id === MAIN) {
      this.main.update((data) => ({ ...data, ...changes }));
      return this.saveLocal(OFFLINE_DATA);
    }
    const chat = this.sideChats().find((s) => s.id === id);
    if (!chat) return;
    const title =
      !chat.messages.length && chat.title === UNTITLED && firstLine
        ? Array.from(firstLine.replace(/\s+/g, " ")).slice(0, 24).join("")
        : chat.title;
    this.sideChats.update((list) => [
      { ...chat, ...changes, title, updatedAt: Date.now() },
      ...list.filter((s) => s.id !== id),
    ]);
    return this.saveLocal(SIDE_CHATS);
  }

  showToast(msg: string) {
    if (this.disposed) return;
    this.toast.set(msg);
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => this.toast.set(null), 2800);
  }

  private hasCustomRequestOverride(): boolean {
    return this.request !== OkaStore.prototype.request;
  }

  protected async request<T>(path: string, init?: RequestInit): Promise<T | null> {
    const res = await this.rawRequestDetailed<T>(path, init);
    return res.ok ? res.data : null;
  }

  async requestDetailed<T>(
    path: string,
    init?: RequestInit,
    opts?: { skipAuth?: boolean; baseOverride?: string; timeoutMs?: number },
  ): Promise<DetailedResult<T>> {
    if (this.hasCustomRequestOverride() && !opts?.baseOverride && !opts?.skipAuth) {
      const data = await this.request<T>(path, init);
      return data === null
        ? { ok: false, status: 500, error: "request failed" }
        : { ok: true, status: 200, data };
    }
    return this.rawRequestDetailed<T>(path, init, opts);
  }

  private async rawRequestDetailed<T>(
    path: string,
    init?: RequestInit,
    opts?: { skipAuth?: boolean; baseOverride?: string; timeoutMs?: number },
  ): Promise<DetailedResult<T>> {
    const version = this.connectionVersion;
    const url = `${opts?.baseOverride ?? this.baseUrl()}${path}`;
    const headers: Record<string, string> = {};
    if (init?.headers) {
      if (init.headers instanceof Headers) {
        init.headers.forEach((v, k) => {
          headers[k] = v;
        });
      } else if (Array.isArray(init.headers)) {
        for (const [k, v] of init.headers) headers[k] = v;
      } else {
        Object.assign(headers, init.headers);
      }
    }
    if (typeof init?.body === "string" && !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
      headers["content-type"] = "application/json";
    }
    if (this.authToken && !opts?.skipAuth) {
      headers["Authorization"] = `Bearer ${this.authToken}`;
    }

    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    let ac: AbortController | undefined;
    let signalToUse = init?.signal ?? undefined;
    if (opts?.timeoutMs && !signalToUse) {
      ac = new AbortController();
      signalToUse = ac.signal;
      timeoutId = setTimeout(() => ac?.abort(), opts.timeoutMs);
    }

    try {
      const res = await fetch(url, {
        ...init,
        headers,
        signal: signalToUse,
      });
      if (timeoutId) clearTimeout(timeoutId);
      if (!res.ok) {
        let parsed: Partial<ApiErrorBody> | null = null;
        try {
          const text = await res.text();
          if (text) parsed = JSON.parse(text) as Partial<ApiErrorBody>;
        } catch {
          // ignore non-json error body
        }
        const errBody: ApiErrorBody = {
          status: res.status,
          error: parsed?.error || res.statusText || `HTTP ${res.status}`,
          code: parsed?.code,
          requestId: parsed?.requestId,
          quota: parsed?.quota,
          maxBytes: parsed?.maxBytes,
        };
        if (!this.disposed && version === this.connectionVersion) {
          this.lastHttpError.set(errBody);
          if (errBody.quota) {
            this.applyQuotaUpdate(errBody.quota);
          }
          if (res.status === 401 && this.authMode() === "account" && !opts?.skipAuth) {
            await this.handleUnauthorized();
          }
        }
        return {
          ok: false,
          status: errBody.status,
          error: errBody.error,
          code: errBody.code,
          requestId: errBody.requestId,
          quota: errBody.quota,
        };
      }
      if (!this.disposed && version === this.connectionVersion) {
        this.lastHttpError.set(null);
      }
      const value = res.status === 204 ? (true as T) : ((await res.json()) as T);
      if (this.disposed || version !== this.connectionVersion) {
        return { ok: false, status: 0, error: "session changed" };
      }
      return { ok: true, status: res.status, data: value };
    } catch (err) {
      if (timeoutId) clearTimeout(timeoutId);
      const stubMissing = isStubMissingError(err);
      const errMsg = String((err as { message?: string })?.message ?? err ?? "network error");
      if (!stubMissing && !this.disposed && version === this.connectionVersion) {
        this.lastHttpError.set({ status: 0, error: errMsg, code: "NETWORK_ERROR" });
      }
      return {
        ok: false,
        status: 0,
        error: errMsg,
        networkError: true,
        stubMissing,
      };
    }
  }

  private applyQuotaUpdate(quota: AccountQuotaView) {
    this.authInfo.update((prev) => (prev ? { ...prev, quota } : prev));
    this.bootstrap.update((b) => ({ ...b, quota }));
  }

  private async enterStandaloneByok(version?: number) {
    this.abortAllByokStreams();
    this.lastEventSeq = 0;
    this.syncedThreads.clear();
    this.serverThreads.set([]);
    this.offlineSession = null;

    if (!this.enteredStandaloneByok || this.connected() || this.bootstrap().isMock) {
      this.resetToEmptyReleaseState(false);
      await this.loadPersistedChatAndSettings().catch(() => {});
      if (this.disposed || (version !== undefined && version !== this.connectionVersion)) return;
      await this.loadByokStorageData(true);
      if (this.disposed || (version !== undefined && version !== this.connectionVersion)) return;
    } else if (!this.providers().length && !this.routing()) {
      await this.loadByokStorageData(true);
      if (this.disposed || (version !== undefined && version !== this.connectionVersion)) return;
    }

    this.enteredStandaloneByok = true;
    batch(() => {
      this.connected.set(false);
      this.authMode.set("byok");
      this.authScreenVisible.set(false);
      this.booting.set(false);
      this.bootstrap.set({
        ...emptyReleaseBootstrap(),
        authMode: "local_byok",
        isMock: false,
        modelConfigLocked: false,
      });
      this.remote.set(emptyReleaseBootstrap().remoteStatus);
      if (!this.hasRealActiveProvider(this.providers())) {
        this.byokModalOpen.set(true);
      }
    });
  }

  async connect() {
    const version = ++this.connectionVersion;
    ++this.snapshotVersion;
    this.stopEventStream();
    await this.loaded;
    if (this.disposed || version !== this.connectionVersion) return;

    if (this.hasCustomRequestOverride()) {
      const boot = await this.request<BootstrapResponse>("/v1/bootstrap");
      if (this.disposed || version !== this.connectionVersion) return;
      if (!boot) {
        ++this.connectionVersion;
        ++this.snapshotVersion;
        if (this.releaseBuild) {
          if (this.savedAuthMode === "byok" && !this.authToken) {
            await this.enterStandaloneByok();
          } else {
            batch(() => {
              this.restoreOfflineSession();
              this.authScreenVisible.set(true);
              this.booting.set(false);
            });
          }
          return;
        }
        batch(() => {
          this.restoreOfflineSession();
          this.authScreenVisible.set(false);
          this.booting.set(false);
        });
        return;
      }
      batch(() => {
        this.enterServerSession(boot);
        this.authScreenVisible.set(false);
        this.booting.set(false);
      });
      await this.syncAll();
      return;
    }

    let bootRes = await this.rawRequestDetailed<BootstrapResponse>("/v1/bootstrap", undefined, {
      timeoutMs: 1800,
    });
    if (this.disposed || version !== this.connectionVersion) return;

    if (!this.releaseBuild && !bootRes.ok && bootRes.stubMissing && !this.customServerUrlLoaded) {
      for (const candidate of ["http://127.0.0.1:7788", LEGACY_MOCK_URL]) {
        if (this.baseUrl() === candidate) continue;
        const probe = await this.rawRequestDetailed<BootstrapResponse>("/v1/bootstrap", undefined, {
          baseOverride: candidate,
        });
        if (this.disposed || version !== this.connectionVersion) return;
        if (probe.ok || !probe.stubMissing) {
          this.baseUrl.set(candidate);
          bootRes = probe;
          break;
        }
      }
    }

    if (!bootRes.ok) {
      if (bootRes.status === 401) {
        batch(() => {
          if (this.authToken) {
            this.authToken = null;
            this.hasAuthToken.set(false);
            this.authError.set("登录已过期，请重新登录");
          }
          this.clearAccountSessionData();
          this.authScreenVisible.set(true);
          this.booting.set(false);
        });
        return;
      }

      if (this.savedAuthMode === "byok" && !this.authToken) {
        await this.enterStandaloneByok(version);
        return;
      }

      if (this.releaseBuild) {
        batch(() => {
          if (this.authToken) {
            this.authError.set("无法连接到服务器，请检查服务地址");
          }
          this.connected.set(false);
          this.bootstrap.set(emptyReleaseBootstrap());
          this.authScreenVisible.set(true);
          this.booting.set(false);
        });
        return;
      }

      if (bootRes.stubMissing) {
        batch(() => {
          if (this.authToken) {
            this.authScreenVisible.set(true);
          } else {
            this.restoreOfflineSession();
            this.authScreenVisible.set(false);
          }
          this.booting.set(false);
        });
        return;
      }

      // Real network failure (not test stub missing) in dev/test
      batch(() => {
        if (this.authToken) {
          this.authError.set("无法连接到服务器，请检查服务地址");
        }
        this.connected.set(false);
        this.authScreenVisible.set(true);
        this.booting.set(false);
      });
      return;
    }

    const boot = bootRes.data;
    if (this.releaseBuild && boot.isMock) {
      if (this.savedAuthMode === "byok" && !this.authToken) {
        await this.enterStandaloneByok(version);
      } else {
        batch(() => {
          this.resetToEmptyReleaseState(true);
          this.booting.set(false);
        });
      }
      return;
    }
    if (boot.authMode === "account_hosted") {
      if (this.authToken) {
        const meRes = await this.rawRequestDetailed<AuthMeResponse>("/v1/auth/me");
        if (this.disposed || version !== this.connectionVersion) return;
        if (meRes.ok) {
          if (!meRes.data.authenticated) {
            await this.handleUnauthorized();
            this.booting.set(false);
            return;
          }
          batch(() => {
            this.authInfo.set(meRes.data);
            this.authMode.set("account");
            this.authError.set(null);
            this.authScreenVisible.set(false);
            this.enterServerSession({
              ...boot,
              accountId: meRes.data.accountId ?? boot.accountId,
              workspaceId: meRes.data.workspaceId ?? boot.workspaceId,
              role: meRes.data.role ?? boot.role,
              modelConfigLocked: meRes.data.modelConfigLocked,
              quota: meRes.data.quota ?? boot.quota,
            });
            this.booting.set(false);
          });
          await this.syncAll();
          if (!this.disposed && version === this.connectionVersion) this.startEventStream();
          return;
        }
        if (meRes.status === 401) {
          this.booting.set(false);
          return;
        }
        if (!meRes.stubMissing) {
          batch(() => {
            this.authError.set(meRes.error || "验证登录状态失败");
            this.connected.set(false);
            this.authScreenVisible.set(true);
            this.booting.set(false);
          });
          return;
        }
      } else if (this.savedAuthMode === "byok") {
        await this.enterStandaloneByok(version);
        return;
      } else {
        batch(() => {
          this.bootstrap.set(boot);
          this.connected.set(false);
          this.authScreenVisible.set(true);
          this.booting.set(false);
        });
        return;
      }
    } else if (boot.authMode === "local_byok") {
      if (!this.authToken && !this.isEmbed && this.savedAuthMode !== "byok") {
        batch(() => {
          this.bootstrap.set(boot);
          this.connected.set(false);
          this.authScreenVisible.set(true);
          this.booting.set(false);
        });
        return;
      }
      this.authMode.set(this.authToken || this.isEmbed ? "account" : "byok");
    }

    batch(() => {
      this.authScreenVisible.set(false);
      this.enterServerSession(boot);
      this.booting.set(false);
    });
    await this.syncAll();
    if (!this.disposed && version === this.connectionVersion) {
      if (this.authMode() === "byok" && !boot.isMock && !this.hasRealActiveProvider(this.providers())) {
        this.byokModalOpen.set(true);
      }
      this.startEventStream();
    }
  }

  async login(username: string, password: string, serverUrl?: string): Promise<boolean> {
    const trimmedUser = username.trim();
    if (!trimmedUser || !password) {
      this.authError.set("请输入用户名和密码");
      return false;
    }
    if (serverUrl !== undefined) {
      const ok = await this.setServerUrl(serverUrl);
      if (!ok) {
        this.authError.set("请输入有效的服务地址（http:// 或 https://）");
        return false;
      }
    }
    this.authError.set(null);
    const loginRes = await this.rawRequestDetailed<LoginResponse>(
      "/v1/auth/login",
      {
        method: "POST",
        body: JSON.stringify({ username: trimmedUser, password }),
      },
      { skipAuth: true },
    );
    if (!loginRes.ok) {
      const msg =
        loginRes.code === "ACCOUNT_DISABLED" || loginRes.status === 403
          ? "账号已被禁用，请联系管理员"
          : loginRes.code === "INVALID_CREDENTIALS" || loginRes.status === 401
            ? "用户名或密码错误"
            : loginRes.code === "AUTH_UNAVAILABLE"
              ? "当前为本机 BYOK 服务，请点击「跳过登录」或连接云端账号服务"
              : loginRes.networkError
              ? `无法连接服务器（${this.baseUrl()}），请检查地址或服务状态`
              : loginRes.error || "登录失败";
      this.authError.set(msg);
      return false;
    }

    const data = loginRes.data;
    this.authToken = data.token;
    this.isEmbed = false;
    this.savedAuthMode = "account";
    this.hasAuthToken.set(true);
    this.authMode.set("account");
    await Promise.all([
      Storage.setItem(AUTH_TOKEN_KEY, data.token).catch(() => {}),
      Storage.setItem(AUTH_MODE_KEY, "account").catch(() => {}),
    ]);
    await this.connect();
    if (!this.connected()) {
      // Fallback if /v1/bootstrap or /v1/auth/me was not stubbed separately in a minimal test
      const err = this.authError();
      if (!err) {
        this.authError.set("登录后未能加载工作区");
      }
      return false;
    }
    return true;
  }

  async skipToByok(): Promise<void> {
    const version = ++this.connectionVersion;
    ++this.snapshotVersion;
    this.stopEventStream();
    await this.loaded;
    if (this.disposed || version !== this.connectionVersion) return;

    this.authToken = null;
    this.isEmbed = false;
    this.hasAuthToken.set(false);
    this.savedAuthMode = "byok";
    this.authError.set(null);
    this.authInfo.set(null);
    this.managedUsers.set([]);
    await Promise.all([
      Storage.removeItem(AUTH_TOKEN_KEY).catch(() => {}),
      Storage.setItem(AUTH_MODE_KEY, "byok").catch(() => {}),
    ]);
    if (this.disposed || version !== this.connectionVersion) return;

    if (isLocalServerUrl(this.baseUrl())) {
      const bootRes = await this.rawRequestDetailed<BootstrapResponse>("/v1/bootstrap", undefined, {
        skipAuth: true,
        timeoutMs: 1500,
      });
      if (this.disposed || version !== this.connectionVersion) return;
      if (bootRes.ok && bootRes.data.authMode !== "account_hosted" && !(this.releaseBuild && bootRes.data.isMock)) {
        batch(() => {
          this.authMode.set("byok");
          this.authScreenVisible.set(false);
          this.booting.set(false);
          this.enterServerSession(bootRes.data);
        });
        await this.syncAll();
        if (!this.disposed && version === this.connectionVersion) {
          if (!bootRes.data.isMock && !this.hasRealActiveProvider(this.providers())) {
            this.byokModalOpen.set(true);
          }
          this.startEventStream();
        }
        return;
      }
    }

    if (this.disposed || version !== this.connectionVersion) return;
    await this.enterStandaloneByok(version);
  }

  async logout(): Promise<void> {
    const scopeKey = this.scopedStorageKey("oka.library.spaces");
    if (this.connected() && this.authToken) {
      await this.rawRequestDetailed("/v1/auth/logout", { method: "POST" }).catch(() => {});
    }
    this.authToken = null;
    this.isEmbed = false;
    this.hasAuthToken.set(false);
    this.savedAuthMode = null;
    await Promise.all([
      Storage.removeItem(AUTH_TOKEN_KEY).catch(() => {}),
      Storage.removeItem(AUTH_MODE_KEY).catch(() => {}),
      scopeKey !== "oka.library.spaces" ? Storage.removeItem(scopeKey).catch(() => {}) : Promise.resolve(),
    ]);
    if (this.disposed) return;
    batch(() => {
      this.clearAccountSessionData();
      this.authMode.set(null);
      this.authError.set(null);
      this.byokModalOpen.set(false);
      this.authScreenVisible.set(true);
    });
  }

  openAuthGate() {
    this.authError.set(null);
    this.byokModalOpen.set(false);
    this.authScreenVisible.set(true);
  }

  openByokModal(provider: ModelProviderConfig | null = null) {
    this.editingProvider.set(provider);
    this.byokModalOpen.set(true);
  }

  closeByokModal() {
    this.byokModalOpen.set(false);
    this.editingProvider.set(null);
  }

  async refreshAuthMe(): Promise<AuthMeResponse | null> {
    if (!this.connected() || !this.authToken) return null;
    const res = await this.rawRequestDetailed<AuthMeResponse>("/v1/auth/me");
    if (!res.ok || this.disposed) return null;
    this.authInfo.set(res.data);
    this.bootstrap.update((b) => ({
      ...b,
      accountId: res.data.accountId ?? b.accountId,
      workspaceId: res.data.workspaceId ?? b.workspaceId,
      role: res.data.role ?? b.role,
      modelConfigLocked: res.data.modelConfigLocked,
      quota: res.data.quota ?? b.quota,
    }));
    return res.data;
  }

  dispose() {
    this.disposed = true;
    this.abortAllByokStreams();
    this.stopEventStream();
    this.clearOwnedPreviewUrls();
    this.uploads.clear();
    this.finishPreview();
    if (this.toastTimer) clearTimeout(this.toastTimer);
    if (this.messageHandler) {
      for (const target of this.messageTargets.splice(0)) {
        try {
          target.removeEventListener?.("message", this.messageHandler);
        } catch {
          // ignore
        }
      }
    }
  }

  private stopEventStream() {
    ++this.sseGeneration;
    if (this.sseRetryTimer) {
      clearTimeout(this.sseRetryTimer);
      this.sseRetryTimer = null;
    }
    if (this.sseAbort) {
      this.sseAbort.abort();
      this.sseAbort = null;
    }
    this.sseConnected.set(false);
  }

  startEventStream() {
    this.stopEventStream();
    if (!this.connected() || this.disposed || this.hasCustomRequestOverride()) return;
    const gen = ++this.sseGeneration;
    this.sseBackoffMs = 3000;
    void this.runSseLoop(gen);
  }

  private scheduleSseReconnect(gen: number) {
    if (this.disposed || !this.connected() || gen !== this.sseGeneration) return;
    if (this.sseRetryTimer) clearTimeout(this.sseRetryTimer);
    const delay = Math.max(3000, this.sseBackoffMs);
    this.sseRetryTimer = setTimeout(() => {
      this.sseRetryTimer = null;
      if (this.disposed || !this.connected() || gen !== this.sseGeneration) return;
      void this.syncChat().finally(() => {
        if (!this.disposed && this.connected() && gen === this.sseGeneration) {
          void this.runSseLoop(gen);
        }
      });
    }, delay);
  }

  private async runSseLoop(gen: number) {
    if (this.disposed || !this.connected() || gen !== this.sseGeneration) return;
    const ac = new AbortController();
    this.sseAbort = ac;
    const query = this.lastEventSeq > 0 ? `?after_seq=${this.lastEventSeq}` : "";
    try {
      const res = await fetch(`${this.baseUrl()}/v1/events${query}`, {
        headers: {
          ...this.authHeaders(),
          Accept: "text/event-stream",
        },
        signal: ac.signal,
      });
      if (this.disposed || gen !== this.sseGeneration) return;
      if (res.status === 401 && this.authMode() === "account") {
        await this.handleUnauthorized();
        return;
      }
      if (!res.ok || !res.body || typeof res.body.getReader !== "function") {
        this.sseConnected.set(false);
        this.sseBackoffMs = res.status === 404 ? 3000 : Math.min(15000, Math.round(this.sseBackoffMs * 1.5));
        this.scheduleSseReconnect(gen);
        return;
      }

      this.sseConnected.set(true);
      this.sseBackoffMs = 3000;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (!this.disposed && gen === this.sseGeneration) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        buffer += decoder.decode(value, { stream: true });
        const keepTailCr = buffer.endsWith("\r");
        const body = (keepTailCr ? buffer.slice(0, -1) : buffer)
          .replace(/\r\n/g, "\n")
          .replace(/\r/g, "\n");
        let start = 0;
        let idx = body.indexOf("\n\n", start);
        while (idx !== -1) {
          const rawFrame = body.slice(start, idx);
          start = idx + 2;
          await this.processSseFrame(rawFrame, gen);
          if (this.disposed || gen !== this.sseGeneration) return;
          idx = body.indexOf("\n\n", start);
        }
        buffer = body.slice(start) + (keepTailCr ? "\r" : "");
      }
      buffer += decoder.decode();
      if (buffer.trim() && !this.disposed && gen === this.sseGeneration) {
        const tail = buffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
        for (const frame of tail.split("\n\n")) {
          if (frame.trim()) {
            await this.processSseFrame(frame, gen);
            if (this.disposed || gen !== this.sseGeneration) return;
          }
        }
      }
    } catch (err) {
      if (ac.signal.aborted || this.disposed || gen !== this.sseGeneration) return;
      this.sseConnected.set(false);
      // Keep 3000 ms for stubbed legacy tests where /v1/events isn't listed; otherwise backoff >= 3000 ms
      this.sseBackoffMs = isStubMissingError(err)
        ? 3000
        : Math.min(15000, Math.round(this.sseBackoffMs * 1.5));
      this.scheduleSseReconnect(gen);
      return;
    }

    if (!this.disposed && this.connected() && gen === this.sseGeneration) {
      this.sseConnected.set(false);
      this.scheduleSseReconnect(gen);
    }
  }

  private async processSseFrame(rawFrame: string, gen: number) {
    if (!rawFrame.trim() || this.disposed || gen !== this.sseGeneration) return;
    let frameId = "";
    const dataLines: string[] = [];
    for (const line of rawFrame.split("\n")) {
      if (line.startsWith(":")) continue;
      if (line.startsWith("id:")) {
        frameId = line.slice(3).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (frameId && /^\d+$/.test(frameId)) {
      const seq = Number(frameId);
      if (Number.isSafeInteger(seq) && seq > this.lastEventSeq) {
        this.lastEventSeq = seq;
      }
    }
    if (!dataLines.length) return;
    try {
      const ev = JSON.parse(dataLines.join("\n")) as ServerEvent;
      await this.handleServerEvent(ev);
    } catch {
      // ignore malformed event payload
    }
  }

  async handleServerEvent(ev: ServerEvent) {
    if (this.disposed || !ev || typeof ev !== "object") return;
    switch (ev.type) {
      case "hello": {
        this.bootstrap.update((b) => ({
          ...b,
          serverMode: ev.payload.server_mode,
          isMock: ev.payload.is_mock,
          capabilities: ev.payload.capabilities,
        }));
        if (ev.payload.resyncRequired) {
          this.syncedThreads.clear();
          await this.syncAll();
        }
        break;
      }
      case "message.upsert": {
        const msg = ev.payload.message;
        const tid = msg.threadId || MAIN;
        this.upsertMessageInThread(tid, msg);
        if (
          msg.blocks.some(
            (b) =>
              (b.type === "artifact" || b.type === "image" || b.type === "video") &&
              !this.artifacts().some((a) => a.id === b.artifact_id),
          )
        ) {
          const arts = await this.request<Artifact[]>("/v1/artifacts");
          if (arts && !this.disposed) this.artifacts.set(arts);
        }
        if (msg.role === "assistant" && msg.status !== "streaming") {
          void this.refreshAuthMe();
          void this.request<UsageReport>("/v1/usage/report").then((u) => {
            if (u && !this.disposed) this.usage.set(u);
          });
        }
        break;
      }
      case "message.reaction": {
        const tid = ev.payload.thread_id || MAIN;
        this.applyReactionUpdate(tid, ev.payload.message_id, ev.payload.reactions, ev.payload.reaction_version);
        break;
      }
      case "task.progress": {
        const task = ev.payload.task;
        this.upsertTask(task);
        if (task.state === "done" || task.state === "failed" || task.state === "canceled") {
          void this.refreshAuthMe();
        }
        break;
      }
      case "decision.open":
      case "decision.resolved": {
        const card = ev.payload.decision;
        const tid = card.threadId || MAIN;
        this.upsertDecisionInThread(tid, card);
        break;
      }
      case "inbox.updated": {
        const { task_id, thread_id, items } = ev.payload;
        this.inbox.update((prev) => [
          ...prev.filter((i) =>
            thread_id ? (i.threadId || MAIN) !== thread_id : i.taskId !== task_id,
          ),
          ...items,
        ]);
        break;
      }
      case "artifact.published": {
        const art = ev.payload.artifact;
        this.artifacts.update((list) => [art, ...list.filter((a) => a.id !== art.id)]);
        break;
      }
      case "artifact.removed": {
        const aid = ev.payload.artifact_id;
        this.artifacts.update((list) => list.filter((a) => a.id !== aid));
        break;
      }
      case "schedule.changed": {
        const schs = await this.request<Schedule[]>("/v1/schedules");
        if (schs && !this.disposed) this.schedules.set(schs);
        break;
      }
      case "todo.changed": {
        const tds = await this.request<TodoItem[]>("/v1/todos");
        if (tds && !this.disposed) this.todos.set(tds);
        break;
      }
      case "watcher.event": {
        const wts = await this.request<Watcher[]>("/v1/watchers");
        if (wts && !this.disposed) this.watchers.set(wts);
        break;
      }
      case "memory.changed": {
        const mems = await this.request<MemoryDocSummary[]>("/v1/memory/docs");
        if (mems && !this.disposed) this.memoryDocs.set(mems);
        if (ev.payload.path && this.memoryContents.has(ev.payload.path)) {
          const detail = await this.request<MemoryDocDetail>(
            `/v1/memory/docs/${encodeURIComponent(ev.payload.path)}`,
          );
          if (detail && !this.disposed) this.memoryContents.set(ev.payload.path, detail.content);
        }
        break;
      }
      case "system.status": {
        this.channels.set(ev.payload.channels);
        this.remote.set(ev.payload.remote);
        break;
      }
      case "thread.changed": {
        const { thread_id, action, thread } = ev.payload;
        if (action === "deleted") {
          if (this.activeThreadId() === thread_id) this.selectThread(MAIN);
          this.serverThreads.update((list) => list.filter((t) => t.id !== thread_id));
        } else if (thread && thread.id !== MAIN) {
          this.serverThreads.update((list) => {
            const existing = list.find((t) => t.id === thread.id);
            const next: SideChat = existing
              ? { ...existing, ...thread }
              : { ...thread, messages: [], tasks: [], decisions: [] };
            return existing ? list.map((t) => (t.id === thread.id ? next : t)) : [next, ...list];
          });
        } else {
          await this.syncThreads();
        }
        break;
      }
    }
  }

  private upsertMessageInThread(threadId: string, msg: ChatMessage) {
    const patch = (data: ChatData): ChatData => {
      const idx = data.messages.findIndex((m) => m.id === msg.id);
      if (idx >= 0) {
        const old = data.messages[idx];
        const mergedReactions = mergeReactionsWithVersion(old, msg.reactions ?? [], msg.reactionVersion);
        const nextMsg: ChatMessage = {
          ...msg,
          reactions: mergedReactions.reactions,
          reactionVersion: mergedReactions.reactionVersion,
        };
        const nextMsgs = [...data.messages];
        nextMsgs[idx] = nextMsg;
        return { ...data, messages: nextMsgs };
      }
      return { ...data, messages: [...data.messages, msg] };
    };
    if (threadId === MAIN) {
      this.main.update(patch);
    } else {
      let insertedMissing = false;
      this.serverThreads.update((list) => {
        if (!list.some((t) => t.id === threadId)) {
          insertedMissing = true;
          return [
            {
              id: threadId,
              title: UNTITLED,
              updatedAt: msg.createdAt,
              messages: [msg],
              tasks: [],
              decisions: [],
            },
            ...list,
          ];
        }
        return list.map((t) => (t.id === threadId ? { ...t, ...patch(t), updatedAt: Math.max(t.updatedAt, msg.createdAt) } : t));
      });
      if (insertedMissing && this.supportsServerThreads()) {
        void this.syncThreads();
      }
    }
  }

  private applyReactionUpdate(
    threadId: string,
    messageId: string,
    reactions: MessageReaction[],
    reactionVersion?: number,
  ) {
    const patch = (data: ChatData): ChatData => {
      let changed = false;
      const messages = data.messages.map((m) => {
        if (m.id !== messageId) return m;
        const merged = mergeReactionsWithVersion(m, reactions, reactionVersion);
        if (!merged.accepted) return m;
        changed = true;
        return {
          ...m,
          reactions: merged.reactions,
          reactionVersion: merged.reactionVersion,
        };
      });
      return changed ? { ...data, messages } : data;
    };
    if (threadId === MAIN) {
      this.main.update(patch);
    } else {
      this.serverThreads.update((list) =>
        list.map((t) => (t.id === threadId || t.messages.some((m) => m.id === messageId) ? { ...t, ...patch(t) } : t)),
      );
      this.sideChats.update((list) =>
        list.map((t) => (t.id === threadId || t.messages.some((m) => m.id === messageId) ? { ...t, ...patch(t) } : t)),
      );
    }
  }

  private upsertTask(task: TaskSummary) {
    const updateTasks = (list: TaskSummary[]) => {
      const idx = list.findIndex((t) => t.taskId === task.taskId);
      if (idx >= 0) {
        const next = [...list];
        next[idx] = task;
        return next;
      }
      return [...list, task];
    };
    if (this.main().tasks.some((t) => t.taskId === task.taskId) || this.main().messages.some((m) => m.taskId === task.taskId)) {
      this.main.update((d) => ({ ...d, tasks: updateTasks(d.tasks) }));
      return;
    }
    const matchingServer = this.serverThreads().find(
      (t) => t.tasks.some((x) => x.taskId === task.taskId) || t.messages.some((m) => m.taskId === task.taskId),
    );
    if (matchingServer) {
      this.serverThreads.update((list) =>
        list.map((t) => (t.id === matchingServer.id ? { ...t, tasks: updateTasks(t.tasks) } : t)),
      );
      return;
    }
    // Fall back to active thread if it's a server thread
    const active = this.activeThreadId();
    if (active !== MAIN && this.serverThreads().some((t) => t.id === active)) {
      this.serverThreads.update((list) =>
        list.map((t) => (t.id === active ? { ...t, tasks: updateTasks(t.tasks) } : t)),
      );
    } else {
      this.main.update((d) => ({ ...d, tasks: updateTasks(d.tasks) }));
    }
  }

  private upsertDecisionInThread(threadId: string, card: DecisionCard) {
    const patch = (data: ChatData): ChatData => {
      const idx = data.decisions.findIndex((d) => d.decisionId === card.decisionId);
      if (idx >= 0) {
        const next = [...data.decisions];
        next[idx] = card;
        return { ...data, decisions: next };
      }
      return { ...data, decisions: [...data.decisions, card] };
    };
    if (threadId === MAIN) {
      this.main.update(patch);
    } else {
      this.serverThreads.update((list) =>
        list.map((t) => (t.id === threadId ? { ...t, ...patch(t) } : t)),
      );
    }
  }

  async syncThreads() {
    if (!this.supportsServerThreads()) return;
    const res = await this.request<ThreadsListResponse>("/v1/threads?limit=200");
    if (!res || this.disposed || !Array.isArray(res.items)) return;
    const existing = new Map(this.serverThreads().map((t) => [t.id, t]));
    const next: SideChat[] = res.items
      .filter((t) => t.id !== MAIN)
      .map((t) => {
        const prev = existing.get(t.id);
        return prev
          ? { ...prev, ...t }
          : { ...t, messages: [], tasks: [], decisions: [] };
      });
    this.serverThreads.set(next);
  }

  async syncAll() {
    const version = this.connectionVersion;
    if (this.supportsServerThreads()) {
      await this.syncThreads();
      if (this.disposed || version !== this.connectionVersion) return;
    }
    await this.syncChat();
    if (this.disposed || version !== this.connectionVersion) return;
    const [arts, schs, tds, wts, mems, provs, routingCfg, usg, mcps, sks, sb, chs, rem, triage] =
      await Promise.all([
        this.request<Artifact[]>("/v1/artifacts"),
        this.request<Schedule[]>("/v1/schedules"),
        this.request<TodoItem[]>("/v1/todos"),
        this.request<Watcher[]>("/v1/watchers"),
        this.request<MemoryDocSummary[]>("/v1/memory/docs"),
        this.request<ModelProviderConfig[]>("/v1/models/providers"),
        this.request<ModelRoutingConfig>("/v1/models/routing"),
        this.request<UsageReport>("/v1/usage/report"),
        this.request<McpServerView[]>("/v1/mcp/servers"),
        this.request<SkillView[]>("/v1/skills"),
        this.request<SandboxPolicy>("/v1/sandbox/policy"),
        this.request<ChannelView[]>("/v1/channels"),
        this.request<RemoteStatusView>("/v1/remote/status"),
        this.request<TriagePolicy>("/v1/triage/policy"),
      ]);
    if (this.disposed || version !== this.connectionVersion) return;
    if (arts) this.artifacts.set(arts);
    if (schs) this.schedules.set(schs);
    if (tds) this.todos.set(tds);
    if (wts) this.watchers.set(wts);
    if (mems) this.memoryDocs.set(mems);
    if (provs) this.providers.set(provs);
    if (routingCfg) this.routing.set(routingCfg);
    if (usg) this.usage.set(usg);
    if (mcps) this.mcpServers.set(mcps);
    if (sks) this.skills.set(sks);
    if (sb) this.sandbox.set(sb);
    if (chs) this.channels.set(chs);
    if (rem) this.remote.set(rem);
    if (triage) this.triage.set(triage);
  }

  async syncThreadSnapshot(threadId: string) {
    if (!this.connected()) return;
    const version = ++this.snapshotVersion;
    const qs = threadId && threadId !== MAIN && !this.bootstrap().isMock
      ? `?threadId=${encodeURIComponent(threadId)}`
      : "";
    const snap = await this.request<ChatSnapshotResponse>(`/v1/chat/snapshot${qs}`);
    if (this.disposed || version !== this.snapshotVersion || !snap) return;
    this.syncedThreads.add(threadId);
    if (typeof snap.snapshotSeq === "number" && snap.snapshotSeq > this.lastEventSeq) {
      this.lastEventSeq = snap.snapshotSeq;
    }
    if (snap.inbox) {
      this.inbox.set(snap.inbox);
    }

    const previous = this.chatData(threadId) ?? { messages: [], tasks: [], decisions: [] };
    const last = snap.messages.at(-1);
    const restored = last && snap.restoredMessageIds?.includes(last.id);
    if (threadId === MAIN) {
      this.restoredTail.set(restored ? last?.id : undefined);
    }

    const mergedMessages = snap.messages.map((msg, index) => {
      const prevById = previous.messages.find((m) => m.id === msg.id);
      const mergedReactions = mergeReactionsWithVersion(prevById, msg.reactions ?? [], msg.reactionVersion);
      const normalized: ChatMessage = {
        ...msg,
        reactions: mergedReactions.reactions,
        reactionVersion: mergedReactions.reactionVersion,
      };
      const old = previous.messages[index];
      return old?.id === normalized.id && JSON.stringify(old) === JSON.stringify(normalized) ? old : normalized;
    });

    const data: ChatData = {
      messages: mergedMessages,
      tasks: snap.tasks ?? [],
      decisions: snap.decisions ?? [],
    };
    if (JSON.stringify({ messages: previous.messages, tasks: previous.tasks, decisions: previous.decisions }) === JSON.stringify(data)) {
      return;
    }

    if (snap.messages.some((msg) => msg.attachments?.some((ref) => !ref.url))) {
      await this.uploads.restoreLegacy(uploadAccount(this.bootstrap()), snap.messages);
      if (this.disposed || version !== this.snapshotVersion) return;
    }

    if (threadId === MAIN) {
      this.main.set(data);
    } else {
      this.serverThreads.update((list) =>
        list.map((t) => (t.id === threadId ? { ...t, ...data } : t)),
      );
    }

    if (
      snap.messages.some((m) =>
        m.blocks.some(
          (b) =>
            (b.type === "artifact" || b.type === "image" || b.type === "video") &&
            !this.artifacts().some((a) => a.id === b.artifact_id),
        ),
      )
    ) {
      const arts = await this.request<Artifact[]>("/v1/artifacts");
      if (arts && !this.disposed) this.artifacts.set(arts);
    }
  }

  async syncChat() {
    if (!this.connected()) return;
    const active = this.activeThreadId();
    const target = !this.bootstrap().isMock && this.isServerThread(active) ? active : MAIN;
    await this.syncThreadSnapshot(target);
  }

  async uploadFile(file: File): Promise<ChatAttachmentRef | null> {
    if (this.avatarFiles.has(file)) {
      this.showToast("头像图片仅保存在本机");
      return null;
    }
    if (file.size > MAX_ATTACHMENT_BYTES) {
      this.showToast("每个附件最大 50 MB");
      return null;
    }
    const stayLocal =
      !this.useServerChat() ||
      (this.authMode() === "byok" && !isLocalServerUrl(this.baseUrl()));
    if (stayLocal) {
      return this.uploads.stage(
        {
          id: localId("file"),
          name: file.name,
          mime: file.type || "application/octet-stream",
          size: file.size,
        },
        file,
      );
    }
    const body = new FormData();
    body.append("file", file, file.name);
    const receipt = await this.request<ChatAttachmentRef>("/v1/uploads", { method: "POST", body });
    if (!receipt?.id || receipt.size !== file.size) {
      this.showToast(this.lastHttpError()?.error || "附件上传失败，请重新选择文件");
      return null;
    }
    return this.uploads.stage(receipt, file);
  }

  private profileKey(id = this.activeThreadId()) {
    const profile = this.bootstrap().profile;
    return JSON.stringify([id, id === MAIN && this.connected(), profile ? identityKey(profile) : ""]);
  }

  private readonly avatarFiles = new WeakSet<File>();

  markAvatar(file: File) {
    this.avatarFiles.add(file);
  }

  pendingProfile(id = this.activeThreadId()) {
    const messages = id === this.activeThreadId() ? this.messages() : this.messagesForThread(id);
    return this.profiles.waiting(this.profileKey(id), messages.at(-1));
  }

  cancelPendingProfile(id = this.activeThreadId()) {
    this.profiles.cancel(this.profileKey(id));
  }

  expectsProfilePhoto(text: string) {
    const waiting = this.pendingProfile();
    const request = profileRequest(text, waiting);
    return request
      ? request.field === "avatar" && request.value !== null
      : (waiting === "avatar" && !text.trim()) || profileIntent(text, true) === "avatar";
  }

  sendProfileMessage(text: string, files: File[] = [], replyToId?: string): Promise<boolean> | undefined {
    const key = this.profileKey();
    const last = this.messages().at(-1);
    const pending = this.pendingProfile();
    const line = text.trim();
    const followUp = !replyToId || replyToId === last?.id ? pending : undefined;
    const request =
      profileRequest(line, followUp) ??
      (files.length && followUp === "avatar" && !line ? { field: "avatar" as const } : undefined);
    if (!request) {
      if (files.length && (files.some((f) => this.avatarFiles.has(f)) || profileIntent(line, true) === "avatar")) {
        files.forEach((file) => this.markAvatar(file));
        this.showToast("图片未上传。请发送“更换头像”或移除图片。");
        return Promise.resolve(false);
      }
      return;
    }
    files.forEach((file) => this.markAvatar(file));
    const account = this.bootstrap().profile;
    if (!account) {
      this.showToast("账号暂不可用，请稍后重试");
      return Promise.resolve(false);
    }
    const after = this.activeChat().messages.at(-1)?.id;
    return applyProfileRequest(request, files, identityKey(account))
      .then(({ reply, next }) => {
        if (this.disposed) return true;
        const now = Date.now();
        const user: ChatMessage = {
          id: localId("profile_user"),
          role: "user",
          createdAt: now,
          status: "complete",
          replyToId,
          blocks: [{ type: "text", markdown: line || "使用这张图片作为头像" }],
        };
        const answer: ChatMessage = {
          id: localId("profile_reply"),
          role: "assistant",
          status: "complete",
          createdAt: now + 1,
          replyToId: user.id,
          blocks: [{ type: "text", markdown: reply }],
        };
        batch(() => {
          if (this.profileKey() === key) this.revealReply(answer);
          this.profiles.append(key, { after, messages: [user, answer], next });
        });
        return true;
      })
      .catch((error) => {
        this.showToast(error instanceof PhotoError ? error.message : "资料未能保存到本机，请重试");
        return false;
      });
  }

  async sendMessage(
    text: string,
    attachments: ChatAttachmentRef[] = [],
    replyToId?: string,
    options?: {
      targetThreadId?: string;
      contextRefs?: ContextRef[];
      mode?: DispatchMode;
      idempotencyKey?: string;
    },
  ): Promise<boolean> {
    const trimmed = text.trim();
    if (!trimmed && !attachments.length) return false;
    const threadId = options?.targetThreadId ?? this.activeThreadId();

    if (this.isLegacyReadOnlyThread(threadId)) {
      this.showToast("本机旧存档为只读，请新建旁聊或在主聊天发送");
      return false;
    }

    if (!attachments.length) {
      const local = this.sendProfileMessage(trimmed, [], replyToId);
      if (local) return local;
    } else if (profileRequest(trimmed)?.field === "avatar" || profileIntent(trimmed, true) === "avatar") {
      this.showToast("请移除附件，重新选择本机图片");
      return false;
    }
    this.cancelPendingProfile();
    if (replyToId?.startsWith("profile_")) replyToId = undefined;

    const goal =
      this.bootstrap().isMock && !attachments.length && !replyToId ? this.goalTurn(trimmed) : undefined;

    if (this.useServerChat(threadId)) {
      const contextRefs = options?.contextRefs?.length ? options.contextRefs : undefined;
      const sig = JSON.stringify({
        threadId,
        text: trimmed,
        atts: attachments.map((a) => a.id),
        replyToId,
        contextRefs,
      });
      const idemKey =
        options?.idempotencyKey ??
        (this.pendingSendKey?.signature === sig ? this.pendingSendKey.key : makeIdempotencyKey());
      this.pendingSendKey = { signature: sig, key: idemKey };

      const payload: SendMessageRequest & { mockReply?: string } = {
        text: trimmed,
        mode: options?.mode ?? "auto",
        attachments,
        replyToId,
        idempotencyKey: idemKey,
        ...(threadId !== MAIN || !this.bootstrap().isMock ? { threadId } : {}),
        ...(contextRefs ? { contextRefs } : {}),
        ...(goal?.reply ? { mockReply: goal.reply } : {}),
      };

      let sent: SendMessageResponse | null = null;
      if (this.hasCustomRequestOverride()) {
        sent = await this.request<SendMessageResponse>("/v1/chat/send", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        if (!sent) {
          this.showToast("发送失败，请检查服务连接后重试");
          return false;
        }
      } else {
        const res = await this.rawRequestDetailed<SendMessageResponse>("/v1/chat/send", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          if (res.status === 402 || res.code === "QUOTA_EXCEEDED") {
            this.pendingSendKey = null;
            this.showToast("账号 Token 额度已用尽，请联系管理员扩容");
          } else if (res.status === 400 || res.status === 404 || res.status === 409) {
            this.pendingSendKey = null;
            this.showToast(res.error || "发送失败");
          } else {
            this.showToast("发送失败，请检查服务连接后重试");
          }
          return false;
        }
        sent = res.data;
      }

      this.pendingSendKey = null;
      const id = sent.messageId;
      const action = sent.action;
      if (!id) {
        await this.syncThreadSnapshot(threadId);
      } else if (action === "duplicate") {
        // Idempotent replay: do not insert a duplicate phantom bubble
        if (!this.messagesForThread(threadId).some((m) => m.id === id)) {
          await this.syncThreadSnapshot(threadId);
        }
      } else {
        if (attachments.some((ref) => !ref.url)) {
          const version = this.connectionVersion;
          try {
            attachments = await this.uploads.prepare(
              uploadAccount(this.bootstrap()),
              threadId,
              id,
              attachments,
              true,
            );
          } catch {
            this.showToast("消息已发送，未能将附件原件保存到本机");
          }
          if (this.disposed || version !== this.connectionVersion) return true;
        }
        this.uploads.commit(threadId, id, attachments);
        const existingMsgs = this.chatData(threadId)?.messages ?? [];
        if (!existingMsgs.some((m) => m.id === id)) {
          const user: ChatMessage = {
            id,
            role: "user",
            status: "complete",
            createdAt: Date.now(),
            attachments,
            replyToId,
            threadId,
            taskId: sent.taskId,
            blocks: trimmed ? [{ type: "text", markdown: trimmed }] : [],
          };
          this.upsertMessageInThread(threadId, user);
        }
        if (action === "queued") {
          this.showToast("消息已加入当前任务队列");
        }
        if (!this.sseConnected()) {
          void this.syncThreadSnapshot(threadId);
        }
      }
      if (goal?.save) await goal.save();
      return true;
    }

    const allowLegacyDevSideChatMock =
      !this.releaseBuild &&
      this.connected() &&
      this.authMode() === null &&
      !this.bootstrap().authMode;
    if (!this.bootstrap().isMock && !allowLegacyDevSideChatMock) {
      return this.sendStandaloneByokMessage(trimmed, attachments, replyToId, threadId);
    }

    const now = Date.now();
    const account = uploadAccount(this.bootstrap());
    const user: ChatMessage = {
      id: localId("msg_u"),
      role: "user",
      status: "complete",
      createdAt: now,
      blocks: trimmed ? [{ type: "text", markdown: trimmed }] : [],
      attachments,
      replyToId,
    };
    if (attachments.length) {
      try {
        attachments = await this.uploads.prepare(account, threadId, user.id, attachments);
        user.attachments = attachments;
      } catch {
        this.showToast("未能保存附件，请检查本机可用空间后重试");
        return false;
      }
      if (
        this.disposed ||
        !this.chatData(threadId) ||
        this.useServerChat(threadId) ||
        uploadAccount(this.bootstrap()) !== account
      ) {
        await this.uploads.erase(account, threadId, user.id, attachments).catch(() => {});
        this.showToast("会话已变化，请重新发送附件");
        return false;
      }
    }
    const chat = this.chatData(threadId)!;
    const decision = goal ? undefined : localDecision(trimmed, now + 1);
    const reply: ChatMessage = {
      id: localId("msg_a"),
      role: "assistant",
      status: "complete",
      createdAt: now + 1,
      replyToId: user.id,
      blocks: goal
        ? [{ type: "text", markdown: goal.reply }]
        : decision
          ? [{ type: "decision_ref", decision_id: decision.decisionId }]
          : localReply(trimmed, attachments, this.artifacts()),
    };
    const saved = batch(() => {
      if (!attachments.length) this.revealReply(reply);
      else if (this.activeThreadId() === threadId) this.finishPreview();
      return this.updateLocalChat(
        {
          messages: [...chat.messages, user, reply],
          decisions: decision ? [...chat.decisions, decision] : chat.decisions,
        },
        trimmed || attachments[0]?.name,
        threadId,
      );
    });
    if (attachments.length) {
      if (!(await saved)) {
        const current = this.chatData(threadId);
        if (current?.messages.some((m) => m.id === user.id)) {
          const messages = current.messages.filter((m) => m.id !== user.id && m.id !== reply.id);
          if (threadId === MAIN) this.main.update((data) => ({ ...data, messages }));
          else this.sideChats.update((chats) => chats.map((c) => (c.id === threadId ? { ...c, messages } : c)));
        }
        await this.uploads.erase(account, threadId, user.id, attachments).catch(() => {});
        this.showToast("聊天记录未能保存，请释放本机空间再发送附件");
        return false;
      }
      if (!this.disposed && this.chatData(threadId)?.messages.some((m) => m.id === user.id)) {
        this.uploads.commit(threadId, user.id, attachments);
      }
    }
    if (goal?.save) await goal.save();
    return true;
  }

  private readonly dismissedQuestions = new Map<string, string>();
  awaitingDetail(text: string, thread = this.activeThreadId()) {
    if (this.pendingProfile(thread)) return true;
    const edit = parseGoalEdit(text);
    return !!this.bootstrap().isMock && (!!parseGoalPrompt(text)?.needsTitle || (!!edit && !edit.title));
  }

  leavePrompt(thread = this.activeThreadId()) {
    this.cancelPendingProfile(thread);
    const messages = this.messagesForThread(thread);
    const last = messages.at(-1);
    const question = last?.role === "user" ? last : messages.at(-2);
    if (question?.role === "user") this.dismissedQuestions.set(thread, question.id);
  }

  private readonly pendingGoals = new Set<string>();

  private todoTurn(draft: Pick<TodoItem, "title" | "parentId" | "category" | "note">, reply: string) {
    const { title, parentId } = draft;
    const key = JSON.stringify([parentId, title]);
    const exists = () =>
      this.pendingGoals.has(key) ||
      this.todos().some((t) => t.status === "open" && t.parentId === parentId && t.title === title);
    const duplicate = parentId ? "这个子目标已经在清单里了。" : "这个目标已经在追踪中了。";
    if (exists()) return { reply: duplicate };
    return {
      reply,
      save: async () => {
        if (exists()) return this.showToast(duplicate);
        this.pendingGoals.add(key);
        try {
          if (await this.createTodo(title, undefined, draft)) {
            this.showToast(parentId ? "已添加子目标" : "已创建目标");
          }
        } finally {
          this.pendingGoals.delete(key);
        }
      },
    };
  }

  private goalTurn(text: string, allowFollowUp = true): { reply: string; save?: () => Promise<void> } | undefined {
    const request = parseGoalRequest(text);
    if (request) {
      const exists = this.schedules().some(
        (s) =>
          s.status !== "completed" &&
          s.kind === request.kind &&
          s.expression === request.expression &&
          s.prompt === request.prompt,
      );
      if (exists) return { reply: "目标里已有这项安排，没有重复添加。" };
      return {
        reply: "可以在「目标」里查看这项安排，执行时间可以在日程计划中调整。",
        save: async () => {
          if (await this.createSchedule({ ...request, timezone: "Asia/Shanghai", deliveryTarget: "主聊天" })) {
            this.showToast("定时计划已保存到目标");
          }
        },
      };
    }
    const prompt = parseGoalPrompt(text);
    if (prompt) return prompt.todo ? this.todoTurn(prompt.todo, prompt.reply) : { reply: prompt.reply };
    const edit = parseGoalEdit(text);
    if (edit) {
      const matches = this.goals().filter((g) => !isFinished(g) && g.title === edit.target);
      if (!matches.length) return { reply: "没有找到正在追踪的「" + edit.target + "」，请确认一下目标名称。" };
      if (matches.length > 1) return { reply: "有多个同名目标，暂时没有修改。" };
      const [target] = matches;
      if (!edit.title) return { reply: editQuestion(edit.kind, edit.target) };
      if (edit.kind === "rename") {
        if (edit.title === target.title) return { reply: "这个目标已经叫「" + target.title + "」了。" };
        if (this.goals().some((g) => !isFinished(g) && g.title === edit.title)) {
          return { reply: "已经有同名目标，请换个名字。" };
        }
        return {
          reply: "目标名称将改为「" + edit.title + "」，其余内容不变。",
          save: async () => {
            if (await this.renameGoal(target, edit.title)) this.showToast("已重命名目标");
          },
        };
      }
      return this.todoTurn(
        { title: edit.title, parentId: target.id },
        `可以把「${edit.title}」作为「${target.title}」的一步。你希望什么时候完成这一步？`,
      );
    }
    const target = this.goals().find((g) => text.startsWith(goalDiscussion(g.title)));
    if (target) return { reply: `关于“${target.title}”，你想先梳理已有进展，还是一起拆解下一步？` };

    if (!allowFollowUp) return;
    const last = this.messages().at(-1),
      user = this.messages().at(-2);
    const question = last?.blocks[0],
      previous = user?.blocks[0];
    if (user && this.dismissedQuestions.get(this.activeThreadId()) === user.id) return;
    if (
      last?.role === "assistant" &&
      last.status === "complete" &&
      user?.role === "user" &&
      last.replyToId === user.id &&
      !user.attachments?.length &&
      !user.replyToId &&
      question?.type === "text" &&
      previous?.type === "text"
    ) {
      const next = continueGoalPrompt(previous.markdown, question.markdown, text);
      if (next) return this.goalTurn(next, false);
    }
  }

  async stopChat() {
    const preview = this.localPreview();
    if (
      preview &&
      preview.id === this.messages().at(-1)?.id &&
      this.profiles.edit(this.profileKey(), preview.id, (m) => ({
        ...m,
        status: "stopped",
        blocks: preview.blocks,
      }))
    ) {
      this.finishPreview();
      return;
    }
    const active = this.activeThreadId();
    if (!this.useServerChat(active)) {
      if (!this.bootstrap().isMock) {
        const running = this.byokStreams.get(active);
        if (running) {
          this.byokStreams.delete(active);
          try {
            running.abort.abort();
          } catch {
            // ignore
          }
          this.patchByokMessage(active, running.messageId, (m) => ({
            ...m,
            status: "stopped",
          }));
          await this.saveLocal(active === MAIN ? OFFLINE_DATA : SIDE_CHATS);
          return;
        }
        if (this.activeChat().messages.some((m) => m.status === "streaming")) {
          await this.updateLocalChat(
            {
              messages: this.activeChat().messages.map((m) =>
                m.status === "streaming" ? { ...m, status: "stopped" } : m,
              ),
            },
            undefined,
            active,
          );
        }
        return;
      }
      const partial = this.localPreview();
      if (!partial || this.messages().at(-1)?.id !== partial.id) return;
      batch(() => {
        this.updateLocalChat({
          messages: this.activeChat().messages.map((message) =>
            message.id === partial.id ? { ...message, blocks: partial.blocks, status: "stopped" } : message,
          ),
        });
        this.finishPreview();
      });
      return;
    }
    const res = await this.request("/v1/chat/stop", {
      method: "POST",
      body: JSON.stringify({ threadId: active }),
    });
    if (!res) {
      this.showToast("未能停止回复，请检查服务连接");
      return;
    }
    await this.syncThreadSnapshot(active);
  }

  async promoteInbox(taskId: string, inboxId: string, mode: PromoteMode): Promise<boolean> {
    if (!this.connected()) return false;
    const res = await this.requestDetailed(
      `/v1/tasks/${encodeURIComponent(taskId)}/inbox/${encodeURIComponent(inboxId)}/promote`,
      {
        method: "POST",
        body: JSON.stringify({ mode }),
      },
    );
    if (!res.ok) {
      this.showToast(res.error || "插队操作失败");
      return false;
    }
    return true;
  }

  async toggleReaction(messageId: string, emoji: string) {
    if (this.profiles.edit(this.profileKey(), messageId, (m) => this.react(m, emoji))) return;
    const active = this.activeThreadId();
    if (this.useServerChat(active)) {
      const result = await this.request<ReactionUpdateResponse | MessageReaction[] | { ok?: boolean }>(
        `/v1/messages/${encodeURIComponent(messageId)}/reactions`,
        {
          method: "POST",
          body: JSON.stringify({ emoji }),
        },
      );
      if (!result) {
        this.showToast("表情回应未能保存");
      } else if (Array.isArray(result)) {
        this.applyReactionUpdate(active, messageId, result);
      } else if ("reactions" in result && Array.isArray(result.reactions)) {
        this.applyReactionUpdate(
          result.threadId || active,
          result.messageId || messageId,
          result.reactions,
          result.reactionVersion,
        );
      }
      if (!this.sseConnected()) await this.syncThreadSnapshot(active);
      return;
    }
    if (this.isLegacyReadOnlyThread(active)) {
      this.showToast("本机旧存档为只读");
      return;
    }
    this.updateLocalChat({
      messages: this.activeChat().messages.map((m) => (m.id === messageId ? this.react(m, emoji) : m)),
    });
  }

  async setMyReaction(messageId: string, emoji: string, activeFlag: boolean): Promise<boolean> {
    const active = this.activeThreadId();
    if (!this.useServerChat(active)) return false;
    const result = await this.request<ReactionUpdateResponse>(
      `/v1/messages/${encodeURIComponent(messageId)}/reactions/me`,
      {
        method: "PUT",
        body: JSON.stringify({ emoji, active: activeFlag }),
      },
    );
    if (!result) {
      this.showToast("表情回应未能保存");
      return false;
    }
    if (Array.isArray(result.reactions)) {
      this.applyReactionUpdate(
        result.threadId || active,
        result.messageId || messageId,
        result.reactions,
        result.reactionVersion,
      );
    }
    return true;
  }

  private react(m: ChatMessage, emoji: string): ChatMessage {
    const next = [...(m.reactions ?? [])];
    const idx = next.findIndex((r) => r.emoji === emoji);
    const cur = next[idx];
    if (!cur) {
      next.push({ emoji, count: 1, reactedByMe: true, actors: ["user"] });
    } else if (cur.reactedByMe && cur.count === 1) {
      next.splice(idx, 1);
    } else {
      const actors = (cur.actors ?? []).filter((a) => a !== "user");
      if (!cur.reactedByMe) actors.push("user");
      next[idx] = {
        ...cur,
        count: cur.count + (cur.reactedByMe ? -1 : 1),
        actors,
        reactedByMe: !cur.reactedByMe,
      };
    }
    return { ...m, reactions: next };
  }

  async resolveDecision(decisionId: string, optionId: string, label: string) {
    if (!this.decisions().some((d) => d.decisionId === decisionId && d.status === "pending")) return;
    const active = this.activeThreadId();
    if (this.useServerChat(active)) {
      const result = await this.request(`/v1/decisions/${encodeURIComponent(decisionId)}/resolve`, {
        method: "POST",
        body: JSON.stringify(optionId ? { optionId } : { customText: label }),
      });
      if (!result) this.showToast("选项未能提交，请稍后重试");
      await this.syncThreadSnapshot(active);
      return;
    }
    if (this.isLegacyReadOnlyThread(active)) return;
    this.updateLocalChat({
      decisions: this.decisions().map((d) =>
        d.decisionId === decisionId ? { ...d, status: "resolved", resolutionLabel: label } : d,
      ),
      messages: [
        ...this.activeChat().messages,
        {
          id: localId("msg_res"),
          role: "assistant",
          status: "complete",
          createdAt: Date.now(),
          blocks: [{ type: "text", markdown: `已按你的决定处理：${label}。` }],
        },
      ],
    });
  }

  async restoreSnapshot(snapshotId: string) {
    if (this.connected()) {
      const result = await this.request(`/v1/snapshots/${encodeURIComponent(snapshotId)}/restore`, {
        method: "POST",
      });
      if (!result) return this.showToast("回滚失败，快照可能已失效");
    }
    this.showToast(`已回滚至写前快照 ${snapshotId}`);
  }

  async previewArtifact(
    artifact: Artifact,
    options?: { sheetIndex?: number; offset?: number; limit?: number },
  ): Promise<DocumentPreviewPayload> {
    const unavailable: DocumentPreviewPayload = { artifactId: artifact.id, mode: "download_only" };
    if ("attachmentId" in artifact) {
      if (artifact.previewMode === "download_only") return unavailable;
      try {
        if (!(await this.readLibraryFile(artifact))) return unavailable;
        return await this.uploads.preview(artifact);
      } catch {
        return unavailable;
      }
    }
    if ("metadataOnly" in artifact && artifact.metadataOnly) return unavailable;
    if (this.connected()) {
      const params = new URLSearchParams();
      if (options?.sheetIndex !== undefined) params.set("sheetIndex", String(options.sheetIndex));
      if (options?.offset !== undefined) params.set("offset", String(options.offset));
      if (options?.limit !== undefined) params.set("limit", String(options.limit));
      const qs = params.toString();
      const data = await this.request<DocumentPreviewPayload>(
        `/v1/artifacts/${encodeURIComponent(artifact.id)}/preview${qs ? `?${qs}` : ""}`,
      );
      if (data) {
        if (data.mode === "image" && !data.imageUrl && artifact.downloadUrl) {
          const bytes = await this.fetchAuthenticatedBytes(artifact.downloadUrl);
          if (!bytes || this.disposed) return unavailable;
          const blobUrl = URL.createObjectURL(new Blob([bytes], { type: artifact.mime || "image/png" }));
          this.ownedPreviewUrls.add(blobUrl);
          return { ...data, imageUrl: blobUrl };
        }
        return data;
      }
    }
    if (!this.bootstrap().isMock) return unavailable;
    if (artifact.id === "art_q4_sheet" && artifact.previewMode === "sheet_table") {
      const sheetNames = ["渠道总览", "月度明细"];
      const idx = options?.sheetIndex === 1 ? 1 : 0;
      const rows =
        idx === 1
          ? [
              ["2026-10", "自然搜索", "12,400.00", "1,020", "5.82"],
              ["2026-11", "内容社区", "28,600.00", "1,190", "3.91"],
              ["2026-12", "信息流广告", "44,200.00", "910", "2.18"],
            ]
          : [
              ["2026-10", "自然搜索", "12,400.00", "1,020", "5.82"],
              ["2026-11", "内容社区", "28,600.00", "1,190", "3.91"],
              ["2026-12", "信息流广告", "44,200.00", "910", "2.18"],
            ];
      return {
        artifactId: artifact.id,
        mode: "sheet_table",
        sheet: {
          artifactId: artifact.id,
          sheetNames,
          sheetIndex: idx,
          headers: ["月份", "渠道", "花费(元)", "新增客户", "ROI"],
          rows,
          offset: 0,
          totalRows: 3,
        },
      };
    }
    if (artifact.id !== "art_q4_report" && artifact.id !== "art_meeting_md") return unavailable;
    const text =
      artifact.previewMode === "pdf_pages"
        ? reportPages(artifact)
        : `# ${artifact.title}\n\n- 确认视觉规范\n- 完成接口联调\n- 核对待办和交付日期`;
    return {
      artifactId: artifact.id,
      mode: artifact.previewMode,
      pageCount: artifact.pageCount,
      text: artifact.kind === "file" ? text : undefined,
    };
  }

  async readArtifactBytes(artifact: Artifact): Promise<{ bytes: Uint8Array; mime: string } | null> {
    if ("attachmentId" in artifact) {
      const file = await this.readLibraryFile(artifact);
      if (!file) return null;
      return { bytes: new Uint8Array(await file.arrayBuffer()), mime: file.type || artifact.mime };
    }
    if ("metadataOnly" in artifact && artifact.metadataOnly) return null;
    if (!this.connected() || !artifact.downloadUrl) return null;
    const bytes = await this.fetchAuthenticatedBytes(artifact.downloadUrl);
    if (!bytes) return null;
    return { bytes, mime: artifact.mime };
  }

  private resolveSameOriginDownloadTarget(downloadPath: string): { url: URL; ticketPath: string } | null {
    const trimmed = downloadPath.trim();
    if (!trimmed || /^[/\\]{2}/.test(trimmed)) return null;
    const baseObj = new URL(this.baseUrl());
    const basePath = baseObj.pathname === "/" ? "" : baseObj.pathname.replace(/\/+$/, "");

    let targetUrl: URL;
    if (trimmed.startsWith("/")) {
      const normalized = new URL(trimmed, baseObj.origin);
      if (normalized.origin !== baseObj.origin) return null;
      const effectivePath =
        basePath && !normalized.pathname.startsWith(`${basePath}/`) && normalized.pathname !== basePath
          ? `${basePath}${normalized.pathname}`
          : normalized.pathname;
      targetUrl = new URL(`${baseObj.origin}${effectivePath}${normalized.search}${normalized.hash}`);
    } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
      targetUrl = new URL(trimmed);
      if (targetUrl.origin !== baseObj.origin) return null;
    } else {
      const baseWithSlash = `${baseObj.origin}${basePath}/`;
      targetUrl = new URL(trimmed, baseWithSlash);
      if (targetUrl.origin !== baseObj.origin) return null;
    }

    let ticketPath = targetUrl.pathname;
    if (
      basePath &&
      ticketPath.startsWith(`${basePath}/`) &&
      ticketPath.slice(basePath.length).startsWith("/v1/")
    ) {
      ticketPath = ticketPath.slice(basePath.length);
    }
    return { url: targetUrl, ticketPath };
  }

  private async fetchAuthenticatedBytes(downloadPath: string): Promise<Uint8Array | null> {
    try {
      const target = this.resolveSameOriginDownloadTarget(downloadPath);
      if (!target) return null;
      const res = await fetch(target.url.href, {
        headers: this.authHeaders(),
        redirect: "error",
      });
      if (res.status === 401 && this.authMode() === "account") {
        await this.handleUnauthorized();
        return null;
      }
      if (!res.ok) return null;
      return new Uint8Array(await res.arrayBuffer());
    } catch {
      return null;
    }
  }

  private triggerWebBlobDownload(bytes: BlobPart, filename: string, mime = "application/octet-stream") {
    let localUrl: string | undefined;
    try {
      const browser = globalThis as typeof globalThis & {
        document?: {
          createElement?(tag: "a"): { href: string; download: string; click(): void; remove(): void };
          body?: { appendChild(child: unknown): void };
        };
      };
      if (typeof browser.document?.createElement !== "function" || !browser.document.body) {
        throw new Error("NO_DOM_DOCUMENT");
      }
      const link = browser.document.createElement("a");
      localUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
      link.href = localUrl;
      link.download = filename;
      browser.document.body.appendChild(link);
      try {
        link.click();
      } finally {
        link.remove();
      }
    } finally {
      if (localUrl) setTimeout(() => URL.revokeObjectURL(localUrl!), 30000);
    }
  }

  private async openDesktopLargeDownload(downloadPath: string) {
    try {
      const target = this.resolveSameOriginDownloadTarget(downloadPath);
      if (!target) {
        this.showToast("非法的下载地址");
        return;
      }
      const { url: targetUrl, ticketPath } = target;
      if (this.authToken) {
        const res = await this.requestDetailed<{ ticket: string }>("/v1/auth/download-ticket", {
          method: "POST",
          body: JSON.stringify({ path: ticketPath }),
        });
        if (!res.ok || !res.data?.ticket) {
          this.showToast(res.ok ? "获取下载凭证失败" : (res.error || "获取下载凭证失败"));
          return;
        }
        targetUrl.searchParams.set("ticket", res.data.ticket);
      }
      const { opened } = await openUrl(targetUrl.href);
      if (!opened) this.showToast("无法打开下载链接");
    } catch {
      this.showToast("无法打开下载链接");
    }
  }

  async downloadArtifact(artifact: Artifact) {
    const desktopWriteLimit = 8 * 1024 * 1024;
    if ("attachmentId" in artifact) {
      const item = this.library().find(
        (f) =>
          f.attachmentId &&
          f.id === artifact.id &&
          f.size === artifact.size &&
          "messageId" in artifact &&
          f.messageId === artifact.messageId,
      );
      if (!item || this.disposed) return this.showToast("文件已移除");
      if (platform.os === "web") {
        try {
          if (item.downloadUrl && this.connected()) {
            const bytes = await this.fetchAuthenticatedBytes(item.downloadUrl);
            if (!bytes) return this.showToast("无法下载文件，请检查登录状态或网络连接");
            this.triggerWebBlobDownload(bytes, item.title);
          } else {
            const file = await this.readLibraryFile(item);
            if (!file) return this.showToast("无法读取附件原件");
            this.triggerWebBlobDownload(file, item.title);
          }
        } catch {
          this.showToast("无法下载文件，请检查浏览器设置");
        }
        return;
      }

      // Desktop / Windows
      if (item.downloadUrl && this.connected()) {
        if ((artifact.size ?? 0) > desktopWriteLimit) {
          await this.openDesktopLargeDownload(item.downloadUrl);
          return;
        }
        const bytes = await this.fetchAuthenticatedBytes(item.downloadUrl);
        if (!bytes) return this.showToast("下载文件失败，请检查登录状态");
        if (bytes.length > desktopWriteLimit) {
          await this.openDesktopLargeDownload(item.downloadUrl);
          return;
        }
        try {
          if (!platform.desktop) return this.showToast("请在本机查看上传的原件");
          const path = await FileDialog.saveFile({ fileName: artifact.title });
          if (!path) return;
          await writeFile(path, bytes);
          this.showToast("已保存文件");
        } catch {
          this.showToast("文件未能保存，请检查保存位置");
        }
        return;
      }

      if (artifact.size > 64 * 1024 * 1024) {
        return this.showToast("原件已存入资源库，当前客户端仅支持另存 64 MB 以内的本地文件");
      }
      const file = await this.readLibraryFile(artifact);
      if (!file) return this.showToast("无法读取附件原件");
      try {
        if (!platform.desktop) return this.showToast("请在本机查看上传的原件");
        const path = await FileDialog.saveFile({ fileName: artifact.title });
        if (!path) return;
        await writeFile(path, new Uint8Array(await file.arrayBuffer()));
        this.showToast("已保存文件");
      } catch {
        this.showToast("文件未能保存，请检查保存位置");
      }
      return;
    }

    if (!this.artifacts().some((a) => a.id === artifact.id)) return this.showToast("文件已移除");
    if (this.bootstrap().isMock && (artifact.kind === "image" || artifact.kind === "video")) {
      return this.showToast("模拟媒体没有可下载的源文件");
    }
    if (this.bootstrap().isMock && platform.desktop && platform.os !== "web") {
      try {
        const preview = await this.previewArtifact(artifact);
        const sheet = preview.sheet;
        const contents = sheet
          ? "\uFEFF" + [sheet.headers, ...sheet.rows].map((row) => row.join("\t")).join("\r\n")
          : preview.text?.replace(/\f/g, "\n\n---\n\n");
        if (!contents) return this.showToast("此文件没有可导出的预览");
        const ext = sheet ? "tsv" : "md";
        const path = await FileDialog.saveFile({
          fileName: artifact.title.replace(/\.[^.]+$/, "") + "." + ext,
          filters: [{ name: sheet ? "TSV 表格" : "Markdown 预览", extensions: [ext] }],
        });
        if (!path) return;
        await writeFile(path, contents);
        this.showToast(sheet ? "已保存 TSV 表格" : "已保存 Markdown 预览");
      } catch {
        this.showToast("文件未能保存，请检查保存位置");
      }
      return;
    }
    if (!this.connected()) return this.showToast("网页下载需要连接本机服务");
    if (!artifact.downloadUrl) return this.showToast("当前文件暂无可下载链接");

    if (platform.os !== "web" && (artifact.size ?? 0) > desktopWriteLimit) {
      await this.openDesktopLargeDownload(artifact.downloadUrl);
      return;
    }

    const bytes = await this.fetchAuthenticatedBytes(artifact.downloadUrl);
    if (!bytes) {
      return this.showToast("下载文件失败，请检查服务连接或权限");
    }
    if (platform.os === "web") {
      try {
        this.triggerWebBlobDownload(bytes, artifact.title);
        if (this.bootstrap().isMock) {
          this.showToast("已开始导出" + (artifact.kind === "sheet" ? " TSV 表格" : " Markdown 预览"));
        }
      } catch {
        this.showToast("无法下载文件，请检查浏览器设置");
      }
      return;
    }
    if (bytes.length > desktopWriteLimit) {
      await this.openDesktopLargeDownload(artifact.downloadUrl);
      return;
    }
    try {
      const path = await FileDialog.saveFile({ fileName: artifact.title });
      if (!path) return;
      await writeFile(path, bytes);
      this.showToast("已保存文件");
    } catch {
      this.showToast("文件未能保存，请检查保存位置");
    }
  }

  async deleteArtifact(id: string) {
    if (this.connected()) {
      const removed = await this.request(`/v1/artifacts/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (!removed) return this.showToast("文件移除失败");
    }
    this.artifacts.update((list) => list.filter((a) => a.id !== id));
    if (!this.connected()) this.saveLocal(OFFLINE_DATA);
    this.showToast("已从资源库移除");
  }

  async searchWorkspace(query: string): Promise<SearchHit[]> {
    const q = query.trim();
    if (!q || !this.connected() || this.bootstrap().isMock) return [];
    const res = await this.request<SearchResponse>(`/v1/search?q=${encodeURIComponent(q)}&limit=30`);
    return res?.items ?? [];
  }

  // ==================== BYOK / Provider & Routing ====================

  private get canStandaloneByok(): boolean {
    return !this.connected() && (this.authMode() === "byok" || this.releaseBuild);
  }

  private async persistByokProvidersAndKeys(providers: ModelProviderConfig[]) {
    this.byokProvidersCache = providers;
    await Promise.all([
      Storage.setItem(BYOK_PROVIDERS_KEY, JSON.stringify(providers)),
      Storage.setItem(BYOK_KEYS_KEY, JSON.stringify(this.byokKeys)),
    ]).catch(() => {
      if (!this.disposed) this.showToast("本机模型配置保存失败，请检查存储空间");
    });
  }

  async upsertProvider(req: UpsertProviderRequest): Promise<{ ok: true; provider: ModelProviderConfig } | { ok: false; error: string }> {
    if (this.canStandaloneByok) {
      const id = (req.id ?? "").trim();
      const api = (req.api ?? "").trim();
      const baseUrl = (req.baseUrl ?? "").trim();
      if (!id || id.length > 64 || id === "faux") {
        return { ok: false, error: "供应商 ID 无效" };
      }
      if (!api) {
        return { ok: false, error: "协议类型不能为空" };
      }
      if (api.toLowerCase() !== "faux" && !/^https?:\/\/[^/\s]+/i.test(baseUrl)) {
        return { ok: false, error: "请输入有效的 Base URL" };
      }
      const existing = this.providers().find((p) => p.id === id);
      const incomingKey = typeof req.apiKey === "string" ? req.apiKey.trim() : "";
      if (incomingKey) {
        this.byokKeys[id] = incomingKey;
      }
      const models = req.models?.length ? req.models : (existing?.models ?? []);
      const saved = this.sanitizeProviderConfig({
        id,
        name: (req.name ?? "").trim() || existing?.name || id,
        api,
        baseUrl,
        hasKey: api.toLowerCase() === "faux" || Boolean(this.byokKeys[id]?.trim()),
        enabled: req.enabled ?? existing?.enabled ?? true,
        models,
      });
      const prevList = this.providers();
      const nextList = prevList.some((p) => p.id === saved.id)
        ? prevList.map((p) => (p.id === saved.id ? saved : p))
        : [...prevList, saved];
      this.providers.set(nextList);
      await this.persistByokProvidersAndKeys(nextList);
      return { ok: true, provider: saved };
    }
    if (!this.connected()) {
      return { ok: false, error: "当前处于离线模式，请先连接本地或云端 oka-server" };
    }
    const res = await this.requestDetailed<ModelProviderConfig>("/v1/models/providers", {
      method: "POST",
      body: JSON.stringify(req),
    });
    if (!res.ok) {
      return { ok: false, error: res.error || "保存供应商失败" };
    }
    const saved = res.data;
    this.providers.update((list) => [
      ...list.filter((p) => p.id !== saved.id),
      saved,
    ]);
    return { ok: true, provider: saved };
  }

  async deleteProvider(id: string): Promise<boolean> {
    if (this.canStandaloneByok) {
      const nextList = this.providers().filter((p) => p.id !== id);
      delete this.byokKeys[id];
      this.providers.set(nextList);
      const curRouting = this.routing();
      if (curRouting) {
        if (curRouting.primary?.providerId === id || curRouting.planner?.providerId === id) {
          this.routing.set(null);
          this.byokRoutingCache = null;
          await Storage.removeItem(BYOK_ROUTING_KEY).catch(() => {});
        } else if (curRouting.executor?.providerId === id) {
          const cleaned = normalizeRoutingConfig({ ...curRouting, executor: null });
          this.routing.set(cleaned);
          this.byokRoutingCache = cleaned;
          await Storage.setItem(BYOK_ROUTING_KEY, JSON.stringify(cleaned)).catch(() => {});
        }
      }
      await this.persistByokProvidersAndKeys(nextList);
      return true;
    }
    if (!this.connected()) return false;
    const res = await this.requestDetailed(`/v1/models/providers/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    if (!res.ok) {
      this.showToast(res.error || "删除供应商失败");
      return false;
    }
    this.providers.update((list) => list.filter((p) => p.id !== id));
    if (
      this.routing()?.primary?.providerId === id ||
      this.routing()?.planner?.providerId === id ||
      this.routing()?.executor?.providerId === id
    ) {
      const freshRouting = await this.request<ModelRoutingConfig>("/v1/models/routing");
      if (!this.disposed) this.routing.set(freshRouting ?? null);
    }
    return true;
  }

  async testProvider(id: string): Promise<ProviderTestResult> {
    if (this.canStandaloneByok) {
      return this.probeStandaloneProvider(id);
    }
    if (!this.connected()) {
      return { ok: false, error: "离线状态无法测试", message: "请先连接本地 oka-server" };
    }
    const res = await this.requestDetailed<ProviderTestResult>(
      `/v1/models/providers/${encodeURIComponent(id)}/test`,
      { method: "POST" },
    );
    if (!res.ok) {
      return { ok: false, status: res.status, error: res.error, message: res.error };
    }
    return res.data;
  }

  async discoverProviderModels(req: DiscoverModelsRequest): Promise<DiscoverModelsResult> {
    const api = (req.api ?? "").trim();
    const apiLc = api.toLowerCase();
    const baseUrl = (req.baseUrl ?? "").trim();
    const providerId = req.providerId?.trim() || undefined;
    if (this.canStandaloneByok) {
      if (!/^https?:\/\/[^/\s]+/i.test(baseUrl)) {
        return { ok: false, models: [], status: 400, error: "请输入有效的 Base URL（需以 http:// 或 https:// 开头）" };
      }
      const apiKey = (req.apiKey?.trim() || (providerId ? this.byokKeys[providerId]?.trim() : "") || "").trim();
      if (!apiKey) {
        return { ok: false, models: [], status: 401, error: "请先输入 API Key 再拉取模型列表" };
      }
      const isAnthropic = apiLc === "anthropic-messages" || apiLc.includes("anthropic");
      const primaryUrl = joinProviderUrl(baseUrl, "/v1/models");
      const strippedRoot = baseUrl
        .replace(/\/+$/, "")
        .replace(/\/(?:chat\/completions|responses|messages|models)$/i, "");
      const altUrl = `${strippedRoot}/models`;
      const candidates = altUrl !== primaryUrl ? [primaryUrl, altUrl] : [primaryUrl];
      const headers: Record<string, string> = isAnthropic
        ? { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }
        : { authorization: `Bearer ${apiKey}` };
      const ac = new AbortController();
      const timeoutId = setTimeout(() => ac.abort(), 10000);
      const started = Date.now();
      try {
        let resp: Response | null = null;
        for (let i = 0; i < candidates.length; i++) {
          const url = candidates[i];
          const reqHeaders = { ...headers };
          if (isAnthropic && platform.os === "web" && /^https:\/\/api\.anthropic\.com(?:\/|$)/i.test(url)) {
            reqHeaders["anthropic-dangerous-direct-browser-access"] = "true";
          }
          resp = await fetch(url, { method: "GET", headers: reqHeaders, signal: ac.signal });
          if (i + 1 < candidates.length && (resp.status === 404 || resp.status === 405)) {
            await resp.text().catch(() => "");
            continue;
          }
          break;
        }
        clearTimeout(timeoutId);
        const latencyMs = Math.max(0, Date.now() - started);
        if (!resp) {
          return { ok: false, models: [], latencyMs, error: "无法连接模型列表接口" };
        }
        if (!resp.ok) {
          const bodyText = await resp.text().catch(() => "");
          const detail = this.extractUpstreamErrorText(bodyText, resp.statusText);
          return {
            ok: false,
            models: [],
            status: resp.status,
            latencyMs,
            error: detail ? `拉取失败 (${resp.status})：${detail}` : `拉取失败 (HTTP ${resp.status})`,
          };
        }
        const ct = resp.headers.get("content-type")?.toLowerCase() ?? "";
        const raw = await resp.text();
        if (ct.includes("text/html") || /^\s*<!doctype\s+html/i.test(raw) || /^\s*<html/i.test(raw)) {
          return {
            ok: false,
            models: [],
            status: resp.status,
            latencyMs,
            error: "接口返回了网页而非模型列表 JSON，请检查 Base URL",
          };
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          return {
            ok: false,
            models: [],
            status: resp.status,
            latencyMs,
            error: "接口返回的内容不是有效的 JSON，请检查 Base URL",
          };
        }
        const models = parseDiscoveredModels(parsed);
        if (!models.length) {
          return {
            ok: false,
            models: [],
            status: resp.status,
            latencyMs,
            error: "接口未返回任何可用模型，可手动输入模型 ID",
          };
        }
        return { ok: true, models, status: resp.status, latencyMs };
      } catch (err) {
        clearTimeout(timeoutId);
        const latencyMs = Math.max(0, Date.now() - started);
        const errMsg = String((err as { message?: string })?.message ?? err ?? "network error");
        return {
          ok: false,
          models: [],
          status: null,
          latencyMs,
          error: ac.signal.aborted ? "拉取模型列表超时" : `无法连接接口 (${errMsg})`,
        };
      }
    }
    if (!this.connected()) {
      return { ok: false, models: [], error: "当前离线状态无法拉取模型列表" };
    }
    const res = await this.requestDetailed<DiscoverModelsResult>("/v1/models/discover", {
      method: "POST",
      body: JSON.stringify({
        api,
        baseUrl,
        ...(req.apiKey?.trim() ? { apiKey: req.apiKey.trim() } : {}),
        ...(providerId ? { providerId } : {}),
      }),
    });
    if (!res.ok) {
      return { ok: false, models: [], status: res.status, error: res.error || "拉取模型列表失败" };
    }
    return {
      ...res.data,
      models: Array.isArray(res.data.models) ? res.data.models : [],
    };
  }

  activeModelSummary(): {
    provider: ModelProviderConfig;
    providerId: string;
    providerName: string;
    modelId: string;
    modelLabel: string;
  } | null {
    const list = this.providers();
    const isUsable = (p: ModelProviderConfig) =>
      p.enabled && p.hasKey && p.id !== "faux" && p.api.trim().toLowerCase() !== "faux";
    const primary = this.routing()?.primary;
    if (primary?.providerId) {
      const matched = list.find((p) => p.id === primary.providerId && isUsable(p));
      if (matched) {
        const modelId = primary.modelId?.trim() || matched.models[0]?.id?.trim() || "";
        if (modelId) {
          const modelOpt = matched.models.find((m) => m.id === modelId);
          return {
            provider: matched,
            providerId: matched.id,
            providerName: matched.name,
            modelId,
            modelLabel: modelOpt?.label || modelId,
          };
        }
      }
    }
    const fallback = list.find((p) => isUsable(p) && Boolean(p.models[0]?.id?.trim()));
    if (!fallback) return null;
    const first = fallback.models[0];
    return {
      provider: fallback,
      providerId: fallback.id,
      providerName: fallback.name,
      modelId: first.id.trim(),
      modelLabel: first.label || first.id.trim(),
    };
  }

  allSelectableModels(): Array<{
    providerId: string;
    providerName: string;
    api: string;
    modelId: string;
    label: string;
    isPrimary: boolean;
  }> {
    const active = this.activeModelSummary();
    const out: Array<{
      providerId: string;
      providerName: string;
      api: string;
      modelId: string;
      label: string;
      isPrimary: boolean;
    }> = [];
    for (const p of this.providers()) {
      if (!p.enabled || !p.hasKey || p.id === "faux" || p.api.trim().toLowerCase() === "faux") continue;
      for (const m of p.models) {
        const modelId = m.id.trim();
        if (!modelId) continue;
        out.push({
          providerId: p.id,
          providerName: p.name,
          api: p.api,
          modelId,
          label: m.label || modelId,
          isPrimary: Boolean(active && active.providerId === p.id && active.modelId === modelId),
        });
      }
    }
    return out;
  }

  async updateRouting(cfg: ModelRoutingConfig): Promise<{ ok: true; routing: ModelRoutingConfig } | { ok: false; error: string }> {
    const normalized = normalizeRoutingConfig(cfg, this.routing());
    if (this.canStandaloneByok) {
      if (!normalized?.primary?.providerId || !normalized?.primary?.modelId) {
        return { ok: false, error: "请选择有效的模型与供应商" };
      }
      this.routing.set(normalized);
      this.byokRoutingCache = normalized;
      await Storage.setItem(BYOK_ROUTING_KEY, JSON.stringify(normalized)).catch(() => {
        if (!this.disposed) this.showToast("主模型配置保存失败");
      });
      return { ok: true, routing: normalized };
    }
    if (!this.connected()) {
      return { ok: false, error: "当前处于离线模式" };
    }
    const res = await this.requestDetailed<ModelRoutingConfig>("/v1/models/routing", {
      method: "PUT",
      body: JSON.stringify(normalized),
    });
    if (!res.ok) {
      return { ok: false, error: res.error || "更新主模型路由失败" };
    }
    this.routing.set(res.data);
    return { ok: true, routing: res.data };
  }

  private resolveActiveByokTarget(): { provider: ModelProviderConfig; modelId: string; apiKey: string } | null {
    const list = this.providers();
    const isUsable = (p: ModelProviderConfig) =>
      p.enabled &&
      p.hasKey &&
      p.api.trim().toLowerCase() !== "faux" &&
      p.id !== "faux" &&
      Boolean(this.byokKeys[p.id]?.trim());

    const primary = this.routing()?.primary;
    if (primary?.providerId) {
      const matched = list.find((p) => p.id === primary.providerId && isUsable(p));
      const modelId = primary.modelId?.trim() || matched?.models[0]?.id || "";
      if (matched && modelId) {
        return { provider: matched, modelId, apiKey: this.byokKeys[matched.id].trim() };
      }
    }

    const fallback = list.find((p) => isUsable(p) && Boolean(p.models[0]?.id?.trim()));
    if (!fallback) return null;
    return {
      provider: fallback,
      modelId: fallback.models[0].id.trim(),
      apiKey: this.byokKeys[fallback.id].trim(),
    };
  }

  private extractUpstreamErrorText(rawBody: string, fallbackStatusText: string): string {
    const trimmed = rawBody.trim();
    if (!trimmed) return fallbackStatusText;
    try {
      const parsed = JSON.parse(trimmed) as {
        error?: { message?: unknown; type?: unknown; code?: unknown } | string;
        message?: unknown;
      };
      if (typeof parsed.error === "string" && parsed.error.trim()) return parsed.error.trim();
      if (parsed.error && typeof parsed.error === "object") {
        const msg = typeof parsed.error.message === "string" ? parsed.error.message.trim() : "";
        const kind =
          typeof parsed.error.type === "string"
            ? parsed.error.type.trim()
            : typeof parsed.error.code === "string"
              ? parsed.error.code.trim()
              : "";
        if (msg && kind) return `${kind}: ${msg}`;
        if (msg) return msg;
        if (kind) return kind;
      }
      if (typeof parsed.message === "string" && parsed.message.trim()) return parsed.message.trim();
    } catch {
      // ignore non-JSON
    }
    return Array.from(trimmed).slice(0, 220).join("");
  }

  private async probeStandaloneProvider(id: string): Promise<ProviderTestResult> {
    const prov = this.providers().find((p) => p.id === id);
    if (!prov) {
      return { ok: false, providerId: id, status: 404, error: "provider not found", message: "未找到该模型供应商" };
    }
    const apiLc = prov.api.trim().toLowerCase();
    if (!apiLc || apiLc === "faux") {
      return { ok: true, providerId: id, latencyMs: 1, message: "ok" };
    }
    const key = this.byokKeys[id]?.trim() ?? "";
    const base = prov.baseUrl.trim();
    if (!base || !key) {
      return {
        ok: false,
        providerId: id,
        status: 401,
        latencyMs: 0,
        error: "missing baseUrl or API key",
        message: "缺少接口地址或 API Key",
      };
    }

    const isAnthropic = apiLc === "anthropic-messages" || apiLc.includes("anthropic");
    const isResponses = apiLc === "openai-responses";
    const routedPrimary = this.routing()?.primary;
    const primaryMatch =
      routedPrimary?.providerId === id
        ? prov.models.find((m) => m.id === routedPrimary.modelId)?.id?.trim()
        : undefined;
    const model =
      primaryMatch ||
      prov.models[0]?.id?.trim() ||
      (isAnthropic ? "claude-sonnet-4-20250514" : apiLc === "deepseek" ? "deepseek-chat" : "gpt-4o-mini");

    const ac = new AbortController();
    const timeoutId = setTimeout(() => ac.abort(), 8000);
    const started = Date.now();

    const doFetch = async (url: string, init: RequestInit) =>
      fetch(url, { ...init, signal: ac.signal });

    try {
      let resp: Response;
      if (isAnthropic) {
        const url = joinProviderUrl(base, "/v1/messages");
        const headers: Record<string, string> = {
          "content-type": "application/json",
          "x-api-key": key,
          "anthropic-version": "2023-06-01",
        };
        if (platform.os === "web" && /^https:\/\/api\.anthropic\.com(?:\/|$)/i.test(url)) {
          headers["anthropic-dangerous-direct-browser-access"] = "true";
        }
        resp = await doFetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model,
            max_tokens: 1,
            stream: false,
            messages: [{ role: "user", content: "ping" }],
          }),
        });
      } else if (isResponses) {
        const postUrl = joinProviderUrl(base, "/v1/responses");
        resp = await doFetch(postUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${key}`,
          },
          body: JSON.stringify({
            model,
            max_output_tokens: 16,
            stream: false,
            input: "ping",
          }),
        });
        if (resp.status === 404 || resp.status === 405) {
          await resp.text().catch(() => "");
          resp = await doFetch(joinProviderUrl(base, "/v1/models"), {
            method: "GET",
            headers: { authorization: `Bearer ${key}` },
          });
        }
      } else {
        resp = await doFetch(joinProviderUrl(base, "/v1/models"), {
          method: "GET",
          headers: { authorization: `Bearer ${key}` },
        });
        if (resp.status === 404 || resp.status === 405) {
          await resp.text().catch(() => "");
          resp = await doFetch(joinProviderUrl(base, "/v1/chat/completions"), {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${key}`,
            },
            body: JSON.stringify({
              model,
              max_tokens: 1,
              stream: false,
              messages: [{ role: "user", content: "ping" }],
            }),
          });
        }
      }

      clearTimeout(timeoutId);
      const latencyMs = Math.max(0, Date.now() - started);
      if (resp.ok) {
        const respCt = resp.headers.get("content-type")?.toLowerCase() ?? "";
        await resp.body?.cancel?.().catch(() => {});
        if (respCt.includes("text/html")) {
          return {
            ok: false,
            providerId: id,
            status: resp.status,
            latencyMs,
            error: "unexpected html response",
            message: "接口返回了网页而非 API 数据，请检查 Base URL",
          };
        }
        return {
          ok: true,
          providerId: id,
          status: resp.status,
          latencyMs,
          message: "ok",
        };
      }
      const bodyText = await resp.text().catch(() => "");
      const detail = this.extractUpstreamErrorText(bodyText, resp.statusText);
      if (resp.status === 401 || resp.status === 403) {
        return {
          ok: false,
          providerId: id,
          status: resp.status,
          latencyMs,
          error: `HTTP ${resp.status}`,
          message: detail ? `认证失败 (${resp.status}): ${detail}` : `认证失败 (${resp.status})`,
        };
      }
      return {
        ok: false,
        providerId: id,
        status: resp.status,
        latencyMs,
        error: `HTTP ${resp.status}`,
        message: detail || `HTTP ${resp.status}`,
      };
    } catch (err) {
      clearTimeout(timeoutId);
      const latencyMs = Math.max(0, Date.now() - started);
      const errMsg = String((err as { message?: string })?.message ?? err ?? "network error");
      return {
        ok: false,
        providerId: id,
        status: null,
        latencyMs,
        error: errMsg,
        message: ac.signal.aborted ? "连接超时" : `无法连接接口 (${errMsg})`,
      };
    }
  }

  private patchByokMessage(threadId: string, messageId: string, updater: (msg: ChatMessage) => ChatMessage) {
    if (threadId === MAIN) {
      this.main.update((data) => ({
        ...data,
        messages: data.messages.map((m) => (m.id === messageId ? updater(m) : m)),
      }));
      return;
    }
    this.sideChats.update((list) =>
      list.map((chat) =>
        chat.id === threadId
          ? { ...chat, messages: chat.messages.map((m) => (m.id === messageId ? updater(m) : m)) }
          : chat,
      ),
    );
  }

  private extractPlainTextForContext(msg: ChatMessage): string {
    const parts: string[] = [];
    for (const b of msg.blocks) {
      if (b.type === "text" && b.markdown.trim()) {
        parts.push(b.markdown);
      } else if (b.type === "table") {
        const rows = [b.headers, ...b.rows].map((r) => `| ${r.join(" | ")} |`);
        if (b.title) parts.push(`**${b.title}**`);
        parts.push(rows.join("\n"));
      }
    }
    if (!parts.length && msg.attachments?.length) {
      parts.push(msg.attachments.map((a) => `[附件: ${a.name}]`).join("\n"));
    }
    return parts.join("\n\n").trim();
  }

  private async readAttachmentSnippet(file: File | undefined, ref: ChatAttachmentRef): Promise<string> {
    const name = ref.name || "附件";
    const mime = ref.mime || file?.type || "";
    const isTextLike =
      /^text\/|^application\/(json|xml|javascript|typescript|yaml|x-yaml|csv)/i.test(mime) ||
      /\.(txt|md|markdown|csv|tsv|log|json|xml|yaml|yml|toml|ini|js|jsx|ts|tsx|py|rs|go|java|c|cpp|h|css|html?)$/i.test(
        name,
      );
    let source = file;
    if (!source && "localKey" in ref && typeof (ref as { localKey?: string }).localKey === "string") {
      source = await loadOriginal((ref as { localKey: string }).localKey, ref.size, ref.name, ref.mime).catch(
        () => undefined,
      );
    }
    if (!source || !isTextLike || source.size === 0) {
      return `[附件: ${name} (${mime || "application/octet-stream"}, ${ref.size} bytes)]`;
    }
    try {
      const limitBytes = Math.min(source.size, 32 * 1024);
      const buf = await source.slice(0, limitBytes).arrayBuffer();
      let decoded = new TextDecoder("utf-8", { fatal: false }).decode(buf);
      if (decoded.includes("\0")) {
        return `[附件: ${name} (${mime || "binary"}, ${ref.size} bytes)]`;
      }
      const chars = Array.from(decoded);
      const maxChars = 12000;
      const truncated = source.size > limitBytes || chars.length > maxChars;
      if (chars.length > maxChars) decoded = chars.slice(0, maxChars).join("");
      return `[附件 ${name} 内容]:\n\`\`\`\n${decoded}${truncated ? "\n…（内容已截断）" : ""}\n\`\`\``;
    } catch {
      return `[附件: ${name} (${mime || "application/octet-stream"}, ${ref.size} bytes)]`;
    }
  }

  private async recordByokUsage(inputTokens: number, outputTokens: number, cacheReadTokens: number) {
    if (inputTokens <= 0 && outputTokens <= 0 && cacheReadTokens <= 0) return;
    const today = new Date().toISOString().slice(0, 10);
    this.usage.update((prev) => {
      const daily = [...(prev.daily ?? [])];
      const idx = daily.findIndex((d) => d.day === today);
      const baseDay: UsageDayPoint =
        idx >= 0
          ? daily[idx]
          : { day: today, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0 };
      const updatedDay: UsageDayPoint = {
        ...baseDay,
        inputTokens: baseDay.inputTokens + inputTokens,
        outputTokens: baseDay.outputTokens + outputTokens,
        cacheReadTokens: baseDay.cacheReadTokens + cacheReadTokens,
      };
      if (idx >= 0) daily[idx] = updatedDay;
      else daily.push(updatedDay);
      return {
        totalInputTokens: prev.totalInputTokens + inputTokens,
        totalOutputTokens: prev.totalOutputTokens + outputTokens,
        totalCacheReadTokens: prev.totalCacheReadTokens + cacheReadTokens,
        totalCostUsd: prev.totalCostUsd,
        daily,
      };
    });
    const next = this.usage();
    this.byokUsageCache = next;
    await Storage.setItem(BYOK_USAGE_KEY, JSON.stringify(next)).catch(() => {});
  }

  private async sendStandaloneByokMessage(
    trimmed: string,
    attachments: ChatAttachmentRef[],
    replyToId: string | undefined,
    threadId: string,
  ): Promise<boolean> {
    const target = this.resolveActiveByokTarget();
    if (!target) {
      this.showToast("请先配置模型 API Key");
      this.byokModalOpen.set(true);
      return false;
    }

    const now = Date.now();
    const account = uploadAccount(this.bootstrap());
    const stagedPairs = attachments.map((ref) => ({ ref, file: this.uploads.stagedFile(ref) }));
    const user: ChatMessage = {
      id: localId("msg_u"),
      role: "user",
      status: "complete",
      createdAt: now,
      blocks: trimmed ? [{ type: "text", markdown: trimmed }] : [],
      attachments,
      replyToId,
    };

    if (attachments.length) {
      try {
        attachments = await this.uploads.prepare(account, threadId, user.id, attachments);
        user.attachments = attachments;
      } catch {
        this.showToast("未能保存附件，请检查本机可用空间后重试");
        return false;
      }
      if (
        this.disposed ||
        !this.chatData(threadId) ||
        this.useServerChat(threadId) ||
        uploadAccount(this.bootstrap()) !== account
      ) {
        await this.uploads.erase(account, threadId, user.id, attachments).catch(() => {});
        this.showToast("会话已变化，请重新发送附件");
        return false;
      }
    }

    const chat = this.chatData(threadId);
    if (!chat) return false;

    const snippets = await Promise.all(
      attachments.map((att, idx) => this.readAttachmentSnippet(stagedPairs[idx]?.file, att)),
    );
    if (this.disposed || !this.chatData(threadId)) return false;

    const llmMessages: Array<{ role: "user" | "assistant"; content: string }> = [];
    for (const prev of chat.messages) {
      if (prev.role !== "user" && prev.role !== "assistant") continue;
      if (prev.role === "assistant" && prev.status === "error") continue;
      const content = this.extractPlainTextForContext(prev);
      if (content) llmMessages.push({ role: prev.role, content });
    }

    const quotePrefix = (() => {
      if (!replyToId) return "";
      const quoted = chat.messages.find((m) => m.id === replyToId);
      const qText = quoted ? this.extractPlainTextForContext(quoted) : "";
      return qText ? `[引用消息]: ${qText}\n\n` : "";
    })();
    const userPrompt = [quotePrefix + trimmed, ...snippets].filter((s) => s.trim()).join("\n\n") || "(附件)";
    llmMessages.push({ role: "user", content: userPrompt });

    const assistantId = localId("msg_a");
    const assistantPlaceholder: ChatMessage = {
      id: assistantId,
      role: "assistant",
      status: "streaming",
      createdAt: now + 1,
      replyToId: user.id,
      blocks: [],
    };

    const existingStream = this.byokStreams.get(threadId);
    if (existingStream) {
      this.byokStreams.delete(threadId);
      try {
        existingStream.abort.abort();
      } catch {
        // ignore
      }
    }

    if (this.activeThreadId() === threadId) this.finishPreview();
    const saved = await this.updateLocalChat(
      {
        messages: [
          ...chat.messages.map((m) => (m.status === "streaming" ? { ...m, status: "stopped" as const } : m)),
          user,
          assistantPlaceholder,
        ],
      },
      trimmed || attachments[0]?.name,
      threadId,
    );

    if (attachments.length) {
      if (!saved) {
        const current = this.chatData(threadId);
        if (current?.messages.some((m) => m.id === user.id)) {
          const messages = current.messages.filter((m) => m.id !== user.id && m.id !== assistantPlaceholder.id);
          if (threadId === MAIN) this.main.update((data) => ({ ...data, messages }));
          else this.sideChats.update((chats) => chats.map((c) => (c.id === threadId ? { ...c, messages } : c)));
        }
        await this.uploads.erase(account, threadId, user.id, attachments).catch(() => {});
        this.showToast("聊天记录未能保存，请释放本机空间再发送附件");
        return false;
      }
      if (!this.disposed && this.chatData(threadId)?.messages.some((m) => m.id === user.id)) {
        this.uploads.commit(threadId, user.id, attachments);
      }
    }

    const ac = new AbortController();
    this.byokStreams.set(threadId, { abort: ac, messageId: assistantId });
    void this.runByokStream({
      threadId,
      assistantId,
      target,
      llmMessages,
      abortController: ac,
    });
    return true;
  }

  private async runByokStream(params: {
    threadId: string;
    assistantId: string;
    target: { provider: ModelProviderConfig; modelId: string; apiKey: string };
    llmMessages: Array<{ role: "user" | "assistant"; content: string }>;
    abortController: AbortController;
  }) {
    const { threadId, assistantId, target, llmMessages, abortController } = params;
    const isStillActive = () =>
      !this.disposed &&
      !abortController.signal.aborted &&
      this.byokStreams.get(threadId)?.messageId === assistantId &&
      Boolean(this.chatData(threadId));

    const apiLc = target.provider.api.trim().toLowerCase();
    const isAnthropic = apiLc === "anthropic-messages" || apiLc.includes("anthropic");
    const isResponses = apiLc === "openai-responses";
    const vendor = detectByokVendor(target.provider, target.modelId);
    const thinkingLevel: ThinkingLevelConfig = this.routing()?.thinkingLevel ?? "high";
    const webSearch: WebSearchMode = this.routing()?.webSearch ?? "auto";
    const enableNativeSearch = webSearch === "auto" || webSearch === "native";
    const modelLc = target.modelId.toLowerCase();
    const dsEffort = thinkingLevel === "minimal" ? "low" : thinkingLevel === "medium" ? "high" : thinkingLevel;
    const isClaudeAdaptive =
      modelLc.includes("-5-") ||
      modelLc.includes("-5.") ||
      modelLc.includes("fable") ||
      modelLc.includes("opus-4-7") ||
      modelLc.includes("opus-4-8") ||
      modelLc.includes("opus-4.7") ||
      modelLc.includes("opus-4.8");
    const budgetForLevel = (lvl: ThinkingLevelConfig): number =>
      lvl === "minimal" ? 1024 : lvl === "low" ? 2048 : lvl === "medium" ? 8192 : lvl === "max" ? 32768 : 16384;

    let url = "";
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "text/event-stream",
    };
    let bodyPayload: Record<string, unknown>;

    if (isAnthropic) {
      url = joinProviderUrl(target.provider.baseUrl, "/v1/messages");
      headers["x-api-key"] = target.apiKey;
      headers["anthropic-version"] = "2023-06-01";
      if (platform.os === "web" && /^https:\/\/api\.anthropic\.com(?:\/|$)/i.test(url)) {
        headers["anthropic-dangerous-direct-browser-access"] = "true";
      }
      const normalized: Array<{ role: "user" | "assistant"; content: string }> = [];
      for (const m of llmMessages) {
        if (!normalized.length && m.role !== "user") continue;
        const last = normalized.at(-1);
        if (last && last.role === m.role) {
          last.content = `${last.content}\n\n${m.content}`;
        } else {
          normalized.push({ ...m });
        }
      }
      const budget = budgetForLevel(thinkingLevel);
      const maxTokens = thinkingLevel !== "off" && vendor === "anthropic" && !isClaudeAdaptive
        ? Math.max(4096, budget + 2048)
        : 4096;
      bodyPayload = {
        model: target.modelId,
        max_tokens: maxTokens,
        stream: true,
        messages: normalized,
      };
      if (vendor === "deepseek") {
        bodyPayload.thinking = { type: thinkingLevel === "off" ? "disabled" : "enabled" };
        if (thinkingLevel !== "off") {
          bodyPayload.output_config = { effort: dsEffort };
        }
      } else if (vendor === "minimax") {
        const eff = thinkingLevel === "off" || thinkingLevel === "minimal" ? "low" : thinkingLevel;
        bodyPayload.output_config = { effort: eff };
      } else if (vendor === "anthropic") {
        if (thinkingLevel === "off") {
          bodyPayload.thinking = { type: "disabled" };
        } else if (isClaudeAdaptive) {
          bodyPayload.thinking = { type: "adaptive" };
          bodyPayload.output_config = { effort: thinkingLevel };
        } else {
          bodyPayload.thinking = { type: "enabled", budget_tokens: budget };
        }
      }
      if (enableNativeSearch && (vendor === "anthropic" || vendor === "minimax")) {
        bodyPayload.tools = [{ type: "web_search_20250305", name: "web_search" }];
      }
    } else if (isResponses) {
      url = joinProviderUrl(target.provider.baseUrl, "/v1/responses");
      headers["authorization"] = `Bearer ${target.apiKey}`;
      const respEffort =
        vendor === "deepseek"
          ? thinkingLevel === "off"
            ? "none"
            : dsEffort
          : vendor === "meta"
            ? thinkingLevel === "off"
              ? "minimal"
              : thinkingLevel
            : vendor === "grok"
              ? thinkingLevel === "off" || thinkingLevel === "minimal"
                ? "low"
                : thinkingLevel === "max"
                  ? "high"
                  : thinkingLevel
              : vendor === "kimi" || vendor === "minimax"
                ? thinkingLevel === "off" || thinkingLevel === "minimal"
                  ? "low"
                  : thinkingLevel
                : thinkingLevel === "off"
                  ? "none"
                  : thinkingLevel;
      bodyPayload = {
        model: target.modelId,
        stream: true,
        reasoning: { effort: respEffort },
        input: llmMessages.map((m) => ({ role: m.role, content: m.content })),
      };
      if (enableNativeSearch) {
        if (vendor === "deepseek") {
          bodyPayload.tools = [{ type: "deepseek_web_search" }, { type: "deepseek_read_url" }];
        } else if (
          vendor === "openai" ||
          vendor === "grok" ||
          vendor === "meta" ||
          vendor === "kimi" ||
          vendor === "minimax"
        ) {
          bodyPayload.tools = [{ type: "web_search" }];
        }
      }
    } else {
      url = joinProviderUrl(target.provider.baseUrl, "/v1/chat/completions");
      headers["authorization"] = `Bearer ${target.apiKey}`;
      bodyPayload = {
        model: target.modelId,
        stream: true,
        stream_options: { include_usage: true },
        messages: llmMessages,
      };
      const isDsReasoner = modelLc.includes("reasoner") || modelLc.includes("-r1");
      if (vendor === "deepseek") {
        if (!isDsReasoner) {
          bodyPayload.thinking = { type: thinkingLevel === "off" ? "disabled" : "enabled" };
        }
        if (thinkingLevel !== "off") {
          bodyPayload.reasoning_effort = dsEffort;
        }
      } else if (vendor === "qwen") {
        bodyPayload.enable_thinking = thinkingLevel !== "off";
        if (thinkingLevel !== "off") {
          bodyPayload.thinking_budget = budgetForLevel(thinkingLevel);
        }
      } else if (vendor === "kimi") {
        // Kimi K3+ rejects `thinking` object; pass only top-level `reasoning_effort`.
        bodyPayload.reasoning_effort = thinkingLevel === "off" || thinkingLevel === "minimal" ? "low" : thinkingLevel;
      } else if (vendor === "minimax") {
        bodyPayload.reasoning_effort = thinkingLevel === "off" || thinkingLevel === "minimal" ? "low" : thinkingLevel;
      } else if (vendor === "grok") {
        bodyPayload.reasoning_effort =
          thinkingLevel === "off" || thinkingLevel === "minimal"
            ? "low"
            : thinkingLevel === "max"
              ? "high"
              : thinkingLevel;
      } else if (vendor === "meta") {
        // Meta Muse returns HTTP 400 for "none"; clamp off -> minimal.
        bodyPayload.reasoning_effort = thinkingLevel === "off" ? "minimal" : thinkingLevel;
      } else if (vendor === "openai") {
        bodyPayload.reasoning_effort = thinkingLevel === "off" ? "none" : thinkingLevel;
      }
      if (enableNativeSearch) {
        if (vendor === "deepseek") {
          bodyPayload.tools = [{ type: "deepseek_web_search" }, { type: "deepseek_read_url" }];
        } else if (vendor === "qwen") {
          bodyPayload.enable_search = true;
          bodyPayload.search_options = { search_strategy: "turbo" };
        }
      }
    }

    let textAcc = "";
    let thinkingAcc = "";
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let streamError: string | null = null;

    const flush = (status: MessageStatus = "streaming") => {
      if (!isStillActive() && status === "streaming") return;
      this.patchByokMessage(threadId, assistantId, (msg) => ({
        ...msg,
        status,
        thinking: thinkingAcc || undefined,
        blocks: textAcc ? [{ type: "text", markdown: textAcc }] : [],
      }));
    };

    const applyJsonPayload = (val: Record<string, unknown>, eventName = ""): boolean => {
      let dirty = false;
      if (isAnthropic) {
        const evType = eventName || (typeof val.type === "string" ? val.type : "");
        if (evType === "error") {
          streamError = this.extractUpstreamErrorText(JSON.stringify(val.error ?? val), "Anthropic stream error");
          return false;
        }
        if (evType === "message_start") {
          const u = (val.message as { usage?: Record<string, unknown> } | undefined)?.usage;
          if (u) {
            if (typeof u.input_tokens === "number") inputTokens = u.input_tokens;
            if (typeof u.cache_read_input_tokens === "number") cacheReadTokens = u.cache_read_input_tokens;
            if (typeof u.output_tokens === "number") outputTokens = u.output_tokens;
          }
        } else if (evType === "content_block_start") {
          const cb = val.content_block as Record<string, unknown> | undefined;
          if (cb?.type === "server_tool_use" || cb?.type === "web_search_tool_result" || cb?.type === "web_fetch_tool_result") {
            return false;
          }
          if (cb?.type === "text" && typeof cb.text === "string" && cb.text) {
            textAcc += cb.text;
            dirty = true;
          } else if (cb?.type === "thinking" && typeof cb.thinking === "string" && cb.thinking) {
            thinkingAcc += cb.thinking;
            dirty = true;
          }
        } else if (evType === "content_block_delta") {
          const delta = val.delta as Record<string, unknown> | undefined;
          if (delta?.type === "text_delta" && typeof delta.text === "string" && delta.text) {
            textAcc += delta.text;
            dirty = true;
          } else if (delta?.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking) {
            thinkingAcc += delta.thinking;
            dirty = true;
          }
        } else if (evType === "message_delta") {
          const u = val.usage as Record<string, unknown> | undefined;
          if (u) {
            if (typeof u.output_tokens === "number") outputTokens = u.output_tokens;
            if (typeof u.input_tokens === "number") inputTokens = u.input_tokens;
            if (typeof u.cache_read_input_tokens === "number") cacheReadTokens = u.cache_read_input_tokens;
          }
        } else if (Array.isArray(val.content)) {
          // Non-streaming Anthropic JSON fallback
          for (const block of val.content as Array<Record<string, unknown>>) {
            if (block?.type === "text" && typeof block.text === "string" && block.text) {
              textAcc += block.text;
              dirty = true;
            } else if (block?.type === "thinking" && typeof block.thinking === "string" && block.thinking) {
              thinkingAcc += block.thinking;
              dirty = true;
            }
          }
          const u = val.usage as Record<string, unknown> | undefined;
          if (u) {
            if (typeof u.input_tokens === "number") inputTokens = u.input_tokens;
            if (typeof u.cache_read_input_tokens === "number") cacheReadTokens = u.cache_read_input_tokens;
            if (typeof u.output_tokens === "number") outputTokens = u.output_tokens;
          }
        }
        return dirty;
      }

      if (isResponses) {
        const evType = eventName || (typeof val.type === "string" ? val.type : "");
        if (evType === "error" || evType === "response.failed") {
          const errObj = val.error ?? (val.response as { error?: unknown } | undefined)?.error ?? val;
          streamError = this.extractUpstreamErrorText(JSON.stringify(errObj), "Responses stream error");
          return false;
        }
        if (evType.startsWith("response.web_search_call.") || evType === "response.output_text.annotation.added") {
          return false;
        }
        if (evType === "response.output_text.delta") {
          if (typeof val.delta === "string" && val.delta) {
            textAcc += val.delta;
            dirty = true;
          }
        } else if (evType === "response.output_text.done") {
          if (!textAcc && typeof val.text === "string" && val.text) {
            textAcc = val.text;
            dirty = true;
          }
        } else if (evType === "response.reasoning_summary_text.delta" || evType === "response.reasoning_text.delta") {
          if (typeof val.delta === "string" && val.delta) {
            thinkingAcc += val.delta;
            dirty = true;
          }
        } else if (evType === "response.completed" || evType === "response.incomplete") {
          const respObj = val.response as Record<string, unknown> | undefined;
          const u = respObj?.usage as Record<string, unknown> | undefined;
          if (u) {
            const cached = Number((u.input_tokens_details as { cached_tokens?: unknown } | undefined)?.cached_tokens ?? 0) || 0;
            cacheReadTokens = cached;
            if (typeof u.input_tokens === "number") inputTokens = Math.max(0, u.input_tokens - cached);
            if (typeof u.output_tokens === "number") outputTokens = u.output_tokens;
          }
          if (!textAcc) {
            if (typeof respObj?.output_text === "string" && respObj.output_text) {
              textAcc = respObj.output_text;
              dirty = true;
            } else if (Array.isArray(respObj?.output)) {
              for (const item of respObj.output as Array<Record<string, unknown>>) {
                const contentArr = item?.content;
                if (Array.isArray(contentArr)) {
                  for (const c of contentArr as Array<Record<string, unknown>>) {
                    if (typeof c?.text === "string" && c.text) {
                      textAcc += c.text;
                      dirty = true;
                    }
                  }
                }
              }
            }
          }
        } else if (typeof val.output_text === "string" || Array.isArray(val.output)) {
          // Non-streaming OpenAI Responses JSON fallback
          if (typeof val.output_text === "string" && val.output_text) {
            textAcc += val.output_text;
            dirty = true;
          } else if (Array.isArray(val.output)) {
            for (const item of val.output as Array<Record<string, unknown>>) {
              const contentArr = item?.content;
              if (Array.isArray(contentArr)) {
                for (const c of contentArr as Array<Record<string, unknown>>) {
                  if (typeof c?.text === "string" && c.text) {
                    textAcc += c.text;
                    dirty = true;
                  }
                }
              }
            }
          }
          const u = val.usage as Record<string, unknown> | undefined;
          if (u) {
            const cached = Number((u.input_tokens_details as { cached_tokens?: unknown } | undefined)?.cached_tokens ?? 0) || 0;
            cacheReadTokens = cached;
            if (typeof u.input_tokens === "number") inputTokens = Math.max(0, u.input_tokens - cached);
            if (typeof u.output_tokens === "number") outputTokens = u.output_tokens;
          }
        }
        return dirty;
      }

      // OpenAI Completions / DeepSeek
      if (val.error) {
        streamError = this.extractUpstreamErrorText(JSON.stringify(val.error), "Chat completions error");
        return false;
      }
      const u = val.usage as Record<string, unknown> | undefined;
      if (u) {
        const cached =
          Number(
            (u.prompt_tokens_details as { cached_tokens?: unknown } | undefined)?.cached_tokens ??
              u.prompt_cache_hit_tokens ??
              0,
          ) || 0;
        cacheReadTokens = cached;
        if (typeof u.prompt_tokens === "number") {
          inputTokens = Math.max(0, u.prompt_tokens - cached);
        } else if (typeof u.input_tokens === "number") {
          inputTokens = Math.max(0, u.input_tokens - cached);
        }
        if (typeof u.completion_tokens === "number") {
          outputTokens = u.completion_tokens;
        } else if (typeof u.output_tokens === "number") {
          outputTokens = u.output_tokens;
        }
      }
      const choice = Array.isArray(val.choices) ? (val.choices[0] as Record<string, unknown> | undefined) : undefined;
      const delta = choice?.delta as Record<string, unknown> | undefined;
      if (delta) {
        const reasoning = delta.reasoning_content ?? delta.reasoning;
        if (typeof reasoning === "string" && reasoning) {
          thinkingAcc += reasoning;
          dirty = true;
        }
        if (typeof delta.content === "string" && delta.content) {
          textAcc += delta.content;
          dirty = true;
        }
      } else if (choice?.message && typeof choice.message === "object") {
        // Non-streaming JSON fallback
        const msgObj = choice.message as Record<string, unknown>;
        const reasoning = msgObj.reasoning_content ?? msgObj.reasoning;
        if (typeof reasoning === "string" && reasoning) {
          thinkingAcc += reasoning;
          dirty = true;
        }
        if (typeof msgObj.content === "string" && msgObj.content) {
          textAcc += msgObj.content;
          dirty = true;
        }
      }
      return dirty;
    };

    const processSseFrame = (rawFrame: string): boolean => {
      if (!rawFrame.trim()) return false;
      let evName = "";
      const dataLines: string[] = [];
      for (const line of rawFrame.split("\n")) {
        if (line.startsWith(":")) continue;
        if (line.startsWith("event:")) {
          evName = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (!dataLines.length) return false;
      const joined = dataLines.join("\n").trim();
      if (!joined || joined === "[DONE]") return false;
      try {
        const parsed = JSON.parse(joined) as Record<string, unknown>;
        if (parsed && typeof parsed === "object") {
          return applyJsonPayload(parsed, evName);
        }
      } catch {
        // ignore malformed partial frame
      }
      return false;
    };

    try {
      const res = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(bodyPayload),
        signal: abortController.signal,
      });

      if (!isStillActive()) {
        await res.body?.cancel?.().catch(() => {});
        return;
      }

      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        if (!isStillActive()) return;
        this.byokStreams.delete(threadId);
        const detail = this.extractUpstreamErrorText(errText, res.statusText);
        textAcc = `请求失败 (${res.status})：${detail || "模型接口返回错误"}`;
        this.patchByokMessage(threadId, assistantId, (msg) => ({
          ...msg,
          status: "error",
          blocks: [{ type: "text", markdown: textAcc }],
        }));
        this.showToast(`请求失败 (${res.status})`);
        await this.saveLocal(threadId === MAIN ? OFFLINE_DATA : SIDE_CHATS);
        return;
      }

      const contentType = res.headers.get("content-type")?.toLowerCase() ?? "";
      if (contentType.includes("application/json") && !contentType.includes("text/event-stream")) {
        const json = (await res.json()) as Record<string, unknown>;
        if (!isStillActive()) return;
        if (json && typeof json === "object") applyJsonPayload(json);
      } else if (res.body && typeof res.body.getReader === "function") {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        while (isStillActive()) {
          const { done, value } = await reader.read();
          if (!isStillActive()) {
            await reader.cancel().catch(() => {});
            return;
          }
          if (done) break;
          if (!value) continue;

          buffer += decoder.decode(value, { stream: true });
          const keepTailCr = buffer.endsWith("\r");
          const body = (keepTailCr ? buffer.slice(0, -1) : buffer)
            .replace(/\r\n/g, "\n")
            .replace(/\r/g, "\n");
          let start = 0;
          let idx = body.indexOf("\n\n", start);
          let chunkChanged = false;
          while (idx !== -1) {
            const rawFrame = body.slice(start, idx);
            start = idx + 2;
            if (processSseFrame(rawFrame)) chunkChanged = true;
            if (streamError || !isStillActive()) break;
            idx = body.indexOf("\n\n", start);
          }
          buffer = body.slice(start) + (keepTailCr ? "\r" : "");
          if (chunkChanged && isStillActive()) flush("streaming");
          if (streamError) {
            await reader.cancel().catch(() => {});
            break;
          }
        }

        if (!isStillActive()) return;
        buffer += decoder.decode();
        if (buffer.trim() && !streamError) {
          const tail = buffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
          let tailChanged = false;
          for (const frame of tail.split("\n\n")) {
            if (processSseFrame(frame)) tailChanged = true;
            if (streamError) break;
          }
          if (!textAcc && !thinkingAcc && !streamError && buffer.trim().startsWith("{")) {
            try {
              const parsed = JSON.parse(buffer.trim()) as Record<string, unknown>;
              if (parsed && typeof parsed === "object" && applyJsonPayload(parsed)) {
                tailChanged = true;
              }
            } catch {
              // ignore non-JSON tail
            }
          }
          if (tailChanged && isStillActive()) flush("streaming");
        }
      } else {
        const raw = await res.text();
        if (!isStillActive()) return;
        const trimmedRaw = raw.trim();
        if (trimmedRaw.startsWith("{")) {
          try {
            const parsed = JSON.parse(trimmedRaw) as Record<string, unknown>;
            if (parsed && typeof parsed === "object") applyJsonPayload(parsed);
          } catch {
            // ignore
          }
        } else {
          const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
          for (const frame of normalized.split("\n\n")) {
            processSseFrame(frame);
            if (streamError) break;
          }
        }
      }

      if (!isStillActive()) return;
      this.byokStreams.delete(threadId);
      if (streamError) {
        textAcc = textAcc ? `${textAcc}\n\n[请求中断：${streamError}]` : `请求失败：${streamError}`;
        flush("error");
        this.showToast(`模型返回错误：${streamError}`);
      } else if (!textAcc && !thinkingAcc) {
        textAcc = "请求失败：模型未返回任何内容";
        flush("error");
        this.showToast("模型未返回任何内容");
      } else {
        flush("complete");
      }
      await this.saveLocal(threadId === MAIN ? OFFLINE_DATA : SIDE_CHATS);
      if (!streamError && (textAcc || thinkingAcc) && this.chatData(threadId)?.messages.find((m) => m.id === assistantId)?.status === "complete") {
        await this.recordByokUsage(inputTokens, outputTokens, cacheReadTokens);
      }
    } catch (err) {
      if (
        abortController.signal.aborted ||
        this.disposed ||
        this.byokStreams.get(threadId)?.messageId !== assistantId
      ) {
        return;
      }
      this.byokStreams.delete(threadId);
      const errMsg = String((err as { message?: string })?.message ?? err ?? "network error");
      if (!textAcc) textAcc = `请求失败：${errMsg}`;
      this.patchByokMessage(threadId, assistantId, (msg) => ({
        ...msg,
        status: "error",
        thinking: thinkingAcc || undefined,
        blocks: [{ type: "text", markdown: textAcc }],
      }));
      this.showToast(`请求失败：${errMsg}`);
      await this.saveLocal(threadId === MAIN ? OFFLINE_DATA : SIDE_CHATS);
    }
  }

  // ==================== Admin RBAC User Management ====================

  async fetchAdminUsers(): Promise<AccountView[]> {
    if (!this.connected()) return [];
    const res = await this.requestDetailed<AccountView[] | { items?: AccountView[] }>("/v1/admin/users");
    if (!res.ok) {
      this.showToast(res.error || "读取账号列表失败");
      return [];
    }
    const list = Array.isArray(res.data) ? res.data : (res.data?.items ?? []);
    this.managedUsers.set(list);
    return list;
  }

  async createAdminUser(
    req: CreateAccountRequest,
  ): Promise<{ ok: true; user: AccountView } | { ok: false; error: string }> {
    const res = await this.requestDetailed<AccountView>("/v1/admin/users", {
      method: "POST",
      body: JSON.stringify(req),
    });
    if (!res.ok) return { ok: false, error: res.error || "创建账号失败" };
    this.managedUsers.update((list) => [...list, res.data]);
    return { ok: true, user: res.data };
  }

  async updateAdminUser(
    id: string,
    req: UpdateAccountRequest,
  ): Promise<{ ok: true; user: AccountView } | { ok: false; error: string }> {
    const res = await this.requestDetailed<AccountView>(`/v1/admin/users/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(req),
    });
    if (!res.ok) return { ok: false, error: res.error || "更新账号失败" };
    this.managedUsers.update((list) => list.map((u) => (u.id === id ? res.data : u)));
    return { ok: true, user: res.data };
  }

  async resetAdminUserPassword(
    id: string,
    password: string,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const res = await this.requestDetailed(`/v1/admin/users/${encodeURIComponent(id)}/password`, {
      method: "POST",
      body: JSON.stringify({ password }),
    });
    if (!res.ok) return { ok: false, error: res.error || "重置密码失败" };
    return { ok: true };
  }

  async deleteAdminUser(id: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const res = await this.requestDetailed(`/v1/admin/users/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    if (!res.ok) return { ok: false, error: res.error || "删除账号失败" };
    this.managedUsers.update((list) => list.filter((u) => u.id !== id));
    return { ok: true };
  }

  // ==================== Automation / Goals / Memory / Settings ====================

  private async createItem<T extends { id: string }>(
    path: string,
    items: Signal<T[]>,
    draft: T,
    onCreated?: (id: string) => void,
  ) {
    const item = this.connected()
      ? await this.request<T>(path, { method: "POST", body: JSON.stringify(draft) })
      : draft;
    if (!item) {
      this.showToast("创建失败，请检查服务连接");
      return false;
    }
    items.update((list) => [item, ...list]);
    if (!this.connected()) this.saveLocal(OFFLINE_DATA);
    onCreated?.(item.id);
    return true;
  }

  private async editItem<T extends { id: string }>(
    path: string,
    items: Signal<T[]>,
    id: string,
    changes?: Partial<T>,
  ) {
    const current = items().find((i) => i.id === id);
    if (!current) return false;
    const saved = this.connected()
      ? await this.request<T>(
          `${path}/${encodeURIComponent(id)}`,
          changes ? { method: "PATCH", body: JSON.stringify(changes) } : { method: "DELETE" },
        )
      : { ...current, ...changes };
    if (!saved) {
      this.showToast("保存失败，请检查服务连接");
      return false;
    }
    items.update((list) =>
      changes ? list.map((item) => (item.id === id ? saved : item)) : list.filter((item) => item.id !== id),
    );
    if (!this.connected()) this.saveLocal(OFFLINE_DATA);
    return true;
  }

  async createSchedule(input: Omit<Schedule, "id" | "status" | "completedAt">) {
    if (!input.title.trim() || !input.prompt.trim() || !input.expression.trim()) return false;
    return this.createItem<Schedule>("/v1/schedules", this.schedules, {
      ...input,
      id: localId("sch"),
      status: "active",
    });
  }

  updateSchedule(id: string, changes: Pick<Schedule, "title" | "prompt" | "kind" | "expression">) {
    return this.editItem("/v1/schedules", this.schedules, id, changes);
  }

  private goalStatus<S extends Goal["status"]>(status: S) {
    if (this.connected()) return { status };
    const completedAt = status === "done" || status === "completed" ? Date.now() : undefined;
    return { status, completedAt };
  }

  toggleSchedule(sch: Schedule) {
    return this.editItem(
      "/v1/schedules",
      this.schedules,
      sch.id,
      this.goalStatus(sch.status === "active" ? "paused" : "active"),
    );
  }

  deleteSchedule(id: string) {
    return this.editItem("/v1/schedules", this.schedules, id);
  }

  async createTodo(
    title: string,
    onCreated?: (id: string) => void,
    details?: Pick<TodoItem, "note" | "category" | "parentId">,
  ) {
    if (!title.trim()) return false;
    const category =
      details?.category ??
      (details?.parentId ? this.todos().find((item) => item.id === details.parentId)?.category : undefined);
    return this.createItem<TodoItem>(
      "/v1/todos",
      this.todos,
      {
        id: localId("todo"),
        title: title.trim(),
        status: "open",
        ...details,
        category,
      },
      onCreated,
    );
  }

  async updateTodo(id: string, title: string) {
    if (!title.trim()) return false;
    return this.editItem("/v1/todos", this.todos, id, { title: title.trim() });
  }

  toggleTodo(todo: TodoItem) {
    return this.editItem(
      "/v1/todos",
      this.todos,
      todo.id,
      this.goalStatus(todo.status === "done" ? "open" : "done"),
    );
  }

  deleteTodo(id: string) {
    return this.editItem("/v1/todos", this.todos, id);
  }

  toggleGoal(goal: Goal) {
    if (!("kind" in goal)) return this.toggleTodo(goal);
    return this.editItem(
      "/v1/schedules",
      this.schedules,
      goal.id,
      this.goalStatus(goal.status === "completed" ? "paused" : "completed"),
    );
  }

  renameGoal(goal: Goal, title: string) {
    if (!("kind" in goal)) return this.updateTodo(goal.id, title);
    return this.editItem("/v1/schedules", this.schedules, goal.id, { title });
  }

  async createWatcher(input: Omit<Watcher, "id" | "status">) {
    if (!input.name.trim() || !input.target.trim() || !input.conditionSummary.trim()) return false;
    return this.createItem<Watcher>("/v1/watchers", this.watchers, {
      ...input,
      id: localId("wat"),
      status: "active",
    });
  }

  updateWatcher(id: string, changes: Omit<Watcher, "id" | "status">) {
    return this.editItem("/v1/watchers", this.watchers, id, changes);
  }

  toggleWatcher(w: Watcher) {
    return this.editItem("/v1/watchers", this.watchers, w.id, {
      status: w.status === "active" ? "paused" : "active",
    });
  }

  deleteWatcher(id: string) {
    return this.editItem("/v1/watchers", this.watchers, id);
  }

  async dryRunWatcher(w: Watcher) {
    if (this.connected()) {
      const res = await this.request<{ samplePreview: string; latencyMs: number }>("/v1/watchers/dry-run", {
        method: "POST",
        body: JSON.stringify({
          name: w.name,
          sourceKind: w.sourceKind,
          target: w.target,
          conditionSummary: w.conditionSummary,
        }),
      });
      this.showToast(res ? `${res.samplePreview} (${res.latencyMs}ms)` : "试运行失败，请检查服务连接");
      return;
    }
    if (!this.bootstrap().isMock) {
      this.showToast("试运行需要连接本地或云端服务");
      return;
    }
    this.showToast(`本机模拟 · ${w.name} 暂无匹配事件`);
  }

  async readMemoryDoc(path: string): Promise<string> {
    if (this.connected()) {
      const doc = await this.request<MemoryDocDetail>(`/v1/memory/docs/${encodeURIComponent(path)}`);
      if (doc) {
        this.memoryContents.set(path, doc.content);
        return doc.content;
      }
    }
    return this.memoryContents.get(path) ?? "";
  }

  async saveMemoryDoc(path: string, content: string) {
    const doc = this.memoryDocs().find((d) => d.path === path);
    const saved = this.connected()
      ? await this.request<MemoryDocDetail>(`/v1/memory/docs/${encodeURIComponent(path)}`, {
          method: "PUT",
          body: JSON.stringify({ content }),
        })
      : {
          content,
          summary: {
            path,
            title: doc?.title ?? path,
            category: doc?.category ?? "topic",
            chars: Array.from(content).length,
            revision: (doc?.revision ?? 0) + 1,
            updatedAt: Date.now(),
          } satisfies MemoryDocSummary,
        };
    if (!saved) {
      this.showToast("记忆保存失败，请检查服务连接后重试");
      return false;
    }
    this.memoryContents.set(path, saved.content);
    this.memoryDocs.update((docs) =>
      doc ? docs.map((d) => (d.path === path ? saved.summary : d)) : [...docs, saved.summary],
    );
    if (!this.connected()) this.saveLocal(OFFLINE_SETTINGS);
    this.showToast(`已保存 ${path}`);
    return true;
  }

  async reflectMemory() {
    if (!this.connected()) return this.showToast("反思需要连接本机服务");
    if (!(await this.request("/v1/memory/reflect", { method: "POST" }))) {
      return this.showToast("反思失败，请检查服务连接");
    }
    const mems = await this.request<MemoryDocSummary[]>("/v1/memory/docs");
    if (mems) this.memoryDocs.set(mems);
    this.showToast("已完成反思并更新经验手册");
  }

  private async updatePolicy<T>(path: string, state: Signal<T>, next: T) {
    const value = this.connected()
      ? await this.request<T>(path, { method: "PUT", body: JSON.stringify(next) })
      : next;
    if (!value) {
      this.showToast("策略保存失败，请检查服务连接");
      return false;
    }
    state.set(value);
    if (!this.connected()) this.saveLocal(OFFLINE_SETTINGS);
    return true;
  }

  updateTriage(next: TriagePolicy) {
    return this.updatePolicy("/v1/triage/policy", this.triage, next);
  }

  updateSandbox(next: SandboxPolicy) {
    return this.updatePolicy("/v1/sandbox/policy", this.sandbox, next);
  }

  private async toggleIntegration<T extends { enabled: boolean }>(
    path: string,
    items: Signal<T[]>,
    matches: (item: T) => boolean,
  ) {
    const item = items().find(matches);
    if (!item) return false;
    const result = this.connected()
      ? await this.request<T>(path, { method: "POST" })
      : { ...item, enabled: !item.enabled, ...("connected" in item ? { connected: !item.enabled } : {}) };
    if (!result) {
      this.showToast("状态更新失败，请检查服务连接");
      return false;
    }
    items.update((list) => list.map((entry) => (matches(entry) ? result : entry)));
    if (!this.connected()) this.saveLocal(OFFLINE_SETTINGS);
    return true;
  }

  toggleMcp(name: string) {
    return this.toggleIntegration(
      `/v1/mcp/servers/${encodeURIComponent(name)}/toggle`,
      this.mcpServers,
      (s) => s.name === name,
    );
  }

  toggleSkill(id: string) {
    return this.toggleIntegration(`/v1/skills/${encodeURIComponent(id)}/toggle`, this.skills, (s) => s.id === id);
  }

  toggleChannel(id: string) {
    return this.toggleIntegration(`/v1/channels/${encodeURIComponent(id)}/toggle`, this.channels, (s) => s.id === id);
  }

  async createPairing() {
    if (this.connected()) {
      const res = await this.request<RemotePairingSession>("/v1/remote/pairing", {
        method: "POST",
      });
      if (res) {
        this.pairing.set(res);
      } else {
        this.showToast("配对码生成失败，请检查服务连接");
      }
      return;
    }
    if (!this.bootstrap().isMock) {
      this.showToast("设备配对需要连接本地或云端服务");
      return;
    }
    this.pairing.set({
      sessionId: "pair_local_demo",
      manualCode: "OKA-7492-3810",
      qrUri: "oka://pair?session=pair_local_demo&mode=e2ee",
      expiresAt: Date.now() + 300000,
    });
  }
}

function reportPages(artifact: Artifact) {
  const pages = [
    ["", "本季度自然搜索转化率同比提升 18.4%，付费投放 ROI 为 3.42。自然搜索成本最低，内容社区带来了更稳定的新增客户。\n\n下一步优先验证搜索和内容渠道的增量收益，并收紧低回报广告的预算。"],
    ["渠道表现", "自然搜索的获客成本为 12.40 元，转化率 6.8%，ROI 为 5.90。\n\n内容社区的获客成本为 24.10 元，转化率 4.9%，ROI 为 3.85。\n\n信息流广告的获客成本为 48.60 元，转化率 2.7%，ROI 为 2.14。"],
    ["自然搜索", "重点完善高意向关键词对应的落地页，补齐产品对比、常见问题和案例。\n\n按周观察新增客户与留存率，将品牌搜索和非品牌搜索分开评估，区分自然增长和广告带来的回访。"],
    ["内容社区", "优先保留能带来有效咨询的教程与案例。复用已验证的选题，并为不同社区分别记录转化路径。\n\n每两周汇总内容带来的注册、激活和留存，检查访问高峰是否带来了长期价值。"],
    ["信息流广告", "信息流广告成本高于另外两个渠道，先筛出转化率偏低的受众组合，再逐步压缩投放。\n\n保留对照组，分开检验受众、素材和落地页效果，避免同时调整多个变量。"],
    ["下一季度行动", "第一周　统一三类渠道的归因周期，核对报表字段和数据源。\n\n第二周　上线搜索落地页实验，建立内容社区选题清单。\n\n第四周　复盘广告成本、有效转化与回收周期，决定下一轮预算。"],
  ];
  return pages
    .slice(0, artifact.pageCount ?? 1)
    .map(([title, text]) => `# ${title || artifact.title}\n\n${text}`)
    .join("\f");
}

function localDecision(prompt: string, createdAt: number): DecisionCard | undefined {
  const base: DecisionCard = {
    decisionId: localId("dec"),
    kind: "ask_user",
    status: "pending",
    createdAt,
    title: "",
    body: "",
    allowCustomInput: false,
    options: [],
  };
  if (/咖啡|扫码|支付/.test(prompt)) {
    return {
      ...base,
      kind: "qr_takeover",
      title: "微信扫码确认支付 · 冰美式（大杯）",
      body: "已选好门店和优惠券，折后 ¥16.60。此为模拟订单。",
      qrPayload: "wechat://pay/mock-qr-oka-1660",
      options: [
        { id: "paid", label: "我已扫码完成支付", tone: "primary" },
        { id: "cancel", label: "取消订单", tone: "danger" },
      ],
    };
  }
  if (/审批|删除|高危/.test(prompt)) {
    return {
      ...base,
      kind: "approval",
      title: "需要授权：批量清理过期归档文件",
      risk: "high",
      body: "执行前将自动创建写前快照，是否允许删除 14 个临时文件？",
      options: [
        { id: "allow_once", label: "仅允许这一次", tone: "primary" },
        { id: "deny", label: "拒绝操作" },
      ],
    };
  }
  if (/歧义|两个任务/.test(prompt)) {
    return {
      ...base,
      kind: "disambiguation",
      title: "这条补充指令要发给哪个任务？",
      body: "请选择要继续的任务。",
      options: [
        { id: "report", label: "整理 Q4 运营复盘报告与明细表" },
        { id: "new", label: "作为全新的独立任务处理" },
      ],
    };
  }
  if (/核实|中断|恢复/.test(prompt)) {
    return {
      ...base,
      kind: "needs_review",
      title: "中断后需要核实发送结果",
      body: "连接中断，无法确认对方是否已收到消息。",
      options: [
        { id: "done", label: "已确认对方收到" },
        { id: "retry", label: "对方未收到，重新发送" },
      ],
    };
  }
  if (/选择|方案|问我|选项/.test(prompt)) {
    return {
      ...base,
      title: "这次交付你更偏好哪种呈现形式？",
      body: "可以选择下面的格式，也可以直接告诉我你的想法。",
      allowCustomInput: true,
      options: [
        { id: "pdf_exec", label: "一页纸总结 PDF" },
        { id: "sheet_detail", label: "可筛选明细 Excel 表格" },
        { id: "both", label: "两种都要" },
      ],
    };
  }
}

function localReply(prompt: string, attachments: ChatAttachmentRef[], artifacts: Artifact[]): MessageBlock[] {
  if (!attachments.length && /^只回复[\s：:]*[“"「]?OK[”"」]?[。.!！]?$/i.test(prompt)) {
    return [{ type: "text", markdown: "OK" }];
  }
  if (/报告|表格|pdf|产出/i.test(prompt)) {
    const files = artifacts.filter((a) => a.id === "art_q4_report" || a.id === "art_q4_sheet");
    if (files.length) {
      return [
        { type: "text", markdown: "这里是资料库中已有的季度复盘资料，点击文件即可查看。" },
        ...files.map((a) => ({
          type: "artifact" as const,
          artifact_id: a.id,
          title: a.title,
          kind: a.kind,
          mime: a.mime,
          size: a.size,
          snapshot_id: a.snapshotId,
        })),
      ];
    }
  }
  const text = attachments.length
    ? `已将 ${attachments.length} 个附件保存在本机，之后可以在资源库中查看。`
    : `收到「${prompt}」。这是本机模拟对话，可以试试让我生成季度报告，或给你几个方案。 `;
  return [{ type: "text", markdown: text }];
}

function seedSideChats(): SideChat[] {
  const title = "给我一些选项框看看";
  const updatedAt = Date.now() - 3_600_000;
  const card = localDecision(title, updatedAt)!;
  return [
    {
      id: "side_demo",
      title,
      updatedAt,
      tasks: [],
      decisions: [card],
      messages: [
        {
          id: "side_demo_1",
          role: "user",
          status: "complete",
          createdAt: updatedAt - 5000,
          blocks: [{ type: "text", markdown: title }],
        },
        {
          id: "side_demo_2",
          role: "assistant",
          status: "complete",
          createdAt: updatedAt,
          blocks: [{ type: "decision_ref", decision_id: card.decisionId }],
        },
      ],
    },
  ];
}

function seedBootstrap(): BootstrapResponse {
  return {
    version: "0.1.0",
    serverMode: "server",
    isMock: true,
    capabilities: {
      multiUser: true,
      e2eeRemote: true,
      localCua: false,
      localFsWatcher: false,
      speechTranscribeReady: false,
    },
    profile: {
      userName: "你",
      assistantName: "oka",
      communicationStyle: "结论先行、简洁专业、中文回复",
      onboardingCompleted: true,
    },
    remoteStatus: {
      enabled: false,
      relayUrl: "wss://relay.oka.example/ws",
      relayConnected: false,
      lanAddresses: ["192.168.1.24:7788"],
      onlineDevices: 0,
      pendingPairings: 0,
    },
  };
}

function seedMessages(): ChatMessage[] {
  const now = Date.now();
  return [
    {
      id: "msg_seed_1",
      role: "user",
      status: "complete",
      createdAt: now - 60000,
      blocks: [{ type: "text", markdown: "帮我把 Q4 渠道数据汇总一下，出个简洁复盘报告和明细表。" }],
      reactions: [{ emoji: "👀", count: 1, reactedByMe: false, actors: ["oka"] }],
    },
    {
      id: "msg_seed_2",
      role: "assistant",
      status: "complete",
      createdAt: now - 30000,
      thinking: "已完成数据核对、同比计算与异常渠道排查，通过 publish_artifact 发布最终报告与明细表。",
      blocks: [
        {
          type: "tool_capsule",
          tool_name: "code_mode",
          label: "已聚合 4 个季度渠道表并校验合计无误差",
          state: "done",
          detail: "42ms · rquickjs sandbox",
        },
        {
          type: "text",
          markdown:
            "已经整理好了。本季度自然流量转化率提升 +18.4%，付费投放 ROI 稳定在 3.42；详细报告与明细表已归入资源库：",
        },
        {
          type: "table",
          title: "Q4 核心渠道概览",
          headers: ["渠道", "获客成本", "转化率", "ROI"],
          rows: [
            ["自然搜索", "¥12.40", "6.8%", "5.90"],
            ["内容社区", "¥24.10", "4.9%", "3.85"],
            ["信息流广告", "¥48.60", "2.7%", "2.14"],
          ],
        },
        {
          type: "artifact",
          artifact_id: "art_q4_report",
          title: "Q4 运营复盘报告.pdf",
          kind: "file",
          mime: "application/pdf",
          size: 1842310,
          snapshot_id: "snap_pre_001",
        },
        {
          type: "artifact",
          artifact_id: "art_q4_sheet",
          title: "Q4 渠道成本与转化明细.xlsx",
          kind: "sheet",
          mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          size: 86420,
          snapshot_id: "snap_pre_001",
        },
      ],
      reactions: [{ emoji: "👍", count: 1, reactedByMe: true, actors: ["user"] }],
    },
  ];
}

function seedTasks(): TaskSummary[] {
  return [
    {
      taskId: "task_seed_report",
      title: "整理 Q4 运营复盘报告与明细表",
      state: "done",
      stepLabel: "已发布 2 份成品",
      snapshotId: "snap_pre_001",
      updatedAt: Date.now(),
    },
  ];
}

function seedArtifacts(): Artifact[] {
  const now = Date.now();
  return [
    {
      id: "art_q4_report",
      taskId: "task_seed_report",
      taskTitle: "整理 Q4 运营复盘报告与明细表",
      kind: "file",
      title: "Q4 运营复盘报告.pdf",
      relPath: "output/q4-review.pdf",
      mime: "application/pdf",
      size: 1842310,
      previewMode: "pdf_pages",
      downloadUrl: "/v1/artifacts/art_q4_report/download",
      pageCount: 6,
      snapshotId: "snap_pre_001",
      createdAt: now - 30000,
    },
    {
      id: "art_q4_sheet",
      taskId: "task_seed_report",
      taskTitle: "整理 Q4 运营复盘报告与明细表",
      kind: "sheet",
      title: "Q4 渠道成本与转化明细.xlsx",
      relPath: "output/q4-metrics.xlsx",
      mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      size: 86420,
      previewMode: "sheet_table",
      downloadUrl: "/v1/artifacts/art_q4_sheet/download",
      snapshotId: "snap_pre_001",
      createdAt: now - 25000,
    },
    {
      id: "art_meeting_md",
      taskId: "task_seed_notes",
      taskTitle: "整理周一产品评审纪要",
      kind: "file",
      title: "产品评审行动清单.md",
      relPath: "output/action-items.md",
      mime: "text/markdown",
      size: 4820,
      previewMode: "markdown",
      downloadUrl: "/v1/artifacts/art_meeting_md/download",
      createdAt: now - 3600000,
    },
    {
      id: "art_media_1",
      taskId: "task_seed_media",
      taskTitle: "通过外置生图 MCP 生成架构封面",
      kind: "image",
      title: "architecture-cover.png",
      relPath: "output/architecture-cover.png",
      mime: "image/png",
      size: 1420000,
      previewMode: "image",
      downloadUrl: "/v1/artifacts/art_media_1/download",
      createdAt: now - 7200000,
    },
    {
      id: "art_media_2",
      taskId: "task_seed_media",
      taskTitle: "通过外置生图 MCP 生成行程地图",
      kind: "image",
      title: "route-overview-map.png",
      relPath: "output/route-overview-map.png",
      mime: "image/png",
      size: 980000,
      previewMode: "image",
      downloadUrl: "/v1/artifacts/art_media_2/download",
      createdAt: now - 9200000,
    },
    {
      id: "art_media_3",
      taskId: "task_seed_media",
      taskTitle: "产品演示短视频（MCP 交付）",
      kind: "video",
      title: "demo-walkthrough.mp4",
      relPath: "output/demo-walkthrough.mp4",
      mime: "video/mp4",
      size: 6420000,
      previewMode: "video",
      downloadUrl: "/v1/artifacts/art_media_3/download",
      createdAt: now - 11000000,
    },
    {
      id: "art_media_4",
      taskId: "task_seed_media",
      taskTitle: "角色三视图设定（MCP 交付）",
      kind: "image",
      title: "character-turnaround.png",
      relPath: "output/character-turnaround.png",
      mime: "image/png",
      size: 2180000,
      previewMode: "image",
      downloadUrl: "/v1/artifacts/art_media_4/download",
      createdAt: now - 14000000,
    },
  ];
}

function seedSchedules(): Schedule[] {
  return [
    {
      id: "sch_morning",
      title: "工作日早间简报",
      prompt: "汇总昨日待办进展、监听告警与今日日程重点。",
      kind: "weekdays",
      expression: "08:30",
      timezone: "Asia/Shanghai",
      status: "active",
      deliveryTarget: "主对话 + 飞书",
    },
    {
      id: "sch_weekly",
      title: "周五复盘与产出归档",
      prompt: "整理本周资源库里的关键文档并输出下周行动清单。",
      kind: "weekly",
      expression: "周五 17:30",
      timezone: "Asia/Shanghai",
      status: "active",
      deliveryTarget: "主聊天",
    },
    {
      id: "sch_done_1",
      title: "一次性提醒：提交季度预算",
      prompt: "提醒核对并提交下季度预算表。",
      kind: "once",
      expression: "2026-12-28 15:00",
      timezone: "Asia/Shanghai",
      status: "completed",
      completedAt: Date.UTC(2026, 11, 28, 7),
      deliveryTarget: "主对话",
    },
  ];
}

function seedTodos(): TodoItem[] {
  return [
    { id: "todo_1", title: "确认 oka v0.1 NSH 视觉 Token 与四端布局", status: "open" },
    { id: "todo_2", title: "接入外部生图 MCP 服务做测试", status: "open" },
  ];
}

function seedWatchers(): Watcher[] {
  return [
    {
      id: "wat_api_health",
      name: "生产服务健康与延迟观测",
      sourceKind: "http",
      target: "https://status.example.org/health",
      conditionSummary: "状态码 != 200 或 p95 > 800ms 时告警",
      status: "active",
      cooldownSec: 300,
      activeWindow: "08:00-23:00",
      silenceTimeoutSec: 1800,
    },
    {
      id: "wat_webhook_ops",
      name: "部署流水线 Webhook 监听",
      sourceKind: "webhook",
      target: "/v1/webhooks/deploy-notify",
      conditionSummary: "收到失败事件时自动汇总日志并推主对话",
      status: "active",
      cooldownSec: 60,
    },
  ];
}

function seedMemoryDocs(): MemoryDocSummary[] {
  const now = Date.now();
  return [
    { path: "USER.md", title: "个人画像（USER.md）", category: "user", chars: 148, revision: 3, updatedAt: now },
    { path: "RULES.md", title: "长期铁律（RULES.md）", category: "rules", chars: 162, revision: 2, updatedAt: now },
    { path: "PLAYBOOK.md", title: "避坑与经验手册（PLAYBOOK.md）", category: "playbook", chars: 146, revision: 1, updatedAt: now },
  ];
}

function seedMemoryContentEntries(): [string, string][] {
  return [
    ["USER.md", "# 个人画像（USER.md）\n\n- 结论先行，中文回复，表格优先"],
    ["RULES.md", "# 长期铁律（RULES.md）\n\n- 中间草稿留在工作区，只用 publish_artifact 发布最终成品"],
    ["PLAYBOOK.md", "# 避坑与经验手册（PLAYBOOK.md）\n\n- 导出 CSV 统一附带 UTF-8 BOM"],
  ];
}

function seedProviders(): ModelProviderConfig[] {
  return [
    {
      id: "deepseek",
      name: "DeepSeek",
      api: "openai-completions",
      baseUrl: "https://api.deepseek.com/v1",
      hasKey: true,
      enabled: true,
      models: [{ id: "deepseek-chat", label: "DeepSeek Chat", contextWindow: 128000 }],
    },
    {
      id: "openai",
      name: "OpenAI",
      api: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      hasKey: false,
      enabled: false,
      models: [{ id: "gpt-4.1", label: "GPT-4.1", contextWindow: 1000000 }],
    },
  ];
}

function seedMcp(): McpServerView[] {
  return [
    {
      name: "playwright-browser",
      description: "受控浏览器代办与页面观测连接器（支持扫码接管）",
      transport: "stdio",
      enabled: true,
      connected: true,
      category: "automation",
    },
    {
      name: "media-studio-mcp",
      description: "外置多模态创作 MCP（文生图 / 文生视频，成品自动入资源库）",
      transport: "streamable-http",
      enabled: false,
      connected: false,
      category: "media",
    },
  ];
}

function seedSkills(): SkillView[] {
  return [
    { id: "office-suite", name: "Office 文档加工", description: "Word / Excel / PPT / PDF 排版规范", enabled: true },
    { id: "meeting-notes", name: "会议纪要与行动清单", description: "提炼结论、决策与责任人", enabled: true },
  ];
}

function seedChannels(): ChannelView[] {
  return [
    { id: "feishu", name: "飞书 / Lark", enabled: true, connected: true, emojiAckEnabled: true },
    { id: "wechat", name: "微信", enabled: false, connected: false, emojiAckEnabled: false },
    { id: "telegram", name: "Telegram", enabled: false, connected: false, emojiAckEnabled: true },
  ];
}
