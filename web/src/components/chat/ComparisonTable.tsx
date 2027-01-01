import React, { useState } from "react";
import { exportCsv } from "../../lib/utils.ts";
import { showToast } from "../../store/uiStore.ts";

// The source table is the durable answer. Only the Web view adds controls.
// Reject mixed units, identifier columns and missing values instead of guessing.
function chartColumns(headers: string[], rows: string[][]) {
  if (rows.length < 2 || rows.length > 24 || rows.some(r => !r[0]?.trim() || r.length !== headers.length)) return [];
  if (new Set(rows.map(r => r[0])).size !== rows.length) return [];
  return headers.flatMap((name, col) => {
    if (!col || !name.trim() || /编号|电话|编码|日期|年份|序号|\bid\b/i.test(name)) return [];
    const cells = rows.map(row => /^([¥￥$]?)(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?\s*(%|元|人|件|次|笔|单|万|万元)?$/.exec(row[col].trim()));
    if (cells.some(c => !c || c[1] !== cells[0]?.[1] || c[4] !== cells[0]?.[4])) return [];
    const values = cells.map(c => Number(c![2].replaceAll(",", "") + (c![3] ?? "")));
    const max = Math.max(...values);
    return max > 0 && Number.isFinite(max) ? [{ col, name, values, max }] : [];
  });
}

export function ComparisonTable({ headers, rows, title, interactive, children }: {
  headers: string[]; rows: string[][]; title?: string; interactive?: boolean; children?: React.ReactNode;
}) {
  const columns = interactive ? chartColumns(headers, rows) : [];
  const [chart, setChart] = useState(false);
  const [index, setIndex] = useState(0);
  const selected = columns[index] ?? columns[0];
  const showChart = chart && !!selected;
  const action = "min-h-8 cursor-pointer rounded-lg px-2 text-xs hover:bg-muted focus-visible:outline-primary";
  async function copy() {
    try {
      await navigator.clipboard.writeText([headers, ...rows].map(r => r.join("\t")).join("\n"));
      showToast("已复制 TSV");
    } catch { showToast("无法访问剪贴板，请手动复制"); }
  }
  return (
    <div className="flex min-w-0 max-w-full flex-col gap-1.5">
      {title && <div className="flex flex-wrap items-center justify-between gap-1">
        <strong className="text-sm">{title}</strong>
        <div>
          <button type="button" className={action} onClick={() => void copy()}>复制 TSV</button>
          <button type="button" className={action} onClick={() => exportCsv(title, headers, rows)}>导出 CSV</button>
        </div>
      </div>}
      {selected && <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-xl border border-border bg-card p-0.5" role="group" aria-label="数据视图">
          {["表格", "图表"].map((label, i) =>
            <button key={label} type="button" aria-pressed={showChart === !!i}
              className={action + " aria-pressed:bg-muted aria-pressed:font-semibold"} onClick={() => setChart(!!i)}>{label}</button>)}
        </div>
        {showChart && columns.length > 1 && <select aria-label="比较指标" className="min-h-8 max-w-full rounded-lg bg-card px-2 text-xs"
          value={index} onChange={e => setIndex(Number(e.target.value))}>
          {columns.map((c, i) => <option key={c.col} value={i}>{c.name}</option>)}
        </select>}
      </div>}
      {showChart ? <figure className="space-y-3 rounded-xl border border-border bg-card p-4 text-sm">
        <figcaption className="text-xs text-muted-foreground">{headers[0]} · {selected.name}</figcaption>
        {rows.map((row, i) => <div key={i} className="space-y-1">
          <div className="flex flex-wrap justify-between gap-x-3"><span>{row[0]}</span><strong className="tabular-nums">{row[selected.col]}</strong></div>
          <div aria-hidden className="h-2 rounded-full bg-muted">
            <div className="h-full rounded-full bg-primary motion-safe:transition-[width] motion-safe:duration-200"
              style={{width: (selected.values[i] / selected.max * 100) + "%"}} />
          </div>
        </div>)}
      </figure> : <div className="oka-thin-scroll max-w-full overflow-x-auto rounded-xl border border-border bg-card" tabIndex={0}>
        <table className="w-full border-collapse text-left text-[0.9em] [&_th]:bg-muted [&_th]:font-semibold [&_th]:text-nowrap [&_td]:min-w-20 [&_td]:border-t [&_td]:border-border [&_td]:px-3 [&_td]:py-2 [&_th]:px-3 [&_th]:py-2">
          {children ?? <><thead><tr>{headers.map((h, i) => <th key={i}>{h}</th>)}</tr></thead>
            <tbody>{rows.map((row, i) => <tr key={i}>{row.map((cell, j) => <td key={j}>{cell}</td>)}</tr>)}</tbody></>}
        </table>
      </div>}
    </div>
  );
}
