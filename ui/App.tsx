import {
  cleanup,
  computed,
  effect,
  LayoutAnimation,
  Clipboard,
  createAnimatedValue,
  createMotion,
  keymap,
  keyboardFrame,
  safeAreaInsets,
  mount,
  platform,
  reduceMotion,
  ScreenTransition,
  signal,
  Storage,
  Text,
  View,
  windowSize,
} from "nsh";
import { currentWindow } from "nsh/desktop";
import { displayName, loadIdentity, profileDraft } from "./client/identity";
import type { LibraryItem } from "./client/library";
import { OkaStore } from "./client/okaClient";
import { ActionRow, ModalSheet, RoundButton } from "./design/controls";
import { enter, fadeRemoved, fadePanel, focusRing } from "./design/motion";
import { AuthGate } from "./modules/AuthGate";
import { ByokModelModal } from "./modules/ByokModelModal";
import { createComposerDrafts } from "./modules/ChatComposer";
import { ChatView } from "./modules/ChatView";
import { Companion, type CompanionPanel, type Preferences, type ProfileEdit } from "./modules/Companion";
import { DiscoverView } from "./modules/DiscoverView";
import { LibraryPanel, LibraryView, type Category } from "./modules/LibraryView";
import { ChatHeader, Rail, Threads, type Page } from "./modules/Navigation";
import { MobileDrawer, MobileFrame } from "./modules/MobileNav";
import { ProfileSheet } from "./modules/ProfileSheet";
import { PreviewModal } from "./modules/PreviewModal";
import { SchedulesView } from "./modules/SchedulesView";
import { Search } from "./modules/Search";
import { restoreAppearance, SettingsView } from "./modules/SettingsView";
import type { Artifact, ContextRef, DocumentPreviewPayload } from "./protocol/types";

type Panel = CompanionPanel | "menu" | "search" | "settings" | null;

export function App() {
  if (platform.os === "windows") currentWindow().set({ title: "oka" });
  const store = new OkaStore();
  loadIdentity(() => store.bootstrap().profile);
  const profileVisible = signal(false);
  const insets = safeAreaInsets();
  const route = signal<Page>("chat");
  const collapsed = signal(false);
  const split = signal(false);
  const drawer = signal<"chat" | "files" | null>(null);
  const panel = signal<Panel>(null);
  const preferences = signal<Preferences>("appearance");
  const editing = signal("");
  const removeThread = signal(false);
  const viewMotion = createMotion();
  const goalOffset = createAnimatedValue(0);
  const chatOpacity = createAnimatedValue(1);
  const railAvatar = createMotion();
  cleanup(() => { void goalOffset.stop(); void chatOpacity.stop(); });
  const sheetMotion = createMotion();
  const preview = signal<{ artifact: Artifact; data: DocumentPreviewPayload } | null>(null);
  const lastOpenedId = signal("");
  const draft = signal("");
  const drafts = new Map<string, string>();
  const composerDrafts = createComposerDrafts();
  const category = signal<Category>("all");
  const filesSource = signal<"all" | "assistant" | "user">("all");
  const filesMedia = signal(false);
  const filesQuery = signal("");
  // Keep at least 640 points of workspace beside desktop navigation.
  // Reserve the rail before layout, so moving it never toggles the breakpoint.
  const room = () => windowSize().width - insets().left - insets().right;
  const mobile = () => room() < 720 || (room() < 960 && windowSize().height <= 500);
  const wide = () => room() - 80 - 240 >= 640;
  const twoPanes = computed(() => split() && room() >= 980 && route() !== "chat");
  const chatVisible = computed(() => twoPanes() || route() === "chat");
  const showCenter = computed(() => mobile() || chatVisible());
  const chatList = () => route() === "chat" && !collapsed() && wide();
  const filesList = () => route() === "library" && !twoPanes() && wide();
  const compact = computed(() => mobile() || twoPanes());
  let previousKeyboard = keyboardFrame().height;
  effect(() => {
    const { height, duration } = keyboardFrame();
    if (height === previousKeyboard) return;
    const toggling = !!height !== !!previousKeyboard;
    previousKeyboard = height;
    if (!toggling || !compact() || reduceMotion()) return;
    LayoutAnimation.configureNext({
      duration: duration || 190,
      update: { type: "bezier", bezier: [0.18, 0.72, 0.21, 1] },
      delete: { type: "easeOut", property: "opacity", duration: 70 },
      create: { type: "easeOut", property: "opacity", duration: 110 },
    });
  });
  function dismissProfile() {
    if (!profileVisible()) return;
    fadeRemoved();
    profileVisible.set(false);
  }
  const showProfile = (mode: ProfileEdit) => {
    if (compact()) profileVisible.set(true);
    else promptProfile(mode);
  };
  let previewRequest = 0;

  void restoreAppearance();
  void Storage.getItem("oka.keepThreads")
    .then((value) => {
      if (value === "false") collapsed.set(true);
    })
    .catch(() => {});
  void store.connect();
  cleanup(() => store.dispose());

  function closePanel() {
    const current = panel();
    if (current === "settings" || current === "search") fadePanel(current);
    else if (current) fadeRemoved();
    panel.set(null);
  }
  function hideDrawer() { drawer.set(null); }
  function showDrawer(kind: "chat" | "files") { drawer.set(kind); }
  // Windows can present a layout change in one frame when the host has no
  // snapshot transition. Animate the reflowed pane as a unit on both targets.
  function revealPane(opening: boolean) {
    if (reduceMotion()) {
      viewMotion.reset();
      goalOffset.set(0);
      chatOpacity.set(1);
      railAvatar.reset();
      return;
    }
    if (route() === "goals") {
      // The column snaps to its new width first. Only the last part of its
      // travel is visible, with a separate, slower fade on the incoming chat.
      // Seed both host values before mounting the chat. Starting a motion
      // afterwards can expose the final layout for a frame on Windows.
      goalOffset.set(opening ? -92 : 96);
      void goalOffset.timing(0, { duration: opening ? 145 : 150, easing: [0.15, 0.85, 0.19, 1] });
      if (opening) {
        chatOpacity.set(0.12);
        void chatOpacity.timing(1, { duration: 150, easing: [0.2, 0.55, 0.3, 1] });
      } else {
        // The compact 480 px pane replaces the rail. Its avatar returns to x=40.
        void railAvatar.play({
          duration: 380, easing: [0.21, 0.14, 0.05, 1],
          keyframes: { translateX: [200, 0], scale: [1.67, 1] },
        });
      }
      return;
    }
    void viewMotion.play({
      duration: (platform.os === "web" ? 148 : 128) - (opening ? 16 : 0),
      easing: [0.28, 0.55, 0.48, 1],
      keyframes: { opacity: [0.66, 1], translateX: [opening ? -16 : 16, 0] },
    });
  }
  function toggleSplit() {
    if (room() < 980) {
      showDrawer("chat");
      return;
    }
    revealPane(!split());
    split.update((v) => !v);
  }
  function dismiss() {
    if (store.byokModalOpen()) store.closeByokModal();
    else if (preview() || pendingPreview()) closePreview();
    else if (panel()) closePanel();
    else if (profileVisible()) dismissProfile();
    else if (drawer()) hideDrawer();
    else if (twoPanes()) toggleSplit();
  }
  function openSettings(section: Preferences = "appearance") {
    closePreview();
    profileVisible.set(false);
    hideDrawer();
    if (reduceMotion()) sheetMotion.reset();
    else
      void sheetMotion.play({
        duration: 240,
        easing: [0.22, 0.4, 0.4, 1],
        keyframes: { opacity: [0.85, 1], scale: [0.925, 1], translateY: [8, 0] },
      });
    preferences.set(section);
    panel.set("settings");
  }
  function browse(c: Category) {
    category.set(c);
    filesMedia.set(c === "audio" || c === "image" || c === "video");
    filesQuery.set("");
    drawer.set(null);
  }
  function navigate(page: Page | "search") {
    closePreview();
    profileVisible.set(false);
    panel.set(null);
    drawer.set(null);
    if (page === "search") {
      panel.set("search");
      return;
    }
    if (page === "library" && route() !== "library") {
      filesSource.set("all");
      browse("all");
    }
    if (page !== route() && !reduceMotion()) {
      void viewMotion.play({
        duration: compact() ? 55 : 80,
        easing: [0.15, 1, 0.4, 1],
        keyframes: compact() ? { opacity: [0.55, 1] } : { opacity: [0.2, 1], scale: [0.985, 1] },
      });
    } else if (page === "chat" && route() === "chat" && wide() && !compact()) toggleThreads();
    if (!twoPanes() || page === "chat") split.set(false);
    route.set(page);
  }
  function switchChat(id: string, messageId?: string) {
    drafts.set(store.activeThreadId(), draft());
    if (messageId) {
      const pending = store.jumpToMessage(id, messageId);
      if (pending instanceof Promise) {
        void pending.then(() => {
          if (store.activeThreadId() === id) draft.set(drafts.get(id) ?? "");
        });
      }
    } else {
      store.selectThread(id);
    }
    draft.set(drafts.get(id) ?? "");
    drawer.set(null);
    if (!twoPanes()) route.set("chat");
  }
  function clearSentDraft(id: string, text: string) {
    const current = store.activeThreadId() === id;
    if ((current ? draft() : drafts.get(id))?.trim() !== text) return;
    const entry = composerDrafts.get(id);
    const saved = store.awaitingDetail(text, id) ? null : entry.saved();
    if (saved) {
      store.leavePrompt(id);
      entry.files.set(saved.files);
      entry.reply.set(saved.reply);
      entry.contextRefs.set(saved.contextRefs);
      entry.saved.set(null);
    }
    if (current) draft.set(saved?.text ?? "");
    if (saved) drafts.set(id, saved.text);
    else drafts.delete(id);
  }
  function newChat() {
    drafts.set(store.activeThreadId(), draft());
    if (store.supportsServerThreads()) {
      drawer.set(null);
      panel.set(null);
      void store.createServerThread().then((created) => {
        if (created) {
          draft.set("");
          if (!twoPanes()) route.set("chat");
        }
      });
      return;
    }
    store.createThread();
    draft.set("");
    drawer.set(null);
    panel.set(null);
    if (!twoPanes()) route.set("chat");
  }
  function promptProfile(mode: ProfileEdit) {
    dismissProfile();
    if (!chatVisible()) navigate("chat");
    prefill(profileDraft(mode));
  }
  function compose(text: string, contextRef?: ContextRef) {
    if (store.isLegacyReadOnlyThread(store.activeThreadId())) {
      switchChat("main");
    }
    if (route() === "chat") browse("all");
    if (room() >= 980) {
      if (!twoPanes()) revealPane(true);
      if (route() === "chat") route.set("library");
      split.set(true);
    } else navigate("chat");
    prefill(text, contextRef);
  }
  function prefill(text: string, contextRef?: ContextRef) {
    const id = store.activeThreadId();
    const entry = composerDrafts.get(id);
    if (entry.busy()) return store.showToast("请等待当前消息发送完成");
    if (entry.saved() && (entry.files().length || entry.reply() || entry.contextRefs().length))
      return store.showToast("请先处理当前的附件或引用，再开始新的操作");
    if (!entry.saved() && (draft().trim() || entry.files().length || entry.reply() || entry.contextRefs().length)) {
      entry.saved.set({ text: draft(), files: entry.files(), reply: entry.reply(), contextRefs: entry.contextRefs() });
      entry.files.set([]);
      entry.reply.set(null);
      entry.contextRefs.set([]);
    }
    if (contextRef) entry.contextRefs.set([contextRef]);
    draft.set(text);
    composerDrafts.focusRequest.set(id);
  }
  function toggleThreads() {
    if (route() === "chat" && wide() && !compact()) {
      if (!reduceMotion()) {
        void viewMotion.play({
          duration: 200,
          easing: [0.32, 0.72, 0, 1],
          keyframes: { translateX: [collapsed() ? -120 : 120, 0] },
        });
      }
      collapsed.update((v) => !v);
      void Storage.setItem("oka.keepThreads", String(!collapsed())).catch(() => {});
    } else if (drawer()) hideDrawer();
    else showDrawer("chat");
  }
  const pendingPreview = signal(false);
  function closePreview() {
    ++previewRequest;
    pendingPreview.set(false);
    const cur = preview();
    if (cur) {
      if (cur.data.imageUrl) store.releasePreviewUrl(cur.data.imageUrl);
      fadeRemoved();
      preview.set(null);
    }
  }
  function showOrigin(item: LibraryItem) {
    const inMemory = store.messagesForThread(item.threadId).some((m) => m.id === item.messageId);
    if (!inMemory && (!store.connected() || store.bootstrap().isMock)) {
      return store.showToast("原消息已不可用");
    }
    closePreview();
    panel.set(null);
    switchChat(item.threadId, item.messageId);
  }
  async function openArtifact(artifact: Artifact) {
    drawer.set(null);
    const source = "messageId" in artifact ? artifact :
      store.library().find((f) => f.id === artifact.id) ?? artifact;
    const request = ++previewRequest;
    const delay = setTimeout(() => {
      if (request === previewRequest) pendingPreview.set(true);
    }, 110);
    try {
      const data = await store.previewArtifact(source);
      if (request !== previewRequest) return;
      if (route() === "library" && source.kind !== "image" && source.kind !== "video")
        lastOpenedId.set(source.id);
      preview.set({ artifact: source, data });
    } catch {
      if (request === previewRequest) store.showToast("无法打开文件，请重试");
    } finally {
      clearTimeout(delay);
      if (request === previewRequest) pendingPreview.set(false);
    }
  }

  cleanup(keymap.bind("escape", dismiss));
  cleanup(keymap.bind("mod+j", () => {
    if (!preview()) navigate("chat");
  }));
  cleanup(
    keymap.bind("mod+k", () => {
      if (preview()) return;
      if (panel() === "search") closePanel();
      else {
        drawer.set(null);
        panel.set("search");
      }
    }),
  );
  cleanup(
    keymap.bind("mod+,", () => {
      if (!preview()) openSettings();
    }),
  );
  cleanup(
    keymap.bind("mod+/", () => {
      if (!preview()) panel.set("shortcuts");
    }),
  );
  cleanup(
    keymap.bind("mod+b", () => {
      if (panel() || preview()) return;
      if (route() !== "chat" && !drawer() && room() >= 980) toggleSplit();
      else toggleThreads();
    }),
  );
  cleanup(
    keymap.bind("mod+shift+o", () => {
      if (!panel() && !preview()) newChat();
    }),
  );

  const navBar = () => (
    <Rail
      page={route()}
      avatarStyle={route() === "goals" ? railAvatar.style : undefined}
      chatVisible={chatVisible()}
      navigate={navigate}
      onMenu={() => { closePreview(); panel.set("menu"); }}
    />
  );
  function editThread(id: string, remove: boolean) {
    editing.set(id);
    removeThread.set(remove);
    panel.set("thread");
  }
  const threads = () => (
    <Threads
      store={store}
      select={switchChat}
      create={newChat}
      collapse={toggleThreads}
      autoFocus={drawer() === "chat"}
      pinned={chatList()}
      edit={editThread}
      onOpenModels={() => openSettings("models")}
    />
  );
  const filePanel = () => <LibraryPanel category={category} search={filesQuery} onCategory={browse} />;
  const openDocs = () => {
    navigate("library");
    browse("all");
  };
  const overlayHidden = () => (!!drawer() && !compact()) || panel() === "menu";
  const secondary = () => (
    <View class="flex-1" accessibilityElementsHidden={!!preview() || overlayHidden()}
      style={route() === "goals" ? { ...viewMotion.style, translate: goalOffset } : viewMotion.style}>
      {route() === "library" ? (
        <LibraryView
          store={store}
          lastOpenedId={lastOpenedId()}
          source={filesSource}
          media={filesMedia}
          compact={mobile()}
          onThread={switchChat}
          category={category}
          search={filesQuery}
          onSelect={openArtifact}
          hasPanel={filesList()}
          onCreate={compose}
          onPanel={() => showDrawer("files")}
        />
      ) : route() === "schedules" ? (
        <SchedulesView store={store} />
      ) : (
        <DiscoverView
          page="goals" compact={mobile()}
          store={store}
          onDiscuss={compose}
          onOpenArtifact={openArtifact}
          onSchedules={() => navigate("schedules")}
        />
      )}
      {!(mobile() && (route() === "goals" || route() === "library")) && !filesList() && (route() !== "library" || !twoPanes()) ? (
        <View class="absolute top-3 left-4">
          <RoundButton
            size={42}
            icon={mobile() ? "menu" : "sidebar"}
            label={twoPanes() ? "关闭分栏" : "打开侧边栏"}
            glyph={21}
            hideTooltip={route() === "goals"}
            muted
            onPress={() => (route() === "library" && !mobile() ? showDrawer("files") : toggleSplit())}
          />
        </View>
      ) : null}
      {twoPanes() && route() === "library" ? (
        <View class="absolute left-4 top-2">
          <RoundButton
            icon="sidebar"
            label="关闭分栏"
            size={32}
            glyph={19}
            muted
            onPress={toggleSplit}
          />
        </View>
      ) : null}
    </View>
  );
  const header = () => (
    <ChatHeader store={store} compact={compact()} replying={chatVisible() && (store.generating() || store.awaitingReply())} plain={!chatVisible()} goalPane={route() === "goals"}
      name={displayName(store.bootstrap().profile)}
      showMenu={chatVisible() && !chatList()} onMenu={toggleThreads} onProfile={showProfile}
      onOpenProfileSheet={() => profileVisible.set(true)}
      onOpenSettings={() => openSettings()}
      onOpenGoals={() => navigate("goals")}
      onOpenModels={() => openSettings("models")} />
  );
  return (
    <View class={compact() ? "flex-1 bg-background dark:bg-[#050505]" : "flex-1 bg-background"}
      style={{ paddingLeft: insets().left, paddingRight: insets().right, paddingTop: insets().top,
        paddingBottom: Math.max(insets().bottom, keyboardFrame().height) }}>
      {store.booting() ? (
        <View testID="app-booting" class="flex-1 bg-background" />
      ) : store.authScreenVisible() ? (
        <AuthGate store={store} />
      ) : (
        <View class="flex-1">
          <ScreenTransition value={reduceMotion() || compact() ? "" : route()} duration={80} fallback="fade" />
          <View class="flex-1 flex-row">
        {!compact() ? navBar() : null}
        {chatList() || filesList() ? (
          <View accessibilityElementsHidden={!!preview() || overlayHidden()} style={enter("dock")} class="w-[240px] border-r border-border">
            {chatList() ? threads() : filePanel()}
          </View>
        ) : null}
        {showCenter() ? (
          <View accessibilityElementsHidden={(!!preview() && !twoPanes()) || overlayHidden()}
            class={twoPanes() ? "w-[480px] border-r border-border" : "flex-1"}>
            <MobileFrame compact={compact()} page={panel() === "search" ? "search" : route()}
              navigate={navigate} open={!!drawer()} onOpen={() => showDrawer("chat")} onClose={hideDrawer}
              drawer={() => drawer() === "files" ? (
                <View class="flex-1">
                  {filePanel()}
                  <ActionRow label="返回聊天列表" icon="chat" onPress={() => showDrawer("chat")} />
                </View>
              ) : (
                <MobileDrawer store={store} select={switchChat} create={newChat} edit={editThread}
                  collapse={hideDrawer} pinned={false} page={route()} navigate={navigate}
                  onSettings={() => openSettings()} onOpenModels={() => openSettings("models")} />
              )}>
              {chatVisible() ? (
                <View class="flex-1" style={route() === "goals" ? { opacity: chatOpacity } : viewMotion.style}>
                  <ChatView store={store} compact={compact()} goalPane={route() === "goals"}
                    draft={draft} drafts={composerDrafts} onSent={clearSentDraft}
                    onOpenArtifact={openArtifact} onOpenLibrary={openDocs} />
                  {!compact() ? header() : null}
                </View>
              ) : (
                <View class="flex-1">
                  {secondary()}
                </View>
              )}
              {compact() && route() !== "schedules" ? header() : null}
            </MobileFrame>
            {profileVisible() ? (
              <ProfileSheet store={store} onClose={dismissProfile} onPrompt={promptProfile}
                onSettings={() => openSettings()} onGoals={() => navigate("goals")} />
            ) : null}
          </View>
        ) : null}
        {route() !== "chat" && !mobile() ? secondary() : null}
      </View>

      {drawer() && !compact() ? (
        <View class="absolute inset-0 flex-row">
          <View role="button" accessibilityLabel="关闭侧边栏" class="absolute inset-0" onPress={hideDrawer} focusStyle={focusRing({ inset: true })} />
          <View role="button" accessibilityLabel="关闭侧边栏" class="w-[80px]" onPress={hideDrawer} focusStyle={focusRing({ inset: true })} />
          <View class="w-[240px] border-r border-border bg-background shadow-xl">
            {drawer() === "files" ? filePanel() : threads()}
            {drawer() === "files" ? (
              <ActionRow label="返回聊天列表" icon="chat" onPress={() => drawer.set("chat")} />
            ) : null}
          </View>
        </View>
      ) : null}
      {panel() === "menu" ? (
        <View class="absolute inset-0">
          <View role="button" accessibilityLabel="关闭菜单" class="absolute inset-0" onPress={closePanel} focusStyle={focusRing({ inset: true })} />
          <View
            class="absolute bottom-2 w-[224px] rounded-[16px] bg-card p-1.5 shadow-xl"
            style={{
              ...enter("menu"),
              transformOrigin: "bottom left",
              left: !compact() ? Math.min(82, windowSize().width - 234) : 12,
            }}
          >
            <ActionRow
              label="键盘快捷键"
              icon="keyboard"
              hint="Ctrl+/"
              onPress={() => panel.set("shortcuts")}
            />
            <ActionRow label="报告问题" icon="bug" onPress={() => panel.set("report")} />
            <View class="my-1 h-[1px] bg-border" />
            <ActionRow label="设置" icon="settings" hint="Ctrl+," onPress={() => openSettings()} />
          </View>
        </View>
      ) : null}
      {panel() === "search" ? (
        <Search
          store={store}
          navigate={navigate}
          close={closePanel}
          onThread={switchChat}
          onOpen={openArtifact}
          onSettings={() => openSettings()}
        />
      ) : null}
      {panel() === "settings" ? (
        <ModalSheet
          accessibilityLabel="设置"
          onCancel={closePanel}
          animation="none"
          backdropClass="bg-black/10"
          backdropStyle={enter("scrim")}
          class="m-auto overflow-hidden rounded-[34px] bg-background shadow-2xl"
          style={{
            ...sheetMotion.style,
            width: Math.min(800, windowSize().width - 24),
            height: Math.min(600, windowSize().height - insets().top - Math.max(insets().bottom, keyboardFrame().height) - 32),
          }}
        >
          <SettingsView
            store={store}
            initialSection={preferences()}
            onProfile={() => panel.set("profile")}
            onClose={closePanel}
            onSchedules={() => navigate("schedules")}
          />
        </ModalSheet>
      ) : null}
      {panel() && panel() !== "settings" && panel() !== "search" && panel() !== "menu" ? (
        <Companion
          store={store}
          panel={panel() as CompanionPanel}
          threadId={editing()}
          confirmDelete={removeThread()}
          settings={openSettings}
          close={closePanel}
          deleteThread={() => {
            if (store.activeThreadId() === editing()) switchChat("main");
            store.deleteThread(editing());
            drafts.delete(editing());
            composerDrafts.remove(editing());
            panel.set(null);
          }}
        />
      ) : null}
      {pendingPreview() ? (
        <View class="absolute inset-0 items-center justify-center bg-black/10" style={enter("scrim")}
          role="button" accessibilityLabel="取消加载" onPress={closePreview} focusStyle={focusRing({ inset: true })}>
          <View class="rounded-full bg-foreground px-4 py-2">
            <Text class="text-sm text-background">正在打开…</Text>
          </View>
        </View>
      ) : null}
      {preview() ? (
        <PreviewModal
          store={store}
          left={twoPanes() ? 480 : mobile() ? 0 : 80}
          canSplit={route() === "library" && room() >= 980}
          split={twoPanes()}
          onToggleSplit={toggleSplit}
          onOpen={openArtifact}
          onOrigin={showOrigin}
          onDiscuss={(item, text, contextRef) => {
            closePreview();
            const targetThread = store.isLegacyReadOnlyThread(item.threadId) ? "main" : item.threadId;
            switchChat(targetThread);
            prefill(
              text ? "请对「" + item.title + "」做以下修改，" + text : "请帮我看看「" + item.title + "」，",
              contextRef,
            );
          }}
          toast={store.toast()}
          artifact={preview()!.artifact}
          preview={preview()!.data}
          onClose={closePreview}
          onCopyTsv={async (tsv) => {
            try {
              const result = await Clipboard.writeText(tsv);
              store.showToast(result === "failed" ? "复制失败" : preview()?.data.sheet ? "表格已复制" : "已复制");
            } catch {
              store.showToast("无法写入剪贴板");
            }
          }}
          onDownload={() => void store.downloadArtifact(preview()!.artifact)}
        />
      ) : null}
        </View>
      )}
      {!store.booting() && !store.authScreenVisible() && store.byokModalOpen() ? (
        <ByokModelModal store={store} editing={store.editingProvider()} onClose={() => store.closeByokModal()} />
      ) : null}
      {store.toast() && !preview() && !(compact() && chatVisible() && !panel() && !profileVisible()) ? (
        <View
          class="absolute left-3 right-3 z-50 items-center"
          style={{ ...enter("toast"), pointerEvents: "none",
            bottom: Math.max(insets().bottom, keyboardFrame().height) + 96 }}
        >
          <View class="max-w-[480px] rounded-2xl bg-foreground px-4 py-2.5 shadow-lg">
            <Text class="text-center text-sm text-background">{store.toast()}</Text>
          </View>
        </View>
      ) : null}
    </View>
  );
}
mount(App);
