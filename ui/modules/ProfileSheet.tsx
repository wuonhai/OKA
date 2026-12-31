import { computed, createMotion, reduceMotion, Scroll, signal, Text, View, type JSX, type ScrollRef } from "nsh";
import { Menu, MenuItem } from "nsh/base";
import { goalSummary, isFinished, type Goal } from "../client/goals";
import { displayName } from "../client/identity";
import type { OkaStore } from "../client/okaClient";
import { Avatar, ink, secondary } from "../design/controls";
import { Icon } from "../design/icons";
import { feedback, pressed, resizePanes } from "../design/motion";

type Props = {
  store: OkaStore;
  onClose: () => void;
  onPrompt: (mode: "avatar" | "name") => void;
  onSettings: () => void;
  onGoals: () => void;
};

type Activity = { title: string; detail: string; time: number };

function activityDay(time: number, today: Date, yesterday: Date) {
  if (!time) return "更早";
  const date = new Date(time);
  if (date.toDateString() === today.toDateString()) return "今天";
  if (date.toDateString() === yesterday.toDateString()) return "昨天";
  const year = date.getFullYear() === today.getFullYear() ? "" : date.getFullYear() + "年";
  return year + (date.getMonth() + 1) + "月" + date.getDate() + "日";
}

function clock(time: number) {
  const date = new Date(time);
  const hour = date.getHours();
  return (hour < 12 ? "上午" : "下午") + (hour % 12 || 12) + ":" + String(date.getMinutes()).padStart(2, "0");
}

function goalTime(goal: Goal) {
  if (goal.completedAt) return goal.completedAt;
  if ("createdAt" in goal && typeof goal.createdAt === "number") return goal.createdAt;
  // Offline items include their creation time in localId. Untimed seeds stay undated.
  return Number(goal.id.match(/^todo_(\d{13})_\d+$/)?.[1] ?? 0);
}

function activityGroups(store: OkaStore) {
  const rows: Activity[] = store.tasks().map((task) => ({
    title: task.title, detail: task.stepLabel, time: task.updatedAt,
  }));
  const goals = store.goals();
  const titles = new Map(goals.map((goal) => [goal.id, goal.title]));
  for (const goal of goals) {
    if ("kind" in goal && !isFinished(goal)) continue;
    const parent = "parentId" in goal && goal.parentId ? titles.get(goal.parentId) : undefined;
    rows.push({
      title: (isFinished(goal) ? "完成" : "创建") + goal.title + (parent ? "子目标" : "目标"),
      detail: parent ? "所属目标 · " + parent : goalSummary(goal),
      time: goalTime(goal),
    });
  }
  for (const message of store.messages()) {
    if (!message.id.startsWith("profile_reply_")) continue;
    const reply = message.blocks[0];
    if (reply?.type !== "text") continue;
    rows.push({ title: "助手资料", detail: reply.markdown, time: message.createdAt });
  }
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const days = new Map<string, Activity[]>();
  for (const row of rows.sort((a, b) => b.time - a.time)) {
    const label = activityDay(row.time, today, yesterday);
    const group = days.get(label);
    if (group) group.push(row);
    else days.set(label, [row]);
  }
  return [...days.entries()];
}

function ActivityGroup(props: { label: string; rows: Activity[]; collapsed?: boolean }) {
  const expanded = signal(!props.collapsed);
  return (
    <View>
      <View role="button" accessibilityLabel={props.label} accessibilityState={{ expanded: expanded() }}
        onPress={() => { resizePanes(); expanded.set(!expanded()); }}
        class="h-12 flex-row items-center justify-between" style={feedback()} activeStyle={pressed()}>
        <Text class="text-[17px] font-semibold text-foreground">{props.label}</Text>
        <View class="size-5 items-center justify-center"
          style={{ ...feedback(), transitionProperty: "rotate", rotate: expanded() ? "0deg" : "180deg" }}>
          <Icon name="chevronDown" size={13} color={secondary()} strokeWidth={3} />
        </View>
      </View>
      {expanded() ? props.rows.map((row) => (
        <View class="flex-row gap-3.5 py-3 pl-1">
          <View class="mt-0.5 size-9 items-center justify-center rounded-full bg-linear-to-br from-[#687f97] to-[#90809e]">
            <Icon name="library" color="#e2e5ff" size={18} strokeWidth={2.25} />
          </View>
          <View class="flex-1 gap-0.5">
            <Text class="text-[16px] font-semibold leading-[22px] text-foreground">{row.title}</Text>
            {row.detail ? <Text class="text-[15px] leading-[21px] text-muted-foreground dark:text-[#99999f]">{row.detail}</Text> : null}
            {row.time ? <Text class="text-[15px] leading-[21px] text-muted-foreground dark:text-[#717175]">{clock(row.time)}</Text> : null}
          </View>
        </View>
      )) : null}
    </View>
  );
}

function Identity(props: Pick<Props, "store" | "onPrompt"> & { children?: JSX.Element }) {
  const editing = signal(false);
  return (
    <View class="items-center">
      <Menu open={editing()} onOpenChange={({ open }) => editing.set(open)}
        presentation="popover" align="start" offset={8}
        popupClass="w-[174px] rounded-[24px] bg-card p-2 shadow-xl dark:bg-[#323335]"
        popupStyle={{ ...feedback(), transitionProperty: "all", transformOrigin: "top left" }}
        popupStartingClass={reduceMotion() ? "" : "opacity-0 scale-90 -translate-y-1"}
        popupEndingClass={reduceMotion() ? "" : "opacity-0 scale-90 -translate-y-1"}
        trigger={
          <View accessibilityLabel="编辑助手资料" style={feedback()} activeStyle={pressed()} class="rounded-full">
            <Avatar size={80} />
            <View class="absolute bottom-0 right-0 size-7 items-center justify-center rounded-full bg-muted dark:bg-[#323335]">
              <Icon name="newChat" size={16} color={ink()} />
            </View>
          </View>
        }>
        <MenuItem onSelect={() => props.onPrompt("avatar")} style={feedback()} activeStyle={pressed()}
          class="h-[42px] flex-row items-center gap-3 rounded-[14px] px-3 hover:bg-muted focus:bg-muted dark:hover:bg-white/10">
          <Icon name="people" size={19} color={ink()} />
          <Text class="text-[16px] font-semibold text-foreground">更换虚拟形象</Text>
        </MenuItem>
        <MenuItem onSelect={() => props.onPrompt("name")} style={feedback()} activeStyle={pressed()}
          class="h-[42px] flex-row items-center gap-3 rounded-[14px] px-3 hover:bg-muted focus:bg-muted dark:hover:bg-white/10">
          <Text class="w-[19px] text-[15px] text-foreground">Aa</Text>
          <Text class="text-[16px] font-semibold text-foreground">编辑名称</Text>
        </MenuItem>
      </Menu>
      <View class="w-full items-center pt-5" style={{ ...profileIn(), transformOrigin: "50% -40px" }}>
        <View role="button" accessibilityLabel="编辑助手名称" onPress={() => editing.set(true)}
          class="max-w-full items-center" style={feedback()} activeStyle={pressed()}>
          <Text class="text-center text-[24px] font-bold leading-[32px] text-foreground" style={{ numberOfLines: 1 }}>
            {displayName(props.store.bootstrap().profile)}
          </Text>
          <Text class="text-[16px] font-medium leading-[21px] text-muted-foreground dark:text-[#99999f]">在线</Text>
        </View>
        {props.children}
      </View>
    </View>
  );
}

// The avatar is shared visually with the chat header. Only the controls and
// activity list grow away from its centre, 40 pt above the body.
function profileIn() {
  return reduceMotion() ? {} : createMotion({ enter: {
    duration: 230, easing: [0.21, 0.70, 0.22, 1], keyframes: { scale: [0.32, 1], opacity: [0.7, 1] },
  } }).style;
}

export function ProfileSheet(props: Props) {
  const days = computed(() => activityGroups(props.store));
  const scheduled = computed(() => props.store.schedules().filter((s) => s.status === "active")
    .map((s) => ({ title: s.title, detail: goalSummary(s), time: 0 })));
  const fade = createMotion({ enter: {
    keyframes: { opacity: [0, 1] }, duration: 90, easing: "easeOut",
  } });
  let list: ScrollRef | undefined;
  return (
    <View testID="profile-sheet" class="absolute inset-0 z-30">
      <View class="flex-1 overflow-hidden bg-background dark:bg-[#050505]" style={reduceMotion() ? undefined : fade.style}>
        <Scroll class="flex-1" contentClass="px-4 pb-8 pt-3" ref={(view) => { list = view; }}>
          <Identity store={props.store} onPrompt={props.onPrompt}>
            <View class="w-full">
              <View class="mt-5 mb-2 h-14 flex-row rounded-full bg-muted p-1.5 dark:bg-[#1f1f21]">
                <View role="button" accessibilityLabel="活动记录" accessibilityState={{ selected: true }}
                  class="flex-1 items-center justify-center gap-1 rounded-full bg-card dark:bg-[#27272a]"
                  onPress={() => list?.scrollTo({ y: 0, animated: !reduceMotion() })} style={feedback()} activeStyle={pressed()}>
                  {[0, 1, 2].map(() => (
                    <View class="flex-row items-center gap-1">
                      <View class="size-0.5 rounded-full bg-foreground" />
                      <View class="h-[1.5px] w-3 rounded-full bg-foreground" />
                    </View>
                  ))}
                </View>
                <View role="button" accessibilityLabel="打开目标面板" onPress={props.onGoals}
                  class="flex-1 items-center justify-center rounded-full hover:bg-black/5 dark:hover:bg-white/5"
                  style={feedback()} activeStyle={pressed()}>
                  <Icon name="goal" size={21} color={ink()} />
                </View>
              </View>
              {scheduled().length ? <ActivityGroup collapsed label={scheduled().length + "项预定任务"} rows={scheduled()} /> : null}
              {days().map(([label, rows]) => <ActivityGroup label={label} rows={rows} />)}
              {!days().length && !scheduled().length ? <Text class="py-8 text-center text-muted-foreground">暂无活动</Text> : null}
            </View>
          </Identity>
        </Scroll>
        <View class="absolute top-0 left-0 right-0 h-16" style={{ ...profileIn(), transformOrigin: "50% 52px", pointerEvents: "box-none" }}>
          <View role="button" accessibilityLabel="关闭助手资料" onPress={props.onClose} style={feedback()} activeStyle={pressed()}
            class="absolute left-4 top-3 size-12 items-center justify-center rounded-full bg-muted hover:bg-black/10 dark:bg-[#323335] dark:hover:bg-white/25">
            <Icon name="close" size={24} color={ink()} />
          </View>
          <View role="button" accessibilityLabel="设置" onPress={props.onSettings} style={feedback()} activeStyle={pressed()}
            class="absolute right-4 top-3 size-12 items-center justify-center rounded-full bg-muted hover:bg-black/10 dark:bg-[#323335] dark:hover:bg-white/25">
            <Icon name="settings" size={23} color={ink()} />
          </View>
        </View>
      </View>
    </View>
  );
}
