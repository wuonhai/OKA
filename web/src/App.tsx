import React, { Suspense, lazy, useEffect, useState } from "react";
import { AuthGate } from "./components/auth/AuthGate.tsx";
import { ChatView } from "./components/chat/ChatView.tsx";
import { MediaViewer } from "./components/chat/MediaViewer.tsx";
import { ChatHeader } from "./components/layout/ChatHeader.tsx";
import { ErrorBoundary } from "./components/layout/ErrorBoundary.tsx";
import { MobileBottomNav } from "./components/layout/MobileNav.tsx";
import { ShortcutsModal } from "./components/layout/ShortcutsModal.tsx";
import { SidebarRail } from "./components/layout/SidebarRail.tsx";
import { WorkbenchDrawer } from "./components/layout/WorkbenchDrawer.tsx";
import { ProfileDialog } from "./components/profile/ProfileDialog.tsx";
import { SearchModal } from "./components/search/SearchModal.tsx";
import { SideChatModal } from "./components/threads/SideChatModal.tsx";
import { ThreadsPanel } from "./components/threads/ThreadsPanel.tsx";
import { GLASS_CLASS } from "./design/glass.ts";
import { avatarSource, subscribeIdentity } from "./lib/identity.ts";
import { authStore, getExplicitAccountScope } from "./store/authStore.ts";
import { useStore, useStoreShallow } from "./store/createStore.ts";
import { createThread, initApp } from "./store/index.ts";
import {
  type AppRoute,
  applyAppearance,
  closeByokModal,
  isCompactViewport,
  openSettings,
  uiStore,
} from "./store/uiStore.ts";

const GoalsView = lazy(() =>
  import("./components/goals/GoalsView.tsx").then((m) => ({ default: m.GoalsView })),
);
const LibraryView = lazy(() =>
  import("./components/library/LibraryView.tsx").then((m) => ({ default: m.LibraryView })),
);
const PluginsView = lazy(() =>
  import("./components/plugins/PluginsView.tsx").then((m) => ({ default: m.PluginsView })),
);
const ChannelsWorkspaceView = lazy(() =>
  import("./components/channels/ChannelsWorkspaceView.tsx").then((m) => ({ default: m.ChannelsWorkspaceView })),
);
const SettingsModal = lazy(() =>
  import("./components/settings/SettingsModal.tsx").then((m) => ({ default: m.SettingsModal })),
);
const PreviewModal = lazy(() =>
  import("./components/library/PreviewModal.tsx").then((m) => ({ default: m.PreviewModal })),
);
const ByokModelModal = lazy(() =>
  import("./components/auth/ByokModelModal.tsx").then((m) => ({ default: m.ByokModelModal })),
);

function LazyFallback() {
  return (
    <div className="flex h-full min-h-[120px] flex-1 items-center justify-center text-xs text-muted-foreground">
      加载中…
    </div>
  );
}

function ModalErrorOverlay({
  children,
  onClose,
}: {
  children: React.ReactNode;
  onClose: () => void;
}) {
  return (
    <ErrorBoundary onClose={onClose} fallbackTitle="弹窗渲染遇到问题">
      <Suspense
        fallback={
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 backdrop-blur-[1px]">
            <div className="rounded-2xl bg-card px-5 py-3 text-xs text-muted-foreground shadow-lg">加载中…</div>
          </div>
        }
      >
        {children}
      </Suspense>
    </ErrorBoundary>
  );
}

export function App() {
  const booting = useStore(authStore, (s) => s.booting);
  const authScreenVisible = useStore(authStore, (s) => s.authScreenVisible);
  const profile = useStore(authStore, (s) => s.bootstrap.profile);
  const accountScope = useStore(authStore, (s) => getExplicitAccountScope(s));

  const ui = useStoreShallow(uiStore, (s) => ({
    route: s.route,
    sidebarCollapsed: s.sidebarCollapsed,
    sideChatOpen: s.sideChatOpen,
    splitOpen: s.splitOpen,
    workbenchOpen: s.workbenchOpen,
    drawerOpen: s.drawerOpen,
    searchOpen: s.searchOpen,
    settingsOpen: s.settingsOpen,
    profileOpen: s.profileOpen,
    shortcutsOpen: s.shortcutsOpen,
    byokModalOpen: s.byokModalOpen,
    editingProvider: s.editingProvider,
    preview: s.preview,
    mediaViewer: s.mediaViewer,
    toast: s.toast,
    theme: s.theme,
    fontScale: s.fontScale,
    viewportWidth: s.viewportWidth,
    viewportHeight: s.viewportHeight,
  }));

  const [, bumpIdentity] = useState(0);

  useEffect(() => initApp(), []);
  useEffect(() => subscribeIdentity(() => bumpIdentity((n) => n + 1)), []);

  // Live OS color-scheme listener when theme === "system"
  useEffect(() => {
    if (ui.theme !== "system" || typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => applyAppearance("system", uiStore.getState().fontScale);
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    }
    mq.addListener?.(onChange);
    return () => mq.removeListener?.(onChange);
  }, [ui.theme]);

  // Global keyboard shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (!mod) return;
      const k = e.key.toLowerCase();
      if (k === "k") {
        e.preventDefault();
        uiStore.setState((p) => ({ searchOpen: !p.searchOpen }));
      } else if (k === "j") {
        e.preventDefault();
        uiStore.setState((p) => ({
          route: "chat",
          searchOpen: false,
          settingsOpen: false,
          splitOpen: false,
          sideChatOpen: p.route === "chat" ? !p.sideChatOpen : true,
        }));
      } else if (k === ",") {
        e.preventDefault();
        openSettings("appearance");
      } else if (k === "/") {
        e.preventDefault();
        uiStore.setState((p) => ({ shortcutsOpen: !p.shortcutsOpen }));
      } else if (k === "b") {
        e.preventDefault();
        uiStore.setState((p) => ({ sidebarCollapsed: !p.sidebarCollapsed }));
      } else if (k === "o" && e.shiftKey) {
        e.preventDefault();
        void createThread();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (booting) {
    return <div data-testid="app-booting" className="h-dvh w-full bg-background" />;
  }

  if (authScreenVisible) {
    return <AuthGate />;
  }

  const compact = isCompactViewport(ui);
  const wide = ui.viewportWidth >= 960;
  const canSplit = ui.viewportWidth >= 980;
  const splitActive = ui.splitOpen && canSplit && (ui.route !== "chat" || Boolean(ui.preview));
  const avatar = avatarSource(profile, accountScope);
  const showThreadsColumn = ui.route === "chat" && wide && !ui.sidebarCollapsed && !splitActive;
  const chatVisible = ui.route === "chat" || splitActive;

  const navigate = (target: AppRoute | "search") => {
    if (target === "search") {
      uiStore.setState({ searchOpen: true, drawerOpen: false, sideChatOpen: false });
      return;
    }
    if (target === "chat") {
      uiStore.setState((p) => ({
        route: "chat",
        drawerOpen: false,
        searchOpen: false,
        splitOpen: false,
        sideChatOpen: p.route === "chat" ? !p.sideChatOpen : false,
      }));
      return;
    }
    uiStore.setState({
      route: target,
      drawerOpen: false,
      searchOpen: false,
      sideChatOpen: false,
    });
  };

  const toggleThreads = () => {
    if (wide && ui.route === "chat" && !splitActive) {
      uiStore.setState((p) => ({ sidebarCollapsed: !p.sidebarCollapsed }));
    } else {
      uiStore.setState((p) => ({ drawerOpen: !p.drawerOpen }));
    }
  };

  const renderSecondaryPane = () => (
    <Suspense fallback={<LazyFallback />}>
      {ui.route === "chat" && ui.preview ? (
        <PreviewModal
          inline
          artifact={ui.preview.artifact}
          data={ui.preview.data}
          onClose={() => uiStore.setState({ preview: null, splitOpen: false })}
        />
      ) : ui.route === "plugins" ? (
        <PluginsView />
      ) : ui.route === "channels" ? (
        <ChannelsWorkspaceView />
      ) : ui.route === "goals" ? (
        <GoalsView initialTab="goals" />
      ) : ui.route === "schedules" ? (
        <GoalsView initialTab="schedules" />
      ) : (
        <LibraryView />
      )}
    </Suspense>
  );

  return (
    <div className="flex h-dvh w-full flex-col overflow-hidden bg-background text-foreground">
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {!compact ? (
          <SidebarRail
            route={ui.route}
            chatVisible={chatVisible}
            avatarSrc={avatar}
            onNavigate={navigate}
            onOpenSettings={() => openSettings("appearance")}
            onOpenProfile={() => uiStore.setState({ profileOpen: true })}
          />
        ) : null}

        {showThreadsColumn ? (
          <div className="w-[244px] shrink-0 border-r border-border">
            <ThreadsPanel onClose={() => uiStore.setState({ sidebarCollapsed: true, drawerOpen: false })} />
          </div>
        ) : null}

        {splitActive ? (
          <div data-testid="split-layout" className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
            <section className="relative flex min-h-0 w-[480px] shrink-0 flex-col overflow-hidden border-r border-border">
              <ErrorBoundary resetKey="split-chat">
                <ChatHeader
                  compact
                  showMenu
                  onToggleThreads={toggleThreads}
                />
                <ChatView compact hasFloatingMenu />
              </ErrorBoundary>
            </section>
            <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              <ErrorBoundary resetKey={ui.route === "chat" ? "split-preview" : ui.route}>
                {renderSecondaryPane()}
              </ErrorBoundary>
            </main>
          </div>
        ) : (
          <main className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
            <ErrorBoundary resetKey={ui.route}>
              {ui.route === "chat" ? (
                <>
                  <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                    <ChatHeader
                      compact={compact}
                      showMenu={!showThreadsColumn}
                      onToggleThreads={toggleThreads}
                      workbenchOpen={ui.workbenchOpen}
                      onToggleWorkbench={
                        ui.viewportWidth >= 1024
                          ? () => uiStore.setState((p) => ({ workbenchOpen: !p.workbenchOpen }))
                          : undefined
                      }
                    />
                    <ChatView compact={compact} hasFloatingMenu={compact} />
                  </div>
                  {ui.workbenchOpen && ui.viewportWidth >= 1024 ? <WorkbenchDrawer /> : null}
                </>
              ) : (
                <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                  {renderSecondaryPane()}
                </div>
              )}
            </ErrorBoundary>
          </main>
        )}
      </div>

      {compact ? (
        <MobileBottomNav
          route={ui.route}
          onNavigate={navigate}
          onOpenSettings={() => openSettings("appearance")}
        />
      ) : null}

      {/* Mobile slide-over threads drawer */}
      {ui.drawerOpen ? (
        <div
          className="animate-scrim-in fixed inset-0 z-40 flex bg-black/35 backdrop-blur-[1px]"
          onClick={() => uiStore.setState({ drawerOpen: false })}
        >
          <div
            className="animate-drawer-in h-full w-[280px] max-w-[82vw] border-r border-border bg-background shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <ThreadsPanel
              onSelect={() => uiStore.setState({ drawerOpen: false, route: "chat" })}
              onClose={() => uiStore.setState({ sidebarCollapsed: true, drawerOpen: false })}
            />
          </div>
        </div>
      ) : null}

      {ui.sideChatOpen ? (
        <ModalErrorOverlay onClose={() => uiStore.setState({ sideChatOpen: false })}>
          <SideChatModal onClose={() => uiStore.setState({ sideChatOpen: false })} />
        </ModalErrorOverlay>
      ) : null}
      {ui.searchOpen ? (
        <ModalErrorOverlay onClose={() => uiStore.setState({ searchOpen: false })}>
          <SearchModal onClose={() => uiStore.setState({ searchOpen: false })} />
        </ModalErrorOverlay>
      ) : null}
      {ui.settingsOpen ? (
        <ModalErrorOverlay onClose={() => uiStore.setState({ settingsOpen: false })}>
          <SettingsModal onClose={() => uiStore.setState({ settingsOpen: false })} />
        </ModalErrorOverlay>
      ) : null}
      {ui.profileOpen ? (
        <ModalErrorOverlay onClose={() => uiStore.setState({ profileOpen: false })}>
          <ProfileDialog onClose={() => uiStore.setState({ profileOpen: false })} />
        </ModalErrorOverlay>
      ) : null}
      {ui.shortcutsOpen ? (
        <ModalErrorOverlay onClose={() => uiStore.setState({ shortcutsOpen: false })}>
          <ShortcutsModal onClose={() => uiStore.setState({ shortcutsOpen: false })} />
        </ModalErrorOverlay>
      ) : null}
      {ui.mediaViewer ? (
        <ModalErrorOverlay onClose={() => uiStore.setState({ mediaViewer: null })}>
          <MediaViewer
            items={ui.mediaViewer.items}
            initialIndex={ui.mediaViewer.index}
            onClose={() => uiStore.setState({ mediaViewer: null })}
          />
        </ModalErrorOverlay>
      ) : null}
      {ui.preview && !(splitActive && ui.route === "chat") ? (
        <ModalErrorOverlay onClose={() => uiStore.setState({ preview: null })}>
          <PreviewModal
            artifact={ui.preview.artifact}
            data={ui.preview.data}
            onClose={() => uiStore.setState({ preview: null })}
          />
        </ModalErrorOverlay>
      ) : null}
      {ui.byokModalOpen ? (
        <ModalErrorOverlay onClose={closeByokModal}>
          <ByokModelModal initial={ui.editingProvider} />
        </ModalErrorOverlay>
      ) : null}

      {ui.toast ? (
        <div
          role="status"
          aria-live="polite"
          className={`pointer-events-none fixed bottom-20 left-1/2 z-[60] -translate-x-1/2 rounded-full px-4 py-2 text-xs font-medium shadow-lg animate-pop-in ${GLASS_CLASS.toastPill}`}
        >
          {ui.toast}
        </div>
      ) : null}
    </div>
  );
}

export { closeByokModal, ErrorBoundary };
