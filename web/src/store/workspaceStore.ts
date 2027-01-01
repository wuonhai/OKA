import type {
  Artifact,
  MemoryDocDetail,
  MemoryDocSummary,
  MemorySnapshot,
  Schedule,
  ScheduleRun,
  SearchHit,
  TodoItem,
  WatcherHistoryEntry,
  WatcherItem,
  WorkspaceLiveStatus,
  WorkspaceSnapshot,
} from "../types/index.ts";
import { createSimpleStore } from "./createStore.ts";

export interface WorkspaceState {
  liveStatus: WorkspaceLiveStatus | null;
  artifacts: Artifact[];
  pinnedSpaces: string[];
  schedules: Schedule[];
  scheduleRuns: Record<string, ScheduleRun[]>;
  todos: TodoItem[];
  watchers: WatcherItem[];
  watcherHistory: Record<string, WatcherHistoryEntry[]>;
  memoryDocs: MemoryDocSummary[];
  memoryContents: Record<string, MemoryDocDetail>;
  memorySnapshots: MemorySnapshot[];
  workspaceSnapshots: WorkspaceSnapshot[];
  searchQuery: string;
  searchHits: SearchHit[];
  searching: boolean;
}

export const workspaceStore = createSimpleStore<WorkspaceState>({
  liveStatus: null,
  artifacts: [],
  pinnedSpaces: [],
  schedules: [],
  scheduleRuns: {},
  todos: [],
  watchers: [],
  watcherHistory: {},
  memoryDocs: [],
  memoryContents: {},
  memorySnapshots: [],
  workspaceSnapshots: [],
  searchQuery: "",
  searchHits: [],
  searching: false,
});

export function resetWorkspaceState(): void {
  workspaceStore.setState({
    liveStatus: null,
    artifacts: [],
    pinnedSpaces: [],
    schedules: [],
    scheduleRuns: {},
    todos: [],
    watchers: [],
    watcherHistory: {},
    memoryDocs: [],
    memoryContents: {},
    memorySnapshots: [],
    workspaceSnapshots: [],
    searchQuery: "",
    searchHits: [],
    searching: false,
  });
}
