import { readFile, stat } from "fs/promises";
import { fileURLToPath } from "url";
import {
  cleanup, colorScheme, createMotion, effect, Image, keyboardFrame, LayoutAnimation, Overlay, Picker, reduceMotion, Scroll, signal, Text, untracked, View, windowSize,
  type InputRef, type ScrollRef, type Signal, type ViewRef,
} from "nsh";
import { Dialog, Input, Menu, MenuItem as DictationItem } from "nsh/base";
import type { OkaStore } from "../client/okaClient";
import { pickAvatarFile, PhotoError } from "../client/identity";
import { Icon, type IconName } from "../design/icons";
import { enter, fadeRemoved, feedback, pressed, resizePanes } from "../design/motion";
import type { ChatAttachmentRef, ChatMessage, ContextRef, DecisionCard } from "../protocol/types";
import { sendButtonIn } from "./ChatMotion";

const SCENARIOS = [
  { label: "生成季度报告", prompt: "帮我生成一份季度专项报告 PDF" },
  { label: "模拟扫码下单", prompt: "帮我点杯冰美式咖啡，算好券让我扫码" },
  { label: "模拟高危审批", prompt: "审批并删除过期临时归档文件" },
  { label: "模拟多选追问", prompt: "给我几个交付方案让我选择" },
  { label: "模拟任务选择", prompt: "我有两个任务，应该把补充指令发给哪一个？" },
  { label: "模拟中断核实", prompt: "帮我核实中断的消息" },
];

const MAX_FILE_SIZE = 50 * 1024 * 1024;

function resizeAttachments() {
  if (reduceMotion()) return;
  LayoutAnimation.configureNext({
    duration: 155,
    update: { type: "bezier", bezier: [0.18, 0.72, 0.19, 1] },
    create: { type: "easeOut", property: "opacity", duration: 95 },
    delete: { type: "easeOut", property: "opacity", duration: 75 },
  });
}

export function messageSummary(message: ChatMessage, decisions: DecisionCard[] = []) {
  const text = message.blocks.map((b) => {
    if (b.type === "text") return b.markdown;
    if (b.type === "table") return [b.headers, ...b.rows].map((r) => r.join("\t")).join("\n");
    if (b.type === "artifact" || b.type === "video") return b.title;
    if (b.type === "decision_ref") return decisions.find(d => d.decisionId === b.decision_id)?.title ?? "待确认事项";
    if (b.type === "tool_capsule") return b.label;
    if (b.type === "image") return b.alt ?? "图片";
    return "";
  }).filter(Boolean).join("\n\n");
  return text || message.attachments?.map((a) => a.name).join("、") || "消息";
}

// Unsent files and quoted messages live only for the current app session.
type SavedDraft = { text: string; files: File[]; reply: ChatMessage | null; contextRefs: ContextRef[] };
export function createComposerDrafts() {
  const entries = new Map<string, { files: Signal<File[]>; reply: Signal<ChatMessage | null>; contextRefs: Signal<ContextRef[]>; busy: Signal<boolean>; saved: Signal<SavedDraft | null> }>();
  return {
    focusRequest: signal<string | null>(null),
    get(threadId: string) {
      let entry = entries.get(threadId);
      if (!entry) {
        entry = { files: signal<File[]>([]), reply: signal<ChatMessage | null>(null), contextRefs: signal<ContextRef[]>([]), busy: signal(false), saved: signal<SavedDraft | null>(null) };
        entries.set(threadId, entry);
      }
      return entry;
    },
    remove(threadId: string) { entries.delete(threadId); },
  };
}

export function composerSession(store: OkaStore, draft: Signal<string>, drafts = createComposerDrafts(),
  onSent?: (threadId: string, text: string) => void) {
  const current = () => drafts.get(store.activeThreadId());
  const reply = () => current().reply();
  const files = () => current().files();
  const contextRefs = () => current().contextRefs();
  const busy = () => current().busy();
  const menu = signal<"media" | "add" | "scenarios" | null>(null);
  let editor: InputRef | undefined;
  // A picker or an upload can finish after this chat has been closed or switched.
  let generation = 0;
  const focus = () => editor?.focus();
  let editingThread = store.activeThreadId();
  effect(() => {
    const id = store.activeThreadId();
    if (id !== editingThread) {
      editingThread = id;
      if (untracked(() => windowSize().width >= 860)) focus();
    }
    generation++;
    menu.set(null);
  });
  cleanup(() => generation++);
  // The left pane may already be mounted when a goal action appends a prompt.
  // Restore the caret after the menu closes and the input receives its value.
  effect(() => {
    const id = drafts.focusRequest();
    if (!id) return;
    const timer = setTimeout(() => {
      drafts.focusRequest.set(null);
      if (store.activeThreadId() !== id) return;
      focus();
      editor?.setSelection(draft().length);
    }, 0);
    return () => clearTimeout(timer);
  });

  // Hold files locally until the user sends. Keep the message editable if the upload fails.
  async function attach(picked: (File | null)[], uris: string[] = [], types: string[] = []) {
    if (busy()) return;
    const original = generation;
    const additions: File[] = [];
    let rejected = false;
    for (const file of picked) {
      if (!file || file.size > MAX_FILE_SIZE) rejected = true;
      else additions.push(file);
    }
    // Native file drops supply file: URLs. Browser drops supply File objects above.
    for (const [index, uri] of uris.entries()) {
      if (!uri.startsWith("file:")) continue;
      try {
        const path = fileURLToPath(uri);
        const info = await stat(path);
        if (!info.isFile() || info.size > MAX_FILE_SIZE) {
          rejected = true;
          continue;
        }
        const name = path.split(/[\\/]/).pop() || "附件";
        additions.push(new File([await readFile(path)], name, { type: types[index] || "application/octet-stream" }));
      } catch {
        rejected = true;
      }
    }
    if (original !== generation || busy()) return;
    if (rejected) store.showToast("部分文件无法读取或超过 50 MB");
    if (additions.length) {
      if (store.expectsProfilePhoto(draft())) additions.forEach((file) => store.markAvatar(file));
      resizeAttachments();
      current().files.update((current) => [...current, ...additions]);
      focus();
    }
  }

  const restore = () => {
    const entry = current();
    const saved = entry.saved();
    if (!saved) return;
    store.leavePrompt();
    entry.saved.set(null);
    entry.files.set(saved.files);
    entry.reply.set(saved.reply);
    entry.contextRefs.set(saved.contextRefs);
    draft.set(saved.text);
    drafts.focusRequest.set(store.activeThreadId());
  };

  async function pick(kind?: "photo" | "video") {
    const original = generation;
    menu.set(null);
    try {
      if (store.expectsProfilePhoto(draft())) {
        const photo = await pickAvatarFile();
        if (photo && original === generation) {
          store.markAvatar(photo);
          await attach([photo]);
        }
        return;
      }
      const selection = kind === "photo"
        ? await Picker.pickImages({ multiple: true })
        : await Picker.pickFiles({ multiple: true, maxSize: MAX_FILE_SIZE,
          filters: kind === "video" ? [{ name: "视频", extensions: ["mp4", "mov", "webm", "mkv", "m4v"] }] : undefined });
      if (original === generation) await attach(selection.map((p) => p.file));
    } catch (error) {
      store.showToast(error instanceof PhotoError ? error.message : "无法打开文件选择器，可拖入文件或粘贴图片");
    }
  }

  return {
    draft, files, reply, contextRefs, busy, menu, attach, pick, focus, restore, saved: () => current().saved(),
    setEditor: (ref: InputRef) => { editor = ref; },
    resizeEditor() {
      if (!reduceMotion()) editor?.animateLayout({
        type: "bezier", bezier: [0.2, 0, 0, 1], duration: 130,
      });
    },
    clearReply() { current().reply.set(null); },
    removeFile(index: number) { current().files.update(all => all.filter((_, i) => i !== index)); },
    setContextRefs(refs: ContextRef[]) { current().contextRefs.set(refs); },
    addContextRef(ref: ContextRef) {
      current().contextRefs.update((list) =>
        list.some((r) => r.kind === ref.kind && r.id === ref.id && r.label === ref.label && r.sheetName === ref.sheetName && r.cellRange === ref.cellRange && r.page === ref.page)
          ? list
          : [...list, ref],
      );
    },
    removeContextRef(index: number) { current().contextRefs.update((all) => all.filter((_, i) => i !== index)); },
    clearContextRefs() { current().contextRefs.set([]); },
    quote(msg: ChatMessage) {
      resizePanes();
      current().reply.set(msg);
      focus();
    },
    async send(scenario?: string) {
      const originalDraft = draft();
      const text = scenario ?? originalDraft.trim();
      const threadId = store.activeThreadId();
      if (store.isLegacyReadOnlyThread(threadId)) {
        store.showToast("本机旧存档为只读，请新建旁聊或在主聊天发送");
        return;
      }
      const isServerChat = (id: string) =>
        store.connected() && !store.isLegacyReadOnlyThread(id) &&
        (store.bootstrap().isMock ? id === "main" : (id === "main" || store.isServerThread(id)));
      const serverChat = isServerChat(threadId);
      const pending = scenario ? [] : files();
      const refs = scenario ? [] : contextRefs();
      const original = generation;
      if (busy() || (!text && !pending.length)) return;
      const replyToId = scenario ? undefined : reply()?.id;
      menu.set(null);
      const entry = current();
      // Keep focus through Return and button presses. Never take it back from a
      // search field or dialog that the user opened while the request was pending.
      focus();
      entry.busy.set(true);
      try {
        const local = pending.length ? store.sendProfileMessage(text, pending, replyToId) : undefined;
        if (local) {
          if (!await local) return;
        } else {
          const attachments: ChatAttachmentRef[] = [];
          for (const file of pending) {
            const attachment = await store.uploadFile(file);
            if (!attachment || original !== generation) return;
            if (serverChat !== isServerChat(threadId)) {
              store.showToast("连接已变化，请重新发送附件");
              return;
            }
            attachments.push(attachment);
          }
          if (!await store.sendMessage(text, attachments, replyToId, refs.length ? { contextRefs: refs } : undefined)) return;
        }
        if (!scenario) {
          entry.files.set([]);
          entry.contextRefs.set([]);
          if (entry.reply()?.id === replyToId) entry.reply.set(null);
        }
        if (original !== generation) {
          if (!scenario) onSent?.(threadId, text);
          return;
        }
        if (!scenario && draft() === originalDraft) {
          editor?.commitComposition();
          if (entry.saved() && !store.awaitingDetail(text, threadId)) restore();
          else draft.set("");
        }
      } catch {
        store.showToast("消息发送失败，请重试");
      } finally {
        entry.busy.set(false);
      }
    },
  };
}

export function ChatComposer(props: {
  goalPane?: boolean;
  compact?: boolean;
  session: ReturnType<typeof composerSession>;
  store: OkaStore;
  onOpenLibrary?: () => void;
  onSend: () => void;
}) {
  const { draft, menu, reply, files, contextRefs, busy, pick, attach, setEditor, send } = props.session;
  const isReadOnly = () => props.store.isLegacyReadOnlyThread(props.store.activeThreadId());
  const inputHeight = signal(22);
  const maxHeight = () => Math.max(66, Math.min(154, Math.floor(windowSize().height / 88) * 22));
  const resize = (height: number) => {
    const next = Math.max(22, Math.ceil(height));
    if (next === inputHeight()) return;
    if (Math.min(next, maxHeight()) !== Math.min(inputHeight(), maxHeight())) props.session.resizeEditor();
    inputHeight.set(next);
  };
  const hasDraft = () => draft().trim().length > 0 || files().length > 0;
  const micMotion = createMotion();
  let movedLeft = false;
  effect(() => {
    if (!props.goalPane && !props.compact) return;
    const left = props.compact ? props.store.generating() && !hasDraft() : hasDraft();
    if (left === movedLeft) return;
    movedLeft = left;
    if (!reduceMotion()) void micMotion.play({
      duration: 150, easing: [0.19, 0.65, 0.28, 1], keyframes: { translateX: [left ? 38 : -38, 0] },
    });
  });
  const placeholder = () => {
    const id = props.store.activeThreadId();
    if (id === "main" || props.compact) return "消息";
    const thread = props.store.threads().find((item) => item.id === id);
    return thread ? "发送至 " + thread.title : "消息";
  };
  const ink = () => colorScheme() === "dark" ? "#fff" : "#111112";
  let plus: ViewRef | undefined;
  const close = () => { fadeRemoved(); menu.set(null); };
  const showExtras = () => menu.set("add");
  const submit = (scenario?: string) => {
    if (busy() || (!scenario && !hasDraft())) return;
    props.onSend();
    void send(scenario);
  };

  return (
    <View class={props.compact ? "mx-auto w-full rounded-[24px] bg-[#ededee] dark:bg-[#202022]" :
        "mx-auto mb-4 w-full max-w-[768px] rounded-[29px] bg-card"} testID="composer-shell"
      onPress={props.session.focus} focusable={false}
      focusWithinStyle={props.compact ? undefined : { boxShadow: "0 2px 15px #00000012, 0 1px 4px #00000010" }}
      style={props.compact ? { marginBottom: keyboardFrame().height ? 10 : 0 } : { boxShadow: "0 2px 14px #0000000e, 0 1px 4px #0000000b" }}>
      {props.session.saved() ? (
        <View role="button" accessibilityLabel="恢复原草稿" disabled={busy()} onPress={props.session.restore}
          class="mx-3 mt-2 flex-row items-center gap-2 self-start rounded-full bg-muted px-3 py-1.5" activeStyle={pressed()}>
          <Icon name="undo" size={14} color={ink()} />
          <Text class="text-sm text-foreground">恢复原草稿</Text>
        </View>
      ) : null}
      {reply() ? (
        <View class="mx-3 mt-3 flex-row items-center gap-2 rounded-[17px] bg-muted px-3 py-2">
          <Icon name="quote" color={ink()} size={15} />
          <Text class="flex-1 text-sm text-muted-foreground" style={{ numberOfLines: 1 }}>
            {messageSummary(reply()!, props.store.decisions())}
          </Text>
          <View role="button" accessibilityLabel="取消引用" onPress={() => { resizePanes(); props.session.clearReply(); }} class="p-1">
            <Icon name="close" size={15} color={ink()} />
          </View>
        </View>
      ) : null}
      {contextRefs().length ? (
        <View testID="composer-context-refs" class="mx-3 mt-2.5 flex-row flex-wrap items-center gap-1.5">
          {contextRefs().map((ref, index) => (
            <View class="flex-row items-center gap-1.5 rounded-full bg-muted px-2.5 py-1">
              <Icon name={ref.kind === "goal" ? "goal" : "doc"} size={13} color={ink()} />
              <Text class="max-w-[240px] text-xs font-medium text-foreground" style={{ numberOfLines: 1 }}>
                {contextRefLabel(ref)}
              </Text>
              <View role="button" accessibilityLabel={`移除上下文 ${ref.label || ref.id}`} disabled={busy()}
                onPress={() => props.session.removeContextRef(index)} class="p-0.5">
                <Icon name="close" size={12} color={ink()} />
              </View>
            </View>
          ))}
        </View>
      ) : null}
      {files().length ? (
        <Scroll horizontal scrollbar={false} testID="draft-attachments"
          class={windowSize().height - keyboardFrame().height < 410 ? "mx-3 mt-2 h-[54px]" : "mx-3 mt-3 h-[88px]"}
          contentClass="flex-row items-center gap-2">
          {files().map((file, index) => (
            <View class={windowSize().height - keyboardFrame().height < 410
              ? "h-[54px] w-[148px] flex-row items-center gap-2 overflow-hidden rounded-[14px] bg-muted px-2 pr-8"
              : "h-[88px] w-[117px] items-center justify-center gap-1 overflow-hidden rounded-[18px] bg-muted px-2"}>
              <FileThumbnail file={file} />
              {!/^image\/(png|jpe?g|gif|webp)$/i.test(file.type) ? (
                <Text class="max-w-full shrink text-center text-[11px] leading-[15px] text-muted-foreground"
                  style={{ numberOfLines: 1 }}>{file.name}</Text>
              ) : null}
              <View role="button" accessibilityLabel={`移除 ${file.name}`} disabled={busy()}
                onPress={() => { resizeAttachments(); props.session.removeFile(index); }}
                style={feedback()} activeStyle={pressed()} class="absolute right-0 top-0 size-10 items-center justify-center">
                <View class="size-[22px] items-center justify-center rounded-full bg-card shadow-sm">
                  <Icon name="close" size={12} color={ink()} />
                </View>
              </View>
            </View>
          ))}
        </Scroll>
      ) : null}
      {isReadOnly() ? (
        <View testID="readonly-legacy-composer" class="min-h-[52px] flex-row items-center justify-between gap-3 px-4 py-2.5">
          <Text class="flex-1 text-sm text-muted-foreground">本机旧存档为只读记录，无法继续发送消息</Text>
          <View role="button" onPress={() => {
            if (props.store.connected() && !props.store.bootstrap().isMock) void props.store.createServerThread();
            else props.store.selectThread("main");
          }} style={feedback()} activeStyle={pressed()} class="rounded-full bg-muted px-3 py-1.5">
            <Text class="text-xs font-medium text-foreground">
              {props.store.connected() && !props.store.bootstrap().isMock ? "新建云端旁聊" : "回到主聊天"}
            </Text>
          </View>
        </View>
      ) : (
        <View class={props.compact ? "min-h-12 flex-row items-end gap-2 px-2 py-1.5" :
            "min-h-[58px] flex-row items-end gap-1.5 pl-[10px] pr-[14px] py-[11px]"}>
          <View role="button" ref={(ref) => { plus = ref; }} accessibilityLabel="添加附件"
            accessibilityHint={props.compact ? "选择图片、视频或文件" : "点击选择文件，右键或长按查看更多操作"}
            tooltip={props.compact ? undefined : <Text class="rounded-lg bg-foreground px-3 py-1.5 text-xs text-background">选择文件 · 右键或长按查看更多</Text>}
            onPress={() => menu() ? close() : props.compact && !props.store.expectsProfilePhoto(draft()) ? menu.set("media") : void pick()} onLongPress={showExtras} onContextMenu={showExtras} disabled={busy()}
            style={feedback()} activeStyle={pressed()}
            class="size-9 items-center justify-center rounded-full hover:bg-muted">
            <View style={{ ...feedback(), transform: menu() ? "rotate(45deg)" : "rotate(0deg)" }}>
              <Icon name="plus" size={20} color={ink()} strokeWidth={1.6} />
            </View>
          </View>
          <Input testID="composer" ref={setEditor} multiline submitBehavior="submit" returnKeyType="send"
            placeholder={placeholder()} accessibilityLabel={placeholder()} accessibilityHint="按回车发送，Shift 加回车换行"
            autoFocus={!props.compact && windowSize().width >= 860} value={draft()} onChange={(e) => draft.set(e.value)}
            onContentSizeChange={({ size }) => resize(size.height)}
            onSubmit={() => submit()} pasteMaxSize={MAX_FILE_SIZE}
            onPaste={({ files, tooLarge, uris }) => {
              if (tooLarge.length) props.store.showToast("文件不能超过 50 MB");
              void attach(files, files.length ? [] : uris);
            }}
            style={{ height: draft() ? Math.min(maxHeight(), inputHeight()) : 22,
              placeholderColor: props.compact ? (colorScheme() === "dark" ? "#8e8e93" : "#77777c") : undefined }}
            class={props.compact ? "my-[7px] flex-1 text-[16px] font-semibold leading-[22px] text-foreground" :
              "my-[7px] flex-1 text-[16px] leading-[22px] text-foreground"} />
          {props.store.bootstrap().isMock && (props.compact ? !hasDraft() || files().length > 0 : files().length > 0 || props.goalPane && (hasDraft() || !props.store.generating())) ? (
            <Menu presentation="popover" placement="top" align="end" offset={12}
              popupClass="w-[214px] gap-1 rounded-[16px] bg-card p-1.5 shadow-xl"
              trigger={
                <View accessibilityLabel="语音输入预览"
                  class="my-0.5 size-8 items-center justify-center rounded-full hover:bg-muted"
                  style={{ ...feedback(), ...micMotion.style }} activeStyle={pressed()}>
                  <Icon name="mic" color={ink()} size={props.compact ? 21 : 18} strokeWidth={1.65} />
                </View>
              }>
              <Text class="px-3 py-1.5 text-xs text-muted-foreground">模拟语音输入 · 不使用麦克风</Text>
              <DictationItem class="rounded-xl px-3 py-2 hover:bg-muted" onSelect={() => {
                draft.update((text) => text + "每天散步半小时");
                props.session.focus();
              }}>
                <Text class="text-sm text-foreground">插入「每天散步半小时」</Text>
              </DictationItem>
            </Menu>
          ) : null}
          {props.store.generating() && !hasDraft() ? (
            <View role="button" accessibilityLabel="停止生成" onPress={() => void props.store.stopChat()}
              style={enter("badge")} activeStyle={pressed()}
              class={props.compact ? "my-0.5 size-8 items-center justify-center rounded-full bg-[#eae5de] dark:bg-[#261f14]" :
                "my-0.5 size-8 items-center justify-center rounded-full bg-[#b7b2ab] active:opacity-75"}>
              <View class={props.compact ? "size-3.5 rounded-sm bg-foreground" : "size-3 rounded-sm bg-[#111112]"} />
            </View>
          ) : hasDraft() ? (
            <View role="button" accessibilityLabel="发送" disabled={busy()} onPress={() => submit()}
              style={createMotion({ enter: props.compact ? {
                duration: 135, easing: "easeOut", keyframes: { scale: [0.7, 1], opacity: [0, 1] },
              } : sendButtonIn }).style} activeStyle={pressed()}
              class={props.compact ? "my-0.5 size-8 items-center justify-center rounded-full bg-[#eae5de] dark:bg-[#261f14] active:opacity-75 disabled:opacity-50" :
                "my-0.5 size-8 items-center justify-center rounded-full bg-[#b7b2ab] active:opacity-75 disabled:opacity-50"}>
              <Icon name={busy() ? "dotsH" : "sendUp"} size={props.compact ? 22 : 18} color={props.compact ? ink() : "#111112"} strokeWidth={2.2} />
            </View>
          ) : null}
        </View>
      )}
      {menu() ? (
        <Overlay anchor={plus} placement="top" align="start" offset={16} margin={12}
          style={menu() === "media" && !reduceMotion() ? {
            ...createMotion({ enter: { duration: 125, easing: [0.2, 0.75, 0.2, 1],
              keyframes: { scale: [0.68, 1], opacity: [0, 1] } } }).style, transformOrigin: "16px bottom",
          } : enter("popup")}
          onPressOutside={close} onCancel={close} class={menu() === "media" ?
            "w-[152px] rounded-[16px] bg-card p-1.5 shadow-lg dark:bg-[#333335]" :
            "w-[208px] rounded-[20px] border border-border bg-card p-1.5 shadow-lg"}>
          {menu() === "media" ? (
            <View class="gap-1">
              <MenuItem icon="photo" label="图片" onPress={() => void pick("photo")} />
              <MenuItem icon="video" label="视频" onPress={() => void pick("video")} />
              <MenuItem icon="clip" label="文件" onPress={() => void pick()} />
              <MenuItem icon="dotsH" label="更多" onPress={showExtras} />
            </View>
          ) : menu() === "add" || !props.store.bootstrap().isMock ? (
            <View style={enter("scrim")}>
              <MenuItem icon="clip" label="上传文件" onPress={() => void pick()} />
              {props.onOpenLibrary ? (
                <MenuItem icon="grid" label="浏览文件" onPress={() => { close(); props.onOpenLibrary?.(); }} />
              ) : null}
              {props.store.bootstrap().isMock ? (
                <MenuItem icon="sparkles" label="仿真剧本" onPress={() => menu.set("scenarios")} />
              ) : null}
            </View>
          ) : (
            <View style={enter("scrim")}>
              <MenuItem icon="chevronLeft" label="返回" onPress={() => menu.set("add")} />
              {SCENARIOS.map((sc) => (
                <MenuItem label={sc.label} onPress={() => submit(sc.prompt)} />
              ))}
            </View>
          )}
        </Overlay>
      ) : null}
    </View>
  );
}

function FileThumbnail(props: { file: File }) {
  const file = props.file;
  if (!/^image\/(png|jpe?g|gif|webp)$/.test(file.type)) {
    return <Icon name="doc" size={25} color={colorScheme() === "dark" ? "#aaaaae" : "#88898d"} />;
  }
  const src = URL.createObjectURL(file);
  cleanup(() => URL.revokeObjectURL(src));
  const preview = signal(false);
  return (
    <View role="button" accessibilityLabel={`查看 ${file.name}`} class="absolute inset-0" style={feedback()} activeStyle={pressed()}
      onPress={() => preview.set(true)}>
      <Image src={src} fadeDuration={0} class="size-full rounded-[14px]" style={{ objectFit: "cover" }} />
      {preview() ? <ImagePreview src={src} name={file.name} close={() => preview.set(false)} /> : null}
    </View>
  );
}

function ImagePreview(props: { src: string; name: string; close: () => void }) {
  const size = signal({ width: 1, height: 1 });
  const zoom = signal(1);
  let viewport: ScrollRef | undefined;
  const magnify = (value: number) => {
    viewport?.zoomTo({
      scale: Math.max(1, Math.min(value, 5)), animated: !reduceMotion(),
      x: size().width / 2, y: size().height / 2,
    });
  };
  return (
    <Dialog accessibilityLabel="图片预览" animation={reduceMotion() ? "none" : "fade"}
      backdropClass="bg-black/70" class="m-4 flex-1 overflow-hidden rounded-[22px] bg-background"
      onCancel={props.close} style={enter("dialog")}>
      <View class="h-14 flex-row items-center gap-2 px-4">
        <Text class="flex-1 text-sm text-foreground" style={{ numberOfLines: 1 }}>{props.name}</Text>
        <View role="button" accessibilityLabel="缩小图片" onPress={() => magnify(zoom() - 0.5)} class="p-2">
          <Icon name="zoomOut" size={17} />
        </View>
        <View role="button" accessibilityLabel="重置图片缩放" onPress={() => magnify(1)} class="py-2">
          <Text class="text-[13px] text-foreground">{Math.round(zoom() * 100)}%</Text>
        </View>
        <View role="button" accessibilityLabel="放大图片" onPress={() => magnify(zoom() + 0.5)} class="p-2">
          <Icon name="zoomIn" size={17} />
        </View>
        <View role="button" accessibilityLabel="关闭图片" onPress={props.close} class="p-2">
          <Icon name="close" size={18} />
        </View>
      </View>
      <Scroll ref={(ref) => { viewport = ref; }} class="flex-1" centerContent maximumZoomScale={5}
        onLayout={(e) => size.set(e.bounds.size)} onScroll={(e) => zoom.set(e.zoomScale)}>
        <Image src={props.src} fadeDuration={0} style={{ ...size(), objectFit: "contain" }} />
      </Scroll>
    </Dialog>
  );
}

function contextRefLabel(ref: ContextRef) {
  const base = ref.label || ref.id;
  if (ref.sheetName && ref.cellRange) {
    const range = ref.cellRange.includes("!") ? ref.cellRange : `${ref.sheetName}!${ref.cellRange}`;
    return `${base} (${range})`;
  }
  if (ref.sheetName) return `${base} (${ref.sheetName})`;
  if (ref.page) return `${base} (第 ${ref.page} 页)`;
  return base;
}

function MenuItem(props: { icon?: IconName; label: string; onPress: () => void }) {
  return (
    <View role="button" onPress={props.onPress} style={feedback()} activeStyle={pressed()}
      class="h-10 flex-row items-center gap-3 rounded-xl px-3 hover:bg-muted">
      {props.icon ? <Icon name={props.icon} size={17} color={colorScheme() === "dark" ? "#fff" : "#111112"} /> : null}
      <Text class="text-[15px] font-medium text-foreground">{props.label}</Text>
    </View>
  );
}
