import {
  cleanup, computed, createAnimatedValue, effect, keymap, reduceMotion, Scroll, signal, Storage,
  Text, View, windowSize, type Signal, type ScrollRef,
} from "nsh";
import { Input, Menu, MenuSeparator } from "nsh/base";
import type { OkaStore } from "../client/okaClient";
import type { LibraryItem } from "../client/library";
import { ActionRow, ink, ModalSheet, Pill, RoundButton, secondary } from "../design/controls";
import { Icon } from "../design/icons";
import { enter, feedback, pressed, fadeRemoved } from "../design/motion";
import { FileCard, FileRow, LibraryAction, Mark, MediaTile, mediaKind, menuStyle, sources, type Source } from "./LibraryItems";
import type { Artifact } from "../protocol/types";

const categories = [
  ["all", "全部资料", "library"],
  ["documents", "文档", "doc"],
  ["image", "图片", "photo"],
  ["video", "视频", "video"],
  ["audio", "音频", "audio"],
  ["spaces", "空间", "folder"],
] as const;
export type Category = (typeof categories)[number][0];

function LibrarySearch(props: { search: Signal<string>; close?: () => void }) {
  return (
    <View class="h-9 flex-row items-center gap-2.5 rounded-full border border-border bg-card px-3 dark:bg-[#262628]">
      <Icon name="search" size={17} color={secondary()} />
      <Input testID="library-search" placeholder="搜索" accessibilityLabel="搜索资料"
        value={props.search()} autoFocus={!!props.close} onChange={(e) => props.search.set(e.value)}
        class="h-9 flex-1 text-sm text-foreground" />
      {props.search() ? (
        <RoundButton icon="close" size={24} glyph={14} label="清空搜索" onPress={() => props.search.set("")} />
      ) : props.close ? (
        <RoundButton icon="close" size={24} glyph={14} label="关闭搜索框" onPress={props.close} />
      ) : null}
    </View>
  );
}

export function LibraryPanel(props: {
  category: Signal<Category>;
  onCategory: (c: Category) => void;
  search: Signal<string>;
}) {
  return (
    <View class="flex-1 gap-4 bg-background p-3">
      <LibrarySearch search={props.search} />
      <Scroll class="flex-1" scrollbar={false}>
        <Text class="px-2.5 pb-2.5 pt-1 text-sm leading-[18px] text-muted-foreground">文件</Text>
        {categories.filter(([id]) => id !== "spaces").map(([id, label, icon]) => (
          <View class="mb-px">
            {id === "image" ? (
              <Text class="px-2.5 pb-2.5 pt-[50px] text-sm leading-[18px] text-muted-foreground">影音内容</Text>
            ) : null}
            <ActionRow icon={icon} label={label} active={props.category() === id}
              onPress={() => props.onCategory(id)} />
          </View>
        ))}
      </Scroll>
      <ActionRow icon="folder" label="空间" active={props.category() === "spaces"} onPress={() => props.onCategory("spaces")} />
    </View>
  );
}

function MediaSwitch(props: { media: boolean; short: boolean; set: (media: boolean) => void }) {
  const width = signal(windowSize().width - 32);
  const thumb = createAnimatedValue(props.media ? 1 : 0);
  const thumbWidth = () => Math.max(0, (width() - 12) / 2);
  const position = computed(() => thumb.mul(thumbWidth()));
  effect(() => {
    const next = props.media ? 1 : 0;
    if (reduceMotion()) thumb.set(next);
    else void thumb.timing(next, { duration: 195, easing: [0.2, 0.72, 0.21, 1] });
  });
  cleanup(() => { void thumb.stop(); });
  return (
    <View class="flex-row rounded-full bg-[#ededee] p-1.5 dark:bg-[#1f1f21]" style={{ height: props.short ? 44 : 56 }}
      testID="library-tabs" onLayout={(e) => width.set(e.bounds.size.width)}>
      <View class="absolute left-1.5 top-1.5 rounded-full bg-card dark:bg-[#27282a]"
        style={{ width: thumbWidth(), height: props.short ? 32 : 44, translate: position(), pointerEvents: "none" }} />
      {(["文件", "影音内容"] as const).map((label, i) => (
        <View role="button" accessibilityLabel={label} testID={i ? "library-media" : "library-files"}
          accessibilityState={{ selected: !!i === props.media }}
          class="flex-1 items-center justify-center rounded-full" style={feedback()}
          activeStyle={pressed()} onPress={() => props.set(!!i)}>
          <Text class="text-[16px] font-bold text-foreground">{label}</Text>
        </View>
      ))}
    </View>
  );
}

interface Space {
  id: string;
  name: string;
  ids: string[];
}
type Sort = "recent" | "name" | "size";
export function LibraryView(props: {
  store: OkaStore;
  category: Signal<Category>;
  search: Signal<string>;
  source: Signal<Source>;
  media: Signal<boolean>;
  compact: boolean;
  hasPanel: boolean;
  lastOpenedId?: string;
  onSelect: (art: Artifact) => void;
  onCreate: (prompt: string) => void;
  onPanel: () => void;
  onThread: (threadId: string, messageId?: string) => void;
}) {
  const width = signal(720);
  const mode = props.category;
  const category = () => categories.find(([id]) => id === mode())!;
  const spaces = signal<Space[]>([]);
  const active = signal("");
  const opened = () => (mode() === "spaces" ? spaces().find((s) => s.id === active()) : undefined);
  const { source, media } = props;
  const searching = signal(false);
  const sort = signal<Sort>("recent");
  const select = signal(false);
  const ids = signal<string[]>([]);
  const popup = signal<"sort" | "space" | "delete" | "move" | null>(null);
  const name = signal("");
  const key = () => props.store.scopedStorageKey("oka.library.spaces");
  let scroller: ScrollRef | undefined;
  const reset = () => {
    select.set(false);
    ids.set([]);
    popup.set(null);
  };
  const dismiss = () => {
    fadeRemoved();
    popup.set(null);
    if (!select()) ids.set([]);
  };
  effect(() => {
    const id = mode();
    if (id === "spaces") source.set("all");
    if (id !== "all") media.set(id === "image" || id === "video" || id === "audio");
    active.set("");
  });
  effect(() => {
    mode();
    active();
    media();
    source();
    props.search();
    reset();
    scroller?.scrollTo({ y: 0, animated: false });
  });
  effect(() => {
    if (popup() === "sort") return keymap.bind("escape", dismiss, { overFocused: true });
  });
  let spaceLoadSeq = 0;
  effect(() => {
    const storageKey = key();
    const seq = ++spaceLoadSeq;
    spaces.set([]);
    active.set("");
    void Storage.getItem(storageKey)
      .then((raw) => {
        if (seq !== spaceLoadSeq) return;
        if (raw) spaces.set(JSON.parse(raw));
      })
      .catch(() => {
        if (seq === spaceLoadSeq) props.store.showToast("未能读取本地空间");
      });
  });
  const saveSpaces = async (next: Space[]) => {
    try {
      await Storage.setItem(key(), JSON.stringify(next));
      spaces.set(next);
      reset();
    } catch {
      props.store.showToast("未能保存空间");
    }
  };
  const matches = (title: string) => title.toLowerCase().includes(props.search().trim().toLowerCase());
  const isSpaces = () => mode() === "spaces" && !opened();
  const visibleSpaces = computed(() =>
    spaces().filter((s) => matches(s.name))
      .sort((a, b) => sort() === "name" ? a.name.localeCompare(b.name)
        : sort() === "size" ? b.ids.length - a.ids.length : 0),
  );
  const bySource = computed(() => props.store.library().filter((f) =>
    (source() === "all" || source() === f.source)
    && matches(f.title + " " + f.threadTitle)));
  const files = computed(() =>
    bySource().filter((f) => {
      if (mode() === "spaces") return opened()?.ids.includes(f.id);
      if (props.compact) return !!mediaKind(f) === media();
      if (mode() === "documents") return !mediaKind(f);
      return mode() === "all" || mediaKind(f) === mode();
    }).sort((a, b) => sort() === "recent" ? b.createdAt - a.createdAt
        : sort() === "name" ? a.title.localeCompare(b.title) : b.size - a.size),
  );
  const allIds = computed(() => isSpaces() ? visibleSpaces().map((s) => s.id) : files().map((f) => f.id));
  const toggle = (id: string) => ids.update((v) => v.includes(id) ? v.filter((i) => i !== id) : [...v, id]);
  // Collections hold references. Removing a reference never deletes the original chat attachment.
  const remove = async () => {
    const removing = ids().filter((id) => allIds().includes(id));
    if (!removing.length) return reset();
    if (isSpaces()) return saveSpaces(spaces().filter((s) => !removing.includes(s.id)));
    if (opened())
      return saveSpaces(spaces().map((s) =>
        s.id !== active() ? s : { ...s, ids: s.ids.filter((id) => !removing.includes(id)) },
      ));
  };
  const createSpace = () => {
    const label = name().trim();
    if (!label) return props.store.showToast("请填写空间名称");
    if (spaces().some((s) => s.name === label)) return props.store.showToast("已有同名空间");
    void saveSpaces([
      { id: "space-" + Date.now(), name: label, ids: ids().filter((id) => allIds().includes(id)) },
      ...spaces(),
    ]);
  };
  const newSpace = () => {
    name.set("");
    popup.set("space");
  };
  const onAdd = () => {
    if (isSpaces()) return newSpace();
    props.onCreate("我想创建" + (mode() === "image" ? "一张" : mode() === "documents" ? "一份" : "一个")
      + category()[1] + "，关于 ");
  };
  const move = () => spaces().length ? popup.set("move") : newSpace();
  const switchMode = (id: Category) => {
    props.search.set("");
    searching.set(false);
    source.set("all");
    mode.set(id);
    reset();
  };
  const toggleSelection = () => { ids.set([]); select.update((v) => !v); };
  const changeTab = (value: boolean) => {
    if (value === media() && mode() === "all") return;
    media.set(value);
    mode.set("all");
  };
  const short = () => windowSize().height <= 500;
  const inset = () => props.compact ? 16 : width() < 540 ? 24 : 64;
  const contentWidth = () => Math.max(1, Math.min(1080, width() - inset() * 2));
  const cardWidth = () => {
    const cols = Math.max(1, Math.floor((contentWidth() + 20) / 260));
    return Math.floor((contentWidth() + 20) / cols) - 20;
  };
  const mediaWidth = () => {
    const gap = props.compact ? 4 : 8;
    const phoneWidth = Math.max(112, Math.min(180, windowSize().height - 182));
    const cols = props.compact ? Math.max(contentWidth() < 300 ? 2 : 3, Math.ceil(contentWidth() / phoneWidth))
      : Math.max(2, Math.round((contentWidth() + gap) / 218));
    return Math.max(1, Math.floor((contentWidth() + gap) / cols) - gap);
  };
  const recent = computed(() =>
    !props.compact && mode() === "documents" && !props.search() && source() === "all" &&
      sort() === "recent" && !select() ? files().find((item) => item.id === props.lastOpenedId) : undefined);
  const documents = computed(() => files().filter((f) => !mediaKind(f) && f !== recent()));
  const tiles = computed(() => files().filter((f) => !!mediaKind(f)));
  const itemProps = (item: LibraryItem) => ({
    store: props.store, item,
    get selecting() { return select(); },
    get selected() { return ids().includes(item.id); },
    get width() { return mediaKind(item) ? mediaWidth() : cardWidth(); },
    onPress: () => select() ? toggle(item.id) : props.onSelect(item),
    onChat: () => props.onThread(item.threadId, item.messageId),
    onAdd: () => { ids.set([item.id]); move(); },
  });
  const empty = () => {
    if (props.search().trim()) return "没有找到相关资料";
    if (opened()) return source() === "all" ? "在文档或影音内容中选择文件，加入这个空间" : "此空间中没有符合筛选条件的资料";
    if (isSpaces()) return "还没有空间";
    if (source() === "user") return "还没有上传过" + (props.compact ? media() ? "影音内容" : "文件" : "这类资料");
    if (source() === "assistant") return "还没有模型生成的" + (props.compact ? media() ? "影音内容" : "文件" : "这类资料");
    if (props.compact) return media() ? "聊天里的图片、视频和音频会显示在这里" : "聊天里生成和上传的文件会显示在这里";
    return mode() === "all" ? "聊天里生成和上传的资料会显示在这里" : "聊天里还没有" + category()[1];
  };

  const grid = (items: LibraryItem[]) => (
    <View class="flex-row flex-wrap gap-5">
      {items.map((item) => <FileCard {...itemProps(item)} />)}
    </View>
  );
  const documentHeading = () => recent() ? "最近" : mode() === "documents" ? "所有文档"
    : mode() === "all" && documents().length ? "文档" : "";
  const sourceFilters = () => (
    <View class="flex-row items-center rounded-full bg-muted p-0.5">
      {sources.map(([id, label]) => (
        <View role="button" accessibilityLabel={label} accessibilityState={{ selected: source() === id }}
          class={source() === id ? "h-6 justify-center rounded-full bg-card px-3 shadow-sm" :
            "h-6 justify-center rounded-full px-3 hover:bg-black/5 dark:hover:bg-white/5"}
          onPress={() => source.set(id)} style={feedback()} activeStyle={pressed()}>
          <Text class={source() === id ? "text-[13px] font-semibold text-foreground" : "text-[13px] text-muted-foreground"}>{label}</Text>
        </View>
      ))}
    </View>
  );
  const mediaHeader = () => props.hasPanel && media() && mode() !== "all" && mode() !== "spaces";
  const splitHeader = () => !props.hasPanel && windowSize().width >= 980;
  const heading = () => opened()?.name ?? (mode() === "all" ? "资源库" : category()[1]);
  const back = () => opened() ? active.set("") : switchMode("all");
  const allSelected = () => ids().length > 0 && ids().length === allIds().length;
  const amount = () => " (" + ids().length + ")";
  return (
    <View testID="library-home" class={props.compact ? "flex-1 bg-background dark:bg-[#050505]" : "flex-1"}
      onLayout={(e) => width.set(e.bounds.size.width)}>
      <View class="flex-1" style={{ paddingHorizontal: inset() }}>
        <View class="mx-auto w-full max-w-[1080px] flex-1">
          {props.compact ? (
            <View class="gap-2.5 pb-2.5">
              <View class="flex-row justify-end pt-3" style={{ height: short() ? 66 : 134 }}>
                <Menu {...menuStyle()} trigger={
                  <View accessibilityLabel="资源库选项" class="size-12 items-center justify-center rounded-full bg-black/5 dark:bg-[#343438]"
                    style={feedback()} activeStyle={pressed()}>
                    <Icon name="dotsH" color={ink()} size={27} strokeWidth={3.2} />
                  </View>
                }>
                  <LibraryAction label="搜索资料" icon="search" run={() => searching.set(true)} />
                  <LibraryAction label="排序" icon="sort" run={() => popup.set("sort")} />
                  <LibraryAction label={select() ? "取消选择" : "选择"} icon="checkSquare" run={toggleSelection} />
                  {!isSpaces() ? <MenuSeparator /> : null}
                  {!isSpaces() ? sources.map(([id, label]) => (
                    <LibraryAction label={label} icon={id === "user" ? "clip" : id === "assistant" ? "wand" : "library"}
                      selected={source() === id} run={() => source.set(id)} />
                  )) : null}
                  <MenuSeparator />
                  <LibraryAction label={mode() === "spaces" ? "返回资源库" : "空间"} icon="folder"
                    run={() => switchMode(mode() === "spaces" ? "all" : "spaces")} />
                </Menu>
              </View>
              {mode() === "spaces" ? (
                <View class="h-14 flex-row items-center gap-2">
                  <RoundButton icon="chevronLeft" label="返回" onPress={back} filled />
                  <Text class="flex-1 text-lg font-bold text-foreground" style={{ numberOfLines: 1 }}>{heading()}</Text>
                  {!opened() ? <Pill icon="plus" label="创建空间" onPress={newSpace} /> : null}
                </View>
              ) : (
                <MediaSwitch media={media()} short={short()} set={changeTab} />
              )}
              {searching() || props.search() ? <LibrarySearch search={props.search} close={() => searching.set(false)} /> : null}
              {!isSpaces() && source() !== "all" ? (
                <View class="flex-row"><Pill icon="close" label={source() === "user" ? "我上传的" : "模型生成"}
                  onPress={() => source.set("all")} /></View>
              ) : null}
            </View>
          ) : (
            <View class={short() ? "gap-3 pb-3" : mediaHeader() ? "gap-5 pb-7" : "gap-5 pb-5"}
              style={{ paddingTop: props.hasPanel ? short() ? 20 : 44 : 60 }}>
              <View class="h-9 flex-row items-center gap-2">
                {opened() ? <RoundButton icon="chevronLeft" label="返回空间" onPress={back} filled /> : null}
                {splitHeader() && !opened() ? (
                  <View class="flex-1 flex-row items-center gap-1" role="button" accessibilityLabel="文件分类"
                    style={feedback()} activeStyle={pressed()} onPress={props.onPanel}>
                    <Text class="shrink text-[32px] font-bold leading-9 text-foreground" style={{ numberOfLines: 1 }}>{heading()}</Text>
                    <Icon name="chevronDown" color={secondary()} size={16} />
                  </View>
                ) : (
                  <Text class="flex-1 text-[32px] font-bold leading-9 text-foreground" style={{ numberOfLines: 1 }}>{heading()}</Text>
                )}
                {mediaHeader() ? sourceFilters() : null}
                <Pill label={select() ? "取消选择" : "选择"} onPress={toggleSelection} />
                <RoundButton icon="sort" label="排序" onPress={() => popup.set("sort")} filled />
                {!select() && mode() !== "all" && !opened() ? (
                  contentWidth() < 460 ? (
                    <View role="button" accessibilityLabel={"创建" + category()[1]} onPress={onAdd}
                      class="size-9 items-center justify-center rounded-full bg-primary hover:opacity-85"
                      style={feedback()} activeStyle={pressed()}>
                      <Icon name="plus" size={21} color="#fff" />
                    </View>
                  ) : <Pill icon="plus" label={"创建" + category()[1]} onPress={onAdd} primary />
                ) : null}
              </View>
              {!props.hasPanel && isSpaces() ? <LibrarySearch search={props.search} /> : null}
              {!isSpaces() && !mediaHeader() ? (
                <View class="flex-row items-center justify-between gap-2">
                  {!props.hasPanel ? <View class="flex-1"><LibrarySearch search={props.search} /></View> : (
                    <Text class="flex-1 text-[18px] font-bold leading-7 text-foreground"
                      style={{ numberOfLines: 1 }}>{documentHeading()}</Text>
                  )}
                  {sourceFilters()}
                </View>
              ) : null}
            </View>
          )}
          {select() ? (
            <View class="flex-row flex-wrap items-center gap-2 pb-3">
              <Pill label={allSelected() ? "取消全选" : "全选"} onPress={() => ids.set(allSelected() ? [] : allIds())} />
              {ids().length && mode() === "spaces" ? (
                <Pill label={(opened() ? "移出" : "删除") + amount()} onPress={() => popup.set("delete")} />
              ) : ids().length ? <Pill label="加入空间" onPress={move} /> : null}
              {props.compact ? <Pill label="取消选择" onPress={reset} /> : null}
            </View>
          ) : null}
          <Scroll testID="library-list" ref={(ref) => { scroller = ref; }} class="flex-1" contentClass={allIds().length ? "pb-6" : "flex-1 justify-center pb-6"} smoothWheel>
            {!allIds().length ? (
              <View class="items-center justify-center gap-3 px-5 py-12">
                <Icon name={props.search() ? "search" : isSpaces() || opened() ? "folder" :
                  props.compact ? media() ? "photo" : "doc" : category()[2]} color={secondary()} size={32} />
                <Text class="text-center text-[15px] leading-6 text-muted-foreground">{empty()}</Text>
              </View>
            ) : isSpaces() ? (
              <View class="flex-row flex-wrap gap-5">
                {visibleSpaces().map((space) => (
                  <View role="button" accessibilityLabel={space.name} class="h-24 flex-row items-center gap-3 rounded-[18px] border border-border bg-card px-4 hover:bg-muted"
                    style={{ ...feedback(), width: props.compact ? contentWidth() : cardWidth() }}
                    activeStyle={pressed()} onPress={() => {
                      if (select()) return toggle(space.id);
                      props.search.set("");
                      active.set(space.id);
                    }}>
                    {select() ? <Mark selected={ids().includes(space.id)} /> : <Icon name="folder" color={ink()} size={26} />}
                    <View class="flex-1 gap-1">
                      <Text class="text-base font-semibold text-foreground" style={{ numberOfLines: 1 }}>{space.name}</Text>
                      <Text class="text-sm text-muted-foreground">{props.store.library().filter((f) => space.ids.includes(f.id)).length} 个文件</Text>
                    </View>
                  </View>
                ))}
              </View>
            ) : props.compact && !media() ? files().map((item) => <FileRow {...itemProps(item)} />) : (
              <View>
                {!props.hasPanel && !props.compact && documentHeading() ? (
                  <Text class="mb-4 text-[18px] font-bold leading-7 text-foreground">{documentHeading()}</Text>
                ) : null}
                {recent() ? grid([recent()!]) : null}
                {recent() && documents().length ? (
                  <Text class="mb-5 mt-6 text-[18px] font-bold leading-7 text-foreground">所有文档</Text>
                ) : null}
                {documents().length ? grid(documents()) : null}
                {tiles().length ? (
                  <View>
                    {documents().length ? (
                      <Text class="mb-5 mt-6 text-[18px] font-bold leading-7 text-foreground">影音内容</Text>
                    ) : null}
                    <View class={props.compact ? "flex-row flex-wrap gap-1" : "flex-row flex-wrap gap-2"}>
                      {tiles().map((item) => <MediaTile {...itemProps(item)} compact={props.compact} />)}
                    </View>
                  </View>
                ) : null}
              </View>
            )}
          </Scroll>
        </View>
      </View>
      {popup() === "sort" ? (
        <View class="absolute inset-0">
          <View
            role="button"
            accessibilityLabel="关闭排序菜单"
            class="absolute inset-0 bg-black/10"
            style={enter("scrim")}
            onPress={dismiss}
          />
          <View
            class="absolute top-[92px] w-[196px] gap-1 rounded-2xl bg-card p-2 shadow-lg"
            style={{ ...enter("popup"), transformOrigin: "top right", right: inset() }}
          >
            {(
              [
                ["recent", "最近创建"],
                ["name", "名称"],
                ["size", isSpaces() ? "文件数量" : "文件大小"],
              ] as const
            ).map(([k, label]) => (
              <ActionRow
                label={label}
                active={sort() === k}
                onPress={() => {
                  sort.set(k);
                  dismiss();
                }}
              />
            ))}
          </View>
        </View>
      ) : null}
      {popup() && popup() !== "sort" ? (
        <ModalSheet
          accessibilityLabel={
            popup() === "space"
              ? "创建空间"
              : popup() === "move"
                ? "加入空间"
                : opened()
                  ? "从空间移出"
                  : "确认删除"
          }
          role={popup() !== "space" && popup() !== "move" ? "alertdialog" : "dialog"}
          onCancel={dismiss}
          animation="none"
          backdropClass="bg-black/10"
          backdropStyle={enter("scrim")}
          style={enter("dialog")}
          class="m-auto w-[92%] max-w-[390px] gap-4 rounded-[28px] bg-background p-6 shadow-xl"
        >
          <View class="flex-row items-center justify-between">
            <Text class="text-lg font-bold text-foreground">
              {popup() === "space"
                ? "创建空间"
                : popup() === "move"
                  ? "加入空间"
                  : opened()
                    ? "从空间移出"
                    : "确认删除"}
            </Text>
            <RoundButton label="取消操作" icon="close" size={28} elevated glyph={14} onPress={dismiss} />
          </View>
          {popup() === "space" ? (
            <View class="gap-3">
              <Input
                autoFocus
                testID="space-name"
                class="h-11 rounded-xl bg-muted px-3 text-base text-foreground"
                placeholder="空间名称"
                value={name()}
                onChange={(e) => name.set(e.value)}
                onSubmit={createSpace}
              />
              <Pill label="创建" primary large onPress={createSpace} />
            </View>
          ) : popup() === "move" ? (
            <Scroll style={{ maxHeight: windowSize().height / 2 }}>
              {spaces().map((s) => (
                <ActionRow
                  icon="folder"
                  label={s.name}
                  onPress={() =>
                    void saveSpaces(
                      spaces().map((t) =>
                        t.id === s.id ? { ...t, ids: [...new Set([...t.ids, ...ids()])] } : t,
                      ),
                    )
                  }
                />
              ))}
              <ActionRow icon="plus" label="新建空间" onPress={newSpace} />
            </Scroll>
          ) : (
            <View class="gap-3">
              <Text class="text-sm text-foreground">
                {isSpaces()
                  ? "删除选中空间，保留所有原文件。"
                  : "移出选中的文件，原文件仍保留在资源库中。"}
              </Text>
              <Pill label="确定" onPress={() => void remove()} primary />
            </View>
          )}
        </ModalSheet>
      ) : null}
    </View>
  );
}
