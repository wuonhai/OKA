import { colorScheme, computed, createMotion, effect, List, reduceMotion, safeAreaInsets, Scroll, signal, Text, View, windowSize, type ListRef, type ScrollRef } from "nsh";
import { Menu, TextView } from "nsh/base";
import { FileTypeIcon, Icon, type IconName } from "../design/icons";
import { enter, feedback, pressed, resizePanes } from "../design/motion";
import { LibraryAction, mediaKind, menuStyle } from "./LibraryItems";
import { MediaViewer } from "./MediaViewer";
import type { OkaStore } from "../client/okaClient";
import type { LibraryItem } from "../client/library";
import type { Artifact, ContextRef, DocumentPreviewPayload, SheetPreviewPage } from "../protocol/types";

const ink = () => colorScheme() === "dark" ? "#fafafa" : "#242526";

export function PreviewModal(props: {
  store: OkaStore;
  left: number;
  split: boolean;
  canSplit: boolean;
  onToggleSplit: () => void;
  onOpen: (item: LibraryItem) => void;
  onOrigin: (item: LibraryItem) => void;
  onDiscuss: (item: LibraryItem, text: string, contextRef?: ContextRef) => void;
  artifact: Artifact;
  preview: DocumentPreviewPayload;
  toast?: string | null;
  onClose: () => void;
  onCopyTsv: (tsv: string) => void;
  onDownload: () => void;
}) {
  const activePreview = signal<DocumentPreviewPayload>(props.preview);
  const sheetLoading = signal(false);
  let sheetReqSeq = 0;
  let lastArtifactId = props.artifact.id;
  effect(() => {
    const artId = props.artifact.id;
    activePreview.set(props.preview);
    if (artId !== lastArtifactId) {
      lastArtifactId = artId;
      current.set(1);
      original.set(false);
    }
  });

  const sidebar = signal(true);
  const current = signal(1);
  const zoom = signal(100);
  const paper = createMotion();
  const item = () => "source" in props.artifact ? props.artifact as LibraryItem : undefined;
  const upload = () => item()?.source === "user";
  const original = signal(false);
  const markdown = () => /\.(md|markdown)$/i.test(props.artifact.title);
  const isText = () => activePreview().mode === "text" && !activePreview().sheet;
  const magnify = (value: number) => {
    resizePanes();
    zoom.set(Math.min(200, Math.max(60, value)));
  };
  const width = signal(0);
  const insets = safeAreaInsets();
  const pane = () => windowSize().width - props.left - insets().left - insets().right;
  const wide = () => pane() >= 760;
  const pdf = () => activePreview().mode === "pdf_pages";
  const sheet = () => activePreview().sheet;
  const media = () => props.artifact.kind === "video" || props.artifact.kind === "image";
  const available = () => !media() && !!(sheet() || activePreview().text?.trim());
  const pages = computed(() => upload() ? [activePreview().text] : activePreview().text?.split("\f") ?? []);
  const total = () => Math.max(1, pages().length, activePreview().pageCount ?? props.artifact.pageCount ?? 1);
  const body = () => upload() ? activePreview().text : pages()[current() - 1]?.trim();
  const scale = () => zoom() / 100;
  const padding = () => isText() ? 0 : wide() ? 24 : 10;
  const paperWidth = () => Math.max(200, Math.min(width() - 2 * padding(), 750)) * scale();
  const fileType = () => props.artifact.title.split(".").pop()?.toUpperCase() ?? props.artifact.mime;
  let vertical: ScrollRef | undefined;
  let horizontal: ScrollRef | undefined;
  let thumbs: ListRef | undefined;

  async function loadSheetPage(sheetIndex: number, offset: number) {
    const seq = ++sheetReqSeq;
    sheetLoading.set(true);
    try {
      const next = await props.store.previewArtifact(props.artifact, { sheetIndex, offset, limit: 50 });
      if (seq !== sheetReqSeq) return;
      activePreview.set(next);
    } catch {
      if (seq === sheetReqSeq) props.store.showToast("切换工作表失败");
    } finally {
      if (seq === sheetReqSeq) sheetLoading.set(false);
    }
  }

  function buildContextRef(): ContextRef {
    const s = sheet();
    const curItem = item();
    if (pdf()) {
      return {
        kind: "artifact",
        id: props.artifact.id,
        threadId: curItem?.threadId,
        messageId: curItem?.messageId,
        label: props.artifact.title,
        page: current(),
      };
    }
    if (s) {
      const sheetName = s.sheetNames[s.sheetIndex] ?? "Sheet1";
      const startRow = s.offset + 1;
      const endRow = Math.max(startRow, s.offset + s.rows.length);
      return {
        kind: "artifact",
        id: props.artifact.id,
        threadId: curItem?.threadId,
        messageId: curItem?.messageId,
        label: props.artifact.title,
        sheetName,
        cellRange: `${sheetName}!R${startRow}:R${endRow}`,
      };
    }
    return {
      kind: "artifact",
      id: props.artifact.id,
      threadId: curItem?.threadId,
      messageId: curItem?.messageId,
      label: props.artifact.title,
    };
  }

  function go(page: number) {
    if (page < 1 || page > total() || page === current()) return;
    void paper.play({ duration: 170, easing: "easeOut", keyframes: {
      opacity: [0.65, 1], translateX: [page > current() ? 9 : -9, 0],
    } });
    current.set(page);
    if (wide() && sidebar()) thumbs?.scrollToIndex({ index: page - 1, viewPosition: 0.5, animated: !reduceMotion() });
    vertical?.scrollTo({ y: 0, animated: false });
    horizontal?.scrollTo({ x: 0, animated: false });
  }

  function controls() {
    return (
      <View class="flex-row items-center gap-1">
        {pdf() ? (
          <View class="flex-row items-center">
            <Button icon="chevronLeft" label="上一页" onPress={() => go(current() - 1)} disabled={current() <= 1} />
            <Text class="min-w-12 text-center text-[13px] text-foreground">{current()} / {total()}</Text>
            <Button icon="chevronRight" label="下一页" onPress={() => go(current() + 1)} disabled={current() >= total()} />
          </View>
        ) : null}
        {sheet() ? (
          <Button icon="copy" label="复制 TSV" showLabel onPress={() => {
            const s = sheet()!;
            props.onCopyTsv([s.headers, ...s.rows].map((r) => r.join("\t")).join("\n"));
          }} />
        ) : null}
        <View class="flex-row items-center">
          <Button icon="zoomOut" label="缩小" onPress={() => magnify(zoom() - 10)} disabled={zoom() <= 60} />
          <View role="button" hitSlop={4} accessibilityLabel="重置缩放" onPress={() => magnify(100)}
            class="h-8 w-12 justify-center rounded-full hover:bg-muted">
            <Text class="text-center text-[13px] text-foreground">{zoom()}%</Text>
          </View>
          <Button icon="zoomIn" label="放大" onPress={() => magnify(zoom() + 10)} disabled={zoom() >= 200} />
        </View>
      </View>
    );
  }

  const primary = () =>
    !!item() &&
    (!!activePreview().imageUrl ||
      (["audio", "video"].includes(mediaKind(item()!) ?? "") &&
        (!!item()?.attachmentId ||
          (props.store.connected() && !props.store.bootstrap().isMock && activePreview().mode !== "download_only"))));
  const copy = () => void props.onCopyTsv(activePreview().text ?? "");
  const discuss = () => {
    if (!item()) return;
    props.onDiscuss(item()!, "", buildContextRef());
  };
  const options = () => (
    <Menu {...menuStyle()} trigger={<View hitSlop={4} class="size-9 items-center justify-center rounded-full hover:bg-muted"
      accessibilityLabel="预览选项"><Icon name="dotsH" size={20} color={ink()} /></View>}>
      {markdown() && available() ? <LibraryAction label={original() ? "阅读模式" : "查看源代码"} icon="doc"
        run={() => original.set(!original())} /> : null}
      {activePreview().text ? <LibraryAction label="复制" icon="copy" run={copy} /> : null}
      {item()?.downloadable !== false ? <LibraryAction label="保存文件" icon="download" run={props.onDownload} /> : null}
      {item() ? <LibraryAction label="在聊天中讨论" icon="chat" run={discuss} /> : null}
      {isText() ? <LibraryAction label="放大" icon="zoomIn" run={() => magnify(zoom() + 10)} /> : null}
      {isText() ? <LibraryAction label="缩小" icon="zoomOut" run={() => magnify(zoom() - 10)} /> : null}
    </Menu>
  );
  return (
    <View testID="file-viewer" class="absolute inset-y-0 right-0 bg-card"
      style={{ left: primary() ? 0 : props.left, paddingLeft: insets().left, paddingRight: insets().right }}>
      {primary() ? (
        <MediaViewer item={item()!} store={props.store} src={activePreview().imageUrl}
          onOpen={props.onOpen} onOrigin={props.onOrigin} onDiscuss={props.onDiscuss}
          onClose={props.onClose} onDownload={props.onDownload} />
      ) : (
        <View class="flex-1 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]"
          style={reduceMotion() ? undefined : createMotion({ enter: {
            duration: 105, easing: "easeOut", keyframes: { opacity: [0.6, 1] },
          } }).style}>
          <View class={wide() ? "h-[60px] flex-row items-center gap-2 bg-background px-3" : "h-14 flex-row items-center gap-1 bg-background px-2"}>
            {props.canSplit ? <Button label={props.split ? "收起预览聊天" : "展开预览聊天"} icon="sidebar"
              onPress={props.onToggleSplit} /> : null}
            {wide() && pdf() && available() ? (
              <Button label={sidebar() ? "隐藏缩略图" : "显示缩略图"} icon="doc"
                onPress={() => { resizePanes(); sidebar.update((v) => !v); }} />
            ) : null}
            {!wide() && !props.canSplit ? <Button label="关闭预览" icon="chevronLeft" onPress={props.onClose} /> : null}
            <Text class="flex-1 text-[16px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>{props.artifact.title}</Text>
            {wide() && available() && !isText() ? controls() : null}
            {item() ? <Button label="查看原消息" icon="chat" showLabel={pane() >= 455}
              onPress={() => props.onOrigin(item()!)} /> : null}
            {options()}
            {wide() || props.canSplit ? <Button label="关闭预览" icon="close" onPress={props.onClose} /> : null}
          </View>
          {!wide() && available() && !isText() ? (
            <View class="items-center border-b border-border py-1">{controls()}</View>
          ) : null}
          <View class={isText() ? "flex-1 flex-row bg-card" : "flex-1 flex-row bg-[#f2f3f4] dark:bg-[#141415]"}>
            {wide() && pdf() && sidebar() && available() ? (
              <List ref={(ref) => { thumbs = ref; }} class="w-[148px] border-r border-border bg-background"
                contentClass="py-4" each={Array.from({ length: total() }, (_, i) => i + 1)}
                estimatedItemSize={160} initialScrollIndex={current() > 1 ? current() - 1 : undefined} scrollbar={false}>
                {(page) => (
                  <View role="button" accessibilityLabel={`第 ${page()} 页`} onPress={() => go(page())}
                    class="items-center gap-2 pb-4">
                      <View style={feedback()} class={current() === page()
                      ? "h-[124px] w-[94px] gap-1 rounded-lg border-2 border-primary bg-white p-2 shadow-sm"
                      : "h-[124px] w-[94px] gap-1 rounded-lg border border-border bg-white p-2 hover:border-primary"}>
                      <Text class="text-[6px] font-bold text-[#111112]" style={{ numberOfLines: 2 }}>
                        {pages()[page() - 1]?.split("\n")[0]?.replace(/^# +/, "") || String(page())}
                      </Text>
                      <Text class="text-[5px] leading-[7px] text-[#626467]" style={{ numberOfLines: 11 }}>
                        {pages()[page() - 1]?.split("\n").slice(1).join("\n").trim() ?? ""}
                      </Text>
                    </View>
                    <Text class={current() === page() ? "text-xs font-semibold text-primary" : "text-xs text-muted-foreground"}>
                      {page()}
                    </Text>
                  </View>
                )}
              </List>
            ) : null}
            <View class="flex-1" onLayout={(e) => width.set(e.bounds.size.width)}>
              {sheet() ? (
                <Sheet
                  sheet={sheet()!}
                  width={width()}
                  scale={scale()}
                  loading={sheetLoading()}
                  onSelectSheet={(idx) => void loadSheetPage(idx, 0)}
                  onPageRows={(offset) => void loadSheetPage(sheet()!.sheetIndex, offset)}
                />
              ) : available() && body() ? (
                <Scroll ref={(ref) => { vertical = ref; }} class="flex-1" smoothWheel>
                  <Scroll horizontal ref={(ref) => { horizontal = ref; }}
                    contentStyle={{ paddingVertical: padding(), paddingHorizontal: Math.max(padding(), (width() - paperWidth()) / 2) }}>
                    <View testID="preview-page" class={isText() ? "bg-card" : "rounded-[5px] bg-white shadow-sm"} style={{
                      ...paper.style,
                      width: paperWidth(),
                      minHeight: paperWidth() * 1.28,
                      padding: (isText() ? 20 : wide() ? 52 : 20) * scale(),
                      paddingTop: (isText() && wide() ? 72 : wide() ? 52 : 20) * scale(),
                    }}>
                      {upload() && (!markdown() || original()) ? (
                        <Text testID="uploaded-text" style={{ userSelect: "text", fontSize: 16 * scale(), lineHeight: 27 * scale(), color: isText() ? ink() : "#303133" }}>
                          {body()}
                        </Text>
                      ) : <TextView markdown={body()} selectable
                        options={{ preserveLineBreaks: true, html: false, images: false, links: false }}
                        styles={{
                          root: { color: isText() ? ink() : "#202124", fontSize: 16 * scale(), lineHeight: 27 * scale(), gap: 14 * scale() },
                          paragraph: { color: isText() ? ink() : "#303133", fontSize: 16 * scale(), lineHeight: 27 * scale() },
                          heading1: { color: isText() ? ink() : "#111112", fontSize: (wide() ? 28 : 22) * scale(), lineHeight: 38 * scale() },
                          heading2: { color: isText() ? ink() : "#111112", fontSize: 20 * scale(), lineHeight: 30 * scale() },
                        }} />}
                      {pdf() ? (
                        <View class="mt-auto flex-row justify-between gap-3 pt-9">
                          <Text class="flex-1 text-[#656568]" style={{ numberOfLines: 1, fontSize: 12 * scale() }}>
                            {props.artifact.taskTitle}
                          </Text>
                          <Text class="text-[#656568]" style={{ fontSize: 12 * scale() }}>{current()}</Text>
                        </View>
                      ) : null}
                    </View>
                  </Scroll>
                </Scroll>
              ) : (
                <View class="flex-1 items-center justify-center gap-3 px-5">
                  <FileTypeIcon filename={props.artifact.title} size={54} />
                  <Text class="text-[16px] font-medium text-foreground">{item()?.metadataOnly || upload() ? "仅显示文件信息" : pdf() ? "此页暂无预览" : "暂无预览"}</Text>
                  <Text class="text-center text-sm text-muted-foreground">{fileType()} · {props.artifact.mime}</Text>
                  {item()?.downloadable ? <Button label="保存原件" icon="download" showLabel onPress={props.onDownload} /> : null}
                  {item() ? (
                    <Text class="text-center text-sm text-muted-foreground" style={{ numberOfLines: 2 }}>
                      {upload() ? "我上传的" : "模型生成"} · {item()?.threadTitle}
                    </Text>
                  ) : null}
                </View>
              )}
            </View>
          </View>
          {props.toast ? (
            <View class="absolute bottom-8 left-4 right-4 items-center" style={{ pointerEvents: "none" }}>
              <View class="rounded-2xl bg-foreground px-4 py-2.5 shadow-lg" style={enter("toast")}>
                <Text class="text-sm text-background">{props.toast}</Text>
              </View>
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
}

function Sheet(props: {
  sheet: SheetPreviewPage;
  width: number;
  scale: number;
  loading: boolean;
  onSelectSheet: (sheetIndex: number) => void;
  onPageRows: (offset: number) => void;
}) {
  const columns = () => props.sheet.headers.length;
  const hasMultipleSheets = () => props.sheet.sheetNames.length > 1;
  const canPrevRows = () => props.sheet.offset > 0 && !props.loading;
  const canNextRows = () => props.sheet.offset + props.sheet.rows.length < props.sheet.totalRows && !props.loading;
  return (
    <View class="flex-1 bg-card">
      <Scroll class="flex-1" smoothWheel>
        <Scroll horizontal>
          <View style={{ width: Math.max(props.width, (columns() * 134 + 40) * props.scale) }}>
            {[props.sheet.headers, ...props.sheet.rows].map((row, index) => (
              <View class={index ? "flex-row border-b border-border" : "flex-row border-b border-border bg-muted"}>
                <Text class="border-r border-border bg-muted text-center text-muted-foreground"
                  style={{ width: 40 * props.scale, paddingVertical: 12 * props.scale, fontSize: 13 * props.scale }}>
                  {index ? props.sheet.offset + index : ""}
                </Text>
                {row.map((value) => (
                  <Text class={index
                    ? "flex-1 border-r border-border text-foreground"
                    : "flex-1 border-r border-border font-semibold text-foreground"}
                    style={{ padding: 12 * props.scale, fontSize: 14 * props.scale }}>
                    {value}
                  </Text>
                ))}
              </View>
            ))}
          </View>
        </Scroll>
      </Scroll>
      <View class="min-h-12 flex-row flex-wrap items-center justify-between gap-2 border-t border-border px-3 py-1.5">
        <Scroll horizontal scrollbar={false} class="flex-1" contentClass="flex-row items-center gap-1.5">
          {hasMultipleSheets() ? (
            props.sheet.sheetNames.map((name, idx) => {
              const selected = idx === props.sheet.sheetIndex;
              return (
                <View
                  role="button"
                  testID={"sheet-tab-" + idx}
                  accessibilityLabel={"工作表 " + name}
                  accessibilityState={{ selected }}
                  disabled={props.loading}
                  onPress={() => { if (!selected) props.onSelectSheet(idx); }}
                  style={feedback()}
                  activeStyle={pressed()}
                  class={
                    selected
                      ? "h-8 justify-center rounded-full bg-foreground px-3"
                      : "h-8 justify-center rounded-full bg-muted px-3 hover:opacity-80"
                  }
                >
                  <Text class={selected ? "text-xs font-semibold text-background" : "text-xs text-foreground"}>
                    {name}
                  </Text>
                </View>
              );
            })
          ) : (
            <Text class="text-sm font-medium text-foreground" style={{ numberOfLines: 1 }}>
              {props.sheet.sheetNames[props.sheet.sheetIndex]}
            </Text>
          )}
        </Scroll>
        <View class="flex-row items-center gap-2">
          {props.sheet.totalRows > props.sheet.rows.length ? (
            <View class="flex-row items-center gap-1">
              <Button
                icon="chevronLeft"
                label="上一页行"
                disabled={!canPrevRows()}
                onPress={() => props.onPageRows(Math.max(0, props.sheet.offset - 50))}
              />
              <Text class="text-xs text-muted-foreground">
                {props.sheet.offset + 1}-{props.sheet.offset + props.sheet.rows.length} / {props.sheet.totalRows}
              </Text>
              <Button
                icon="chevronRight"
                label="下一页行"
                disabled={!canNextRows()}
                onPress={() => props.onPageRows(props.sheet.offset + 50)}
              />
            </View>
          ) : (
            <Text class="text-xs text-muted-foreground">{props.sheet.totalRows} 行 · {columns()} 列</Text>
          )}
        </View>
      </View>
    </View>
  );
}

function Button(props: {
  label: string;
  icon: IconName;
  disabled?: boolean;
  showLabel?: boolean;
  onPress: () => void;
}) {
  return (
    <View role="button" hitSlop={4} accessibilityLabel={props.label} disabled={props.disabled} onPress={props.onPress}
      style={feedback()} activeStyle={pressed()}
      class="h-9 min-w-9 flex-row items-center justify-center gap-1.5 rounded-full px-2 hover:bg-muted disabled:opacity-30">
      <Icon name={props.icon} size={18} color={ink()} />
      {props.showLabel ? <Text class="text-sm text-foreground">{props.label}</Text> : null}
    </View>
  );
}
