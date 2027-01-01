import React, { Suspense, lazy, useEffect, useState } from "react";
import { AuthGate } from "./components/auth/AuthGate.tsx";
import { ChatView } from "./components/chat/ChatView.tsx";
import { ChatHeader } from "./components/layout/ChatHeader.tsx";
import { ErrorBoundary } from "./components/layout/ErrorBoundary.tsx";
import { MobileBottomNav } from "./components/layout/MobileNav.tsx";
import { SidebarRail } from "./components/layout/SidebarRail.tsx";
import { ProfileDialog } from "./components/profile/ProfileDialog.tsx";
import { SearchModal } from "./components/search/SearchModal.tsx";
import { ThreadsPanel } from "./components/threads/ThreadsPanel.tsx";
import { GLASS_CLASS } from "./design/glass.ts";
import { avatarSource, displayName, subscribeIdentity } from "./lib/identity.ts";
import { writeStorage } from "./lib/storage.ts";
import { authStore, getExplicitAccountScope } from "./store/authStore.ts";
import { useStore, useStoreShallow } from "./store/createStore.ts";
import { createThread, initApp } from "./store/index.ts";
import {
  type AppRoute,
  closeByokModal,
  isCompactViewport,
  openSettings,
  uiStore,
} from "./store/uiStore.ts";
import { STORAGE_KEYS } from "./types/index.ts";

const GoalsView = lazy(() =>
  import("./components/goals/GoalsView.tsx").then((m) => ({ default: m.GoalsView })),
);
const LibraryView = lazy(() =>
  import("./components/library/LibraryView.tsx").then((m) => ({ default: m.LibraryView })),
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
    splitOpen: s.splitOpen,
    drawerOpen: s.drawerOpen,
    searchOpen: s.searchOpen,
    settingsOpen: s.settingsOpen,
    profileOpen: s.profileOpen,
    byokModalOpen: s.byokModalOpen,
    editingProvider: s.editingProvider,
    preview: s.preview,
    toast: s.toast,
    viewportWidth: s.viewportWidth,
    viewportHeight: s.viewportHeight,
  }));

  const [, bumpIdentity] = useState(0);

  useEffect(() => initApp(), []);
  useEffect(() => subscribeIdentity(() => bumpIdentity((n) => n + 1)), []);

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
        uiStore.setState({ route: "chat", searchOpen: false, settingsOpen: false });
      } else if (k === ",") {
        e.preventDefault();
        openSettings("appearance");
      } else if (k === "b") {
        e.preventDefault();
        uiStore.setState((p) => {
          const next = !p.sidebarCollapsed;
          writeStorage(STORAGE_KEYS.KEEP_THREADS, String(!next));
          return { sidebarCollapsed: next };
        });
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
  const name = displayName(profile, accountScope);
  const avatar = avatarSource(profile, accountScope);
  const showThreadsColumn = ui.route === "chat" && wide && !ui.sidebarCollapsed;
  const chatVisible = ui.route === "chat";

  const navigate = (target: AppRoute | "search") => {
    if (target === "search") {
      uiStore.setState({ searchOpen: true, drawerOpen: false });
      return;
    }
    uiStore.setState({ route: target, drawerOpen: false, searchOpen: false });
  };

  const toggleThreads = () => {
    if (wide && ui.route === "chat") {
      uiStore.setState((p) => {
        const next = !p.sidebarCollapsed;
        writeStorage(STORAGE_KEYS.KEEP_THREADS, String(!next));
        return { sidebarCollapsed: next };
      });
    } else {
      uiStore.setState((p) => ({ drawerOpen: !p.drawerOpen }));
    }
  };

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
          />
        ) : null}

        {showThreadsColumn ? (
          <div className="w-[244px] shrink-0 border-r border-border">
            <ThreadsPanel />
          </div>
        ) : null}

        <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <ErrorBoundary resetKey={ui.route}>
            {chatVisible ? (
              <>
                <ChatHeader
                  compact={compact}
                  showMenu={!showThreadsColumn}
                  name={name}
                  onToggleThreads={toggleThreads}
                  onOpenProfile={() => uiStore.setState({ profileOpen: true })}
                  onOpenSettings={() => openSettings("appearance")}
                  onOpenModels={() => openSettings("models")}
                  onOpenGoals={() => navigate("goals")}
                />
                <ChatView compact={compact} />
              </>
            ) : (
              <Suspense fallback={<LazyFallback />}>
                {ui.route === "goals" ? (
                  <GoalsView initialTab="goals" />
                ) : ui.route === "schedules" ? (
                  <GoalsView initialTab="schedules" />
                ) : (
                  <LibraryView />
                )}
              </Suspense>
            )}
          </ErrorBoundary>
        </main>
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
          className="fixed inset-0 z-40 flex bg-black/35 backdrop-blur-[1px]"
          onClick={() => uiStore.setState({ drawerOpen: false })}
        >
          <div
            className="h-full w-[280px] max-w-[82vw] border-r border-border bg-background shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <ThreadsPanel onSelect={() => uiStore.setState({ drawerOpen: false, route: "chat" })} />
          </div>
        </div>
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
      {ui.preview ? (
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
