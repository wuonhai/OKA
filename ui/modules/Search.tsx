import { cleanup, computed, effect, keymap, keyboardFrame, Scroll, signal, Text, View, windowSize } from "nsh";
import { Input } from "nsh/base";
import type { OkaStore } from "../client/okaClient";
import { ink, Pressable, RoundButton, secondary } from "../design/controls";
import { Icon, type IconName } from "../design/icons";
import { enter, focusRing } from "../design/motion";
import type { Artifact, SearchHit } from "../protocol/types";
import { destinations, type Page } from "./Navigation";
import { relativeTime } from "./discover";
import { messageSummary } from "./ChatComposer";

interface Result {
  label: string;
  detail: string;
  time?: number;
  icon: IconName;
  run: () => void;
}

export function Search(props: {
  store: OkaStore;
  onThread: (id: string, messageId?: string) => void;
  onOpen: (file: Artifact) => void;
  navigate: (page: Page) => void;
  onSettings: () => void;
  close: () => void;
}) {
  const query = signal("");
  const cursor = signal(0);
  const remoteHits = signal<SearchHit[]>([]);
  let searchSeq = 0;
  effect(() => {
    const q = query().trim();
    const seq = ++searchSeq;
    if (!q || !props.store.connected() || props.store.bootstrap().isMock) {
      remoteHits.set([]);
      return;
    }
    void props.store.searchWorkspace(q).then((res) => {
      if (seq === searchSeq) remoteHits.set(res);
    });
  });
  const matches = computed(() => {
    const q = query().trim().toLowerCase();
    const results: Result[] = [];
    const seenThreads = new Set<string>();
    const seenMessages = new Set<string>();
    const seenResources = new Set<string>();
    const threads = [...props.store.threads()].sort((a, b) => b.updatedAt - a.updatedAt);
    const contains = (s: string) => s.toLowerCase().includes(q);
    for (const t of threads) {
      const messages = props.store.messagesForThread(t.id);
      if (contains(t.title)) {
        seenThreads.add(t.id);
        const last = messages.at(-1);
        results.push({
          label: t.title,
          time: last?.createdAt ?? t.updatedAt,
          detail: last ? messageSummary(last, props.store.decisionsForThread(t.id)) : "暂无消息",
          icon: "chat",
          run: () => props.onThread(t.id),
        });
      }
    }
    if (q) {
      for (const file of props.store.library()) {
        if (contains(file.title + " " + file.taskTitle)) {
          seenResources.add(file.id);
          if (file.attachmentId) seenResources.add(file.attachmentId);
          results.push({
            label: file.title,
            time: file.createdAt,
            detail: file.taskTitle,
            icon: "doc",
            run: () => props.onOpen(file),
          });
        }
      }
      for (const t of threads) {
        for (const m of [...props.store.messagesForThread(t.id)].reverse()) {
          const summary = messageSummary(m, props.store.decisionsForThread(t.id));
          const at = summary.toLowerCase().indexOf(q);
          if (at < 0) continue;
          seenMessages.add(`${t.id}:${m.id}`);
          results.push({
            label: t.title,
            time: m.createdAt,
            detail: (at > 12 ? "…" : "") + summary.slice(Math.max(0, at - 12)),
            icon: "chat",
            run: () => props.onThread(t.id, m.id),
          });
        }
      }
      for (const hit of remoteHits()) {
        if (hit.type === "thread" && !hit.messageId && seenThreads.has(hit.threadId)) continue;
        if (hit.messageId && seenMessages.has(`${hit.threadId}:${hit.messageId}`)) continue;
        if (hit.resourceId && seenResources.has(hit.resourceId)) continue;
        const art = hit.resourceId
          ? props.store.library().find((f) => f.id === hit.resourceId || f.attachmentId === hit.resourceId) ??
            props.store.artifacts().find((f) => f.id === hit.resourceId)
          : undefined;
        if (art) {
          seenResources.add(art.id);
          if (hit.resourceId) seenResources.add(hit.resourceId);
          results.push({
            label: hit.title || art.title,
            time: hit.updatedAt,
            detail: hit.snippet || art.taskTitle,
            icon: "doc",
            run: () => props.onOpen(art),
          });
        } else if (hit.threadId) {
          if (hit.type === "thread" && !hit.messageId) seenThreads.add(hit.threadId);
          if (hit.messageId) seenMessages.add(`${hit.threadId}:${hit.messageId}`);
          results.push({
            label: hit.title || "云端消息",
            time: hit.updatedAt,
            detail: hit.snippet || hit.title,
            icon: "chat",
            run: () => props.onThread(hit.threadId, hit.messageId),
          });
        }
      }
      for (const d of destinations) {
        const id = d.id;
        if (id !== "search" && contains(d.label))
          results.push({
            label: d.label,
            detail: "前往页面",
            icon: d.icon,
            run: () => props.navigate(id),
          });
      }
      if (contains("日程计划 实时监听 轻待办"))
        results.push({
          label: "日程计划",
          detail: "实时监听与轻待办",
          icon: "calendar",
          run: () => props.navigate("schedules"),
        });
      if (contains("设置 记忆 主题 模型"))
        results.push({ label: "设置", detail: "通用与偏好", icon: "settings", run: props.onSettings });
    }
    return results;
  });
  const run = (row?: Result) => {
    if (!row) return;
    props.close();
    row.run();
  };
  const availableHeight = () => windowSize().height - keyboardFrame().height;
  const rows = () => Math.max(2, Math.min(8, Math.floor((availableHeight() - 200) / 48)));
  const shift = (offset: number) =>
    cursor.set(Math.max(0, Math.min(matches().length - 1, cursor() + offset)));
  cleanup(keymap.bind("escape", props.close, { overFocused: true, when: "always" }));
  cleanup(keymap.bind("down", () => shift(1), { overFocused: true }));
  cleanup(keymap.bind("up", () => shift(-1), { overFocused: true }));
  const start = () => Math.max(0, cursor() - rows() + 1);
  return (
    <View
      class="absolute inset-0 items-center px-3"
      style={{
        paddingTop: Math.max(
          16,
          Math.min(availableHeight() * 0.25, availableHeight() - rows() * 48 - 135),
        ),
      }}
    >
      <View class="absolute inset-0 bg-black/10" style={enter("searchScrim")} focusStyle={focusRing({ inset: true })} onPress={props.close} />
      <Pressable
        role="button"
        accessibilityLabel="关闭搜索"
        class="absolute top-0 left-0 right-0 h-4"
        focusStyle={focusRing({ inset: true })}
        onPress={props.close}
      />
      <View class="w-full max-w-[512px] rounded-[26px] bg-background p-3 shadow-2xl" style={enter("search")}>
        <View class="h-[52px] flex-row items-center gap-3 border-b border-border px-4 pb-2">
          <Icon name="search" size={17} color={secondary()} />
          <View class="flex-1">
            <Input
              autoFocus
              testID="search"
              placeholder="搜索"
              class="h-10 text-base text-foreground"
              value={query()}
              onChange={(e) => {
                query.set(e.value);
                cursor.set(0);
              }}
              onSubmit={() => run(matches()[cursor()])}
            />
          </View>
          {query() ? (
            <RoundButton
              label="清除搜索内容"
              icon="close"
              size={24}
              glyph={13}
              filled
              onPress={() => {
                query.set("");
                cursor.set(0);
              }}
            />
          ) : null}
        </View>
        <Text class="h-[35px] px-2 pt-3 pb-1 text-[13px] text-muted-foreground">
          {query().trim() ? "搜索结果" : "最近访问"}
        </Text>
        {!matches().length ? (
          <Text class="p-6 text-center text-sm text-muted-foreground">没有找到相关聊天或文件</Text>
        ) : null}
        <Scroll style={{ maxHeight: rows() * 48 }}>
          {matches()
            .slice(start())
            .map((r, i) => (
              <Pressable
                role="button"
                accessibilityLabel={"打开" + r.label}
                onPress={() => run(r)}
                class={
                  cursor() === i + start()
                    ? "h-12 flex-row items-center gap-2 rounded-xl bg-[#f3f4f5] dark:bg-muted px-1.5"
                    : "h-12 flex-row items-center gap-2 rounded-xl px-1.5 hover:bg-muted"
                }
              >
                <View class="size-9 items-center justify-center rounded-full bg-muted">
                  <Icon name={r.icon} size={17} color={ink()} />
                </View>
                <View class="flex-1">
                  <Text class="text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                    {r.label}
                  </Text>
                  <View class="flex-row items-center">
                    <Text class="shrink text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>
                      {r.detail.replace(/\s+/g, " ")}
                    </Text>
                    {r.time ? (
                      <Text class="pl-1 text-[11px] text-muted-foreground">· {relativeTime(r.time)}</Text>
                    ) : null}
                  </View>
                </View>
              </Pressable>
            ))}
        </Scroll>
      </View>
    </View>
  );
}
