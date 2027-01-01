import {
  discoverModelsDirect,
  streamDirectByokChat,
  testProviderDirect,
} from "../api/byok.ts";
import { createEndpoints } from "../api/endpoints.ts";
import {
  attachEmbedPostMessageListener,
  consumeEmbedTokenFromWindow,
  parseAllowedAncestorOrigins,
} from "../api/embed.ts";
import { detectDefaultBaseUrl, issueSignedDownloadUrl, resolveApiUrl, type HttpContext } from "../api/http.ts";
import { SseClient } from "../api/sse.ts";
import { clearIdentityForScope, identityKey, loadIdentity, resetIdentity } from "../lib/identity.ts";
import { applyProfileRequest, ProfileChatBuffer, profileRequest } from "../lib/profileChat.ts";
import { readJsonStorage, readStorage, removeStorage, scopedKey, writeStorage } from "../lib/storage.ts";
import { isSafeResourceUrl, makeId, makeIdempotencyKey, normalizeServerUrl } from "../lib/utils.ts";
import {
  STORAGE_KEYS,
  type AccountQuotaView,
  type Artifact,
  type ChannelMockSimulateRequest,
  type ChannelProviderId,
  type ChatAttachmentRef,
  type ChatMessage,
  type ChatThread,
  type CompactionConfig,
  type ConnectorView,
  type CreateAccountRequest,
  type CreateScheduleRequest,
  type DiscoverModelsRequest,
  type DiscoverModelsResult,
  type ImportPluginBundleRequest,
  type MarketInstallRequest,
  type ModelProviderConfig,
  type ModelRoutingConfig,
  type PluginBundleView,
  type PromoteMode,
  type ProviderTestResult,
  type ResolveDecisionRequest,
  type SandboxPolicy,
  type Schedule,
  type ServerEvent,
  type SkillDetailView,
  type TodoItem,
  type TriagePolicy,
  type UpdateAccountRequest,
  type UpdateScheduleRequest,
  type UpsertConnectorRequest,
  type UpsertProviderRequest,
  type UpsertSkillRequest,
  type UsageReport,
  type WatcherItem,
} from "../types/index.ts";
import {
  authStore,
  EMPTY_BOOTSTRAP,
  getExplicitAccountScope,
  isModelConfigLocked,
} from "./authStore.ts";
import {
  chatStore,
  EMPTY_THREAD_DATA,
  MAIN_THREAD_ID,
  patchDraft,
  patchThreadData,
  resetChatState,
  setThreadAwaitingReply,
} from "./chatStore.ts";
import { getActiveModelRef, resetSettingsState, settingsStore, ZERO_USAGE } from "./settingsStore.ts";
import { applyAppearance, openByokModal, resetUiForAccountSwitch, showToast, uiStore } from "./uiStore.ts";
import { resetWorkspaceState, workspaceStore } from "./workspaceStore.ts";

let connectionVersion = 0;
let lastEventSeq = 0;
let byokKeys: Record<string, string> = {};
const byokAborts = new Map<string, AbortController>();
const profileTurns = new ProfileChatBuffer();
let embedCleanup: (() => void) | null = null;
let initialized = false;
let sessionAbort = new AbortController();
let hasConnectedOnce = false;
const hydratedThreads = new Set<string>();
let searchSeq = 0;
let searchAbort: AbortController | null = null;
let marketSeq = 0;
let marketAbort: AbortController | null = null;
let liveStatusTimer: ReturnType<typeof setTimeout> | null = null;

interface PendingDelta {
  tid: string;
  mid?: string;
  text: string;
  thinking: string;
}
const pendingDeltas = new Map<string, PendingDelta>();
let deltaRafId: number | null = null;
let deltaTimerId: ReturnType<typeof setTimeout> | null = null;

export function getConnectionVersion(): number {
  return connectionVersion;
}

export function getSessionSignal(): AbortSignal {
  return sessionAbort.signal;
}

function clearPendingStreamDeltas(): void {
  pendingDeltas.clear();
  if (deltaRafId !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(deltaRafId);
  }
  deltaRafId = null;
  if (deltaTimerId !== null) {
    clearTimeout(deltaTimerId);
    deltaTimerId = null;
  }
}

function scheduleFlushStreamDeltas(): void {
  if (deltaRafId !== null || deltaTimerId !== null) return;
  if (typeof requestAnimationFrame === "function") {
    deltaRafId = requestAnimationFrame(() => {
      deltaRafId = null;
      flushStreamDeltas();
    });
  } else {
    deltaTimerId = setTimeout(() => {
      deltaTimerId = null;
      flushStreamDeltas();
    }, 16);
  }
}

export function flushStreamDeltas(): void {
  if (deltaRafId !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(deltaRafId);
  }
  deltaRafId = null;
  if (deltaTimerId !== null) {
    clearTimeout(deltaTimerId);
    deltaTimerId = null;
  }
  if (!pendingDeltas.size) return;
  const batch = Array.from(pendingDeltas.values());
  pendingDeltas.clear();

  chatStore.setState((prev) => {
    let nextByThread = prev.byThread;
    let nextAwaiting = prev.awaitingReplyByThread;
    let awaitingChanged = false;
    for (const item of batch) {
      const cur = nextByThread[item.tid] ?? EMPTY_THREAD_DATA;
      let idx = -1;
      if (item.mid) {
        idx = cur.messages.findIndex((m) => m.id === item.mid);
      } else {
        for (let i = cur.messages.length - 1; i >= 0; i--) {
          if (cur.messages[i].status === "streaming") {
            idx = i;
            break;
          }
        }
      }
      let nextMessages: ChatMessage[];
      if (idx < 0) {
        const created: ChatMessage = {
          id: item.mid || makeId("stream"),
          role: "assistant",
          status: "streaming",
          createdAt: Date.now(),
          threadId: item.tid,
          thinking: item.thinking || "",
          blocks: item.text ? [{ type: "text", markdown: item.text }] : [],
        };
        nextMessages = [...cur.messages, created];
      } else {
        const target = cur.messages[idx];
        const nextThinking = item.thinking ? (target.thinking || "") + item.thinking : target.thinking;
        let nextBlocks = target.blocks;
        if (item.text) {
          let lastTextIdx = -1;
          for (let i = target.blocks.length - 1; i >= 0; i--) {
            if (target.blocks[i].type === "text") {
              lastTextIdx = i;
              break;
            }
          }
          if (lastTextIdx >= 0) {
            nextBlocks = target.blocks.map((b, i) =>
              i === lastTextIdx && b.type === "text" ? { ...b, markdown: b.markdown + item.text } : b,
            );
          } else {
            nextBlocks = [...target.blocks, { type: "text", markdown: item.text }];
          }
        }
        nextMessages = cur.messages.map((m, i) =>
          i === idx ? { ...m, thinking: nextThinking, blocks: nextBlocks } : m,
        );
      }
      if (nextByThread === prev.byThread) nextByThread = { ...prev.byThread };
      nextByThread[item.tid] = { ...cur, messages: nextMessages };
      if (nextAwaiting[item.tid]) {
        if (nextAwaiting === prev.awaitingReplyByThread) nextAwaiting = { ...prev.awaitingReplyByThread };
        delete nextAwaiting[item.tid];
        awaitingChanged = true;
      }
    }
    return {
      byThread: nextByThread,
      ...(awaitingChanged
        ? { awaitingReplyByThread: nextAwaiting, awaitingReply: Boolean(nextAwaiting[prev.activeThreadId]) }
        : {}),
    };
  });
}

function hasNonEmptyTextBlock(msg?: ChatMessage): boolean {
  return Boolean(msg?.blocks.some((b) => b.type === "text" && b.markdown.length > 0));
}

function belongsToThread(itemThreadId: string | undefined | null, threadId: string): boolean {
  return !itemThreadId || itemThreadId === threadId;
}

const httpCtx: HttpContext = {
  getBaseUrl: () => authStore.getState().baseUrl,
  getToken: () => authStore.getState().token,
  onUnauthorized: () => {
    void handleUnauthorized();
  },
};

export const api = createEndpoints(httpCtx);

const sseClient = new SseClient({
  ctx: httpCtx,
  getAfterSeq: () => lastEventSeq,
  onSeq: (seq) => {
    if (seq > lastEventSeq) lastEventSeq = seq;
  },
  onEvent: (ev) => {
    void handleServerEvent(ev);
  },
  onStatusChange: (connected) => {
    authStore.setState({ sseConnected: connected });
    if (connected) {
      if (hasConnectedOnce && authStore.getState().connected) {
        void syncChatSnapshot(chatStore.getState().activeThreadId);
      } else {
        hasConnectedOnce = true;
      }
    }
  },
});

function abortAllByokStreams(): void {
  for (const ctrl of byokAborts.values()) ctrl.abort();
  byokAborts.clear();
}

function clearSessionCaches(): void {
  clearPendingStreamDeltas();
  sessionAbort.abort();
  sessionAbort = new AbortController();
  searchAbort?.abort();
  searchAbort = null;
  marketAbort?.abort();
  marketAbort = null;
  if (liveStatusTimer) {
    clearTimeout(liveStatusTimer);
    liveStatusTimer = null;
  }
  ++searchSeq;
  ++marketSeq;
  abortAllByokStreams();
  sseClient.stop();
  byokKeys = {};
  hasConnectedOnce = false;
  hydratedThreads.clear();
  lastEventSeq = 0;
  profileTurns.clear();
  resetIdentity();
  resetChatState();
  resetWorkspaceState();
  resetSettingsState();
  resetUiForAccountSwitch();
  authStore.setState({
    authInfo: null,
    managedUsers: [],
    connected: false,
    sseConnected: false,
  });
}

function loadByokFromStorage(): {
  providers: ModelProviderConfig[];
  routing: ModelRoutingConfig | null;
  usage: UsageReport;
} {
  byokKeys = readJsonStorage<Record<string, string>>(STORAGE_KEYS.BYOK_KEYS, {});
  const providers = readJsonStorage<ModelProviderConfig[]>(STORAGE_KEYS.BYOK_PROVIDERS, []).map((p) => ({
    ...p,
    hasKey: Boolean(byokKeys[p.id]?.trim()),
    enabled: p.enabled !== false,
  }));
  const routing = readJsonStorage<ModelRoutingConfig | null>(STORAGE_KEYS.BYOK_ROUTING, null);
  const usage = readJsonStorage<UsageReport>(STORAGE_KEYS.BYOK_USAGE, ZERO_USAGE);
  return { providers, routing, usage };
}

function saveByokToStorage(): void {
  const { providers, routing, usage } = settingsStore.getState();
  writeStorage(STORAGE_KEYS.BYOK_PROVIDERS, JSON.stringify(providers.map((p) => ({ ...p, hasKey: Boolean(byokKeys[p.id]) }))));
  writeStorage(STORAGE_KEYS.BYOK_KEYS, JSON.stringify(byokKeys));
  if (routing) writeStorage(STORAGE_KEYS.BYOK_ROUTING, JSON.stringify(routing));
  writeStorage(STORAGE_KEYS.BYOK_USAGE, JSON.stringify(usage));
}

function saveLocalChatToStorage(): void {
  if (authStore.getState().connected) return;
  const scope = getExplicitAccountScope();
  const cs = chatStore.getState();
  writeStorage(scopedKey(STORAGE_KEYS.LOCAL_THREADS, scope), JSON.stringify(cs.threads));
  writeStorage(scopedKey(STORAGE_KEYS.LOCAL_DATA, scope), JSON.stringify(cs.byThread));
}

function loadLocalChatFromStorage(): void {
  const scope = getExplicitAccountScope();
  const threads = readJsonStorage<ChatThread[]>(scopedKey(STORAGE_KEYS.LOCAL_THREADS, scope), []);
  const byThread = readJsonStorage<Record<string, typeof EMPTY_THREAD_DATA>>(
    scopedKey(STORAGE_KEYS.LOCAL_DATA, scope),
    { [MAIN_THREAD_ID]: EMPTY_THREAD_DATA },
  );
  if (!byThread[MAIN_THREAD_ID]) byThread[MAIN_THREAD_ID] = EMPTY_THREAD_DATA;
  chatStore.setState({ threads, byThread, activeThreadId: MAIN_THREAD_ID });
}

function syncIdentity(): void {
  const s = authStore.getState();
  loadIdentity(s.bootstrap.profile, getExplicitAccountScope(s));
}

function isStandaloneByok(): boolean {
  const s = authStore.getState();
  return !s.connected && s.authMode === "byok";
}

function hasUsableProvider(providers: ModelProviderConfig[]): boolean {
  return providers.some((p) => p.enabled && p.models.length > 0 && p.hasKey);
}

async function handleUnauthorized(): Promise<void> {
  const prevMode = authStore.getState().authMode;
  if (prevMode !== "account") return;
  ++connectionVersion;
  removeStorage(STORAGE_KEYS.AUTH_TOKEN);
  removeStorage(STORAGE_KEYS.AUTH_MODE);
  clearSessionCaches();
  authStore.setState({
    token: null,
    isEmbed: false,
    authMode: null,
    authError: "登录已过期，请重新登录",
    authScreenVisible: true,
    booting: false,
  });
}

function enterStandaloneByok(): void {
  clearSessionCaches();
  const byok = loadByokFromStorage();
  settingsStore.setState({
    providers: byok.providers,
    routing: byok.routing,
    usage: byok.usage,
  });
  authStore.setState({
    token: null,
    isEmbed: false,
    authMode: "byok",
    connected: false,
    authScreenVisible: false,
    booting: false,
    authError: null,
    bootstrap: { ...EMPTY_BOOTSTRAP, serverMode: "local", authMode: "local_byok", modelConfigLocked: false },
  });
  loadLocalChatFromStorage();
  syncIdentity();
  if (!hasUsableProvider(byok.providers)) {
    openByokModal(null);
  }
}

export async function connectApp(): Promise<void> {
  const ver = ++connectionVersion;
  const current = authStore.getState();
  const bootRes = await api.bootstrap();
  if (ver !== connectionVersion) return;

  if (!bootRes.ok) {
    if (bootRes.status === 401 && current.token) {
      await handleUnauthorized();
      return;
    }
    if (current.authMode === "byok" && !current.token) {
      enterStandaloneByok();
      return;
    }
    authStore.setState({
      connected: false,
      booting: false,
      authScreenVisible: true,
      authError: current.token ? "无法连接到服务器，请检查服务地址" : null,
    });
    return;
  }

  const boot = bootRes.data;
  if (boot.authMode === "account_hosted") {
    if (current.token) {
      const meRes = await api.me();
      if (ver !== connectionVersion) return;
      if (!meRes.ok || !meRes.data.authenticated) {
        if (meRes.status === 401 || !meRes.ok) {
          await handleUnauthorized();
        }
        return;
      }
      const me = meRes.data;
      authStore.setState({
        authInfo: me,
        authMode: "account",
        authError: null,
        authScreenVisible: false,
        connected: true,
        booting: false,
        bootstrap: {
          ...boot,
          accountId: me.accountId ?? boot.accountId,
          workspaceId: me.workspaceId ?? boot.workspaceId,
          role: me.role ?? boot.role,
          modelConfigLocked: me.modelConfigLocked,
          quota: me.quota ?? boot.quota,
        },
      });
      syncIdentity();
      await syncAll();
      if (ver === connectionVersion) sseClient.start();
      return;
    }
    if (current.authMode === "byok") {
      enterStandaloneByok();
      return;
    }
    authStore.setState({
      bootstrap: boot,
      connected: false,
      authScreenVisible: true,
      booting: false,
    });
    return;
  }

  // local_byok server mode
  if (!current.token && !current.isEmbed && current.authMode !== "byok") {
    authStore.setState({
      bootstrap: boot,
      connected: false,
      authScreenVisible: true,
      booting: false,
    });
    return;
  }
  authStore.setState({
    bootstrap: boot,
    authMode: current.token || current.isEmbed ? "account" : "byok",
    authScreenVisible: false,
    connected: true,
    booting: false,
    authError: null,
  });
  syncIdentity();
  await syncAll();
  if (ver === connectionVersion) {
    if (authStore.getState().authMode === "byok" && !hasUsableProvider(settingsStore.getState().providers)) {
      openByokModal(null);
    }
    sseClient.start();
  }
}

export function initApp(): () => void {
  if (initialized) return () => {};
  initialized = true;

  const u = uiStore.getState();
  applyAppearance(u.theme, u.fontScale);

  const onResize = () => {
    uiStore.setState({ viewportWidth: window.innerWidth, viewportHeight: window.innerHeight });
  };
  window.addEventListener("resize", onResize);

  const onHashChange = () => {
    const hashToken = consumeEmbedTokenFromWindow();
    if (hashToken) {
      void switchEmbedSession(hashToken);
    }
  };
  window.addEventListener("hashchange", onHashChange);

  const urlEmbedToken = consumeEmbedTokenFromWindow();
  if (urlEmbedToken) {
    authStore.setState({ token: urlEmbedToken, isEmbed: true, authMode: "account", authScreenVisible: false });
  }

  embedCleanup = attachEmbedPostMessageListener(
    (token) => {
      void switchEmbedSession(token);
    },
    () => parseAllowedAncestorOrigins(authStore.getState().bootstrap.frameAncestors, window.location?.origin),
  );

  void connectApp();

  return () => {
    initialized = false;
    window.removeEventListener("resize", onResize);
    window.removeEventListener("hashchange", onHashChange);
    embedCleanup?.();
    embedCleanup = null;
    sseClient.stop();
    abortAllByokStreams();
  };
}

export async function setServerUrl(raw: string): Promise<boolean> {
  const norm = normalizeServerUrl(raw);
  if (norm === null) return false;
  authStore.setState({ baseUrl: norm });
  writeStorage(STORAGE_KEYS.SERVER_URL, norm);
  return true;
}

export async function login(username: string, password: string, serverUrl?: string): Promise<boolean> {
  const u = username.trim();
  if (!u || !password) {
    authStore.setState({ authError: "请输入用户名和密码" });
    return false;
  }
  if (serverUrl !== undefined && !(await setServerUrl(serverUrl))) {
    authStore.setState({ authError: "请输入有效的服务地址（http:// 或 https://）" });
    return false;
  }
  authStore.setState({ authError: null });
  const res = await api.login(u, password);
  if (!res.ok) {
    const msg =
      res.code === "ACCOUNT_DISABLED" || res.status === 403
        ? "账号已被禁用，请联系管理员"
        : res.code === "INVALID_CREDENTIALS" || res.status === 401
          ? "用户名或密码错误"
          : res.code === "RATE_LIMITED"
            ? `尝试过于频繁，请 ${res.retryAfterSec ?? 60} 秒后再试`
            : res.networkError
              ? `无法连接服务器（${authStore.getState().baseUrl || window.location.origin}）`
              : res.error || "登录失败";
    authStore.setState({ authError: msg });
    return false;
  }
  clearSessionCaches();
  const data = res.data;
  writeStorage(STORAGE_KEYS.AUTH_TOKEN, data.token);
  writeStorage(STORAGE_KEYS.AUTH_MODE, "account");
  authStore.setState({ token: data.token, isEmbed: false, authMode: "account", authError: null });
  await connectApp();
  return authStore.getState().connected;
}

export async function register(username: string, password: string, inviteCode?: string, serverUrl?: string): Promise<boolean> {
  const u = username.trim();
  if (!u || password.length < 8) {
    authStore.setState({ authError: "请输入用户名及至少 8 位密码" });
    return false;
  }
  if (serverUrl !== undefined && !(await setServerUrl(serverUrl))) {
    authStore.setState({ authError: "请输入有效的服务地址（http:// 或 https://）" });
    return false;
  }
  authStore.setState({ authError: null });
  const res = await api.register({ username: u, password, inviteCode: inviteCode?.trim() || undefined });
  if (!res.ok) {
    const msg =
      res.code === "SIGNUP_DISABLED"
        ? "当前服务器已关闭自助注册"
        : res.code === "INVALID_INVITE" || res.code === "INVALID_INVITE_CODE"
          ? "邀请码无效"
          : res.error || "注册失败";
    authStore.setState({ authError: msg });
    return false;
  }
  clearSessionCaches();
  const data = res.data;
  writeStorage(STORAGE_KEYS.AUTH_TOKEN, data.token);
  writeStorage(STORAGE_KEYS.AUTH_MODE, "account");
  authStore.setState({ token: data.token, isEmbed: false, authMode: "account", authError: null });
  await connectApp();
  return authStore.getState().connected;
}

export async function skipToByok(serverUrl?: string): Promise<void> {
  if (serverUrl !== undefined && !(await setServerUrl(serverUrl))) {
    authStore.setState({ authError: "请输入有效的服务地址（http:// 或 https://）" });
    return;
  }
  const ver = ++connectionVersion;
  removeStorage(STORAGE_KEYS.AUTH_TOKEN);
  writeStorage(STORAGE_KEYS.AUTH_MODE, "byok");
  authStore.setState({ token: null, isEmbed: false, authMode: "byok", authError: null });

  const bootRes = await api.bootstrap();
  if (ver !== connectionVersion) return;
  if (bootRes.ok && bootRes.data.authMode !== "account_hosted") {
    clearSessionCaches();
    authStore.setState({
      bootstrap: bootRes.data,
      authMode: "byok",
      connected: true,
      authScreenVisible: false,
      booting: false,
    });
    syncIdentity();
    await syncAll();
    if (ver !== connectionVersion) return;
    if (!hasUsableProvider(settingsStore.getState().providers)) openByokModal(null);
    sseClient.start();
    return;
  }
  enterStandaloneByok();
}

export async function switchEmbedSession(token: string, serverUrl?: string): Promise<boolean> {
  const trimmed = token.trim();
  if (!trimmed) return false;
  if (serverUrl !== undefined && !(await setServerUrl(serverUrl))) return false;
  ++connectionVersion;
  clearSessionCaches();
  authStore.setState({
    token: trimmed,
    isEmbed: true,
    authMode: "account",
    authError: null,
    authScreenVisible: false,
  });
  await connectApp();
  return authStore.getState().connected;
}

export async function logout(): Promise<void> {
  const s = authStore.getState();
  const explicitScope = getExplicitAccountScope(s);
  if (s.connected && s.token) {
    await api.logout().catch(() => {});
  }
  const spaceKey = scopedKey("oka.library.spaces", explicitScope);
  removeStorage(STORAGE_KEYS.AUTH_TOKEN);
  removeStorage(STORAGE_KEYS.AUTH_MODE);
  if (spaceKey !== "oka.library.spaces") removeStorage(spaceKey);
  clearIdentityForScope(s.bootstrap.profile, explicitScope);
  ++connectionVersion;
  clearSessionCaches();
  authStore.setState({
    token: null,
    isEmbed: false,
    authMode: null,
    authError: null,
    authScreenVisible: true,
    bootstrap: { ...s.bootstrap, accountId: undefined, workspaceId: undefined, role: undefined, quota: undefined },
  });
}

// ---------- Sync ----------
export async function syncChatSnapshot(threadId = chatStore.getState().activeThreadId): Promise<void> {
  if (!authStore.getState().connected) return;
  const ver = connectionVersion;
  const res = await api.chatSnapshot(threadId);
  if (ver !== connectionVersion || !res.ok) return;
  flushStreamDeltas();
  const snap = res.data;
  const seq = snap.snapshotSeq ?? snap.lastEventSeq;
  if (typeof seq === "number" && seq > lastEventSeq) {
    lastEventSeq = seq;
  }
  hydratedThreads.add(threadId);
  patchThreadData(threadId, () => ({
    messages: snap.messages ?? [],
    tasks: (snap.tasks ?? []).filter((t) => belongsToThread(t.threadId, threadId)),
    decisions: (snap.decisions ?? []).filter((d) => belongsToThread(d.threadId, threadId)),
    inbox: (snap.inbox ?? []).filter((i) => belongsToThread(i.threadId, threadId)),
  }));
}

export async function syncThreads(): Promise<void> {
  if (!authStore.getState().connected) return;
  const ver = connectionVersion;
  const res = await api.listThreads();
  if (ver !== connectionVersion || !res.ok) return;
  const items = Array.isArray(res.data) ? res.data : res.data.items ?? [];
  chatStore.setState({ threads: items.filter((t) => t.id !== MAIN_THREAD_ID) });
}

export async function syncChannels(): Promise<void> {
  if (!authStore.getState().connected) return;
  const ver = connectionVersion;
  const res = await api.listChannels();
  if (ver !== connectionVersion) return;
  if (res.ok) settingsStore.setState({ channels: res.data ?? [] });
}

export async function syncAll(): Promise<void> {
  if (!authStore.getState().connected) return;
  const ver = connectionVersion;
  const scope = getExplicitAccountScope();
  const modelConfigLocked = isModelConfigLocked(authStore.getState());
  workspaceStore.setState({ pinnedSpaces: readJsonStorage<string[]>(scopedKey("oka.library.spaces", scope), []) });

  const [
    ,
    ,
    liveStatusRes,
    artifactsRes,
    schedulesRes,
    todosRes,
    watchersRes,
    memRes,
    provRes,
    routingRes,
    compRes,
    usageRes,
    connRes,
    skillsRes,
    pluginsRes,
    vaultRes,
    sandboxRes,
    triageRes,
    channelsRes,
  ] = await Promise.all([
    syncChatSnapshot(MAIN_THREAD_ID),
    syncThreads(),
    api.workspaceStatus(),
    api.listArtifacts(),
    api.listSchedules(),
    api.listTodos(),
    api.listWatchers(),
    api.listMemoryDocs(),
    modelConfigLocked ? Promise.resolve(null) : api.listProviders(),
    modelConfigLocked ? Promise.resolve(null) : api.getRouting(),
    modelConfigLocked ? Promise.resolve(null) : api.getCompaction(),
    api.usageReport(),
    api.listConnectors(),
    api.listSkills(),
    api.listPlugins(),
    api.listVaultSecrets(),
    api.getSandbox(),
    api.getTriage(),
    api.listChannels(),
  ]);
  if (ver !== connectionVersion) return;

  workspaceStore.setState({
    liveStatus: liveStatusRes.ok && liveStatusRes.data ? liveStatusRes.data : null,
    artifacts: artifactsRes.ok && Array.isArray(artifactsRes.data) ? artifactsRes.data : [],
    schedules: schedulesRes.ok && Array.isArray(schedulesRes.data) ? schedulesRes.data : [],
    todos: todosRes.ok && Array.isArray(todosRes.data) ? todosRes.data : [],
    watchers: watchersRes.ok && Array.isArray(watchersRes.data) ? watchersRes.data : [],
    memoryDocs: memRes.ok && Array.isArray(memRes.data) ? memRes.data : [],
  });

  settingsStore.setState({
    providers: provRes && provRes.ok && Array.isArray(provRes.data) ? provRes.data : [],
    routing: routingRes && routingRes.ok ? routingRes.data : null,
    compaction: compRes && compRes.ok && compRes.data ? compRes.data : settingsStore.getState().compaction,
    usage: usageRes.ok && usageRes.data ? usageRes.data : ZERO_USAGE,
    connectors: connRes.ok && Array.isArray(connRes.data) ? connRes.data : [],
    skills: skillsRes.ok && Array.isArray(skillsRes.data) ? skillsRes.data : [],
    plugins: pluginsRes.ok && Array.isArray(pluginsRes.data) ? pluginsRes.data : [],
    vaultSecrets: vaultRes.ok && Array.isArray(vaultRes.data) ? vaultRes.data : [],
    sandbox: sandboxRes.ok && sandboxRes.data ? sandboxRes.data : settingsStore.getState().sandbox,
    triage: triageRes.ok && triageRes.data ? triageRes.data : settingsStore.getState().triage,
    channels: channelsRes.ok && Array.isArray(channelsRes.data) ? channelsRes.data : [],
  });
}

export async function refreshLiveStatus(): Promise<void> {
  if (!authStore.getState().connected) return;
  const ver = connectionVersion;
  const res = await api.workspaceStatus();
  if (ver !== connectionVersion) return;
  if (res.ok && res.data) {
    workspaceStore.setState({ liveStatus: res.data });
  }
}

export function scheduleRefreshLiveStatus(delayMs = 150): void {
  if (!authStore.getState().connected) return;
  if (liveStatusTimer) clearTimeout(liveStatusTimer);
  liveStatusTimer = setTimeout(() => {
    liveStatusTimer = null;
    void refreshLiveStatus();
  }, delayMs);
}

export function isQuotaAvailable(q?: AccountQuotaView | null): boolean {
  if (!q) return false;
  if (q.unlimited) return true;
  if (
    (q.tokenRemaining != null && q.tokenRemaining <= 0) ||
    (q.remainingUsdMicros != null && q.remainingUsdMicros <= 0) ||
    (q.remainingPercent != null && q.remainingPercent <= 0)
  ) {
    return false;
  }
  if (q.remainingUsdMicros != null && q.remainingUsdMicros > 0) return true;
  if (q.tokenRemaining != null && q.tokenRemaining > 0) return true;
  if (q.budgetUsdMicros != null && q.budgetUsdMicros > (q.spentUsdMicros ?? 0)) return true;
  if (q.tokenLimit != null && q.tokenLimit > q.tokenUsed) return true;
  return false;
}

function applyQuotaSnapshot(quota?: AccountQuotaView | null): void {
  if (!quota) return;
  authStore.setState((prev) => ({
    authInfo: prev.authInfo ? { ...prev.authInfo, quota } : prev.authInfo,
    bootstrap: { ...prev.bootstrap, quota },
  }));
  if (isQuotaAvailable(quota) && uiStore.getState().quotaBanner) {
    uiStore.setState({ quotaBanner: null });
  }
}

async function refreshUsageAndQuota(): Promise<void> {
  if (!authStore.getState().connected) return;
  const ver = connectionVersion;
  const tasks: Promise<void>[] = [
    api.usageReport().then((res) => {
      if (ver !== connectionVersion) return;
      if (res.ok && res.data) {
        settingsStore.setState({ usage: res.data });
      }
    }),
  ];
  const s = authStore.getState();
  if (s.authMode === "account" && s.token) {
    tasks.push(
      api.me().then((res) => {
        if (ver !== connectionVersion) return;
        if (res.ok && res.data?.authenticated) {
          authStore.setState((prev) => ({
            authInfo: res.data,
            bootstrap: {
              ...prev.bootstrap,
              quota: res.data.quota ?? prev.bootstrap.quota,
            },
          }));
          if (isQuotaAvailable(res.data.quota) && uiStore.getState().quotaBanner) {
            uiStore.setState({ quotaBanner: null });
          }
        }
      }),
    );
  }
  await Promise.all(tasks);
}

// ---------- SSE ----------
export async function handleServerEvent(ev: ServerEvent): Promise<void> {
  const ver = connectionVersion;
  switch (ev.type) {
    case "hello": {
      if (ev.payload?.resyncRequired) void syncAll();
      break;
    }
    case "resync_required": {
      void syncAll();
      break;
    }
    case "message.upsert": {
      flushStreamDeltas();
      const msg = ev.payload.message;
      const tid = msg.threadId || MAIN_THREAD_ID;
      patchThreadData(tid, (d) => {
        const idx = d.messages.findIndex((m) => m.id === msg.id);
        let merged = msg;
        if (idx >= 0) {
          const prev = d.messages[idx];
          if (msg.status === "streaming" && hasNonEmptyTextBlock(prev) && !hasNonEmptyTextBlock(msg)) {
            merged = {
              ...msg,
              blocks: prev.blocks,
              thinking: msg.thinking || prev.thinking,
            };
          }
        }
        const messages = idx >= 0
          ? d.messages.map((m, i) => (i === idx ? merged : m))
          : [...d.messages, merged];
        return { ...d, messages };
      });
      setThreadAwaitingReply(tid, false);
      if (msg.role === "assistant" && msg.status !== "streaming") {
        void refreshUsageAndQuota();
      }
      break;
    }
    case "stream_delta": {
      const tid = ev.payload.thread_id ?? ev.payload.threadId ?? chatStore.getState().activeThreadId;
      const mid = ev.payload.message_id ?? ev.payload.messageId;
      const kind = ev.payload.kind;
      const thinkingDelta =
        ev.payload.thinking_delta ?? ev.payload.thinkingDelta ?? (kind === "thinking" ? ev.payload.delta : undefined);
      const textDelta = kind === "thinking" ? undefined : ev.payload.delta;
      if (!thinkingDelta && !textDelta) break;
      const key = `${tid}::${mid ?? "__active__"}`;
      const existing = pendingDeltas.get(key);
      if (existing) {
        if (textDelta) existing.text += textDelta;
        if (thinkingDelta) existing.thinking += thinkingDelta;
      } else {
        pendingDeltas.set(key, {
          tid,
          mid,
          text: textDelta ?? "",
          thinking: thinkingDelta ?? "",
        });
      }
      scheduleFlushStreamDeltas();
      break;
    }
    case "usage.updated": {
      const payload = ev.payload;
      let handled = false;
      if (payload?.usage) {
        settingsStore.setState({ usage: payload.usage });
        handled = true;
      } else if (typeof (payload as { totalInputTokens?: unknown })?.totalInputTokens === "number") {
        settingsStore.setState({ usage: payload as unknown as UsageReport });
        handled = true;
      }
      if (payload?.quota) {
        applyQuotaSnapshot(payload.quota);
        handled = true;
      }
      if (!handled) {
        void refreshUsageAndQuota();
      }
      break;
    }
    case "message.reaction": {
      const tid = ev.payload.thread_id || chatStore.getState().activeThreadId;
      patchThreadData(tid, (d) => ({
        ...d,
        messages: d.messages.map((m) =>
          m.id === ev.payload.message_id
            ? { ...m, reactions: ev.payload.reactions, reactionVersion: ev.payload.reaction_version ?? m.reactionVersion }
            : m,
        ),
      }));
      break;
    }
    case "task.progress": {
      const task = ev.payload.task;
      const tid = task.threadId || chatStore.getState().activeThreadId;
      if (task.state === "done" || task.state === "failed" || task.state === "canceled") {
        flushStreamDeltas();
      }
      patchThreadData(tid, (d) => {
        const idx = d.tasks.findIndex((t) => t.taskId === task.taskId);
        const tasks = idx >= 0 ? d.tasks.map((t, i) => (i === idx ? task : t)) : [...d.tasks, task];
        return { ...d, tasks };
      });
      if (task.state === "done" || task.state === "failed" || task.state === "canceled") {
        void refreshUsageAndQuota();
      }
      scheduleRefreshLiveStatus();
      break;
    }
    case "decision.open":
    case "decision.resolved": {
      const dec = ev.payload.decision;
      const tid = dec.threadId || chatStore.getState().activeThreadId;
      patchThreadData(tid, (d) => {
        const idx = d.decisions.findIndex((x) => x.decisionId === dec.decisionId);
        const decisions = idx >= 0 ? d.decisions.map((x, i) => (i === idx ? dec : x)) : [...d.decisions, dec];
        return { ...d, decisions };
      });
      scheduleRefreshLiveStatus();
      break;
    }
    case "inbox.updated": {
      const tid = ev.payload.thread_id || chatStore.getState().activeThreadId;
      patchThreadData(tid, (d) => ({
        ...d,
        inbox: (ev.payload.items ?? []).filter((it) => belongsToThread(it.threadId, tid)),
      }));
      break;
    }
    case "artifact.published": {
      const art = ev.payload.artifact;
      workspaceStore.setState((prev) => ({
        artifacts: [art, ...prev.artifacts.filter((a) => a.id !== art.id)],
      }));
      break;
    }
    case "artifact.removed": {
      workspaceStore.setState((prev) => ({
        artifacts: prev.artifacts.filter((a) => a.id !== ev.payload.artifact_id),
      }));
      break;
    }
    case "schedule.changed": {
      const res = await api.listSchedules();
      if (ver !== connectionVersion) return;
      if (res.ok) workspaceStore.setState({ schedules: res.data ?? [] });
      scheduleRefreshLiveStatus();
      break;
    }
    case "todo.changed": {
      const res = await api.listTodos();
      if (ver !== connectionVersion) return;
      if (res.ok) workspaceStore.setState({ todos: res.data ?? [] });
      break;
    }
    case "watcher.event": {
      const res = await api.listWatchers();
      if (ver !== connectionVersion) return;
      if (res.ok) workspaceStore.setState({ watchers: res.data ?? [] });
      showToast(`监听触发：${ev.payload.summary}`);
      break;
    }
    case "memory.changed": {
      const res = await api.listMemoryDocs();
      if (ver !== connectionVersion) return;
      if (res.ok) workspaceStore.setState({ memoryDocs: res.data ?? [] });
      break;
    }
    case "system.status": {
      settingsStore.setState({ channels: ev.payload.channels ?? [] });
      scheduleRefreshLiveStatus();
      break;
    }
    case "channel.qr_status": {
      const st = ev.payload;
      settingsStore.setState((prev) => ({
        channelQrSessions: { ...prev.channelQrSessions, [st.provider]: st },
      }));
      if (st.status === "confirmed" || st.status === "bound" || st.status === "online") {
        showToast(`${st.provider === "feishu" ? "飞书" : "个人微信"}已绑定${st.boundDisplayName ? `：${st.boundDisplayName}` : ""}`);
        void syncChannels();
        scheduleRefreshLiveStatus();
      } else if (st.status === "expired" || st.status === "cancelled" || st.status === "failed") {
        void syncChannels();
        scheduleRefreshLiveStatus();
      }
      break;
    }
    case "thread.changed": {
      const { thread_id, action, thread } = ev.payload;
      if (action === "deleted") {
        if (chatStore.getState().activeThreadId === thread_id) selectThread(MAIN_THREAD_ID);
        chatStore.setState((prev) => ({ threads: prev.threads.filter((t) => t.id !== thread_id) }));
      } else if (thread && thread.id !== MAIN_THREAD_ID) {
        chatStore.setState((prev) => {
          const exists = prev.threads.some((t) => t.id === thread.id);
          return {
            threads: exists
              ? prev.threads.map((t) => (t.id === thread.id ? thread : t))
              : [thread, ...prev.threads],
          };
        });
      } else {
        void syncThreads();
      }
      break;
    }
  }
}

// ---------- Chat & Threads Actions ----------
export function getMergedMessages(threadId = chatStore.getState().activeThreadId): ChatMessage[] {
  const data = chatStore.getState().byThread[threadId] ?? EMPTY_THREAD_DATA;
  const scope = identityKey(authStore.getState().bootstrap.profile, getExplicitAccountScope());
  return profileTurns.merge(`${threadId}:${scope}`, data.messages);
}

export function selectThread(threadId: string): void {
  chatStore.setState((prev) => ({
    activeThreadId: threadId,
    awaitingReply: Boolean(prev.awaitingReplyByThread[threadId]),
    jumpMessageId: null,
  }));
  if (authStore.getState().connected && !hydratedThreads.has(threadId)) {
    void syncChatSnapshot(threadId);
  }
}

export async function createThread(title = "新旁聊"): Promise<string | null> {
  if (authStore.getState().connected) {
    const res = await api.createThread(title);
    if (!res.ok) {
      showToast(res.error);
      return null;
    }
    chatStore.setState((prev) => ({
      threads: [res.data, ...prev.threads.filter((t) => t.id !== res.data.id)],
      activeThreadId: res.data.id,
      byThread: { ...prev.byThread, [res.data.id]: EMPTY_THREAD_DATA },
    }));
    return res.data.id;
  }
  const id = makeId("thr");
  const thread: ChatThread = { id, title, updatedAt: Date.now() };
  chatStore.setState((prev) => ({
    threads: [thread, ...prev.threads],
    activeThreadId: id,
    byThread: { ...prev.byThread, [id]: EMPTY_THREAD_DATA },
  }));
  saveLocalChatToStorage();
  return id;
}

export async function updateThread(id: string, patch: Partial<Pick<ChatThread, "title" | "pinned" | "archived">>): Promise<void> {
  if (authStore.getState().connected) {
    const res = await api.updateThread(id, patch);
    if (!res.ok) return showToast(res.error);
    chatStore.setState((prev) => ({
      threads: prev.threads.map((t) => (t.id === id ? res.data : t)),
    }));
    return;
  }
  chatStore.setState((prev) => ({
    threads: prev.threads.map((t) => (t.id === id ? { ...t, ...patch, updatedAt: Date.now() } : t)),
  }));
  saveLocalChatToStorage();
}

export async function deleteThread(id: string): Promise<void> {
  if (authStore.getState().connected) {
    const res = await api.deleteThread(id);
    if (!res.ok) return showToast(res.error);
  }
  chatStore.setState((prev) => {
    const nextBy = { ...prev.byThread };
    delete nextBy[id];
    const nextDrafts = { ...prev.drafts };
    delete nextDrafts[id];
    return {
      threads: prev.threads.filter((t) => t.id !== id),
      byThread: nextBy,
      drafts: nextDrafts,
      activeThreadId: prev.activeThreadId === id ? MAIN_THREAD_ID : prev.activeThreadId,
    };
  });
  saveLocalChatToStorage();
}

export async function sendMessage(text?: string): Promise<boolean> {
  const cs = chatStore.getState();
  const threadId = cs.activeThreadId;
  const draft = cs.drafts[threadId] ?? { text: "", files: [], replyTo: null, contextRefs: [] };
  const body = (text ?? draft.text).trim();
  const files = text === undefined ? draft.files : [];
  if (!body && !files.length) return false;

  // Soft conversational local rename / avatar update (never blocks normal chat)
  const scope = identityKey(authStore.getState().bootstrap.profile, getExplicitAccountScope());
  const pKey = `${threadId}:${scope}`;
  const msgs = cs.byThread[threadId]?.messages ?? [];
  const pending = profileTurns.waiting(pKey, getMergedMessages(threadId).at(-1));
  const pReq = profileRequest(body, pending);
  if (pReq) {
    try {
      const { reply, next, assistantName } = await applyProfileRequest(pReq, files, scope);
      if (pReq.field === "name" && typeof assistantName === "string" && assistantName.trim()) {
        const nextName = assistantName.trim();
        authStore.setState((prev) => ({
          bootstrap: {
            ...prev.bootstrap,
            profile: { ...prev.bootstrap.profile, assistantName: nextName },
          },
        }));
        if (authStore.getState().connected) {
          await api.updateProfile({ assistantName: nextName });
        }
      }
      const now = Date.now();
      const uMsg: ChatMessage = { id: makeId("prof_u"), role: "user", status: "complete", createdAt: now, blocks: [{ type: "text", markdown: body || "更换头像" }] };
      const aMsg: ChatMessage = { id: makeId("prof_a"), role: "assistant", status: "complete", createdAt: now + 1, replyToId: uMsg.id, blocks: [{ type: "text", markdown: reply }] };
      profileTurns.append(pKey, { after: msgs.at(-1)?.id, messages: [uMsg, aMsg], next });
      patchDraft(threadId, () => ({ text: "", files: [], replyTo: null, contextRefs: [] }));
      chatStore.setState({}); // trigger subscriber update for merged profile messages
      return true;
    } catch (e) {
      showToast(e instanceof Error ? e.message : "资料修改失败");
      return false;
    }
  }

  chatStore.setState({ sending: true });
  try {
    if (isStandaloneByok()) {
      return await sendStandaloneByok(threadId, body, draft.replyTo?.id);
    }

    const attachments: ChatAttachmentRef[] = [];
    for (const file of files) {
      const up = await api.uploadFile(file);
      if (!up.ok) {
        showToast(up.error || "附件上传失败");
        return false;
      }
      attachments.push(up.data);
    }

    setThreadAwaitingReply(threadId, true);
    const ver = connectionVersion;
    const res = await api.sendChat({
      text: body,
      attachments: attachments.length ? attachments : undefined,
      replyToId: draft.replyTo?.id,
      threadId: threadId === MAIN_THREAD_ID ? undefined : threadId,
      contextRefs: draft.contextRefs.length ? draft.contextRefs : undefined,
      idempotencyKey: makeIdempotencyKey(),
    });
    if (ver !== connectionVersion) return false;
    if (!res.ok) {
      setThreadAwaitingReply(threadId, false);
      if (res.status === 402 || res.code === "QUOTA_EXCEEDED") {
        if (res.quota) applyQuotaSnapshot(res.quota);
        const msg = "当前账号额度已用尽，请联系管理员调整额度";
        uiStore.setState({ quotaBanner: msg });
        showToast(msg, 5000);
        return false;
      }
      showToast(res.error || "发送失败");
      return false;
    }
    patchDraft(threadId, () => ({ text: "", files: [], replyTo: null, contextRefs: [] }));
    if (res.data?.action === "resolved") {
      setThreadAwaitingReply(threadId, false);
      await syncChatSnapshot(threadId);
      if (ver === connectionVersion) {
        setThreadAwaitingReply(threadId, false);
        showToast("已提交确认");
      }
      return true;
    }
    if (!authStore.getState().sseConnected) {
      await syncChatSnapshot(threadId);
      if (ver === connectionVersion) setThreadAwaitingReply(threadId, false);
    }
    return true;
  } finally {
    chatStore.setState({ sending: false });
  }
}

async function sendStandaloneByok(threadId: string, text: string, replyToId?: string): Promise<boolean> {
  const ref = getActiveModelRef();
  const apiKey = ref ? byokKeys[ref.provider.id] ?? "" : "";
  if (!ref || !apiKey) {
    showToast("请先配置可用的 BYOK 模型与 API Key");
    openByokModal(ref?.provider ?? null);
    return false;
  }
  const now = Date.now();
  const userMsg: ChatMessage = {
    id: makeId("msg_u"),
    role: "user",
    status: "complete",
    createdAt: now,
    replyToId,
    blocks: [{ type: "text", markdown: text }],
  };
  const aiId = makeId("msg_a");
  const aiMsg: ChatMessage = {
    id: aiId,
    role: "assistant",
    status: "streaming",
    createdAt: now + 1,
    blocks: [],
    thinking: "",
  };
  const history = [...(chatStore.getState().byThread[threadId]?.messages ?? []), userMsg]
    .filter((m) => m.role === "user" || m.role === "assistant")
    .map((m) => ({
      role: m.role as "user" | "assistant",
      content: m.blocks.map((b) => (b.type === "text" ? b.markdown : "")).join("\n"),
    }))
    .filter((m) => m.content.trim().length > 0);

  patchDraft(threadId, () => ({ text: "", files: [], replyTo: null, contextRefs: [] }));
  patchThreadData(threadId, (d) => ({ ...d, messages: [...d.messages, userMsg, aiMsg] }));
  saveLocalChatToStorage();

  const abort = new AbortController();
  byokAborts.set(threadId, abort);
  const ver = connectionVersion;
  const routing = settingsStore.getState().routing;

  void streamDirectByokChat({
    provider: ref.provider,
    apiKey,
    modelId: ref.modelId,
    messages: history,
    thinkingLevel: routing?.thinkingLevel ?? "high",
    webSearch: routing?.webSearch ?? "auto",
    signal: abort.signal,
    callbacks: {
      onDelta: (delta) => {
        if (ver !== connectionVersion || abort.signal.aborted) return;
        patchThreadData(threadId, (d) => ({
          ...d,
          messages: d.messages.map((m) => {
            if (m.id !== aiId) return m;
            const prevText = m.blocks[0]?.type === "text" ? m.blocks[0].markdown : "";
            return { ...m, blocks: [{ type: "text", markdown: prevText + delta }] };
          }),
        }));
      },
      onThinkingDelta: (td) => {
        if (ver !== connectionVersion || abort.signal.aborted) return;
        patchThreadData(threadId, (d) => ({
          ...d,
          messages: d.messages.map((m) => (m.id === aiId ? { ...m, thinking: (m.thinking || "") + td } : m)),
        }));
      },
      onUsage: (input, output, cacheRead) => {
        if (ver !== connectionVersion || abort.signal.aborted) return;
        settingsStore.setState((prev) => ({
          usage: {
            ...prev.usage,
            totalInputTokens: prev.usage.totalInputTokens + input,
            totalOutputTokens: prev.usage.totalOutputTokens + output,
            totalCacheReadTokens: prev.usage.totalCacheReadTokens + cacheRead,
          },
        }));
      },
    },
  })
    .then(() => {
      if (ver !== connectionVersion) return;
      patchThreadData(threadId, (d) => ({
        ...d,
        messages: d.messages.map((m) => (m.id === aiId && m.status === "streaming" ? { ...m, status: "complete" } : m)),
      }));
    })
    .catch((err) => {
      if (ver !== connectionVersion) return;
      const aborted = abort.signal.aborted;
      patchThreadData(threadId, (d) => ({
        ...d,
        messages: d.messages.map((m) => {
          if (m.id !== aiId) return m;
          const prevText = m.blocks[0]?.type === "text" ? m.blocks[0].markdown : "";
          return {
            ...m,
            status: aborted ? "stopped" : "error",
            blocks: aborted
              ? m.blocks
              : [{ type: "text", markdown: prevText ? `${prevText}\n\n${err.message}` : err.message }],
          };
        }),
      }));
    })
    .finally(() => {
      if (byokAborts.get(threadId) === abort) byokAborts.delete(threadId);
      if (ver !== connectionVersion || abort.signal.aborted) return;
      saveLocalChatToStorage();
      saveByokToStorage();
    });

  return true;
}

export async function stopChat(): Promise<void> {
  const tid = chatStore.getState().activeThreadId;
  flushStreamDeltas();
  const localAbort = byokAborts.get(tid);
  if (localAbort) {
    localAbort.abort();
    byokAborts.delete(tid);
    return;
  }
  setThreadAwaitingReply(tid, false);
  if (authStore.getState().connected) {
    await api.stopChat(tid === MAIN_THREAD_ID ? undefined : tid);
    await syncChatSnapshot(tid);
  }
}

export async function toggleReaction(messageId: string, emoji: string): Promise<void> {
  if (!authStore.getState().connected) return;
  const res = await api.toggleReaction(messageId, emoji);
  if (!res.ok) return showToast(res.error);
  const tid = res.data.threadId || chatStore.getState().activeThreadId;
  patchThreadData(tid, (d) => ({
    ...d,
    messages: d.messages.map((m) =>
      m.id === messageId
        ? { ...m, reactions: res.data.reactions, reactionVersion: res.data.reactionVersion ?? m.reactionVersion }
        : m,
    ),
  }));
}

export async function resolveDecision(decisionId: string, req: ResolveDecisionRequest): Promise<void> {
  if (!authStore.getState().connected) return;
  const res = await api.resolveDecision(decisionId, req);
  if (!res.ok) return showToast(res.error);
  await syncChatSnapshot();
}

export async function promoteInbox(taskId: string, inboxId: string, mode: PromoteMode): Promise<void> {
  if (!authStore.getState().connected) return;
  const res = await api.promoteInbox(taskId, inboxId, mode);
  if (!res.ok) showToast(res.error);
}

// ---------- Workspace ----------
export async function openArtifactPreview(artifact: Artifact): Promise<void> {
  const res = await api.previewArtifact(artifact.id);
  if (!res.ok) return showToast(res.error || "无法预览文件");
  const data = res.data;
  if (data.mode === "image" && !data.imageUrl) {
    data.imageUrl = (await issueSignedDownloadUrl(httpCtx, `/v1/artifacts/${artifact.id}/download`)) ?? undefined;
  }
  if (data.mode === "video" && !data.videoUrl) {
    data.videoUrl = (await issueSignedDownloadUrl(httpCtx, `/v1/artifacts/${artifact.id}/download`)) ?? undefined;
  }
  if (data.mode === "pdf_pages") {
    const encodedPath = `/v1/artifacts/${encodeURIComponent(artifact.id)}/download`;
    const signed = await issueSignedDownloadUrl(httpCtx, encodedPath);
    const rawUrl = signed || resolveApiUrl(httpCtx.getBaseUrl(), data.pdfUrl || encodedPath);
    const sep = rawUrl.includes("?") ? "&" : "?";
    data.pdfUrl = rawUrl.includes("inline=1") ? rawUrl : `${rawUrl}${sep}inline=1`;
  }
  uiStore.setState({ preview: { artifact, data } });
}

export async function downloadArtifact(artifact: Artifact): Promise<void> {
  const signed = await issueSignedDownloadUrl(httpCtx, `/v1/artifacts/${artifact.id}/download`);
  const url = signed || artifact.downloadUrl;
  if (!url) return showToast("无法获取下载链接");
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    const objectUrl = URL.createObjectURL(blob);
    let revoked = false;
    try {
      const a = document.createElement("a");
      a.href = objectUrl;
      a.download = artifact.title;
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (err) {
      URL.revokeObjectURL(objectUrl);
      revoked = true;
      throw err;
    } finally {
      if (!revoked) {
        setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);
      }
    }
  } catch {
    if (!isSafeResourceUrl(url, false)) {
      showToast("下载链接不安全，已拦截");
      return;
    }
    const a = document.createElement("a");
    a.href = url;
    a.download = artifact.title;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.click();
  }
}

export async function deleteArtifact(id: string): Promise<void> {
  const res = await api.deleteArtifact(id);
  if (!res.ok) return showToast(res.error);
  workspaceStore.setState((prev) => ({
    artifacts: prev.artifacts.filter((a) => a.id !== id),
    pinnedSpaces: prev.pinnedSpaces.filter((x) => x !== id),
  }));
}

export async function batchDeleteArtifacts(ids: string[]): Promise<boolean> {
  if (!ids.length) return false;
  const res = await api.batchDeleteArtifacts(ids);
  if (!res.ok) {
    showToast(res.error);
    return false;
  }
  const drop = new Set(ids);
  workspaceStore.setState((prev) => ({
    artifacts: prev.artifacts.filter((a) => !drop.has(a.id)),
    pinnedSpaces: prev.pinnedSpaces.filter((x) => !drop.has(x)),
  }));
  showToast(`已删除 ${ids.length} 个文件`);
  return true;
}

export function toggleSpacePin(artifactId: string): void {
  const scope = getExplicitAccountScope();
  workspaceStore.setState((prev) => {
    const pinnedSpaces = prev.pinnedSpaces.includes(artifactId)
      ? prev.pinnedSpaces.filter((id) => id !== artifactId)
      : [...prev.pinnedSpaces, artifactId];
    writeStorage(scopedKey("oka.library.spaces", scope), JSON.stringify(pinnedSpaces));
    return { pinnedSpaces };
  });
}

export async function runSearch(query: string): Promise<void> {
  const q = query.trim();
  const reqId = ++searchSeq;
  const ver = connectionVersion;
  searchAbort?.abort();
  searchAbort = null;
  workspaceStore.setState({ searchQuery: query });
  if (!q) {
    workspaceStore.setState({ searchHits: [], searching: false });
    return;
  }
  const ctrl = new AbortController();
  searchAbort = ctrl;
  workspaceStore.setState({ searching: true });
  const res = await api.search(q, ctrl.signal);
  if (reqId !== searchSeq || ver !== connectionVersion || ctrl.signal.aborted) return;
  searchAbort = null;
  workspaceStore.setState({
    searching: false,
    searchHits: res.ok ? res.data.items ?? [] : [],
  });
}

export async function createTodo(req: Partial<TodoItem>): Promise<void> {
  const res = await api.createTodo(req);
  if (!res.ok) return showToast(res.error);
  workspaceStore.setState((p) => ({ todos: [res.data, ...p.todos] }));
}

export async function updateTodo(id: string, req: Partial<TodoItem>): Promise<void> {
  const res = await api.updateTodo(id, req);
  if (!res.ok) return showToast(res.error);
  workspaceStore.setState((p) => ({ todos: p.todos.map((t) => (t.id === id ? res.data : t)) }));
}

export async function deleteTodo(id: string): Promise<void> {
  const res = await api.deleteTodo(id);
  if (!res.ok) return showToast(res.error);
  workspaceStore.setState((p) => ({ todos: p.todos.filter((t) => t.id !== id) }));
}

export function prefillAndFocusChat(query: string): void {
  const tid = chatStore.getState().activeThreadId;
  patchDraft(tid, (p) => ({ ...p, text: query }));
  uiStore.setState((p) => ({
    route: "chat",
    searchOpen: false,
    settingsOpen: false,
    drawerOpen: false,
    sideChatOpen: false,
    splitOpen: false,
    composerFocusSeq: p.composerFocusSeq + 1,
  }));
}

export async function createSchedule(req: Partial<CreateScheduleRequest & Schedule>): Promise<void> {
  const res = await api.createSchedule(req);
  if (!res.ok) return showToast(res.error);
  workspaceStore.setState((p) => ({ schedules: [res.data, ...p.schedules] }));
  scheduleRefreshLiveStatus();
}

export async function updateSchedule(id: string, req: Partial<UpdateScheduleRequest & Schedule>): Promise<void> {
  const res = await api.updateSchedule(id, req);
  if (!res.ok) return showToast(res.error);
  workspaceStore.setState((p) => ({ schedules: p.schedules.map((s) => (s.id === id ? res.data : s)) }));
  scheduleRefreshLiveStatus();
}

export async function deleteSchedule(id: string): Promise<void> {
  const res = await api.deleteSchedule(id);
  if (!res.ok) return showToast(res.error);
  workspaceStore.setState((p) => ({ schedules: p.schedules.filter((s) => s.id !== id) }));
}

export async function loadScheduleRuns(id: string): Promise<void> {
  const res = await api.listScheduleRuns(id);
  if (res.ok) workspaceStore.setState((p) => ({ scheduleRuns: { ...p.scheduleRuns, [id]: res.data ?? [] } }));
}

export async function createWatcher(req: Partial<WatcherItem>): Promise<void> {
  const res = await api.createWatcher(req);
  if (!res.ok) return showToast(res.error);
  workspaceStore.setState((p) => ({ watchers: [res.data, ...p.watchers] }));
}

export async function updateWatcher(id: string, req: Partial<WatcherItem>): Promise<void> {
  const ver = connectionVersion;
  const res = await api.updateWatcher(id, req);
  if (ver !== connectionVersion) return;
  if (!res.ok) return showToast(res.error);
  if (res.data && typeof res.data === "object" && "id" in res.data && res.data.id) {
    workspaceStore.setState((p) => ({
      watchers: p.watchers.map((w) => (w.id === id ? { ...w, ...res.data } : w)),
    }));
  } else {
    const list = await api.listWatchers();
    if (ver === connectionVersion && list.ok) {
      workspaceStore.setState({ watchers: list.data ?? [] });
    }
  }
}

export async function deleteWatcher(id: string): Promise<void> {
  const res = await api.deleteWatcher(id);
  if (!res.ok) return showToast(res.error);
  workspaceStore.setState((p) => ({ watchers: p.watchers.filter((w) => w.id !== id) }));
}

export async function loadWatcherHistory(id: string): Promise<void> {
  const res = await api.listWatcherHistory(id);
  if (res.ok) workspaceStore.setState((p) => ({ watcherHistory: { ...p.watcherHistory, [id]: res.data ?? [] } }));
}

// ---------- Models & BYOK ----------
export async function discoverModels(req: DiscoverModelsRequest): Promise<DiscoverModelsResult> {
  if (isStandaloneByok()) {
    const key = req.apiKey?.trim() || (req.providerId ? byokKeys[req.providerId] ?? "" : "");
    return discoverModelsDirect(req.api, req.baseUrl, key);
  }
  const res = await api.discoverModels(req);
  return res.ok ? res.data : { ok: false, models: [], error: res.error };
}

export async function testProviderConfig(req: { id?: string; api: string; baseUrl: string; apiKey?: string }): Promise<ProviderTestResult> {
  if (isStandaloneByok()) {
    const key = req.apiKey?.trim() || (req.id ? byokKeys[req.id] ?? "" : "");
    return testProviderDirect(req.api, req.baseUrl, key);
  }
  if (!req.id) return { ok: false, error: "请先保存供应商" };
  const res = await api.testProvider(req.id);
  return res.ok ? res.data : { ok: false, error: res.error };
}

export async function upsertProvider(req: UpsertProviderRequest): Promise<{ ok: true; provider: ModelProviderConfig } | { ok: false; error: string }> {
  if (isStandaloneByok()) {
    const incomingKey = req.apiKey?.trim();
    if (incomingKey) byokKeys[req.id] = incomingKey;
    const prov: ModelProviderConfig = {
      id: req.id,
      name: req.name || req.id,
      api: req.api,
      baseUrl: req.baseUrl,
      hasKey: Boolean(byokKeys[req.id]),
      enabled: req.enabled !== false,
      models: req.models ?? [],
    };
    settingsStore.setState((p) => ({
      providers: p.providers.some((x) => x.id === prov.id)
        ? p.providers.map((x) => (x.id === prov.id ? prov : x))
        : [...p.providers, prov],
    }));
    saveByokToStorage();
    return { ok: true, provider: prov };
  }
  const res = await api.upsertProvider(req);
  if (!res.ok) return { ok: false, error: res.error };
  settingsStore.setState((p) => ({
    providers: p.providers.some((x) => x.id === res.data.id)
      ? p.providers.map((x) => (x.id === res.data.id ? res.data : x))
      : [...p.providers, res.data],
  }));
  return { ok: true, provider: res.data };
}

export async function deleteProvider(id: string): Promise<void> {
  if (isStandaloneByok()) {
    delete byokKeys[id];
    settingsStore.setState((p) => ({ providers: p.providers.filter((x) => x.id !== id) }));
    saveByokToStorage();
    return;
  }
  const res = await api.deleteProvider(id);
  if (!res.ok) return showToast(res.error);
  settingsStore.setState((p) => ({ providers: p.providers.filter((x) => x.id !== id) }));
}

export async function updateRouting(req: ModelRoutingConfig): Promise<{ ok: true } | { ok: false; error: string }> {
  if (isStandaloneByok()) {
    settingsStore.setState({ routing: req });
    saveByokToStorage();
    return { ok: true };
  }
  const res = await api.putRouting(req);
  if (!res.ok) return { ok: false, error: res.error };
  settingsStore.setState({ routing: res.data });
  return { ok: true };
}

export async function updateCompaction(req: CompactionConfig): Promise<void> {
  const res = await api.putCompaction(req);
  if (res.ok) settingsStore.setState({ compaction: res.data });
  else showToast(res.error);
}

// ---------- Connectors, Market, Skills, Vault, Policies, Channels ----------
export async function refreshConnectors(): Promise<void> {
  const res = await api.listConnectors();
  if (res.ok) settingsStore.setState({ connectors: res.data ?? [] });
}

export async function loadMarketConnectors(params: { q?: string; category?: string; featured?: boolean; installed?: boolean; limit?: number } = {}): Promise<void> {
  const reqId = ++marketSeq;
  const ver = connectionVersion;
  marketAbort?.abort();
  const ctrl = new AbortController();
  marketAbort = ctrl;
  settingsStore.setState({ marketLoading: true });
  const res = await api.listMarketConnectors(params, ctrl.signal);
  if (reqId !== marketSeq || ver !== connectionVersion || ctrl.signal.aborted) return;
  marketAbort = null;
  if (res.ok) {
    settingsStore.setState({
      marketLoading: false,
      marketCategories: res.data.categories ?? [],
      marketTotal: res.data.total ?? 0,
      marketItems: res.data.items ?? [],
    });
  } else {
    settingsStore.setState({ marketLoading: false });
    showToast(res.error);
  }
}

export async function installMarketConnector(req: MarketInstallRequest): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const res = await api.installMarketConnector(req);
  if (!res.ok) return { ok: false, error: res.error };
  await refreshConnectors();
  return { ok: true, message: res.data.message || "安装成功" };
}

export async function upsertConnector(req: UpsertConnectorRequest): Promise<boolean> {
  const res = await api.upsertConnector(req);
  if (!res.ok) { showToast(res.error); return false; }
  await refreshConnectors();
  return true;
}

export async function toggleConnector(id: string): Promise<void> {
  const res = await api.toggleConnector(id);
  if (!res.ok) return showToast(res.error);
  settingsStore.setState((p) => ({
    connectors: p.connectors.map((c) => (c.id === id ? { ...c, ...res.data } : c)),
  }));
}

export async function deleteConnector(id: string): Promise<void> {
  const res = await api.deleteConnector(id);
  if (!res.ok) return showToast(res.error);
  settingsStore.setState((p) => ({ connectors: p.connectors.filter((c) => c.id !== id) }));
}

export async function loadSkillDetail(id: string): Promise<SkillDetailView | null> {
  const res = await api.getSkill(id);
  if (!res.ok) { showToast(res.error); return null; }
  settingsStore.setState((p) => ({ skillDetails: { ...p.skillDetails, [id]: res.data } }));
  return res.data;
}

export async function toggleSkill(id: string): Promise<void> {
  const res = await api.toggleSkill(id);
  if (!res.ok) return showToast(res.error);
  settingsStore.setState((p) => ({
    skills: p.skills.map((s) => (s.id === id ? { ...s, ...res.data } : s)),
  }));
}

export async function upsertSkill(req: Partial<UpsertSkillRequest & SkillDetailView>): Promise<boolean> {
  const res = await api.upsertSkill(req);
  if (!res.ok) { showToast(res.error); return false; }
  const list = await api.listSkills();
  if (list.ok) settingsStore.setState({ skills: list.data ?? [] });
  return true;
}

export async function deleteSkill(id: string): Promise<void> {
  const res = await api.deleteSkill(id);
  if (!res.ok) return showToast(res.error);
  settingsStore.setState((p) => ({ skills: p.skills.filter((s) => s.id !== id) }));
}

export async function refreshPlugins(): Promise<void> {
  if (!authStore.getState().connected) return;
  const ver = connectionVersion;
  const res = await api.listPlugins();
  if (ver !== connectionVersion) return;
  if (res.ok && Array.isArray(res.data)) {
    settingsStore.setState({ plugins: res.data });
  }
}

export async function importPlugin(
  req: ImportPluginBundleRequest | FormData,
): Promise<{ ok: true; plugin: PluginBundleView } | { ok: false; error: string }> {
  const res = await api.importPlugin(req);
  if (!res.ok) return { ok: false, error: res.error };
  await Promise.all([refreshPlugins(), refreshConnectors(), api.listSkills().then((s) => {
    if (s.ok && Array.isArray(s.data)) settingsStore.setState({ skills: s.data });
  })]);
  return { ok: true, plugin: res.data };
}

export async function togglePlugin(id: string): Promise<void> {
  const res = await api.togglePlugin(id);
  if (!res.ok) return showToast(res.error);
  settingsStore.setState((p) => ({
    plugins: p.plugins.map((pl) => (pl.id === id ? { ...pl, ...res.data } : pl)),
  }));
}

export async function deletePlugin(id: string): Promise<void> {
  const res = await api.deletePlugin(id);
  if (!res.ok) return showToast(res.error);
  settingsStore.setState((p) => ({ plugins: p.plugins.filter((pl) => pl.id !== id) }));
  showToast("插件包已移除");
}

export async function putVaultSecret(name: string, value: string): Promise<boolean> {
  const res = await api.putVaultSecret(name, value);
  if (!res.ok) { showToast(res.error); return false; }
  const list = await api.listVaultSecrets();
  if (list.ok) settingsStore.setState({ vaultSecrets: list.data ?? [] });
  showToast("凭证已加密写入 Vault");
  return true;
}

export async function deleteVaultSecret(name: string): Promise<void> {
  const res = await api.deleteVaultSecret(name);
  if (!res.ok) return showToast(res.error);
  settingsStore.setState((p) => ({ vaultSecrets: p.vaultSecrets.filter((v) => v.name !== name) }));
}

export async function updateSandbox(policy: SandboxPolicy): Promise<void> {
  const res = await api.putSandbox(policy);
  if (res.ok) { settingsStore.setState({ sandbox: res.data }); showToast("沙箱策略已保存"); }
  else showToast(res.error);
}

export async function updateTriage(policy: TriagePolicy): Promise<void> {
  const res = await api.putTriage(policy);
  if (res.ok) { settingsStore.setState({ triage: res.data }); showToast("分诊策略已保存"); }
  else showToast(res.error);
}

export async function toggleChannel(id: string): Promise<void> {
  const res = await api.toggleChannel(id);
  if (!res.ok) return showToast(res.error);
  settingsStore.setState((p) => ({
    channels: Array.isArray(res.data)
      ? res.data
      : p.channels.map((c) => (c.id === id ? { ...c, ...res.data } : c)),
  }));
}

export async function startChannelQr(provider: ChannelProviderId): Promise<void> {
  const res = await api.startChannelQr(provider);
  if (!res.ok) return showToast(res.error || "生成二维码失败");
  settingsStore.setState((p) => ({
    channelQrPayloads: { ...p.channelQrPayloads, [provider]: res.data },
    channelQrSessions: {
      ...p.channelQrSessions,
      [provider]: {
        sessionId: res.data.sessionId,
        provider: res.data.provider,
        status: "pending",
        expiresAtMs: res.data.expiresAtMs,
      },
    },
  }));
}

export async function pollChannelQr(provider: ChannelProviderId, sessionId: string): Promise<void> {
  const res = await api.pollChannelQr(provider, sessionId);
  if (!res.ok) return;
  settingsStore.setState((p) => ({
    channelQrSessions: { ...p.channelQrSessions, [provider]: res.data },
  }));
  if (res.data.status === "confirmed" || res.data.status === "bound" || res.data.status === "online") {
    await syncChannels();
  }
}

export function clearChannelQr(provider: ChannelProviderId): void {
  settingsStore.setState((p) => ({
    channelQrPayloads: { ...p.channelQrPayloads, [provider]: null },
    channelQrSessions: { ...p.channelQrSessions, [provider]: null },
  }));
}

export async function disconnectChannel(provider: ChannelProviderId): Promise<void> {
  const res = await api.disconnectChannel(provider);
  if (!res.ok) return showToast(res.error);
  clearChannelQr(provider);
  await syncChannels();
  showToast(`已解绑${provider === "feishu" ? "飞书" : "个人微信"}`);
}

export async function simulateChannelMock<T = Record<string, unknown>>(
  provider: ChannelProviderId,
  req: ChannelMockSimulateRequest,
) {
  const res = await api.simulateChannelMock<T>(provider, req);
  if (res.ok && req.action === "confirm") await syncChannels();
  return res;
}

// ---------- Admin RBAC ----------
export async function loadManagedUsers(): Promise<void> {
  const res = await api.listUsers();
  if (res.ok) authStore.setState({ managedUsers: res.data ?? [] });
  else showToast(res.error);
}

export async function createManagedUser(req: CreateAccountRequest): Promise<boolean> {
  const res = await api.createUser(req);
  if (!res.ok) { showToast(res.error); return false; }
  await loadManagedUsers();
  return true;
}

export async function updateManagedUser(id: string, req: UpdateAccountRequest): Promise<boolean> {
  const res = await api.updateUser(id, req);
  if (!res.ok) { showToast(res.error); return false; }
  await loadManagedUsers();
  return true;
}

export async function setManagedUserQuota(id: string, req: Partial<UpdateAccountRequest>): Promise<boolean> {
  const res = await api.setUserQuota(id, req);
  if (!res.ok) { showToast(res.error); return false; }
  await loadManagedUsers();
  showToast("额度已更新");
  return true;
}

export async function deleteManagedUser(id: string): Promise<void> {
  const res = await api.deleteUser(id);
  if (!res.ok) return showToast(res.error);
  await loadManagedUsers();
}

export async function resetManagedUserPassword(id: string, password: string): Promise<boolean> {
  const res = await api.resetUserPassword(id, password);
  if (!res.ok) { showToast(res.error); return false; }
  showToast("密码已重置");
  return true;
}

export type { ConnectorView };
