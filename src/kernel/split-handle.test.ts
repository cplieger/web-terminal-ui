import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from "vitest";
import type * as Engine from "@cplieger/web-terminal-engine";
import { mountTerminal } from "../test-helpers/mount.js";
import { shortenSettle, shortSettled } from "../test-helpers/delays.js";
import { recordingSurfaces, type Surfaces } from "../test-helpers/surfaces.js";
import { createSplitHandle, type SplitHandleShell } from "./split-handle.js";
import type {
  CreateTerminalOptions,
  SplitState,
  TerminalContext,
  TerminalFeature,
  TerminalHandle,
} from "./types.js";

const fake = await vi.hoisted(async () => {
  const { createEngineFake } = await import("../test-helpers/fake-engine.js");
  return createEngineFake();
});

vi.mock("@cplieger/web-terminal-engine", async (importActual) => {
  const actual = await importActual<typeof Engine>();
  fake.bindActual(actual);
  return { ...actual, createTerminalEngine: fake.createTerminalEngine };
});

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
/** Two frames: a ResizeObserver delivers after layout, between them. */
const settle = (): Promise<void> =>
  new Promise((r) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => setTimeout(r, 0));
    });
  });
/** One animation frame: the splitter shows a drag's position once per frame. */
const frame = (win: Window = window): Promise<void> =>
  new Promise((r) => {
    win.requestAnimationFrame(() => {
      r();
    });
  });

let surfaces: Surfaces;
beforeEach(() => {
  fake.reset();
  document.body.replaceChildren();
  surfaces = recordingSurfaces();
});
afterEach(() => {
  vi.useRealTimers();
});

/** A root with real geometry; unstyled it would measure 0 by 0. */
function rootIn(width = 1000, height = 600): HTMLElement {
  const root = document.createElement("div");
  root.style.width = `${String(width)}px`;
  root.style.height = `${String(height)}px`;
  document.body.appendChild(root);
  return root;
}

/** The registration `split: true` requires; it shows nothing itself. */
function layoutOwner(): TerminalFeature<void> {
  return {
    name: "owner",
    scope: "shell",
    paneLayoutOwner: {
      resolveInitialLayout: () => Promise.resolve(false),
      shownIn: () => null,
      showIn: () => false,
    },
    setup() {
      return { api: undefined, teardown: () => undefined };
    },
  };
}

interface Mounted {
  readonly root: HTMLElement;
  readonly term: TerminalHandle;
  readonly ctx: TerminalContext;
  readonly split: NonNullable<TerminalHandle["split"]>;
  readonly handle: HTMLElement;
}

/** A split terminal carrying a shell-scoped probe that captures its context;
 *  `panes` builds the pane features fresh per invocation. */
async function mountSplit(
  root: HTMLElement,
  extra: Partial<CreateTerminalOptions> = {},
  panes: () => readonly TerminalFeature<unknown>[] = () => [],
): Promise<Mounted> {
  let ctxRef: TerminalContext | undefined;
  const probe: TerminalFeature<void> = {
    name: "shell-probe",
    scope: "shell",
    setup(ctx) {
      ctxRef = ctx;
      return { api: undefined, teardown: () => undefined };
    },
  };
  const term = await mountTerminal(root, {
    split: true,
    features: () => [layoutOwner(), probe, ...panes()],
    ...surfaces.options,
    ...extra,
  });
  await tick();
  if (!ctxRef) {
    throw new Error("the probe feature never ran");
  }
  if (!term.split) {
    throw new Error("the handle carries no split controller");
  }
  const handle = root.querySelector<HTMLElement>(":scope > .wt-split-handle");
  if (!handle) {
    throw new Error("the shell built no handle");
  }
  return { root, term, ctx: ctxRef, split: term.split, handle };
}

/** Two shown panes, `a` on the left and `b` on the right, the left selected,
 *  fonts and viewports settled, and the resize spy cleared. Every settle from
 *  here on runs at the real length. */
async function openWithTwoTabs(width = 1000): Promise<Mounted> {
  const restoreSettle = await shortenSettle();
  const mounted = await mountSplit(rootIn(width));
  mounted.ctx.notifySwitch({ id: "a" });
  mounted.split.open();
  mounted.ctx.notifySwitch({ id: "b" });
  mounted.ctx.shell.select("left");
  await shortSettled();
  restoreSettle();
  clearResizes();
  return mounted;
}

/** Resize sends per pane since the last clear, [left, right]: engine 0 is the
 *  primary on the left, engine 1 the pane the open built on the right. A "pair"
 *  is one send on each. */
const resizes = (): [number, number] => [
  fake.engines[0]?.connection.sendResize.mock.calls.length ?? 0,
  fake.engines[1]?.connection.sendResize.mock.calls.length ?? 0,
];
const clearResizes = (): void => {
  for (const e of fake.engines) {
    e.connection.sendResize.mockClear();
  }
};

const paneRoots = (root: HTMLElement): HTMLElement[] =>
  Array.from(root.querySelectorAll<HTMLElement>(":scope > .wt-split-pane"));
const gridChildren = (root: HTMLElement): Element[] =>
  Array.from(root.children).filter((el) => el.matches(".wt-split-pane, .wt-split-handle"));
const ratioVar = (root: HTMLElement): string => root.style.getPropertyValue("--wt-split-ratio");
const textarea = (pane: HTMLElement | undefined): Element | null | undefined =>
  pane?.querySelector(".term-input");
/** The pane the splitter marks the handle as a release would close, if any. */
const collapsing = (handle: HTMLElement): string | null =>
  handle.getAttribute("data-cp-collapsing");
const dragging = (handle: HTMLElement): boolean => handle.hasAttribute("data-cp-dragging");

/** A `document.fonts` whose initial load stays pending until `settle()`. `fonts`
 *  is an accessor on Document.prototype, so the restore puts back the descriptor
 *  that was there rather than deleting the platform's own. */
function shadowPendingFonts(): { settle(): void; restore(): void } {
  const saved = Object.getOwnPropertyDescriptor(document, "fonts");
  let settle = (): void => undefined;
  const pending = new Promise<FontFace[]>((resolve) => {
    settle = () => {
      resolve([]);
    };
  });
  Object.defineProperty(document, "fonts", {
    value: { load: () => pending, ready: pending.then(() => undefined) },
    configurable: true,
    writable: true,
  });
  return {
    settle,
    restore() {
      if (saved) {
        Object.defineProperty(document, "fonts", saved);
      } else {
        Reflect.deleteProperty(document, "fonts");
      }
    },
  };
}

const POINTER = 7;
function press(handle: HTMLElement, x: number, init: PointerEventInit = {}): PointerEvent {
  const ev = new PointerEvent("pointerdown", {
    pointerId: POINTER,
    clientX: x,
    clientY: 100,
    bubbles: true,
    cancelable: true,
    isPrimary: true,
    buttons: 1,
    ...init,
  });
  handle.dispatchEvent(ev);
  return ev;
}
/** A move with the main button held; the panes show it on the next frame. */
function moveTo(x: number, init: PointerEventInit = {}): void {
  window.dispatchEvent(
    new PointerEvent("pointermove", {
      pointerId: POINTER,
      clientX: x,
      clientY: 100,
      bubbles: true,
      buttons: 1,
      ...init,
    }),
  );
}
/** A move, and the frame that shows it. */
async function dragTo(x: number): Promise<void> {
  moveTo(x);
  await frame();
}
function release(x: number, type: "pointerup" | "pointercancel" = "pointerup"): void {
  window.dispatchEvent(
    new PointerEvent(type, { pointerId: POINTER, clientX: x, clientY: 100, bubbles: true }),
  );
}
function key(
  handle: HTMLElement,
  type: "keydown" | "keyup",
  name: string,
  init: KeyboardEventInit = {},
): KeyboardEvent {
  const ev = new KeyboardEvent(type, { key: name, bubbles: true, cancelable: true, ...init });
  handle.dispatchEvent(ev);
  return ev;
}
/** A press and its release. */
function tap(handle: HTMLElement, name: string): void {
  key(handle, "keydown", name);
  key(handle, "keyup", name);
}

describe("the separator", () => {
  it("is a focusable vertical separator valued in px of the left pane, from 0 (closed) to its maximum, and spoken as a whole percent", async () => {
    const { root, ctx, split, handle } = await mountSplit(rootIn(1000));
    expect(handle.getAttribute("role")).toBe("separator");
    expect(handle.getAttribute("aria-orientation")).toBe("vertical");
    expect(handle.getAttribute("aria-label")).toBe("Left terminal");
    expect(handle.getAttribute("tabindex")).toBe("0");

    ctx.notifySwitch({ id: "a" });
    split.open();

    // 1000 px less the 10 px gutter is 990; the right pane keeps its 360 px.
    expect(handle.getAttribute("aria-valuenow")).toBe("495");
    expect(handle.getAttribute("aria-valuemin")).toBe("0");
    expect(handle.getAttribute("aria-valuemax")).toBe("630");
    expect(handle.getAttribute("aria-valuetext")).toBe("50");
    expect(handle.dataset["faces"]).toBe("left");
    split.setRatio(0.4, true);
    expect(handle.getAttribute("aria-valuenow")).toBe("396");
    expect(handle.getAttribute("aria-valuetext")).toBe("40");
    expect(ratioVar(root)).toBe("0.4");
  });

  it("names the pane root on the left in aria-controls at the open, after the right pane survives a close, and at the next open", async () => {
    const { root, ctx, split, handle } = await mountSplit(rootIn(1000));
    ctx.notifySwitch({ id: "a" });
    const first = paneRoots(root)[0];
    split.open();
    const second = paneRoots(root)[1];
    expect(first?.id).not.toBe("");
    expect(second?.id).not.toBe("");
    expect(first?.id).not.toBe(second?.id);
    expect(handle.getAttribute("aria-controls")).toBe(first?.id);

    ctx.notifySwitch({ id: "b" });
    split.close();
    expect(ctx.shell.pane("left")?.root).toBe(second);
    expect(handle.getAttribute("aria-controls")).toBe(second?.id);

    split.open();
    expect(ctx.shell.pane("left")?.root).toBe(second);
    expect(handle.getAttribute("aria-controls")).toBe(second?.id);
  });

  it("sits between the left root and the right root at every open, and after a close the survivor still comes first", async () => {
    const { root, ctx, split, handle } = await mountSplit(rootIn(1000));
    ctx.notifySwitch({ id: "a" });
    const first = paneRoots(root)[0];
    split.open();
    const second = paneRoots(root)[1];

    let grid = gridChildren(root);
    expect(grid).toHaveLength(3);
    expect(grid[0]).toBe(first);
    expect(grid[1]).toBe(handle);
    expect(grid[2]).toBe(second);

    // The right pane survives: it becomes the left root, the handle follows it,
    // and the hidden root is last.
    ctx.notifySwitch({ id: "b" });
    expect(ctx.shell.selected()).toBe("right");
    split.close();
    grid = gridChildren(root);
    expect(grid[0]).toBe(second);
    expect(grid[1]).toBe(handle);
    expect(grid[2]).toBe(first);
    expect(handle.dataset["faces"]).toBe("left");

    split.open();
    grid = gridChildren(root);
    expect(grid[0]).toBe(second);
    expect(grid[1]).toBe(handle);
    expect(grid[2]).toBe(first);
    expect(ctx.shell.pane("left")?.session.id).toBe("b");
  });

  it("faces the selected pane, and focusing it selects nothing and announces nothing", async () => {
    const { ctx, split, handle } = await mountSplit(rootIn(1000));
    ctx.notifySwitch({ id: "a" });
    split.open();
    ctx.notifySwitch({ id: "b" });
    expect(handle.dataset["faces"]).toBe("right");
    ctx.shell.select("left");
    expect(handle.dataset["faces"]).toBe("left");
    ctx.shell.select("right");
    expect(surfaces.lastSpoken()).toBe("Right terminal selected");
    const spokenBefore = surfaces.spoken.length;

    handle.focus();

    expect(document.activeElement).toBe(handle);
    expect(ctx.shell.selected()).toBe("right");
    expect(handle.dataset["faces"]).toBe("right");
    expect(surfaces.spoken).toHaveLength(spokenBefore);
  });

  it("rewrites the bounds on a resize and clamps the value with the var", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);
    split.setRatio(0.4, true);

    root.style.width = "800px";
    await settle();

    expect(handle.getAttribute("aria-valuemin")).toBe("0");
    expect(handle.getAttribute("aria-valuemax")).toBe("430");
    expect(handle.getAttribute("aria-valuenow")).toBe("360");
    expect(handle.getAttribute("aria-valuetext")).toBe("46");
    expect(ratioVar(root)).toBe(String(360 / 790));
    expect(split.state().committedRatio).toBe(0.4);

    root.style.width = "730px";
    await settle();
    expect(handle.getAttribute("aria-valuemax")).toBe("360");
    expect(handle.getAttribute("aria-valuenow")).toBe("360");
    expect(handle.getAttribute("aria-valuetext")).toBe("50");
  });
});

describe("the drag", () => {
  it("a press without a move, or a move under 8 px, sends and commits nothing; 8 px starts the drag", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);

    const down = press(handle, 500);
    expect(down.defaultPrevented).toBe(true);
    expect(dragging(handle)).toBe(false);
    release(500);
    expect(ratioVar(root)).toBe("0.5");
    expect(resizes()).toEqual([0, 0]);
    expect(split.state().committedRatio).toBe(0.5);

    press(handle, 500);
    await dragTo(507);
    expect(dragging(handle)).toBe(false);
    expect(ratioVar(root)).toBe("0.5");
    release(507);
    expect(resizes()).toEqual([0, 0]);
    expect(split.state().committedRatio).toBe(0.5);

    press(handle, 500);
    moveTo(508);
    expect(dragging(handle)).toBe(true);
    await frame();
    expect(ratioVar(root)).toBe(String(503 / 990));
    // One pair: both panes, at once.
    expect(resizes()).toEqual([1, 1]);
    release(508);
    expect(dragging(handle)).toBe(false);
    expect(resizes()).toEqual([2, 2]);
    expect(split.state().committedRatio).toBe(503 / 990);
    expect(handle.getAttribute("aria-valuenow")).toBe("503");
    expect(handle.getAttribute("aria-valuetext")).toBe("51");
  });

  it("the panes follow every frame while the shells are resized at most once per 100 ms, and once more on release", async () => {
    const { root, handle } = await openWithTwoTabs(1000);
    vi.useFakeTimers();

    press(handle, 500);
    const values = new Set<string>();
    for (let i = 0; i < 30; i++) {
      moveTo(508 + i * 4);
      vi.advanceTimersToNextFrame();
      values.add(ratioVar(root));
    }

    expect(values.size).toBe(30);
    // A frame every 16 ms for 480 ms: the first frame, then 100, 200, 300 and
    // 400 ms after it, five pairs, with a trailing call due.
    expect(resizes()).toEqual([5, 5]);

    // The release cancels the trailing call and sends its own pair instead.
    release(508 + 29 * 4);
    expect(resizes()).toEqual([6, 6]);
    vi.advanceTimersByTime(500);
    expect(resizes()).toEqual([6, 6]);
  });

  it("throttles the resize on the frame's clock and timers when the shell is mounted in another document", async () => {
    const iframe = document.createElement("iframe");
    iframe.style.width = "1000px";
    iframe.style.height = "600px";
    document.body.appendChild(iframe);
    const inner = iframe.contentDocument;
    const innerWin = iframe.contentWindow as (Window & typeof globalThis) | null;
    if (!inner || !innerWin) {
      throw new Error("no frame document");
    }
    const frameRoot = inner.createElement("div");
    frameRoot.style.width = "1000px";
    frameRoot.style.height = "600px";
    inner.body.appendChild(frameRoot);
    const restoreSettle = await shortenSettle();
    const mounted = await mountSplit(frameRoot);
    mounted.ctx.notifySwitch({ id: "a" });
    mounted.split.open();
    mounted.ctx.notifySwitch({ id: "b" });
    mounted.ctx.shell.select("left");
    await shortSettled();
    restoreSettle();
    clearResizes();

    let frameNow = 50_000;
    const frameClock = vi.spyOn(innerWin.Date, "now").mockImplementation(() => frameNow);
    const frameTimeouts = vi.spyOn(innerWin, "setTimeout");
    const moveInFrame = async (x: number): Promise<void> => {
      innerWin.dispatchEvent(
        new innerWin.PointerEvent("pointermove", {
          pointerId: POINTER,
          clientX: x,
          clientY: 100,
          bubbles: true,
          buttons: 1,
        }),
      );
      await frame(innerWin);
    };
    vi.useFakeTimers();
    try {
      mounted.handle.dispatchEvent(
        new innerWin.PointerEvent("pointerdown", {
          pointerId: POINTER,
          clientX: 500,
          clientY: 100,
          bubbles: true,
          cancelable: true,
          isPrimary: true,
          buttons: 1,
        }),
      );
      await moveInFrame(510);
      expect(resizes()).toEqual([1, 1]);
      // A second move inside the interval: the trailing call is the frame's timer,
      // and the importing page's clock holds nothing.
      await moveInFrame(514);
      expect(frameTimeouts.mock.calls.map((c) => c[1])).toEqual([100]);
      expect(vi.getTimerCount()).toBe(0);
      // The interval passes in the frame while the page's clock stands still: the
      // next move sends at once.
      frameNow += 100;
      await moveInFrame(518);
      expect(resizes()).toEqual([2, 2]);
    } finally {
      vi.useRealTimers();
      frameClock.mockRestore();
      frameTimeouts.mockRestore();
      mounted.term.destroy();
      iframe.remove();
    }
  });

  it("a pointer past the row's edge pins the divider at the edge", async () => {
    const { root, ctx, split, handle } = await openWithTwoTabs(1000);

    press(handle, 500);
    await dragTo(5000);
    expect(ratioVar(root)).toBe("1");
    expect(collapsing(handle)).toBe("secondary");
    expect(handle.getAttribute("aria-valuenow")).toBe("990");
    expect(handle.getAttribute("aria-valuemax")).toBe("990");
    await dragTo(-5000);
    expect(ratioVar(root)).toBe("0");
    expect(collapsing(handle)).toBe("primary");
    expect(handle.getAttribute("aria-valuenow")).toBe("0");
    release(-5000);

    expect(split.isOpen()).toBe(false);
    expect(ctx.shell.pane("left")?.session.id).toBe("b");
  });

  it("sends nothing while the fonts are still loading, and sends once they have", async () => {
    const restoreFonts = shadowPendingFonts();
    try {
      const { handle } = await openWithTwoTabs(1000);

      press(handle, 500);
      await dragTo(450);
      release(450);
      expect(resizes()).toEqual([0, 0]);

      restoreFonts.settle();
      // The fonts land, and the throttle interval since the silent release passes.
      await new Promise((r) => setTimeout(r, 110));
      press(handle, 450);
      await dragTo(400);
      expect(resizes()).toEqual([1, 1]);
    } finally {
      restoreFonts.restore();
    }
  });

  it("resizes the shells mid-drag although the pane boxes are still changing under the pointer", async () => {
    const { handle } = await openWithTwoTabs(1000);

    press(handle, 500);
    await dragTo(450);
    expect(resizes()).toEqual([1, 1]);
    // A frame later the panes' own ResizeObservers have seen the first move and
    // their viewport controllers are mid-transition for 350 ms.
    await settle();
    await new Promise((r) => setTimeout(r, 110));
    await dragTo(420);

    expect(resizes()).toEqual([2, 2]);
  });

  it("a press with another button starts no drag", async () => {
    const { root, handle } = await openWithTwoTabs(1000);

    const down = press(handle, 500, { button: 2, buttons: 2 });
    moveTo(401, { buttons: 2 });
    await frame();

    expect(down.defaultPrevented).toBe(false);
    expect(dragging(handle)).toBe(false);
    expect(ratioVar(root)).toBe("0.5");
  });

  it("a press by a pointer that is not the primary one starts no drag", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);

    const down = press(handle, 500, { isPrimary: false });
    await dragTo(401);
    release(401);

    expect(down.defaultPrevented).toBe(false);
    expect(dragging(handle)).toBe(false);
    expect(ratioVar(root)).toBe("0.5");
    expect(split.state().committedRatio).toBe(0.5);
  });

  it("a drag that never dips commits the released share", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);
    const changes = vi.fn<(state: SplitState) => void>();
    split.onChange(changes);

    press(handle, 500);
    await dragTo(401);
    expect(ratioVar(root)).toBe("0.4");
    expect(split.state()).toMatchObject({ ratio: 0.4, committedRatio: 0.5 });
    release(401);

    expect(split.state()).toMatchObject({ ratio: 0.4, committedRatio: 0.4 });
    expect(ratioVar(root)).toBe("0.4");
    expect(handle.getAttribute("aria-valuenow")).toBe("396");
    expect(handle.getAttribute("aria-valuetext")).toBe("40");
    expect(changes.mock.calls.at(-1)?.[0].committedRatio).toBe(0.4);
    expect(resizes()).toEqual([2, 2]);
  });

  it("a release with no frame shown since the last move commits where that move put the divider", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);

    press(handle, 500);
    moveTo(401);
    release(401);

    expect(split.state()).toMatchObject({ ratio: 0.4, committedRatio: 0.4 });
    expect(ratioVar(root)).toBe("0.4");
  });

  it("a drag released after the row shrank commits the share measured against the row's new width", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);
    split.setRatio(0.4, true);
    root.style.width = "800px";
    await settle();
    expect(split.state()).toMatchObject({ ratio: 360 / 790, committedRatio: 0.4 });

    press(handle, 365);
    await dragTo(405);
    release(405);
    expect(split.state()).toMatchObject({ ratio: 400 / 790, committedRatio: 400 / 790 });
    expect(ratioVar(root)).toBe(String(400 / 790));
    expect(handle.getAttribute("aria-valuenow")).toBe("400");
    expect(handle.getAttribute("aria-valuetext")).toBe("51");
  });

  it("holds the left pane at exactly 360 px for 120 px of travel past the minimum, unmarked, and follows the pointer again from 121 px", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);
    // The press at 500 grips the divider at 495, so the pointer at x puts the
    // left pane's edge at x - 5: the 360 px line is x = 365.
    press(handle, 500);

    await dragTo(365);
    expect(ratioVar(root)).toBe(String(360 / 990));
    await dragTo(364);
    expect(ratioVar(root)).toBe(String(360 / 990));
    await dragTo(246);
    expect(ratioVar(root)).toBe(String(360 / 990));
    expect(collapsing(handle)).toBeNull();
    await dragTo(245);
    expect(ratioVar(root)).toBe(String(360 / 990));
    expect(collapsing(handle)).toBeNull();

    await dragTo(244);
    expect(ratioVar(root)).toBe(String(239 / 990));
    expect(collapsing(handle)).toBe("primary");
    expect(split.isOpen()).toBe(true);
  });

  it("holds the right pane at 360 px through the same zone", async () => {
    const { root, handle } = await openWithTwoTabs(1000);
    // The right pane is 990 - (x - 5) wide: 360 px at x = 635, 240 px at x = 755.
    press(handle, 500);

    await dragTo(700);
    expect(ratioVar(root)).toBe(String(630 / 990));
    await dragTo(755);
    expect(ratioVar(root)).toBe(String(630 / 990));
    expect(collapsing(handle)).toBeNull();

    await dragTo(756);
    expect(ratioVar(root)).toBe(String(751 / 990));
    expect(collapsing(handle)).toBe("secondary");
  });

  it("a release inside the grace zone sets the pane to exactly 360 px", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);

    press(handle, 500);
    await dragTo(300);
    release(300);

    expect(split.isOpen()).toBe(true);
    expect(split.state()).toMatchObject({ ratio: 360 / 990, committedRatio: 360 / 990 });
    expect(ratioVar(root)).toBe(String(360 / 990));
    expect(handle.getAttribute("aria-valuenow")).toBe("360");
  });

  it("a release inside the grace zone after a trip past it still sets 360 px", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);

    press(handle, 500);
    await dragTo(150);
    expect(collapsing(handle)).toBe("primary");
    await dragTo(300);
    expect(collapsing(handle)).toBeNull();
    release(300);

    expect(split.isOpen()).toBe(true);
    expect(split.state()).toMatchObject({ ratio: 360 / 990, committedRatio: 360 / 990 });
    expect(ratioVar(root)).toBe(String(360 / 990));
  });

  it("a drag that only entered the grace zone commits where it is released above the minimum", async () => {
    const { split, handle } = await openWithTwoTabs(1000);

    press(handle, 500);
    await dragTo(300);
    await dragTo(455);
    release(455);

    expect(split.state()).toMatchObject({ ratio: 450 / 990, committedRatio: 450 / 990 });
  });

  it("marks the left pane past the grace zone and closes it on release, the right pane filling the view", async () => {
    const { root, ctx, split, handle } = await openWithTwoTabs(1000);
    const [, right] = paneRoots(root);

    press(handle, 500);
    await dragTo(244);
    expect(ratioVar(root)).toBe(String(239 / 990));
    expect(collapsing(handle)).toBe("primary");
    expect(split.isOpen()).toBe(true);

    release(244);

    expect(split.isOpen()).toBe(false);
    expect(dragging(handle)).toBe(false);
    expect(collapsing(handle)).toBeNull();
    // The squeezed pane closed although it was the selected one.
    expect(ctx.shell.pane("left")?.root).toBe(right);
    expect(ctx.shell.pane("left")?.session.id).toBe("b");
    expect(ctx.shell.pane("right")?.state()).toBe("hidden");
    expect(ratioVar(root)).toBe("0.5");
  });

  it("marks the right pane past the grace zone and closes that side", async () => {
    const { ctx, split, handle } = await openWithTwoTabs(1000);

    press(handle, 500);
    await dragTo(756);
    expect(collapsing(handle)).toBe("secondary");
    release(756);

    expect(split.isOpen()).toBe(false);
    expect(collapsing(handle)).toBeNull();
    expect(ctx.shell.pane("left")?.session.id).toBe("a");
    expect(ctx.shell.pane("right")?.state()).toBe("hidden");
  });

  it("a trip past the grace zone that comes back above the minimum snaps the divider to where it was and commits nothing", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);
    split.setRatio(0.4, true);
    const changes = vi.fn<(state: SplitState) => void>();
    split.onChange(changes);

    // The divider starts at 396, so the pointer at x puts it at x - 104.
    press(handle, 500);
    await dragTo(343);
    expect(collapsing(handle)).toBe("primary");
    await dragTo(554);
    expect(ratioVar(root)).toBe(String(450 / 990));
    expect(collapsing(handle)).toBeNull();
    release(554);

    expect(split.isOpen()).toBe(true);
    expect(ratioVar(root)).toBe("0.4");
    expect(split.state()).toMatchObject({ ratio: 0.4, committedRatio: 0.4 });
    expect(handle.getAttribute("aria-valuenow")).toBe("396");
    expect(changes.mock.calls.every(([state]) => state.committedRatio === 0.4)).toBe(true);
  });

  it("a snap back on a narrowed row keeps the share the person chose, not the clamped one", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);
    split.setRatio(0.4, true);
    root.style.width = "800px";
    await settle();

    press(handle, 365);
    await dragTo(200);
    expect(collapsing(handle)).toBe("primary");
    await dragTo(405);
    release(405);

    expect(split.state()).toMatchObject({ ratio: 360 / 790, committedRatio: 0.4 });
  });

  it("a release past the grace zone whose close the split refuses (the survivor has failed) snaps the divider back and closes nothing", async () => {
    let setups = 0;
    const boom = (): TerminalFeature<void> => ({
      name: "boom",
      setup() {
        setups += 1;
        if (setups === 2) {
          throw new Error("second pane only");
        }
        return { api: undefined, teardown: () => undefined };
      },
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const restoreSettle = await shortenSettle();
    const { root, ctx, split, handle } = await mountSplit(
      rootIn(1000),
      { onFatalError: () => true },
      () => [boom()],
    );
    ctx.notifySwitch({ id: "a" });
    split.open();
    await tick();
    expect(ctx.shell.pane("right")?.state()).toBe("failed");
    await shortSettled();
    restoreSettle();
    clearResizes();

    press(handle, 500);
    await dragTo(244);
    expect(ratioVar(root)).toBe(String(239 / 990));
    expect(collapsing(handle)).toBe("primary");
    release(244);

    expect(split.isOpen()).toBe(true);
    expect(ctx.shell.pane("left")?.session.id).toBe("a");
    expect(ctx.shell.pane("left")?.state()).toBe("shown");
    expect(dragging(handle)).toBe(false);
    expect(collapsing(handle)).toBeNull();
    expect(ratioVar(root)).toBe("0.5");
    expect(split.state()).toMatchObject({ ratio: 0.5, committedRatio: 0.5 });
    expect(handle.getAttribute("aria-valuenow")).toBe("495");
    // The healthy pane was resized on the move and once more on the release;
    // the failed pane's engine is gone and receives nothing.
    expect(resizes()).toEqual([2, 0]);
  });

  it("pointercancel puts the divider back where the press found it and commits nothing", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);

    press(handle, 500);
    await dragTo(401);
    expect(ratioVar(root)).toBe("0.4");
    release(401, "pointercancel");

    expect(dragging(handle)).toBe(false);
    expect(split.state()).toMatchObject({ ratio: 0.5, committedRatio: 0.5 });
    expect(ratioVar(root)).toBe("0.5");
    // The gesture is over: a stray move changes nothing.
    await dragTo(305);
    expect(ratioVar(root)).toBe("0.5");
  });

  it("a cancelled drag on a narrowed row leaves no share behind for the widened row to show", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);
    split.setRatio(0.4, true);
    root.style.width = "800px";
    await settle();

    press(handle, 365);
    await dragTo(405);
    release(405, "pointercancel");
    root.style.width = "1000px";
    await settle();

    expect(split.state()).toMatchObject({ ratio: 0.4, committedRatio: 0.4 });
    expect(ratioVar(root)).toBe("0.4");
  });

  it("a cancel after the row resized mid-drag puts back the share the press found, and the next resize shows it", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);
    const changes = vi.fn<(state: SplitState) => void>();
    split.onChange(changes);

    press(handle, 500);
    await dragTo(450);
    root.style.width = "1200px";
    await settle();
    release(450, "pointercancel");

    expect(split.state()).toMatchObject({ ratio: 0.5, committedRatio: 0.5 });
    expect(ratioVar(root)).toBe("0.5");
    root.style.width = "1100px";
    await settle();
    expect(ratioVar(root)).toBe("0.5");
    expect(changes.mock.calls.every(([state]) => state.committedRatio === 0.5)).toBe(true);
  });

  it("a trip past the grace zone and back after the row resized mid-drag keeps the committed share", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);
    split.setRatio(0.4, true);
    const changes = vi.fn<(state: SplitState) => void>();
    split.onChange(changes);

    press(handle, 500);
    await dragTo(343);
    expect(collapsing(handle)).toBe("primary");
    root.style.width = "1200px";
    await settle();
    await dragTo(554);
    release(554);

    expect(split.isOpen()).toBe(true);
    expect(split.state()).toMatchObject({ ratio: 0.4, committedRatio: 0.4 });
    expect(ratioVar(root)).toBe("0.4");
    expect(changes.mock.calls.every(([state]) => state.committedRatio === 0.4)).toBe(true);
  });

  it("a drag frame after the row resized mid-drag writes the row's new range, which the release keeps", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);

    press(handle, 500);
    root.style.width = "800px";
    await settle();
    await dragTo(420);
    await settle();

    expect(handle.getAttribute("aria-valuenow")).toBe("415");
    expect(handle.getAttribute("aria-valuemin")).toBe("0");
    expect(handle.getAttribute("aria-valuemax")).toBe("430");
    release(420);
    expect(split.state().committedRatio).toBe(415 / 790);
    expect(handle.getAttribute("aria-valuemin")).toBe("0");
    expect(handle.getAttribute("aria-valuemax")).toBe("430");
  });

  it.each([["pointerup"], ["pointercancel"]] as const)(
    "a second pointer pressed and ended by %s mid-drag leaves the first's cancel after a resize to put back the share the press found",
    async (type) => {
      const { root, split, handle } = await openWithTwoTabs(1000);
      press(handle, 500);
      await dragTo(450);

      press(handle, 600, { pointerId: POINTER + 1 });
      window.dispatchEvent(new PointerEvent(type, { pointerId: POINTER + 1, bubbles: true }));
      root.style.width = "1200px";
      await settle();
      release(450, "pointercancel");

      expect(split.state()).toMatchObject({ ratio: 0.5, committedRatio: 0.5 });
    },
  );

  it("a drag frame back at the press x after the row resized mid-drag shows the pointer's place, and a release there commits it", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);

    press(handle, 500);
    await dragTo(450);
    root.style.width = "1200px";
    await settle();
    await dragTo(500);

    expect(ratioVar(root)).toBe(String(495 / 1190));
    release(500);
    expect(split.state().committedRatio).toBe(495 / 1190);
    expect(ratioVar(root)).toBe(String(495 / 1190));
  });

  it.each([
    [
      "a cancel",
      (handle: HTMLElement): void => {
        release(500, "pointercancel");
        expect(dragging(handle)).toBe(false);
      },
    ],
    [
      "a move with no button down",
      (handle: HTMLElement): void => {
        moveTo(500, { buttons: 0 });
        expect(dragging(handle)).toBe(false);
      },
    ],
    [
      "a new press by the dragging pointer",
      (handle: HTMLElement): void => {
        press(handle, 500);
      },
    ],
  ] as const)(
    "%s ending a drag back at the press x after the row resized mid-drag puts back the committed share",
    async (_, end) => {
      const { root, split, handle } = await openWithTwoTabs(1000);
      const changes = vi.fn<(state: SplitState) => void>();
      split.onChange(changes);

      press(handle, 500);
      await dragTo(450);
      root.style.width = "1200px";
      await settle();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      await dragTo(500);
      expect(ratioVar(root)).toBe(String(495 / 1190));
      vi.advanceTimersByTime(200);
      clearResizes();
      end(handle);

      expect(split.state()).toMatchObject({ ratio: 0.5, committedRatio: 0.5 });
      expect(ratioVar(root)).toBe("0.5");
      expect(changes.mock.calls.every(([state]) => state.committedRatio === 0.5)).toBe(true);
      expect(resizes()).toEqual([1, 1]);
    },
  );

  it("a new press by the dragging pointer after the row resized mid-drag starts the next drag from the divider shown", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);

    press(handle, 500);
    await dragTo(450);
    root.style.width = "1200px";
    await settle();
    await dragTo(500);
    press(handle, 500);
    expect(split.state().ratio).toBe(0.5);
    await dragTo(520);

    expect(ratioVar(root)).toBe(String((595 + 20) / 1190));
    release(520);
    expect(split.state().committedRatio).toBe((595 + 20) / 1190);
  });

  it("a new press by the dragging pointer after the row resized mid-drag, then a trip past the grace zone and back, keeps the committed share", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);

    press(handle, 500);
    await dragTo(450);
    root.style.width = "1200px";
    await settle();
    await dragTo(500);
    press(handle, 500);
    await dragTo(100);
    await dragTo(520);
    release(520);

    expect(split.state()).toMatchObject({ ratio: 0.5, committedRatio: 0.5 });
  });

  it("a press cancelled on a narrowed row, where the committed share is clamped, changes nothing", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);
    split.setRatio(0.4, true);
    root.style.width = "800px";
    await settle();
    const changes = vi.fn<(state: SplitState) => void>();
    split.onChange(changes);

    press(handle, 365);
    release(365, "pointercancel");

    expect(changes).not.toHaveBeenCalled();
    expect(split.state().committedRatio).toBe(0.4);
  });

  it("a drag away and back to the press x, released there, keeps the committed share exactly", async () => {
    const { split, handle } = await openWithTwoTabs(1000);
    // 0.441 of 990 px, divided by 990 again, is not 0.441 in floating point.
    split.setRatio(0.441, true);
    const changes = vi.fn<(state: SplitState) => void>();
    split.onChange(changes);

    press(handle, 500);
    await dragTo(550);
    await dragTo(500);
    expect(split.state().ratio).toBe(0.441);
    release(500);

    expect(split.state()).toMatchObject({ ratio: 0.441, committedRatio: 0.441 });
    expect(changes.mock.calls.every(([state]) => state.committedRatio === 0.441)).toBe(true);
  });

  it.each([
    ["a non-primary pointer on the handle", "handle", { pointerId: POINTER + 1, isPrimary: false }],
    ["another button on the handle", "handle", { pointerId: POINTER + 1, button: 2, buttons: 2 }],
    ["a pointer on a pane", "pane", { pointerId: POINTER + 1 }],
  ] as const)(
    "a press by %s, held, leaves the next drag's cancel after a resize to put back that drag's own share",
    async (_, on, init) => {
      const { root, split, handle } = await openWithTwoTabs(1000);
      const target = on === "handle" ? handle : paneRoots(root)[0];
      if (target === undefined) {
        throw new Error("the split has no left pane");
      }
      press(target, 300, init);
      split.setRatio(0.4, true);

      press(handle, 500);
      await dragTo(450);
      root.style.width = "1200px";
      await settle();
      release(450, "pointercancel");

      expect(split.state()).toMatchObject({ ratio: 0.4, committedRatio: 0.4 });
    },
  );

  it("a move with no button down ends the drag a lost release left running, and puts the divider back", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);

    press(handle, 500);
    await dragTo(401);
    moveTo(380, { buttons: 0 });

    expect(dragging(handle)).toBe(false);
    expect(split.state()).toMatchObject({ ratio: 0.5, committedRatio: 0.5 });
    await dragTo(300);
    release(300);
    expect(ratioVar(root)).toBe("0.5");
    expect(split.state().committedRatio).toBe(0.5);
  });

  it("a new press by the dragging pointer ends the drag a lost release left running, and starts its own", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);

    press(handle, 500);
    await dragTo(401);
    press(handle, 401);
    expect(split.state()).toMatchObject({ ratio: 0.5, committedRatio: 0.5 });

    await dragTo(451);
    release(451);
    expect(ratioVar(root)).toBe(String(545 / 990));
    expect(split.state().committedRatio).toBe(545 / 990);
  });

  it("a split closed under the pointer ends the drag: no mark, no resize, and the release decides nothing", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);
    press(handle, 500);
    await dragTo(200);
    const [left] = paneRoots(root);
    expect(collapsing(handle)).toBe("primary");

    split.close();
    clearResizes();

    expect(dragging(handle)).toBe(false);
    expect(collapsing(handle)).toBeNull();
    await dragTo(200);
    expect(collapsing(handle)).toBeNull();
    expect(resizes()).toEqual([0, 0]);
    release(200);
    expect(resizes()).toEqual([0, 0]);
    expect(split.isOpen()).toBe(false);
    expect(root.querySelector(":scope > .wt-split-pane:not(.wt-pane-hidden)")).toBe(left);
  });

  it("a split collapsed under the pointer ends the drag, and the widened row shows the committed share", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);
    press(handle, 500);
    await dragTo(450);
    expect(dragging(handle)).toBe(true);

    root.style.width = "720px";
    await settle();
    expect(split.state().collapsed).toBe(true);
    expect(dragging(handle)).toBe(false);
    clearResizes();
    await dragTo(300);
    release(300);
    expect(resizes()).toEqual([0, 0]);
    expect(split.state().committedRatio).toBe(0.5);

    root.style.width = "1000px";
    await settle();
    expect(split.state().collapsed).toBe(false);
    expect(ratioVar(root)).toBe("0.5");
  });

  it("a split closed under the pointer drops a resize the drag still had due", async () => {
    const { split, handle } = await openWithTwoTabs(1000);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    press(handle, 500);
    await dragTo(450);
    await dragTo(440);
    expect(resizes()).toEqual([1, 1]);

    split.close();
    clearResizes();
    vi.advanceTimersByTime(200);

    expect(resizes()).toEqual([0, 0]);
  });

  it("a trailing resize already overdue when the next move arrives is replaced by that move's own", async () => {
    const { handle } = await openWithTwoTabs(1000);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    press(handle, 500);
    await dragTo(510);
    await dragTo(520);
    expect(resizes()).toEqual([1, 1]);

    // The clock passes the trailing call's due time before its timer has run.
    vi.setSystemTime(Date.now() + 150);
    await dragTo(530);
    expect(resizes()).toEqual([2, 2]);
    vi.advanceTimersByTime(200);

    expect(resizes()).toEqual([2, 2]);
  });

  it("a release that closes a pane resizes only the pane left filling the view", async () => {
    const { split, handle } = await openWithTwoTabs(1000);
    press(handle, 500);
    await dragTo(244);
    expect(resizes()).toEqual([1, 1]);

    release(244);

    expect(split.isOpen()).toBe(false);
    expect(resizes()).toEqual([1, 2]);
  });

  it("a drag brought back within 8 px of where it started follows the pointer there", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);
    press(handle, 500);
    await dragTo(450);

    await dragTo(503);

    expect(ratioVar(root)).toBe(String(498 / 990));
    release(503);
    expect(split.state().committedRatio).toBe(498 / 990);
  });

  it("a second pointer pressed on the handle mid-drag leaves the drag with the first", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);
    press(handle, 500);
    await dragTo(450);

    handle.dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerId: POINTER + 1,
        clientX: 600,
        clientY: 100,
        bubbles: true,
        cancelable: true,
        isPrimary: true,
        buttons: 1,
      }),
    );
    await dragTo(420);

    expect(ratioVar(root)).toBe(String(415 / 990));
    release(420);
    expect(split.state().committedRatio).toBe(415 / 990);
  });

  // A browser reports a second button pressed or let go on a pointer already
  // down as a pointermove carrying that button, never a pointerdown or pointerup.
  it("a second mouse button pressed and let go mid-drag leaves the drag running, and the main button's release commits", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);
    press(handle, 500);
    await dragTo(420);

    moveTo(420, { button: 2, buttons: 3 });
    moveTo(400, { buttons: 3 });
    await frame();
    expect(ratioVar(root)).toBe(String(395 / 990));
    moveTo(400, { button: 2, buttons: 1 });
    release(400);

    expect(split.state()).toMatchObject({ ratio: 395 / 990, committedRatio: 395 / 990 });
  });

  it("a release inside the right pane's grace zone after a trip past it still sets that pane to 360 px", async () => {
    const { split, handle } = await openWithTwoTabs(1000);

    press(handle, 500);
    await dragTo(800);
    expect(collapsing(handle)).toBe("secondary");
    await dragTo(700);
    expect(collapsing(handle)).toBeNull();
    release(700);

    expect(split.isOpen()).toBe(true);
    expect(split.state()).toMatchObject({ ratio: 630 / 990, committedRatio: 630 / 990 });
  });

  it("a release past the right pane's grace zone whose close the split refuses snaps the divider back", async () => {
    // The second pane's setup stays pending until it is shown on the left, so its
    // failure leaves the left pane failed and the right one closable only onto it.
    let setups = 0;
    let rejectSecond: ((err: Error) => void) | undefined;
    const late = (): TerminalFeature<void> => ({
      name: "late",
      setup() {
        setups += 1;
        if (setups === 2) {
          return new Promise((_, reject) => {
            rejectSecond = reject;
          });
        }
        return { api: undefined, teardown: () => undefined };
      },
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { root, ctx, split, handle } = await mountSplit(
      rootIn(1000),
      { onFatalError: () => true },
      () => [late()],
    );
    ctx.notifySwitch({ id: "a" });
    split.open();
    ctx.notifySwitch({ id: "b" });
    split.close();
    split.open();
    expect(ctx.shell.pane("left")?.session.id).toBe("b");
    rejectSecond?.(new Error("second pane, later"));
    await tick();
    expect(ctx.shell.pane("left")?.state()).toBe("failed");

    press(handle, 500);
    await dragTo(800);
    expect(collapsing(handle)).toBe("secondary");
    release(800);

    expect(split.isOpen()).toBe(true);
    expect(ratioVar(root)).toBe("0.5");
    expect(split.state()).toMatchObject({ ratio: 0.5, committedRatio: 0.5 });
  });

  it("a double-click changes no share and commits nothing", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);
    split.setRatio(0.4, true);
    const changes = vi.fn();
    split.onChange(changes);

    handle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));

    expect(changes).not.toHaveBeenCalled();
    expect(ratioVar(root)).toBe("0.4");
    expect(resizes()).toEqual([0, 0]);
  });
});

describe("the keyboard", () => {
  it("ArrowLeft moves the divider 16 px at once, sends one resize pair, and commits on the key's release", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);
    handle.focus();

    const down = key(handle, "keydown", "ArrowLeft");

    expect(down.defaultPrevented).toBe(true);
    expect(ratioVar(root)).toBe(String(479 / 990));
    expect(handle.getAttribute("aria-valuenow")).toBe("479");
    expect(handle.getAttribute("aria-valuetext")).toBe("48");
    expect(resizes()).toEqual([1, 1]);
    expect(split.state().committedRatio).toBe(0.5);

    key(handle, "keyup", "ArrowLeft");
    expect(split.state().committedRatio).toBe(479 / 990);
    expect(resizes()).toEqual([2, 2]);
  });

  it("an arrow press moves 16 px whatever the page's root font size", async () => {
    const { root, handle } = await openWithTwoTabs(1000);
    document.documentElement.style.fontSize = "20px";
    try {
      handle.focus();
      tap(handle, "ArrowLeft");
      expect(ratioVar(root)).toBe(String(479 / 990));
    } finally {
      document.documentElement.style.removeProperty("font-size");
    }
  });

  it("ArrowRight mirrors it", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);
    handle.focus();

    tap(handle, "ArrowRight");

    expect(ratioVar(root)).toBe(String(511 / 990));
    expect(handle.getAttribute("aria-valuenow")).toBe("511");
    expect(handle.getAttribute("aria-valuetext")).toBe("52");
    expect(split.state().committedRatio).toBe(511 / 990);
  });

  it("after a drag, an arrow key that brings the divider back to where the drag was pressed sets that share", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);
    press(handle, 500);
    await dragTo(484);
    release(484);
    expect(split.state().committedRatio).toBe(479 / 990);
    handle.focus();

    tap(handle, "ArrowRight");

    expect(ratioVar(root)).toBe(String(495 / 990));
    expect(split.state().committedRatio).toBe(495 / 990);
  });

  // 1160 px puts the left pane at 575 px, so five arrow presses reach 495 px,
  // where the drag was pressed on the 1000 px row.
  it.each([
    [
      "a cancel",
      (): Promise<void> => {
        release(450, "pointercancel");
        return Promise.resolve();
      },
    ],
    [
      "a move with no button down",
      (): Promise<void> => {
        moveTo(450, { buttons: 0 });
        return Promise.resolve();
      },
    ],
    [
      "a collapse",
      (root: HTMLElement): Promise<void> => {
        root.style.width = "720px";
        return settle();
      },
    ],
  ] as const)(
    "after a drag ended by %s, arrow keys on a resized row that reach the press's size set that size",
    async (_, end) => {
      const { root, split, handle } = await openWithTwoTabs(1000);
      press(handle, 500);
      await dragTo(450);
      await end(root);
      root.style.width = "1160px";
      await settle();
      expect(ratioVar(root)).toBe("0.5");
      handle.focus();

      for (let i = 0; i < 5; i++) {
        key(handle, "keydown", "ArrowLeft");
      }
      key(handle, "keyup", "ArrowLeft");

      expect(ratioVar(root)).toBe(String(495 / 1150));
      expect(split.state().committedRatio).toBe(495 / 1150);
    },
  );

  it.each([["Tab"], ["F6"], ["a"]])("leaves %s to the browser", async (name) => {
    const { root, split, handle } = await openWithTwoTabs(1000);
    handle.focus();

    const down = key(handle, "keydown", name);
    key(handle, "keyup", name);

    expect(down.defaultPrevented).toBe(false);
    expect(ratioVar(root)).toBe("0.5");
    expect(split.state().committedRatio).toBe(0.5);
    expect(resizes()).toEqual([0, 0]);
  });

  it.each([
    ["ArrowLeft", { shiftKey: true }],
    ["ArrowRight", { ctrlKey: true }],
    ["Home", { altKey: true }],
    ["End", { metaKey: true }],
  ] as const)("leaves %s with a modifier held to the page", async (name, init) => {
    const { root, split, handle } = await openWithTwoTabs(1000);
    handle.focus();

    const down = key(handle, "keydown", name, init);
    key(handle, "keyup", name, init);

    expect(down.defaultPrevented).toBe(false);
    expect(ratioVar(root)).toBe("0.5");
    expect(split.state().committedRatio).toBe(0.5);
    expect(resizes()).toEqual([0, 0]);
  });

  it("Enter closes no pane and moves nothing, in the middle or at the minimum", async () => {
    const { root, ctx, split, handle } = await openWithTwoTabs(1000);
    handle.focus();
    const changes = vi.fn();
    split.onChange(changes);

    tap(handle, "Enter");

    expect(split.isOpen()).toBe(true);
    expect(changes).not.toHaveBeenCalled();
    expect(ratioVar(root)).toBe("0.5");
    expect(resizes()).toEqual([0, 0]);

    tap(handle, "Home");
    changes.mockClear();
    clearResizes();
    tap(handle, "Enter");

    expect(split.isOpen()).toBe(true);
    expect(ctx.shell.pane("left")?.session.id).toBe("a");
    expect(ctx.shell.pane("right")?.session.id).toBe("b");
    expect(changes).not.toHaveBeenCalled();
    expect(split.state().committedRatio).toBe(360 / 990);
    expect(resizes()).toEqual([0, 0]);
  });

  it("a key during a drag leaves the divider with the pointer", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);
    handle.focus();
    press(handle, 500);
    await dragTo(401);

    const down = key(handle, "keydown", "ArrowLeft");
    key(handle, "keyup", "ArrowLeft");

    expect(down.defaultPrevented).toBe(false);
    expect(ratioVar(root)).toBe("0.4");
    expect(split.state().committedRatio).toBe(0.5);
    release(401);
    expect(split.state().committedRatio).toBe(0.4);
  });

  it("Home takes the left pane to 360 px and commits on the press, where a further ArrowLeft changes, sends and writes nothing", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);
    handle.focus();

    const down = key(handle, "keydown", "Home");
    expect(down.defaultPrevented).toBe(true);
    expect(split.state().committedRatio).toBe(360 / 990);
    key(handle, "keyup", "Home");
    expect(ratioVar(root)).toBe(String(360 / 990));
    expect(handle.getAttribute("aria-valuenow")).toBe("360");
    expect(handle.getAttribute("aria-valuetext")).toBe("36");

    clearResizes();
    const changes = vi.fn();
    split.onChange(changes);
    tap(handle, "ArrowLeft");

    expect(ratioVar(root)).toBe(String(360 / 990));
    expect(resizes()).toEqual([0, 0]);
    expect(changes).not.toHaveBeenCalled();
    expect(split.state().committedRatio).toBe(360 / 990);
    expect(collapsing(handle)).toBeNull();
    expect(split.isOpen()).toBe(true);
  });

  it("End takes the right pane to 360 px, where a further ArrowRight is refused the same way", async () => {
    const { root, split, handle } = await openWithTwoTabs(1000);
    handle.focus();

    key(handle, "keydown", "End");
    expect(split.state().committedRatio).toBe(630 / 990);
    key(handle, "keyup", "End");
    expect(ratioVar(root)).toBe(String(630 / 990));
    expect(handle.getAttribute("aria-valuenow")).toBe("630");
    expect(handle.getAttribute("aria-valuetext")).toBe("64");

    const changes = vi.fn();
    split.onChange(changes);
    tap(handle, "ArrowRight");

    expect(ratioVar(root)).toBe(String(630 / 990));
    expect(changes).not.toHaveBeenCalled();
    expect(split.state().committedRatio).toBe(630 / 990);
  });

  it("nine ArrowLeft presses from the middle stop at 360 px instead of closing the pane", async () => {
    const { root, ctx, split, handle } = await openWithTwoTabs(1000);
    handle.focus();

    for (let i = 0; i < 8; i++) {
      tap(handle, "ArrowLeft");
    }
    expect(ratioVar(root)).toBe(String(367 / 990));
    tap(handle, "ArrowLeft");

    expect(ratioVar(root)).toBe(String(360 / 990));
    expect(split.isOpen()).toBe(true);
    expect(ctx.shell.pane("left")?.state()).toBe("shown");
    expect(ctx.shell.pane("right")?.state()).toBe("shown");
    expect(collapsing(handle)).toBeNull();
  });

  it("a held key sends at most ten resize pairs a second and commits once, on its release", async () => {
    const { root, split, handle } = await openWithTwoTabs(1250);
    handle.focus();
    tap(handle, "Home");
    expect(split.state().committedRatio).toBe(360 / 1240);
    clearResizes();
    const changes = vi.fn<(state: SplitState) => void>();
    split.onChange(changes);
    vi.useFakeTimers();
    // The Home press sent a pair just now; the throttle interval passes first.
    vi.advanceTimersByTime(100);

    for (let i = 0; i < 30; i++) {
      key(handle, "keydown", "ArrowRight", { repeat: i > 0 });
      vi.advanceTimersByTime(33);
    }

    expect(ratioVar(root)).toBe(String(840 / 1240));
    expect(split.state().committedRatio).toBe(360 / 1240);
    // The first press, then the nine 100 ms marks the 990 ms of repeats reach.
    expect(resizes()).toEqual([10, 10]);

    key(handle, "keyup", "ArrowRight");

    expect(resizes()).toEqual([11, 11]);
    expect(split.state().committedRatio).toBe(840 / 1240);
    expect(changes.mock.calls.filter(([s]) => s.committedRatio !== 360 / 1240)).toHaveLength(1);
  });

  it("a blur while a nudge is pending commits once, and the keyup after it writes nothing", async () => {
    const { split, handle } = await openWithTwoTabs(1000);
    handle.focus();
    const changes = vi.fn();
    split.onChange(changes);

    key(handle, "keydown", "ArrowLeft");
    expect(split.state().committedRatio).toBe(0.5);
    handle.blur();
    expect(split.state().committedRatio).toBe(479 / 990);
    const afterBlur = changes.mock.calls.length;

    key(handle, "keyup", "ArrowLeft");

    expect(changes).toHaveBeenCalledTimes(afterBlur);
    expect(split.state().committedRatio).toBe(479 / 990);
  });

  it("the release's own resize replaces a trailing one a quick second press left due", async () => {
    const { handle } = await openWithTwoTabs(1000);
    handle.focus();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    key(handle, "keydown", "ArrowLeft");
    key(handle, "keydown", "ArrowLeft", { repeat: true });
    expect(resizes()).toEqual([1, 1]);

    key(handle, "keyup", "ArrowLeft");
    expect(resizes()).toEqual([2, 2]);
    vi.advanceTimersByTime(200);

    expect(resizes()).toEqual([2, 2]);
  });

  it("releasing some other key mid-nudge writes nothing; the nudge key's own release does", async () => {
    const { split, handle } = await openWithTwoTabs(1000);
    handle.focus();

    key(handle, "keydown", "ArrowLeft");
    key(handle, "keyup", "Shift");
    expect(split.state().committedRatio).toBe(0.5);

    key(handle, "keyup", "ArrowLeft");
    expect(split.state().committedRatio).toBe(479 / 990);
  });
});

describe("focus when the handle leaves the layout", () => {
  it("a collapse while the handle has focus moves focus to the selected pane's textarea", async () => {
    const { root, handle } = await openWithTwoTabs(1000);
    const [left] = paneRoots(root);
    handle.focus();
    expect(document.activeElement).toBe(handle);

    root.style.width = "720px";
    await settle();

    expect(root.classList.contains("wt-split-collapsed")).toBe(true);
    expect(document.activeElement).toBe(textarea(left));
  });

  it("a close while the handle has focus moves focus to the survivor's textarea", async () => {
    const { root, ctx, split, handle } = await openWithTwoTabs(1000);
    const [, right] = paneRoots(root);
    ctx.shell.select("right");
    handle.focus();

    split.close();

    expect(document.activeElement).toBe(textarea(right));
  });

  it("destroy() removes the handle with the rest of the shell", async () => {
    const { root, term, handle } = await openWithTwoTabs(1000);
    term.destroy();
    expect(handle.isConnected).toBe(false);
    expect(root.querySelector(".wt-split-handle")).toBeNull();
  });
});

describe("construction is transactional", () => {
  interface HandleShell {
    readonly shell: SplitHandleShell;
    /** The release the controller handed the handle for its one subscription. */
    readonly offChange: Mock<() => void>;
    /** Subscriptions taken and not yet released. */
    live(): number;
  }
  /** The three shell members the handle reads, over an open 50/50 split whose
   *  controller records its subscriptions; `subscribe` replaces its onChange. */
  function handleShell(root: HTMLElement, subscribe?: () => never): HandleShell {
    const offChange = vi.fn<() => void>();
    let subscriptions = 0;
    const state: SplitState = {
      open: true,
      collapsed: false,
      ratio: 0.5,
      committedRatio: 0.5,
      selected: "left",
    };
    return {
      shell: {
        root,
        panes: () => [],
        split: {
          enabled: true,
          state: () => state,
          isOpen: () => true,
          canOpen: () => false,
          open: () => false,
          close: () => false,
          closeSide: () => false,
          setRatio: () => false,
          onChange() {
            subscribe?.();
            subscriptions += 1;
            return offChange;
          },
        },
      },
      offChange,
      live: () => subscriptions - offChange.mock.calls.length,
    };
  }
  interface Taken {
    readonly type: string;
    readonly signal: AbortSignal | undefined;
  }
  /** Record every listener the handle's own element takes, and refuse the one
   *  for `refuse`. */
  function watchHandleElement(refuse: string | null): Taken[] {
    const taken: Taken[] = [];
    const realCreate = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation((tag: string) => {
      const el = realCreate(tag);
      if (tag !== "div") {
        return el;
      }
      const realAdd = el.addEventListener.bind(el);
      vi.spyOn(el, "addEventListener").mockImplementation((type, listener, options) => {
        if (type === refuse) {
          throw new Error(`refused ${type}`);
        }
        taken.push({ type, signal: typeof options === "object" ? options.signal : undefined });
        realAdd(type, listener, options);
      });
      return el;
    });
    return taken;
  }
  const REGISTRATIONS = ["pointerdown", "keydown", "keyup", "blur", "dblclick"] as const;
  const leftPane = (): string => "left-pane";

  for (const fault of REGISTRATIONS) {
    it(`a throw registering ${fault} leaves no subscription and no listener taken before it`, () => {
      const { shell, live } = handleShell(rootIn());
      const taken = watchHandleElement(fault);

      expect(() => createSplitHandle(shell, leftPane)).toThrow(`refused ${fault}`);

      expect(live()).toBe(0);
      expect(taken.map((t) => t.type)).toEqual(
        REGISTRATIONS.slice(0, REGISTRATIONS.indexOf(fault)),
      );
      expect(taken.map((t) => t.signal?.aborted)).toEqual(taken.map(() => true));
    });
  }

  it("a throw subscribing to the split releases every listener taken", () => {
    const { shell, live } = handleShell(rootIn(), () => {
      throw new Error("refused onChange");
    });
    const taken = watchHandleElement(null);

    expect(() => createSplitHandle(shell, leftPane)).toThrow("refused onChange");

    expect(live()).toBe(0);
    expect(taken.map((t) => t.type)).toEqual([...REGISTRATIONS]);
    expect(taken.map((t) => t.signal?.aborted)).toEqual(taken.map(() => true));
  });

  it("a pane root with no id is refused before any listener or subscription is taken", () => {
    const { shell, live } = handleShell(rootIn());
    const taken = watchHandleElement(null);

    expect(() => createSplitHandle(shell, () => "")).toThrow(TypeError);

    expect(live()).toBe(0);
    expect(taken).toEqual([]);
  });

  it("dispose() releases the subscription and every listener a completed construction took", () => {
    const { shell, offChange, live } = handleShell(rootIn());
    const taken = watchHandleElement(null);

    const handle = createSplitHandle(shell, leftPane);
    shell.root.append(handle.element);
    expect(live()).toBe(1);
    expect(taken.map((t) => t.type)).toEqual([...REGISTRATIONS]);
    expect(taken.map((t) => t.signal?.aborted)).toEqual(taken.map(() => false));

    handle.dispose();

    expect(offChange).toHaveBeenCalledTimes(1);
    expect(taken.map((t) => t.signal?.aborted)).toEqual(taken.map(() => true));
    expect(handle.element.isConnected).toBe(false);
  });

  it("dispose() during a drag drops the drag's window listeners too", async () => {
    const { shell } = handleShell(rootIn());
    const setRatio = vi.fn(() => false);
    const handle = createSplitHandle({ ...shell, split: { ...shell.split, setRatio } }, leftPane);
    shell.root.append(handle.element);
    press(handle.element, 500);

    handle.dispose();
    await dragTo(400);
    release(400);

    expect(setRatio).not.toHaveBeenCalled();
  });
});

describe("a repeated paint writes nothing", () => {
  // Each record as `<index in els>:<attribute>`, so a write lands on a named element.
  function attributeRecords(els: readonly Element[], run: () => void): string[] {
    const observer = new MutationObserver(() => undefined);
    for (const el of els) {
      observer.observe(el, { attributes: true });
    }
    run();
    const keys = observer
      .takeRecords()
      .map((r) => `${String(els.indexOf(r.target as Element))}:${r.attributeName ?? ""}`);
    observer.disconnect();
    return keys;
  }
  const inputs = (root: HTMLElement): HTMLTextAreaElement[] =>
    paneRoots(root).flatMap((r) => [...r.querySelectorAll<HTMLTextAreaElement>(".term-input")]);

  it("a share change at one width rewrites only the handle's value and value text, and the same share again writes nothing", async () => {
    const { split, handle } = await openWithTwoTabs(1000);
    const aria = (): (string | null)[] =>
      ["aria-valuemin", "aria-valuemax", "aria-valuenow", "aria-valuetext"].map((a) =>
        handle.getAttribute(a),
      );
    expect(aria()).toEqual(["0", "630", "495", "50"]);

    expect(attributeRecords([handle], () => split.setRatio(0.4, true)).sort()).toEqual([
      "0:aria-valuenow",
      "0:aria-valuetext",
    ]);
    expect(aria()).toEqual(["0", "630", "396", "40"]);
    expect(attributeRecords([handle], () => split.setRatio(0.4, true))).toEqual([]);
    // A new share that rounds to the same px and percent repaints and still writes nothing.
    expect(attributeRecords([handle], () => split.setRatio(0.4001, true))).toEqual([]);
    expect(split.state().ratio).toBe(0.4001);
  });

  it("an in-range drag frame writes only the aria values it changes, each once", async () => {
    const { handle } = await openWithTwoTabs(1000);
    press(handle, 500);
    await dragTo(450);

    const keys: string[] = [];
    const observer = new MutationObserver((records) => {
      keys.push(...records.map((r) => `0:${r.attributeName ?? ""}`));
    });
    observer.observe(handle, { attributes: true });
    await dragTo(420);
    const changedBoth = keys.splice(0).sort();
    await dragTo(419);
    const changedNow = keys.splice(0);
    await dragTo(419);
    const changedNone = keys.splice(0);
    observer.disconnect();
    release(419);

    expect(changedBoth).toEqual(["0:aria-valuenow", "0:aria-valuetext"]);
    expect(changedNow).toEqual(["0:aria-valuenow"]);
    expect(changedNone).toEqual([]);
  });

  it("moving the selection moves only each pane root's selected class", async () => {
    const { root, ctx } = await openWithTwoTabs(1000);
    const watched = [...inputs(root), ...paneRoots(root)];
    expect(inputs(root).map((i) => i.getAttribute("tabindex"))).toEqual(["0", "0"]);

    const keys = attributeRecords(watched, () => ctx.shell.select("right"));

    expect(ctx.shell.selected()).toBe("right");
    // watched is [left input, right input, left root, right root].
    expect(keys.sort()).toEqual(["2:class", "3:class"]);
    expect(paneRoots(root).map((r) => r.classList.contains("wt-pane-selected"))).toEqual([
      false,
      true,
    ]);
  });

  it("still writes a Tab stop the split's close takes away", async () => {
    const { root, split } = await openWithTwoTabs(1000);
    const [left] = inputs(root);
    if (left === undefined) {
      throw new Error("no left input");
    }

    const keys = attributeRecords([left], () => split.closeSide("right"));

    expect(keys).toEqual(["0:tabindex"]);
    expect(left.getAttribute("tabindex")).toBe("-1");
  });
});
