import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type * as Engine from "@cplieger/web-terminal-engine";
import type { TerminalHandle } from "./types.js";
import { TEXT_SIZES } from "./text-size.js";
import { mountTerminal } from "../test-helpers/mount.js";
import { shippedBundle } from "../test-helpers/stylesheet.js";
import {
  fakeServer,
  mountTabbed,
  rootIn,
  tick,
  until,
} from "../features/tabs/test-helpers/split.js";

const fake = await vi.hoisted(async () => {
  const { createEngineFake } = await import("../test-helpers/fake-engine.js");
  return createEngineFake();
});
vi.mock("@cplieger/web-terminal-engine", async (importActual) => {
  const actual = await importActual<typeof Engine>();
  fake.bindActual(actual);
  return { ...actual, createTerminalEngine: fake.createTerminalEngine };
});

beforeEach(() => {
  fake.reset();
  localStorage.clear();
  document.body.replaceChildren();
});
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

function installStylesheets(): void {
  const style = document.createElement("style");
  style.textContent = shippedBundle("MANIFEST.tabbed");
  document.head.append(style);
  onTestFinished(() => {
    style.remove();
  });
}
/** The letters' size and the row's height as the browser computes them. */
function drawn(root: Element): string {
  const cs = getComputedStyle(root.querySelector(".term") ?? root);
  return `${cs.fontSize}/${cs.lineHeight}`;
}
async function mount(): Promise<{ root: HTMLElement; term: TerminalHandle }> {
  const root = rootIn();
  return { root, term: await mountTerminal(root) };
}

describe("the text size", () => {
  it("is 14 pixels in a row of 17, until another one is chosen", async () => {
    installStylesheets();
    const { root, term } = await mount();
    expect([term.textSize(), drawn(root)]).toEqual([14, "14px/17px"]);
    expect(term.setTextSize(20)).toBe(true);
    expect([term.textSize(), drawn(root)]).toEqual([20, "20px/24px"]);
    expect(term.setTextSize(14)).toBe(true);
    expect([term.textSize(), drawn(root)]).toEqual([14, "14px/17px"]);
  });

  it("measures the letters anew, and tells the server the size that follows", async () => {
    const { term } = await mount();
    await tick();
    fake.openSocket();
    await until(() => fake.announcedSizes().length > 0);
    vi.mocked(fake.renderer.updateFontMetrics).mockClear();
    vi.mocked(fake.renderer.computeSize).mockReturnValue({ cols: 57, rows: 19 });
    term.setTextSize(20);
    expect(fake.renderer.updateFontMetrics).toHaveBeenCalled();
    await until(() => fake.announcedSizes().at(-1)?.cols === 57, 400);
    expect(fake.announcedSizes().at(-1)).toEqual({ cols: 57, rows: 19 });
  });

  it("is kept on this device", async () => {
    const first = await mount();
    first.term.setTextSize(18);
    first.term.destroy();
    expect((await mount()).term.textSize()).toBe(18);
  });

  it("takes no size but those on offer", async () => {
    localStorage.setItem("wt-text-size", "13");
    const { root, term } = await mount();
    expect(term.textSize()).toBe(14);
    for (const px of [13, 0, -14, NaN, 1000]) {
      expect(term.setTextSize(px)).toBe(false);
    }
    expect([term.textSize(), root.style.getPropertyValue("--wt-text-size")]).toEqual([14, ""]);
    expect(localStorage.getItem("wt-text-size")).toBe("13");
  });

  it("changes where the browser refuses the store", async () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new DOMException("denied", "SecurityError");
      },
      setItem: () => {
        throw new DOMException("denied", "SecurityError");
      },
    });
    const { term } = await mount();
    expect(term.setTextSize(16)).toBe(true);
    expect(term.textSize()).toBe(16);
  });

  it("holds for both halves of a split, also for one that opens later", async () => {
    installStylesheets();
    const server = fakeServer();
    vi.stubGlobal("fetch", server.fetch);
    const { root, term } = await mountTabbed(rootIn(1200), server);
    term.setTextSize(24);
    term.split?.open();
    await until(() => root.querySelectorAll(".term").length === 2);
    const halves = Array.from(root.querySelectorAll(".wt-split-pane"));
    expect(halves.map(drawn)).toEqual(["24px/29px", "24px/29px"]);
    term.setTextSize(12);
    expect(halves.map(drawn)).toEqual(["12px/15px", "12px/15px"]);
  });

  it("offers sizes in rising order, today's and twice today's among them", () => {
    expect([...TEXT_SIZES].sort((a, b) => a - b)).toEqual(TEXT_SIZES);
    expect(TEXT_SIZES).toEqual(expect.arrayContaining([14, 28]));
  });
});
