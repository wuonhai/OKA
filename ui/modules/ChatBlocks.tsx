import { writeFile } from "fs/promises";
import { Clipboard, colorScheme, platform, reduceMotion, signal, Text, View } from "nsh";
import { FileDialog } from "nsh/desktop";
import { Input, TextView } from "nsh/base";
import type { OkaStore } from "../client/okaClient";
import { FileTypeIcon, Icon, QrMatrixGraphic } from "../design/icons";
import { enter, feedback, pressed, resizePanes } from "../design/motion";
import type { Artifact, ChatMessage, DecisionCard, MessageBlock } from "../protocol/types";
import { messageSummary } from "./ChatComposer";
import { ArtifactThumbnail } from "./ArtifactThumbnail";
import { TypingDots } from "./ChatMotion";

type Table = Extract<MessageBlock, { type: "table" }>;
type FileBlock = Extract<MessageBlock, { type: "artifact" | "image" | "video" }>;
const muted = () => colorScheme() === "dark" ? "#b6b8ba" : "#626467";
const incoming = "rounded-[22px] bg-[#e9eaeb] dark:bg-[#252628]";
const outgoing = "rounded-[22px] bg-[#b7b2ab] dark:bg-[#0074e8]";

export async function copy(store: OkaStore, text: string, success: string) {
  try {
    const result = await Clipboard.writeText(text);
    store.showToast(result === "failed" ? "无法写入剪贴板" : success);
  } catch {
    store.showToast("无法写入剪贴板");
  }
}

async function exportTable(store: OkaStore, table: Table) {
  const escape = (s: string) => '"' + (/^[\t\r=+@-]/.test(s) ? "'" : "") + s.replace(/"/g, '""') + '"';
  const csv = [table.headers, ...table.rows].map((r) => r.map(escape).join(",")).join("\r\n");
  if (platform.os === "web" || !platform.desktop) return copy(store, csv, "已复制 CSV");
  try {
    const path = await FileDialog.saveFile({
      fileName: `${table.title || "table"}.csv`,
      filters: [{ name: "CSV", extensions: ["csv"] }],
    });
    if (path) {
      await writeFile(path, "\uFEFF" + csv);
      store.showToast("已导出 CSV");
    }
  } catch {
    store.showToast("无法保存 CSV，请检查文件名和保存位置");
  }
}

function TableBlock(props: { table: Table; store: OkaStore }) {
  const rows = () => [props.table.headers, ...props.table.rows];
  return (
    <View class="w-full overflow-hidden rounded-[15px] bg-card px-3 py-1">
      <View class="min-h-9 flex-row items-center gap-1">
        <Text class="flex-1 text-sm font-semibold text-foreground">{props.table.title || "表格"}</Text>
        <View role="button" accessibilityLabel="复制表格 (TSV)" class="size-7 items-center justify-center rounded-full hover:bg-muted"
          onPress={() => void copy(props.store, rows().map((r) => r.join("\t")).join("\n"), "已复制 TSV")}>
          <Icon name="copy" size={15} color={muted()} />
        </View>
        <View role="button" accessibilityLabel={platform.os === "web" || !platform.desktop ? "复制 CSV" : "导出 CSV"}
          class="size-7 items-center justify-center rounded-full hover:bg-muted"
          onPress={() => void exportTable(props.store, props.table)}>
          <Icon name="download" size={16} color={muted()} />
        </View>
      </View>
      {rows().map((row, index) => (
        <View class="flex-row border-t border-border py-1.5">
          {row.map((cell) => (
            <Text class={index ? "flex-1 text-xs text-foreground" : "flex-1 text-xs text-muted-foreground"}>{cell}</Text>
          ))}
        </View>
      ))}
    </View>
  );
}

function Decision(props: { store: OkaStore; card: DecisionCard }) {
  const custom = signal("");
  const resolved = () => props.card.status === "resolved";
  const selected = (label: string) => resolved() && props.card.resolutionLabel === label;
  const resolve = (id: string, label: string) => {
    if (!label.trim() || props.card.status !== "pending") return;
    resizePanes();
    void props.store.resolveDecision(props.card.decisionId, id, label.trim());
  };
  return (
    <View class={incoming + " max-w-full gap-2.5 p-4"}>
      <Text class="text-[16px] font-medium leading-[22px] text-foreground">{props.card.title}</Text>
      <Text class="text-sm leading-5 text-foreground">{props.card.body}</Text>
      {props.card.status === "expired" ? (
        <Text class="text-sm text-muted-foreground">已过期</Text>
      ) : (
        <View class="gap-2.5">
          {props.card.qrPayload && !resolved() ? (
            <View class="items-center gap-1 py-1">
              <QrMatrixGraphic size={106} seed={props.card.qrPayload} />
              <Text class="text-xs text-muted-foreground">模拟二维码，无法支付</Text>
            </View>
          ) : null}
          {props.card.options.map((option) => (
            <View role="button" disabled={resolved()} onPress={() => resolve(option.id, option.label)}
              style={{ ...feedback(), opacity: resolved() && !selected(option.label) ? 0.44 : 1 }}
              activeStyle={pressed()}
              class={selected(option.label)
                ? "min-h-[42px] flex-row items-center gap-2 rounded-xl border-2 border-black px-[11px] py-[7px] dark:border-white"
                : "min-h-[42px] flex-row items-center gap-2 rounded-xl border border-dashed border-[#00000031] px-3 py-2 hover:bg-card/60 dark:border-[#ffffff44]"}>
              <View class="flex-1 gap-0.5">
                <Text class={option.tone === "danger" ? "text-[15px] text-destructive" : "text-[15px] text-foreground"}>
                  {option.label}
                </Text>
                {option.description ? <Text class="text-xs text-muted-foreground">{option.description}</Text> : null}
              </View>
              {selected(option.label) ? (
                <View class="size-5 items-center justify-center rounded-full bg-black dark:bg-white" style={enter("badge")}>
                  <Icon name="check" size={13} color={colorScheme() === "dark" ? "#000000" : "#ffffff"} strokeWidth={3} />
                </View>
              ) : null}
            </View>
          ))}
          {resolved() ? (
            <Text class="text-[13px] text-muted-foreground">已处理：{props.card.resolutionLabel}</Text>
          ) : props.card.allowCustomInput ? (
            <View class="flex-row items-center gap-2 rounded-[14px] bg-card py-1 pl-3 pr-1">
              <Input value={custom()} onChange={(e) => custom.set(e.value)}
                onSubmit={() => resolve("", custom())} placeholder="其他回答" class="h-8 flex-1 text-sm text-foreground" />
              <View role="button" accessibilityLabel="提交回答" onPress={() => resolve("", custom())}
                disabled={!custom().trim()} class="size-8 items-center justify-center rounded-full bg-foreground disabled:opacity-40">
                <Icon name="sendUp" size={16} color={colorScheme() === "dark" ? "#111112" : "#ffffff"} />
              </View>
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
}

function AttachmentCard(props: {
  store: OkaStore;
  block: FileBlock;
  compact: boolean;
  short: boolean;
  onOpenArtifact: (art: Artifact) => void;
}) {
  const artifact = () => props.store.library().find((a) => a.id === props.block.artifact_id)
    ?? props.store.artifacts().find((a) => a.id === props.block.artifact_id);
  const title = () => artifact()?.title ?? (props.block.type === "image" ? props.block.alt : props.block.title) ?? "文件";
  const filename = () => title().split(".").pop()?.toUpperCase() ?? "";
  return (
    <View role="button" accessibilityLabel={title()} style={feedback()} activeStyle={pressed()}
      hoverStyle={{ scale: reduceMotion() ? 1 : 1.012 }} onPress={() => {
      const art = artifact();
      if (art) props.onOpenArtifact(art);
      else props.store.showToast("此文件已不可用");
    }}
      class={incoming + (props.compact ? " flex-1 p-1 active:opacity-80" : " w-[320px] max-w-full p-1 active:opacity-80")}>
      <View class={props.short
        ? "h-[94px] w-full overflow-hidden rounded-[18px] bg-white p-2"
        : "aspect-video w-full overflow-hidden rounded-[18px] bg-white p-3"}>
        <ArtifactThumbnail store={props.store} file={artifact()} title={title()}/>
      </View>
      <View class="h-[60px] flex-row items-center gap-2 px-2.5">
        <FileTypeIcon filename={title()} size={38} />
        <View class="flex-1 gap-0.5">
          <Text class="text-sm font-semibold text-foreground" style={{ numberOfLines: 1 }}>{title()}</Text>
          <Text class="text-[13px] text-muted-foreground">{filename()}</Text>
        </View>
      </View>
    </View>
  );
}

function ToolDetails(props: { msg: ChatMessage }) {
  const open = signal(false);
  const tool = () => props.msg.blocks.find((b) => b.type === "tool_capsule");
  const running = () => tool()?.state === "running" || props.msg.status === "streaming";
  return (
    <View class="max-w-full gap-1">
      <View role="button" accessibilityLabel={open() ? "收起思考过程" : "查看思考过程"}
        onPress={() => { resizePanes(); open.update((v) => !v); }}
        activeStyle={pressed()} style={feedback()}
        class="max-w-full flex-row items-center gap-1.5 rounded-xl px-1 py-0.5 hover:bg-muted">
        <Icon name={running() ? "refresh" : tool()?.state === "failed" ? "close" : "check"} color={muted()} size={13} />
        <Text class="shrink text-[13px] text-muted-foreground">
          {tool()?.label || (running() ? "思考中" : "已完成思考")}
        </Text>
        <View style={{ ...feedback(), transform: open() ? "rotate(90deg)" : "rotate(0deg)" }}>
          <Icon name="chevronRight" color={muted()} size={12} />
        </View>
      </View>
      {open() ? (
        <View class="gap-1 rounded-[16px] bg-muted px-4 py-2.5" style={enter("scrim")}>
          {props.msg.thinking ? <Text class="text-sm leading-5 text-foreground">{props.msg.thinking}</Text> : null}
          {props.msg.blocks.map((block) => block.type === "tool_capsule" ? (
            <Text class="text-xs text-muted-foreground">{block.label} {block.detail || ""}</Text>
          ) : null)}
        </View>
      ) : null}
    </View>
  );
}

export function ChatBlocks(props: {
  compact?: boolean;
  msg: ChatMessage;
  store: OkaStore;
  width: number;
  onOpenArtifact: (art: Artifact) => void;
}) {
  const user = () => props.msg.role === "user";
  const reply = () => user() && props.msg.replyToId
    ? props.store.messages().find((m) => m.id === props.msg.replyToId) : null;
  const files = () => props.msg.blocks.filter((b): b is FileBlock =>
    b.type === "artifact" || b.type === "image" || b.type === "video");
  const card = (id: string) => props.store.decisions().find((d) => d.decisionId === id);
  const bubble = () => props.compact
    ? user() ? "rounded-[19px] bg-[#eae5de] dark:bg-[#261f14]" : "rounded-[19px] bg-[#e9eaeb] dark:bg-[#202022]"
    : user() ? outgoing : incoming;
  const body = () => props.compact ? "text-[16px] font-semibold leading-[22px] text-foreground" :
    "text-[16px] leading-[22px] text-foreground";
  const grouped = () => props.width >= 720 && files().length === 2;
  return (
    <View class={user() ? "max-w-full items-end gap-1" : "max-w-full items-start gap-1"}>
      {props.msg.thinking || props.msg.blocks.some((b) => b.type === "tool_capsule") ? (
        <ToolDetails msg={props.msg} />
      ) : null}
      {props.msg.blocks.some((b) => b.type === "text" || b.type === "table") || reply() ? (
        <View class={bubble() + (props.compact ? " max-w-full gap-2.5 px-4 py-3" : " max-w-full gap-2.5 px-4 py-[11px]")}>
          {reply() ? (
            <View role="button" accessibilityLabel="定位引用消息" onPress={() => props.store.jumpMessageId.set(reply()!.id)}
              class="rounded-xl bg-black/5 px-2.5 py-2">
              <Text class="text-sm text-foreground" style={{ numberOfLines: 2 }}>{messageSummary(reply()!, props.store.decisions())}</Text>
            </View>
          ) : null}
          {props.msg.blocks.map((block) => block.type === "text" ? (
            user() ? (
              <Text class={props.compact ? body() : "text-[16px] leading-[22px] text-black dark:text-white"}>{block.markdown}</Text>
            ) : (
              <TextView markdown={block.markdown} selectable
                options={{ streaming: props.msg.status === "streaming", preserveLineBreaks: true, html: false, images: false }}
                classes={{ root: "gap-2 " + body(), paragraph: body() }}
                onLinkPress={(e) => void copy(props.store, e.url, "已复制链接")} />
            )
          ) : block.type === "table" ? <TableBlock store={props.store} table={block} /> : null)}
        </View>
      ) : null}
      {files().length ? (
        <View class={grouped() ? "w-full flex-row gap-1" : "max-w-full gap-1"}>
          {files().map((block) => (
            <AttachmentCard store={props.store} block={block} compact={grouped()}
              short={props.width < 430 && files().length > 1} onOpenArtifact={props.onOpenArtifact} />
          ))}
        </View>
      ) : null}
      {props.msg.attachments?.map((file) => (
        <View class={bubble() + " max-w-full flex-row items-center gap-2 px-3 py-2.5"}
          role="button" accessibilityLabel={"预览附件 " + file.name}
          onPress={() => {
            const item = props.store.library().find((entry) =>
              entry.threadId === props.store.activeThreadId() && entry.attachmentId === file.id);
            if (item) props.onOpenArtifact(item);
            else props.store.showToast("附件暂不可用");
          }}>
          <FileTypeIcon filename={file.name} size={32} />
          <View class="shrink gap-0.5">
            <Text class="text-sm font-medium text-foreground" style={{ numberOfLines: 1 }}>{file.name}</Text>
            <Text class="text-xs text-foreground">{Math.ceil(file.size / 1024)} KB</Text>
          </View>
        </View>
      ))}
      {props.msg.blocks.map((b) => b.type === "decision_ref" && card(b.decision_id) ? (
        <Decision store={props.store} card={card(b.decision_id)!} />
      ) : null)}
      {props.msg.status === "streaming" && !props.msg.blocks.some((block) =>
        block.type === "text" ? !!block.markdown : block.type !== "tool_capsule") ? <TypingDots /> : null}
      {props.msg.status === "error" ? <Text class="text-xs text-destructive">发送失败</Text> : null}
      {props.msg.status === "stopped" ? <Text class="text-xs text-muted-foreground">已停止生成</Text> : null}
    </View>
  );
}
