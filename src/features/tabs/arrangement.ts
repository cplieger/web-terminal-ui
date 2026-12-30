// Which tab each half shows is this window's own, and the device's last one is where
// the next window begins. The server's tab list says which tabs there are, never which
// one somebody looks at.

import { readPaneLayout, type PaneLayout, type StatusRecord } from "./model.js";

const VERSION = 1;

/** The window's own store before the device's. */
const STORES = ["sessionStorage", "localStorage"] as const;

/** Named by names of the tabs that outlive a restart of the server. */
type Kept = PaneLayout & { readonly version: typeof VERSION };

interface Arrangement {
  /** What was kept, with the sessions it names among `sessions`; null when it names none. */
  read(sessions: readonly StatusRecord[]): PaneLayout | null;
  /** Keeps `record`. A tab without such a name cannot be kept, so then nothing changes. */
  keep(record: PaneLayout, nameOf: (id: string) => string | undefined): void;
}

/** The arrangement of the terminal whose session API is `apiBase`, with each tab kept
 *  under what `nameOf` calls it. A browser that keeps nothing for a site leaves each page
 *  load to the address and the first tab. */
export function createArrangement(
  win: Window,
  apiBase: string,
  nameOf: (s: StatusRecord) => unknown = (s) => s.alias,
): Arrangement {
  const key = `wt-arrangement:${apiBase}`;
  // What this page last had, kept or read: a page that only shows it again is no change.
  let last = "";
  // What the window's own store took.
  let own = "";
  return {
    read(sessions) {
      const idOf = new Map(sessions.map((s) => [nameOf(s), s.id]));
      for (const name of STORES) {
        const text = attempt(() => win[name].getItem(key)) ?? null;
        const kept = parse(text);
        if (text === null || kept === null) {
          continue;
        }
        const left = (kept.left === null ? null : idOf.get(kept.left)) ?? null;
        const right = (kept.right === null ? null : idOf.get(kept.right)) ?? null;
        if (left !== null || right !== null) {
          last = text;
          return { ...kept, left, right };
        }
      }
      return null;
    },
    keep(record, nameNow) {
      const left = record.left === null ? null : nameNow(record.left);
      const right = record.right === null ? null : nameNow(record.right);
      if (left === undefined || right === undefined) {
        return;
      }
      const kept: Kept = { ...record, left, right, version: VERSION };
      const text = JSON.stringify(kept);
      if (text !== own) {
        attempt(() => {
          win.sessionStorage.setItem(key, text);
          own = text;
        });
      }
      if (text !== last) {
        last = text;
        attempt(() => {
          win.localStorage.setItem(key, text);
        });
      }
    },
  };
}

/** A browser may refuse the store, a read or a write; then nothing is kept. */
function attempt<T>(f: () => T): T | undefined {
  try {
    return f();
  } catch {
    return undefined;
  }
}

function parse(text: string | null): PaneLayout | null {
  const kept = attempt((): unknown => JSON.parse(text ?? "null"));
  return (kept as Partial<Kept> | null | undefined)?.version === VERSION
    ? readPaneLayout(kept)
    : null;
}
