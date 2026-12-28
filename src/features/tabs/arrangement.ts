// Which tab each half shows is this window's own, and the device's last one is where
// the next window begins. The server's tab list says which tabs there are, never which
// one somebody looks at.

import { readPaneLayout, type PaneLayout, type StatusRecord } from "./model.js";
import type { TabAlias } from "./route.js";

const VERSION = 1;

/** Named by the tabs' public names, which outlive a restart of the server. */
type Kept = PaneLayout & { readonly version: typeof VERSION };

export interface Arrangement {
  /** What was kept, with the sessions it names among `sessions`; null when it names none. */
  read(sessions: readonly StatusRecord[]): PaneLayout | null;
  /** Keeps `record`. A tab without a public name cannot be kept, so then nothing changes. */
  keep(record: PaneLayout, aliasOf: (id: string) => TabAlias | undefined): void;
}

/** The arrangement of the terminal whose session API is `apiBase`. A browser that keeps
 *  nothing for a site leaves each page load to the address and the first tab. */
export function createArrangement(win: Window, apiBase: string): Arrangement {
  const key = `wt-arrangement:${apiBase}`;
  const stores = (): Storage[] =>
    (["sessionStorage", "localStorage"] as const).flatMap((name) => {
      try {
        return [win[name]];
      } catch {
        return [];
      }
    });
  let last = "";
  return {
    read(sessions) {
      const idOf = new Map(sessions.map((s) => [s.alias, s.id]));
      for (const store of stores()) {
        const kept = keptIn(store, key);
        if (kept === null) {
          continue;
        }
        const left = (kept.left === null ? null : idOf.get(kept.left)) ?? null;
        const right = (kept.right === null ? null : idOf.get(kept.right)) ?? null;
        if (left !== null || right !== null) {
          return { ...kept, left, right };
        }
      }
      return null;
    },
    keep(record, aliasOf) {
      const left = record.left === null ? null : aliasOf(record.left);
      const right = record.right === null ? null : aliasOf(record.right);
      if (left === undefined || right === undefined) {
        return;
      }
      const kept: Kept = { ...record, left, right, version: VERSION };
      const text = JSON.stringify(kept);
      if (text === last) {
        return;
      }
      last = text;
      for (const store of stores()) {
        try {
          store.setItem(key, text);
        } catch {
          // Full, or refused: the next page load begins at the first tab.
        }
      }
    },
  };
}

function keptIn(store: Storage, key: string): PaneLayout | null {
  try {
    const kept: unknown = JSON.parse(store.getItem(key) ?? "null");
    return (kept as Partial<Kept> | null)?.version === VERSION ? readPaneLayout(kept) : null;
  } catch {
    return null;
  }
}
