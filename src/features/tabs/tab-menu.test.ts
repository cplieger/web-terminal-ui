// The tab menu as a user meets it: what it lists, where it opens, how a touch
// press and the keyboard drive it, and the menu semantics it exposes. The shipped
// stylesheet is loaded, so "shown" and every box read here are what a page shows,
// whatever element state carries them.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type * as Engine from "@cplieger/web-terminal-engine";
import { userEvent } from "vitest/browser";
import { shippedBundle } from "../../test-helpers/stylesheet.js";
import {
  chipOf,
  chips,
  fakeServer,
  mountTabbed,
  rootIn,
  textareaOf,
  until,
  type FakeSessionServer,
} from "./test-helpers/split.js";

const fake = await vi.hoisted(async () => {
  const { createEngineFake } = await import("../../test-helpers/fake-engine.js");
  return createEngineFake();
});

vi.mock("@cplieger/web-terminal-engine", async (importActual) => {
  const actual = await importActual<typeof Engine>();
  fake.bindActual(actual);
  return { ...actual, createTerminalEngine: fake.createTerminalEngine };
});

let server: FakeSessionServer;
let sheet: HTMLStyleElement;

beforeEach(() => {
  fake.reset();
  server = fakeServer();
  server.list = [
    { id: "s1", title: "one", createdAt: "1", status: "idle" },
    { id: "s2", title: "two", createdAt: "2", status: "idle" },
    { id: "s3", title: "three", createdAt: "3", status: "idle" },
  ];
  vi.stubGlobal("fetch", server.fetch);
  document.body.replaceChildren();
  localStorage.clear();
  sheet = document.createElement("style");
  sheet.textContent = shippedBundle("MANIFEST.tabbed");
  document.head.append(sheet);
});

afterEach(() => {
  sheet.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const menuOf = (root: HTMLElement): HTMLElement => {
  const m = root.querySelector<HTMLElement>(".wt-tab-menu");
  if (!m) {
    throw new Error("no tab menu");
  }
  return m;
};
const shown = (root: HTMLElement): boolean => menuOf(root).checkVisibility();
const items = (root: HTMLElement): HTMLButtonElement[] => [
  ...menuOf(root).querySelectorAll("button"),
];
const itemNamed = (root: HTMLElement, label: string): HTMLButtonElement => {
  const b = items(root).find((el) => el.textContent === label);
  if (!b) {
    throw new Error(`no menu item ${label}`);
  }
  return b;
};
const stripLabels = (root: HTMLElement): string[] =>
  chips(root).map((c) => c.querySelector(".wt-tab-label")?.textContent ?? "");
const rightClick = (chip: HTMLElement, x: number, y: number): void => {
  chip.dispatchEvent(
    new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y }),
  );
};
const centre = (el: Element): { x: number; y: number } => {
  const r = el.getBoundingClientRect();
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
};
const fakeVisualViewport = (box: { width: number; height: number }): void => {
  // An EventTarget, since the kernel listens to the visual viewport's resizes.
  vi.stubGlobal(
    "visualViewport",
    Object.assign(new EventTarget(), { offsetLeft: 0, offsetTop: 0, ...box }),
  );
};
/** Moves `performance.now()` forward without waiting; event timestamps stay real. */
function skewedClock(): (ms: number) => void {
  const real = performance.now.bind(performance);
  let skew = 0;
  vi.spyOn(performance, "now").mockImplementation(() => real() + skew);
  return (ms) => {
    skew += ms;
  };
}
const pointer = (type: string, el: Element, at: { x: number; y: number }): void => {
  el.dispatchEvent(
    new PointerEvent(type, {
      pointerType: "touch",
      bubbles: true,
      cancelable: true,
      clientX: at.x,
      clientY: at.y,
    }),
  );
};
/** A deliberate tap on `el`: the press, its release, and the click it emits. */
const tap = (el: Element): void => {
  const at = centre(el);
  pointer("pointerdown", el, at);
  pointer("pointerup", el, at);
  el.dispatchEvent(
    new MouseEvent("click", { bubbles: true, cancelable: true, clientX: at.x, clientY: at.y }),
  );
};

describe("tab menu: its items", () => {
  it("lists the naming, move, snap and close actions in order, grouped by separators", async () => {
    const root = rootIn();
    await mountTabbed(root, server);

    rightClick(chipOf(root, "two"), 200, 100);

    const listed = [...menuOf(root).children].map((el) =>
      el.matches("hr, [role=separator]") ? "---" : (el.textContent ?? ""),
    );
    expect(listed).toEqual([
      "Rename\u2026",
      "Use automatic name",
      "---",
      "Move left",
      "Move right",
      "Snap to left",
      "Snap to right",
      "---",
      "Close",
      "Close others",
      "Close to the right",
      "Close to the left",
      "Close all",
    ]);
  });

  it("runs nothing for an item that does not apply to the tab", async () => {
    // The first tab has nothing to its left: Move left is listed, and inert.
    const root = rootIn();
    await mountTabbed(root, server);
    rightClick(chipOf(root, "one"), 200, 100);

    itemNamed(root, "Move left").click();

    expect(stripLabels(root)).toEqual(["one", "two", "three"]);
  });
});

describe("tab menu: where it opens", () => {
  it("opens at the pointer of a right-click", async () => {
    const root = rootIn();
    await mountTabbed(root, server);

    rightClick(chipOf(root, "one"), 300, 120);

    expect(shown(root)).toBe(true);
    const r = menuOf(root).getBoundingClientRect();
    expect(r.left).toBeCloseTo(300, 0);
    expect(r.top).toBeCloseTo(120, 0);
  });

  it("stays above an on-screen keyboard, flipped over the press point", async () => {
    // A 500px visual viewport: the keyboard covers the rest of the 720px window.
    fakeVisualViewport({ width: 1280, height: 500 });
    const root = rootIn();
    await mountTabbed(root, server);

    rightClick(chipOf(root, "one"), 1270, 480);

    const r = menuOf(root).getBoundingClientRect();
    expect(r.bottom).toBeLessThanOrEqual(480 - 16);
    expect(r.top).toBeGreaterThanOrEqual(8);
    expect(r.right).toBeLessThan(1280 - 7); // 8px in, less a placement rounded to whole pixels
  });

  it("flips above the press point near the bottom of the window", async () => {
    const root = rootIn();
    await mountTabbed(root, server);
    const y = window.innerHeight - 20;

    rightClick(chipOf(root, "one"), 200, y);

    const r = menuOf(root).getBoundingClientRect();
    expect(r.bottom).toBeLessThanOrEqual(y - 16);
    expect(r.top).toBeGreaterThanOrEqual(8);
  });
});

describe("tab menu: a touch long press", () => {
  it("opens, and its own release neither dismisses the menu nor runs an item", async () => {
    // The platform raises contextmenu mid-press and emits the release's click
    // at the press point once the finger lifts, however long it was held.
    const root = rootIn();
    await mountTabbed(root, server);
    const later = skewedClock();
    const chip = chipOf(root, "two");
    const at = centre(chip);

    pointer("pointerdown", chip, at);
    rightClick(chip, at.x, at.y);
    expect(shown(root)).toBe(true);
    later(1000);
    pointer("pointerup", chip, at);
    const under = document.elementFromPoint(at.x, at.y) ?? document.body;
    under.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, clientX: at.x, clientY: at.y }),
    );

    expect(shown(root)).toBe(true);
    expect(stripLabels(root)).toEqual(["one", "two", "three"]);
    expect(root.querySelector(".wt-tab-rename")).toBeNull();
  });

  it("closes on a later tap outside it", async () => {
    const root = rootIn();
    await mountTabbed(root, server);
    const later = skewedClock();
    const chip = chipOf(root, "two");
    const at = centre(chip);
    pointer("pointerdown", chip, at);
    rightClick(chip, at.x, at.y);
    pointer("pointerup", chip, at);
    later(1000);

    tap(document.body);

    expect(shown(root)).toBe(false);
  });
});

describe("tab menu: the keyboard", () => {
  it("moves through the items with the arrow keys and runs the one Enter lands on", async () => {
    // Opening focuses the first item; a disabled item is passed over by focus,
    // not skipped, so two steps from Rename land on Move left.
    const root = rootIn();
    await mountTabbed(root, server);
    textareaOf(root, "left").focus();
    rightClick(chipOf(root, "two"), 200, 100);

    await userEvent.keyboard("{ArrowDown}{ArrowDown}{Enter}");

    await until(() => stripLabels(root)[0] === "two");
    expect(stripLabels(root)).toEqual(["two", "one", "three"]);
    expect(shown(root)).toBe(false);
  });

  it("runs a focused item on Enter", async () => {
    const root = rootIn();
    await mountTabbed(root, server);
    rightClick(chipOf(root, "one"), 200, 100);
    itemNamed(root, "Move right").focus();

    await userEvent.keyboard("{Enter}");

    await until(() => stripLabels(root)[0] === "two");
    expect(stripLabels(root)).toEqual(["two", "one", "three"]);
  });

  it("closes on Escape and gives focus back to what had it", async () => {
    const root = rootIn();
    await mountTabbed(root, server);
    const input = textareaOf(root, "left");
    input.focus();
    rightClick(chipOf(root, "one"), 200, 100);
    expect(shown(root)).toBe(true);

    await userEvent.keyboard("{Escape}");

    expect(shown(root)).toBe(false);
    expect(document.activeElement).toBe(input);
  });
});

describe("tab menu: its semantics", () => {
  it("is a menu of menu items", async () => {
    const root = rootIn();
    await mountTabbed(root, server);

    rightClick(chipOf(root, "one"), 200, 100);

    expect(menuOf(root).getAttribute("role")).toBe("menu");
    expect(items(root).map((b) => b.getAttribute("role"))).toEqual(
      items(root).map(() => "menuitem"),
    );
  });
});
