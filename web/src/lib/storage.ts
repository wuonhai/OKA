const memoryFallback = new Map<string, string>();

function getStore(): Storage | null {
  try {
    if (typeof globalThis !== "undefined" && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    // sandboxed iframe or blocked storage
  }
  return null;
}

export function readStorage(key: string): string | null {
  const s = getStore();
  if (s) {
    try {
      return s.getItem(key);
    } catch {
      return memoryFallback.get(key) ?? null;
    }
  }
  return memoryFallback.get(key) ?? null;
}

export function writeStorage(key: string, value: string): boolean {
  const s = getStore();
  if (s) {
    try {
      s.setItem(key, value);
      return true;
    } catch {
      memoryFallback.set(key, value);
      return false;
    }
  }
  memoryFallback.set(key, value);
  return true;
}

export function removeStorage(key: string): void {
  const s = getStore();
  if (s) {
    try {
      s.removeItem(key);
    } catch {
      // ignore
    }
  }
  memoryFallback.delete(key);
}

export function readJsonStorage<T>(key: string, fallback: T): T {
  const raw = readStorage(key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function scopedKey(base: string, scope?: string | null): string {
  const clean = scope?.trim();
  return clean ? `${base}.${encodeURIComponent(clean)}` : base;
}
