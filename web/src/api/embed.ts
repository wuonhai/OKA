export interface ExtractedEmbedToken {
  token: string | null;
  cleanUrl: string | null;
}

export function extractEmbedTokenFromUrl(
  hash = "",
  pathname = "/",
  search = "",
): ExtractedEmbedToken {
  let token: string | null = null;
  let dirty = false;

  const cleanHash = hash.startsWith("#") ? hash.slice(1) : hash;
  let remainingHash = cleanHash;
  if (cleanHash && /(?:^|&)embed_?[tT]oken=/.test(cleanHash)) {
    const params = new URLSearchParams(cleanHash);
    token = params.get("embed_token") ?? params.get("embedToken") ?? null;
    params.delete("embed_token");
    params.delete("embedToken");
    remainingHash = params.toString();
    dirty = true;
  }

  let remainingSearch = search.startsWith("?") ? search.slice(1) : search;
  if (remainingSearch && /(?:^|&)embed_?[tT]oken=/.test(remainingSearch)) {
    const params = new URLSearchParams(remainingSearch);
    if (!token) token = params.get("embed_token") ?? params.get("embedToken") ?? null;
    params.delete("embed_token");
    params.delete("embedToken");
    remainingSearch = params.toString();
    dirty = true;
  }

  if (!dirty) return { token: null, cleanUrl: null };
  const qs = remainingSearch ? `?${remainingSearch}` : "";
  const hs = remainingHash ? `#${remainingHash}` : "";
  return {
    token: token?.trim() || null,
    cleanUrl: `${pathname || "/"}${qs}${hs}`,
  };
}

export function consumeEmbedTokenFromWindow(): string | null {
  try {
    if (typeof window === "undefined" || !window.location) return null;
    const { token, cleanUrl } = extractEmbedTokenFromUrl(
      window.location.hash,
      window.location.pathname,
      window.location.search,
    );
    if (cleanUrl) {
      try {
        window.history.replaceState(null, "", cleanUrl);
      } catch {
        // ignore replaceState failure in restricted iframe
      }
    }
    return token;
  } catch {
    return null;
  }
}

export function parseAllowedAncestorOrigins(
  ancestors?: string[],
  selfOrigin?: string,
): Set<string> {
  const allowed = new Set<string>();
  const safeSelf =
    selfOrigin && selfOrigin !== "null" && selfOrigin !== "*" ? selfOrigin.trim() : "";
  if (safeSelf) {
    try {
      const u = new URL(safeSelf);
      if (u.protocol === "http:" || u.protocol === "https:") {
        allowed.add(u.origin);
      }
    } catch {
      // ignore invalid self origin
    }
  }
  for (const raw of ancestors ?? []) {
    const entry = String(raw ?? "").trim();
    if (!entry || entry === "*" || entry === "'none'" || entry.includes("*")) continue;
    if (entry === "'self'") {
      if (safeSelf) {
        try {
          const u = new URL(safeSelf);
          if (u.protocol === "http:" || u.protocol === "https:") allowed.add(u.origin);
        } catch {
          // ignore
        }
      }
      continue;
    }
    try {
      const u = new URL(entry);
      if (u.protocol === "http:" || u.protocol === "https:") {
        allowed.add(u.origin);
      }
    } catch {
      // ignore malformed ancestor entry
    }
  }
  return allowed;
}

export function attachEmbedPostMessageListener(
  onToken: (token: string) => void,
  getAllowedOrigins?: () => Set<string> | string[],
): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (ev: MessageEvent) => {
    // Only accept embed tokens when actually embedded inside an iframe and sent by parent window
    if (window.self === window.top) return;
    if (!ev.source || ev.source !== window.parent) return;
    if (!ev.origin || ev.origin === "null" || ev.origin === "*") return;

    const rawAllowed = getAllowedOrigins
      ? getAllowedOrigins()
      : parseAllowedAncestorOrigins(undefined, window.location?.origin);
    const allowed =
      rawAllowed instanceof Set
        ? rawAllowed
        : parseAllowedAncestorOrigins(rawAllowed, window.location?.origin);
    if (!allowed.has(ev.origin)) return;

    const data = ev.data as { type?: unknown; token?: unknown } | null;
    if (!data || typeof data !== "object" || data.type !== "oka:embed-token") return;
    if (typeof data.token !== "string" || !data.token.trim()) return;
    // Never accept baseUrl from postMessage or persist it to localStorage
    onToken(data.token.trim());
  };
  window.addEventListener("message", handler);
  return () => window.removeEventListener("message", handler);
}
