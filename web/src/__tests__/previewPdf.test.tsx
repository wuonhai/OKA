import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { authStore } from "../store/authStore.ts";
import { openArtifactPreview } from "../store/index.ts";
import { uiStore } from "../store/uiStore.ts";
import type { Artifact, DocumentPreviewPayload } from "../types/index.ts";

vi.mock("../components/library/PdfViewer.tsx", () => ({
  default: ({ pdfUrl }: { pdfUrl: string }) => (
    <div data-testid="mock-pdf-viewer">{pdfUrl}</div>
  ),
}));

import { PreviewModal } from "../components/library/PreviewModal.tsx";

const PDF_ARTIFACT: Artifact = {
  id: "art-paper",
  title: "paper.pdf",
  kind: "file",
  mime: "application/pdf",
  size: 1_234_567,
  createdAt: Date.now(),
};

describe("PDF preview upgrade", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    uiStore.setState({ preview: null, splitOpen: false, toast: null });
    authStore.setState({ connected: false, token: null, baseUrl: "http://127.0.0.1:7788" });
  });

  test("defaults to visual mode when pdfUrl is present and toggles cleanly to extracted text", async () => {
    const data: DocumentPreviewPayload = {
      artifactId: "art-paper",
      title: "paper.pdf",
      mode: "pdf_pages",
      mime: "application/pdf",
      pdfUrl: "http://127.0.0.1:7788/v1/artifacts/art-paper/download?ticket=abc&inline=1",
      pages: [
        { page: 1, text: "Section 1 Introduction" },
        { page: 2, text: "Section 2 Methodology" },
      ],
    };

    render(<PreviewModal artifact={PDF_ARTIFACT} data={data} onClose={() => {}} />);

    await waitFor(() => {
      expect(screen.getByTestId("mock-pdf-viewer")).toHaveTextContent("inline=1");
    });
    expect(screen.getByTestId("pdf-page-input")).toBeInTheDocument();
    expect(screen.getByTestId("pdf-mode-visual")).not.toBeDisabled();

    fireEvent.click(screen.getByTestId("pdf-mode-text"));
    expect(screen.getByText("Section 1 Introduction")).toBeInTheDocument();
    expect(screen.queryByTestId("pdf-page-input")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("pdf-mode-visual"));
    await waitFor(() => {
      expect(screen.getByTestId("mock-pdf-viewer")).toBeInTheDocument();
    });
  });

  test("falls back safely to extracted text when pdfUrl is absent", () => {
    const data: DocumentPreviewPayload = {
      artifactId: "art-paper",
      title: "paper.pdf",
      mode: "pdf_pages",
      mime: "application/pdf",
      pages: [{ page: 1, text: "Legacy extracted text" }],
    };

    render(<PreviewModal artifact={PDF_ARTIFACT} data={data} onClose={() => {}} />);

    expect(screen.getByTestId("pdf-mode-visual")).toBeDisabled();
    expect(screen.getByText("Legacy extracted text")).toBeInTheDocument();
    expect(screen.queryByTestId("mock-pdf-viewer")).not.toBeInTheDocument();
  });

  test("openArtifactPreview signs PDF download URL and always appends inline=1", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const u = String(url);
      if (u.endsWith("/preview")) {
        return new Response(
          JSON.stringify({
            artifactId: "art-paper",
            title: "paper.pdf",
            mode: "pdf_pages",
            mime: "application/pdf",
            pages: [{ page: 1, text: "Page 1" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.endsWith("/v1/auth/download-ticket")) {
        return new Response(
          JSON.stringify({
            ticket: "signed-tok-123",
            path: "/v1/artifacts/art-paper/download",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    });

    authStore.setState({ connected: true, token: "tok", baseUrl: "http://127.0.0.1:7788" });
    await openArtifactPreview(PDF_ARTIFACT);

    const pv = uiStore.getState().preview;
    expect(pv?.data.pdfUrl).toBe(
      "http://127.0.0.1:7788/v1/artifacts/art-paper/download?ticket=signed-tok-123&inline=1",
    );
  });

  test("clicking 分屏对话 from library switches route to chat with splitOpen=true, and 全屏弹窗 exits split", () => {
    const data: DocumentPreviewPayload = {
      artifactId: "art-paper",
      title: "paper.pdf",
      mode: "pdf_pages",
      mime: "application/pdf",
      pages: [{ page: 1, text: "Page 1" }],
    };
    uiStore.setState({ route: "library", splitOpen: false, viewportWidth: 1280 });
    const { rerender } = render(<PreviewModal artifact={PDF_ARTIFACT} data={data} onClose={() => {}} />);

    fireEvent.click(screen.getByTestId("preview-split-toggle"));
    expect(uiStore.getState().route).toBe("chat");
    expect(uiStore.getState().splitOpen).toBe(true);

    rerender(<PreviewModal inline artifact={PDF_ARTIFACT} data={data} onClose={() => {}} />);
    fireEvent.click(screen.getByTestId("preview-split-toggle"));
    expect(uiStore.getState().splitOpen).toBe(false);
  });
});
