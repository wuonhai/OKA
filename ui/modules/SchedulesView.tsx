import { computed, createMotion, reduceMotion, Scroll, signal, Text, View, windowSize } from "nsh";
import { Input, Select, Switch } from "nsh/base";
import type { OkaStore } from "../client/okaClient";
import { ink, ModalSheet, Pill, Pressable, RoundButton, secondary } from "../design/controls";
import { Icon } from "../design/icons";
import { focusRing } from "../design/motion";
import type { Schedule, TodoItem, Watcher } from "../protocol/types";
import { Actions } from "./DiscoverActions";

const tabs = [
  ["schedules", "定时计划", "计划"],
  ["watchers", "实时监听", "监听"],
  ["todos", "轻待办", "待办"],
] as const;
type Tab = typeof tabs[number][0];
type Entry = Schedule | Watcher | TodoItem;
type Editor = { tab: Tab; item?: Entry };

const frequency: Record<Schedule["kind"], string> = {
  daily: "每天", weekdays: "工作日", once: "仅一次", weekly: "每周", monthly: "每月", cron: "Cron",
};
const examples: Record<Schedule["kind"], string> = {
  daily: "08:30", weekdays: "08:30", once: "2027-01-15 08:30",
  weekly: "周五 17:30", monthly: "15日 08:30", cron: "30 8 * * 1-5",
};
const sources: Record<Watcher["sourceKind"], string> = {
  http: "HTTP", web_socket: "WebSocket", sse: "SSE", webhook: "Webhook",
  filesystem: "文件系统", browser_cdp: "浏览器",
};
const filters: Record<Tab, Record<string, string>> = {
  schedules: { active: "进行中", paused: "已暂停", completed: "已结束" },
  watchers: { active: "监听中", paused: "已暂停", error: "异常" },
  todos: { open: "待完成", done: "已完成", snoozed: "已推迟", dropped: "已取消" },
};

function validTime(kind: Schedule["kind"], expression: string): boolean {
  const time = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (kind === "cron") return /^[\d*/,-]+(?:\s+[\d*/,-]+){4}$/.test(expression);
  if (kind === "daily" || kind === "weekdays") return time.test(expression);
  const [day, clock, extra] = expression.split(/\s+/);
  if (extra || !time.test(clock)) return false;
  if (kind === "weekly") return /^周[一二三四五六日天]$/.test(day);
  if (kind === "monthly") return /^(?:0?[1-9]|[12]\d|3[01])日$/.test(day);
  if (!/^\d{4}-\d\d-\d\d$/.test(day)) return false;
  const date = new Date(day + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day;
}

function Choice(props: {
  label: string; options: Record<string, string>; value: string; onChange: (value: string) => void;
}) {
  return (
    <Select accessibilityLabel={props.label} value={props.value} presentation="popover"
      items={Object.entries(props.options).map(([value, title]) => ({ value, title }))}
      onChange={(event) => { if (event.value) props.onChange(event.value); }}
      popupClass="min-w-[152px] rounded-2xl border border-border bg-card p-1.5 shadow-lg"
      itemClass="h-10 justify-center rounded-xl px-3 text-[15px] text-foreground focus:bg-muted selected:font-semibold"
      trigger={
        <View focusStyle={focusRing()} class="h-11 flex-row items-center justify-between gap-2 rounded-xl bg-muted px-3 hover:opacity-80">
          <Text class="text-[15px] text-foreground">{props.options[props.value]}</Text>
          <Icon name="chevronDown" size={15} color={secondary()} />
        </View>
      }
    />
  );
}

function EntryDialog(props: {
  store: OkaStore; editor: Editor; onClose: () => void; onCreated: () => void;
}) {
  const { store, editor } = props;
  const panel = createMotion({ enter: { keyframes: { scale: [0.975, 1] }, duration: 160 } });
  const { tab, item } = editor;
  const plan = item && "kind" in item ? item : undefined;
  const watcher = item && "sourceKind" in item ? item : undefined;
  const noun = tabs.find(([id]) => id === tab)![2];
  const title = signal(item ? "name" in item ? item.name : item.title : "");
  const details = signal(plan?.prompt ?? watcher?.conditionSummary ?? "");
  const kind = signal<Schedule["kind"]>(plan?.kind ?? "daily");
  const expression = signal(plan?.expression ?? "08:30");
  const source = signal<Watcher["sourceKind"]>(watcher?.sourceKind ?? "http");
  const target = signal(watcher?.target ?? "");
  const cooldown = signal(String(watcher?.cooldownSec ?? 300));
  const busy = signal(false);
  const deleting = signal(false);
  const error = signal("");
  const close = () => { if (!busy()) props.onClose(); };

  async function submit() {
    if (busy()) return;
    const name = title().trim();
    const prompt = details().trim();
    const when = expression().trim();
    const seconds = Number(cooldown());
    if (!deleting()) {
      if (!name) return error.set("请填写" + noun + "名称");
      if (tab === "schedules") {
        if (!validTime(kind(), when)) return error.set("请按示例填写执行时间，如 " + examples[kind()]);
        if (!prompt) return error.set("请填写计划要执行的内容");
      }
      if (tab === "watchers") {
        if (!target().trim() || !prompt) return error.set("请填写监听地址和触发条件");
        if (!/^\d+$/.test(cooldown()) || !Number.isSafeInteger(seconds) || seconds > 4294967295)
          return error.set("冷却时间应为非负整数");
      }
    }
    busy.set(true);
    error.set("");
    try {
      let ok: boolean;
      if (item && deleting()) {
        ok = tab === "schedules" ? await store.deleteSchedule(item.id) :
          tab === "watchers" ? await store.deleteWatcher(item.id) : await store.deleteTodo(item.id);
      } else if (tab === "schedules") {
        const draft = { title: name, prompt, kind: kind(), expression: when };
        ok = plan ? await store.updateSchedule(plan.id, draft)
          : await store.createSchedule({ ...draft, timezone: "Asia/Shanghai", deliveryTarget: "主聊天" });
      } else if (tab === "watchers") {
        const draft = {
          name, target: target().trim(), sourceKind: source(), cooldownSec: seconds, conditionSummary: prompt,
        };
        ok = watcher ? await store.updateWatcher(watcher.id, draft) : await store.createWatcher(draft);
      } else {
        ok = item ? await store.updateTodo(item.id, name) : await store.createTodo(name);
      }
      if (!ok) return error.set("未能保存更改，请稍后重试");
      if (!item) props.onCreated();
      props.onClose();
    } catch {
      error.set("未能保存更改，请检查连接");
    } finally {
      busy.set(false);
    }
  }

  const heading = () => (deleting() ? "删除" : item ? "编辑" : "新建") + noun;

  return (
    <ModalSheet
      animation={reduceMotion() ? "none" : "fade"}
      accessibilityLabel={heading()}
      role={deleting() ? "alertdialog" : "dialog"}
      onCancel={close}
      closeOnBackdropPress={!busy()}
      closeOnEscape={!busy()}
      backdropClass="bg-black/15 dark:bg-black/45"
      style={reduceMotion() ? undefined : panel.style}
      class="m-auto w-[92%] max-w-[440px] gap-4 rounded-[30px] bg-card p-6 shadow-xl"
    >
      <View class="flex-row items-center justify-between">
        <Text class="text-[19px] font-bold text-foreground">
          {heading()}
        </Text>
        <RoundButton icon="close" label="关闭编辑窗口" size={32} filled onPress={close} />
      </View>
      {deleting() ? (
        <Text class="text-[16px] leading-6 text-foreground" style={{ numberOfLines: 4 }}>
          {"确定删除「" + title() + "」吗？" + (tab === "todos" ? "该事项也会从目标中移除。" : "")}
        </Text>
      ) : (
        <Scroll class="shrink" style={{ maxHeight: Math.max(96, windowSize().height - 240) }}
          contentClass="gap-3">
          <Input autoFocus testID="entry-title" accessibilityLabel={noun + "名称"} placeholder={noun + "名称"}
            maxLength={100} value={title()} onChange={(e) => title.set(e.value)}
            class="h-11 rounded-xl bg-muted px-3 text-[15px] text-foreground" />
          {tab === "schedules" ? (
            <View class="gap-3">
              <Text class="mt-1 text-sm text-muted-foreground">{"执行时间 · " + (plan?.timezone ?? "Asia/Shanghai")}</Text>
              <View class="flex-row items-center gap-2">
                <Choice label="重复频率" options={frequency} value={kind()}
                  onChange={(value) => {
                    const next = value as Schedule["kind"];
                    if (!validTime(next, expression())) expression.set(next === "once" ? "" : examples[next]);
                    kind.set(next);
                    error.set("");
                  }} />
                <Input testID="entry-when" accessibilityLabel="执行时间" placeholder={examples[kind()]}
                  value={expression()} onChange={(e) => expression.set(e.value)}
                  class="h-11 flex-1 rounded-xl bg-muted px-3 text-[15px] text-foreground" />
              </View>
            </View>
          ) : null}
          {tab === "watchers" ? (
            <View class="gap-3">
              <View class="flex-row items-center justify-between">
                <Text class="text-sm text-muted-foreground">监听来源</Text>
                <Choice label="监听来源" options={sources} value={source()}
                  onChange={(value) => source.set(value as Watcher["sourceKind"])} />
              </View>
              <Input testID="entry-target" accessibilityLabel="监听地址" placeholder="监听地址或路径"
                value={target()} onChange={(e) => target.set(e.value)}
                class="h-11 rounded-xl bg-muted px-3 text-[15px] text-foreground" />
              <View class="flex-row items-center justify-between">
                <Text class="text-sm text-muted-foreground">冷却时间（秒）</Text>
                <Input testID="entry-cooldown" accessibilityLabel="冷却时间" value={cooldown()} maxLength={10}
                  onChange={(e) => cooldown.set(e.value)} class="h-11 w-24 rounded-xl bg-muted px-3 text-[15px] text-foreground" />
              </View>
            </View>
          ) : null}
          {tab !== "todos" ? (
            <Input testID="entry-details" multiline maxLength={2000} accessibilityLabel={tab === "schedules" ? "计划内容" : "触发条件"}
              placeholder={tab === "schedules" ? "希望我做什么？" : "什么情况下提醒你？"}
              value={details()} onChange={(e) => details.set(e.value)}
              class="h-[100px] rounded-xl bg-muted p-3 text-[15px] text-foreground" />
          ) : null}
        </Scroll>
      )}
      {error() ? <Text class="text-sm text-destructive">{error()}</Text> : null}
      <View class="flex-row items-center gap-2.5">
        {item ? (
          <Pressable role="button" onPress={() => {
            if (busy()) return;
            deleting.update((v) => !v);
            error.set("");
          }} class="h-11 justify-center rounded-full px-3 transition-colors duration-150 hover:bg-muted">
            <Text class={deleting() ? "text-[15px] text-foreground" : "text-[15px] text-destructive"}>
              {deleting() ? "取消" : "删除" + noun}
            </Text>
          </Pressable>
        ) : null}
        <Pressable role="button" onPress={() => void submit()}
          class={deleting() ? "h-11 flex-1 items-center justify-center rounded-full bg-destructive transition duration-150 hover:opacity-90 active:scale-95"
            : "h-11 flex-1 items-center justify-center rounded-full bg-primary transition duration-150 hover:opacity-90 active:scale-95"}>
          <Text class={deleting() ? "text-[15px] font-semibold text-destructive-foreground" : "text-[15px] font-semibold text-white"}>
            {busy() ? "保存中…" : deleting() ? "确认删除" : item ? "保存更改" : "创建" + noun}
          </Text>
        </Pressable>
      </View>
    </ModalSheet>
  );
}

function EntryRow(props: { store: OkaStore; entry: Entry; edit: () => void }) {
  const { store, entry } = props;
  const watcher = "sourceKind" in entry ? entry : undefined;
  const plan = "kind" in entry ? entry : undefined;
  const title = "name" in entry ? entry.name : entry.title;
  const finished = entry.status === "done" || entry.status === "completed";
  const detail = plan ? frequency[plan.kind] + " · " + plan.expression + " · " + (plan.deliveryTarget || "主聊天")
    : watcher ? sources[watcher.sourceKind] + " · 冷却 " + watcher.cooldownSec + " 秒" +
      (watcher.activeWindow ? " · " + watcher.activeWindow : "") +
      (watcher.silenceTimeoutSec ? " · 静默超时 " + watcher.silenceTimeoutSec + " 秒" : "") : "";
  return (
    <View class="flex-row items-start gap-3">
      {"kind" in entry || "sourceKind" in entry ? (
        <View class="size-6 items-center justify-center">
          <Icon name={watcher ? "radio" : "calendar"} size={21} color={finished ? secondary() : ink()} strokeWidth={1.5} />
        </View>
      ) : (
        <Pressable role="checkbox" accessibilityState={{ checked: finished }} accessibilityLabel={(finished ? "重新打开 " : "完成 ") + title}
          onPress={() => void store.toggleTodo(entry)} class="size-6 items-center justify-center rounded-lg transition duration-150 hover:bg-muted active:scale-90">
          <View class={finished ? "size-[18px] items-center justify-center rounded-[3px] bg-[#018319]"
            : "size-[18px] rounded-[3px] border-2 border-[#717171] dark:border-[#a7a7a7]"}>
            {finished ? <Icon name="check" size={14} color="#ffffff" strokeWidth={2.2} /> : null}
          </View>
        </Pressable>
      )}
      <View class="flex-1 gap-2">
        <Pressable role="button" accessibilityLabel={"编辑 " + title} onPress={props.edit}
          class="gap-1 rounded-lg transition-colors duration-150 hover:bg-muted/50">
          <Text class={finished ? "text-[16px] font-medium leading-6 text-muted-foreground"
            : "text-[16px] font-semibold leading-6 text-foreground"}>{title}</Text>
          {detail ? <Text class="text-sm leading-5 text-muted-foreground">{detail}</Text> : null}
          {watcher ? <Text class="text-sm leading-5 text-muted-foreground" style={{ numberOfLines: 1 }}>{watcher.target}</Text> : null}
          {watcher || plan ? <Text class="text-[15px] leading-[21px] text-foreground">{plan?.prompt ?? watcher?.conditionSummary}</Text> : null}
        </Pressable>
        {watcher ? (
          <Pressable role="button" accessibilityLabel={"试运行 " + title} onPress={() => void store.dryRunWatcher(watcher)}
            class="self-start flex-row items-center gap-1 rounded-full bg-muted px-3 py-1.5 transition duration-150 hover:opacity-75 active:scale-95">
            <Icon name="refresh" size={13} color={ink()} />
            <Text class="text-[13px] font-medium text-foreground">试运行</Text>
          </Pressable>
        ) : null}
      </View>
      {!finished && (plan || watcher) ? (
        <Switch checked={entry.status === "active"} accessibilityLabel={(plan ? "切换计划 " : "切换监听 ") + title}
          onChange={() => { if (plan) void store.toggleSchedule(plan); else if (watcher) void store.toggleWatcher(watcher); }}
          hitSlop={4} trackClass="w-[40px] rounded-full bg-[#cacacc] p-0.5 transition-colors duration-150 dark:bg-[#606065] checked:bg-primary dark:checked:bg-primary"
          thumbClass="size-5 rounded-full bg-white shadow-xs transition-transform duration-150 checked:translate-x-4" />
      ) : null}
      <RoundButton label={"管理 " + title} icon="dotsH" size={24} onPress={props.edit} />
    </View>
  );
}

export function SchedulesView(props: { store: OkaStore }) {
  const { store } = props;
  const width = signal(windowSize().width - 80);
  const tab = signal<Tab>("schedules");
  const filter = signal("all");
  const search = signal(false);
  const query = signal("");
  const editor = signal<Editor | null>(null);
  const reset = () => { filter.set("all"); query.set(""); search.set(false); };
  const results = createMotion({ enter: "fadeIn", duration: 160 });
  function showTab(next: Tab) {
    if (tab() === next) return;
    const from = tabs.findIndex(([id]) => id === tab());
    const to = tabs.findIndex(([id]) => id === next);
    tab.set(next);
    reset();
    void results.play({ keyframes: { translateX: [to > from ? 8 : -8, 0], opacity: [0.45, 1] }, duration: 160 });
  }
  const noun = () => tabs.find(([id]) => id === tab())![2];
  const items = computed<Entry[]>(() => tab() === "schedules" ? store.schedules()
    : tab() === "watchers" ? store.watchers() : store.todos());
  const groups = computed(() => {
    const q = query().trim().toLowerCase();
    return Object.entries(filters[tab()]).map(([status, label]) => ({
      status,
      label: tab() === "schedules" && status === "active" ? "即将执行" : label,
      entries: items().filter((item) => {
        if (item.status !== status || (filter() !== "all" && filter() !== status)) return false;
        if (!q) return true;
        const content = "kind" in item ? [item.title, item.prompt, item.expression, frequency[item.kind]]
          : "sourceKind" in item ? [item.name, item.target, item.conditionSummary, sources[item.sourceKind]] : [item.title];
        return content.join(" ").toLowerCase().includes(q);
      }),
    })).filter((group) => group.entries.length);
  });

  return (
    <Scroll testID="schedule-page" class="flex-1 bg-background" onLayout={(e) => width.set(e.bounds.size.width)}
      contentClass="items-center pb-16"
      contentStyle={{ paddingHorizontal: width() < 600 ? 18 : width() < 940 ? 64 : 80, paddingTop: width() < 600 ? 56 : 44 }}>
      <View class="w-full max-w-[768px]">
        <View class="flex-row items-center justify-between">
          <Text class="text-[34px] font-bold leading-[40px] text-foreground">日程计划</Text>
          <View class="flex-row items-center gap-2">
            <RoundButton icon="search" label="搜索日程" onPress={() => { search.update((v) => !v); query.set(""); }} />
            <Pill label={"新建" + noun()} icon="plus" primary onPress={() => editor.set({ tab: tab() })} />
          </View>
        </View>
        {search() ? (
          <View class="mt-5 h-11 flex-row items-center gap-2 rounded-full bg-muted pl-4 pr-1.5">
            <Icon name="search" color={secondary()} size={17} />
            <Input autoFocus testID="schedule-search" placeholder={"搜索" + noun()}
              class="h-11 flex-1 text-[15px] text-foreground" value={query()} onChange={(e) => query.set(e.value)} />
            <RoundButton icon="close" label="关闭日程搜索" size={32} muted onPress={() => { search.set(false); query.set(""); }} />
          </View>
        ) : null}
        <View class="mt-6 flex-row items-center border-b border-border" style={{ gap: width() < 440 ? 16 : 26 }}>
          {tabs.map(([id, label]) => (
            <Pressable role="button" accessibilityState={{ selected: tab() === id }} onPress={() => showTab(id)}
              class={tab() === id ? "h-11 justify-center border-b-2 border-foreground transition-colors duration-150"
                : "h-11 justify-center border-b-2 border-transparent transition-colors duration-150 hover:opacity-80"}>
              <Text class={tab() === id ? "text-[16px] font-semibold text-foreground" : "text-[16px] text-muted-foreground"}>{label}</Text>
            </Pressable>
          ))}
          <View class="ml-auto flex-row items-center gap-2">
            {filter() !== "all" && width() > 500 ? <Text class="text-sm text-muted-foreground">{filters[tab()][filter()]}</Text> : null}
            <Actions filter label={"筛选" + noun()} items={Object.entries({ all: "全部", ...filters[tab()] }).map(([id, label]) => ({
              label, run: () => filter.set(id), selected: filter() === id,
            }))} />
          </View>
        </View>
        <View style={results.style}>
          {groups().map((group) => (
            <View class="mt-7 gap-6">
              <View class="flex-row items-center gap-3">
                <View class="size-6 items-center justify-center">
                  <View class={group.status === "active" || group.status === "open"
                    ? "size-[7px] rounded-full bg-[#018319] dark:bg-[#69d888]" : "size-[7px] rounded-full bg-muted-foreground"} />
                </View>
                <Text class={group.status === "active" || group.status === "open"
                  ? "text-[18px] font-semibold leading-6 text-[#018319] dark:text-[#69d888]"
                  : "text-[18px] font-semibold leading-6 text-muted-foreground"}>{group.label}</Text>
                <Text class="text-sm text-muted-foreground">{group.entries.length}</Text>
              </View>
              {group.entries.map((item) => (
                <EntryRow store={store} entry={item} edit={() => editor.set({ tab: tab(), item })} />
              ))}
            </View>
          ))}
          {!groups().length ? (
            <View class="mt-14 items-center gap-4">
              <Icon name={tab() === "schedules" ? "calendar" : tab() === "todos" ? "goal" : "radio"} size={32} color={secondary()} />
              <Text class="text-[16px] text-muted-foreground">
                {(query() || filter() !== "all" ? "没有符合条件的" : "暂无") + noun()}
              </Text>
              {query() || filter() !== "all" ? <Pill label="清除筛选" onPress={reset} /> : null}
            </View>
          ) : null}
        </View>
      </View>
      {editor() ? <EntryDialog store={store} editor={editor()!} onClose={() => editor.set(null)} onCreated={reset} /> : null}
    </Scroll>
  );
}
