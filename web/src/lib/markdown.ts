import { marked, type Token } from "marked";

export interface MarkdownFrame {
  blocks: Token[];
  stable: Token[];
  prefix: string;
}

// A table header, list, quote or unfinished fence can still change meaning.
// Cache only a verbatim, blank-line-delimited prefix. Reference definitions
// and the final frame always use the full document parser.
export function parseMarkdownFrame(raw: string, streaming = false, previous?: MarkdownFrame): MarkdownFrame {
  const source = raw.replace(/\r\n?/g, "\n");
  const incremental = streaming && !/\[[^\]\n]+\]:/.test(source);
  const reuse = incremental && previous && source.startsWith(previous.prefix) ? previous : undefined;
  const prefix = reuse?.prefix ?? "";
  const tail = source.slice(prefix.length);
  const tokens = marked.lexer(tail, { gfm: true, breaks: true });
  const stable = reuse?.stable.slice() ?? [];
  const blocks = stable.concat(tokens);
  if (!incremental) return { blocks, stable: [], prefix: "" };

  let remaining = tokens.filter((token) => token.type !== "space").length;
  let offset = 0;
  let count = 0;
  for (const [i, token] of tokens.entries()) {
    if (token.type !== "space" && remaining-- <= 2) break;
    if (!tail.startsWith(token.raw, offset)) break;
    offset += token.raw.length;
    if (token.type === "space" && token.raw.endsWith("\n\n")) count = i + 1;
  }
  const committed = tokens.slice(0, count);
  stable.push(...committed);
  return { blocks, stable, prefix: prefix + committed.map((token) => token.raw).join("") };
}
