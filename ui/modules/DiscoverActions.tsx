import { reduceMotion, Text, View, type AnimatedValue, type JSX } from "nsh";
import { Menu, MenuItem } from "nsh/base";
import { ink } from "../design/controls";
import { Icon } from "../design/icons";
import { feedback, pressed } from "../design/motion";

export type Action = { label: string; run: () => void; selected?: boolean };
export type HeaderProps = { scroll: AnimatedValue; narrow: boolean };

// Derive the collapsed title from the same native scroll offset as the content.
// Leave room for the shell's side-panel button on phones.
export function DiscoverHeader(props: HeaderProps & { title: string; children?: JSX.Element }) {
  const scale = props.scroll.interpolate({ inputRange: [0, 44], outputRange: [1, 24 / 34] });
  const surface = props.scroll.interpolate({ inputRange: [4, 36], outputRange: [0, 1] });
  const inset = props.scroll.interpolate({ inputRange: [0, 32], outputRange: [0, 44] });
  return (
    <View class="z-10 h-10 flex-row items-center justify-between"
      style={{ position: "sticky", top: props.narrow && reduceMotion() ? 56 : 10 }}>
      <View class="absolute -inset-x-16 -inset-y-2.5 bg-background"
        style={{ pointerEvents: "none", opacity: reduceMotion() ? 1 : surface }} />
      <View style={{
        transformOrigin: "left center",
        scale: reduceMotion() ? 1 : scale,
        translate: props.narrow && !reduceMotion() ? inset : 0,
      }}>
        <Text class="text-[34px] font-bold leading-[40px] text-foreground">{props.title}</Text>
      </View>
      {props.children}
    </View>
  );
}

export function Actions(props: { label: string; items: Action[]; filter?: boolean; large?: boolean }) {
  return (
    <Menu
      presentation="popover" align="end" offset={5}
      popupClass="min-w-[182px] rounded-2xl border border-border bg-card p-1.5 shadow-lg"
      popupStyle={{ ...feedback(), transitionProperty: "all", transformOrigin: "top right" }}
      popupStartingClass={reduceMotion() ? "" : "opacity-0 scale-95 -translate-y-1"}
      popupEndingClass={reduceMotion() ? "" : "opacity-0 scale-95 -translate-y-1"}
      trigger={
        <View
          accessibilityLabel={props.label}
          style={feedback()} activeStyle={pressed()}
          class={props.large
            ? "size-9 items-center justify-center rounded-full bg-black/5 hover:bg-black/10 dark:bg-white/10 dark:hover:bg-white/20"
            : "size-6 items-center justify-center rounded-full hover:bg-muted"}
        >
          <Icon name={props.filter ? "sliders" : "dotsH"} size={props.large ? 20 : 16} color={ink()} strokeWidth={props.filter ? 1.5 : 3} />
        </View>
      }
    >
      {props.items.map((item) => (
        <MenuItem
          onSelect={item.run} checked={item.selected} style={feedback()} activeStyle={pressed()}
          class="min-h-10 flex-row items-center justify-between gap-3 rounded-[10px] px-3 hover:bg-muted focus:bg-muted"
        >
          <Text class="text-sm text-foreground">{item.label}</Text>
          {item.selected ? <Icon name="check" size={15} color={ink()} /> : null}
        </MenuItem>
      ))}
    </Menu>
  );
}

