import React, { useEffect, useMemo, useState } from "react";
import { Pill, Switch } from "../../design/controls.tsx";
import { GlassSelect } from "../../design/Select.tsx";
import { Icon, QrMatrixGraphic } from "../../design/icons.tsx";
import { cn } from "../../lib/utils.ts";
import { authStore, getAccountRole } from "../../store/authStore.ts";
import { chatStore, getActiveThreadData } from "../../store/chatStore.ts";
import { useStore } from "../../store/createStore.ts";
import {
  api,
  clearChannelQr,
  disconnectChannel,
  getConnectionVersion,
  pollChannelQr,
  simulateChannelMock,
  startChannelQr,
  syncChannels,
  toggleChannel,
} from "../../store/index.ts";
import { settingsStore } from "../../store/settingsStore.ts";
import { showToast } from "../../store/uiStore.ts";
import type {
  ChannelConfigView,
  ChannelProviderId,
  ChannelView,
  FeishuCardRecord,
  WeChatPendingCode,
} from "../../types/index.ts";

const META: Record<ChannelProviderId, { title: string; subtitle: string; bindLabel: string; mockName: string; liveBadge: string }> = {
  feishu: {
    title: "飞书 Bot",
    subtitle: "WebSocket 长连接 · 审批以交互式卡片 2.0 推送并原位刷新",
    bindLabel: "扫码绑定飞书",
    mockName: "飞书测试号",
    liveBadge: "飞书长连接实连",
  },
  wechat: {
    title: "个人微信 Bot",
    subtitle: "iLink Bot 协议扫码 · 无卡片，以短码纯文本回复「同意 / 拒绝」确认",
    bindLabel: "扫码绑定微信",
    mockName: "微信测试号",
    liveBadge: "微信 iLink 实连",
  },
};

function ChannelCard({ provider }: { provider: ChannelProviderId }) {
  const channel: ChannelView | undefined = useStore(settingsStore, (s) =>
    s.channels.find((c) => c.provider === provider || c.id === provider),
  );
  const qrPayload = useStore(settingsStore, (s) => s.channelQrPayloads[provider] ?? null);
  const qrStatus = useStore(settingsStore, (s) => s.channelQrSessions[provider] ?? null);
  const allDecisions = useStore(chatStore, (s) => getActiveThreadData(s).decisions);
  const pendingDecisions = useMemo(
    () => allDecisions.filter((d) => d.status === "pending"),
    [allDecisions],
  );
  const authBootMode = useStore(authStore, (s) => s.bootstrap.authMode);
  const debugMode = useStore(authStore, (s) => Boolean(s.bootstrap.debugMode));
  const authMode = useStore(authStore, (s) => s.authMode);
  const role = useStore(authStore, (s) => getAccountRole(s));
  const meta = META[provider];

  const [busy, setBusy] = useState(false);
  const [config, setConfig] = useState<ChannelConfigView | null>(null);
  const [configOpen, setConfigOpen] = useState(false);
  const [appId, setAppId] = useState("");
  const [appSecret, setAppSecret] = useState("");
  const [domain, setDomain] = useState<"feishu" | "lark">("feishu");
  const [savingConfig, setSavingConfig] = useState(false);

  const [mockChatInput, setMockChatInput] = useState("");
  const [mockChatLog, setMockChatLog] = useState<string | null>(null);
  const [wxInput, setWxInput] = useState("");
  const [wxLog, setWxLog] = useState<string | null>(null);
  const [wxCodes, setWxCodes] = useState<WeChatPendingCode[]>([]);
  const [feishuCard, setFeishuCard] = useState<FeishuCardRecord | null>(null);
  const [simError, setSimError] = useState<string | null>(null);

  const canConfigure =
    authBootMode !== "account_hosted" ||
    authMode === "byok" ||
    role === "owner" ||
    role === "admin";

  const refreshConfig = async () => {
    if (!authStore.getState().connected) return;
    const ver = getConnectionVersion();
    const res = await api.getChannelConfig(provider);
    if (ver !== getConnectionVersion()) return;
    if (res.ok && res.data) {
      setConfig(res.data);
      if (res.data.appId) setAppId(res.data.appId);
      if (res.data.domain === "feishu" || res.data.domain === "lark") {
        setDomain(res.data.domain);
      }
    }
  };

  useEffect(() => {
    void refreshConfig();
  }, [provider]);

  const allowMock = debugMode || Boolean(config?.mockAllowed);
  const mode = allowMock ? (qrPayload?.mode ?? config?.mode ?? channel?.mode ?? "live") : "live";
  const isMock = allowMock && mode === "mock";
  const bound = Boolean(
    channel?.connected || channel?.status === "online" || channel?.status === "bound" || channel?.boundExternalId,
  );

  // Non-overlapping recursive QR poll that stops immediately when expired or terminal
  useEffect(() => {
    if (!qrStatus || (qrStatus.status !== "pending" && qrStatus.status !== "scanned")) return;
    const sessionId = qrStatus.sessionId;
    const expiresAtMs = qrStatus.expiresAtMs;
    if (expiresAtMs && Date.now() >= expiresAtMs) {
      settingsStore.setState((p) => ({
        channelQrSessions: {
          ...p.channelQrSessions,
          [provider]: { ...qrStatus, status: "expired" },
        },
      }));
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = async () => {
      if (cancelled) return;
      if (expiresAtMs && Date.now() >= expiresAtMs) {
        settingsStore.setState((p) => ({
          channelQrSessions: {
            ...p.channelQrSessions,
            [provider]: { ...qrStatus, status: "expired" },
          },
        }));
        return;
      }
      await pollChannelQr(provider, sessionId);
      if (cancelled) return;
      const latest = settingsStore.getState().channelQrSessions[provider];
      if (!latest || (latest.status !== "pending" && latest.status !== "scanned")) return;
      if (latest.expiresAtMs && Date.now() >= latest.expiresAtMs) return;
      timer = setTimeout(() => {
        void tick();
      }, 2000);
    };
    timer = setTimeout(() => {
      void tick();
    }, 2000);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [provider, qrStatus?.sessionId, qrStatus?.status, qrStatus?.expiresAtMs]);

  const showQr = Boolean(
    qrPayload &&
      qrStatus &&
      qrStatus.status !== "confirmed" &&
      qrStatus.status !== "bound" &&
      qrStatus.status !== "online",
  );

  const statusText =
    bound || qrStatus?.status === "bound" || qrStatus?.status === "confirmed" || qrStatus?.status === "online"
      ? "已连接"
      : qrStatus?.status === "scanned"
        ? "已扫码，待确认"
        : qrStatus?.status === "pending"
          ? "扫码绑定中"
          : qrStatus?.status === "expired"
            ? "二维码已过期"
            : channel?.status === "offline"
              ? "离线"
              : "未连接";

  const switchMode = async (nextMode: "live" | "mock") => {
    setSavingConfig(true);
    setSimError(null);
    try {
      const res = await api.putChannelConfig(provider, { mode: nextMode });
      if (res.ok) {
        setConfig(res.data ?? { ...config, mode: nextMode });
        clearChannelQr(provider);
        await syncChannels();
        showToast(nextMode === "live" ? "已切换为真实接入模式" : "已切换为本地模拟模式");
      } else {
        setSimError(res.error);
      }
    } finally {
      setSavingConfig(false);
    }
  };

  return (
    <div
      data-testid={`channel-card-${provider}`}
      className="flex flex-col gap-3 rounded-2xl bg-[#ededee] p-4 dark:bg-muted"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold text-foreground">{meta.title}</span>
            <span
              data-testid={`channel-status-${provider}`}
              className={cn(
                "rounded-full px-2 py-0.5 text-[11px] font-medium",
                bound
                  ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                  : "bg-background/80 text-muted-foreground",
              )}
            >
              {statusText}
            </span>
            <span
              className={cn(
                "rounded-full px-2 py-0.5 text-[10px] font-medium",
                isMock
                  ? "bg-background/70 text-muted-foreground"
                  : "bg-blue-500/15 text-blue-700 dark:text-blue-300",
              )}
            >
              {isMock ? "本地模拟" : meta.liveBadge}
            </span>
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">{meta.subtitle}</p>
        </div>
        {channel ? (
          <Switch label={meta.title} checked={channel.enabled} onChange={() => void toggleChannel(channel.id)} />
        ) : null}
      </div>

      {canConfigure && (allowMock || provider === "feishu") ? (
        <div className="flex flex-wrap items-center gap-2">
          {allowMock ? (
            <div className="inline-flex rounded-full bg-background/80 p-0.5 text-[11px]">
              <button
                type="button"
                disabled={savingConfig}
                onClick={() => void switchMode("live")}
                className={cn(
                  "cursor-pointer rounded-full px-2.5 py-1 font-medium transition",
                  !isMock ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground",
                )}
              >
                真实接入
              </button>
              <button
                type="button"
                disabled={savingConfig}
                onClick={() => void switchMode("mock")}
                className={cn(
                  "cursor-pointer rounded-full px-2.5 py-1 font-medium transition",
                  isMock ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground",
                )}
              >
                本地模拟
              </button>
            </div>
          ) : null}
          {provider === "feishu" ? (
            <Pill
              label={configOpen ? "收起飞书凭证配置" : "飞书应用凭证配置"}
              onClick={() => setConfigOpen((o) => !o)}
            />
          ) : null}
        </div>
      ) : null}

      {provider === "feishu" && canConfigure && configOpen ? (
        <form
          data-testid="feishu-config-panel"
          onSubmit={async (e) => {
            e.preventDefault();
            setSavingConfig(true);
            setSimError(null);
            try {
              const res = await api.putChannelConfig("feishu", {
                appId: appId.trim(),
                ...(appSecret.trim() ? { appSecret: appSecret.trim() } : {}),
                domain,
              });
              if (res.ok) {
                setConfig(res.data ?? { ...config, appId: appId.trim(), hasAppSecret: Boolean(appSecret.trim() || config?.hasAppSecret), domain });
                setAppSecret("");
                await syncChannels();
                showToast("飞书应用凭证已保存");
              } else {
                setSimError(res.error);
              }
            } finally {
              setSavingConfig(false);
            }
          }}
          className="flex flex-col gap-2.5 rounded-xl bg-background/85 p-3"
        >
          <div className="text-xs font-semibold text-foreground">飞书应用凭证配置</div>
          <div className="grid gap-2 sm:grid-cols-2">
            <input
              data-testid="feishu-app-id-input"
              value={appId}
              onChange={(e) => setAppId(e.target.value)}
              placeholder="App ID（如 cli_xxx）"
              className="h-9 rounded-lg bg-muted/70 px-3 text-xs text-foreground outline-none"
            />
            <input
              data-testid="feishu-app-secret-input"
              type="password"
              value={appSecret}
              onChange={(e) => setAppSecret(e.target.value)}
              placeholder={config?.hasAppSecret ? "已保存密钥（留空保持不变）" : "请输入 App Secret"}
              className="h-9 rounded-lg bg-muted/70 px-3 text-xs text-foreground outline-none"
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <GlassSelect
              testId="feishu-domain-select"
              aria-label="飞书服务区域"
              value={domain}
              onChange={(v) => setDomain(v === "lark" ? "lark" : "feishu")}
              options={[
                { value: "feishu", label: "feishu（飞书中国）" },
                { value: "lark", label: "lark（Lark 国际）" },
              ]}
              className="w-[180px]"
            />
            <Pill type="submit" primary disabled={savingConfig} label="保存配置" />
          </div>
        </form>
      ) : null}

      {bound ? (
        <div className="flex items-center justify-between gap-3 rounded-xl bg-background/80 px-3 py-2.5">
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-medium text-foreground">
              已绑定：{channel?.boundDisplayName || channel?.boundExternalId || meta.mockName}
            </div>
            {channel?.boundExternalId ? (
              <div className="truncate text-xs text-muted-foreground">{channel.boundExternalId}</div>
            ) : null}
          </div>
          <Pill
            label="解绑"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await disconnectChannel(provider);
                setFeishuCard(null);
                setWxCodes([]);
                setWxLog(null);
                setMockChatLog(null);
              } finally {
                setBusy(false);
              }
            }}
          />
        </div>
      ) : !showQr ? (
        <div>
          <Pill
            primary
            label={meta.bindLabel}
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setSimError(null);
              try {
                await startChannelQr(provider);
              } finally {
                setBusy(false);
              }
            }}
          />
        </div>
      ) : null}

      {showQr && qrPayload ? (
        <div
          data-testid={`channel-qr-${provider}`}
          className="flex flex-col items-center gap-3 rounded-xl bg-background p-4"
        >
          {qrPayload.qrImageDataUrl ? (
            <img
              data-testid="channel-qr-img"
              src={qrPayload.qrImageDataUrl}
              alt="QR"
              className="size-36 rounded-xl bg-white object-contain p-1"
            />
          ) : (
            <QrMatrixGraphic seed={qrPayload.qrPayload} size={128} />
          )}
          <div className="text-center">
            <div className="text-sm font-medium text-foreground">
              {qrStatus?.status === "scanned"
                ? "已扫码，请在手机端确认授权"
                : qrStatus?.status === "expired"
                  ? "二维码已过期，请刷新"
                  : `请使用${provider === "feishu" ? "飞书" : "微信"}扫描二维码绑定当前账号`}
            </div>
            <div className="text-xs text-muted-foreground">会话：{qrPayload.sessionId}</div>
          </div>

          {qrPayload.bindCode ? (
            <div
              data-testid="channel-bind-code"
              className="flex w-full max-w-sm flex-col items-center gap-2 rounded-xl border border-primary/30 bg-primary/8 px-3 py-2.5 text-center"
            >
              <div className="font-mono text-sm font-bold tracking-wider text-primary">
                绑定码：{qrPayload.bindCode}
              </div>
              {qrPayload.bindInstruction ? (
                <div className="text-xs text-foreground">{qrPayload.bindInstruction}</div>
              ) : null}
              <Pill
                icon="copy"
                label="复制绑定指令"
                onClick={() => {
                  const text = qrPayload.bindInstruction || qrPayload.bindCode || "";
                  void navigator.clipboard?.writeText(text);
                  showToast("已复制绑定指令");
                }}
              />
            </div>
          ) : null}

          <div className="flex flex-wrap justify-center gap-2">
            <Pill label="刷新二维码" onClick={() => void startChannelQr(provider)} />
            <Pill label="取消" onClick={() => clearChannelQr(provider)} />
            {isMock && qrStatus ? (
              <>
                <Pill
                  label="模拟扫码"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    setSimError(null);
                    try {
                      const r = await simulateChannelMock(provider, {
                        action: "scan",
                        sessionId: qrStatus.sessionId,
                        displayName: meta.mockName,
                      });
                      if (!r.ok) setSimError(r.error);
                      else await pollChannelQr(provider, qrStatus.sessionId);
                    } finally {
                      setBusy(false);
                    }
                  }}
                />
                <Pill
                  primary
                  label="模拟确认绑定"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    setSimError(null);
                    try {
                      const r = await simulateChannelMock(provider, {
                        action: "confirm",
                        sessionId: qrStatus.sessionId,
                        displayName: meta.mockName,
                      });
                      if (!r.ok) setSimError(r.error);
                      else {
                        await pollChannelQr(provider, qrStatus.sessionId);
                        clearChannelQr(provider);
                      }
                    } finally {
                      setBusy(false);
                    }
                  }}
                />
              </>
            ) : null}
          </div>
        </div>
      ) : null}

      {bound && isMock && provider === "feishu" ? (
        <div data-testid="feishu-mock-panel" className="flex flex-col gap-2 rounded-xl bg-background/80 p-3">
          <span className="text-xs font-semibold text-muted-foreground">飞书卡片审批联调（本地模拟）</span>
          {pendingDecisions.length ? (
            pendingDecisions.map((dec) => (
              <div key={dec.decisionId} className="flex flex-col gap-2 rounded-xl border border-border bg-card p-3">
                <div className="text-sm font-medium text-foreground">{dec.title}</div>
                <div className="flex flex-wrap gap-1.5">
                  <Pill
                    label="预览卡片 JSON"
                    onClick={async () => {
                      const r = await simulateChannelMock<{ card: FeishuCardRecord }>("feishu", {
                        action: "get_feishu_card",
                        decisionId: dec.decisionId,
                      });
                      if (r.ok) setFeishuCard(r.data.card);
                      else setSimError(r.error);
                    }}
                  />
                  {dec.options.map((opt) => (
                    <Pill
                      key={opt.id}
                      primary
                      label={`卡片点击：${opt.label}`}
                      onClick={async () => {
                        const r = await simulateChannelMock<{ card?: FeishuCardRecord }>("feishu", {
                          action: "feishu_card_click",
                          decisionId: dec.decisionId,
                          optionId: opt.id,
                        });
                        if (r.ok) {
                          if (r.data.card) setFeishuCard(r.data.card);
                          showToast("已通过飞书卡片完成审批");
                        } else {
                          setSimError(r.error);
                        }
                      }}
                    />
                  ))}
                </div>
              </div>
            ))
          ) : (
            <p className="text-xs text-muted-foreground">当前无待审批卡片</p>
          )}
          {feishuCard ? (
            <div className="rounded-xl bg-muted p-2.5 text-xs">
              <div className="font-medium text-foreground">
                卡片状态：{feishuCard.resolved ? `已处理（${feishuCard.resolution_label ?? "完成"}）` : "待处理"}
              </div>
              <pre className="oka-thin-scroll mt-1 max-h-28 overflow-auto font-mono text-[10px] text-muted-foreground">
                {JSON.stringify(feishuCard.card_json, null, 2)}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}

      {bound && isMock && provider === "wechat" ? (
        <div data-testid="wechat-mock-panel" className="flex flex-col gap-2 rounded-xl bg-background/80 p-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-muted-foreground">微信纯文本审批联调（本地模拟）</span>
            <Pill
              label="读取待确认短码"
              onClick={async () => {
                const r = await simulateChannelMock<{ pendingCodes: WeChatPendingCode[] }>("wechat", {
                  action: "list_wechat_codes",
                });
                if (r.ok) setWxCodes(r.data.pendingCodes ?? []);
                else setSimError(r.error);
              }}
            />
          </div>
          {wxCodes.map((c) => (
            <div key={c.code} className="rounded-xl border border-border bg-card px-3 py-2 text-xs">
              <div className="font-semibold text-foreground">{c.code} · {c.title}</div>
              <div className="text-muted-foreground">{c.prompt}</div>
            </div>
          ))}
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (!wxInput.trim()) return;
              const r = await simulateChannelMock<{
                ok: boolean;
                reply?: string;
                status?: string;
                pendingCodes?: WeChatPendingCode[];
              }>("wechat", { action: "wechat_text_reply", text: wxInput.trim() });
              if (!r.ok) return setSimError(r.error);
              setWxLog(r.data.reply ?? r.data.status ?? (r.data.ok ? "已处理" : "未处理"));
              if (Array.isArray(r.data.pendingCodes)) setWxCodes(r.data.pendingCodes);
              if (r.data.ok) setWxInput("");
            }}
            className="flex gap-2"
          >
            <input
              data-testid="wechat-mock-reply-input"
              value={wxInput}
              onChange={(e) => setWxInput(e.target.value)}
              placeholder="输入回复（如：同意 / 拒绝 / #A1 同意）"
              className="h-9 flex-1 rounded-xl bg-background px-3 text-xs text-foreground outline-none"
            />
            <Pill type="submit" primary label="发送模拟微信回复" />
          </form>
          {wxLog ? (
            <div
              data-testid="wechat-mock-reply-log"
              className="flex items-start gap-2 rounded-xl bg-muted px-3 py-2 text-xs text-foreground"
            >
              <Icon name="chat" size={14} className="mt-0.5 shrink-0 text-muted-foreground" />
              <span>{wxLog}</span>
            </div>
          ) : null}
        </div>
      ) : null}

      {bound && isMock ? (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!mockChatInput.trim()) return;
            setSimError(null);
            const r = await simulateChannelMock<{ ok?: boolean; reply?: string; message?: string }>(provider, {
              action: "simulate_inbound_chat",
              text: mockChatInput.trim(),
            });
            if (!r.ok) return setSimError(r.error);
            const msg = r.data.reply || r.data.message || "模拟消息已路由至当前账号会话";
            setMockChatLog(msg);
            setMockChatInput("");
            showToast("已路由至当前账号会话");
          }}
          className="flex flex-col gap-2 rounded-xl bg-background/80 p-3"
        >
          <span className="text-xs font-semibold text-muted-foreground">模拟渠道发消息对话</span>
          <div className="flex gap-2">
            <input
              data-testid={`channel-mock-chat-input-${provider}`}
              value={mockChatInput}
              onChange={(e) => setMockChatInput(e.target.value)}
              placeholder={`模拟从${provider === "feishu" ? "飞书" : "微信"}发送一句话到当前账号会话…`}
              className="h-9 flex-1 rounded-xl bg-background px-3 text-xs text-foreground outline-none"
            />
            <Pill type="submit" primary label="发送模拟对话" />
          </div>
          {mockChatLog ? (
            <div className="rounded-lg bg-muted px-2.5 py-1.5 text-xs text-foreground">{mockChatLog}</div>
          ) : null}
        </form>
      ) : null}

      {simError ? (
        <div role="alert" className="rounded-xl bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {simError}
        </div>
      ) : null}
    </div>
  );
}

export function ChannelsSection() {
  const channels = useStore(settingsStore, (s) => s.channels);
  const others = channels.filter((c) => {
    const id = c.id.toLowerCase();
    const prov = (c.provider || "").toLowerCase();
    return (
      prov !== "feishu" &&
      prov !== "wechat" &&
      prov !== "web" &&
      id !== "feishu" &&
      id !== "wechat" &&
      id !== "web"
    );
  });
  return (
    <div data-testid="channels-pane" className="flex flex-col gap-4">
      <ChannelCard provider="feishu" />
      <ChannelCard provider="wechat" />
      {others.length ? (
        <div className="flex flex-col gap-2 rounded-2xl bg-[#ededee] px-4 py-3 dark:bg-muted">
          <div className="text-xs font-semibold text-muted-foreground">其他渠道</div>
          {others.map((c) => (
            <div key={c.id} className="flex items-center justify-between gap-2 py-1">
              <div>
                <div className="text-sm font-medium text-foreground">{c.name}</div>
                <div className="text-xs text-muted-foreground">{c.connected ? "已连接" : "未连接"}</div>
              </div>
              <Switch label={c.name} checked={c.enabled} onChange={() => void toggleChannel(c.id)} />
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
