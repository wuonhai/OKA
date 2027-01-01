import { describe, expect, test } from "vitest";
import goServerSrc from "../../../backend/internal/httpapi/server.go?raw";
import goTypesSrc from "../../../backend/internal/protocol/types.go?raw";
import endpointsSrc from "../api/endpoints.ts?raw";
import storeSrc from "../store/index.ts?raw";
import typesSrc from "../types/index.ts?raw";

function normalizeTemplateRoute(route: string): string {
  return route
    .split("?")[0]
    .replace(/\$\{[^}]+\}/g, "{param}")
    .replace(/\/+$/, "");
}

function normalizeGoRoute(pattern: string): string {
  return pattern
    .replace(/\{[^}]+\.\.\.\}/g, "{param}")
    .replace(/\{[^}]+\}/g, "{param}")
    .replace(/\/+$/, "");
}

describe("Go backend <-> Web frontend contract parity", () => {
  test("every route called in endpoints.ts is registered in backend/internal/httpapi/server.go", () => {
    const goRoutes = new Set<string>();
    const goRe = /s\.handle\("(?:GET|POST|PUT|PATCH|DELETE)\s+(\/[^"]+)"/g;
    let m: RegExpExecArray | null;
    while ((m = goRe.exec(goServerSrc)) !== null) {
      goRoutes.add(normalizeGoRoute(m[1]));
    }

    const webPaths = new Set<string>();
    const epRe = /["'`](\/(?:health|v1\/[^"'`?${}]*(?:\$\{[^}]+\}[^"'`?]*)*))(?:\?[^"'`]*)?["'`]/g;
    while ((m = epRe.exec(endpointsSrc)) !== null) {
      const cleaned = m[1].replace(/\$\{qs.*$/, "");
      if (cleaned === "/v1/memory/docs/{param}") continue;
      webPaths.add(normalizeTemplateRoute(cleaned));
    }

    const missing: string[] = [];
    for (const p of webPaths) {
      const normalized = p.replace(/\{param\}\/\{param\}/g, "{param}/{param}");
      if (!goRoutes.has(normalized)) {
        missing.push(normalized);
      }
    }
    expect(missing).toEqual([]);

    // Confirm Kimi-style import contracts + Scheme A/B/C DTOs exist in both Go and TS
    for (const key of [
      "ParsedMCPServer",
      "ParseMCPRequest",
      "ParseMCPResponse",
      "ImportMCPRequest",
      "ImportMCPResponse",
      "ImportSkillRequest",
      "SkillFileContentResponse",
      "ImportProvidersRequest",
      "ImportProvidersResponse",
      "ActiveHours",
      "WorkspaceLiveStatus",
      "PluginShowcaseMedia",
      "PluginShowcaseItem",
      "PluginBundleView",
      "ImportPluginBundleRequest",
    ]) {
      expect(goTypesSrc, `Go missing ${key}`).toContain(key);
      expect(typesSrc, `TS missing ${key}`).toContain(key);
    }
  });

  test("core Go DTO JSON tags and enums exist in web/src/types/index.ts", () => {
    const requiredKeys = [
      "snapshotSeq",
      "autoCompactPercent",
      "keepRecentTurns",
      "ranAt",
      "outcome",
      "sourceKind",
      "conditionSummary",
      "samplePreview",
      "sheetNames",
      "totalRows",
      "filesChanged",
      "docCount",
      "reason",
      "tools_api",
      "native",
      "max",
      "protectedPaths",
      "methodPolicies",
      "ConnectorToolMeta",
      "readPolicy",
      "writePolicy",
      "discoveredTools",
      "destructiveHint",
      "requiresConfirmation",
      "raw",
      "selectedIds",
      "overwrite",
      "rawMarkdown",
      "source",
      "isMarkdown",
      "maskedEnvKeys",
      "hasSecret",
      "summary",
      "activeHours",
      "clearActiveHours",
      "autoDeliverIm",
      "runningTasks",
      "pendingDecisions",
      "queuedSchedules",
      "activeChannels",
      "exampleQueries",
      "showcases",
      "pdfUrl",
    ];
    for (const key of requiredKeys) {
      expect(goTypesSrc, `Go missing ${key}`).toContain(key);
      expect(typesSrc, `TS missing ${key}`).toContain(key);
    }

    expect(typesSrc, "TS missing toolMetas").toContain("toolMetas");
    // Release-mode & Go runtime contract fields (backend landing concurrently)
    for (const key of ["debugMode", "mockAllowed", "goAvailable", "goPath", "goVersion"]) {
      expect(typesSrc, `TS missing ${key}`).toContain(key);
    }
  });

  test("SSE event names handled in store/index.ts match ServerEvent union", () => {
    const events = [
      "hello",
      "resync_required",
      "message.upsert",
      "stream_delta",
      "usage.updated",
      "message.reaction",
      "task.progress",
      "decision.open",
      "decision.resolved",
      "inbox.updated",
      "artifact.published",
      "artifact.removed",
      "schedule.changed",
      "todo.changed",
      "watcher.event",
      "memory.changed",
      "system.status",
      "channel.qr_status",
      "thread.changed",
    ];
    for (const ev of events) {
      expect(typesSrc, `types missing ${ev}`).toContain(`"${ev}"`);
      expect(storeSrc, `store missing ${ev}`).toContain(`case "${ev}"`);
    }
  });
});
