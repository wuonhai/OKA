import { useRef, useSyncExternalStore } from "react";

export interface SimpleStore<T> {
  getState: () => T;
  setState: (partial: Partial<T> | ((prev: T) => Partial<T> | T)) => void;
  subscribe: (listener: () => void) => () => void;
}

export function shallowEqual<T>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!Object.is(a[i], b[i])) return false;
    }
    return true;
  }
  const aRec = a as Record<string, unknown>;
  const bRec = b as Record<string, unknown>;
  const aKeys = Object.keys(aRec);
  const bKeys = Object.keys(bRec);
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i++) {
    const k = aKeys[i];
    if (!Object.prototype.hasOwnProperty.call(bRec, k)) return false;
    if (!Object.is(aRec[k], bRec[k])) return false;
  }
  return true;
}

export function createSimpleStore<T extends object>(initial: T): SimpleStore<T> {
  let state = initial;
  const listeners = new Set<() => void>();

  return {
    getState: () => state,
    setState: (partial) => {
      const nextPatch = typeof partial === "function" ? partial(state) : partial;
      if (nextPatch === state || !nextPatch || typeof nextPatch !== "object") {
        return;
      }
      const patchKeys = Object.keys(nextPatch);
      let changed = false;
      for (let i = 0; i < patchKeys.length; i++) {
        const k = patchKeys[i] as keyof T;
        if (!Object.is(state[k], (nextPatch as Partial<T>)[k])) {
          changed = true;
          break;
        }
      }
      if (!changed) return;
      state = Object.assign({}, state, nextPatch);
      for (const fn of listeners) fn();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export function useStore<T, S = T>(
  store: SimpleStore<T>,
  selector: (state: T) => S = (s) => s as unknown as S,
): S {
  return useSyncExternalStore(
    store.subscribe,
    () => selector(store.getState()),
    () => selector(store.getState()),
  );
}

export function useStoreShallow<T, S>(
  store: SimpleStore<T>,
  selector: (state: T) => S,
): S {
  const ref = useRef<{ has: boolean; value: S }>({ has: false, value: undefined as unknown as S });
  const getSnapshot = () => {
    const next = selector(store.getState());
    if (ref.current.has && shallowEqual(ref.current.value, next)) {
      return ref.current.value;
    }
    ref.current = { has: true, value: next };
    return next;
  };
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}
