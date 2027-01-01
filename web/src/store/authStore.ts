import { detectDefaultBaseUrl } from "../api/http.ts";
import { readStorage } from "../lib/storage.ts";
import {
  STORAGE_KEYS,
  type AccountQuotaView,
  type AccountRole,
  type AccountView,
  type AuthMeResponse,
  type BootstrapResponse,
  type UserProfile,
} from "../types/index.ts";
import { createSimpleStore } from "./createStore.ts";
import type { SettingsSectionId } from "./uiStore.ts";

export const DEFAULT_PROFILE: UserProfile = {
  userName: "你",
  assistantName: "oka",
  communicationStyle: "简洁、准确、务实",
  onboardingCompleted: true,
};

export const EMPTY_BOOTSTRAP: BootstrapResponse = {
  version: "2.0.0",
  serverMode: "local",
  capabilities: {
    multiUser: false,
    localCua: false,
    localFsWatcher: false,
  },
  profile: DEFAULT_PROFILE,
  authMode: "local_byok",
  modelConfigLocked: false,
};

export interface AuthState {
  baseUrl: string;
  token: string | null;
  authMode: "account" | "byok" | null;
  isEmbed: boolean;
  booting: boolean;
  connected: boolean;
  sseConnected: boolean;
  authScreenVisible: boolean;
  authError: string | null;
  bootstrap: BootstrapResponse;
  authInfo: AuthMeResponse | null;
  managedUsers: AccountView[];
}

export const authStore = createSimpleStore<AuthState>({
  baseUrl: readStorage(STORAGE_KEYS.SERVER_URL) ?? detectDefaultBaseUrl(),
  token: readStorage(STORAGE_KEYS.AUTH_TOKEN),
  authMode: (readStorage(STORAGE_KEYS.AUTH_MODE) as "account" | "byok" | null) ?? null,
  isEmbed: false,
  booting: true,
  connected: false,
  sseConnected: false,
  authScreenVisible: false,
  authError: null,
  bootstrap: EMPTY_BOOTSTRAP,
  authInfo: null,
  managedUsers: [],
});

export function getExplicitAccountScope(s: AuthState = authStore.getState()): string | null {
  if (s.isEmbed) {
    const wid = s.authInfo?.workspaceId ?? s.bootstrap.workspaceId ?? "";
    const sub = s.authInfo?.username ?? "";
    return wid || sub ? `embed:${wid}:${sub}` : "embed:session";
  }
  if (s.authMode === "account" || s.bootstrap.authMode === "account_hosted") {
    const aid = s.authInfo?.accountId ?? s.bootstrap.accountId;
    if (aid) return `account:${aid}`;
    const wid = s.authInfo?.workspaceId ?? s.bootstrap.workspaceId;
    if (wid) return `workspace:${wid}`;
  }
  return null;
}

export function getAccountScopeKey(s: AuthState = authStore.getState()): string {
  if (s.authScreenVisible) return "anon";
  return getExplicitAccountScope(s) ?? "local";
}

export function getAccountRole(s: AuthState = authStore.getState()): AccountRole | null {
  return s.authInfo?.role ?? s.bootstrap.role ?? null;
}

export function getAccountQuota(s: AuthState = authStore.getState()): AccountQuotaView | null {
  return s.authInfo?.quota ?? s.bootstrap.quota ?? null;
}

export function isModelConfigLocked(s: AuthState = authStore.getState()): boolean {
  if (s.authMode === "byok") return false;
  return Boolean(s.authInfo?.modelConfigLocked ?? s.bootstrap.modelConfigLocked);
}

export function isAdminPanelVisible(s: AuthState = authStore.getState()): boolean {
  if (!s.connected || s.isEmbed || s.authMode !== "account") return false;
  const hosted = (s.authInfo?.authMode ?? s.bootstrap.authMode) === "account_hosted";
  const role = getAccountRole(s);
  return hosted && (role === "owner" || role === "admin");
}

export type SettingsRoleTier = "user" | "admin" | "owner" | "local_byok";

export interface SettingsVisibility {
  tier: SettingsRoleTier;
  primary: SettingsSectionId[];
  admin: SettingsSectionId[];
  system: SettingsSectionId[];
  /** When true (local_byok), `system` sections sit inside a collapsed "高级与系统" group. */
  collapsibleSystem: boolean;
  footer: SettingsSectionId[];
  all: Set<SettingsSectionId>;
}

export function getSettingsVisibility(s: AuthState = authStore.getState()): SettingsVisibility {
  const hosted = (s.authInfo?.authMode ?? s.bootstrap.authMode) === "account_hosted";
  const role = getAccountRole(s);

  let tier: SettingsRoleTier = "local_byok";
  if (hosted && s.authMode === "account") {
    if (role === "owner") tier = "owner";
    else if (role === "admin") tier = "admin";
    else tier = "user";
  }

  let primary: SettingsSectionId[];
  let admin: SettingsSectionId[] = [];
  let system: SettingsSectionId[] = [];
  let collapsibleSystem = false;
  const footer: SettingsSectionId[] = ["help"];

  if (tier === "user") {
    primary = ["appearance", "connectors", "skills", "channels", "memory", "usage"];
  } else if (tier === "admin") {
    primary = ["appearance", "connectors", "skills", "channels", "memory", "usage"];
    admin = ["admin", "sandbox", "data"];
  } else if (tier === "owner") {
    primary = ["appearance", "models", "connectors", "skills", "channels", "memory", "usage"];
    admin = ["admin", "sandbox", "data"];
    system = ["vault", "triage"];
  } else {
    primary = ["appearance", "models", "connectors", "skills", "channels", "memory", "usage"];
    system = ["sandbox", "vault", "triage", "data"];
    collapsibleSystem = true;
  }

  return {
    tier,
    primary,
    admin,
    system,
    collapsibleSystem,
    footer,
    all: new Set([...primary, ...admin, ...system, ...footer]),
  };
}
