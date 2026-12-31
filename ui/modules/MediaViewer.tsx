import { cleanup, computed, createMotion, effect, Image, keyboardFrame, reduceMotion, Scroll, signal, Text, Video,
  safeAreaInsets, View, windowSize, type ScrollRef } from "nsh";
import { Dialog, Input, Menu } from "nsh/base";
import type { OkaStore } from "../client/okaClient";
import type { LibraryItem } from "../client/library";
import { Icon, type IconName } from "../design/icons";
import { feedback, pressed } from "../design/motion";
import { LibraryAction, LocalPhoto, menuStyle, mediaKind } from "./LibraryItems";

import type { ContextRef } from "../protocol/types";

type GalleryProps = {
  store: OkaStore;
  item: LibraryItem;
  src?: string;
  onOpen: (item: LibraryItem) => void;
  onOrigin: (item: LibraryItem) => void;
  onDiscuss: (item: LibraryItem, text: string, contextRef?: ContextRef) => void;
  onClose: () => void;
  onDownload: () => void;
};

function IconButton(props: { icon: IconName; label: string; press: () => void }) {
  return (
    <View role="button" hitSlop={2} accessibilityLabel={props.label} onPress={props.press}
      class="size-10 items-center justify-center rounded-full bg-white/10 hover:bg-white/20"
      style={feedback()} activeStyle={pressed()}>
      <Icon name={props.icon} size={19} color="#fff" />
    </View>
  );
}

export function MediaViewer(props: GalleryProps) {
  const insets = safeAreaInsets();
  const height = () => windowSize().height;
  const desktop = () => windowSize().width >= 760 && height() >= 500;
  const landscape = () => height() < 500;
  const gallery = computed(() => props.store.library().filter(item =>
    mediaKind(item) === mediaKind(props.item) && (item.attachmentId || item.id === props.item.id)));
  const zoom = signal(1);
  const frame = signal({ width: 1, height: 1 });
  const note = signal("");
  const failed = signal(false);
  const video = signal("");
  const picture = () => props.item.kind === "image";
  let viewport: ScrollRef | undefined;
  const open = createMotion();
  effect(() => {
    const item = props.item;
    zoom.set(1);
    note.set("");
    failed.set(false);
    video.set("");
    viewport?.zoomTo({ scale: 1, animated: false });
    if (!reduceMotion()) void open.play({
      duration: 135, easing: [0.2, 0.8, 0.24, 1], keyframes: { opacity: [0.42, 1], scale: [0.96, 1] },
    });
    if (item.kind === "image") return;
    let disposed = false;
    let url = "";
    void (async () => {
      if (item.attachmentId) {
        const file = await props.store.readLibraryFile(item);
        return file ? new Blob([await file.arrayBuffer()], { type: file.type || item.mime || "video/mp4" }) : null;
      }
      const res = await props.store.readArtifactBytes(item);
      return res ? new Blob([res.bytes], { type: res.mime || "video/mp4" }) : null;
    })()
      .then((blob) => {
        if (disposed) return;
        if (!blob) return failed.set(true);
        url = URL.createObjectURL(blob);
        video.set(url);
      })
      .catch(() => {
        if (!disposed) failed.set(true);
      });
    return () => { disposed = true; if (url) URL.revokeObjectURL(url); };
  });
  cleanup(() => { void open.stop(); });
  function magnify(amount: number) {
    viewport?.zoomTo({ scale: Math.min(5, Math.max(1, zoom() + amount)), animated: !reduceMotion(),
      x: frame().width / 2, y: frame().height / 2 });
  }
  const discuss = () => props.onDiscuss(props.item, note().trim(), {
    kind: "artifact",
    id: props.item.id,
    threadId: props.item.threadId,
    messageId: props.item.messageId,
    label: props.item.title,
  });
  const thumbs = () => (
    <Scroll horizontal={!desktop()} scrollbar={false} class={desktop() ? "w-[108px] pt-6" : "mx-3 h-[66px]"}
      contentClass={desktop() ? "items-center gap-3 pb-5" : "flex-row items-center gap-2"}>
      {gallery().map((item) => (
        <View role="button" accessibilityLabel={"预览 " + item.title}
          accessibilityState={{ selected: props.item.id === item.id }}
          onPress={() => { if (props.item.id !== item.id) props.onOpen(item); }}
          style={feedback()} activeStyle={pressed()}
          class={(desktop() ? "size-[68px] rounded-[18px]" : "size-14 rounded-[15px]") +
            (props.item.id === item.id ? " border-2 border-white p-0.5" : " border-2 border-transparent p-0.5 opacity-60 hover:opacity-100")}>
          <View class="flex-1 items-center justify-center overflow-hidden rounded-[13px] bg-white/15">
            {item.kind === "image" ? <LocalPhoto store={props.store} item={item} small /> :
              <Icon name="video" color="#ffffff" size={22} />}
          </View>
        </View>
      ))}
    </Scroll>
  );
  return (
    <Dialog animation={reduceMotion() ? "none" : "fade"} autoFocus={false} onCancel={props.onClose}
      accessibilityLabel={props.item.title} backdropClass="bg-black"
      class="w-full flex-1 overflow-hidden bg-[#0e0e10] pt-[env(safe-area-inset-top)]"
      style={{ paddingBottom: Math.max(0, keyboardFrame().height), paddingLeft: insets().left, paddingRight: insets().right }}>
      {props.src && !failed() ? (
        <Image src={props.src} class="absolute inset-0 size-full" blurRadius={56} fadeDuration={0}
          style={{ objectFit: "cover", scale: 1.15, opacity: 0.26, pointerEvents: "none" }} />
      ) : null}
      <View class={landscape() ? "h-12 flex-row items-center gap-2 px-3" : "h-[68px] flex-row items-center gap-3 px-5"}>
        <IconButton icon="close" label="关闭预览" press={props.onClose} />
        <View class="flex-1" />
        {picture() && !failed() && desktop() ? <>
          <IconButton icon="zoomOut" label="缩小" press={() => magnify(-0.5)} />
          <IconButton icon="zoomIn" label="放大" press={() => magnify(0.5)} />
        </> : null}
        <Menu {...menuStyle()} trigger={<View hitSlop={2} class="size-10 items-center justify-center rounded-full bg-white/10 hover:bg-white/20"
          accessibilityLabel="预览选项"><Icon name="dotsH" color="#fff" size={21} /></View>}>
          {props.item.downloadable ? <LibraryAction label="保存文件" icon="download" run={props.onDownload} /> : null}
          <LibraryAction label="在聊天中讨论" icon="chat" run={discuss} />
        </Menu>
        <View role="button" hitSlop={2} accessibilityLabel="查看原消息" onPress={() => props.onOrigin(props.item)}
          class="h-10 justify-center rounded-full bg-white px-4" style={feedback()} activeStyle={pressed()}>
          <Text class="text-[14px] font-semibold text-[#151515]">查看原消息</Text>
        </View>
      </View>
      <View class="flex-1 flex-row">
        {desktop() && gallery().length > 1 ? thumbs() : null}
        <View class="flex-1 items-center">
          <View class={desktop() ? "mx-4 w-full max-w-[1040px] flex-1 px-6" : "w-full flex-1"}
            style={open.style}>
            {failed() ? (
              <View class="flex-1 items-center justify-center gap-2 px-5">
                <Text class="text-[16px] font-semibold text-white">{props.item.title}</Text>
                <Text class="text-sm text-white/70">此格式无法在当前设备上预览</Text>
                {props.item.downloadable ? <IconButton icon="download" label="另存原件" press={props.onDownload} /> : null}
              </View>
            ) : picture() && props.src ? (
              <Scroll ref={(ref) => { viewport = ref; }} class="flex-1 overflow-hidden rounded-[22px]" centerContent
                scrollbar={false} maximumZoomScale={5} onLayout={(e) => frame.set(e.bounds.size)}
                onScroll={(e) => zoom.set(e.zoomScale)}>
                <Image testID="library-image" src={props.src} style={{ ...frame(), objectFit: "contain" }}
                  fadeDuration={0} onError={() => failed.set(true)} />
              </Scroll>
            ) : video() ? (
              <Video testID="library-video" src={video()} controls paused class="flex-1" onError={() => failed.set(true)} />
            ) : null}
          </View>
          {!desktop() && gallery().length > 1 && !landscape() && !keyboardFrame().height ? thumbs() : null}
          {!landscape() ? (
            <View class="w-full max-w-[800px] px-4 py-3">
              <View class="h-14 flex-row items-center gap-3 rounded-full bg-white/10 px-4">
                <Icon name="chat" color="#ccccce" size={19} />
                <Input value={note()} onChange={(e) => note.set(e.value)} onSubmit={discuss}
                  testID="media-note" accessibilityLabel="描述更改" class="flex-1 text-[16px] text-white"
                  style={{ placeholderColor: "#b7b7b8" }} placeholder="描述你想要的更改…" />
                <IconButton icon="newChat" label="带入聊天" press={discuss} />
              </View>
            </View>
          ) : null}
        </View>
      </View>
      {props.store.toast() ? <Text class="absolute bottom-20 self-center rounded-full bg-black/80 px-4 py-2 text-sm text-white">{props.store.toast()}</Text> : null}
      <View class="pb-[env(safe-area-inset-bottom)]" />
    </Dialog>
  );
}
