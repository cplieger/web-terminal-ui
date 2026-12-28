import { vi } from "vitest";
import type { PaneLayout } from "../model.js";

const KEY = "wt-arrangement:/api/sessions";

function parse(text: string): PaneLayout {
  const { version: _version, ...record } = JSON.parse(text) as PaneLayout & { version: number };
  return record;
}

/** Leaves `record` on the device as a page in an earlier window would, or nothing at
 *  all for null, and the next page opens without an address. Tabs are named by alias. */
export function keepOnDevice(record: PaneLayout | null): void {
  openWithoutAddress();
  sessionStorage.removeItem(KEY);
  if (record === null) {
    localStorage.removeItem(KEY);
  } else {
    localStorage.setItem(KEY, JSON.stringify({ ...record, version: 1 }));
  }
}

/** The next page load of this window names no tab in its address. */
export function openWithoutAddress(): void {
  history.replaceState(null, "", location.pathname + location.search);
}

/** What this window keeps now, its tabs named by their aliases. */
export function keptHere(): PaneLayout | null {
  const text = sessionStorage.getItem(KEY);
  return text === null ? null : parse(text);
}

/** Every arrangement the device was given from now on, oldest first: the changes, not what
 *  a page load only shows again. */
export function recordKept(): PaneLayout[] {
  const kept: PaneLayout[] = [];
  const store = localStorage;
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.getItem(key),
    setItem: (key: string, text: string) => {
      store.setItem(key, text);
      if (key === KEY) {
        kept.push(parse(text));
      }
    },
    removeItem: (key: string) => {
      store.removeItem(key);
    },
    clear: () => {
      store.clear();
    },
    key: (i: number) => store.key(i),
    get length() {
      return store.length;
    },
  } satisfies Storage);
  return kept;
}
