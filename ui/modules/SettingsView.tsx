import {
  cleanup, Clipboard, createMotion, reduceMotion, Scroll, setColorScheme, setFontScale, signal, Storage, Text, View, windowSize,
  type JSX, type ScrollRef,
} from "nsh";
import { Input, Menu, MenuItem, Switch } from "nsh/base";
import type { OkaStore } from "../client/okaClient";
import { ink, Pill, RoundButton, secondary } from "../design/controls";
import { Icon, type IconName, QrMatrixGraphic } from "../design/icons";
import { enter, feedback, pressed } from "../design/motion";
import type { AccountQuotaView, AccountRole, AccountView, ThinkingLevelConfig, WebSearchMode } from "../protocol/types";

const sections = [
  ["appearance", "通用", "settings"],
  ["models", "模型中心", "cpu"],
  ["browser", "浏览器", "globe"],
  ["mcp", "连接器", "plug"],
  ["computer", "电脑使用", "laptop"],
  ["files", "文件系统访问权限", "doc"],
  ["dictation", "语音输入", "mic"],
  ["wallet", "钱包", "briefcase"],
  ["vault", "安全存储", "shield"],
  ["sandbox", "权限", "shield"],
  ["channels", "消息渠道", "chat"],
  ["remote", "设备", "smartphone"],
  ["data", "数据控制", "archive"],
  ["help", "帮助与支持", "bulb"],
  ["schedules", "日程计划", "calendar"],
  ["memory", "透明记忆", "brain"],
  ["triage", "事件路由策略", "sliders"],
  ["usage", "用量与账单", "table"],
  ["admin", "账号管理", "people"],
] as const;
type Section = (typeof sections)[number][0] | "language";
type PaneProps = { store: OkaStore };
type SettingsProps = PaneProps & {
  initialSection?: "appearance" | "models" | "channels" | "remote";
  onClose: () => void;
  onProfile?: () => void;
  onSchedules?: () => void;
};

const themes = [["system", "跟随系统"], ["light", "浅色"], ["dark", "深色"]] as const;
const sizes = [["0.9", "紧凑"], ["system", "默认"], ["1.1", "大"], ["1.2", "超大"]] as const;
type Scheme = (typeof themes)[number][0];
type Scale = (typeof sizes)[number][0];
const themeChoice = signal<Scheme>("system");
const textScale = signal<Scale>("system");

function formatQuotaSummary(quota?: AccountQuotaView | null): string {
  if (!quota) return "未分配额度信息";
  if (quota.unlimited) return `无限额度 · 已用 ${quota.tokenUsed} Token`;
  return `剩余 ${quota.tokenRemaining ?? 0} / 总额 ${quota.tokenLimit ?? 0}（已用 ${quota.tokenUsed}）`;
}

function roleLabel(role?: AccountRole | null): string {
  if (role === "owner") return "所有者 (owner)";
  if (role === "admin") return "管理员 (admin)";
  if (role === "user") return "普通用户 (user)";
  return "本地";
}

function appearance(theme: Scheme, scale: Scale) {
  themeChoice.set(theme);
  textScale.set(scale);
  setColorScheme(theme);
  setFontScale(scale === "system" ? "system" : Number(scale));
}

export async function restoreAppearance() {
  try {
    const [theme, size] = await Promise.all([Storage.getItem("oka.theme"), Storage.getItem("oka.fontScale")]);
    appearance(
      themes.find(([id]) => id === theme)?.[0] ?? "system",
      sizes.find(([id]) => id === size)?.[0] ?? "system",
    );
  } catch {
    // Storage may be blocked in private browsing. The running app can still use its theme.
  }
}

function Group(props: { children: JSX.Element }) {
  return <View class="rounded-2xl bg-[#ededee] px-[18px] py-1 dark:bg-muted">{props.children}</View>;
}

function Row(props: { label: string; detail?: string; icon?: IconName; children?: JSX.Element }) {
  return (
    <View class="min-h-[52px] flex-row items-center gap-3 py-3">
      {props.icon ? <Icon name={props.icon} color={ink()} size={19} /> : null}
      <View class="flex-1 gap-1">
        <Text class="text-[15px] font-medium leading-5 text-foreground">{props.label}</Text>
        {props.detail ? <Text class="text-[13px] leading-[18px] text-muted-foreground">{props.detail}</Text> : null}
      </View>
      {props.children}
    </View>
  );
}

function Value(props: { label: string; value: string }) {
  return (
    <Row label={props.label}>
      <Text class="max-w-[58%] text-right text-sm text-muted-foreground">{props.value}</Text>
    </Row>
  );
}

function Toggle(props: {
  label: string; checked: boolean; detail?: string; onChange: (next: boolean) => Promise<boolean>;
}) {
  const busy = signal(false);
  const toggle = async (next: boolean) => {
    if (busy()) return;
    busy.set(true);
    try {
      await props.onChange(next);
    } finally {
      busy.set(false);
    }
  };
  return (
    <Row label={props.label} detail={props.detail}>
      <Switch accessibilityLabel={"切换 " + props.label} checked={props.checked} disabled={busy()}
        onChange={(e) => void toggle(e.checked)}
        trackClass="w-11 rounded-full bg-[#bbbcc0] p-[3px] checked:bg-primary dark:bg-[#59595e] dark:checked:bg-primary"
        trackStyle={feedback()} thumbStyle={{ ...feedback(), transitionProperty: "translate" }}
        thumbClass="size-5 rounded-full bg-white shadow-sm checked:translate-x-[18px]" />
    </Row>
  );
}

function Options<T extends string>(props: {
  label: string; value: T; choices: readonly (readonly [T, string])[]; change: (choice: T) => void;
}) {
  return (
    <Row label={props.label}>
      <Menu presentation="popover" align="end" offset={5}
        popupClass="min-w-[158px] rounded-2xl border border-border bg-card p-1.5 shadow-lg"
        popupStyle={{ ...feedback(), transitionProperty: "all", transformOrigin: "top right" }}
        popupStartingClass={reduceMotion() ? "" : "opacity-0 scale-95 -translate-y-1"}
        popupEndingClass={reduceMotion() ? "" : "opacity-0 scale-95 -translate-y-1"}
        trigger={
          <View accessibilityLabel={"选择" + props.label} style={feedback()} activeStyle={pressed()}
            class="h-8 flex-row items-center gap-2 rounded-full bg-card px-3 hover:opacity-75">
            <Text class="text-sm text-foreground">{props.choices.find(([id]) => id === props.value)?.[1] ?? props.value}</Text>
            <Icon name="chevronDown" size={15} color={secondary()} />
          </View>
        }>
        {props.choices.map(([id, label]) => (
          <MenuItem checked={props.value === id} onSelect={() => props.change(id)} style={feedback()} activeStyle={pressed()}
            class="h-10 flex-row items-center justify-between gap-4 rounded-xl px-3 hover:bg-muted focus:bg-muted">
            <Text class="text-sm text-foreground">{label}</Text>
            {props.value === id ? <Icon name="check" size={16} color={ink()} /> : null}
          </MenuItem>
        ))}
      </Menu>
    </Row>
  );
}

function UsageMeter(props: { label: string; caption: string; ratio: number }) {
  const motion = createMotion({ enter: { keyframes: { scaleX: [0, 1] }, duration: 360, easing: [0.15, 1, 0.4, 1] } });
  return (
    <View>
      <View class="flex-row items-center justify-between">
        <Text class="text-sm font-semibold leading-5 text-foreground">{props.label}</Text>
        <Text class="text-sm leading-5 text-muted-foreground">{props.ratio + "%"}</Text>
      </View>
      <Text class="text-xs leading-[17px] text-muted-foreground">{props.caption}</Text>
      <View class="mt-2 h-1.5 overflow-hidden rounded-full bg-black/10 dark:bg-white/15">
        <View class="h-1.5 rounded-full bg-primary"
          style={{ width: `${props.ratio}%`, transformOrigin: "left center", ...motion.style }} />
      </View>
    </View>
  );
}

function General(props: PaneProps & { onProfile?: () => void; onClose: () => void; show: (id: Section) => void }) {
  const { store } = props;
  const save = (key: string, value: string) => {
    void Storage.setItem(key, value).catch(() => store.showToast("偏好设置未能保存到设备"));
  };
  const usage = () => store.usage();
  const cached = () => Math.round(Math.min(1, usage().totalCacheReadTokens / Math.max(1, usage().totalInputTokens)) * 100);
  const output = () => Math.round(usage().totalOutputTokens / Math.max(1, usage().totalInputTokens + usage().totalOutputTokens) * 100);
  const showAccountCard = () => store.authMode() !== null || !store.bootstrap().isMock;
  return (
    <View class="gap-6">
      {showAccountCard() ? (
        <View testID="settings-account-card" class="rounded-2xl bg-[#ededee] px-[18px] py-3 dark:bg-muted">
          {store.authMode() === "account" ? (
            <View class="gap-2">
              <View class="flex-row items-center justify-between gap-3">
                <View class="flex-1 gap-0.5">
                  <Text class="text-[15px] font-semibold text-foreground">
                    {(store.accountUsername() || "已登录账号") + " · " + roleLabel(store.accountRole())}
                  </Text>
                  <Text class="text-xs text-muted-foreground">
                    {store.accountQuota() ? formatQuotaSummary(store.accountQuota()) : "已连接托管账号"}
                  </Text>
                </View>
                {!store.isEmbedSession() ? (
                  <Pill
                    label="退出登录"
                    onPress={() => {
                      props.onClose();
                      void store.logout();
                    }}
                  />
                ) : null}
              </View>
            </View>
          ) : (
            <View class="flex-row items-center justify-between gap-3">
              <View class="flex-1 gap-0.5">
                <Text class="text-[15px] font-semibold text-foreground">
                  {!store.connected() && !store.bootstrap().isMock ? "本机直连 BYOK 模式" : "离线 BYOK 模式"}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {store.activeModelSummary()
                    ? `当前模型：${store.activeModelSummary()!.modelId}`
                    : store.connected()
                      ? "已连接本地 BYOK 服务 · 未配置模型"
                      : !store.bootstrap().isMock
                        ? "纯本机直连运行 · 尚未配置模型"
                        : "纯本机运行，未使用云端账号"}
                </Text>
              </View>
              <View class="flex-row items-center gap-1.5">
                <Pill label="管理模型" onPress={() => props.show("models")} />
                <Pill
                  label="登录账号"
                  primary
                  onPress={() => {
                    props.onClose();
                    store.openAuthGate();
                  }}
                />
              </View>
            </View>
          )}
        </View>
      ) : null}
      {props.onProfile ? (
        <View role="button" accessibilityLabel="助手资料" onPress={props.onProfile}
          class="h-14 flex-row items-center gap-3 rounded-2xl bg-[#ededee] px-6 hover:opacity-80 dark:bg-muted"
          style={feedback()} activeStyle={pressed()}>
          <Icon name="chat" size={19} color={ink()} />
          <Text class="flex-1 text-sm text-foreground">助手资料</Text>
          <Icon name="chevronRight" size={15} color={secondary()} />
        </View>
      ) : null}
      <View role="button" accessibilityLabel="查看浏览器插件" onPress={() => props.show("browser")}
        class="h-[60px] flex-row items-center gap-3.5 rounded-2xl bg-[#ededee] px-6 hover:opacity-80 dark:bg-muted"
        style={feedback()} activeStyle={pressed()}>
        <Icon name="globe" size={19} color={ink()} />
        <Text class="flex-1 text-sm text-foreground">oka 浏览器插件</Text>
        <Icon name="external" size={13} color={secondary()} />
      </View>
      <View role="button" accessibilityLabel="查看设备" onPress={() => props.show("remote")}
        class="h-[66px] flex-row items-center gap-3 rounded-2xl bg-[#ededee] px-6 hover:opacity-80 dark:bg-muted"
        style={feedback()} activeStyle={pressed()}>
        <Icon name="connect" size={19} color={secondary()} />
        <View class="flex-1">
          <Text class="text-sm leading-5 text-foreground">oka 设备</Text>
          <Text class="text-xs leading-[18px] text-muted-foreground">设备配对、在线状态</Text>
        </View>
        <Icon name="external" size={13} color={secondary()} />
      </View>
      <View class="gap-2">
        <Text class="text-sm font-semibold leading-[18px] text-muted-foreground">使用情况</Text>
        <View role="button" accessibilityLabel="查看用量" class="rounded-2xl bg-[#ededee] px-[18px] pt-[18px] dark:bg-muted"
          onPress={() => props.show("usage")} style={feedback()} activeStyle={pressed()}>
          <UsageMeter label="输入缓存命中率" ratio={cached()}
            caption={"已缓存 " + usage().totalCacheReadTokens + " 个词元"} />
          <View class="h-6" />
          <UsageMeter label="输出占总用量" ratio={output()}
            caption={"已输出 " + usage().totalOutputTokens + " 个词元"} />
          <View class="mt-4 h-[48px] justify-center border-t border-border">
            <Text class="text-sm font-medium text-[#0564c9] dark:text-[#73aeff]">查看用量与账单</Text>
          </View>
        </View>
      </View>
      <View role="button" onPress={() => props.show("language")} style={feedback()} activeStyle={pressed()}
        class="h-14 flex-row items-center justify-between rounded-2xl bg-[#ededee] px-[18px] hover:opacity-80 dark:bg-muted">
        <Text class="text-sm font-medium text-foreground">语言</Text>
        <Icon name="chevronRight" size={15} color={secondary()} />
      </View>
      <View class="gap-2">
        <Text class="text-sm font-semibold leading-[18px] text-muted-foreground">外观</Text>
        <Group>
          <Options label="主题外观" choices={themes} value={themeChoice()} change={(value) => {
            appearance(value, textScale());
            save("oka.theme", value);
          }} />
          <Options label="字体大小" choices={sizes} value={textScale()} change={(value) => {
            appearance(themeChoice(), value);
            save("oka.fontScale", value);
          }} />
        </Group>
      </View>
    </View>
  );
}

function Help(props: PaneProps) {
  const { store } = props;
  const refreshing = signal(false);
  const editingUrl = signal(false);
  const urlDraft = signal(store.baseUrl());
  const isDirectByok = () => !store.connected() && !store.bootstrap().isMock && store.authMode() === "byok";
  const reconnect = async () => {
    if (refreshing()) return;
    refreshing.set(true);
    try {
      await store.connect();
      store.showToast(
        store.connected()
          ? "已重新连接"
          : isDirectByok()
            ? "未检测到本地服务，当前为本机直连 BYOK 模式"
            : "没有找到服务，当前使用离线数据",
      );
    } finally {
      refreshing.set(false);
    }
  };
  const saveUrl = async () => {
    const ok = await store.setServerUrl(urlDraft());
    if (!ok) return store.showToast("请输入有效的服务地址（http:// 或 https://）");
    editingUrl.set(false);
    await reconnect();
  };
  return (
    <View class="gap-6">
      <Group>
        <Row
          label={"oka " + store.bootstrap().version}
          detail={store.connected() ? "已连接服务" : isDirectByok() ? "本机直连 BYOK 模式" : "离线模式"}
        >
          <Pill label={refreshing() ? "连接中…" : "重新连接"} primary onPress={() => void reconnect()} />
        </Row>
        <Row label="本机服务" detail={store.baseUrl()}>
          <Pill label={editingUrl() ? "取消" : "更改地址"} onPress={() => {
            urlDraft.set(store.baseUrl());
            editingUrl.update((v) => !v);
          }} />
        </Row>
        {editingUrl() ? (
          <View class="flex-row items-center gap-2 pb-3">
            <Input
              testID="help-server-url"
              accessibilityLabel="服务地址"
              value={urlDraft()}
              onChange={(e) => urlDraft.set(e.value)}
              onSubmit={() => void saveUrl()}
              placeholder="http://127.0.0.1:7788"
              class="h-10 flex-1 rounded-xl bg-card px-3 text-sm text-foreground"
            />
            <Pill label="保存并重连" primary onPress={() => void saveUrl()} />
          </View>
        ) : null}
      </Group>
      <Group>
        <Value label="搜索聊天和文件" value="Ctrl + K" />
        <Value label="新建旁聊" value="Ctrl + Shift + O" />
        <Value label="键盘快捷键" value="Ctrl + /" />
      </Group>
      <Group>
        <Row label="如何继续追踪已完成的目标？" detail="在目标页右上角选择“已完成的目标”，再点一下目标前的蓝色勾选框。"/>
        <Row label="找不到生成的文档？" detail="前往资源库，在文档中按文件名搜索。"/>
      </Group>
    </View>
  );
}

const thinkingChoices: readonly (readonly [ThinkingLevelConfig, string])[] = [
  ["off", "关闭"],
  ["minimal", "极低"],
  ["low", "低"],
  ["medium", "中"],
  ["high", "高（默认）"],
  ["max", "极高"],
];

const webSearchChoices: readonly (readonly [WebSearchMode, string])[] = [
  ["auto", "自动（默认）"],
  ["native", "原生搜索"],
  ["tools_api", "工具接口"],
  ["off", "关闭"],
];

function ModelsCenter(props: PaneProps) {
  const { store } = props;
  const locked = () => store.isModelConfigLocked();
  const canManageModels = () => !locked() && (store.connected() || store.authMode() === "byok" || store.releaseBuild);
  const isDirectByok = () => !store.connected() && !store.bootstrap().isMock && store.authMode() === "byok";
  const quota = () => store.accountQuota();
  const routing = () => store.routing();
  const testingId = signal<string | null>(null);

  const test = async (id: string) => {
    if (testingId()) return;
    testingId.set(id);
    try {
      const res = await store.testProvider(id);
      if (res.ok) store.showToast(`测试成功 (${res.latencyMs ?? 0}ms)`);
      else store.showToast(`测试失败：${res.message || res.error || "连接异常"}`);
    } finally {
      testingId.set(null);
    }
  };

  const setPrimary = async (providerId: string, modelId: string) => {
    const cur = routing();
    const res = await store.updateRouting({
      primary: { providerId, modelId },
      planner: { providerId, modelId },
      executor: cur?.executor ?? null,
      thinkingLevel: cur?.thinkingLevel ?? "high",
      webSearch: cur?.webSearch ?? "auto",
    });
    if (res.ok) store.showToast(`已切换主模型为 ${modelId}`);
    else store.showToast(res.error);
  };

  const setExecutor = async (value: string) => {
    const cur = routing();
    if (!cur?.primary) return;
    const executor = value === "__same__"
      ? null
      : (() => {
          const idx = value.indexOf("::");
          if (idx <= 0) return null;
          return { providerId: value.slice(0, idx), modelId: value.slice(idx + 2) };
        })();
    const res = await store.updateRouting({
      primary: cur.primary,
      planner: cur.planner ?? cur.primary,
      executor,
      thinkingLevel: cur.thinkingLevel ?? "high",
      webSearch: cur.webSearch ?? "auto",
    });
    if (res.ok) {
      store.showToast(executor ? `执行模型已设为 ${executor.modelId}` : "执行模型已设为默认与 Planner 相同");
    } else {
      store.showToast(res.error);
    }
  };

  const setThinkingLevel = async (thinkingLevel: ThinkingLevelConfig) => {
    const cur = routing();
    if (!cur?.primary) return;
    const res = await store.updateRouting({
      primary: cur.primary,
      planner: cur.planner ?? cur.primary,
      executor: cur.executor ?? null,
      thinkingLevel,
      webSearch: cur.webSearch ?? "auto",
    });
    if (!res.ok) store.showToast(res.error);
  };

  const setWebSearch = async (webSearch: WebSearchMode) => {
    const cur = routing();
    if (!cur?.primary) return;
    const res = await store.updateRouting({
      primary: cur.primary,
      planner: cur.planner ?? cur.primary,
      executor: cur.executor ?? null,
      thinkingLevel: cur.thinkingLevel ?? "high",
      webSearch,
    });
    if (!res.ok) store.showToast(res.error);
  };

  const executorChoices = (): readonly (readonly [string, string])[] => {
    const base: Array<readonly [string, string]> = [["__same__", "默认与 Planner 相同"]];
    for (const item of store.allSelectableModels()) {
      base.push([`${item.providerId}::${item.modelId}`, `${item.providerId} / ${item.label || item.modelId}`]);
    }
    return base;
  };

  return (
    <View class="gap-5">
      {locked() ? (
        <View testID="models-locked-banner" class="gap-2 rounded-2xl border border-border bg-[#ededee] p-4 dark:bg-muted">
          <Text class="text-[15px] font-semibold text-foreground">
            模型由云端管理员统一托管，普通账号不可自行修改
          </Text>
          <Text class="text-xs leading-5 text-muted-foreground">
            如需调整可用模型或 API 密钥，请联系团队管理员。
          </Text>
        </View>
      ) : (
        <View class="flex-row items-center justify-between gap-2">
          <View class="flex-1 gap-0.5">
            {isDirectByok() ? (
              <Text class="text-xs font-semibold text-primary">本机直连 BYOK 模式</Text>
            ) : null}
            <Text class="text-sm text-muted-foreground">
              {isDirectByok()
                ? "密钥仅保存在本机，直接请求模型接口"
                : "配置供应商密钥并设置默认主模型"}
            </Text>
          </View>
          <View
            role="button"
            testID="open-byok-modal"
            accessibilityLabel="添加模型供应商"
            onPress={() => store.openByokModal(null)}
            style={feedback()}
            activeStyle={pressed()}
            class="h-9 flex-row items-center gap-1.5 rounded-full bg-primary px-3.5 hover:opacity-90"
          >
            <Icon name="plus" size={16} color="#ffffff" />
            <Text class="text-sm font-semibold text-white">添加 / 配置模型</Text>
          </View>
        </View>
      )}

      {quota() ? (
        <View testID="account-quota-card" class="rounded-2xl bg-[#ededee] px-[18px] py-1 dark:bg-muted">
          <Row label="账号剩余额度" detail={formatQuotaSummary(quota())}>
            <Text class="text-sm font-semibold text-primary">
              {quota()!.unlimited ? "无限" : String(quota()!.tokenRemaining ?? 0)}
            </Text>
          </Row>
        </View>
      ) : null}

      {routing()?.primary ? (
        <Group>
          <Value
            label="当前主模型"
            value={`${(routing()!.planner ?? routing()!.primary).providerId} / ${(routing()!.planner ?? routing()!.primary).modelId}`}
          />
          {!locked() ? (
            <>
              <Options
                label="执行模型 (Executor)"
                value={
                  routing()!.executor
                    ? `${routing()!.executor!.providerId}::${routing()!.executor!.modelId}`
                    : "__same__"
                }
                choices={executorChoices()}
                change={(val) => void setExecutor(val)}
              />
              <Options
                label="思考强度"
                value={routing()!.thinkingLevel ?? "high"}
                choices={thinkingChoices}
                change={(val) => void setThinkingLevel(val)}
              />
              <Options
                label="联网搜索"
                value={routing()!.webSearch ?? "auto"}
                choices={webSearchChoices}
                change={(val) => void setWebSearch(val)}
              />
            </>
          ) : null}
        </Group>
      ) : null}

      {!locked() && store.allSelectableModels().length > 0 ? (
        <View class="gap-2">
          <Text class="px-1 text-xs font-medium text-muted-foreground">快速切换当前模型</Text>
          <View class="flex-row flex-wrap gap-2">
            {store.allSelectableModels().map((item) => (
              <View
                role="button"
                accessibilityLabel={`切换主模型为 ${item.modelId}`}
                accessibilityState={{ selected: item.isPrimary }}
                onPress={() => {
                  if (!item.isPrimary) void setPrimary(item.providerId, item.modelId);
                }}
                style={feedback()}
                activeStyle={pressed()}
                class={
                  item.isPrimary
                    ? "flex-row items-center gap-1.5 rounded-full bg-foreground px-3 py-1.5"
                    : "flex-row items-center gap-1.5 rounded-full bg-[#ededee] px-3 py-1.5 hover:opacity-80 dark:bg-muted"
                }
              >
                <Text class={item.isPrimary ? "text-xs font-semibold text-background" : "text-xs font-medium text-foreground"}>
                  {item.label || item.modelId}
                </Text>
                {item.isPrimary ? <Icon name="check" size={13} color="#ffffff" /> : null}
              </View>
            ))}
          </View>
        </View>
      ) : !locked() && !store.providers().some((p) => p.id !== "faux" && p.api !== "faux") ? (
        <View class="rounded-2xl border border-dashed border-border bg-card p-4">
          <Text class="text-sm font-medium text-foreground">还没有配置可用模型</Text>
          <Text class="mt-1 text-xs leading-5 text-muted-foreground">
            点击右上角「添加 / 配置模型」，输入 Base URL 与 API Key 后点「探索模型列表」即可一键拉取并多选模型。
          </Text>
        </View>
      ) : null}

      {store.providers().map((provider) => (
        <Group>
          <Row
            label={provider.name}
            detail={`${provider.api}${provider.baseUrl ? " · " + provider.baseUrl : ""} · ${
              !provider.hasKey ? "未配置密钥" : provider.enabled ? "已启用" : "已停用"
            }`}
          >
            {!locked() ? (
              <View class="flex-row items-center gap-1.5">
                <Pill
                  label={testingId() === provider.id ? "测试中…" : "测试"}
                  onPress={() => void test(provider.id)}
                />
                {provider.id !== "faux" ? (
                  <Pill label="编辑" onPress={() => store.openByokModal(provider)} />
                ) : null}
                {provider.id !== "faux" && canManageModels() ? (
                  <View
                    role="button"
                    accessibilityLabel={"删除供应商 " + provider.name}
                    onPress={() => void store.deleteProvider(provider.id)}
                    class="h-8 justify-center rounded-full px-2.5 hover:bg-destructive/15"
                  >
                    <Text class="text-xs font-medium text-destructive">删除</Text>
                  </View>
                ) : null}
              </View>
            ) : null}
          </Row>
          {provider.models.map((model) => {
            const isPrimary =
              routing()?.primary?.providerId === provider.id &&
              routing()?.primary?.modelId === model.id;
            return (
              <Row
                label={model.label || model.id}
                detail={Math.round(model.contextWindow / 1000) + "K 上下文"}
              >
                {isPrimary ? (
                  <Text class="text-xs font-semibold text-primary">主模型</Text>
                ) : canManageModels() ? (
                  <Pill label="设为主模型" onPress={() => void setPrimary(provider.id, model.id)} />
                ) : null}
              </Row>
            );
          })}
        </Group>
      ))}
    </View>
  );
}

function AdminUsers(props: PaneProps) {
  const { store } = props;
  const actorRole = () => store.accountRole();
  const actorId = () => store.authInfo()?.accountId ?? store.bootstrap().accountId ?? null;
  const canPickAdmin = () => actorRole() === "owner";

  const creating = signal(false);
  const newUsername = signal("");
  const newPassword = signal("");
  const newRole = signal<"user" | "admin">("user");
  const newUnlimited = signal(false);
  const newLimit = signal("100000");
  const formError = signal<string | null>(null);
  const busy = signal(false);

  const editingQuotaFor = signal<AccountView | null>(null);
  const quotaUnlimited = signal(false);
  const quotaLimit = signal("100000");

  const resettingPwFor = signal<AccountView | null>(null);
  const resetPwVal = signal("");

  const deletingId = signal<string | null>(null);

  void store.fetchAdminUsers();

  const submitCreate = async () => {
    if (busy()) return;
    formError.set(null);
    const uname = newUsername().trim();
    if (!uname || !newPassword()) {
      formError.set("请填写用户名和初始密码");
      return;
    }
    const parsedLimit = Number(newLimit());
    if (!newUnlimited() && (!Number.isFinite(parsedLimit) || parsedLimit < 0)) {
      formError.set("请输入有效的非负 Token 额度");
      return;
    }
    busy.set(true);
    try {
      const res = await store.createAdminUser({
        username: uname,
        password: newPassword(),
        role: canPickAdmin() ? newRole() : "user",
        unlimited: newUnlimited(),
        tokenLimit: newUnlimited() ? undefined : Math.floor(parsedLimit),
      });
      if (!res.ok) {
        formError.set(res.error);
        return;
      }
      newUsername.set("");
      newPassword.set("");
      newRole.set("user");
      creating.set(false);
      store.showToast(`已创建账号 ${res.user.username}`);
    } finally {
      busy.set(false);
    }
  };

  const saveQuota = async () => {
    const target = editingQuotaFor();
    if (!target || busy()) return;
    const limit = Number(quotaLimit());
    if (!quotaUnlimited() && (!Number.isFinite(limit) || limit < 0)) {
      store.showToast("请输入有效的非负 Token 额度");
      return;
    }
    busy.set(true);
    try {
      const res = await store.updateAdminUser(target.id, {
        unlimited: quotaUnlimited(),
        tokenLimit: quotaUnlimited() ? undefined : Math.floor(limit),
      });
      if (res.ok) {
        editingQuotaFor.set(null);
        store.showToast("额度已更新");
      } else {
        store.showToast(res.error);
      }
    } finally {
      busy.set(false);
    }
  };

  const submitResetPw = async () => {
    const target = resettingPwFor();
    if (!target || busy()) return;
    if (!resetPwVal()) {
      store.showToast("请输入新密码");
      return;
    }
    busy.set(true);
    try {
      const res = await store.resetAdminUserPassword(target.id, resetPwVal());
      if (res.ok) {
        resettingPwFor.set(null);
        resetPwVal.set("");
        store.showToast(`已重置 ${target.username} 的密码`);
      } else {
        store.showToast(res.error);
      }
    } finally {
      busy.set(false);
    }
  };

  return (
    <View testID="admin-users-panel" class="gap-5">
      <View class="flex-row items-center justify-between gap-2">
        <View class="gap-0.5">
          <Text class="text-[15px] font-semibold text-foreground">租户账号与额度管理</Text>
          <Text class="text-xs text-muted-foreground">
            {canPickAdmin() ? "Owner 可管理管理员与普通用户" : "Admin 可管理普通用户账号"}
          </Text>
        </View>
        <View class="flex-row items-center gap-2">
          <RoundButton icon="refresh" label="刷新账号列表" onPress={() => void store.fetchAdminUsers()} />
          <View
            role="button"
            testID="admin-create-user-btn"
            accessibilityLabel="新建账号"
            onPress={() => {
              formError.set(null);
              creating.update((v) => !v);
            }}
            style={feedback()}
            activeStyle={pressed()}
            class="h-9 flex-row items-center gap-1.5 rounded-full bg-primary px-3.5 hover:opacity-90"
          >
            <Icon name={creating() ? "close" : "plus"} size={15} color="#ffffff" />
            <Text class="text-sm font-semibold text-white">{creating() ? "取消" : "新建账号"}</Text>
          </View>
        </View>
      </View>

      {creating() ? (
        <View testID="admin-create-form" class="gap-3 rounded-2xl border border-border bg-card p-4">
          <Text class="text-sm font-semibold text-foreground">创建新账号</Text>
          <Input
            testID="admin-new-username"
            accessibilityLabel="新用户名"
            placeholder="用户名"
            value={newUsername()}
            onChange={(e) => newUsername.set(e.value)}
            class="h-10 rounded-xl bg-muted px-3 text-sm text-foreground"
          />
          <Input
            testID="admin-new-password"
            accessibilityLabel="初始密码"
            placeholder="初始密码"
            masked
            value={newPassword()}
            onChange={(e) => newPassword.set(e.value)}
            class="h-10 rounded-xl bg-muted px-3 text-sm text-foreground"
          />
          <View class="flex-row items-center justify-between">
            <Text class="text-sm text-foreground">角色权限</Text>
            {canPickAdmin() ? (
              <View class="flex-row gap-2">
                {(["user", "admin"] as const).map((r) => (
                  <View
                    role="button"
                    testID={"admin-role-opt-" + r}
                    accessibilityLabel={r === "admin" ? "角色 管理员" : "角色 普通用户"}
                    onPress={() => newRole.set(r)}
                    class={
                      newRole() === r
                        ? "rounded-full bg-foreground px-3 py-1.5"
                        : "rounded-full bg-muted px-3 py-1.5"
                    }
                  >
                    <Text class={newRole() === r ? "text-xs font-semibold text-background" : "text-xs text-foreground"}>
                      {r === "admin" ? "管理员 (admin)" : "普通用户 (user)"}
                    </Text>
                  </View>
                ))}
              </View>
            ) : (
              <Text testID="admin-role-locked" class="rounded-full bg-muted px-3 py-1 text-xs text-muted-foreground">
                普通用户 (user)
              </Text>
            )}
          </View>
          <View class="flex-row items-center justify-between gap-3">
            <View
              role="checkbox"
              testID="admin-new-unlimited"
              accessibilityLabel="无限额度"
              accessibilityState={{ checked: newUnlimited() }}
              onPress={() => newUnlimited.update((v) => !v)}
              class="flex-row items-center gap-2"
            >
              <View
                class={
                  newUnlimited()
                    ? "size-4 items-center justify-center rounded bg-primary"
                    : "size-4 rounded border-2 border-muted-foreground"
                }
              >
                {newUnlimited() ? <Icon name="check" size={12} color="#ffffff" /> : null}
              </View>
              <Text class="text-sm text-foreground">无限额度</Text>
            </View>
            {!newUnlimited() ? (
              <Input
                testID="admin-new-quota-limit"
                accessibilityLabel="Token 额度"
                placeholder="Token 额度"
                value={newLimit()}
                onChange={(e) => newLimit.set(e.value)}
                class="h-9 w-36 rounded-xl bg-muted px-3 text-sm text-foreground"
              />
            ) : null}
          </View>
          {formError() ? <Text class="text-xs text-destructive">{formError()}</Text> : null}
          <Pill label={busy() ? "创建中…" : "确认创建"} primary onPress={() => void submitCreate()} />
        </View>
      ) : null}

      {editingQuotaFor() ? (
        <View class="gap-3 rounded-2xl border border-border bg-card p-4">
          <Text class="text-sm font-semibold text-foreground">
            {"调整额度 · " + editingQuotaFor()!.username}
          </Text>
          <View class="flex-row items-center justify-between gap-3">
            <View
              role="checkbox"
              accessibilityLabel="设为无限额度"
              accessibilityState={{ checked: quotaUnlimited() }}
              onPress={() => quotaUnlimited.update((v) => !v)}
              class="flex-row items-center gap-2"
            >
              <View
                class={
                  quotaUnlimited()
                    ? "size-4 items-center justify-center rounded bg-primary"
                    : "size-4 rounded border-2 border-muted-foreground"
                }
              >
                {quotaUnlimited() ? <Icon name="check" size={12} color="#ffffff" /> : null}
              </View>
              <Text class="text-sm text-foreground">无限额度</Text>
            </View>
            {!quotaUnlimited() ? (
              <Input
                testID="admin-edit-quota-limit"
                accessibilityLabel="新 Token 额度"
                value={quotaLimit()}
                onChange={(e) => quotaLimit.set(e.value)}
                class="h-9 w-36 rounded-xl bg-muted px-3 text-sm text-foreground"
              />
            ) : null}
          </View>
          <View class="flex-row justify-end gap-2">
            <Pill label="取消" onPress={() => editingQuotaFor.set(null)} />
            <Pill label="保存额度" primary onPress={() => void saveQuota()} />
          </View>
        </View>
      ) : null}

      {resettingPwFor() ? (
        <View class="gap-3 rounded-2xl border border-border bg-card p-4">
          <Text class="text-sm font-semibold text-foreground">
            {"重置密码 · " + resettingPwFor()!.username}
          </Text>
          <Input
            testID="admin-reset-pw-input"
            accessibilityLabel="输入新密码"
            masked
            placeholder="输入新密码"
            value={resetPwVal()}
            onChange={(e) => resetPwVal.set(e.value)}
            class="h-10 rounded-xl bg-muted px-3 text-sm text-foreground"
          />
          <View class="flex-row justify-end gap-2">
            <Pill label="取消" onPress={() => { resettingPwFor.set(null); resetPwVal.set(""); }} />
            <Pill label="确认重置" primary onPress={() => void submitResetPw()} />
          </View>
        </View>
      ) : null}

      <Group>
        {store.managedUsers().length ? (
          store.managedUsers().map((u) => {
            const isSelf = actorId() === u.id;
            const canMutate = u.role !== "owner" && !isSelf && (actorRole() === "owner" || u.role === "user");
            return (
              <View testID={"admin-user-" + u.id} class="border-b border-border/50 py-3 last:border-b-0">
                <View class="flex-row items-center justify-between gap-2">
                  <View class="flex-1 gap-0.5">
                    <View class="flex-row items-center gap-2">
                      <Text class="text-[15px] font-semibold text-foreground">{u.username}</Text>
                      <Text class="rounded-full bg-card px-2 py-0.5 text-[11px] font-medium text-foreground">
                        {u.role}
                      </Text>
                      <Text class={u.enabled ? "text-[11px] text-[#018319] dark:text-[#69d888]" : "text-[11px] text-destructive"}>
                        {u.enabled ? "已启用" : "已禁用"}
                      </Text>
                      {isSelf ? <Text class="text-[11px] text-muted-foreground">（当前账号）</Text> : null}
                    </View>
                    <Text class="text-xs text-muted-foreground">{formatQuotaSummary(u.quota)}</Text>
                  </View>
                  {canMutate ? (
                    <View class="flex-row flex-wrap items-center gap-1.5">
                      <Pill
                        label={u.enabled ? "禁用" : "启用"}
                        onPress={() => void store.updateAdminUser(u.id, { enabled: !u.enabled })}
                      />
                      {canPickAdmin() ? (
                        <Pill
                          label={u.role === "admin" ? "降为 user" : "升为 admin"}
                          onPress={() =>
                            void store.updateAdminUser(u.id, {
                              role: u.role === "admin" ? "user" : "admin",
                            })
                          }
                        />
                      ) : null}
                      <Pill
                        label="额度"
                        onPress={() => {
                          editingQuotaFor.set(u);
                          quotaUnlimited.set(u.quota.unlimited);
                          quotaLimit.set(String(u.quota.tokenLimit ?? 100000));
                        }}
                      />
                      <Pill
                        label="改密"
                        onPress={() => {
                          resettingPwFor.set(u);
                          resetPwVal.set("");
                        }}
                      />
                      {deletingId() === u.id ? (
                        <View class="flex-row items-center gap-1">
                          <Pill
                            label="确认删"
                            onPress={() => {
                              deletingId.set(null);
                              void store.deleteAdminUser(u.id);
                            }}
                          />
                          <Pill label="取消" onPress={() => deletingId.set(null)} />
                        </View>
                      ) : (
                        <View
                          role="button"
                          accessibilityLabel={"删除账号 " + u.username}
                          onPress={() => deletingId.set(u.id)}
                          class="h-8 justify-center rounded-full px-2.5 hover:bg-destructive/15"
                        >
                          <Text class="text-xs font-medium text-destructive">删除</Text>
                        </View>
                      )}
                    </View>
                  ) : null}
                </View>
              </View>
            );
          })
        ) : (
          <Row label="暂无托管账号" detail="点击右上角「新建账号」添加团队成员" />
        )}
      </Group>
    </View>
  );
}

const sessionDrafts = new WeakMap<OkaStore, Map<string, string>>();

function Memory(props: PaneProps) {
  const { store } = props;
  const path = signal(store.memoryDocs()[0]?.path ?? "");
  const drafts = sessionDrafts.get(store) ?? new Map<string, string>();
  sessionDrafts.set(store, drafts);
  const cacheKey = (name: string) => JSON.stringify([store.connected() ? store.baseUrl() : null, name]);
  const text = signal("");
  const busy = signal(false);
  const loading = signal(false);
  const memoryStatus = signal("");
  const load = async (name: string) => {
    if (!name || busy()) return;
    path.set(name);
    memoryStatus.set(drafts.has(cacheKey(name)) ? "尚未保存" : "");
    loading.set(true);
    const body = drafts.get(cacheKey(name)) ?? await store.readMemoryDoc(name);
    if (path() !== name) return;
    text.set(body);
    loading.set(false);
  };
  const save = async () => {
    if (!path() || loading() || busy()) return;
    busy.set(true);
    try {
      if (await store.saveMemoryDoc(path(), text())) {
        drafts.delete(cacheKey(path()));
        memoryStatus.set("已保存");
      } else memoryStatus.set("保存失败，请重试");
    } finally {
      busy.set(false);
    }
  };
  const reflect = async () => {
    if (busy() || loading()) return;
    busy.set(true);
    try {
      await store.reflectMemory();
    } finally {
      busy.set(false);
    }
    await load(path());
  };
  void load(path());
  return (
    <View class="gap-6">
      <Group>
        <Row label="长期记忆" detail="查看或编辑助手保留的偏好和工作规则。">
          <View role="button" onPress={() => void reflect()} style={feedback()} activeStyle={pressed()} class="rounded-full bg-card px-3 py-2 hover:opacity-75">
            <Text class="text-sm text-foreground">立即反思</Text>
          </View>
        </Row>
      </Group>
      <View class="gap-3">
        <View class="flex-row flex-wrap gap-2">
          {store.memoryDocs().map((doc) => (
            <View role="button" accessibilityLabel={doc.path} onPress={() => void load(doc.path)} style={feedback()} activeStyle={pressed()}
              class={path() === doc.path ? "rounded-full bg-foreground px-3 py-2" : "rounded-full bg-muted px-3 py-2 hover:opacity-75"}>
              <Text class={path() === doc.path ? "text-xs font-medium text-background" : "text-xs text-foreground"}>
                {doc.path + " · v" + doc.revision}
              </Text>
            </View>
          ))}
        </View>
        <Input multiline accessibilityLabel="记忆内容" testID="memory-content"
          readonly={busy() || loading()} value={loading() ? "" : text()} placeholder={loading() ? "读取中…" : "写下要记住的内容"}
          class="h-[208px] rounded-2xl bg-muted p-4 text-sm leading-[22px] text-foreground"
          onChange={(e) => {
            text.set(e.value);
            drafts.set(cacheKey(path()), e.value);
            memoryStatus.set("尚未保存");
          }} />
        <View class="flex-row items-center justify-between">
          <Text class="text-[13px] text-muted-foreground">{memoryStatus() || text().length + " 字"}</Text>
          <Pill label="保存并打快照" primary onPress={() => void save()} />
        </View>
      </View>
    </View>
  );
}

function Devices(props: PaneProps) {
  const { store } = props;
  const now = signal(Date.now());
  const timer = setInterval(() => now.set(Date.now()), 1000);
  cleanup(() => clearInterval(timer));
  const seconds = () => Math.max(0, Math.floor(((store.pairing()?.expiresAt ?? 0) - now()) / 1000));
  const copy = () => {
    if (!seconds() || !store.pairing()) return;
    void Clipboard.writeText(store.pairing()!.manualCode)
      .then((result) => store.showToast(result === "failed" ? "无法写入剪贴板" : "已复制配对码"))
      .catch(() => store.showToast("无法写入剪贴板"));
  };
  return (
    <View class="gap-6">
      <Group>
        <Value label="在线设备" value={String(store.remote().onlineDevices)} />
        <Value label="中继" value={store.remote().relayConnected ? "已连接" : "未连接"} />
      </Group>
      <View class="gap-3 rounded-2xl bg-muted p-4">
        <Text class="text-[15px] font-semibold text-foreground">设备配对</Text>
        <Text class="text-[13px] leading-5 text-muted-foreground">
          {store.bootstrap().isMock ? "当前为模拟配对，仅供预览，无法连接真实设备。" : "请在另一台设备上输入配对码。"}
        </Text>
        <View class="self-start">
          <Pill primary label={store.pairing() ? "重新生成配对码" : "在其他设备上使用"} onPress={() => void store.createPairing()} />
        </View>
        {store.pairing() ? seconds() ? (
          <View class="flex-row flex-wrap items-center gap-3" style={enter("badge")}>
            {store.bootstrap().isMock ? <QrMatrixGraphic size={76} seed={store.pairing()!.qrUri} /> : null}
            <View class="min-w-[172px] flex-1 gap-1.5">
              <Text class="text-sm font-medium text-foreground">{"手动配对码：" + store.pairing()!.manualCode}</Text>
              <Text class="text-[13px] text-muted-foreground">{seconds() + " 秒后失效"}</Text>
              <View role="button" onPress={copy} class="self-start py-1">
                <Text class="text-sm text-[#0564c9] dark:text-[#73aeff]">复制配对码</Text>
              </View>
            </View>
          </View>
        ) : <Text class="text-sm text-muted-foreground">配对码已失效，请重新生成。</Text> : null}
      </View>
    </View>
  );
}

const examples = {
  browser: ["浏览器插件", "网页摘要", "页面内容", "仅标题", "已加入示例页面摘要", "已跳过示例页面"],
  files: ["预览文件访问", "允许的文件类型", "文档", "图片", "可预览对应示例文件", "无法打开示例文件"],
  dictation: ["语音输入预览", "输入语言", "普通话", "英语", "今天下午三点提醒我", "语音输入已关闭"],
  wallet: ["显示示例钱包", "显示币种", "人民币", "美元", "示例余额 0.00", "余额已隐藏"],
  vault: ["隐藏示例内容", "重新锁定时间", "1 分钟", "5 分钟", "条目  ·  ••••••", "条目  ·  演示文本"],
  data: ["保留示例历史", "保留时间", "7 天", "30 天", "示例历史已保留", "不保留示例历史"],
  language: ["翻译示例消息", "目标语言", "简体中文", "英语", "翻译已启用", "保留原文"],
} as const;

function ExampleSettings(props: PaneProps & { page: keyof typeof examples }) {
  const data = () => examples[props.page];
  type Choice = { enabled: boolean; alternate: boolean };
  const choices = signal<Partial<Record<keyof typeof examples, Choice>>>({});
  const key = "oka.settings.previews";
  let edited = false;
  void Storage.getItem(key).then((raw) => {
    if (raw && !edited) choices.set(JSON.parse(raw) ?? {});
  }).catch(() => props.store.showToast("无法读取模拟偏好"));
  const current = () => choices()[props.page] ?? {
    enabled: props.page === "vault", alternate: false,
  };
  const update = async (change: Partial<Choice>) => {
    edited = true;
    choices.set({ ...choices(), [props.page]: { ...current(), ...change } });
    try {
      await Storage.setItem(key, JSON.stringify(choices()));
      return true;
    } catch {
      props.store.showToast("模拟偏好未能保存");
      return false;
    }
  };
  const sample = () => {
    if (!current().enabled) return data()[5];
    if (props.page === "language") return current().alternate ? "Good morning" : "早上好";
    if (props.page === "dictation" && current().alternate) return "Remind me at 3 this afternoon.";
    return data()[4];
  };
  return (
    <View class="gap-6">
      <Group>
        {props.page === "language" ? <Value label="界面语言" value="简体中文" /> : null}
        <Toggle label={data()[0]} checked={current().enabled} onChange={(enabled) => update({ enabled })} />
        <Options label={data()[1]} value={current().alternate ? "b" : "a"}
          choices={[["a", data()[2]], ["b", data()[3]]]} change={(id) => void update({ alternate: id === "b" })} />
      </Group>
      <Group>
        <Row label="模拟预览" detail="仅在本页演示。偏好保存在本机，不会更改系统权限或连接外部服务。" />
        <View class="mb-3 flex-row items-center gap-3 rounded-xl bg-card p-4">
          <View class="flex-1 gap-1">
            <Text class="text-[15px] text-foreground">{sample()}</Text>
            <Text class="text-[13px] text-muted-foreground">{data()[1] + " · " + data()[current().alternate ? 3 : 2]}</Text>
          </View>
        </View>
      </Group>
    </View>
  );
}

export function SettingsView(props: SettingsProps) {
  const { store } = props;
  const section = signal<Section>(props.initialSection ?? "appearance");
  const wide = signal(windowSize().width >= 680);
  const navOpen = signal(false);
  const pane = createMotion();
  let content: ScrollRef | undefined;
  const show = (id: Section) => {
    if (id === "schedules" && props.onSchedules) {
      props.onSchedules();
      return;
    }
    if (wide() || !navOpen()) content?.scrollTo({ y: 0, animated: false });
    section.set(id);
    navOpen.set(false);
    void pane.play({
      keyframes: { opacity: [0.4, 1], translateY: [4, 0] }, duration: 175, easing: [0.15, 1, 0.4, 1],
    });
  };
  const visibleSections = () =>
    sections.filter(([id]) => {
      if (id === "schedules" && !props.onSchedules) return false;
      if (id === "admin" && !store.isAdminPanelVisible()) return false;
      return true;
    });
  const heading = () => sections.find(([id]) => id === section())?.[1] ?? "语言";
  const security = () => store.sandbox();
  const policy = () => store.triage();
  const supported = (value: boolean) => value ? "可用" : "未启用";
  return (
    <View class="flex-1 flex-row bg-background" onLayout={(e) => wide.set(e.bounds.size.width >= 660)}>
      {wide() || navOpen() ? (
        <View class={wide() ? "w-[224px] border-r border-border" : "flex-1"}>
          <View class="h-[60px] flex-row items-center justify-between px-6">
            <Text class="text-[18px] font-semibold text-foreground">设置</Text>
            {!wide() ? <RoundButton label="关闭设置" icon="close" size={28} glyph={15} elevated onPress={props.onClose} /> : null}
          </View>
          <Scroll testID="settings-nav" class="flex-1" contentClass="gap-1 px-4 pb-2">
            {visibleSections().map(([id, label, icon]) => (
              <View role="button" accessibilityLabel={label} onPress={() => show(id)}
                style={feedback()} activeStyle={pressed()}
                class={id === section() || (id === "appearance" && section() === "language")
                  ? "h-8 flex-row items-center gap-3 rounded-xl bg-[#ededee] px-2.5 dark:bg-muted"
                  : "h-8 flex-row items-center gap-3 rounded-xl px-2.5 hover:bg-muted"}>
                <Icon name={icon} size={16} color={ink()} />
                <Text class="flex-1 text-sm text-foreground" style={{ numberOfLines: 1 }}>{label}</Text>
              </View>
            ))}
          </Scroll>
          <View role="button" accessibilityLabel="退出设置" onPress={props.onClose} style={feedback()} activeStyle={pressed()}
            class="mx-4 mb-4 h-8 flex-row items-center gap-3 rounded-xl px-2.5 hover:bg-muted">
            <Icon name="external" size={16} color={ink()} />
            <Text class="text-sm text-foreground">退出</Text>
          </View>
        </View>
      ) : null}
      {wide() || !navOpen() ? (
        <View class="flex-1">
          <View class="h-[60px] flex-row items-center gap-2 pr-4" style={{ paddingLeft: wide() ? 24 : 12 }}>
            {section() === "language" ? <RoundButton label="返回通用" icon="chevronLeft" onPress={() => show("appearance")} /> :
              !wide() ? <RoundButton label="设置目录" icon="chevronLeft" onPress={() => navOpen.set(true)} /> : null}
            <Text class="flex-1 text-[18px] font-semibold text-foreground">{heading()}</Text>
            <RoundButton label="关闭设置" icon="close" size={28} glyph={15} elevated onPress={props.onClose} />
          </View>
          <Scroll testID="settings-content" ref={(view) => { content = view; }} class="flex-1" style={pane.style} contentClass="gap-6 pb-6"
            contentStyle={{ paddingHorizontal: wide() ? 24 : 16 }} keyboardShouldPersistTaps="handled">
            {section() === "appearance" ? <General store={store} show={show} onClose={props.onClose} onProfile={props.onProfile} /> : null}
            {section() in examples ? <ExampleSettings store={store} page={section() as keyof typeof examples} /> : null}
            {section() === "help" ? <Help store={store} /> : null}
            {section() === "memory" ? <Memory store={store} /> : null}
            {section() === "remote" ? <Devices store={store} /> : null}
            {section() === "mcp" ? (
              <View class="gap-6">
                <Group>
                  {store.mcpServers().map((server) => (
                    <Toggle label={server.name} checked={server.enabled} detail={server.description}
                      onChange={() => store.toggleMcp(server.name)} />
                  ))}
                </Group>
                <View class="gap-3">
                  <Text class="text-[15px] font-semibold text-foreground">技能</Text>
                  <Group>
                    {store.skills().map((skill) => (
                      <Toggle label={skill.name} checked={skill.enabled} detail={skill.description}
                        onChange={() => store.toggleSkill(skill.id)} />
                    ))}
                  </Group>
                </View>
              </View>
            ) : null}
            {section() === "computer" ? (
              <View class="gap-6">
                <Group>
                  <Value label="本机操作" value={supported(store.bootstrap().capabilities.localCua)} />
                  <Value label="文件监听" value={supported(store.bootstrap().capabilities.localFsWatcher)} />
                  <Value label="语音转写" value={supported(store.bootstrap().capabilities.speechTranscribeReady)} />
                </Group>
                <Group>
                  <View role="button" onPress={() => show("sandbox")}>
                    <Row label="沙箱与快照" detail="管理联网和文件写入权限。">
                      <Icon name="chevronRight" size={18} color={secondary()} />
                    </Row>
                  </View>
                </Group>
              </View>
            ) : null}
            {section() === "sandbox" ? (
              <Group>
                <Value label="隔离环境" value={security().backend} />
                <Value label="审批策略" value={security().approvalMode === "ask_high_risk" ? "高风险操作前询问" : security().approvalMode} />
                <Toggle label="禁止沙箱联网" checked={security().denyNetwork}
                  onChange={(denyNetwork) => store.updateSandbox({ ...security(), denyNetwork })} />
                <Toggle label="写入前保存快照" detail="文件发生变化时保留上个版本，以便恢复。"
                  checked={security().autoSnapshotBeforeWrite}
                  onChange={(autoSnapshotBeforeWrite) => store.updateSandbox({ ...security(), autoSnapshotBeforeWrite })} />
              </Group>
            ) : null}
            {section() === "triage" ? (
              <Group>
                <Toggle label="忽略助手自己的写入" detail="防止同一个文件反复触发监听。" checked={policy().dropSelfOrigin}
                  onChange={(dropSelfOrigin) => store.updateTriage({ ...policy(), dropSelfOrigin })} />
                <Toggle label="继续原有对话" detail="将同一话题的后续消息放回原来的对话。" checked={policy().threadKeyPassthrough}
                  onChange={(threadKeyPassthrough) => store.updateTriage({ ...policy(), threadKeyPassthrough })} />
                <Options label="重复事件间隔" value={String(policy().dedupeWindowSec)}
                  choices={[["0", "不合并"], ["30", "30 秒"], ["60", "1 分钟"], ["300", "5 分钟"]]}
                  change={(seconds) => void store.updateTriage({ ...policy(), dedupeWindowSec: Number(seconds) })} />
              </Group>
            ) : null}
            {section() === "channels" ? (
              <Group>
                {store.channels().map((channel) => (
                  <Toggle label={channel.name} checked={channel.enabled} onChange={() => store.toggleChannel(channel.id)}
                    detail={(channel.connected ? "已连接" : "未连接") + (channel.emojiAckEnabled ? " · 已启用表情回执" : "")} />
                ))}
              </Group>
            ) : null}
            {section() === "models" ? <ModelsCenter store={store} /> : null}
            {section() === "usage" ? (
              <Group>
                <Value label="输入 Token" value={String(store.usage().totalInputTokens)} />
                <Value label="输出 Token" value={String(store.usage().totalOutputTokens)} />
                <Value label="缓存命中" value={String(store.usage().totalCacheReadTokens)} />
                <Value label="预估费用" value={"$" + store.usage().totalCostUsd.toFixed(2)} />
              </Group>
            ) : null}
            {section() === "admin" && store.isAdminPanelVisible() ? <AdminUsers store={store} /> : null}
          </Scroll>
        </View>
      ) : null}
    </View>
  );
}
