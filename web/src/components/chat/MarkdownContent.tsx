import React, { useMemo } from "react";
import { parseMarkdownBlocks } from "../../lib/markdown.ts";
import { isSafeHttpUrl } from "../../lib/utils.ts";
import { showToast } from "../../store/uiStore.ts";

function renderInline(text: string): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  const re = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[([^\]]+)\]\(([^)]+)\))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let key = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith("`")) {
      parts.push(
        <code
          key={key++}
          className="rounded-md bg-black/8 px-1.5 py-0.5 font-mono text-[0.88em] dark:bg-white/12"
        >
          {tok.slice(1, -1)}
        </code>,
      );
    } else if (tok.startsWith("**")) {
      parts.push(<strong key={key++} className="font-semibold">{tok.slice(2, -2)}</strong>);
    } else if (tok.startsWith("*")) {
      parts.push(<em key={key++} className="italic">{tok.slice(1, -1)}</em>);
    } else {
      const label = m[2];
      const href = m[3];
      if (isSafeHttpUrl(href)) {
        parts.push(
          <a
            key={key++}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary"
          >
            {label}
          </a>,
        );
      } else {
        parts.push(label);
      }
    }
    last = m.index + tok.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

export const MarkdownContent = React.memo(function MarkdownContent({ text }: { text: string }) {
  const nodes = useMemo(() => parseMarkdownBlocks(text), [text]);

  return (
    <div className="flex flex-col gap-2 text-[14.5px] leading-[1.65] text-foreground break-words">
      {nodes.map((node, idx) => {
        switch (node.kind) {
          case "heading": {
            const cls =
              node.level === 1
                ? "text-lg font-bold mt-1"
                : node.level === 2
                  ? "text-base font-bold mt-1"
                  : "text-[15px] font-semibold mt-0.5";
            return <div key={idx} className={cls}>{renderInline(node.text)}</div>;
          }
          case "code":
            return (
              <div key={idx} className="overflow-hidden rounded-xl border border-border bg-[#0f1117] text-[#e6edf3]">
                <div className="flex items-center justify-between border-b border-white/10 px-3 py-1.5 text-[11px] text-white/60">
                  <span>{node.lang || "text"}</span>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard?.writeText(node.code);
                      showToast("已复制代码");
                    }}
                    className="cursor-pointer rounded px-1.5 py-0.5 hover:bg-white/10 hover:text-white"
                  >
                    复制
                  </button>
                </div>
                <pre className="oka-thin-scroll overflow-x-auto p-3 font-mono text-[12.5px] leading-relaxed">
                  <code>{node.code}</code>
                </pre>
              </div>
            );
          case "blockquote":
            return (
              <blockquote key={idx} className="border-l-2 border-primary/50 pl-3 text-muted-foreground">
                {renderInline(node.text)}
              </blockquote>
            );
          case "ul":
            return (
              <ul key={idx} className="list-disc space-y-1 pl-5">
                {node.items.map((it, j) => <li key={j}>{renderInline(it)}</li>)}
              </ul>
            );
          case "ol":
            return (
              <ol key={idx} className="list-decimal space-y-1 pl-5">
                {node.items.map((it, j) => <li key={j}>{renderInline(it)}</li>)}
              </ol>
            );
          case "table":
            return (
              <div key={idx} className="oka-thin-scroll overflow-x-auto rounded-xl border border-border">
                <table className="w-full border-collapse text-left text-xs">
                  <thead className="bg-muted/80">
                    <tr>
                      {node.headers.map((h, j) => (
                        <th key={j} className="border-b border-border px-3 py-2 font-semibold whitespace-nowrap">
                          {renderInline(h)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {node.rows.map((r, rIdx) => (
                      <tr key={rIdx} className="border-b border-border/60 last:border-b-0">
                        {r.map((cell, cIdx) => (
                          <td key={cIdx} className="px-3 py-2 whitespace-nowrap">
                            {renderInline(cell)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case "hr":
            return <hr key={idx} className="my-1 border-border" />;
          case "paragraph":
            return (
              <p key={idx} className="whitespace-pre-wrap">
                {renderInline(node.text)}
              </p>
            );
        }
      })}
    </div>
  );
});
