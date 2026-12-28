import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { createArrangement } from "./arrangement.js";
import type { PaneLayout, StatusRecord } from "./model.js";
import type { TabAlias } from "./route.js";
import { rec } from "./test-helpers/placement-world.js";

const KEY = "wt-arrangement:/api/sessions";

/** A browser's storage for one site; `full` refuses every write, `unreadable` every read. */
class Store {
  readonly entries = new Map<string, string>();
  writes = 0;
  full = false;
  unreadable = false;
  getItem(key: string): string | null {
    if (this.unreadable) {
      throw new DOMException("denied", "SecurityError");
    }
    return this.entries.get(key) ?? null;
  }
  setItem(key: string, text: string): void {
    if (this.full) {
      throw new DOMException("full", "QuotaExceededError");
    }
    this.writes += 1;
    this.entries.set(key, text);
  }
}

/** A window on `device`; a second one shares the device and not the window's store. */
function windowOn(device: Store, own = new Store()): { win: Window; own: Store } {
  return { win: { sessionStorage: own, localStorage: device } as unknown as Window, own };
}

const aliases: Readonly<Record<string, string>> = { s1: "one", s2: "two", s3: "three" };
const aliasOf = (id: string): TabAlias | undefined => aliases[id] as TabAlias | undefined;
const rows = (...ids: string[]): StatusRecord[] =>
  ids.map((id) => rec(id, { alias: aliases[id] ?? id }));
const single = (left: string | null): PaneLayout => ({
  left,
  right: null,
  handle: 0.5,
  selected: "left",
  open: false,
});
const split = (left: string | null, right: string | null): PaneLayout => ({
  left,
  right,
  handle: 0.4,
  selected: left === null ? "right" : "left",
  open: true,
});

describe("an arrangement comes back", () => {
  it("as it was kept, for every arrangement of listed tabs", () => {
    const id = fc.constantFrom("s1", "s2", "s3");
    const kept = fc
      .record({
        left: fc.option(id),
        right: fc.option(id),
        handle: fc.double({ min: 0, max: 1, noNaN: true }),
        selected: fc.constantFrom("left" as const, "right" as const),
        open: fc.boolean(),
      })
      .filter((l) => (l.left !== null || l.right !== null) && l.left !== l.right)
      .map((l): PaneLayout => {
        if (!l.open) {
          return { ...l, left: l.left ?? l.right, right: null, selected: "left" };
        }
        return l.left === null
          ? { ...l, selected: "right" }
          : l.right === null
            ? { ...l, selected: "left" }
            : l;
      });
    fc.assert(
      fc.property(kept, (record) => {
        const device = new Store();
        createArrangement(windowOn(device).win, "/api/sessions").keep(record, aliasOf);
        const next = createArrangement(windowOn(device).win, "/api/sessions");
        // -0 is stored as 0.
        expect(next.read(rows("s1", "s2", "s3"))).toEqual({ ...record, handle: record.handle + 0 });
      }),
    );
  });

  it("with the ids a restarted server gave the same tabs", () => {
    const { win } = windowOn(new Store());
    const a = createArrangement(win, "/api/sessions");
    a.keep(split("s1", "s2"), aliasOf);
    expect(a.read([rec("t1", { alias: "one" }), rec("t2", { alias: "two" })])).toEqual(
      split("t1", "t2"),
    );
  });

  it("with an empty side for a tab that is gone, and not at all once both are", () => {
    const { win } = windowOn(new Store());
    const a = createArrangement(win, "/api/sessions");
    a.keep(split("s1", "s2"), aliasOf);
    expect(a.read(rows("s2", "s3"))).toEqual({ ...split("s1", "s2"), left: null, right: "s2" });
    expect(a.read(rows("s3"))).toBeNull();
    expect(a.read([])).toBeNull();
  });
});

describe("a window and its device", () => {
  it("reads the window's own before the device's, which a new window begins with", () => {
    const device = new Store();
    const first = windowOn(device);
    const second = windowOn(device);
    createArrangement(first.win, "/api/sessions").keep(single("s1"), aliasOf);
    createArrangement(second.win, "/api/sessions").keep(single("s2"), aliasOf);

    const all = rows("s1", "s2");
    expect(createArrangement(first.win, "/api/sessions").read(all)).toEqual(single("s1"));
    expect(createArrangement(second.win, "/api/sessions").read(all)).toEqual(single("s2"));
    expect(createArrangement(windowOn(device).win, "/api/sessions").read(all)).toEqual(
      single("s2"),
    );
  });

  it("leaves the device's last alone when a page load only shows the window's own again", () => {
    const device = new Store();
    const first = windowOn(device);
    createArrangement(first.win, "/api/sessions").keep(single("s1"), aliasOf);
    createArrangement(windowOn(device).win, "/api/sessions").keep(single("s2"), aliasOf);

    const all = rows("s1", "s2");
    const reloaded = createArrangement(first.win, "/api/sessions");
    reloaded.keep(reloaded.read(all) ?? single(null), aliasOf);
    expect(createArrangement(windowOn(device).win, "/api/sessions").read(all)).toEqual(
      single("s2"),
    );
  });

  it("keeps what a new window took over from the device as its own at once", () => {
    const device = new Store();
    createArrangement(windowOn(device).win, "/api/sessions").keep(single("s1"), aliasOf);
    const second = windowOn(device);
    const opened = createArrangement(second.win, "/api/sessions");
    opened.keep(opened.read(rows("s1", "s2")) ?? single(null), aliasOf);
    createArrangement(windowOn(device).win, "/api/sessions").keep(single("s2"), aliasOf);
    expect(createArrangement(second.win, "/api/sessions").read(rows("s1", "s2"))).toEqual(
      single("s1"),
    );
  });

  it("begins with the device's when the window's own names no tab that exists", () => {
    const device = new Store();
    const first = windowOn(device);
    createArrangement(first.win, "/api/sessions").keep(single("s1"), aliasOf);
    createArrangement(windowOn(device).win, "/api/sessions").keep(single("s2"), aliasOf);
    expect(createArrangement(first.win, "/api/sessions").read(rows("s2"))).toEqual(single("s2"));
  });

  it("keeps the terminals of two servers on one page apart", () => {
    const { win } = windowOn(new Store());
    createArrangement(win, "/one").keep(single("s1"), aliasOf);
    createArrangement(win, "/two").keep(single("s2"), aliasOf);
    expect(createArrangement(win, "/one").read(rows("s1", "s2"))).toEqual(single("s1"));
  });
});

describe("what cannot be kept or read", () => {
  it("leaves what was kept before when a shown tab has no public name", () => {
    const { win } = windowOn(new Store());
    const a = createArrangement(win, "/api/sessions");
    a.keep(single("s1"), aliasOf);
    a.keep(split("s1", "nameless"), aliasOf);
    a.keep(split("nameless", "s1"), aliasOf);
    expect(a.read(rows("s1"))).toEqual(single("s1"));
  });

  it("does not take a tab without a public name for a kept one", () => {
    const { alias: _alias, ...nameless } = rec("x");
    const { win } = windowOn(new Store());
    const a = createArrangement(win, "/api/sessions");
    a.keep(split("s1", null), aliasOf);
    expect(a.read([nameless, ...rows("s1")])).toEqual(split("s1", null));
  });

  it("writes an unchanged arrangement once, so another window's stays the device's last", () => {
    const device = new Store();
    const { win, own } = windowOn(device);
    const a = createArrangement(win, "/api/sessions");
    a.keep(single("s1"), aliasOf);
    a.keep(single("s1"), aliasOf);
    expect([own.writes, device.writes]).toEqual([1, 1]);
  });

  it("keeps in the one store that takes it", () => {
    const device = new Store();
    const { win, own } = windowOn(device);
    own.full = true;
    createArrangement(win, "/api/sessions").keep(single("s1"), aliasOf);
    expect(createArrangement(win, "/api/sessions").read(rows("s1"))).toEqual(single("s1"));
  });

  it("tries the window's store again after it refused a write", () => {
    const { win, own } = windowOn(new Store());
    const a = createArrangement(win, "/api/sessions");
    a.keep(single("s1"), aliasOf);
    own.full = true;
    a.keep(single("s2"), aliasOf);
    own.full = false;
    a.keep(single("s2"), aliasOf);
    expect(createArrangement(win, "/api/sessions").read(rows("s1", "s2"))).toEqual(single("s2"));
  });

  it("reads the one store that answers", () => {
    const device = new Store();
    const { win, own } = windowOn(device);
    own.unreadable = true;
    createArrangement(win, "/api/sessions").keep(single("s1"), aliasOf);
    expect(createArrangement(win, "/api/sessions").read(rows("s1"))).toEqual(single("s1"));
  });

  it("goes without in a browser that keeps nothing for the site", () => {
    const refusing = {
      get sessionStorage(): Storage {
        throw new DOMException("denied", "SecurityError");
      },
      get localStorage(): Storage {
        throw new DOMException("denied", "SecurityError");
      },
    } as unknown as Window;
    const a = createArrangement(refusing, "/api/sessions");
    a.keep(single("s1"), aliasOf);
    expect(a.read(rows("s1"))).toBeNull();
  });

  it.each([
    ["no JSON", "{"],
    ["another version", JSON.stringify({ ...single("one"), version: 2 })],
    ["no version", JSON.stringify(single("one"))],
    ["a broken record", JSON.stringify({ ...single("one"), handle: 7, version: 1 })],
    ["null", "null"],
  ])("passes over %s in the window's store for the device's", (_name, text) => {
    const device = new Store();
    const { win, own } = windowOn(device);
    own.entries.set(KEY, text);
    expect(createArrangement(win, "/api/sessions").read(rows("one"))).toBeNull();
    device.entries.set(KEY, JSON.stringify({ ...single("two"), version: 1 }));
    expect(createArrangement(win, "/api/sessions").read(rows("s2"))).toEqual(single("s2"));
  });
});
