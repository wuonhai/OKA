import {
  cleanup, colorScheme, computed, createAnimatedValue, effect, keyboardFrame, PanResponder, reduceMotion,
  Scroll, signal, Text, View, windowSize, type JSX,
} from "nsh";
import { displayName } from "../client/identity";
import { Pressable } from "../design/controls";
import { Icon } from "../design/icons";
import { createRailAnimation, RailGlyph } from "../design/RailGlyph";
import { feedback, focusRing } from "../design/motion";
import { destinations, SidebarAccountBadge, ThreadRow, type Page, type ThreadProps } from "./Navigation";

type Destination = (typeof destinations)[number];
interface NavProps {
  page: Page | "search";
  navigate: (page: Destination["id"]) => void;
  onChatHold?: () => void;
}

function NavButton(props: { item: Destination; selected: boolean; drawer?: boolean; onHold?: () => void; onPress: () => void }) {
  const { item, drawer } = props;
  const motion = createRailAnimation();
  const down = signal(false);
  const label = drawer && item.id === "chat" ? "主聊天" : item.label;
  const dark = () => colorScheme() === "dark";
  const cutout = () => {
    if (!props.selected || item.id === "search") return;
    if (drawer) return dark() ? "#202020" : "#ededee";
    return dark() ? "#050505" : "#fcfcfc";
  };
  // A drawer selection also activates the matching tab as it slides back in.
  let selected: boolean | undefined;
  effect(() => {
    if (props.selected && selected === false) motion.play();
    selected = props.selected;
  });
  const release = () => down.set(false);
  return (
    <Pressable role="button" testID={(drawer ? "drawer-" : "bottom-") + item.id} accessibilityLabel={label}
      accessibilityState={{ selected: props.selected }}
      onLongPress={props.onHold} onContextMenu={props.onHold}
      accessibilityHint={props.onHold ? "长按打开聊天列表" : undefined}
      onMouseEnter={motion.play} onMouseLeave={release}
      onPressDown={() => down.set(true)} onPressUp={release}
      onPress={() => {
        release();
        if (drawer || props.selected) motion.play();
        props.onPress();
      }}
      class={!drawer ? "h-12 flex-1 items-center justify-center" : props.selected
        ? "h-11 flex-row items-center gap-3.5 rounded-xl bg-[#ededee] px-3 dark:bg-[#202020]"
        : "h-11 flex-row items-center gap-3.5 rounded-xl px-3 hover:bg-muted"}
      activeStyle={{ opacity: 0.76 }}>
      <View style={{ ...feedback(), pointerEvents: "none",
        transitionDuration: reduceMotion() ? 0 : down() ? 55 : 115,
        scale: !reduceMotion() && down() ? 0.88 : 1 }}>
        <RailGlyph icon={item.icon} time={motion.time} size={drawer ? 23 : item.id === "chat" ? 27 : 25}
          color={props.selected || drawer ? dark() ? "#ffffff" : "#101011" : "#777779"}
          cutout={cutout()} strokeWidth={1.85} />
      </View>
      {drawer ? <Text class="text-[17px] font-semibold text-foreground">{label}</Text> : null}
    </Pressable>
  );
}

function BottomNav(props: NavProps) {
  return (
    <View testID="bottom-nav" class={windowSize().height <= 500 ? "h-[52px] w-full max-w-[480px] flex-row self-center px-3 pt-1" :
      "h-16 w-full max-w-[480px] flex-row self-center px-3 pt-4"}>
      {destinations.map((item) => (
        <NavButton item={item} selected={item.id === props.page}
          onHold={item.id === "chat" ? props.onChatHold : undefined} onPress={() => props.navigate(item.id)} />
      ))}
    </View>
  );
}

interface DrawerProps extends ThreadProps, NavProps {
  onSettings: () => void;
}

export function MobileDrawer(props: DrawerProps) {
  const archived = signal(false);
  const visible = computed(() => props.store.threads()
    .filter((thread) => thread.id !== "main" && !thread.legacyLocal && !!thread.archived === archived())
    .sort((a,b) => Number(!!b.pinned) - Number(!!a.pinned)));
  const legacyList = computed(() => props.store.legacyThreads());
  const selected = (item: Destination) => props.page === item.id &&
    (item.id !== "chat" || props.store.activeThreadId() === "main");
  const ink = () => colorScheme() === "dark" ? "#ffffff" : "#111112";
  return (
    <View testID="mobile-drawer" class="flex-1 px-2.5 pt-[18px]">
      <Scroll class="flex-1" scrollbar={false} contentClass="pb-6">
        <Text class="mb-8 px-1.5 text-[24px] font-bold leading-9 text-foreground" style={{ numberOfLines: 1 }}>
          {displayName(props.store.bootstrap().profile)}
        </Text>
        <Text class="mb-2 px-2.5 text-[13px] font-medium text-muted-foreground">选项卡</Text>
        {destinations.map((item) => (
          <NavButton drawer item={item} selected={selected(item)}
            onPress={() => item.id === "chat" ? props.select("main") : props.navigate(item.id)} />
        ))}
        <View class="mt-6 h-10 flex-row items-center justify-between px-2.5">
          <Text class="text-[13px] font-medium text-muted-foreground">{archived() ? "已归档的聊天" : "旁聊"}</Text>
          <Pressable role="button" accessibilityLabel={archived() ? "显示旁聊" : "显示已归档的聊天"}
            onPress={() => archived.update((v) => !v)} class="size-9 items-center justify-center">
            <Icon name={archived() ? "chevronLeft" : "archive"} color="#848488" size={17} />
          </Pressable>
        </View>
        {visible().map((thread) => <ThreadRow {...props} thread={thread} />)}
        {archived() && !visible().length ? <Text class="px-3 text-sm text-muted-foreground">没有已归档的聊天</Text> : null}
        {!archived() && legacyList().length ? (
          <View testID="mobile-legacy-threads-section" class="mt-4 gap-1 border-t border-border pt-3">
            <Text class="px-2.5 pb-1 text-xs font-medium text-muted-foreground">本机旧存档 (只读)</Text>
            {legacyList().map((thread) => <ThreadRow {...props} thread={thread} />)}
          </View>
        ) : null}
        {props.store.authMode() !== null || (!!props.store.bootstrap().authMode && !props.store.bootstrap().isMock) ? (
          <View class="px-1 pt-3">
            <SidebarAccountBadge store={props.store} onOpenModels={props.onOpenModels} />
          </View>
        ) : null}
      </Scroll>
      <View class="h-16 flex-row items-center gap-2.5 px-2 pt-2.5">
        <Pressable role="button" accessibilityLabel="设置" onPress={props.onSettings}
          class="size-11 items-center justify-center rounded-full bg-[#ededee] dark:bg-[#333335]">
          <Icon name="settings" color={ink()} size={21} />
        </Pressable>
        <Pressable role="button" accessibilityLabel="搜索聊天" onPress={() => props.navigate("search")}
          class="h-12 flex-1 flex-row items-center gap-3 rounded-full bg-[#ededee] px-3 dark:bg-[#414143]">
          <Icon name="search" color="#99999c" size={20} />
          <Text class="text-base font-medium text-muted-foreground">搜索</Text>
        </Pressable>
        <Pressable role="button" accessibilityLabel="新建旁聊" onPress={props.create}
          class="size-11 items-center justify-center rounded-full bg-[#ededee] dark:bg-[#333335]">
          <Icon name="newChat" color={ink()} size={20} />
        </Pressable>
      </View>
    </View>
  );
}

// The foreground and its navigation move as one surface. Keep the drawer
// mounted through the last frame of a close, even when the route changes.
export function MobileFrame(props: NavProps & {
  compact: boolean;
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  drawer: () => JSX.Element;
  children?: JSX.Element;
}) {
  const width = signal(windowSize().width);
  const extent = () => Math.min(384, Math.round(width() * 0.78));
  const mounted = signal(false);
  const offset = createAnimatedValue(0);
  const distance = computed(() => offset.mul(extent()));
  const parallax = offset.mul(92).sub(92);
  const shade = offset.mul(0.11);
  let dragging = false;
  let turn = 0;
  const settle = (open: boolean) => {
    const step = ++turn;
    if (open) mounted.set(true);
    if (!props.compact || reduceMotion()) {
      offset.set(open ? 1 : 0);
      mounted.set(open);
      return;
    }
    void offset.timing(open ? 1 : 0, {
      duration: open ? 230 : 215, easing: open ? [0.21, 0.82, 0.15, 1] : [0.23, 0.78, 0.15, 1],
    }).then(() => { if (step === turn && !open) mounted.set(false); });
  };
  effect(() => settle(props.compact && props.open));
  cleanup(() => { turn++; void offset.stop(); });
  const swipe = PanResponder.create({
    onMoveShouldSetPanResponderCapture: (_, g) => props.compact && !reduceMotion() &&
      Math.abs(g.dx) > Math.max(9, Math.abs(g.dy) * 1.4) && (props.open ? g.dx < 0 : g.x0 < 24 && g.dx > 0),
    onPanResponderGrant: () => { dragging = true; ++turn; mounted.set(true); },
    onPanResponderMove: (_, g) => {
      if (dragging) offset.set(Math.max(0, Math.min(1, (props.open ? 1 : 0) + g.dx / extent())));
    },
    onPanResponderRelease: (_, g) => {
      dragging = false;
      const open = (props.open ? 1 : 0) + (g.dx + g.vx * 0.12) / extent() > 0.5;
      if (open === props.open) settle(open);
      else if (open) props.onOpen();
      else props.onClose();
    },
    onPanResponderTerminate: () => { dragging = false; settle(props.open); },
  });
  return (
    <View class={props.compact ? "flex-1 overflow-hidden bg-background dark:bg-[#050505]" : "flex-1"}
      onLayout={(e) => width.set(e.bounds.size.width)} {...swipe.panHandlers}>
      {props.compact && mounted() ? (
        <View class="absolute inset-y-0 left-0" accessibilityElementsHidden={!props.open} style={{ width: extent(), translate: parallax }}>
          {props.drawer()}
        </View>
      ) : null}
      <View testID="pane-foreground"
        class={props.compact && mounted() ? "flex-1 overflow-hidden rounded-l-[44px] bg-background dark:bg-[#050505]" : "flex-1"}
        style={props.compact ? { translate: distance() } : undefined}>
        <View class="flex-1" accessibilityElementsHidden={props.open} style={{ pointerEvents: props.open ? "none" : "auto" }}>
          {props.children}
          {props.compact && !keyboardFrame().height ? <BottomNav page={props.page} navigate={props.navigate} onChatHold={props.onOpen} /> : null}
        </View>
        {props.compact && mounted() ? (
          <View class="absolute inset-0 bg-black dark:bg-[#eeeeee]" style={{ opacity: shade, pointerEvents: "none" }} />
        ) : null}
      </View>
      {props.open && props.compact ? (
        <View role="button" accessibilityLabel="收起" onPress={props.onClose} focusStyle={focusRing({ inset: true })}
          class="absolute inset-y-0 right-0" style={{ left: extent() }} />
      ) : null}
    </View>
  );
}
