import React, { useState } from "react";
import { Icon, QrMatrixGraphic } from "../../design/icons.tsx";
import { cn, isSafeResourceUrl } from "../../lib/utils.ts";
import { resolveDecision } from "../../store/index.ts";
import type { DecisionCard } from "../../types/index.ts";

export function DecisionCardView({ card }: { card: DecisionCard }) {
  const [custom, setCustom] = useState("");
  const resolved = card.status === "resolved";
  const selected = (label: string) => resolved && card.resolutionLabel === label;

  const submit = (optionId?: string, customText?: string) => {
    if (resolved) return;
    if (!optionId && !customText?.trim()) return;
    void resolveDecision(card.decisionId, {
      optionId: optionId || undefined,
      customText: customText?.trim() || undefined,
    });
    setCustom("");
  };

  return (
    <div
      data-testid={`decision-card-${card.decisionId}`}
      className="flex flex-col gap-2.5 rounded-2xl border border-border bg-card p-3.5 shadow-xs"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <div className="flex items-center gap-1.5">
            <span className="text-sm font-semibold text-foreground">{card.title}</span>
            {card.risk ? (
              <span
                className={cn(
                  "rounded-full px-2 py-0.5 text-[10px] font-medium",
                  card.risk === "high"
                    ? "bg-destructive/15 text-destructive"
                    : "bg-amber-500/15 text-amber-700 dark:text-amber-300",
                )}
              >
                风险：{card.risk}
              </span>
            ) : null}
          </div>
          {card.body ? <p className="text-xs leading-5 text-muted-foreground">{card.body}</p> : null}
        </div>
      </div>

      {card.screenshotUrl && isSafeResourceUrl(card.screenshotUrl, true) ? (
        <img
          src={card.screenshotUrl}
          alt={card.title}
          className="max-h-56 w-full rounded-xl border border-border object-contain"
        />
      ) : null}

      {card.qrPayload && !resolved ? (
        <div className="flex flex-col items-center gap-1 py-1">
          <QrMatrixGraphic seed={card.qrPayload} size={116} />
          <span className="text-xs text-muted-foreground">请使用对应 App 扫码确认</span>
        </div>
      ) : null}

      <div className="flex flex-col gap-1.5">
        {card.options.map((opt) => (
          <button
            key={opt.id}
            type="button"
            disabled={resolved}
            onClick={() => submit(opt.id)}
            className={cn(
              "flex min-h-[40px] w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-sm transition active:scale-[0.99] disabled:cursor-default",
              selected(opt.label)
                ? "border-2 border-foreground bg-muted/60 font-medium"
                : "border border-dashed border-border hover:bg-muted/70",
              resolved && !selected(opt.label) && "opacity-45",
              opt.tone === "danger" && "text-destructive",
            )}
          >
            <div>
              <div>{opt.label}</div>
              {opt.description ? (
                <div className="text-xs text-muted-foreground">{opt.description}</div>
              ) : null}
            </div>
            {selected(opt.label) ? (
              <span className="flex size-5 items-center justify-center rounded-full bg-foreground text-background">
                <Icon name="check" size={12} strokeWidth={2.8} />
              </span>
            ) : null}
          </button>
        ))}
      </div>

      {resolved ? (
        <p className="text-xs text-muted-foreground">已处理：{card.resolutionLabel || "已完成"}</p>
      ) : card.allowCustomInput ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            submit(undefined, custom);
          }}
          className="flex items-center gap-2 rounded-xl bg-muted py-1 pl-3 pr-1"
        >
          <input
            value={custom}
            onChange={(e) => setCustom(e.target.value)}
            placeholder="输入其他回答…"
            className="h-8 flex-1 bg-transparent text-xs text-foreground outline-none"
          />
          <button
            type="submit"
            disabled={!custom.trim()}
            aria-label="提交回答"
            className="flex size-7 cursor-pointer items-center justify-center rounded-full bg-foreground text-background disabled:opacity-40"
          >
            <Icon name="sendUp" size={14} />
          </button>
        </form>
      ) : null}
    </div>
  );
}
