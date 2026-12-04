// A touch the engine's mouse controller took (a swipe it scrolled, a tap that
// stopped its fling) must not also be the pane's tap-to-focus, which would raise
// the soft keyboard over the application being scrolled. The real controller
// runs here, so the claim, the focus and the reports are all observed together.

import { describe, it, expect, beforeEach, vi } from "vitest";
import type * as Engine from "@cplieger/web-terminal-engine";
import { mountTerminal } from "../test-helpers/mount.js";
import { contextMenu } from "../features/context-menu.js";
import type { TerminalContext, TerminalFeature } from "./types.js";

const fake = await vi.hoisted(async () => {
  const { createEngineFake } = await import("../test-helpers/fake-engine.js");
  return createEngineFake({ realMouse: true });
});

vi.mock("@cplieger/web-terminal-engine", async (importActual) => {
  const actual = await importActual<typeof Engine>();
  fake.bindActual(actual);
  return { ...actual, createTerminalEngine: fake.createTerminalEngine };
});

const { sendEphemeral } = fake.connection;
const ESC = "\x1b";
const X = 100;
const Y = 200;

interface Mounted {
  readonly input: HTMLTextAreaElement;
  /** A row of output text, every gesture's target. */
  readonly row: HTMLElement;
}

beforeEach(() => {
  expect(matchMedia("(pointer: coarse)").matches).toBe(true);
  fake.reset();
  document.body.replaceChildren();
});

// The grid is pinned to 640x408 at the viewport origin so every point here is a
// cell inside it; an empty output would be zero-height.
async function mountTracking(
  features: () => TerminalFeature<unknown>[] = () => [],
): Promise<Mounted> {
  const root = document.createElement("div");
  document.body.appendChild(root);
  await mountTerminal(root, { features });
  const input = root.querySelector<HTMLTextAreaElement>(".term-input");
  const output = root.querySelector<HTMLElement>(".term-output");
  if (!input || !output) {
    throw new Error("no terminal");
  }
  Object.assign(output.style, {
    position: "absolute",
    left: "0px",
    top: "0px",
    width: "640px",
    height: "408px",
  });
  const row = document.createElement("div");
  row.textContent = "line 1 the quick brown fox";
  output.appendChild(row);
  fake.callbacks().onMessage({
    type: "modes",
    bracketedPaste: false,
    applicationCursor: false,
    applicationKeypad: false,
    mouseSGR: true,
    focusReporting: false,
    reverseVideo: false,
    mousePixels: false,
    mouseMode: 1002,
    keyboardFlags: 0,
  });
  input.blur();
  sendEphemeral.mockClear();
  return { input, row };
}

function stamp<E extends Event>(ev: E, t: number): E {
  Object.defineProperty(ev, "timeStamp", { value: t });
  return ev;
}

function pointer(type: string, target: Element, y: number, t: number): void {
  target.dispatchEvent(
    stamp(
      new PointerEvent(type, { bubbles: true, pointerType: "touch", clientX: X, clientY: y }),
      t,
    ),
  );
}

function touch(type: string, target: Element, y: number, t: number, down: boolean): TouchEvent {
  const tp = new Touch({ identifier: 1, target, clientX: X, clientY: y });
  const ev = stamp(
    new TouchEvent(type, {
      bubbles: true,
      cancelable: true,
      touches: down ? [tp] : [],
      targetTouches: down ? [tp] : [],
      changedTouches: [tp],
    }),
    t,
  );
  target.dispatchEvent(ev);
  return ev;
}

// The browser's order for one finger: pointerdown, touchstart, then per move
// pointermove, touchmove, then pointerup, touchend. The compatibility mousedown,
// mouseup and click follow only when no touch event of the sequence was cancelled
// (https://w3c.github.io/touch-events/#mouse-events).
function gesture(target: Element, ys: readonly number[], times: readonly number[]): void {
  const y0 = ys[0] ?? Y;
  const t0 = times[0] ?? 0;
  pointer("pointerdown", target, y0, t0);
  let cancelled = touch("touchstart", target, y0, t0, true).defaultPrevented;
  for (let i = 1; i < ys.length; i++) {
    const y = ys[i] ?? y0;
    const t = times[i] ?? t0;
    pointer("pointermove", target, y, t);
    cancelled = touch("touchmove", target, y, t, true).defaultPrevented || cancelled;
  }
  const yEnd = ys[ys.length - 1] ?? y0;
  const tEnd = (times[times.length - 1] ?? t0) + 2;
  pointer("pointerup", target, yEnd, tEnd);
  cancelled = touch("touchend", target, yEnd, tEnd, false).defaultPrevented || cancelled;
  if (cancelled) {
    return;
  }
  for (const type of ["mousedown", "mouseup", "click"]) {
    target.dispatchEvent(
      stamp(
        new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          button: 0,
          clientX: X,
          clientY: yEnd,
        }),
        tEnd + 1,
      ),
    );
  }
}

const reports = (): string[] => sendEphemeral.mock.calls.map(([data]) => data);
// Left-button presses and releases, the reports a click is made of.
const clicks = (from = 0): string[] =>
  reports()
    .slice(from)
    .filter((r) => r.startsWith(`${ESC}[<0;`));
const nextFrame = (): Promise<void> =>
  new Promise((r) => {
    requestAnimationFrame(() => {
      r();
    });
  });

function expectNoFocusNoSelection(m: Mounted): void {
  expect(document.activeElement).not.toBe(m.input);
  expect(window.getSelection()?.toString() ?? "").toBe("");
}

describe("a touch the terminal took under mouse tracking", () => {
  it("a 9 px swipe in 16 ms on blank output does not focus the input or click", async () => {
    const m = await mountTracking();
    const now = performance.now();
    gesture(m.row, [Y, Y - 9], [now, now + 16]);
    expectNoFocusNoSelection(m);
    expect(clicks()).toEqual([]);
  });

  it("a row-length swipe sends its wheel report and does not focus the input", async () => {
    const m = await mountTracking();
    const now = performance.now();
    gesture(m.row, [Y, Y - 10, Y - 20], [now, now + 16, now + 300]);
    expectNoFocusNoSelection(m);
    expect(reports().some((r) => r.startsWith(`${ESC}[<65;`))).toBe(true);
    expect(clicks()).toEqual([]);
  });

  it("a tap that stops a flick does not focus the input or click", async () => {
    const m = await mountTracking();
    const base = performance.now() - 100;
    gesture(m.row, [Y, Y - 40, Y - 80, Y - 120], [base, base + 16, base + 32, base + 48]);
    const atLift = reports().length;
    await nextFrame();
    await nextFrame();
    expect(reports().length).toBeGreaterThan(atLift);
    const atStop = reports().length;
    const t = performance.now();
    gesture(m.row, [Y], [t]);
    expectNoFocusNoSelection(m);
    expect(clicks(atStop)).toEqual([]);
  });

  it("a plain tap still focuses the input and reaches the application as a click", async () => {
    const m = await mountTracking();
    const t = performance.now();
    gesture(m.row, [Y], [t]);
    expect(document.activeElement).toBe(m.input);
    expect(clicks()).toEqual([`${ESC}[<0;13;12M`, `${ESC}[<0;13;12m`]);
  });

  it("a tap that stops a flick on a link, held across a session switch, opens nothing and clicks nothing", async () => {
    const m = await mountTracking();
    const link = document.createElement("a");
    link.className = "term-link";
    link.href = "https://example.test/";
    link.textContent = "https://example.test/";
    m.row.replaceChildren(link);
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const base = performance.now() - 100;
    gesture(m.row, [Y, Y - 40, Y - 80, Y - 120], [base, base + 16, base + 32, base + 48]);
    await nextFrame();
    await nextFrame();
    const atStop = reports().length;
    const t = performance.now();
    pointer("pointerdown", link, Y, t);
    touch("touchstart", link, Y, t, true);
    fake.engine().mouse.disarmGesture();
    pointer("pointerup", link, Y, t + 40);
    // The browser would not let this end be cancelled, so its mouse events follow.
    const tp = new Touch({ identifier: 1, target: link, clientX: X, clientY: Y });
    link.dispatchEvent(
      stamp(
        new TouchEvent("touchend", { bubbles: true, cancelable: false, changedTouches: [tp] }),
        t + 40,
      ),
    );
    for (const type of ["mousedown", "mouseup", "click"]) {
      link.dispatchEvent(
        stamp(
          new MouseEvent(type, {
            bubbles: true,
            cancelable: true,
            button: 0,
            clientX: X,
            clientY: Y,
          }),
          t + 41,
        ),
      );
    }
    expect(open).not.toHaveBeenCalled();
    expect(clicks(atStop)).toEqual([]);
    expectNoFocusNoSelection(m);
  });

  it("a finger that stops a flick and rests there past a long press opens no menu", async () => {
    const m = await mountTracking(() => [contextMenu()]);
    const base = performance.now() - 100;
    gesture(m.row, [Y, Y - 40, Y - 80, Y - 120], [base, base + 16, base + 32, base + 48]);
    await nextFrame();
    await nextFrame();
    const t = performance.now();
    gesture(m.row, [Y, Y + 2, Y + 4, Y + 2], [t, t + 200, t + 400, t + 600]);
    expect(document.querySelector(".wt-ctx-menu")?.classList.contains("visible")).toBe(false);
    expectNoFocusNoSelection(m);
  });

  it("a finger that stops a flick and is held perfectly still past a long press opens no menu", async () => {
    const m = await mountTracking(() => [contextMenu()]);
    const base = performance.now() - 100;
    gesture(m.row, [Y, Y - 40, Y - 80, Y - 120], [base, base + 16, base + 32, base + 48]);
    await nextFrame();
    await nextFrame();
    const t = performance.now();
    pointer("pointerdown", m.row, Y, t);
    touch("touchstart", m.row, Y, t, true);
    pointer("pointerup", m.row, Y, t + 600);
    expect(touch("touchend", m.row, Y, t + 600, false).defaultPrevented).toBe(true);
    expect(document.querySelector(".wt-ctx-menu")?.classList.contains("visible")).toBe(false);
    expectNoFocusNoSelection(m);
  });

  it("a 9 px swipe whose move a child keeps to itself, held past a long press, opens no menu", async () => {
    const m = await mountTracking(() => [contextMenu()]);
    const child = document.createElement("span");
    child.textContent = "x";
    m.row.append(child);
    child.addEventListener("touchmove", (e) => {
      e.stopPropagation();
    });
    const t = performance.now();
    pointer("pointerdown", child, Y, t);
    touch("touchstart", child, Y, t, true);
    pointer("pointermove", child, Y - 9, t + 100);
    expect(touch("touchmove", child, Y - 9, t + 100, true).defaultPrevented).toBe(true);
    pointer("pointerup", child, Y - 9, t + 600);
    touch("touchend", child, Y - 9, t + 600, false);
    expect(document.querySelector(".wt-ctx-menu")?.classList.contains("visible")).toBe(false);
  });

  it("a press held as long with no fling to stop still opens the menu", async () => {
    const m = await mountTracking(() => [contextMenu()]);
    const t = performance.now();
    gesture(m.row, [Y, Y + 2, Y + 4, Y + 2], [t, t + 200, t + 400, t + 600]);
    expect(document.querySelector(".wt-ctx-menu")?.classList.contains("visible")).toBe(true);
  });
});

// A touch the terminal switched session or modes under is no gesture of the
// incoming session's: the engine answers per contact, and the pane and the menu
// ask it at the release before focusing, deselecting or opening.
describe("a touch the session switch interrupted", () => {
  // One finger down at `t`, the switch while it is down, its release `held` ms
  // later; the end's cancelability is the browser's, and when no event of the
  // sequence was cancelled its compatibility mouse events follow.
  function interrupted(target: Element, t: number, held: number, endCancelable: boolean): void {
    pointer("pointerdown", target, Y, t);
    let cancelled = touch("touchstart", target, Y, t, true).defaultPrevented;
    fake.engine().mouse.disarmGesture();
    pointer("pointerup", target, Y, t + held);
    const tp = new Touch({ identifier: 1, target, clientX: X, clientY: Y });
    const end = stamp(
      new TouchEvent("touchend", {
        bubbles: true,
        cancelable: endCancelable,
        changedTouches: [tp],
      }),
      t + held,
    );
    target.dispatchEvent(end);
    cancelled = end.defaultPrevented || cancelled;
    if (cancelled) {
      return;
    }
    for (const type of ["mousedown", "mouseup", "click"]) {
      target.dispatchEvent(
        stamp(
          new MouseEvent(type, {
            bubbles: true,
            cancelable: true,
            button: 0,
            clientX: X,
            clientY: Y,
          }),
          t + held + 1,
        ),
      );
    }
  }

  it("a quick touch on blank output does not focus the incoming session's input", async () => {
    const m = await mountTracking();
    interrupted(m.row, performance.now(), 40, true);
    expect(document.activeElement).not.toBe(m.input);
    expect(clicks()).toEqual([]);
  });

  it("a quick touch with an uncancelable end does not focus the incoming session's input", async () => {
    const m = await mountTracking();
    interrupted(m.row, performance.now(), 40, false);
    expect(document.activeElement).not.toBe(m.input);
    expect(clicks()).toEqual([]);
  });

  it("a quick touch leaves the incoming session's selection in place", async () => {
    const m = await mountTracking();
    window.getSelection()?.selectAllChildren(m.row);
    const selected = window.getSelection()?.toString() ?? "";
    expect(selected).not.toBe("");
    interrupted(m.row, performance.now(), 40, true);
    expect(window.getSelection()?.toString()).toBe(selected);
    expect(document.activeElement).not.toBe(m.input);
  });

  it("a press held past a long press with an uncancelable end opens no menu", async () => {
    const m = await mountTracking(() => [contextMenu()]);
    interrupted(m.row, performance.now(), 600, false);
    expect(document.querySelector(".wt-ctx-menu")?.classList.contains("visible")).toBe(false);
    expectNoFocusNoSelection(m);
  });

  it("a finger that stops a flick and is held perfectly still past a long press, its end uncancelable, opens no menu", async () => {
    const m = await mountTracking(() => [contextMenu()]);
    const base = performance.now() - 100;
    gesture(m.row, [Y, Y - 40, Y - 80, Y - 120], [base, base + 16, base + 32, base + 48]);
    await nextFrame();
    await nextFrame();
    const t = performance.now();
    pointer("pointerdown", m.row, Y, t);
    touch("touchstart", m.row, Y, t, true);
    pointer("pointerup", m.row, Y, t + 600);
    const tp = new Touch({ identifier: 1, target: m.row, clientX: X, clientY: Y });
    m.row.dispatchEvent(
      stamp(
        new TouchEvent("touchend", { bubbles: true, cancelable: false, changedTouches: [tp] }),
        t + 600,
      ),
    );
    expect(document.querySelector(".wt-ctx-menu")?.classList.contains("visible")).toBe(false);
    expectNoFocusNoSelection(m);
  });

  it("a shell feature asks the pane the touch landed on", async () => {
    const shellCtx: { ctx?: TerminalContext } = {};
    const probe: TerminalFeature = {
      name: "touchProbe",
      scope: "shell",
      setup(ctx) {
        shellCtx.ctx = ctx;
        return { teardown: () => undefined };
      },
    };
    const m = await mountTracking(() => [probe]);
    const answers: boolean[] = [];
    const outside = document.createElement("div");
    document.body.appendChild(outside);
    document.addEventListener(
      "touchend",
      (e) => {
        answers.push(shellCtx.ctx?.touchOwned?.(e) ?? false);
        const tp = new Touch({ identifier: 1, target: outside, clientX: X, clientY: Y });
        const elsewhere = new TouchEvent("touchend", { changedTouches: [tp] });
        outside.dispatchEvent(elsewhere);
        answers.push(shellCtx.ctx?.touchOwned?.(elsewhere) ?? false);
      },
      { once: true },
    );
    interrupted(m.row, performance.now(), 40, true);
    expect(answers).toEqual([true, false]);
  });
});

describe("a plain tap with tracking off", () => {
  it("focuses the input when a reconnect makes the modes unknown and known again while the finger is down", async () => {
    const m = await mountTracking();
    fake.announceModes({ mouseMode: 0 });
    const t = performance.now();
    pointer("pointerdown", m.row, Y, t);
    touch("touchstart", m.row, Y, t, true);
    fake.modes().setKnown(false);
    fake.modes().setKnown(true);
    pointer("pointerup", m.row, Y, t + 40);
    const end = touch("touchend", m.row, Y, t + 40, false);
    expect([end.defaultPrevented, document.activeElement]).toEqual([false, m.input]);
  });
});

describe("with a hardware keyboard seen", () => {
  // Away from Y, where an earlier test's disposed controller still owns its touch's mouse events.
  const y = Y + 100;

  it("a tap under tracking whose press lets go of focus reaches the application as a click", async () => {
    const m = await mountTracking();
    m.input.focus();
    m.input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowLeft", code: "ArrowLeft", bubbles: true }),
    );
    expect(document.activeElement).toBe(m.input);
    fake.connection.setClientFocus.mockClear();
    const t = performance.now();
    pointer("pointerdown", m.row, y, t);
    touch("touchstart", m.row, y, t, true);
    pointer("pointerup", m.row, y, t + 40);
    touch("touchend", m.row, y, t + 40, false);
    // The pane reports the focus its press let go of one task after the press ends.
    await new Promise((r) => setTimeout(r, 0));
    expect(fake.connection.setClientFocus.mock.calls).toEqual([[false]]);
    for (const type of ["mousedown", "mouseup", "click"]) {
      m.row.dispatchEvent(
        stamp(
          new MouseEvent(type, {
            bubbles: true,
            cancelable: true,
            button: 0,
            clientX: X,
            clientY: y,
          }),
          t + 60,
        ),
      );
    }
    expect(clicks()).toEqual([`${ESC}[<0;13;18M`, `${ESC}[<0;13;18m`]);
  });

  it("a flick whose press lets go of focus keeps scrolling after the pane reports that focus", async () => {
    const m = await mountTracking();
    m.input.focus();
    m.input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowLeft", code: "ArrowLeft", bubbles: true }),
    );
    fake.connection.setClientFocus.mockClear();
    const base = performance.now() - 100;
    gesture(m.row, [y, y - 40, y - 80, y - 120], [base, base + 16, base + 32, base + 48]);
    await new Promise((r) => setTimeout(r, 0));
    expect(fake.connection.setClientFocus.mock.calls).toEqual([[false]]);
    const atReport = reports().length;
    await nextFrame();
    await nextFrame();
    expect(
      reports()
        .slice(atReport)
        .some((r) => r.startsWith(`${ESC}[<65;`)),
    ).toBe(true);
  });

  it("a flick whose press lets go of focus stops when another control then takes focus", async () => {
    const m = await mountTracking();
    m.input.focus();
    m.input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowLeft", code: "ArrowLeft", bubbles: true }),
    );
    const base = performance.now() - 100;
    gesture(m.row, [y, y - 40, y - 80, y - 120], [base, base + 16, base + 32, base + 48]);
    await new Promise((r) => setTimeout(r, 0));
    expect(document.activeElement).toBe(document.body);
    await nextFrame();
    const other = document.createElement("input");
    document.body.appendChild(other);
    other.focus();
    const atFocus = reports().length;
    await nextFrame();
    await nextFrame();
    expect(reports().length).toBe(atFocus);
  });
});

describe("another control taking focus", () => {
  it("stops a flick the terminal is sending", async () => {
    const m = await mountTracking();
    m.input.focus();
    const base = performance.now() - 100;
    gesture(m.row, [Y, Y - 40, Y - 80, Y - 120], [base, base + 16, base + 32, base + 48]);
    await nextFrame();
    const other = document.createElement("input");
    document.body.appendChild(other);
    other.focus();
    const atFocus = reports().length;
    await nextFrame();
    await nextFrame();
    expect(reports().length).toBe(atFocus);
  });

  it("before the flick leaves the flick scrolling after its lift", async () => {
    const m = await mountTracking();
    const other = document.createElement("input");
    document.body.appendChild(other);
    other.focus();
    const base = performance.now() - 100;
    gesture(m.row, [Y, Y - 40, Y - 80, Y - 120], [base, base + 16, base + 32, base + 48]);
    // The pane settles its focus report one task after the press ends.
    await new Promise((r) => setTimeout(r, 0));
    expect(document.activeElement).toBe(other);
    const atReport = reports().length;
    await nextFrame();
    await nextFrame();
    expect(
      reports()
        .slice(atReport)
        .some((r) => r.startsWith(`${ESC}[<65;`)),
    ).toBe(true);
  });
});
