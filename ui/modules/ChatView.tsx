import {
  cleanup, colorScheme, computed, createMotion, effect, List, Overlay, reduceMotion, signal, Text, untracked, View, windowSize,
  type ListRef, type Signal, type ViewRef,
} from "nsh";
import type { OkaStore } from "../client/okaClient";
import { Icon, type IconName } from "../design/icons";
import { enter, fadeRemoved, feedback, pressed } from "../design/motion";
import type { Artifact, ChatMessage } from "../protocol/types";
import { ChatBlocks, copy } from "./ChatBlocks";
import { ChatComposer, composerSession, type createComposerDrafts, messageSummary } from "./ChatComposer";
import { bubbleIn, compactSendIn, MessageHighlight, popIn, sendIn, TypingDots } from "./ChatMotion";

const REACTIONS = ["👍", "❤️", "😂", "👀", "⭐", "👎"];
const FOLLOW_DISTANCE = 40;
const column = (width: number) => width >= 800 ? "mx-auto w-full max-w-[768px] px-[18px]" : "mx-auto w-full max-w-[768px]";
const muted = () => colorScheme() === "dark" ? "#b6b8ba" : "#626467";

export function ChatView(props: {
  goalPane?: boolean;
  compact?: boolean;
  store: OkaStore;
  draft?: Signal<string>;
  drafts?: ReturnType<typeof createComposerDrafts>;
  onSent?: (threadId: string, text: string) => void;
  onOpenArtifact: (art: Artifact) => void;
  onOpenLibrary?: () => void;
}) {
  const { store } = props;
  const session = composerSession(store, props.draft ?? signal(""), props.drafts, props.onSent);
  const width = signal(0);
  const scrolledUp = signal(false);
  const dropping = signal(false);
  const highlighted = signal<string | null>(null);
  // Do not flash a typing bubble for an instant reply. The waiting footer and
  // the first, empty streaming row represent the same pending turn.
  const waitingFor = computed(() => {
    const history = store.visibleMessages();
    const last = history.at(-1);
    if (store.awaitingReply()) return last?.id;
    if (last?.status === "streaming" && !last.blocks.length)
      return history.at(-2)?.id ?? last.id;
    return undefined;
  });
  const ready = signal<string | undefined>();
  effect(() => {
    const id = waitingFor();
    ready.set(undefined);
    if (!id) return;
    const handle = setTimeout(() => ready.set(id), 370);
    return () => clearTimeout(handle);
  });
  const showWaiting = () => !!waitingFor() && waitingFor() === ready();
  const presented = computed(() => {
    const history = store.visibleMessages();
    if (waitingFor() && !showWaiting() && history.at(-1)?.status === "streaming") return history.slice(0, -1);
    return history;
  });
  // Only append operations may animate a row. Recycled List cells, history loads
  // and later revisions of a streaming reply keep their existing positions.
  let thread = store.activeThreadId();
  let previous = presented();
  const arrivals = new Map<string, number>();
  const messages = computed(() => {
    const current = presented();
    const sameThread = store.activeThreadId() === thread;
    if (!sameThread || current.length < previous.length) arrivals.clear();
    else if (current.length > previous.length &&
      (!previous.length || current[previous.length - 1].id === previous.at(-1)?.id)) {
      const now = Date.now();
      for (const [id, time] of arrivals) if (now - time >= 600) arrivals.delete(id);
      for (const m of current.slice(previous.length)) {
        if (Math.abs(m.createdAt - now) < 10000) arrivals.set(m.id, now);
      }
    }
    thread = store.activeThreadId();
    previous = current;
    return current;
  });
  const entering = (id: string) => {
    const arrival = arrivals.get(id);
    arrivals.delete(id);
    return arrival != null && Date.now() - arrival < 600;
  };
  // An origin jump can create the List from scratch. Following the end
  // while measuring its rows would overwrite the requested position.
  const initialTarget = store.jumpMessageId();
  const initialIndex = initialTarget ? messages().findIndex(m => m.id === initialTarget) : -1;
  const laidOut = signal(false);
  let list: ListRef | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const toEnd = (animated = true) => {
    list?.scrollToEnd({ animated: animated && !reduceMotion() });
    scrolledUp.set(false);
  };

  effect(() => {
    store.activeThreadId();
    clearTimeout(timer);
    highlighted.set(null);
    if (!untracked(store.jumpMessageId)) toEnd(false);
  });
  effect(() => {
    const target = store.jumpMessageId();
    if (!target || !laidOut() || !list) return;
    const index = messages().findIndex((m) => m.id === target);
    if (index >= 0) {
      list?.scrollToIndex({ index, animated: false, viewPosition: 0.45 });
      highlighted.set(target);
      clearTimeout(timer);
      timer = setTimeout(() => highlighted.set(null), 2000);
    }
    store.jumpMessageId.set(null);
  });
  cleanup(() => clearTimeout(timer));
  const activeInbox = computed(() =>
    store.inbox().filter((item) => !item.threadId || item.threadId === store.activeThreadId()),
  );

  return (
    <View class="flex-1" onLayout={(e) => width.set(e.bounds.size.width)}
      onFileDragEnter={() => dropping.set(true)} onFileDragLeave={() => dropping.set(false)}
      onFileDrop={(e) => {
        dropping.set(false);
        void session.attach(e.files.map((file) => file.file), e.uris, e.mimeTypes);
        if (e.links.length) session.draft.update((text) => [text, ...e.links].filter(Boolean).join("\n"));
      }}>
      {store.isLegacyReadOnlyThread(store.activeThreadId()) ? (
        <View class="px-4 pt-2">
          <View testID="legacy-thread-banner" class="mx-auto w-full max-w-[768px] flex-row items-center gap-2 rounded-2xl border border-border bg-muted/60 px-4 py-2">
            <Icon name="archive" size={14} color={muted()} />
            <Text class="flex-1 text-xs leading-[18px] text-muted-foreground">
              本机旧存档 · 此旁聊来自早期本地缓存，仅支持只读查阅，不会自动上传到服务器
            </Text>
          </View>
        </View>
      ) : null}
      <List ref={(ref) => { list = ref; }} testID="chat-messages" class="flex-1"
        style={props.goalPane && !reduceMotion() ? createMotion({ enter: {
          duration: 150, easing: [0.21, 0.08, 0.4, 1], keyframes: { translateY: [34, 0] },
        } }).style : undefined}
        each={messages()} keyExtractor={(msg) => msg.id}
        onLayout={() => laidOut.set(true)}
        initialScrollAtEnd={initialIndex < 0} initialScrollIndex={initialIndex < 0 ? undefined : initialIndex}
        alignment="bottom" estimatedItemSize={110}
        contentClass={props.compact ? windowSize().height <= 500 ? "pt-[64px] pb-1" : "pt-[76px] pb-1" : "pt-[76px] pb-4"} scrollbar={false} smoothWheel
        keyboardShouldPersistTaps="handled" fadingEdgeLength={{ start: props.compact ? 72 : 94, end: 12 }}
        footer={() => (
          <View class="px-4">
            {store.awaitingReply() && showWaiting() ? (
              <View class={column(width())}>
                <View class="pb-4"><TypingDots /></View>
              </View>
            ) : null}
          </View>
        )}
        maintainVisibleContentPosition={{ autoscrollToBottomThreshold: FOLLOW_DISTANCE, animated: !reduceMotion() }}
        onScroll={(e) => scrolledUp.set(e.contentSize.height - e.size.height - e.offset.y > FOLLOW_DISTANCE)}>
        {(item, index) => (
          <MessageRow compact={props.compact} msg={item()} store={store} width={width()} entering={entering}
            highlighted={highlighted() === item().id}
            showTime={index() === 0 ? !props.compact : item().createdAt - (store.messages()[index() - 1]?.createdAt ?? 0) >= 300000}
            onQuote={session.quote} onOpenArtifact={props.onOpenArtifact} />
        )}
      </List>
      {!store.messages().length ? (
        <View class="absolute inset-0 items-center justify-center px-8" style={{ pointerEvents: "none" }}>
          <Text class="text-[15px] text-muted-foreground">发送消息，开始新聊天</Text>
        </View>
      ) : null}
      <View class="items-center px-4 pt-2">
        {scrolledUp() ? (
          <View role="button" accessibilityLabel="回到最新消息" onPress={() => toEnd()}
            style={createMotion({ enter: popIn }).style} activeStyle={pressed()}
            class="absolute bottom-full mb-1 size-9 items-center justify-center rounded-full border border-border bg-card shadow-sm hover:bg-muted">
            <Icon name="chevronDown" size={20} color={muted()} />
          </View>
        ) : null}
        {props.compact && store.toast() ? (
          <Text accessibilityLiveRegion="polite" class="mb-2 text-center text-[13px] leading-[18px] text-muted-foreground"
            style={{ ...enter("scrim"), numberOfLines: 2 }}>{store.toast()}</Text>
        ) : null}
        {activeInbox().length ? (
          <View testID="chat-inbox-queue" class="mb-2 w-full max-w-[768px] gap-1.5">
            {activeInbox().map((item) => (
              <View class="flex-row items-center gap-2 rounded-2xl border border-border bg-card px-3 py-2 shadow-sm">
                <View class="flex-1">
                  <Text class="text-xs font-medium text-muted-foreground">排队指令 ({item.kind})</Text>
                  <Text class="text-sm text-foreground" style={{ numberOfLines: 2 }}>{item.text}</Text>
                </View>
                <View role="button" onPress={() => void store.promoteInbox(item.taskId, item.id, "steer")}
                  style={feedback()} activeStyle={pressed()} class="rounded-full bg-muted px-2.5 py-1">
                  <Text class="text-xs font-medium text-foreground">改为插队</Text>
                </View>
                <View role="button" onPress={() => void store.promoteInbox(item.taskId, item.id, "interrupt")}
                  style={feedback()} activeStyle={pressed()} class="rounded-full bg-foreground px-2.5 py-1">
                  <Text class="text-xs font-medium text-background">立即打断</Text>
                </View>
              </View>
            ))}
          </View>
        ) : null}
        <ChatComposer compact={props.compact} session={session} store={store} goalPane={props.goalPane} onSend={() => toEnd(false)}
          onOpenLibrary={props.onOpenLibrary} />
      </View>
      {dropping() ? (
        <View class="absolute inset-4 items-center justify-center rounded-[24px] border border-dashed border-primary bg-card/95"
          style={{ pointerEvents: "none" }}>
          <Icon name="clip" size={32} color={muted()} />
          <Text class="pt-3 text-[16px] font-medium text-foreground">松开以添加附件</Text>
        </View>
      ) : null}
    </View>
  );
}

function formatTime(ms: number) {
  const time = new Date(ms);
  const date = time.toDateString() === new Date().toDateString() ? "" : `${time.getMonth() + 1}月${time.getDate()}日 `;
  return date + [time.getHours(), time.getMinutes()].map((n) => String(n).padStart(2, "0")).join(":");
}

function MessageRow(props: {
  compact?: boolean;
  msg: ChatMessage;
  width: number;
  store: OkaStore;
  showTime: boolean;
  highlighted: boolean;
  entering: (id: string) => boolean;
  onQuote: (msg: ChatMessage) => void;
  onOpenArtifact: (art: Artifact) => void;
}) {
  const user = () => props.msg.role === "user";
  const arrival = createMotion();
  const identity = computed(() => props.msg.id);
  const role = computed(() => props.msg.role);
  effect(() => {
    const id = identity();
    const outgoing = role() === "user";
    arrival.reset();
    if (props.entering(id) && !reduceMotion()) {
      const sent = props.compact ? compactSendIn : sendIn;
      void arrival.play(outgoing ? sent : bubbleIn);
    }
  });
  cleanup(() => arrival.stop());
  const hover = signal(false);
  const menu = signal<string | null>(null);
  const close = () => { fadeRemoved(); menu.set(null); };
  const open = () => menu.set(props.msg.id);
  const restore = () => props.msg.blocks.find((b) => b.type === "artifact")?.snapshot_id;
  const stackedFiles = () => {
    const count = props.msg.blocks.filter((b) =>
      b.type === "artifact" || b.type === "image" || b.type === "video").length;
    return count > 0 && (props.width < 720 || count !== 2);
  };
  const react = (emoji: string) => {
    close();
    void props.store.toggleReaction(props.msg.id, emoji);
  };
  let anchor: ViewRef | undefined;
  return (
    <View class={props.msg.reactions?.length ? "px-4 pb-7" : "px-4 pb-4"}>
      {props.highlighted ? <MessageHighlight /> : null}
      <View class={column(props.width)}>
        {props.showTime ? (
          <Text class="self-center pb-7 pt-4 text-xs text-muted-foreground">{formatTime(props.msg.createdAt)}</Text>
        ) : null}
        <View class={user() ? "items-end" : "items-start"}
          onMouseEnter={() => hover.set(true)} onMouseLeave={() => hover.set(false)}
          onLongPress={open} onContextMenu={open}>
          <View class={props.compact ? "max-w-[93%]" : props.width >= 720 ? "max-w-[84%]" : "max-w-[87%]"}
            style={{ ...arrival.style, transformOrigin: user() ? props.compact ? "right center" : "right bottom" : "left bottom" }}>
            <ChatBlocks compact={props.compact} msg={props.msg} store={props.store} onOpenArtifact={props.onOpenArtifact}
              width={props.width} />
            <View class="absolute bottom-[-14px] left-0 w-full flex-row items-center justify-end pr-1"
              style={{ pointerEvents: "box-none", maxWidth: stackedFiles() ? 320 : undefined }}>
              {props.msg.reactions?.map((r) => (
                <View role="button" onPress={() => react(r.emoji)} activeStyle={pressed()}
                  style={feedback()} hoverStyle={{ scale: reduceMotion() ? 1 : 1.12 }}
                  class="h-7 min-w-7 flex-row items-center justify-center gap-1 rounded-full border-2 border-background bg-[#e9eaeb] px-1 dark:bg-[#323435]">
                  <Text class="text-[14px]">{r.emoji}</Text>
                  {r.count > 1 ? <Text class="text-xs text-foreground">{String(r.count)}</Text> : null}
                </View>
              ))}
            </View>
            <View class="absolute top-0 bottom-0 flex-row items-center"
              style={{
                ...feedback(), ...(user() ? { left: props.compact ? -30 : -57 } : { right: props.compact ? -30 : -57 }),
                opacity: hover() || menu() === props.msg.id ? 1 : 0,
              }}>
              <View role="button" accessibilityLabel="消息操作" ref={(ref) => { anchor = ref; }}
                onPress={() => menu() === props.msg.id ? close() : open()}
                class="size-7 items-center justify-center rounded-full hover:bg-muted"
                style={feedback()} activeStyle={pressed()}>
                <Icon name="smile" size={15} color={muted()} strokeWidth={1.8} />
                {menu() === props.msg.id ? (
                  <Overlay anchor={anchor} placement="top" align={user() ? "end" : "start"} offset={6}
                    margin={10} onPressOutside={close} onCancel={close}
                    style={enter("popup")}
                    class="w-[252px] rounded-[20px] border border-border bg-card p-1.5 shadow-lg">
                    <View class="flex-row justify-between border-b border-border pb-1.5">
                      {REACTIONS.map((emoji) => (
                        <View role="button" accessibilityLabel={`回应 ${emoji}`} onPress={() => react(emoji)}
                          style={feedback()} hoverStyle={{ scale: reduceMotion() ? 1 : 1.28 }}
                          activeStyle={pressed()}
                          class="size-9 items-center justify-center rounded-full hover:bg-muted">
                          <Text class="text-xl">{emoji}</Text>
                        </View>
                      ))}
                    </View>
                    <Action icon="quote" label="引用" onPress={() => { close(); props.onQuote(props.msg); }} />
                    <Action icon="copy" label="复制" onPress={() => {
                      close();
                      void copy(props.store, messageSummary(props.msg, props.store.decisions()), "已复制消息");
                    }} />
                    {restore() ? (
                      <Action icon="undo" label="撤销修改" onPress={() => {
                        close();
                        void props.store.restoreSnapshot(restore()!);
                      }} />
                    ) : null}
                  </Overlay>
                ) : null}
              </View>
              {!props.compact ? <View role="button" accessibilityLabel="回复消息" onPress={() => props.onQuote(props.msg)}
                class="size-7 items-center justify-center rounded-full hover:bg-muted"
                style={feedback()} activeStyle={pressed()}>
                <Icon name="undo" size={15} color={muted()} strokeWidth={1.8} />
              </View> : null}
            </View>
          </View>
        </View>
      </View>
    </View>
  );
}

function Action(props: { icon: IconName; label: string; onPress: () => void }) {
  return (
    <View role="button" onPress={props.onPress} style={feedback()} activeStyle={pressed()}
      class="h-10 flex-row items-center gap-3 rounded-xl px-3 hover:bg-muted">
      <Icon name={props.icon} size={17} color={muted()} />
      <Text class="text-sm text-foreground">{props.label}</Text>
    </View>
  );
}
