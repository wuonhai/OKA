import React, { useState } from "react";
import { Avatar } from "../../design/controls.tsx";
import { Icon } from "../../design/icons.tsx";
import { authStore } from "../../store/authStore.ts";
import { useStore } from "../../store/createStore.ts";
import { login, register, skipToByok } from "../../store/index.ts";

export function AuthGate() {
  const auth = useStore(authStore);
  const [mode, setMode] = useState<"login" | "register">("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [showServer, setShowServer] = useState(false);
  const [serverUrl, setServerUrl] = useState(auth.baseUrl);
  const [busy, setBusy] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const targetUrl = showServer ? serverUrl : undefined;
      if (mode === "login") await login(username, password, targetUrl);
      else await register(username, password, inviteCode, targetUrl);
    } finally {
      setBusy(false);
    }
  };

  const handleSkip = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await skipToByok(showServer ? serverUrl : undefined);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      data-testid="auth-gate"
      className="flex min-h-dvh w-full items-center justify-center bg-background p-4"
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="animate-pop-in flex w-full max-w-[420px] flex-col gap-5 rounded-[30px] border border-border bg-card p-7 shadow-xl"
      >
        <div className="flex flex-col items-center gap-2.5 text-center">
          <Avatar size={64} />
          <h1 className="text-[22px] font-bold tracking-tight text-foreground">
            {mode === "login" ? "登录 oka" : "注册 oka 账号"}
          </h1>
          <p className="text-sm leading-5 text-muted-foreground">
            {mode === "login"
              ? "登录账号以同步云端工作区与渠道绑定，或跳过使用本机 BYOK 模式"
              : "注册后将为你分配独立加密工作区"}
          </p>
        </div>

        <div className="flex rounded-full bg-muted p-1">
          <button
            type="button"
            onClick={() => { setMode("login"); authStore.setState({ authError: null }); }}
            className={`flex-1 cursor-pointer rounded-full py-1.5 text-xs font-medium transition ${
              mode === "login" ? "bg-card text-foreground shadow-xs" : "text-muted-foreground"
            }`}
          >
            账号登录
          </button>
          <button
            type="button"
            onClick={() => { setMode("register"); authStore.setState({ authError: null }); }}
            className={`flex-1 cursor-pointer rounded-full py-1.5 text-xs font-medium transition ${
              mode === "register" ? "bg-card text-foreground shadow-xs" : "text-muted-foreground"
            }`}
          >
            注册账号
          </button>
        </div>

        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1.5">
            <span className="px-1 text-xs font-medium text-muted-foreground">用户名</span>
            <input
              data-testid="auth-username"
              type="text"
              autoComplete="username"
              placeholder="请输入用户名"
              value={username}
              onChange={(e) => {
                setUsername(e.target.value);
                if (auth.authError) authStore.setState({ authError: null });
              }}
              className="h-11 rounded-2xl bg-muted px-4 text-sm text-foreground outline-none ring-primary/40 transition focus:ring-2"
            />
          </label>

          <label className="flex flex-col gap-1.5">
            <span className="px-1 text-xs font-medium text-muted-foreground">密码</span>
            <input
              data-testid="auth-password"
              type="password"
              autoComplete={mode === "login" ? "current-password" : "new-password"}
              placeholder={mode === "login" ? "请输入密码" : "至少 8 位密码"}
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                if (auth.authError) authStore.setState({ authError: null });
              }}
              className="h-11 rounded-2xl bg-muted px-4 text-sm text-foreground outline-none ring-primary/40 transition focus:ring-2"
            />
          </label>

          {mode === "register" ? (
            <label className="flex flex-col gap-1.5">
              <span className="px-1 text-xs font-medium text-muted-foreground">邀请码（如服务器要求）</span>
              <input
                type="text"
                placeholder="选填"
                value={inviteCode}
                onChange={(e) => setInviteCode(e.target.value)}
                className="h-11 rounded-2xl bg-muted px-4 text-sm text-foreground outline-none ring-primary/40 transition focus:ring-2"
              />
            </label>
          ) : null}

          <div className="pt-0.5">
            <button
              type="button"
              onClick={() => {
                if (!showServer) setServerUrl(auth.baseUrl);
                setShowServer((v) => !v);
              }}
              className="flex w-full cursor-pointer items-center justify-between rounded-xl px-1 py-1 text-xs text-muted-foreground hover:text-foreground"
            >
              <span className="truncate">
                服务地址：{auth.baseUrl || "同源代理 (/v1)"}
              </span>
              <span className="inline-flex shrink-0 items-center gap-0.5 font-medium text-primary">
                {showServer ? "收起" : "更改"}
                <Icon name={showServer ? "chevronDown" : "chevronRight"} size={13} />
              </span>
            </button>
            {showServer ? (
              <input
                data-testid="auth-server-url"
                type="text"
                placeholder="留空走同源，或填 http://127.0.0.1:7788"
                value={serverUrl}
                onChange={(e) => setServerUrl(e.target.value)}
                className="mt-1.5 h-10 w-full rounded-xl bg-muted px-3 text-xs text-foreground outline-none ring-primary/40 focus:ring-2"
              />
            ) : null}
          </div>
        </div>

        {auth.authError ? (
          <div
            data-testid="auth-error"
            role="alert"
            className="rounded-xl bg-destructive/10 px-3.5 py-2.5 text-center text-xs font-medium text-destructive"
          >
            {auth.authError}
          </div>
        ) : null}

        <div className="flex flex-col gap-2.5">
          <button
            type="submit"
            data-testid="auth-login-btn"
            disabled={busy}
            className="h-11 w-full cursor-pointer rounded-full bg-primary text-sm font-semibold text-white transition hover:opacity-90 active:scale-[0.99] disabled:opacity-50"
          >
            {busy ? "处理中…" : mode === "login" ? "登录账号" : "创建账号"}
          </button>

          <button
            type="button"
            data-testid="auth-skip-btn"
            disabled={busy}
            onClick={() => void handleSkip()}
            className="inline-flex h-11 w-full cursor-pointer items-center justify-center gap-2 rounded-full border border-border bg-background text-sm font-medium text-foreground transition hover:bg-muted active:scale-[0.99] disabled:opacity-50"
          >
            <Icon name="cpu" size={16} />
            <span>跳过登录（离线 BYOK 模式）</span>
          </button>
        </div>
      </form>
    </div>
  );
}
