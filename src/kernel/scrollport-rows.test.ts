// The terminal's scrollport as a consumer's box lays it out, with the shipped
// stylesheet, the real renderer, the real scroll controller and the pane's own
// viewport. Following the output, the scrollport shows whole rows: a box whose
// height is not a whole number of 17px rows leaves no partial history row at its
// top edge, and the 4px band above the first row stays.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { LineStore } from "@cplieger/web-terminal-engine";
import { mountTerminal } from "../test-helpers/mount.js";
import { shortenSettle, shortSettled } from "../test-helpers/delays.js";
import { fakeServer, mountTabbed, rootIn } from "../features/tabs/test-helpers/split.js";
import { TEXT_SIZES } from "./text-size.js";
import type { TerminalContext, TerminalFeature, TerminalHandle } from "./types.js";
import { shippedBundle } from "../test-helpers/stylesheet.js";

const BUNDLE = shippedBundle("MANIFEST");

/** The cell height and the band above and below the rows, as 02-terminal.css
 *  ships them. */
const CELL = 17;
const BAND = 4;

let styles: HTMLStyleElement;
let host: HTMLElement | undefined;

beforeAll(() => {
  styles = document.createElement("style");
  styles.textContent = BUNDLE;
  document.head.appendChild(styles);
});
afterAll(() => {
  styles.remove();
});
afterEach(() => {
  host?.remove();
  host = undefined;
  localStorage.clear();
});

function lines(n: number): LineStore {
  const store = new LineStore();
  store.applyScroll({
    type: "scroll",
    firstIndex: 0,
    lines: Array.from({ length: n }, (_, i) => [
      { t: `line-${String(i)}`, f: -1, b: -1, a: 0, uc: -1 },
    ]),
  });
  return store;
}

/** The width of one cell, as the renderer gives it to the stylesheet. */
const cellWidth = (term: Element | null): number =>
  term === null ? NaN : parseFloat(getComputedStyle(term).getPropertyValue("--char-w"));

const frame = (): Promise<void> =>
  new Promise((r) => {
    requestAnimationFrame(() => {
      r();
    });
  });

/** A container terminal in a `height`px box, its pane empty (no socket), showing
 *  `store` and following it. */
async function showing(
  height: number,
  store: LineStore,
): Promise<{ ctx: TerminalContext; term: HTMLElement; handle: TerminalHandle }> {
  host = document.createElement("div");
  host.style.position = "relative";
  host.style.width = "400px";
  host.style.height = `${String(height)}px`;
  const root = document.createElement("div");
  host.appendChild(root);
  document.body.appendChild(host);
  let captured: TerminalContext | undefined;
  const probe: TerminalFeature<void> = {
    name: "scrollport-probe",
    sessionOwner: { resolveInitialSession: () => Promise.resolve(null) },
    setup(ctx) {
      captured = ctx;
      return { teardown: () => undefined };
    },
  };
  await shortenSettle();
  const handle = await mountTerminal(root, { layout: "container", features: () => [probe] });
  if (captured === undefined) {
    throw new Error("the probe feature never ran");
  }
  const ctx = captured;
  ctx.render.bind(store);
  for (let i = 0; i < 60 && ctx.render.pendingRowCount() > 0; i++) {
    await frame();
  }
  await shortSettled();
  ctx.scroll.scrollToBottom();
  await frame();
  await frame();
  return { ctx, term: ctx.surface(), handle };
}

/** Where the first row the scrollport shows any of starts, against the term's
 *  border box top, in px; and where the last one ends against its bottom. The
 *  scrollport is the padding box, which clips what scrolls past its edges. */
function rowEdges(term: HTMLElement): { top: number; bottom: number } {
  const box = term.getBoundingClientRect();
  const portTop = box.top + term.clientTop;
  const portBottom = portTop + term.clientHeight;
  const rows = [...term.querySelectorAll<HTMLElement>(".term-output > *")]
    .map((el) => el.getBoundingClientRect())
    .filter((r) => r.height > 0 && r.bottom > portTop + 0.5 && r.top < portBottom - 0.5);
  const first = rows[0];
  const last = rows.at(-1);
  if (first === undefined || last === undefined) {
    throw new Error("the scrollport shows no row");
  }
  return { top: first.top - box.top, bottom: box.bottom - last.bottom };
}

describe("the scrollport a box of any height shows", () => {
  // One height per remainder of (height - 2 bands) over the cell, 0 to 16.
  const heights = Array.from({ length: CELL }, (_, i) => 2 * BAND + 12 * CELL + i);

  it.each(heights)("shows whole rows under a 4px band when following, at %ipx", async (height) => {
    const { ctx, term } = await showing(height, lines(120));

    const edges = rowEdges(term);
    expect(edges.top).toBeCloseTo(BAND, 0);
    expect(edges.bottom).toBeGreaterThanOrEqual(BAND - 0.5);
    expect(ctx.render.computeSize().rows).toBe(Math.floor((height - 2 * BAND) / CELL));
  });

  // Display scaling, zoom and %-sized panels give a box a fractional height; the
  // engine counts rows from the integer clientHeight, so the fill must too.
  it.each([210.25, 210.4, 210.6, 221.3, 300.33])(
    "keeps the row count and the band at a fractional %fpx",
    async (height) => {
      const { ctx, term } = await showing(height, lines(120));

      expect(rowEdges(term).top).toBeCloseTo(BAND, 0);
      expect(ctx.render.computeSize().rows).toBe(Math.floor((height - 2 * BAND) / CELL));
    },
  );

  // The height of a row at each size, as docs/configuration.md gives them.
  const ROWS = [
    [12, 15],
    [14, 17],
    [16, 20],
    [18, 22],
    [20, 24],
    [24, 29],
    [28, 34],
  ] as const;

  it("knows the row of every size on offer", () => {
    expect(ROWS.map(([px]) => px)).toEqual(TEXT_SIZES);
  });

  it.each(ROWS)("shows whole rows after a change to %ipx text, of %ipx each", async (px, row) => {
    const { ctx, term, handle } = await showing(311, lines(120));

    handle.setTextSize(px);
    await shortSettled();
    await frame();
    await frame();

    expect(ctx.render.computeSize().rows).toBe(Math.floor((311 - 2 * BAND) / row));
    expect(rowEdges(term).top).toBeCloseTo(BAND, 0);
  });

  it("counts the rows of a size chosen off the screen as soon as it is back", async () => {
    const { ctx, handle } = await showing(311, lines(120));
    handle.setTextSize(28);
    await shortSettled();

    handle.setShown(false);
    handle.setTextSize(12);
    handle.setShown(true);

    expect(ctx.render.computeSize().rows).toBe(Math.floor((311 - 2 * BAND) / 15));
  });

  it("draws the rows that are there with the new letters' own widths", async () => {
    const store = lines(3);
    store.applyScroll({
      type: "scroll",
      firstIndex: 3,
      lines: [[{ t: "\u6f22\uffff", f: -1, b: -1, a: 0, uc: -1 }]],
    });
    const { term, handle } = await showing(210, store);
    const wide = (): number => {
      const row = [...term.querySelectorAll(".term-row")].find((el) =>
        el.textContent.includes("\u6f22"),
      );
      return row?.querySelector("span")?.getBoundingClientRect().width ?? 0;
    };
    expect(wide()).toBeCloseTo(2 * cellWidth(term), 0);

    handle.setTextSize(28);
    await shortSettled();
    await frame();

    expect(wide()).toBeCloseTo(2 * cellWidth(term), 0);
  });

  it("draws whole letters in a half that was closed when the size was chosen", async () => {
    const server = fakeServer();
    vi.stubGlobal("fetch", server.fetch);
    const root = rootIn(1200);
    try {
      const { term, ctx } = await mountTabbed(root, server);
      term.split?.open();
      term.split?.close();
      term.setTextSize(28);
      term.split?.open();
      const half = ctx.shell.pane("right");
      half?.render.bind(lines(3));
      await frame();
      await frame();

      const text = root.querySelector(".wt-side-right .term-row span");
      expect(text?.textContent).toBe("line-0");
      const width = cellWidth(root.querySelector(".wt-side-right .term"));
      expect(width).toBeGreaterThan(14);
      expect(text?.getBoundingClientRect().width).toBeCloseTo(6 * width, 0);
      term.destroy();
    } finally {
      root.remove();
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ["the text grows", [28]],
    ["a second size follows before the rows are drawn", [28, 12]],
  ])("keeps the line a reader is on when %s", async (_, sizes) => {
    const store = lines(2000);
    // The live window, from which the renderer draws the history upwards.
    store.applyScreen({ type: "screen", rows: [[]], base: 2000, cursor: [0, 0], changed: [0] });
    const { ctx, term, handle } = await showing(210, store);
    term.scrollTop = 1200 * CELL;
    await frame();
    await frame();
    const topRow = (): string => {
      const { top } = term.getBoundingClientRect();
      const row = [...term.querySelectorAll<HTMLElement>(".term-row")].find(
        (el) => el.getBoundingClientRect().bottom > top + BAND + 1,
      );
      return row?.textContent ?? "";
    };
    const before = topRow();
    expect(before).toBe("line-1200");
    expect(ctx.scroll.isUserScrolledUp()).toBe(true);

    for (const px of sizes) {
      handle.setTextSize(px);
      await frame();
    }
    await shortSettled();
    for (let i = 0; i < 60 && ctx.render.pendingRowCount() > 0; i++) {
      await frame();
    }
    await frame();

    expect(topRow()).toBe(before);
  });

  it("shows whole rows again after a scroll up and back to the bottom", async () => {
    const { ctx, term } = await showing(210, lines(120));

    term.scrollTop -= 100;
    await frame();
    ctx.scroll.scrollToBottom();
    await frame();
    await frame();

    expect(rowEdges(term).top).toBeCloseTo(BAND, 0);
  });

  it.each([
    [210, 221],
    [221, 210],
  ])("fits the rows again when the box goes from %ipx to %ipx", async (from, to) => {
    const { ctx, term } = await showing(from, lines(120));

    host?.style.setProperty("height", `${String(to)}px`);
    await shortSettled();
    ctx.scroll.scrollToBottom();
    await frame();
    await frame();

    expect(rowEdges(term).top).toBeCloseTo(BAND, 0);
    expect(ctx.render.computeSize().rows).toBe(Math.floor((to - 2 * BAND) / CELL));
  });
});
