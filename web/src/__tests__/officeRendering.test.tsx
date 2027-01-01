import React from "react";
import { afterEach, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MarkdownContent } from "../components/chat/MarkdownContent.tsx";
import { PreviewModal } from "../components/library/PreviewModal.tsx";
import { parseMarkdownFrame, type MarkdownFrame } from "../lib/markdown.ts";
import { authStore } from "../store/authStore.ts";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const table = "| 渠道 | 成本 | 转化率 |\n|---|---:|---:|\n| 搜索 | 12 元 | 6.8% |\n| 社区 | 20 元 | 4.9% |";

test("streamed GFM retains completed nodes, resolves late references, and renders inert HTML", () => {
  const input = "## 复盘\n\n[原文][doc]\n\n- [x] 核验\n  - ~~撤回~~\n\n" + table.replace("搜索", "搜\\|索") +
    "\n\n~~~ts\nconst x = 42;\n~~~\n\n[doc]: https://example.org\n\n<img src=x onerror=bad()>";
  let frame: MarkdownFrame | undefined;
  let reused = false;
  for (let i = 1; i <= input.length; i++) {
    const next = parseMarkdownFrame(input.slice(0, i), true, frame);
    if (frame?.stable.length && frame.stable[0] === next.blocks[0]) reused = true;
    frame = next;
  }
  expect(reused).toBe(true);
  expect(frame?.blocks).toEqual(parseMarkdownFrame(input).blocks);
  const {container} = render(<MarkdownContent text={input} />);
  expect(screen.getByRole("checkbox")).toBeChecked();
  expect(screen.getByRole("link")).toHaveAttribute("href","https://example.org");
  expect(screen.getByText("搜|索")).toBeInTheDocument();
  expect(container.querySelector("del")).toHaveTextContent("撤回");
  expect(container.querySelector("img")).toBeNull();
  expect(screen.getByText("const x = 42;")).toBeInTheDocument();
});

test("comparison controls require a completed native rendering surface and consistent measures", () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const {rerender} = render(<MarkdownContent text={table} />);
  expect(screen.queryByRole("button", {name:"图表"})).toBeNull();
  rerender(<MarkdownContent text={table} streaming interactive />);
  expect(screen.queryByRole("button", {name:"图表"})).toBeNull();
  rerender(<MarkdownContent text={table} interactive />);
  fireEvent.click(screen.getByRole("button", {name:"图表"}));
  expect(screen.getByRole("figure")).toHaveTextContent("12 元");
  fireEvent.change(screen.getByLabelText("比较指标"),{target:{value:"1"}});
  expect(screen.getByRole("figure")).toHaveTextContent("6.8%");
  fireEvent.click(screen.getByRole("button", {name:"表格"}));
  expect(screen.getByRole("table")).toHaveTextContent("社区");
  expect(fetch).not.toHaveBeenCalled();
  rerender(<MarkdownContent text={table.replace("20 元","20 万").replace("4.9%","—")} interactive />);
  expect(screen.queryByRole("button", {name:"图表"})).toBeNull();
});

test("Go sheet plus singleton sheets selects global tab, ignores slow old responses, supports empty and paged views", async () => {
  const names = ["说明","明细","空表"];
  function page(idx:number, offset=0) {
    const headers = ["渠道","成本"];
    const rows = idx===2 ? [] : [[idx === 0 ? "说明行" : offset === 1 ? "社区" : "搜索","12"]];
    return { mode:"sheet_table" as const, artifactId:"art",title:"季度.xlsx",mime:"application/xlsx",
      sheet:{headers,rows,sheetIndex:idx,sheetNames:names,totalRows:idx===1?2:rows.length,offset},
      sheets:[{name:names[idx],headers,rows}] };
  }
  const response = (idx:number,offset=0) => new Response(JSON.stringify(page(idx,offset)),{headers:{"content-type":"application/json"}});
  let slow!: (value:Response)=>void;
  let counter = 0;
  vi.stubGlobal("fetch",vi.fn((req:string)=>{
    const url = new URL(req);
    if(++counter===1) return new Promise<Response>(r=>{slow=r;});
    return Promise.resolve(response(Number(url.searchParams.get("sheetIndex")),Number(url.searchParams.get("offset"))));
  }));
  authStore.setState({connected:true,authMode:"account",baseUrl:"http://127.0.0.1:7788"});
  render(<PreviewModal artifact={{id:"art",kind:"sheet",mime:"application/xlsx",title:"季度.xlsx",size:42,createdAt:1}} data={page(0)} onClose={()=>{}}/>);
  const tab = (idx:number)=>fireEvent.click(screen.getByTestId("preview-sheet-tab-"+idx));
  tab(2);tab(1);
  await screen.findByText("搜索");
  await act(async()=>slow(response(2)));
  expect(screen.getByText("搜索")).toBeInTheDocument();
  fireEvent.click(screen.getByText("下一页"));
  await screen.findByText("社区");
  expect(screen.getByRole("button", {name: "下一页"})).toBeDisabled();
  fireEvent.click(screen.getByText("上一页"));
  await screen.findByText("搜索");
  tab(2);
  await screen.findByText("此工作表暂无数据");
  tab(0);
  await screen.findByText("说明行");
});
