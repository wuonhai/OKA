import { computed, reduceMotion, Scroll, Text, View, windowSize } from "nsh";
import { Dialog, Menu, MenuItem, MenuSeparator } from "nsh/base";
import type { Goal } from "../client/goals";
import { ink, Pressable } from "../design/controls";
import { Icon } from "../design/icons";
import { enter, feedback, focusRing, pressed } from "../design/motion";

const popup = () => ({
  presentation: "popover" as const,
  align: "end" as const,
  offset: 6,
  popupClass: "w-[224px] rounded-[16px] bg-card p-1.5 shadow-xl",
  popupStyle: { ...feedback(), transitionProperty: "all", transformOrigin: "top right" },
  popupStartingClass: reduceMotion() ? "" : "opacity-0 scale-95 -translate-y-1",
  popupEndingClass: reduceMotion() ? "" : "opacity-0 scale-95 -translate-y-1",
});

function ToggleItem(props: { label: string; checked: boolean; onSelect: () => void }) {
  return (
    <MenuItem checked={props.checked} onSelect={props.onSelect} style={feedback()} activeStyle={pressed()}
      class="h-9 flex-row items-center gap-2.5 rounded-[10px] px-3 hover:bg-muted focus:bg-muted">
      <View class="size-4 items-center justify-center">
        {props.checked ? <Icon name="check" size={18} color={ink()} strokeWidth={1.7} /> : null}
      </View>
      <Text class="text-sm text-foreground">{props.label}</Text>
    </MenuItem>
  );
}

export function GoalMenu(props: {
  showCaptions: boolean; autoSort: boolean; phone: boolean;
  onCaptions: () => void; onSort: () => void; onCompleted: () => void;
}) {
  return (
    <Menu {...popup()} trigger={
      <View accessibilityLabel="管理目标" style={feedback()} activeStyle={pressed()} focusStyle={focusRing()}
        class={props.phone
          ? "size-12 items-center justify-center rounded-full bg-black/5 hover:bg-black/10 dark:bg-[#343438] dark:hover:bg-white/25"
          : "size-9 items-center justify-center rounded-full bg-black/5 hover:bg-black/10 dark:bg-white/10 dark:hover:bg-white/20"}>
        <Icon name="dotsH" size={props.phone ? 26 : 20} color={ink()} strokeWidth={3} />
      </View>
    }>
      <ToggleItem label="显示辅助字幕" checked={props.showCaptions} onSelect={props.onCaptions} />
      <MenuSeparator class="mx-2 my-1.5 h-px bg-border" />
      <ToggleItem label="自动排序" checked={props.autoSort} onSelect={props.onSort} />
      <MenuSeparator class="mx-2 my-1.5 h-px bg-border" />
      <MenuItem onSelect={props.onCompleted} style={feedback()} activeStyle={pressed()}
        class="h-9 flex-row items-center gap-2.5 rounded-[10px] px-3 hover:bg-muted focus:bg-muted">
        <View class="size-4 items-center justify-center gap-0.5">
          {[0, 1, 2].map(() => (
            <View class="flex-row items-center gap-0.5">
              <View class="size-0.5 rounded-full bg-foreground" />
              <View class="h-[1.5px] w-2.5 rounded-full bg-foreground" />
            </View>
          ))}
        </View>
        <Text class="text-sm text-foreground">已完成的目标</Text>
      </MenuItem>
    </Menu>
  );
}

export function CompletedGoals(props: {
  goals: Goal[]; completedAt: (goal: Goal) => number;
  onClose: () => void; onRestore: (goal: Goal) => void; onDelete: (goal: Goal) => void;
}) {
  const months = computed(() => {
    const groups = new Map<string, Goal[]>();
    const rows = props.goals.map((goal) => ({ goal, time: props.completedAt(goal) || 0 }));
    for (const { goal, time } of rows.sort((a, b) => b.time - a.time)) {
      const date = new Date(time);
      const label = time > 0 ? date.getFullYear() + "年" + (date.getMonth() + 1) + "月" : "更早";
      const entries = groups.get(label);
      if (entries) entries.push(goal);
      else groups.set(label, [goal]);
    }
    return [...groups.entries()];
  });
  return (
    <Dialog accessibilityLabel="已完成的目标" onCancel={props.onClose} closeOnEscape closeOnBackdropPress
      animation="none" style={enter("goalDialog")} backdropStyle={enter("goalBackdrop")}
      backdropClass="bg-black/10 dark:bg-black/45"
      class="m-auto w-[92%] max-w-[480px] gap-5 rounded-[32px] bg-background px-6 pt-4 pb-6 shadow-xl">
      <View class="-mr-2 h-7 flex-row items-center justify-between">
        <Text class="text-[18px] font-bold text-foreground">已完成的目标</Text>
        <Pressable role="button" accessibilityLabel="关闭已完成的目标" onPress={props.onClose}
          hitSlop={5}
          class="size-7 items-center justify-center rounded-full bg-card shadow-sm hover:bg-muted">
          <Icon name="close" size={15} color={ink()} />
        </Pressable>
      </View>
      <Scroll testID="completed-goals" class="shrink" contentClass="gap-4"
        style={{ maxHeight: Math.max(56, windowSize().height - 160) }}>
        {months().length ? months().map(([label, entries]) => (
          <View>
            <View class="h-7 justify-center pl-3">
              <Text class="text-sm text-muted-foreground">{label}</Text>
            </View>
            {entries.map((goal) => (
              <View class="h-11 flex-row items-center gap-4 rounded-xl pl-3 pr-2 hover:bg-muted" style={feedback()}>
                <Pressable role="checkbox" accessibilityState={{ checked: true }} accessibilityLabel={"重新追踪 " + goal.title}
                  onPress={() => props.onRestore(goal)} hitSlop={8}
                  class="size-4 items-center justify-center rounded-[4px] bg-primary">
                  <Icon name="check" size={14} color="#ffffff" strokeWidth={2.5} />
                </Pressable>
                <Text class="flex-1 text-[16px] text-foreground" style={{ numberOfLines: 1 }}>{goal.title}</Text>
                <Menu {...popup()} trigger={
                  <View accessibilityLabel={"管理已完成目标 " + goal.title}
                    style={feedback()} activeStyle={pressed()} focusStyle={focusRing()}
                    class="size-6 items-center justify-center rounded-full hover:bg-black/5 dark:hover:bg-white/10">
                    <Icon name="dotsH" size={16} color={ink()} strokeWidth={2.5} />
                  </View>
                }>
                  <MenuItem destructive onSelect={() => props.onDelete(goal)} style={feedback()} activeStyle={pressed()}
                    class="h-9 flex-row items-center gap-2.5 rounded-[10px] px-3 hover:bg-muted focus:bg-muted">
                    <Icon name="trash" size={16} color="#d9344c" strokeWidth={1.6} />
                    <Text class="text-sm text-destructive">删除</Text>
                  </MenuItem>
                </Menu>
              </View>
            ))}
          </View>
        )) : (
          <Text class="py-6 text-center text-[15px] text-muted-foreground">还没有完成的目标</Text>
        )}
      </Scroll>
    </Dialog>
  );
}
