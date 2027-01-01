import React, { useLayoutEffect, useMemo, useRef } from "react";
import type { MarkedToken, Token } from "marked";
import { parseMarkdownFrame, type MarkdownFrame } from "../../lib/markdown.ts";
import { isSafeHttpUrl } from "../../lib/utils.ts";
import { showToast } from "../../store/uiStore.ts";
import { ComparisonTable } from "./ComparisonTable.tsx";

async function copyCode(code: string) {
  try {
    await navigator.clipboard.writeText(code);
    showToast("已复制代码");
  } catch { showToast("无法访问剪贴板，请手动复制"); }
}

// Render only recognized tokens. Raw HTML stays text, including in Office files.
// Never fetch model-supplied images while opening a document or replaying a chat.
function renderToken(token: Token, interactive: boolean, streaming: boolean): React.ReactNode {
  const t = token as MarkedToken;
  const children = (nodes: Token[]) => nodes.map((node, i) =>
    <React.Fragment key={i}>{renderToken(node, interactive, streaming)}</React.Fragment>);
  switch (t.type) {
    case "space": case "def": return null;
    case "br": return <br />;
    case "hr": return <hr className="border-border" />;
    case "escape": case "html": return t.text;
    case "text": return t.tokens ? children(t.tokens) : t.text;
    case "strong": return <strong>{children(t.tokens)}</strong>;
    case "em": return <em>{children(t.tokens)}</em>;
    case "del": return <del>{children(t.tokens)}</del>;
    case "checkbox": return <input type="checkbox" checked={t.checked} readOnly disabled className="mr-2 align-middle" />;
    case "paragraph": return <p>{children(t.tokens)}</p>;
    case "heading": return React.createElement("h" + t.depth, {
      className: "font-semibold leading-snug " + (t.depth === 1 ? "text-[1.32em]" : t.depth === 2 ? "text-[1.17em]" : "text-[1.05em]"),
    }, children(t.tokens));
    case "blockquote": return <blockquote className="space-y-2 border-l-[3px] border-border pl-3 text-muted-foreground">{children(t.tokens)}</blockquote>;
    case "list": {
      const items = t.items.map((item, i) => <li className={item.task ? "list-none" : undefined} key={i}>{children(item.tokens)}</li>);
      return t.ordered ? <ol start={Number(t.start)} className="list-decimal space-y-1 pl-5">{items}</ol>
        : <ul className="list-disc space-y-1 pl-5">{items}</ul>;
    }
    case "list_item": return children(t.tokens);
    case "image": case "link": {
      const label = t.type === "image" ? (t.text || "图片") : children(t.tokens);
      return isSafeHttpUrl(t.href) ? <a href={t.href} target="_blank" rel="noopener noreferrer"
        className="text-primary underline underline-offset-2">{label}</a> : label;
    }
    case "codespan": return <code className="rounded bg-muted px-1 py-0.5 font-mono text-[0.9em]">{t.text}</code>;
    case "code": {
      const code = streaming ? t.text.replace(/\n {0,3}(?:\x60{1,2}|~{1,2})$/, "") : t.text;
      return <div className="min-w-0 overflow-hidden rounded-xl border border-border bg-[#10141c] text-[#eceef4]">
        <div className="flex items-center justify-between gap-2 border-b border-white/10 px-3 py-1 text-xs text-white/75">
          <span>{t.lang || "text"}</span><button type="button" className="min-h-8 shrink-0 cursor-pointer" onClick={() => void copyCode(code)}>复制</button>
        </div>
        <pre tabIndex={0} className="oka-thin-scroll overflow-x-auto p-3 font-mono text-[0.88em]"><code>{code}</code></pre>
      </div>;
    }
    case "table": return <ComparisonTable interactive={interactive} headers={t.header.map(c => c.text)} rows={t.rows.map(r => r.map(c => c.text))}>
      <thead><tr>{t.header.map((cell, i) => <th key={i} style={{textAlign: cell.align ?? undefined}}>{children(cell.tokens)}</th>)}</tr></thead>
      <tbody>{t.rows.map((row, i) => <tr key={i}>{row.map((cell, j) =>
        <td key={j} style={{textAlign: cell.align ?? undefined}}>{children(cell.tokens)}</td>)}</tr>)}</tbody>
    </ComparisonTable>;
    default: return token.raw;
  }
}

const Block = React.memo(function Block({ token, interactive, streaming }: { token: Token; interactive: boolean; streaming: boolean }) {
  return renderToken(token, interactive, streaming);
});

export const MarkdownContent = React.memo(function MarkdownContent({ text, streaming = false, interactive = false }: {
  text: string; streaming?: boolean; interactive?: boolean;
}) {
  const last = useRef<MarkdownFrame | undefined>(undefined);
  const frame = useMemo(() => {
    try { return parseMarkdownFrame(text, streaming, last.current); }
    catch { return undefined; } // Safely show malformed or excessively nested input.
  }, [text, streaming]);
  useLayoutEffect(() => { last.current = streaming ? frame : undefined; }, [frame, streaming]);
  return <div dir="auto" className="flex min-w-0 max-w-full flex-col gap-2 text-[0.90625em] leading-[1.65] text-foreground [overflow-wrap:anywhere]">
    {frame ? frame.blocks.map((token, i) => <Block key={i} token={token} interactive={interactive && !streaming} streaming={streaming} />)
      : <div className="whitespace-pre-wrap">{text}</div>}
  </div>;
});
