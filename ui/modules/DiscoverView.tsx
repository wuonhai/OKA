import {
  Clipboard, computed, createAnimatedValue, createMotion, effect, reduceMotion,
  Scroll, signal, Text, View, windowSize, type ScrollRef,
} from "nsh";
import { Dialog } from "nsh/base";
import { FileTypeIcon, Icon, type IconName } from "../design/icons";
import { ink } from "../design/controls";
import { enter, feedback, pressed } from "../design/motion";
import { Actions, DiscoverHeader, type Action, type HeaderProps } from "./DiscoverActions";
import { Goals } from "./Goals";
import {
  ideas, localFlags, relativeTime, stories,
  type DiscoverProps, type Idea, type Story,
} from "./discover";

function Portrait(props: { icon: IconName; small?: boolean }) {
  return (
    <View
      class="items-center justify-center rounded-full bg-[#f1f2f4] dark:bg-[#28292c]"
      style={{ width: props.small ? 40 : 44, height: props.small ? 40 : 44 }}
    >
      <Icon name={props.icon} color={ink()} size={21} strokeWidth={1.5} />
    </View>
  );
}

function StoryPreview(props: DiscoverProps & { story: Story }) {
  const files = props.story.files ?? [];
  const report = props.story.id === "task_seed_report";
  const notes = props.story.id === "task_seed_notes";
  const notesList = ["确认视觉规范", "完成接口联调", "核对待办和交付日期"];
  const conversion = [
    ["自然搜索", 6.8, "#566ee8"],
    ["内容社区", 4.9, "#7690ed"],
    ["信息流广告", 2.7, "#92abea"],
  ] as const;
  return (
    <View class="w-full max-w-[302px] gap-2 pt-2.5">
      {report || notes ? (
        <View
          role="button" onPress={() => props.onOpenArtifact(files[0])}
          accessibilityLabel={"查看" + files[0].title}
          class="h-[170px] justify-center gap-3 overflow-hidden rounded-xl border border-border px-4 hover:opacity-85"
          style={{ ...feedback(), backgroundColor: report ? "#eef2ff" : "#f5f1e8" }}
          activeStyle={pressed()}
        >
          <Text class="text-[15px] font-semibold text-[#1a2137]">
            {report ? "Q4 渠道转化率" : "产品评审 · 行动清单"}
          </Text>
          {report ? conversion.map(([name, value, shade]) => (
            <View class="flex-row items-center gap-2">
              <Text class="w-[60px] text-xs text-[#454c64]">{name}</Text>
              <View class="h-3 flex-1 rounded-sm bg-[#e1e7fc]">
                <View class="h-3 rounded-sm" style={{ width: `${value / 8 * 100}%`, backgroundColor: shade }} />
              </View>
              <Text class="w-9 text-right text-xs font-semibold text-[#30364b]">{value}%</Text>
            </View>
          )) : (
            <View class="gap-3">
              {notesList.map((item) => (
                <View class="flex-row items-center gap-2">
                  <View class="size-4 rounded border border-[#9c937f]" />
                  <Text class="flex-1 truncate text-[13px] text-[#544935]">{item}</Text>
                </View>
              ))}
              <Text class="text-xs text-[#82745f]">{files[0].title}</Text>
            </View>
          )}
        </View>
      ) : files.length ? (
        files.map((file) => (
          <View role="button" onPress={() => props.onOpenArtifact(file)} style={feedback()} activeStyle={pressed()}
            class="flex-row items-center gap-2 rounded-xl border border-border bg-card p-3 hover:bg-muted">
            {file.kind === "image" || file.kind === "video"
              ? <Icon name={file.kind === "image" ? "photo" : "video"} color={ink()} size={26} />
              : <FileTypeIcon filename={file.title} size={30} />}
            <Text class="flex-1 truncate text-sm text-foreground">{file.title}</Text>
          </View>
        ))
      ) : (
        <View role="button" onPress={props.onSchedules} class="self-start py-1">
          <Text class="text-sm text-[#0064d1] dark:text-[#79b4ff]">查看日程计划</Text>
        </View>
      )}
    </View>
  );
}

function LikeButton(props: { liked: boolean; toggle: () => void; title: string }) {
  const heart = createMotion();
  const toggle = () => {
    void heart.play({
      keyframes: { scale: props.liked ? [1, 0.8, 1] : [1, 0.82, 1.28, 0.96, 1] },
      duration: props.liked ? 160 : 300,
      easing: "easeOut",
    });
    props.toggle();
  };
  return (
    <View role="button" accessibilityLabel={(props.liked ? "取消喜欢 " : "喜欢 ") + props.title}
      accessibilityState={{ pressed: props.liked }} onPress={toggle}
      class="h-9 w-7 items-center justify-center rounded-full hover:bg-muted">
      <View style={heart.style}>
        {props.liked ? <Text class="text-[22px] text-[#e2415b]">♥</Text>
          : <Icon name="heart" size={20} color={ink()} strokeWidth={1.5} />}
      </View>
    </View>
  );
}

function Feed(props: DiscoverProps & HeaderProps & { wide: boolean }) {
  const liked = localFlags(props.store, "liked");
  const hidden = localFlags(props.store, "hidden");
  const filters = ["全部事件", "资源", "日程", "喜欢的事件", "已隐藏"];
  const filter = signal(filters[0]);
  const updates = computed(() => stories(props.store));
  const visible = () => updates().filter((story) => {
    if (filter() === "已隐藏") return hidden.has(story.id);
    if (hidden.has(story.id)) return false;
    if (filter() === "喜欢的事件") return liked.has(story.id);
    if (filter() === "资源") return !!story.files;
    if (filter() === "日程") return !story.files;
    return true;
  });
  const actions = (story: Story): Action[] => [
    ...(story.files ?? []).map((file) => ({ label: file.title, run: () => props.onOpenArtifact(file) })),
    { label: "复制文本", run: () => {
      void Clipboard.writeText(story.title + "\n" + story.summary)
        .then((result) => props.store.showToast(result === "failed" ? "无法写入剪贴板" : "已复制事件"))
        .catch(() => props.store.showToast("无法写入剪贴板"));
    } },
    { label: hidden.has(story.id) ? "恢复事件" : "隐藏事件", run: () => hidden.toggle(story.id) },
  ];
  return (
    <View>
      <DiscoverHeader title="事件" scroll={props.scroll} narrow={props.narrow}>
        <View class="flex-row items-center gap-3">
          {filter() !== filters[0] ? <Text class="text-sm text-muted-foreground">{filter()}</Text> : null}
          <Actions label="筛选事件" large filter items={filters.map((label) => ({
            label, run: () => filter.set(label), selected: filter() === label,
          }))} />
        </View>
      </DiscoverHeader>
      <View class="gap-[30px] pt-10" style={{ marginLeft: props.wide ? -52 : 0 }}>
        {visible().map((story) => (
          <View class="flex-row items-start gap-3">
            {windowSize().width >= 540 ? <Portrait icon={story.icon} small /> : null}
            <View class="flex-1">
              <View class="flex-row items-start gap-2">
                <Text class="flex-1 text-[17px] font-semibold leading-6 text-foreground">{story.title}</Text>
                <Text class="text-[13px] leading-6 text-muted-foreground">
                  {story.time ? relativeTime(story.time) : "已启用"}
                </Text>
                <Actions label={"更多操作 " + story.title} items={actions(story)} />
              </View>
              <Text class="pt-1 text-[16px] leading-[22px] text-foreground">{story.summary}</Text>
              <StoryPreview {...props} story={story} />
              <View class="mt-3 flex-row items-center gap-3">
                <LikeButton liked={liked.has(story.id)} toggle={() => liked.toggle(story.id)} title={story.title} />
                <View role="button" onPress={() => props.onDiscuss("我们聊聊「" + story.title + "」。" + story.summary)}
                  style={feedback()} activeStyle={pressed()}
                  class="h-9 flex-row items-center gap-2 rounded-full px-1 hover:bg-muted">
                  <Icon name="chat" size={19} color={ink()} strokeWidth={1.5} />
                  <Text class="text-[13px] text-foreground">讨论</Text>
                </View>
              </View>
            </View>
          </View>
        ))}
        {!visible().length ? (
          <View class="items-center gap-4 pt-12">
            <Text class="text-base text-muted-foreground">这里还没有事件</Text>
            {filter() !== filters[0] ? <View role="button" onPress={() => filter.set(filters[0])}>
              <Text class="text-sm text-foreground">查看全部事件</Text>
            </View> : null}
          </View>
        ) : null}
      </View>
    </View>
  );
}

function Ideas(props: DiscoverProps & HeaderProps) {
  const hidden = localFlags(props.store, "hiddenIdeas");
  const detail = signal<Idea | null>(null);
  const close = () => detail.set(null);
  const description = props.scroll.interpolate({ inputRange: [0, 40], outputRange: [1, 0] });
  return (
    <View>
      <DiscoverHeader title="点子" scroll={props.scroll} narrow={props.narrow} />
      <Text class="pt-2 text-[18px] leading-[26px] text-foreground" style={{ opacity: reduceMotion() ? 1 : description }}>
        我一直在思考各种新奇的方式来帮你。我会把我觉得超棒的点子放在这里。
      </Text>
      {ideas.map((section) => (
        <View class="pt-[42px]">
          {section.group ? <Text class="pb-5 text-[18px] font-bold leading-6 text-foreground">{section.group}</Text> : null}
          <View class="gap-6">
            {section.items.filter((idea) => !hidden.has(idea.title)).map((idea) => (
              <View class="flex-row items-start gap-3">
                <View role="button" accessibilityLabel={idea.title} onPress={() => detail.set(idea)} style={feedback()} activeStyle={pressed()}
                  class="flex-1 flex-row items-start gap-3 rounded-xl hover:bg-muted/60">
                  <Portrait icon={idea.icon} />
                  <View class="flex-1 gap-0.5">
                    <Text class="text-[16px] font-medium leading-[22px] text-foreground">{idea.title}</Text>
                    <Text class="text-[14px] leading-5 text-[#606062] dark:text-[#b1b1b6]">{idea.summary}</Text>
                  </View>
                </View>
                <Actions label={"更多操作 " + idea.title} items={[
                  { label: "查看点子", run: () => detail.set(idea) },
                  { label: "讨论", run: () => props.onDiscuss(idea.prompt) },
                  { label: "不感兴趣", run: () => hidden.toggle(idea.title) },
                ]} />
              </View>
            ))}
            {section.items.some((item) => hidden.has(item.title)) ? (
              <View role="button" class="self-start py-2" onPress={() => hidden.restore(section.items.map((item) => item.title))}>
                <Text class="text-sm text-muted-foreground">恢复本组已隐藏的点子</Text>
              </View>
            ) : null}
          </View>
        </View>
      ))}
      {detail() ? (
        <Dialog animation={reduceMotion() ? "none" : "fade"} style={enter("dialog")} accessibilityLabel="点子详情" onCancel={close} backdropClass="bg-black/30"
          class="m-auto w-[90%] max-w-[450px] gap-4 rounded-3xl bg-card p-6 shadow-xl">
          <View class="flex-row items-start justify-between">
            <Portrait icon={detail()!.icon} />
            <View role="button" accessibilityLabel="关闭点子" onPress={close} class="size-8 items-center justify-center rounded-full bg-muted">
              <Icon name="close" size={17} color={ink()} />
            </View>
          </View>
          <Text class="text-[22px] font-bold text-foreground">{detail()!.title}</Text>
          <Text class="text-base leading-6 text-foreground">{detail()!.summary}</Text>
          <Text class="rounded-xl bg-muted p-3 text-sm leading-[21px] text-muted-foreground">{detail()!.prompt}</Text>
          <View role="button" style={feedback()} activeStyle={pressed()} class="items-center rounded-full bg-[#0766cd] py-3 hover:opacity-90" onPress={() => {
            const prompt = detail()!.prompt;
            close();
            props.onDiscuss(prompt);
          }}>
            <Text class="text-[15px] font-semibold text-white">开始讨论</Text>
          </View>
        </Dialog>
      ) : null}
    </View>
  );
}

export function DiscoverView(props: DiscoverProps) {
  const width = signal(windowSize().width - 80);
  const scroll = createAnimatedValue(0);
  let scroller: ScrollRef | undefined;
  effect(() => {
    props.page;
    scroller?.scrollTo({ y: 0, animated: false });
  });
  return (
    <Scroll class={!!props.compact ? "flex-1 bg-background dark:bg-[#050505]" : "flex-1 bg-background"} ref={(view) => { scroller = view; }} onLayout={(event) => width.set(event.bounds.size.width)}
      testID="discover-scroll" smoothWheel={!reduceMotion()} scrollValue={scroll}
      contentClass="items-center pb-16"
      contentStyle={!!props.compact && props.page === "goals" ? { paddingHorizontal: 16, paddingTop: 12 } :
        { paddingHorizontal: width() < 600 ? 18 : width() < 940 ? 64 : 80, paddingTop: width() < 600 ? 56 : 44 }}>
      <View class="w-full max-w-[768px]">
        {props.page === "feed" ? <Feed {...props} scroll={scroll} narrow={width() < 600} wide={width() >= 1040} /> : null}
        {props.page === "ideas" ? <Ideas {...props} scroll={scroll} narrow={width() < 600} /> : null}
        {props.page === "goals" ? <Goals {...props} scroll={scroll} narrow={width() < 600 || !!props.compact} /> : null}
      </View>
    </Scroll>
  );
}
