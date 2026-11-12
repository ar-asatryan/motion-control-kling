import { useCallback, useState, type Dispatch, type SetStateAction } from 'react';

/**
 * Unfinished work that outlives the page it was typed on: leave a page to
 * check something elsewhere, come back, and it is all still there. Kept in
 * memory for this app session (files can't be restored after a restart);
 * `persist` also keeps small text values across restarts.
 */
const drafts = new Map<string, unknown>();
const STORAGE_PREFIX = 'vmc.draft.';

function readStored<T>(key: string): T | undefined {
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + key);
    return raw === null ? undefined : (JSON.parse(raw) as T);
  } catch {
    return undefined;
  }
}

function writeStored(key: string, value: unknown): void {
  try {
    if (value === undefined || value === '') localStorage.removeItem(STORAGE_PREFIX + key);
    else localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(value));
  } catch {
    // Storage may be unavailable; the in-memory draft still works.
  }
}

export const Drafts = {
  get<T>(key: string): T | undefined {
    return drafts.get(key) as T | undefined;
  },
  set(key: string, value: unknown): void {
    drafts.set(key, value);
  },
  /** Forgets every draft whose key starts with `prefix` (e.g. after the work was submitted). */
  clear(prefix: string): void {
    for (const key of [...drafts.keys()]) if (key.startsWith(prefix)) drafts.delete(key);
    try {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k?.startsWith(STORAGE_PREFIX + prefix)) localStorage.removeItem(k);
      }
    } catch {
      // ignore
    }
  },
};

/** `useState` whose value survives leaving and re-opening the page. */
export function useDraft<T>(key: string, initial: T | (() => T), options: { persist?: boolean } = {}): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() => {
    if (drafts.has(key)) return drafts.get(key) as T;
    const stored = options.persist ? readStored<T>(key) : undefined;
    if (stored !== undefined) return stored;
    return typeof initial === 'function' ? (initial as () => T)() : initial;
  });
  const set = useCallback<Dispatch<SetStateAction<T>>>(
    (next) => {
      setValue((current) => {
        const resolved = typeof next === 'function' ? (next as (c: T) => T)(current) : next;
        drafts.set(key, resolved);
        if (options.persist) writeStored(key, resolved);
        return resolved;
      });
    },
    [key, options.persist],
  );
  return [value, set];
}
