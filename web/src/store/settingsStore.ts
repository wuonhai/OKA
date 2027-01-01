import type {
  ChannelQrStartResponse,
  ChannelQrStatusResponse,
  ChannelView,
  CompactionConfig,
  ConnectorView,
  MarketConnectorEntry,
  ModelProviderConfig,
  ModelRoutingConfig,
  PluginBundleView,
  SandboxPolicy,
  SkillDetailView,
  SkillView,
  TriagePolicy,
  UsageReport,
  VaultSecretMeta,
} from "../types/index.ts";
import { createSimpleStore } from "./createStore.ts";

export const ZERO_USAGE: UsageReport = {
  totalInputTokens: 0,
  totalOutputTokens: 0,
  totalCacheReadTokens: 0,
  totalCacheWriteTokens: 0,
  totalCostUsd: 0,
};

export const DEFAULT_COMPACTION: CompactionConfig = {
  autoCompactPercent: 80,
  keepRecentTurns: 10,
};

export const DEFAULT_SANDBOX: SandboxPolicy = {
  backend: "auto",
  denyNetwork: false,
  autoSnapshotBeforeWrite: true,
  approvalMode: "ask_unsafe",
};

export const DEFAULT_TRIAGE: TriagePolicy = {
  dropSelfOrigin: true,
  dedupeWindowSec: 60,
  threadKeyPassthrough: true,
};

export interface SettingsState {
  providers: ModelProviderConfig[];
  routing: ModelRoutingConfig | null;
  compaction: CompactionConfig;
  usage: UsageReport;
  connectors: ConnectorView[];
  marketCategories: string[];
  marketTotal: number;
  marketItems: MarketConnectorEntry[];
  marketLoading: boolean;
  skills: SkillView[];
  skillDetails: Record<string, SkillDetailView>;
  plugins: PluginBundleView[];
  vaultSecrets: VaultSecretMeta[];
  sandbox: SandboxPolicy;
  triage: TriagePolicy;
  channels: ChannelView[];
  channelQrPayloads: Record<string, ChannelQrStartResponse | null>;
  channelQrSessions: Record<string, ChannelQrStatusResponse | null>;
}

export const settingsStore = createSimpleStore<SettingsState>({
  providers: [],
  routing: null,
  compaction: DEFAULT_COMPACTION,
  usage: ZERO_USAGE,
  connectors: [],
  marketCategories: [],
  marketTotal: 0,
  marketItems: [],
  marketLoading: false,
  skills: [],
  skillDetails: {},
  plugins: [],
  vaultSecrets: [],
  sandbox: DEFAULT_SANDBOX,
  triage: DEFAULT_TRIAGE,
  channels: [],
  channelQrPayloads: {},
  channelQrSessions: {},
});

export function getActiveModelRef(s: SettingsState = settingsStore.getState()) {
  const r = s.routing?.primary;
  if (r?.providerId && r?.modelId) {
    const prov = s.providers.find((p) => p.id === r.providerId);
    if (prov) return { provider: prov, modelId: r.modelId };
  }
  const first = s.providers.find((p) => p.enabled && p.models.length > 0);
  if (first) return { provider: first, modelId: first.models[0].id };
  return null;
}

export function resetSettingsState(): void {
  settingsStore.setState({
    providers: [],
    routing: null,
    compaction: DEFAULT_COMPACTION,
    usage: ZERO_USAGE,
    connectors: [],
    marketCategories: [],
    marketTotal: 0,
    marketItems: [],
    marketLoading: false,
    skills: [],
    skillDetails: {},
    plugins: [],
    vaultSecrets: [],
    sandbox: DEFAULT_SANDBOX,
    triage: DEFAULT_TRIAGE,
    channels: [],
    channelQrPayloads: {},
    channelQrSessions: {},
  });
}
