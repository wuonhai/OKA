import { cleanup, computed, keymap, Scroll, signal, Text, View, windowSize } from "nsh";
import { Input } from "nsh/base";
import type { OkaStore } from "../client/okaClient";
import { ink, RoundButton } from "../design/controls";
import { Icon } from "../design/icons";
import { enter, feedback, pressed } from "../design/motion";
import type { ModelOption, ModelProviderConfig } from "../protocol/types";

const PROTOCOLS = [
  ["openai-responses", "OpenAI Responses", "https://api.openai.com/v1", "gpt-4.1"],
  ["openai-completions", "OpenAI Completions", "https://api.openai.com/v1", "gpt-4o-mini"],
  ["anthropic-messages", "Anthropic Messages", "https://api.anthropic.com", "claude-sonnet-4-20250514"],
] as const;

type ProtocolApi = (typeof PROTOCOLS)[number][0];

function slugifyProvider(name: string, api: ProtocolApi): string {
  const raw = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (raw && raw !== "faux") return raw;
  return api === "anthropic-messages" ? "anthropic-custom" : "openai-custom";
}

function dedupeModels(list: ModelOption[]): ModelOption[] {
  const seen = new Set<string>();
  const out: ModelOption[] = [];
  for (const item of list) {
    const id = item.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      label: item.label?.trim() || id,
      contextWindow: item.contextWindow > 0 ? item.contextWindow : 128000,
      supportsVision: item.supportsVision ?? true,
    });
  }
  return out;
}

export function ByokModelModal(props: {
  store: OkaStore;
  editing?: ModelProviderConfig | null;
  onClose: () => void;
}) {
  const { store, editing } = props;
  const initApi: ProtocolApi =
    editing?.api === "anthropic-messages"
      ? "anthropic-messages"
      : editing?.api === "openai-completions" || editing?.api === "deepseek"
        ? "openai-completions"
        : "openai-responses";
  const defaultMeta = PROTOCOLS.find(([id]) => id === initApi)!;
  const routedPrimary = store.routing()?.primary;
  const initPrimary =
    editing && routedPrimary?.providerId === editing.id && editing.models.some((m) => m.id === routedPrimary.modelId)
      ? routedPrimary.modelId
      : (editing?.models?.[0]?.id ?? defaultMeta[3]);

  const api = signal<ProtocolApi>(initApi);
  const name = signal(editing?.name ?? "自定义模型");
  const baseUrl = signal(editing?.baseUrl ?? defaultMeta[2]);
  const apiKey = signal("");
  const modelId = signal(
    editing?.models?.length === 1 ? editing.models[0].id : editing ? "" : defaultMeta[3],
  );
  const selectedModels = signal<ModelOption[]>(editing?.models?.length ? dedupeModels(editing.models) : []);
  const primaryModelId = signal(initPrimary);
  const multiModified = signal(false);
  const savedProviderId = signal<string | null>(editing?.id ?? null);

  const discoveredModels = signal<ModelOption[]>([]);
  const modelSearch = signal("");
  const discovering = signal(false);
  const discoverNote = signal<{ ok: boolean; text: string } | null>(null);

  const busy = signal(false);
  const error = signal<string | null>(null);
  const testResult = signal<{ ok: boolean; text: string } | null>(null);

  cleanup(
    keymap.bind(
      "escape",
      () => {
        if (!busy() && !discovering()) props.onClose();
      },
      { when: "always", overFocused: true },
    ),
  );

  const filteredDiscovered = computed(() => {
    const q = modelSearch().trim().toLowerCase();
    const list = discoveredModels();
    if (!q) return list;
    return list.filter((m) => m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q));
  });

  const isSelected = (id: string) => selectedModels().some((m) => m.id === id);

  const selectProtocol = (next: ProtocolApi) => {
    const prevDefault = PROTOCOLS.find(([id]) => id === api())!;
    const nextDefault = PROTOCOLS.find(([id]) => id === next)!;
    api.set(next);
    if (!baseUrl().trim() || baseUrl().trim() === prevDefault[2]) {
      baseUrl.set(nextDefault[2]);
    }
    if (!modelId().trim() || modelId().trim() === prevDefault[3]) {
      modelId.set(nextDefault[3]);
      if (!selectedModels().length) primaryModelId.set(nextDefault[3]);
    }
    discoveredModels.set([]);
    modelSearch.set("");
    discoverNote.set(null);
    testResult.set(null);
    error.set(null);
  };

  const addModelFromInput = () => {
    const trimmed = modelId().trim();
    if (!trimmed) return;
    multiModified.set(true);
    const prev = editing?.models.find((m) => m.id === trimmed);
    const nextOpt: ModelOption = {
      id: trimmed,
      label: prev?.label?.trim() || trimmed,
      contextWindow: prev?.contextWindow || 128000,
      supportsVision: prev?.supportsVision ?? true,
    };
    const nextList = dedupeModels([...selectedModels(), nextOpt]);
    selectedModels.set(nextList);
    if (!primaryModelId() || !nextList.some((m) => m.id === primaryModelId())) {
      primaryModelId.set(trimmed);
    }
    modelId.set("");
    testResult.set(null);
    error.set(null);
  };

  const toggleDiscoveredModel = (opt: ModelOption) => {
    multiModified.set(true);
    const current = selectedModels();
    if (current.some((m) => m.id === opt.id)) {
      const next = current.filter((m) => m.id !== opt.id);
      selectedModels.set(next);
      if (primaryModelId() === opt.id) {
        primaryModelId.set(next[0]?.id ?? "");
      }
    } else {
      const next = dedupeModels([...current, opt]);
      selectedModels.set(next);
      if (!primaryModelId() || !next.some((m) => m.id === primaryModelId())) {
        primaryModelId.set(opt.id);
      }
    }
    testResult.set(null);
    error.set(null);
  };

  const removeSelectedModel = (id: string) => {
    multiModified.set(true);
    const next = selectedModels().filter((m) => m.id !== id);
    selectedModels.set(next);
    if (primaryModelId() === id) {
      primaryModelId.set(next[0]?.id ?? "");
    }
    testResult.set(null);
  };

  const runDiscover = async () => {
    if (discovering() || busy()) return;
    const trimmedBase = baseUrl().trim();
    if (!/^https?:\/\/[^/\s]+/i.test(trimmedBase)) {
      discoverNote.set({ ok: false, text: "请输入有效的 Base URL（需以 http:// 或 https:// 开头）" });
      return;
    }
    const existingId = editing?.id ?? savedProviderId() ?? undefined;
    if (!apiKey().trim() && !editing?.hasKey && !existingId) {
      discoverNote.set({ ok: false, text: "请先输入 API Key 再拉取模型列表" });
      return;
    }
    discovering.set(true);
    discoverNote.set(null);
    error.set(null);
    try {
      const res = await store.discoverProviderModels({
        api: api(),
        baseUrl: trimmedBase,
        apiKey: apiKey().trim() || undefined,
        providerId: existingId,
      });
      if (!res.ok) {
        discoverNote.set({ ok: false, text: res.error || "未能拉取模型列表" });
        return;
      }
      discoveredModels.set(res.models);
      modelSearch.set("");
      discoverNote.set({
        ok: true,
        text: `已发现 ${res.models.length} 个模型，点击即可多选加入`,
      });
    } finally {
      discovering.set(false);
    }
  };

  const buildPayload = () => {
    const trimmedBase = baseUrl().trim();
    const trimmedModel = modelId().trim();
    const trimmedName = name().trim() || PROTOCOLS.find(([id]) => id === api())![1];
    const trimmedKey = apiKey().trim();

    if (!/^https?:\/\/[^/\s]+/i.test(trimmedBase)) {
      error.set("请输入有效的 Base URL（需以 http:// 或 https:// 开头）");
      return null;
    }

    let finalModels: ModelOption[];
    if (editing?.models?.length === 1 && !multiModified()) {
      if (!trimmedModel) {
        error.set("请输入或选择至少一个模型 ID");
        return null;
      }
      const prevModel = editing.models[0];
      const keepPrevLabel = prevModel.id === trimmedModel && prevModel.label;
      finalModels = [
        {
          id: trimmedModel,
          label: keepPrevLabel ? prevModel.label : trimmedModel,
          contextWindow: prevModel.contextWindow || 128000,
          supportsVision: prevModel.supportsVision ?? true,
        },
      ];
    } else {
      const combined = [...selectedModels()];
      if (trimmedModel && !combined.some((m) => m.id === trimmedModel)) {
        const prev = editing?.models.find((m) => m.id === trimmedModel);
        combined.push({
          id: trimmedModel,
          label: prev?.label?.trim() || trimmedModel,
          contextWindow: prev?.contextWindow || 128000,
          supportsVision: prev?.supportsVision ?? true,
        });
      }
      finalModels = dedupeModels(combined);
    }

    if (!finalModels.length) {
      error.set("请输入或选择至少一个模型 ID（例如 gpt-4.1 或 claude-sonnet-4）");
      return null;
    }
    if (!trimmedKey && !editing?.hasKey) {
      error.set("请输入 API Key");
      return null;
    }

    let providerId = editing?.id ?? savedProviderId();
    if (!providerId) {
      const baseSlug = slugifyProvider(trimmedName, api());
      const taken = new Set(store.providers().map((p) => p.id));
      let candidate = baseSlug;
      let suffix = 2;
      while (taken.has(candidate)) {
        candidate = `${baseSlug}-${suffix++}`;
      }
      providerId = candidate;
    }

    const chosenPrimary =
      finalModels.some((m) => m.id === primaryModelId())
        ? primaryModelId()
        : trimmedModel && finalModels.some((m) => m.id === trimmedModel)
          ? trimmedModel
          : finalModels[0].id;

    return {
      primaryModelId: chosenPrimary,
      payload: {
        id: providerId,
        name: trimmedName,
        api: api(),
        baseUrl: trimmedBase,
        ...(trimmedKey ? { apiKey: trimmedKey } : {}),
        enabled: true,
        models: finalModels,
      },
    };
  };

  const runTest = async () => {
    if (busy()) return;
    error.set(null);
    testResult.set(null);
    const built = buildPayload();
    if (!built) return;
    busy.set(true);
    try {
      const saved = await store.upsertProvider(built.payload);
      if (!saved.ok) {
        error.set(saved.error);
        return;
      }
      savedProviderId.set(saved.provider.id);
      const res = await store.testProvider(saved.provider.id);
      if (res.ok) {
        testResult.set({
          ok: true,
          text: `连接成功 · ${res.latencyMs ?? 0}ms`,
        });
      } else {
        testResult.set({
          ok: false,
          text: `连接失败：${res.message || res.error || "未知错误"}`,
        });
      }
    } finally {
      busy.set(false);
    }
  };

  const saveAndEnable = async () => {
    if (busy()) return;
    error.set(null);
    const built = buildPayload();
    if (!built) return;
    busy.set(true);
    try {
      const saved = await store.upsertProvider(built.payload);
      if (!saved.ok) {
        error.set(saved.error);
        return;
      }
      savedProviderId.set(saved.provider.id);
      const routed = await store.updateRouting({
        ...(store.routing() ?? {}),
        primary: {
          providerId: saved.provider.id,
          modelId: built.primaryModelId,
        },
        planner: {
          providerId: saved.provider.id,
          modelId: built.primaryModelId,
        },
      });
      if (!routed.ok) {
        error.set(routed.error);
        return;
      }
      store.showToast("模型配置已保存并启用");
      props.onClose();
    } finally {
      busy.set(false);
    }
  };

  const visibleDiscovered = () => filteredDiscovered().slice(0, 80);
  const hiddenCount = () => Math.max(0, filteredDiscovered().length - 80);

  return (
    <View testID="byok-modal" class="absolute inset-0 z-40 items-center justify-center px-3">
      <View class="absolute inset-0 bg-black/25" style={enter("scrim")} onPress={busy() ? undefined : props.onClose} />
      <View
        style={{ ...enter("dialog"), maxHeight: windowSize().height - 32 }}
        class="w-full max-w-[520px] gap-4 rounded-[28px] border border-border bg-background p-6 shadow-2xl"
      >
        <View class="flex-row items-center justify-between">
          <View class="gap-0.5">
            <Text class="text-lg font-bold text-foreground">
              {editing ? "编辑模型供应商" : "配置 BYOK 模型"}
            </Text>
            <Text class="text-xs text-muted-foreground">
              支持 OpenAI Responses、OpenAI Completions 与 Anthropic Messages
            </Text>
          </View>
          <RoundButton icon="close" label="关闭模型配置" size={28} glyph={14} elevated onPress={props.onClose} />
        </View>

        <Scroll class="shrink" contentClass="gap-3.5 pb-1" keyboardShouldPersistTaps="handled">
          <View class="gap-1.5">
            <Text class="px-1 text-xs font-medium text-muted-foreground">协议类型</Text>
            <View class="flex-row flex-wrap gap-2">
              {PROTOCOLS.map(([id, label]) => (
                <View
                  role="button"
                  testID={"byok-protocol-" + id}
                  accessibilityLabel={label}
                  accessibilityState={{ selected: api() === id }}
                  onPress={() => selectProtocol(id)}
                  style={feedback()}
                  activeStyle={pressed()}
                  class={
                    api() === id
                      ? "rounded-full bg-foreground px-3.5 py-2"
                      : "rounded-full bg-muted px-3.5 py-2 hover:opacity-80"
                  }
                >
                  <Text class={api() === id ? "text-xs font-semibold text-background" : "text-xs text-foreground"}>
                    {label}
                  </Text>
                </View>
              ))}
            </View>
          </View>

          <View class="gap-1.5">
            <Text class="px-1 text-xs font-medium text-muted-foreground">供应商名称</Text>
            <Input
              testID="byok-name"
              accessibilityLabel="供应商名称"
              placeholder="例如 OpenAI / DeepSeek / Claude"
              value={name()}
              onChange={(e) => name.set(e.value)}
              class="h-10 rounded-xl bg-muted px-3 text-sm text-foreground"
            />
          </View>

          <View class="gap-1.5">
            <Text class="px-1 text-xs font-medium text-muted-foreground">Base URL</Text>
            <Input
              testID="byok-base-url"
              accessibilityLabel="接口地址"
              placeholder="https://api.openai.com/v1"
              autoCapitalize="none"
              autoCorrect={false}
              value={baseUrl()}
              onChange={(e) => {
                baseUrl.set(e.value);
                testResult.set(null);
              }}
              class="h-10 rounded-xl bg-muted px-3 text-sm text-foreground"
            />
          </View>

          <View class="gap-1.5">
            <Text class="px-1 text-xs font-medium text-muted-foreground">API Key</Text>
            <Input
              testID="byok-api-key"
              accessibilityLabel="API Key"
              placeholder={editing?.hasKey ? "留空则保留现有密钥" : "sk-..."}
              masked
              autoCapitalize="none"
              autoCorrect={false}
              value={apiKey()}
              onChange={(e) => {
                apiKey.set(e.value);
                testResult.set(null);
              }}
              class="h-10 rounded-xl bg-muted px-3 text-sm text-foreground"
            />
          </View>

          <View class="gap-2">
            <View class="flex-row items-center justify-between gap-2 px-1">
              <Text class="text-xs font-medium text-muted-foreground">模型列表（可多选并设主模型）</Text>
              <View
                role="button"
                testID="byok-discover-btn"
                accessibilityLabel="探索模型列表"
                disabled={discovering() || busy()}
                onPress={() => void runDiscover()}
                style={feedback()}
                activeStyle={pressed()}
                class="h-7 flex-row items-center gap-1 rounded-full bg-primary/10 px-3 hover:bg-primary/20 disabled:opacity-50"
              >
                <Icon name="search" size={13} color={ink()} />
                <Text class="text-xs font-semibold text-foreground">
                  {discovering() ? "拉取中…" : "探索模型列表"}
                </Text>
              </View>
            </View>

            <View class="flex-row items-center gap-2">
              <Input
                testID="byok-model-id"
                accessibilityLabel="模型 ID"
                placeholder="手动输入模型 ID（如 gpt-4.1）"
                autoCapitalize="none"
                autoCorrect={false}
                value={modelId()}
                onChange={(e) => {
                  modelId.set(e.value);
                  testResult.set(null);
                }}
                onSubmit={() => {
                  if (multiModified() || selectedModels().length > 1) addModelFromInput();
                }}
                class="h-10 flex-1 rounded-xl bg-muted px-3 text-sm text-foreground"
              />
              <View
                role="button"
                testID="byok-add-model-btn"
                accessibilityLabel="添加模型"
                onPress={addModelFromInput}
                style={feedback()}
                activeStyle={pressed()}
                class="h-10 items-center justify-center rounded-xl border border-border bg-card px-3.5 hover:bg-muted"
              >
                <Text class="text-xs font-semibold text-foreground">添加</Text>
              </View>
            </View>

            {discoverNote() ? (
              <Text
                testID={discoverNote()!.ok ? "byok-discover-ok" : "byok-discover-error"}
                class={
                  discoverNote()!.ok
                    ? "px-1 text-xs text-[#018319] dark:text-[#69d888]"
                    : "px-1 text-xs text-destructive"
                }
              >
                {discoverNote()!.text}
              </Text>
            ) : null}

            {discoveredModels().length > 0 ? (
              <View class="gap-2 rounded-2xl border border-border bg-card p-2.5">
                {discoveredModels().length > 5 ? (
                  <Input
                    testID="byok-model-search"
                    accessibilityLabel="筛选模型"
                    placeholder="筛选模型 ID…"
                    autoCapitalize="none"
                    autoCorrect={false}
                    value={modelSearch()}
                    onChange={(e) => modelSearch.set(e.value)}
                    class="h-8 rounded-lg bg-muted px-2.5 text-xs text-foreground"
                  />
                ) : null}
                <Scroll style={{ maxHeight: 168 }} contentClass="gap-1" keyboardShouldPersistTaps="handled">
                  {visibleDiscovered().map((opt) => {
                    const checked = isSelected(opt.id);
                    return (
                      <View
                        role="button"
                        accessibilityLabel={"选择模型 " + opt.id}
                        accessibilityState={{ selected: checked }}
                        onPress={() => toggleDiscoveredModel(opt)}
                        style={feedback()}
                        activeStyle={pressed()}
                        class={
                          checked
                            ? "min-h-8 flex-row items-center justify-between gap-2 rounded-lg bg-primary/12 px-2.5 py-1.5"
                            : "min-h-8 flex-row items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 hover:bg-muted"
                        }
                      >
                        <View class="min-w-0 flex-1">
                          <Text class="text-xs font-medium text-foreground" style={{ numberOfLines: 1 }}>
                            {opt.id}
                          </Text>
                          {opt.label && opt.label !== opt.id ? (
                            <Text class="text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                              {opt.label}
                            </Text>
                          ) : null}
                        </View>
                        {checked ? <Icon name="check" size={14} color={ink()} /> : null}
                      </View>
                    );
                  })}
                  {hiddenCount() > 0 ? (
                    <Text class="px-2 py-1 text-[11px] text-muted-foreground">
                      还有 {hiddenCount()} 个模型，请输入关键词缩小筛选范围
                    </Text>
                  ) : null}
                  {!filteredDiscovered().length ? (
                    <Text class="px-2 py-2 text-center text-xs text-muted-foreground">没有匹配的模型</Text>
                  ) : null}
                </Scroll>
              </View>
            ) : null}

            {selectedModels().length > 0 ? (
              <View class="gap-1.5">
                <Text class="px-1 text-[11px] text-muted-foreground">
                  已选模型（{selectedModels().length}，点击设为默认主模型）
                </Text>
                <View class="flex-row flex-wrap gap-1.5">
                  {selectedModels().map((m) => {
                    const isPrimary = primaryModelId() === m.id;
                    return (
                      <View
                        class={
                          isPrimary
                            ? "flex-row items-center gap-1.5 rounded-full bg-foreground pl-2.5 pr-1 py-0.5"
                            : "flex-row items-center gap-1.5 rounded-full bg-muted pl-2.5 pr-1 py-0.5"
                        }
                      >
                        <View
                          role="button"
                          accessibilityLabel={"设为主模型 " + m.id}
                          onPress={() => {
                            multiModified.set(true);
                            primaryModelId.set(m.id);
                          }}
                          class="min-h-6 flex-row items-center gap-1"
                        >
                          <Text
                            class={
                              isPrimary
                                ? "text-[11px] font-semibold text-background"
                                : "text-[11px] font-medium text-foreground"
                            }
                          >
                            {m.id}
                          </Text>
                          {isPrimary ? (
                            <Text class="text-[10px] font-semibold text-background/80">主</Text>
                          ) : null}
                        </View>
                        <View
                          role="button"
                          accessibilityLabel={"移除模型 " + m.id}
                          onPress={() => removeSelectedModel(m.id)}
                          class="size-6 items-center justify-center rounded-full hover:opacity-70"
                        >
                          <Icon name="close" size={10} color={isPrimary ? "#ffffff" : ink()} />
                        </View>
                      </View>
                    );
                  })}
                </View>
              </View>
            ) : null}
          </View>

          {testResult() ? (
            <View
              class={
                testResult()!.ok
                  ? "rounded-xl bg-[#018319]/10 px-3.5 py-2.5"
                  : "rounded-xl bg-destructive/10 px-3.5 py-2.5"
              }
            >
              <Text
                testID="byok-test-result"
                class={testResult()!.ok ? "text-sm text-[#018319] dark:text-[#69d888]" : "text-sm text-destructive"}
              >
                {testResult()!.text}
              </Text>
            </View>
          ) : null}

          {error() ? (
            <Text testID="byok-error" role="alert" class="text-sm text-destructive">
              {error()}
            </Text>
          ) : null}
        </Scroll>

        <View class="flex-row items-center gap-2.5 pt-1">
          <View
            role="button"
            testID="byok-test-btn"
            accessibilityLabel="测试连接"
            disabled={busy()}
            onPress={() => void runTest()}
            style={feedback()}
            activeStyle={pressed()}
            class="h-10 flex-1 items-center justify-center rounded-full border border-border bg-card hover:bg-muted disabled:opacity-50"
          >
            <Text class="text-sm font-medium text-foreground">{busy() ? "处理中…" : "测试连接"}</Text>
          </View>
          <View
            role="button"
            testID="byok-save-btn"
            accessibilityLabel="保存并启用"
            disabled={busy()}
            onPress={() => void saveAndEnable()}
            style={feedback()}
            activeStyle={pressed()}
            class="h-10 flex-1 items-center justify-center rounded-full bg-primary hover:opacity-90 disabled:opacity-50"
          >
            <Text class="text-sm font-semibold text-white">保存并启用</Text>
          </View>
        </View>
      </View>
    </View>
  );
}
