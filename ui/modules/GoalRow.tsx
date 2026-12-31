import { reduceMotion, signal, Text, View } from "nsh";
import { Menu, MenuItem, MenuSeparator } from "nsh/base";
import { goalDiscussion, goalSummary, isFinished, renameGoalDraft, subGoalDraft, type Goal } from "../client/goals";
import { ink, Pressable, secondary } from "../design/controls";
import { Icon, type IconName } from "../design/icons";
import { feedback, focusRing, pressed } from "../design/motion";
import type { ContextRef } from "../protocol/types";

function Item(props: { icon: IconName; label: string; run: () => void; disabled?: boolean; danger?: boolean }) {
  return (
    <MenuItem onSelect={props.run} disabled={props.disabled} destructive={props.danger}
      style={feedback()} activeStyle={pressed()}
      class="h-9 flex-row items-center gap-2.5 rounded-[10px] px-3 hover:bg-muted focus:bg-muted disabled:opacity-45">
      <Icon name={props.icon} color={props.danger ? "#d9344c" : ink()} size={16} strokeWidth={1.6} />
      <Text class={props.danger ? "text-sm text-destructive" : "text-sm text-foreground"}>{props.label}</Text>
    </MenuItem>
  );
}

export function GoalRow(props: {
  item: Goal; depth: number; narrow: boolean; phone: boolean; showCaption: boolean;
  parentTitle?: string; attachContext?: boolean;
  onDiscuss: (text: string, contextRef?: ContextRef) => void;
  onDelete: () => void; onToggle: () => void; pending: boolean;
}) {
  const hover = signal(false);
  const menu = signal(false);
  const preview = signal(false);
  const done = () => props.pending || isFinished(props.item);
  const summary = () => goalSummary(props.item);
  const goalContext = (): ContextRef | undefined =>
    props.attachContext
      ? {
          kind: "goal",
          id: props.item.id,
          label: props.item.title,
          excerpt: [
            props.parentTitle ? `父目标：${props.parentTitle}` : undefined,
            "note" in props.item && props.item.note ? props.item.note : undefined,
            "prompt" in props.item && props.item.prompt ? props.item.prompt : undefined,
          ]
            .filter(Boolean)
            .join(" · ") || undefined,
        }
      : undefined;
  const discuss = () => props.onDiscuss(goalDiscussion(props.item.title), goalContext());
  const open = () => menu.set(true);
  return (
    <View testID={"goal-row-" + props.item.id}
      onMouseEnter={() => hover.set(true)} onMouseLeave={() => hover.set(false)}
      onContextMenu={open} style={{ ...feedback(), marginLeft: Math.min(props.depth, 3) * (props.narrow ? 18 : 36) - 8 }}
      class={props.phone ? "-mr-2 flex-row items-start gap-2 rounded-xl px-2 py-2.5 hover:bg-muted" : hover() && !menu()
        ? "-mr-2 flex-row items-start gap-3 rounded-xl bg-[#f2f3f5] px-2 py-3 dark:bg-muted"
        : "-mr-2 flex-row items-start gap-3 rounded-xl px-2 py-3"}>
      <Pressable role="checkbox" accessibilityState={{ checked: done(), busy: props.pending }} disabled={props.pending}
        accessibilityLabel={"完成 " + props.item.title}
        onMouseEnter={() => preview.set(true)} onMouseLeave={() => preview.set(false)}
        onPress={props.onToggle} hitSlop={4}
        class="size-6 items-center justify-center rounded-md" activeStyle={{ opacity: 0.78 }}>
        {done() ? (
          <View testID="goal-checked" class={props.phone ? "size-[21px] items-center justify-center rounded-[5px] bg-primary"
            : "size-[18px] items-center justify-center rounded-[4px] bg-primary"}>
            <Icon name="check" size={15} color="#ffffff" strokeWidth={2.5} />
          </View>
        ) : (
          <View class={props.phone ? "size-[21px] items-center justify-center rounded-[5px] border-2 border-[#717171] dark:border-[#656568]"
            : "size-[18px] items-center justify-center rounded-[3px] border-2 border-[#717171] dark:border-[#a7a7a7]"}>
            {preview() ? <Icon name="check" size={13} color={secondary()} strokeWidth={2.4} /> : null}
          </View>
        )}
      </Pressable>
      <Pressable role="button" accessibilityLabel={"讨论 " + props.item.title} class="flex-1 gap-0.5"
        onPress={discuss} onLongPress={open} activeStyle={{ opacity: 0.7 }}>
        <Text class={done() ? "text-[16px] font-medium leading-[22px] text-muted-foreground"
          : props.phone ? "text-[16px] font-bold leading-[22px] text-foreground"
          : "text-[16px] font-medium leading-[22px] text-foreground"}>{props.item.title}</Text>
        {props.showCaption && summary() ? (
          <Text class={props.phone ? "text-[14px] font-medium leading-[21px] text-[#606062] dark:text-[#99999e]"
            : "text-sm leading-5 text-[#606062] dark:text-[#b1b1b6]"} style={{ numberOfLines: props.phone ? 2 : undefined }}>
            {summary()}
          </Text>
        ) : null}
      </Pressable>
      <Menu open={menu()} onOpenChange={({ open }) => menu.set(open)}
        presentation="popover" align="end" offset={5}
        popupClass="w-[224px] rounded-[16px] bg-card p-1.5 shadow-xl"
        popupStyle={{ ...feedback(), transitionProperty: "all", transformOrigin: "top right" }}
        popupStartingClass={reduceMotion() ? "" : "opacity-0 scale-95 -translate-y-1"}
        popupEndingClass={reduceMotion() ? "" : "opacity-0 scale-95 -translate-y-1"}
        trigger={
          <View accessibilityLabel={"管理目标 " + props.item.title}
            style={{ ...feedback(), opacity: props.phone || props.narrow || menu() || hover() ? 1 : 0 }}
            hitSlop={props.phone ? 8 : 0}
            focusStyle={{ ...focusRing(), opacity: 1 }} activeStyle={pressed()}
            class="size-6 items-center justify-center rounded-full hover:bg-black/5 dark:hover:bg-white/10">
            <Icon name={props.phone ? "dots" : "dotsH"} size={props.phone ? 22 : 16} color={secondary()} strokeWidth={props.phone ? 3 : 2.5} />
          </View>
        }>
        <Item icon="chat" label="讨论" run={discuss} />
        <MenuSeparator class="mx-2 my-1.5 h-px bg-border" />
        <Item icon="newChat" label="重命名" run={() => props.onDiscuss(renameGoalDraft(props.item.title), goalContext())} />
        <Item icon="addBox" label="添加子目标" run={() => props.onDiscuss(subGoalDraft(props.item.title), goalContext())} />
        <Item icon="goal" label={done() ? "标记为未完成" : "已完成"}
          disabled={props.pending} run={props.onToggle} />
        <MenuSeparator class="mx-2 my-1.5 h-px bg-border" />
        <Item icon="trash" label="删除" danger run={props.onDelete} />
      </Menu>
    </View>
  );
}
