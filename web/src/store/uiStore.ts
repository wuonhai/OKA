import { readStorage, removeStorage, writeStorage } from "../lib/storage.ts";
import { STORAGE_KEYS, type Artifact, type DocumentPreviewPayload, type ModelProviderConfig } from "../types/index.ts";
import { createSimpleStore } from "./createStore.ts";

export type AppRoute = "chat" | "plugins" | "goals" | "schedules" | "channels" | "library";
export type SettingsSectionId =
  | "appearance"
  | "models"
  | "connectors"
  | "skills"
  | "channels"
  | "vault"
  | "memory"
  | "sandbox"
  | "triage"
  | "usage"
  | "data"
  | "admin"
  | "help";
export type ThemeChoice = "system" | "light" | "dark";
export type FontScaleChoice = "0.9" | "1" | "1.1" | "1.2";

export interface MediaViewerItem {
  src: string;
  alt: string;
  artifactId?: string;
  mime?: string;
}

export interface MediaViewerState {
  items: MediaViewerItem[];
  index: number;
}

export interface UiState {
  route: AppRoute;
  sidebarCollapsed: boolean;
  sideChatOpen: boolean;
  splitOpen: boolean;
  workbenchOpen: boolean;
  drawerOpen: boolean;
  composerFocusSeq: number;
  searchOpen: boolean;
  settingsOpen: boolean;
  settingsSection: SettingsSectionId;
  profileOpen: boolean;
  shortcutsOpen: boolean;
  byokModalOpen: boolean;
  editingProvider: ModelProviderConfig | null;
  preview: { artifact: Artifact; data: DocumentPreviewPayload } | null;
  mediaViewer: MediaViewerState | null;
  toast: string | null;
  quotaBanner: string | null;
  theme: ThemeChoice;
  fontScale: FontScaleChoice;
  viewportWidth: number;
  viewportHeight: number;
}

const initialTheme = (readStorage(STORAGE_KEYS.THEME) as ThemeChoice) || "system";
const initialScale = (readStorage(STORAGE_KEYS.FONT_SCALE) as FontScaleChoice) || "1";

// Clear legacy persisted sidebar expansion flag so every fresh page load starts minimalist.
if (readStorage(STORAGE_KEYS.KEEP_THREADS) !== null) {
  removeStorage(STORAGE_KEYS.KEEP_THREADS);
}

export const uiStore = createSimpleStore<UiState>({
  route: "chat",
  sidebarCollapsed: true,
  sideChatOpen: false,
  splitOpen: false,
  workbenchOpen: false,
  drawerOpen: false,
  composerFocusSeq: 0,
  searchOpen: false,
  settingsOpen: false,
  settingsSection: "appearance",
  profileOpen: false,
  shortcutsOpen: false,
  byokModalOpen: false,
  editingProvider: null,
  preview: null,
  mediaViewer: null,
  toast: null,
  quotaBanner: null,
  theme: initialTheme === "light" || initialTheme === "dark" ? initialTheme : "system",
  fontScale: ["0.9", "1", "1.1", "1.2"].includes(initialScale) ? initialScale : "1",
  viewportWidth: typeof window !== "undefined" ? window.innerWidth : 1280,
  viewportHeight: typeof window !== "undefined" ? window.innerHeight : 800,
});

let toastTimer: ReturnType<typeof setTimeout> | null = null;

export function showToast(message: string, durationMs = 2600): void {
  if (toastTimer) clearTimeout(toastTimer);
  uiStore.setState({ toast: message });
  toastTimer = setTimeout(() => {
    toastTimer = null;
    uiStore.setState({ toast: null });
  }, durationMs);
}

export function applyAppearance(theme: ThemeChoice, fontScale: FontScaleChoice): void {
  uiStore.setState({ theme, fontScale });
  writeStorage(STORAGE_KEYS.THEME, theme);
  writeStorage(STORAGE_KEYS.FONT_SCALE, fontScale);
  if (typeof document !== "undefined") {
    const prefersDark =
      typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches;
    const isDark = theme === "dark" || (theme === "system" && prefersDark);
    document.documentElement.classList.toggle("dark", isDark);
    document.documentElement.style.setProperty("--font-scale", fontScale);
  }
}

export function openSettings(section: SettingsSectionId = "appearance"): void {
  uiStore.setState({ settingsOpen: true, settingsSection: section, sideChatOpen: false, drawerOpen: false, searchOpen: false, profileOpen: false, shortcutsOpen: false });
}

export function openMediaViewer(items: MediaViewerItem[], index = 0): void {
  if (!items.length) return;
  uiStore.setState({ mediaViewer: { items, index: Math.max(0, Math.min(items.length - 1, index)) } });
}

export function openByokModal(provider: ModelProviderConfig | null = null): void {
  uiStore.setState({ byokModalOpen: true, editingProvider: provider });
}

export function closeByokModal(): void {
  uiStore.setState({ byokModalOpen: false, editingProvider: null });
}

export function resetUiForAccountSwitch(): void {
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  uiStore.setState({
    route: "chat",
    sideChatOpen: false,
    splitOpen: false,
    workbenchOpen: false,
    drawerOpen: false,
    searchOpen: false,
    settingsOpen: false,
    settingsSection: "appearance",
    profileOpen: false,
    shortcutsOpen: false,
    byokModalOpen: false,
    editingProvider: null,
    preview: null,
    mediaViewer: null,
    toast: null,
    quotaBanner: null,
  });
}

export function isCompactViewport(s: Pick<UiState, "viewportWidth" | "viewportHeight" | "splitOpen">): boolean {
  return s.viewportWidth < 720 || (s.viewportWidth < 960 && s.viewportHeight <= 520);
}
