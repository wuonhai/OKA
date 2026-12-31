import { colorScheme, effect, Image, keymap, reduceMotion, split, Text, View, type JSX, type StyleProp, type ViewProps, type ViewStyle } from "nsh";
import { Dialog } from "nsh/base";
import { avatarSource } from "../client/identity";
import { Icon, type IconName } from "./icons";
import { feedback, focusRing, pressed } from "./motion";
import defaultAvatar from "../assets/avatar.png";

export const ink = () => (colorScheme() === "dark" ? "#ffffff" : "#111112");
export const secondary = () => (colorScheme() === "dark" ? "#aeaeb3" : "#656568");

export function Pressable(props: ViewProps) {
  const [local, rest] = split(props, ["children", "style", "activeStyle", "focusStyle"]);
  return (
    <View
      {...rest}
      style={[feedback(), local.style]}
      activeStyle={local.activeStyle === undefined ? pressed() : local.activeStyle}
      focusStyle={[focusRing(), local.focusStyle]}
    >
      {local.children}
    </View>
  );
}

export function Avatar(props: { size: number; preview?: string; onPreviewError?: () => void }) {
  const source = () => props.preview || avatarSource();
  return (
    <View
      class="items-center justify-center rounded-full bg-card shadow-sm"
      style={{ width: props.size, height: props.size }}
    >
      <Image
        src={source() || defaultAvatar}
        placeholder={defaultAvatar}
        onError={() => { if (props.preview) props.onPreviewError?.(); }}
        fadeDuration={source() && !reduceMotion() ? 150 : 0}
        style={{ width: props.size, height: props.size, borderRadius: props.size / 2, objectFit: "cover" }}
      />
    </View>
  );
}

export function RoundButton(props: {
  icon: IconName;
  label: string;
  onPress: () => void;
  size?: number;
  glyph?: number;
  filled?: boolean;
  elevated?: boolean;
  hideTooltip?: boolean;
  muted?: boolean;
}) {
  return (
    <View
      role="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      tooltip={props.hideTooltip ? undefined :
        <Text class="rounded-lg bg-foreground px-2.5 py-1.5 text-xs text-background">{props.label}</Text>
      }
      class={
        props.elevated
          ? "items-center justify-center rounded-full bg-card shadow-sm hover:bg-muted"
          : props.filled
            ? "items-center justify-center rounded-full bg-muted hover:opacity-70"
            : "items-center justify-center rounded-full hover:bg-muted active:opacity-60"
      }
      activeStyle={pressed()}
      focusStyle={focusRing()}
      style={{ ...feedback(), width: props.size ?? 36, height: props.size ?? 36 }}
    >
      <Icon name={props.icon} color={props.muted ? secondary() : ink()} size={props.glyph ?? 18} />
    </View>
  );
}

export function ActionRow(props: {
  label: string;
  icon?: IconName;
  onPress: () => void;
  hint?: string;
  active?: boolean;
  danger?: boolean;
}) {
  return (
    <View
      role="button"
      onPress={props.onPress}
      accessibilityLabel={props.label}
      style={feedback()}
      activeStyle={pressed()}
      focusStyle={focusRing()}
      class={
        props.active
          ? "h-9 flex-row items-center gap-2.5 rounded-xl bg-[#f3f4f5] dark:bg-muted px-3"
          : "h-9 flex-row items-center gap-2.5 rounded-xl px-3 hover:bg-muted"
      }
    >
      {props.icon ? <Icon name={props.icon} size={16} color={props.danger ? "#dc383e" : ink()} /> : null}
      <Text
        class={props.danger ? "flex-1 text-sm text-destructive" : "flex-1 text-sm text-foreground"}
        style={{ numberOfLines: 1 }}
      >
        {props.label}
      </Text>
      {props.hint ? <Text class="text-xs text-muted-foreground">{props.hint}</Text> : null}
    </View>
  );
}

export function Pill(props: {
  label: string;
  onPress: () => void;
  primary?: boolean;
  icon?: IconName;
  large?: boolean;
}) {
  return (
    <View
      role="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      style={{ ...feedback(), height: props.large ? 44 : 36 }}
      activeStyle={pressed()}
      focusStyle={focusRing()}
      class={
        props.primary
          ? "flex-row items-center justify-center gap-1.5 rounded-full bg-primary px-3.5 hover:opacity-85"
          : "flex-row items-center justify-center gap-1.5 rounded-full bg-muted px-3.5 hover:opacity-75"
      }
    >
      {props.icon ? <Icon name={props.icon} size={16} color={props.primary ? "#ffffff" : ink()} /> : null}
      <Text
        class={props.primary ? "text-sm font-semibold text-white" : "text-sm font-medium text-foreground"}
      >
        {props.label}
      </Text>
    </View>
  );
}

export function ModalSheet(props: {
  accessibilityLabel: string;
  onCancel: () => void;
  open?: boolean;
  testID?: string;
  backdropTestID?: string;
  role?: "dialog" | "alertdialog";
  accessibilityDescription?: string;
  closeOnEscape?: boolean;
  closeOnBackdropPress?: boolean;
  autoFocus?: boolean;
  animation?: "slide" | "fade" | "none";
  class?: string;
  style?: StyleProp<ViewStyle>;
  backdropClass?: string;
  backdropStyle?: StyleProp<ViewStyle>;
  children?: JSX.Element;
}) {
  effect(() => {
    if (props.open === false) return;
    return keymap.bind(
      "escape",
      () => {
        if (props.closeOnEscape !== false) props.onCancel();
      },
      { overFocused: true, when: "always" },
    );
  });
  return (
    <Dialog
      open={props.open}
      testID={props.testID}
      backdropTestID={props.backdropTestID}
      role={props.role}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityDescription={props.accessibilityDescription}
      onCancel={props.onCancel}
      closeOnEscape={props.closeOnEscape ?? true}
      closeOnBackdropPress={props.closeOnBackdropPress ?? true}
      autoFocus={props.autoFocus}
      animation={props.animation ?? (reduceMotion() ? "none" : "fade")}
      class={props.class}
      style={props.style}
      backdropClass={props.backdropClass ?? "bg-black/10"}
      backdropStyle={props.backdropStyle}
    >
      {props.children}
    </Dialog>
  );
}
