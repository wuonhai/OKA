import {
  computed,
  createMotion,
  type ViewStyle,
  reduceMotion,
  effect,
  keymap,
  Overlay,
  Scroll,
  signal,
  Text,
  View,
  windowSize,
  type InputRef,
  type ViewRef,
} from "nsh";
import { createRailAnimation, RailGlyph } from "../design/RailGlyph";
import { Input, Menu, MenuItem, MenuSeparator } from "nsh/base";
import type { OkaStore } from "../client/okaClient";
import { Icon, type IconName } from "../design/icons";
import { ActionRow, Avatar, ink, RoundButton, secondary } from "../design/controls";
import { DynamicIsland } from "./DynamicIsland";

export type Page = "chat" | "goals" | "library" | "schedules";
export const destinations: { id: Page | "search"; label: string; icon: IconName }[] = [
  { id: "chat", label: "聊天", icon: "chat" },
  { id: "search", label: "搜索", icon: "search" },
  { id: "goals", label: "目标", icon: "goal" },
  { id: "library", label: "资源库", icon: "library" },
];

import { enter, fadeRemoved, feedback, pressed, resizePanes } from "../design/motion";
import type { ChatThread } from "../protocol/types";
import { messageSummary } from "./ChatComposer";

interface RailProps {
  page: Page;
  avatarStyle?: ViewStyle;
  chatVisible: boolean;
  navigate: (id: Page | "search") => void;
  onMenu: () => void;
}

function RailButton(props: {
  label: string;
  icon: IconName;
  selected: boolean;
  compact: boolean;
  onPress: () => void;
}) {
  const over = signal(false);
  const hint = signal(false);
  let anchor: ViewRef | undefined;
  const motion = createRailAnimation();
  const cancel = () => hint.set(false);
  const leave = () => {
    over.set(false);
    cancel();
  };
  const hover = () => {
    if (over()) return;
    over.set(true);
    hint.set(true);
    motion.play();
  };
  const size = () => props.compact ? 38 : 44;
  return (
    <View
      ref={(r) => { anchor = r; }}
      role="button"
      accessibilityLabel={props.label}
      testID={"rail-" + props.icon}
      onMouseEnter={hover}
      onMouseLeave={leave}
      onPress={() => { cancel(); props.onPress(); }}
      class="items-center justify-center rounded-full"
      style={{ width: size(), height: size(), ...feedback() }}
      activeStyle={pressed()}
    >
      <View
        class={over() ? "absolute inset-0 rounded-full bg-[#f2f3f5] dark:bg-[#3b3b40]" :
          "absolute inset-0 rounded-full bg-[#f2f3f5] dark:bg-muted"}
        style={{
          pointerEvents: "none", ...feedback(), transitionDuration: reduceMotion() ? 0 : 155,
          opacity: over() || props.selected ? 1 : 0,
          scale: reduceMotion() ? 1 : over() || props.selected ? 1 : 0.82,
        }}
      />
      <RailGlyph icon={props.icon} size={props.compact ? 23 : 26} time={motion.time} />
      {hint() ? (
        <Overlay anchor={anchor} placement="right" offset={12} margin={6}
          class="h-7 flex-row items-center gap-2 rounded-lg bg-card px-2 shadow-lg" style={{ ...enter("railHint"), pointerEvents: "none" }}>
          <Text class="text-xs font-medium text-foreground">{props.label}</Text>
          {props.icon === "chat" || props.icon === "search" ? (
            <Text class="text-xs text-muted-foreground">{props.icon === "chat" ? "Ctrl+J" : "Ctrl+K"}</Text>
          ) : null}
        </Overlay>
      ) : null}
    </View>
  );
}

export function Rail(props: RailProps) {
  const reveal = enter("dock");
  const small = () => windowSize().height < 570;
  return (
    <View class="z-10 w-[80px] items-center border-r border-border bg-background">
      <View class="absolute top-3" style={props.avatarStyle}>
        {!props.chatVisible ? (
          <View role="button" accessibilityLabel="返回聊天" onPress={() => props.navigate("chat")}
            style={feedback()} activeStyle={pressed()}>
            <Avatar size={small() ? 36 : 48} />
          </View>
        ) : null}
      </View>
      <View class="flex-1 w-full justify-center" style={{ ...reveal, marginVertical: small() ? 54 : 68 }}>
        <Scroll class="w-full" scrollbar={false} style={{ maxHeight: small() ? 172 : 220 }}>
          <View class="items-center py-1" style={{ gap: small() ? 4 : 12 }}>
            {destinations.map((d) => (
              <RailButton label={d.label} icon={d.icon} selected={props.page === d.id}
                compact={small()} onPress={() => props.navigate(d.id)} />
            ))}
          </View>
        </Scroll>
      </View>
      <View class="absolute bottom-3">
        <RailButton label="更多" icon="menu" selected={false} compact={small()} onPress={props.onMenu} />
      </View>
    </View>
  );
}

function threadDate(time: number) {
  const d = new Date(time);
  const age = Date.now() - time;
  if (age < 60000) return "刚刚";
  if (age < 3600000) return Math.floor(age / 60000) + " 分钟前";
  if (d.toDateString() === new Date().toDateString())
    return [d.getHours(), d.getMinutes()].map((n) => String(n).padStart(2, "0")).join(":");
  if (age < 604800000) return "周" + "日一二三四五六"[d.getDay()];
  return d.getMonth() + 1 + "/" + d.getDate();
}

export interface ThreadProps {
  store: OkaStore;
  select: (id: string, messageId?: string) => void;
  create: () => void;
  edit: (id: string, remove: boolean) => void;
  autoFocus?: boolean;
  collapse: () => void;
  pinned: boolean;
  onOpenModels?: () => void;
}

interface ThreadMatch {
  thread: ChatThread;
  messageId?: string;
  detail?: string;
}

function findThreads(store: OkaStore, threads: ChatThread[], query: string) {
  const results: ThreadMatch[] = [];
  for (const thread of threads) {
    if (thread.title.toLowerCase().includes(query)) results.push({ thread });
  }
  for (const thread of threads) {
    const decisions = store.decisionsForThread(thread.id);
    const messages = store.messagesForThread(thread.id);
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      // The shared summary includes table cells but omits the table caption and
      // attachment names when a message also contains text.
      const summary = [
        messageSummary(message, decisions).replace(/\s+/g, " "),
        ...message.blocks.map((b) => (b.type === "table" ? b.title : undefined)),
        ...(message.attachments ?? []).map((file) => file.name),
      ].find((text) => text?.toLowerCase().includes(query));
      if (!summary) continue;
      const at = summary.toLowerCase().indexOf(query);
      const detail = (at > 5 ? "…" : "") + summary.slice(Math.max(0, at - 5), at + query.length + 48);
      results.push({ thread, messageId: message.id, detail });
    }
  }
  return results;
}

export function ThreadRow(props: ThreadProps & { thread: ChatThread }) {
  const over = signal(false);
  const menu = signal<{ x: number; y: number } | null | "anchor">(null);
  const thread = () => props.thread;
  const legacy = () => !!thread().legacyLocal || props.store.isLegacyReadOnlyThread(thread().id);
  let anchor: ViewRef | undefined;
  const visible = () =>
    over() || !!menu() || props.store.activeThreadId() === thread().id || windowSize().width < 860;
  const close = () => {
    fadeRemoved();
    menu.set(null);
  };
  const open = () => menu.set("anchor");
  const rename = (remove: boolean) => {
    close();
    props.edit(thread().id, remove);
  };
  const pos = () => {
    const p = menu();
    return p && p !== "anchor"
      ? { left: Math.min(p.x, windowSize().width - 236), top: Math.min(p.y, windowSize().height - 168) }
      : {};
  };
  return (
    <View
      style={feedback()}
      class={
        props.store.activeThreadId() === thread().id || over() || menu()
          ? "h-9 flex-row items-center rounded-xl bg-[#f3f4f5] dark:bg-muted pl-3"
          : "h-9 flex-row items-center rounded-xl pl-3"
      }
      onMouseEnter={() => over.set(true)}
      onMouseLeave={() => over.set(false)}
      onContextMenu={(e) => menu.set(e.pagePosition)}
    >
      <View
        class="flex-1 flex-row items-center gap-1.5 h-9"
        role="button"
        accessibilityLabel={thread().title}
        activeStyle={pressed()}
        onLongPress={open}
        onPress={() => props.select(thread().id)}
      >
        {thread().pinned ? <Icon name="pin" size={14} color={secondary()} /> : null}
        <Text class="flex-1 text-sm text-foreground" style={{ numberOfLines: 1 }}>
          {thread().title}
        </Text>
        {over() ? <Text class="text-xs text-muted-foreground">{threadDate(thread().updatedAt)}</Text> : null}
      </View>
      <View
        ref={(r) => {
          anchor = r;
        }}
        style={{ ...feedback(), opacity: visible() ? 1 : 0 }}
      >
        <RoundButton label={"管理旁聊 " + thread().title} icon="dotsH" glyph={16} size={32} onPress={open} />
      </View>
      {menu() ? (
        <Overlay
          anchor={menu() === "anchor" ? anchor : undefined}
          placement="bottom"
          align="end"
          margin={8}
          onPressOutside={close}
          onCancel={close}
          class="w-[224px] rounded-[16px] bg-card p-1.5 shadow-xl"
          style={{ ...enter("popup"), ...pos() }}
        >
          {legacy() ? (
            <ActionRow label="删除本机旧存档" icon="trash" danger onPress={() => rename(true)} />
          ) : (
            <View>
              <ActionRow
                label={thread().pinned ? "取消置顶" : "置顶"}
                icon="pin"
                onPress={() => {
                  const t = thread();
                  close();
                  props.store.pinThread(t.id, !t.pinned);
                }}
              />
              <ActionRow label="重命名" icon="newChat" onPress={() => rename(false)} />
              <ActionRow
                label={thread().archived ? "取消归档" : "归档"}
                icon="archive"
                onPress={() => {
                  const t = thread();
                  close();
                  if (!t.archived && props.store.activeThreadId() === t.id) props.select("main");
                  props.store.archiveThread(t.id, !t.archived);
                }}
              />
              <ActionRow label="删除" icon="trash" danger onPress={() => rename(true)} />
            </View>
          )}
        </Overlay>
      ) : null}
    </View>
  );
}

export function Threads(props: ThreadProps) {
  const options = signal(false);
  const archived = signal(false);
  const query = signal("");
  const focused = signal(false);
  let input: InputRef | undefined;
  const reset = () => {
    query.set("");
    input?.blur();
  };
  effect(() => {
    if (focused())
      return keymap.bind(
        "escape",
        () => {
          if (!query() && props.autoFocus) props.collapse();
          else reset();
        },
        { when: "always", overFocused: true },
      );
  });
  let previousThread = "";
  effect(() => {
    const id = props.store.activeThreadId();
    if (previousThread === id) return;
    previousThread = id;
    archived.set(!!props.store.threads().find((t) => t.id === id)?.archived);
  });
  const overMain = signal(false);
  const visible = computed(() =>
    props.store
      .threads()
      .filter((t) => t.id !== "main" && !t.legacyLocal && !!t.archived === archived())
      .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned)),
  );
  const legacyList = computed(() => props.store.legacyThreads());
  const remoteMatches = signal<ThreadMatch[]>([]);
  let searchSeq = 0;
  effect(() => {
    const text = query().trim();
    const seq = ++searchSeq;
    if (!text || archived() || !props.store.connected() || props.store.bootstrap().isMock) {
      remoteMatches.set([]);
      return;
    }
    void props.store.searchWorkspace(text).then((res) => {
      if (seq !== searchSeq) return;
      const known = new Map(props.store.threads().map((t) => [t.id, t]));
      const list: ThreadMatch[] = [];
      for (const hit of res) {
        if (!hit.threadId) continue;
        const thread = known.get(hit.threadId) ?? {
          id: hit.threadId,
          title: hit.title || "云端旁聊",
          updatedAt: hit.updatedAt ?? 0,
        };
        list.push({ thread, messageId: hit.messageId, detail: hit.snippet || hit.title });
      }
      remoteMatches.set(list);
    });
  });
  const matches = computed(() => {
    const text = query().trim().toLowerCase();
    if (!text) return [];
    const threads = archived()
      ? visible()
      : [...props.store.threads().filter((t) => t.id === "main"), ...visible(), ...legacyList()];
    const local = findThreads(props.store, threads, text);
    const seen = new Set(local.map((m) => `${m.thread.id}:${m.messageId ?? ""}`));
    const extra: ThreadMatch[] = [];
    for (const m of remoteMatches()) {
      const key = `${m.thread.id}:${m.messageId ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      extra.push(m);
    }
    return [...local, ...extra];
  });
  const openMatch = (match?: ThreadMatch) => {
    if (!match) return;
    reset();
    props.select(match.thread.id, match.messageId);
  };
  let anchor: ViewRef | undefined;
  const close = () => {
    fadeRemoved();
    options.set(false);
  };
  return (
    <View class="flex-1 gap-3 bg-background p-3">
      <View class="h-9 flex-row items-center gap-1">
        <View
          style={feedback()}
          onPress={() => input?.focus()}
          class={
            focused()
              ? "h-9 flex-1 flex-row items-center gap-2.5 rounded-full border border-[#1682fa] bg-card pl-3 pr-1"
              : "h-9 flex-1 flex-row items-center gap-2.5 rounded-full border border-border bg-card pl-3 pr-1 hover:bg-muted"
          }
        >
          <Icon name="search" color={secondary()} size={17} />
          <Input
            ref={(r) => {
              input = r;
            }}
            autoFocus={props.autoFocus}
            testID="thread-search"
            accessibilityLabel="搜索聊天"
            placeholder="搜索"
            class="h-8 flex-1 text-sm text-foreground"
            value={query()}
            onChange={(e) => query.set(e.value)}
            onFocus={() => focused.set(true)}
            onBlur={() => focused.set(false)}
            onSubmit={() => openMatch(matches()[0])}
          />
          {query() ? (
            <RoundButton
              label="清除聊天搜索"
              icon="close"
              size={26}
              glyph={14}
              muted
              onPress={() => {
                query.set("");
                input?.focus();
              }}
            />
          ) : null}
        </View>
        <View
          ref={(r) => {
            anchor = r;
          }}
        >
          <RoundButton label="聊天选项" icon="dotsH" size={32} onPress={() => options.update((v) => !v)} />
          {options() ? (
            <Overlay
              anchor={anchor}
              placement="bottom"
              align="end"
              margin={8}
              onCancel={close}
              onPressOutside={close}
              style={enter("popup")}
              class="w-[224px] rounded-2xl bg-card p-1.5 shadow-xl"
            >
              <ActionRow
                label="保持显示聊天面板"
                icon={props.pinned ? "check" : "sidebar"}
                onPress={() => {
                  close();
                  props.collapse();
                }}
              />
              <View class="my-1.5 h-[1px] bg-border" />
              <ActionRow
                label={archived() ? "显示旁聊" : "显示已归档的聊天"}
                icon="archive"
                onPress={() => {
                  close();
                  archived.update((v) => !v);
                }}
              />
            </Overlay>
          ) : null}
        </View>
      </View>
      {query().trim() ? (
        <Scroll class="flex-1">
          {matches().map((row) => (
            <View
              role="button"
              accessibilityLabel={row.detail ? "定位消息 " + row.detail : "打开聊天 " + row.thread.title}
              onPress={() => openMatch(row)}
              style={feedback()}
              activeStyle={pressed()}
              class="gap-1 rounded-xl px-3 py-2 hover:bg-muted"
            >
              <Text class="text-sm text-foreground" style={{ numberOfLines: 1 }}>
                {row.thread.title}
              </Text>
              {row.detail ? (
                <Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>
                  {row.detail}
                </Text>
              ) : null}
            </View>
          ))}
          {!matches().length ? (
            <Text class="px-2 py-4 text-center text-sm text-muted-foreground">没有找到匹配的聊天</Text>
          ) : null}
        </Scroll>
      ) : (
        <Scroll class="flex-1">
          {archived() ? (
            <ActionRow label="已归档的聊天" icon="chevronLeft" onPress={() => archived.set(false)} />
          ) : (
            <View>
              <View onMouseEnter={() => overMain.set(true)} onMouseLeave={() => overMain.set(false)}>
                <ActionRow
                  label="主聊天"
                  active={props.store.activeThreadId() === "main"}
                  hint={overMain() ? threadDate(props.store.threads().find(t => t.id === "main")?.updatedAt ?? 0) : undefined}
                  onPress={() => props.select("main")}
                />
              </View>
              <View class="h-9 flex-row items-center justify-between pl-2.5">
                <Text class="text-sm text-muted-foreground">旁聊</Text>
                <RoundButton
                  label="新建旁聊"
                  icon="plus"
                  muted
                  size={32}
                  glyph={16}
                  onPress={() => {
                    resizePanes();
                    props.create();
                  }}
                />
              </View>
            </View>
          )}
          {visible().map((t) => (
            <ThreadRow {...props} thread={t} />
          ))}
          {archived() && !visible().length ? (
            <Text class="p-4 text-sm text-muted-foreground">没有已归档的聊天</Text>
          ) : null}
          {!archived() && legacyList().length ? (
            <View testID="legacy-threads-section" class="mt-4 gap-1 border-t border-border pt-3">
              <Text class="px-2.5 pb-1 text-xs font-medium text-muted-foreground">本机旧存档 (只读)</Text>
              {legacyList().map((t) => (
                <ThreadRow {...props} thread={t} />
              ))}
            </View>
          ) : null}
        </Scroll>
      )}
      {props.store.authMode() !== null || (!!props.store.bootstrap().authMode && !props.store.bootstrap().isMock) ? (
        <SidebarAccountBadge store={props.store} onOpenModels={props.onOpenModels} />
      ) : null}
    </View>
  );
}

function formatShortQuota(limit?: number | null, remaining?: number | null, unlimited?: boolean) {
  if (unlimited) return "无限额度";
  if (remaining == null && limit == null) return "云端托管";
  const val = Math.max(0, remaining ?? limit ?? 0);
  if (val >= 1000000) return `余 ${(val / 1000000).toFixed(1)}M`;
  if (val >= 1000) return `余 ${Math.round(val / 1000)}K`;
  return `余 ${val}`;
}

export function SidebarAccountBadge(props: { store: OkaStore; onOpenModels?: () => void }) {
  const isAccount = () => props.store.authMode() === "account";
  const quota = () => props.store.accountQuota();
  const activeModel = () => props.store.activeModelSummary();
  const selectable = () => props.store.allSelectableModels();
  const statusLabel = () => {
    if (isAccount()) {
      const q = quota();
      return q ? formatShortQuota(q.tokenLimit, q.tokenRemaining, q.unlimited) : "已登录";
    }
    const active = activeModel();
    return active ? active.modelId : "未配置模型 · 点击配置";
  };
  const switchTo = async (providerId: string, modelId: string) => {
    const res = await props.store.updateRouting({
      ...(props.store.routing() ?? {}),
      primary: { providerId, modelId },
      planner: { providerId, modelId },
    });
    if (res.ok) props.store.showToast(`已切换模型为 ${modelId}`);
    else props.store.showToast(res.error);
  };
  return (
    <View testID="sidebar-account-badge" class="mt-1 gap-1.5 rounded-2xl border border-border bg-card px-3 py-2">
      <View class="flex-row items-center justify-between gap-2">
        <Text class="min-w-0 flex-1 text-xs font-semibold text-foreground" style={{ numberOfLines: 1 }}>
          {isAccount()
            ? props.store.accountUsername() || "云端账号"
            : !props.store.connected() && !props.store.bootstrap().isMock
              ? "本机直连 BYOK 模式"
              : "离线 BYOK 模式"}
        </Text>
        {isAccount() ? (
          !props.store.isEmbedSession() ? (
            <View role="button" accessibilityLabel="退出登录" onPress={() => void props.store.logout()}
              style={feedback()} activeStyle={pressed()} class="rounded-full bg-muted px-2.5 py-1">
              <Text class="text-[11px] font-medium text-foreground">退出登录</Text>
            </View>
          ) : null
        ) : (
          <View role="button" accessibilityLabel="登录账号" onPress={() => props.store.openAuthGate()}
            style={feedback()} activeStyle={pressed()} class="rounded-full bg-muted px-2.5 py-1">
            <Text class="text-[11px] font-medium text-foreground">登录账号</Text>
          </View>
        )}
      </View>
      {isAccount() ? (
        <Text class="text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
          {statusLabel()}
        </Text>
      ) : (
        <Menu
          presentation="popover"
          placement="top"
          align="start"
          offset={6}
          popupClass="min-w-[216px] rounded-2xl border border-border bg-card p-1.5 shadow-xl"
          popupStyle={{ ...feedback(), transitionProperty: "all", transformOrigin: "bottom left" }}
          popupStartingClass={reduceMotion() ? "" : "opacity-0 scale-95 translate-y-1"}
          popupEndingClass={reduceMotion() ? "" : "opacity-0 scale-95 translate-y-1"}
          trigger={
            <View
              testID="sidebar-model-switcher"
              accessibilityLabel="切换或配置模型"
              style={feedback()}
              activeStyle={pressed()}
              class="h-7 flex-row items-center justify-between gap-1.5 rounded-lg bg-muted/70 px-2 hover:bg-muted"
            >
              <Text class="min-w-0 flex-1 text-[11px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                {statusLabel()}
              </Text>
              <Icon name="chevronDown" size={13} color={secondary()} />
            </View>
          }
        >
          {selectable().map((item) => (
            <MenuItem
              checked={item.isPrimary}
              onSelect={() => {
                if (!item.isPrimary) void switchTo(item.providerId, item.modelId);
              }}
              style={feedback()}
              activeStyle={pressed()}
              class="min-h-9 flex-row items-center justify-between gap-3 rounded-xl px-2.5 py-1 hover:bg-muted focus:bg-muted"
            >
              <View class="min-w-0 flex-1">
                <Text class="text-xs font-medium text-foreground" style={{ numberOfLines: 1 }}>
                  {item.label || item.modelId}
                </Text>
                <Text class="text-[10px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                  {item.providerName}
                </Text>
              </View>
              {item.isPrimary ? <Icon name="check" size={14} color={ink()} /> : null}
            </MenuItem>
          ))}
          {selectable().length > 0 ? <MenuSeparator class="mx-1.5 my-1 h-px bg-border" /> : null}
          {activeModel() ? (
            <MenuItem
              onSelect={() => props.store.openByokModal(activeModel()!.provider)}
              style={feedback()}
              activeStyle={pressed()}
              class="h-9 flex-row items-center gap-2 rounded-xl px-2.5 hover:bg-muted focus:bg-muted"
            >
              <Icon name="cpu" size={14} color={ink()} />
              <Text class="text-xs font-medium text-foreground">编辑当前供应商…</Text>
            </MenuItem>
          ) : null}
          <MenuItem
            onSelect={() => props.store.openByokModal(null)}
            style={feedback()}
            activeStyle={pressed()}
            class="h-9 flex-row items-center gap-2 rounded-xl px-2.5 hover:bg-muted focus:bg-muted"
          >
            <Icon name="plus" size={14} color={ink()} />
            <Text class="text-xs font-medium text-foreground">添加 / 探索模型…</Text>
          </MenuItem>
          {props.onOpenModels ? (
            <MenuItem
              onSelect={() => props.onOpenModels?.()}
              style={feedback()}
              activeStyle={pressed()}
              class="h-9 flex-row items-center gap-2 rounded-xl px-2.5 hover:bg-muted focus:bg-muted"
            >
              <Icon name="settings" size={14} color={ink()} />
              <Text class="text-xs font-medium text-foreground">打开模型中心</Text>
            </MenuItem>
          ) : null}
        </Menu>
      )}
    </View>
  );
}

export function ChatHeader(props: {
  store: OkaStore;
  plain?: boolean;
  replying?: boolean;
  compact?: boolean;
  goalPane?: boolean;
  name: string;
  showMenu: boolean;
  onMenu: () => void;
  onProfile: (mode: "avatar" | "name") => void;
  onOpenProfileSheet?: () => void;
  onOpenSettings?: () => void;
  onOpenGoals?: () => void;
  onOpenModels?: () => void;
}) {
  const short = () => props.compact && windowSize().height <= 500;
  return (
    <View
      class={short() ? "absolute left-0 right-0 top-0 h-16" : props.compact ? "absolute left-0 right-0 top-0 h-[76px]" :
        "absolute left-0 right-0 top-0 h-[88px]"}
      style={{ pointerEvents: "box-none" }}
    >
      {!props.plain ? <View
        class={short() ? "absolute top-0 left-0 right-0 h-[62px] bg-linear-to-b from-background dark:from-[#050505] to-transparent" : props.compact ? "absolute top-0 left-0 right-0 h-[76px] bg-linear-to-b from-background dark:from-[#050505] to-transparent" :
          "absolute top-0 left-0 right-0 h-[88px] bg-linear-to-b from-background via-background/80 to-transparent"}
        style={{ pointerEvents: "none" }}
      /> : null}
      <DynamicIsland
        store={props.store}
        compact={props.compact}
        showMenu={props.showMenu}
        name={props.name}
        onProfile={props.onProfile}
        onOpenProfileSheet={props.onOpenProfileSheet}
        onOpenSettings={props.onOpenSettings}
        onOpenGoals={props.onOpenGoals}
        onOpenModels={props.onOpenModels}
      />
      {props.showMenu ? (
        <View
          role="button"
          accessibilityLabel="聊天列表"
          onPress={props.onMenu}
          style={{ ...feedback(), zIndex: 15 }}
          activeStyle={pressed()}
          class={props.compact ? "absolute top-3 left-4 size-12 items-center justify-center rounded-full bg-[#ededee] dark:bg-[#323436]" :
            "absolute top-3 left-3 h-9 flex-row items-center gap-2 rounded-full bg-card px-3 shadow-sm hover:bg-muted"}
        >
          <Icon name="menu" size={props.compact ? 20 : 19} color={props.compact ? ink() : secondary()} />
          {!props.compact ? <Text class="text-[15px] font-medium text-foreground">聊天</Text> : null}
        </View>
      ) : null}
    </View>
  );
}
