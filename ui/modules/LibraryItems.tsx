import { colorScheme, computed, effect, Image, reduceMotion, signal, Text, untracked, View } from "nsh";
import { Menu, MenuItem } from "nsh/base";
import type { LibraryItem } from "../client/library";
import type { OkaStore } from "../client/okaClient";
import { ink, secondary } from "../design/controls";
import { FileTypeIcon, Icon, type IconName } from "../design/icons";
import { feedback, pressed } from "../design/motion";
import { ArtifactThumbnail } from "./ArtifactThumbnail";

export const sources = [["all", "全部"], ["assistant", "模型生成"], ["user", "我上传的"]] as const;
export type Source = (typeof sources)[number][0];

export function mediaKind(item: LibraryItem) {
  if (item.kind === "image" || item.kind === "video") return item.kind;
  if (item.mime.startsWith("audio/") || /\.(mp3|ogg|aac|wav|m4a|flac|opus)$/i.test(item.title)) return "audio";
}

function format(item: LibraryItem) {
  const ext = item.title.match(/\.([a-z0-9]{1,9})$/i)?.[1];
  if (ext) return ext.toUpperCase();
  const subtype = item.mime.split("/")[1]?.split(/[+;]/)[0];
  if (subtype && /^[a-z0-9]{1,9}$/i.test(subtype)) return subtype.toUpperCase();
  return mediaKind(item)?.toUpperCase() ?? "文件";
}

const size = (bytes: number) => bytes < 1024 ? bytes + " B"
  : bytes < 1048576 ? Math.ceil(bytes / 1024) + " KB" : (bytes / 1048576).toFixed(1) + " MB";

function DateLabel(props: { time: number }) {
  const date = computed(() => new Date(props.time));
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    <Text class="text-xs text-muted-foreground">
      {date().toDateString() === new Date().toDateString()
        ? pad(date().getHours()) + ":" + pad(date().getMinutes())
        : (date().getMonth() + 1) + "月" + date().getDate() + "日"}
    </Text>
  );
}

// The folded corner and format label are drawn separately so a long
// extension cannot affect the outline, even with Windows text scaling.
function PaperIcon(props: { item: LibraryItem }) {
  const src = () => "data:image/svg+xml," + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="28" viewBox="0 0 24 28">' +
    '<path fill="' + (colorScheme() === "dark" ? "#eeeeef" : "#e2e2e6") +
    '" d="M1 3.5Q1 0 4.5 0H15l8 8v16.5q0 3.5-3.5 3.5H4.5Q1 28 1 24.5Z"/>' +
    '<path fill="#c5c5ca" d="M15 0v5q0 3 3 3h5Z"/></svg>');
  return (
    <View class="h-7 w-6 items-center justify-end pb-[3px]">
      <Image src={src()} fadeDuration={0} class="absolute inset-0 h-7 w-6" />
      <Text class="text-[7px] font-bold leading-2 text-[#707074]">
        {format(props.item).slice(0, 4)}
      </Text>
    </View>
  );
}

export const menuStyle = () => ({
  presentation: "popover" as const, align: "end" as const, offset: 6,
  popupClass: "w-[205px] gap-0.5 rounded-[18px] bg-card p-1.5 shadow-xl dark:bg-[#313133]",
  popupStyle: { ...feedback(), transitionProperty: "all", transformOrigin: "top right" },
  popupStartingClass: reduceMotion() ? "" : "opacity-0 scale-95 -translate-y-1",
  popupEndingClass: reduceMotion() ? "" : "opacity-0 scale-95 -translate-y-1",
});

export function LibraryAction(props: { label: string; icon: IconName; run: () => void; selected?: boolean }) {
  return (
    <MenuItem onSelect={props.run} class="h-10 flex-row items-center gap-3 rounded-xl px-3 hover:bg-black/5 dark:hover:bg-white/10 focus:bg-muted"
      style={feedback()} activeStyle={pressed()}>
      <Icon name={props.icon} color={ink()} size={18} />
      <Text class="flex-1 text-[15px] font-medium text-foreground">{props.label}</Text>
      {props.selected ? <Icon name="check" color={ink()} size={17} /> : null}
    </MenuItem>
  );
}

type Props = {
  store: OkaStore;
  item: LibraryItem;
  selecting: boolean;
  selected: boolean;
  width: number;
  onPress: () => void;
  onChat: () => void;
  onAdd: () => void;
};

export function Mark(props: { selected: boolean }) {
  return (
    <View class={props.selected ? "size-6 items-center justify-center rounded-full bg-primary" :
      "size-6 rounded-full border-2 border-[#929295] bg-background"}>
      {props.selected ? <Icon name="check" color="#fff" size={16} strokeWidth={2.5} /> : null}
    </View>
  );
}

export function LocalPhoto(props: { store: OkaStore; item: LibraryItem; small?: boolean }) {
  const src = signal("");
  const pending = signal(true);
  effect(() => {
    const item = props.item;
    let released = false;
    let url: string | undefined;
    src.set("");
    pending.set(true);
    // A completed read also fills the in-memory attachment cache. Don't subscribe
    // to that cache here or an eviction can retrigger every mounted thumbnail.
    void untracked(async () => {
      try {
        if (!item.attachmentId) {
          const preview = await props.store.previewArtifact(item);
          if (preview.imageUrl) {
            if (released) {
              props.store.releasePreviewUrl(preview.imageUrl);
            } else {
              url = preview.imageUrl;
              src.set(preview.imageUrl);
            }
          }
          return;
        }
        const photo = await props.store.readLibraryFile(item);
        if (!photo || released || item.previewMode !== "image") return;
        url = URL.createObjectURL(photo);
        src.set(url);
      } catch {
        if (!released) src.set("");
      } finally {
        if (!released) pending.set(false);
      }
    });
    return () => {
      released = true;
      if (url) {
        props.store.releasePreviewUrl(url);
        try {
          URL.revokeObjectURL(url);
        } catch {
          // ignore
        }
      }
    };
  });
  return (
    <View class="size-full items-center justify-center bg-[#f1f2f3] dark:bg-[#242426]">
      {src() ? (
        <Image src={src()} testID={"thumbnail-" + props.item.id} fadeDuration={reduceMotion() ? 0 : 90}
          class="size-full" style={{ objectFit: "cover" }} onError={() => src.set("")} />
      ) : !pending() ? (
        <Icon name="photo" size={props.small ? 24 : 34} color={secondary()} />
      ) : null}
    </View>
  );
}

function FileOptions(props: Props & { tile?: boolean; open?: boolean; onOpen?: (open: boolean) => void }) {
  return (
    <Menu {...menuStyle()} open={props.open} onOpenChange={(e) => props.onOpen?.(e.open)} trigger={
      <View accessibilityLabel={"资料选项 " + props.item.title} hitSlop={props.tile ? 8 : 4}
        class={props.tile ? "size-7 items-center justify-center rounded-full bg-black/45 hover:bg-black/60" :
          "-mr-2 mb-6 h-10 w-9 items-center justify-center rounded-full hover:bg-muted"}
        style={feedback()} activeStyle={pressed()}>
        <Icon name={props.tile ? "dotsH" : "dots"} color={props.tile ? "#fff" : colorScheme() === "dark" ? "#6a6a6c" : "#808083"}
          size={props.tile ? 18 : 23} strokeWidth={3.1} />
      </View>
    }>
      <Text class="px-3 pt-2 text-[13px] text-muted-foreground" style={{ numberOfLines: 1 }}>
        {(props.item.source === "user" ? "我上传的" : "模型生成") + " · " + size(props.item.size)}
      </Text>
      <Text class="px-3 pb-2 text-[13px] text-muted-foreground" style={{ numberOfLines: 1 }}>{props.item.threadTitle}</Text>
      <LibraryAction label={props.item.metadataOnly ? "资料信息" : "查看资料"} icon="eye" run={props.onPress} />
      <LibraryAction label="查看原消息" icon="chat" run={props.onChat} />
      <LibraryAction label="加入空间" icon="folder" run={props.onAdd} />
    </Menu>
  );
}

export function FileRow(props: Props) {
  const kind = () => mediaKind(props.item);
  return (
    <View class="h-16 flex-row items-center rounded-xl hover:bg-black/5 dark:hover:bg-white/5">
      <View role="button" accessibilityLabel={props.item.title}
        style={feedback()} activeStyle={pressed()} onPress={props.onPress}
        class="h-full flex-1 flex-row items-center gap-3">
        <View class="mb-0.5 w-[38px] items-center justify-center">
          {props.selecting ? <Mark selected={props.selected} /> : kind() ? (
            <View class="size-9 items-center justify-center overflow-hidden rounded-lg bg-muted">
              {kind() === "image" ? <LocalPhoto store={props.store} item={props.item} small />
                : <Icon name={kind() === "video" ? "video" : "audio"} size={22} color={secondary()} />}
            </View>
          ) : <PaperIcon item={props.item} />}
        </View>
        <View class="mb-0.5 flex-1 gap-0.5">
          <Text class="text-[17px] font-bold leading-[22px] text-foreground" style={{ numberOfLines: 1 }}>
            {props.item.title}
          </Text>
          <Text class="text-[14px] font-semibold leading-5 text-[#707074] dark:text-[#737375]">
            {format(props.item)}
          </Text>
        </View>
      </View>
      {!props.selecting ? <FileOptions {...props} /> : null}
    </View>
  );
}

export function MediaTile(props: Props & { compact: boolean }) {
  const kind = () => mediaKind(props.item);
  const hover = signal(false);
  const menu = signal(false);
  const more = () => { if (!props.selecting) menu.set(true); };
  return (
    <View class={props.compact ? "overflow-hidden rounded-xl bg-muted" : "overflow-hidden rounded-[16px] bg-muted"}
      style={{ width: props.width, height: props.width }}
      onMouseEnter={() => hover.set(true)} onMouseLeave={() => hover.set(false)}>
      <View class="size-full items-center justify-center" role="button" accessibilityLabel={props.item.title}
        accessibilityState={{ selected: props.selected }}
        style={feedback()} activeStyle={pressed()} onPress={props.onPress} onLongPress={more} onContextMenu={more}>
        {kind() === "image" ? <LocalPhoto store={props.store} item={props.item} /> : (
          <View class="size-full items-center justify-center gap-2 px-2">
            <Icon name={kind() === "video" ? "video" : "audio"} size={32} color={secondary()} />
            <Text class="text-center text-[13px] font-medium text-foreground"
              style={{ numberOfLines: 1 }}>{props.item.title}</Text>
          </View>
        )}
      </View>
      {props.selecting ? (
        <View class="absolute right-2 top-2" style={{ pointerEvents: "none" }}><Mark selected={props.selected} /></View>
      ) : (
        <View class="absolute right-2 top-2" style={{ ...feedback(), opacity: props.compact || hover() || menu() ? 1 : 0 }}>
          <FileOptions {...props} tile open={menu()} onOpen={menu.set} />
        </View>
      )}
    </View>
  );
}

export function FileCard(props: Props) {
  return (
    <View class="overflow-hidden rounded-[16px] border border-border bg-card hover:shadow-sm"
      style={{ ...feedback(), width: props.width, borderColor: props.selected ? "#1682fa" : undefined }}>
      <View role="button" accessibilityLabel={props.item.title} style={feedback()} activeStyle={pressed()}
        accessibilityState={{ selected: props.selected }} onPress={props.onPress}>
        <View class="overflow-hidden" style={{ height: Math.round(props.width * 0.645) }}>
          {props.item.metadataOnly ? (
            <View class="flex-1 items-center justify-center bg-muted">
              <FileTypeIcon filename={props.item.title} size={48} />
            </View>
          ) : (
            <View class="flex-1 bg-white p-2">
              <ArtifactThumbnail store={props.store} file={props.item} title={props.item.title} />
            </View>
          )}
          {props.selecting ? <View class="absolute right-3 top-3"><Mark selected={props.selected} /></View> : null}
        </View>
        <View class="h-[58px] flex-row items-center gap-3 pl-5 pr-12">
          <Icon name="doc" size={24} color={ink()} />
          <View class="flex-1 gap-0.5">
            <Text class="text-[14px] font-semibold leading-5 text-foreground" style={{ numberOfLines: 1 }}>{props.item.title}</Text>
            <View class="flex-row items-center gap-1">
              <Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>
                {format(props.item) + " · " + (props.item.source === "user" ? "我上传的" : "模型生成") + " ·"}
              </Text>
              <DateLabel time={props.item.createdAt} />
            </View>
          </View>
        </View>
      </View>
      {!props.selecting ? (
        <View role="button" accessibilityLabel={"查看原消息 " + props.item.title} onPress={props.onChat}
          tooltip={<Text class="rounded-lg bg-foreground px-3 py-1.5 text-xs text-background">{"查看原消息 · " + props.item.threadTitle}</Text>}
          class="absolute right-2 bottom-3 size-9 items-center justify-center rounded-full hover:bg-muted"
          style={feedback()} activeStyle={pressed()}>
          <Icon name="chat" color={secondary()} size={17} />
        </View>
      ) : null}
    </View>
  );
}
