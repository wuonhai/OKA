import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ChatView } from "../components/chat/ChatView.tsx";
import { ErrorBoundary } from "../components/layout/ErrorBoundary.tsx";
import { PreviewModal } from "../components/library/PreviewModal.tsx";
import { authStore } from "../store/authStore.ts";
import { chatStore, MAIN_THREAD_ID } from "../store/chatStore.ts";
import { selectThread } from "../store/index.ts";
import type { ChatMessage } from "../types/index.ts";

describe("Large thread jump, 5k-row sheet preview, HTML sandbox, and ErrorBoundary recovery", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  test("500-message ChatView preserves cross-thread jumpMessageId until delayed snapshot resolves", async () => {
    const bigMessages: ChatMessage[] = Array.from({ length: 500 }, (_, i) => ({
      id: `m_${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      status: "complete",
      createdAt: 1_700_000_000_000 + i * 1000,
      blocks: [{ type: "text", markdown: `消息 ${i}` }],
    }));

    let resolveSnap!: (res: Response) => void;
    const delayedSnap = new Promise<Response>((resolve) => {
      resolveSnap = resolve;
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => delayedSnap),
    );
    const scrollIntoViewMock = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    authStore.setState({ connected: true, authMode: "account", baseUrl: "http://127.0.0.1:7788" });
    chatStore.setState({ activeThreadId: MAIN_THREAD_ID, byThread: { [MAIN_THREAD_ID]: { messages: [], tasks: [], decisions: [], inbox: [] } } });

    render(<ChatView compact={false} />);
    selectThread("thr_big");
    chatStore.setState({ jumpMessageId: "m_499" });

    // Still empty before delayed snapshot resolves — jumpMessageId MUST remain intact
    expect(chatStore.getState().jumpMessageId).toBe("m_499");

    resolveSnap(
      new Response(
        JSON.stringify({ messages: bigMessages, tasks: [], decisions: [], inbox: [], snapshotSeq: 500 }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    await waitFor(() => {
      expect(scrollIntoViewMock).toHaveBeenCalledTimes(1);
      expect(chatStore.getState().jumpMessageId).toBeNull();
    });
  });

  test("5,000-row x 5-sheet PreviewModal fetches selected tab and keeps HTML iframe sandboxed", async () => {
    const fetchCalls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        fetchCalls.push(url);
        return new Response(
          JSON.stringify({
            artifactId: "art_big",
            title: "report.xlsx",
            mode: "sheet_table",
            mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            sheet: {
              artifactId: "art_big",
              sheetNames: ["S1", "S2", "S3", "S4", "S5"],
              sheetIndex: 3,
              headers: ["部门", "营收"],
              rows: [["研发", "9999"]],
              offset: 0,
              totalRows: 5000,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    authStore.setState({ connected: true, authMode: "account", baseUrl: "http://127.0.0.1:7788" });

    const { rerender } = render(
      <PreviewModal
        artifact={{ id: "art_big", title: "report.xlsx", kind: "sheet", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", size: 500_000, createdAt: 1 }}
        data={{
          artifactId: "art_big",
          title: "report.xlsx",
          mode: "sheet_table",
          mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          sheet: {
            artifactId: "art_big",
            sheetNames: ["S1", "S2", "S3", "S4", "S5"],
            sheetIndex: 0,
            headers: ["ID", "Name"],
            rows: Array.from({ length: 20 }, (_, i) => [String(i), `Row ${i}`]),
            offset: 0,
            totalRows: 5000,
          },
        }}
        onClose={() => {}}
      />,
    );

    expect(screen.getByTestId("preview-sheet-stats")).toHaveTextContent("共 5000 行 · 2 列");
    fireEvent.click(screen.getByTestId("preview-sheet-tab-3"));

    await waitFor(() => {
      expect(fetchCalls.some((u) => u.includes("/v1/artifacts/art_big/preview?sheetIndex=3&offset=0&limit=200"))).toBe(true);
      expect(screen.getByText("研发")).toBeInTheDocument();
    });

    rerender(
      <PreviewModal
        artifact={{ id: "art_html", title: "page.html", kind: "file", mime: "text/html", size: 64, createdAt: 1 }}
        data={{
          artifactId: "art_html",
          title: "page.html",
          mode: "html",
          mime: "text/html",
          html: "<h1>Hello</h1><script>alert(1)</script>",
        }}
        onClose={() => {}}
      />,
    );
    const iframe = screen.getByTitle("page.html");
    expect(iframe).toHaveAttribute("sandbox", "");
  });

  test("ErrorBoundary catches corrupted render error and invokes modal close recovery", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const onClose = vi.fn();
    const Broken = () => {
      throw new Error("corrupted payload");
    };
    render(
      <ErrorBoundary onClose={onClose}>
        <Broken />
      </ErrorBoundary>,
    );
    expect(screen.getByTestId("error-boundary")).toHaveTextContent("corrupted payload");
    expect(errSpy).toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("error-boundary-close"));
    expect(onClose).toHaveBeenCalledTimes(1);
    errSpy.mockRestore();
  });
});
