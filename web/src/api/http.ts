import type { AccountQuotaView, ApiErrorBody } from "../types/index.ts";

export type HttpResult<T> =
  | { ok: true; data: T; status: number }
  | {
      ok: false;
      status: number;
      error: string;
      code?: string;
      requestId?: string;
      quota?: AccountQuotaView;
      retryAfterSec?: number;
      networkError?: boolean;
    };

export interface HttpContext {
  getBaseUrl: () => string;
  getToken: () => string | null;
  onUnauthorized?: () => void;
}

export function detectDefaultBaseUrl(): string {
  try {
    if (typeof window !== "undefined" && window.location) {
      const { protocol, host, port } = window.location;
      if (protocol === "http:" || protocol === "https:") {
        // Vite dev server runs on 5173 and proxies /v1 to 127.0.0.1:7788
        if (port === "5173" || port === "4173") return "";
        return `${protocol}//${host}`;
      }
    }
  } catch {
    // ignore
  }
  return "http://127.0.0.1:7788";
}

export function resolveApiUrl(baseUrl: string, path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const cleanBase = baseUrl.trim().replace(/\/+$/, "");
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  return cleanBase ? `${cleanBase}${cleanPath}` : cleanPath;
}

export function isSameApiOrigin(baseUrl: string, targetUrl: string): boolean {
  try {
    const fallbackOrigin =
      typeof window !== "undefined" && window.location?.origin && window.location.origin !== "null"
        ? window.location.origin
        : "http://localhost";
    const base = new URL(baseUrl.trim() || fallbackOrigin, fallbackOrigin);
    const target = new URL(targetUrl, base);
    return target.origin === base.origin;
  } catch {
    return false;
  }
}

export async function apiRequest<T>(
  ctx: HttpContext,
  path: string,
  init: RequestInit = {},
  opts: { skipAuth?: boolean; timeoutMs?: number; baseOverride?: string } = {},
): Promise<HttpResult<T>> {
  const effectiveBase = opts.baseOverride ?? ctx.getBaseUrl();
  const url = resolveApiUrl(effectiveBase, path);
  const headers = new Headers(init.headers);
  if (!headers.has("Accept")) headers.set("Accept", "application/json");
  if (init.body && typeof init.body === "string" && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const token = ctx.getToken();
  if (token && !opts.skipAuth && !headers.has("Authorization") && isSameApiOrigin(effectiveBase, url)) {
    headers.set("Authorization", `Bearer ${token}`);
  }

  const controller = new AbortController();
  const timeout = opts.timeoutMs ? setTimeout(() => controller.abort(), opts.timeoutMs) : undefined;
  const externalSignal = init.signal;
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  try {
    const res = await fetch(url, { ...init, headers, signal: controller.signal });
    const ct = res.headers.get("content-type") ?? "";
    const text = await res.text();
    let parsed: unknown = null;
    if (text && (ct.includes("json") || text.trim().startsWith("{") || text.trim().startsWith("["))) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }

    if (!res.ok) {
      const errObj = (parsed && typeof parsed === "object" ? parsed : {}) as Partial<ApiErrorBody>;
      const msg =
        (typeof errObj.error === "string" && errObj.error) ||
        (text && text.length < 240 ? text : `HTTP ${res.status}`);
      if (res.status === 401 && !opts.skipAuth) {
        ctx.onUnauthorized?.();
      }
      return {
        ok: false,
        status: res.status,
        error: msg,
        code: typeof errObj.code === "string" ? errObj.code : undefined,
        requestId: typeof errObj.requestId === "string" ? errObj.requestId : undefined,
        quota: errObj.quota,
        retryAfterSec: typeof errObj.retryAfterSec === "number" ? errObj.retryAfterSec : undefined,
      };
    }

    return {
      ok: true,
      status: res.status,
      data: (parsed ?? (text as unknown)) as T,
    };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === "AbortError";
    return {
      ok: false,
      status: 0,
      error: isAbort ? "请求超时或已取消" : err instanceof Error ? err.message : "网络请求失败",
      networkError: !isAbort,
    };
  } finally {
    if (timeout) clearTimeout(timeout);
    if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
  }
}

export async function issueSignedDownloadUrl(
  ctx: HttpContext,
  resourcePath: string,
): Promise<string | null> {
  const body: Record<string, string> = { path: resourcePath };
  const artMatch = resourcePath.match(/^\/v1\/artifacts\/([^/?#]+)\/download(?:[?#]|$)/);
  const upMatch = resourcePath.match(/^\/v1\/uploads\/([^/?#]+)(?:[?#]|$)/);
  if (artMatch) {
    body.kind = "artifact";
    body.resourceId = decodeURIComponent(artMatch[1]);
  } else if (upMatch) {
    body.kind = "upload";
    body.resourceId = decodeURIComponent(upMatch[1]);
  }
  const res = await apiRequest<{ ticket: string; path: string }>(ctx, "/v1/auth/download-ticket", {
    method: "POST",
    body: JSON.stringify(body),
  });
  if (!res.ok || !res.data.ticket) return null;
  const full = resolveApiUrl(ctx.getBaseUrl(), res.data.path || resourcePath);
  const sep = full.includes("?") ? "&" : "?";
  return `${full}${sep}ticket=${encodeURIComponent(res.data.ticket)}`;
}
