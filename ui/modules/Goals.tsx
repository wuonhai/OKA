import { cleanup, computed, createMotion, reduceMotion, signal, Text, View } from "nsh";
import { Dialog } from "nsh/base";
import { Icon } from "../design/icons";
import { addGoalDraft, goalRows, isFinished, type Goal } from "../client/goals";
import { GoalRow } from "./GoalRow";
import { ink, secondary } from "../design/controls";
import { enter, feedback, pressed } from "../design/motion";
import { CompletedGoals, GoalMenu } from "./GoalMenu";
import { DiscoverHeader, type HeaderProps } from "./DiscoverActions";
import { localFlags, type DiscoverProps } from "./discover";

function CloseButton(props: { onPress: () => void }) {
  return (
    <View role="button" accessibilityLabel="关闭目标窗口" onPress={props.onPress}
      class="size-7 items-center justify-center rounded-full bg-card shadow-sm hover:bg-muted">
      <Icon name="close" size={15} color={ink()} />
    </View>
  );
}

function TrackingPulse(props: { personal: boolean }) {
  const glow = createMotion({
    enter: {
      keyframes: [
        { offset: 0, scale: 0.25, opacity: 0.2 },
        { offset: 0.45, scale: 1, opacity: 0.2 },
        { offset: 0.77, scale: 1, opacity: 0.2 },
        { offset: 1, scale: 1, opacity: 0 },
      ],
      duration: 3100, easing: "easeOut", iterations: "infinite",
    },
  });
  cleanup(() => glow.stop());
  return <View class={props.personal ? "absolute size-6 rounded-full bg-[#0564c9] dark:bg-[#69b4ff]" : "absolute size-5 rounded-full bg-[#018319] dark:bg-[#69d888]"} style={glow.style} />;
}

function GroupTitle(props: { personal: boolean; first: boolean; phone: boolean; onAdd: () => void }) {
  return (
    <View class={props.phone ? "mt-5 mb-2.5 flex-row items-center gap-2"
      : props.first ? "mt-7 mb-2.5 flex-row items-center gap-3" : "mt-[42px] mb-2.5 flex-row items-center gap-3"}>
      <View class="size-6 items-center justify-center">
        {!reduceMotion() ? <TrackingPulse personal={props.personal} /> : null}
        <View class={props.personal ? "size-1.5 rounded-full bg-[#0564c9] dark:bg-[#69b4ff]" : "size-[7px] rounded-full bg-[#018319] dark:bg-[#07e552]"} />
      </View>
      <Text class={props.phone ? props.personal
        ? "flex-1 text-[16px] font-bold leading-6 text-[#0564c9] dark:text-[#69b4ff]"
        : "flex-1 text-[16px] font-bold leading-6 text-[#018319] dark:text-[#07e552]"
        : props.personal ? "text-[18px] font-semibold leading-6 text-[#0564c9] dark:text-[#69b4ff]"
        : "text-[18px] font-semibold leading-6 text-[#018319] dark:text-[#69d888]"}>
        {props.personal ? "个人目标" : "追踪"}
      </Text>
      {props.phone && props.first ? (
        <View role="button" accessibilityLabel="添加目标" onPress={props.onAdd}
          hitSlop={10} class="size-6 items-center justify-center rounded-full hover:bg-muted"
          style={feedback()} activeStyle={pressed()}>
          <Icon name="plus" size={24} color={secondary()} strokeWidth={1.4} />
        </View>
      ) : null}
    </View>
  );
}

export function Goals(props: DiscoverProps & HeaderProps) {
  const { store } = props;
  const phone = () => !!props.compact;
  const add = () =>
    props.onDiscuss(
      addGoalDraft,
      !store.bootstrap().isMock
        ? { kind: "goal", id: "goals", label: "目标规划", excerpt: "新增长期目标" }
        : undefined,
    );
  const completed = signal(false);
  // Keep the original row visible while the blue check is shown and the save finishes.
  const pending = signal(new Map<string, Goal>());
  const preferences = localFlags(store, "goal-preferences");
  const captions = () => !preferences.has("hideCaptions");
  const autoSort = () => preferences.has("autoSort");
  const goals = computed(() => store.goals().map((g) => pending().get(g.id) ?? g));
  const groups = computed(() => {
    const rows = [...goals()];
    // Only move whole families. Dated tasks come first, paused plans last.
    const order = (g: Goal) => "kind" in g ? (g.status === "paused" ? Infinity : Number.MAX_SAFE_INTEGER - 1) :
      "dueAt" in g && typeof g.dueAt === "number" ? g.dueAt : Number.MAX_SAFE_INTEGER;
    if (autoSort()) rows.sort((a, b) => order(a) - order(b));
    const tracked: ReturnType<typeof goalRows> = [];
    const personal: ReturnType<typeof goalRows> = [];
    let group = tracked;
    for (const row of goalRows(rows, false)) {
      if (!row.depth) group = "category" in row.goal && row.goal.category ? personal : tracked;
      group.push(row);
    }
    return [
      { id: "tracked-goals", personal: false, rows: tracked },
      { id: "personal-goals", personal: true, rows: personal },
    ].filter((section) => section.rows.length);
  });
  let mounted = true;
  cleanup(() => { mounted = false; });
  const toggle = async (item: Goal) => {
    if (pending().has(item.id)) return;
    pending.update((prev) => new Map(prev).set(item.id, item));
    const until = Date.now() + (reduceMotion() || isFinished(item) ? 0 : 533);
    try {
      const ok = await store.toggleGoal(item);
      const remaining = until - Date.now();
      if (ok && mounted && remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
    } finally {
      if (mounted) pending.update((prev) => {
        const next = new Map(prev);
        next.delete(item.id);
        return next;
      });
    }
  };
  const deleting = signal<Goal | null>(null);
  const busy = signal(false);
  const error = signal("");
  const close = () => {
    if (busy()) return;
    deleting.set(null);
    error.set("");
  };
  const confirmDelete = async () => {
    const goal = deleting();
    if (busy() || !goal) return;
    busy.set(true);
    error.set("");
    try {
      const ok = "kind" in goal ? await store.deleteSchedule(goal.id) : await store.deleteTodo(goal.id);
      if (ok) deleting.set(null);
      else error.set("未能删除目标，请重试");
    } catch {
      error.set("未能删除目标，请检查连接");
    } finally {
      busy.set(false);
    }
  };
  const menu = () => (
    <GoalMenu phone={phone()} showCaptions={captions()} autoSort={autoSort()}
      onCaptions={() => preferences.toggle("hideCaptions")}
      onSort={() => preferences.toggle("autoSort")}
      onCompleted={() => completed.set(true)} />
  );
  return (
    <View>
      {phone() ? (
        <View class="z-20 h-12 flex-row items-center justify-end"
          style={{ position: "sticky", top: 12, marginBottom: 80, pointerEvents: "box-none" }}>
          {menu()}
        </View>
      ) : (
        <DiscoverHeader title="目标" scroll={props.scroll} narrow={props.narrow}>
          {menu()}
        </DiscoverHeader>
      )}
      {phone() ? <Text class="text-[24px] font-bold leading-8 text-foreground">目标</Text> : null}
      {groups().map((section, index) => (
        <View testID={section.id}>
          <GroupTitle personal={section.personal} first={index === 0} phone={phone()} onAdd={add} />
          {section.rows.map(({ goal, depth }) => (
            <GoalRow item={goal} depth={depth} narrow={props.narrow} phone={phone()} showCaption={captions()}
              parentTitle={"parentId" in goal && goal.parentId ? goals().find((g) => g.id === goal.parentId)?.title : undefined}
              attachContext={!store.bootstrap().isMock}
              onDiscuss={props.onDiscuss} pending={pending().has(goal.id)} onToggle={() => void toggle(goal)}
              onDelete={() => deleting.set(goal)} />
          ))}
        </View>
      ))}
      {!groups().length ? (
        <View>
          {phone() ? <GroupTitle personal={false} first phone onAdd={add} /> : null}
          <Text class="mt-3 text-[15px] leading-6 text-muted-foreground">
            在聊天里告诉我你想完成什么，我会把目标记在这里。
          </Text>
        </View>
      ) : null}
      {completed() && !deleting() ? (
        <CompletedGoals goals={goals().filter(isFinished)}
          completedAt={(goal) => goal.completedAt ?? 0}
          onClose={() => completed.set(false)} onRestore={(goal) => void toggle(goal)}
          onDelete={(goal) => deleting.set(goal)} />
      ) : null}
      {deleting() ? (
        <Dialog accessibilityLabel="删除目标" role="alertdialog" animation="none" style={enter("goalDialog")} backdropStyle={enter("goalBackdrop")}
          onCancel={close}
          closeOnBackdropPress={!busy()} closeOnEscape={!busy()}
          backdropClass="bg-black/10 dark:bg-black/45"
          class="m-auto w-[92%] max-w-[420px] gap-4 rounded-[32px] bg-background px-6 pt-4 pb-6 shadow-xl">
          <View class="-mr-2 h-7 flex-row items-center justify-between">
            <Text class="text-[18px] font-bold text-foreground">删除目标</Text>
            {!busy() ? <CloseButton onPress={close} /> : null}
          </View>
          <Text class="text-[16px] text-foreground">{"确定删除「" + deleting()?.title + "」吗？" +
            ("kind" in deleting()! ? "对应的定时计划也会删除。" : "对应的待办也会删除。")}</Text>
          <View class="flex-row justify-end gap-2">
            <View role="button" disabled={busy()} onPress={close} class="rounded-full bg-muted px-4 py-2">
              <Text class="text-[15px] text-foreground">取消</Text>
            </View>
            <View role="button" disabled={busy()} onPress={() => void confirmDelete()} class="rounded-full bg-destructive px-4 py-2">
              <Text class="text-[15px] text-destructive-foreground">确认删除</Text>
            </View>
          </View>
          {error() ? <Text class="text-sm text-destructive">{error()}</Text> : null}
        </Dialog>
      ) : null}
    </View>
  );
}
