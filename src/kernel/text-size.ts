// The text size of the terminals, kept on this device.

/** Each size on offer with the height of its row, both in CSS pixels. At these pairs
 *  blocks and box drawing join from row to row and from cell to cell, measured in
 *  Chromium, Firefox and WebKit at 1 to 3 device pixels for one. The font of those glyphs
 *  is cut for 14 at 17, and other pairs near them leave seams. The largest is
 *  twice the default, as far as WCAG 1.4.4 wants text to grow. */
const ROW_OF: ReadonlyMap<number, number> = new Map([
  [12, 15],
  [14, 17],
  [16, 20],
  [18, 22],
  [20, 24],
  [24, 29],
  [28, 34],
]);

export const TEXT_SIZES: readonly number[] = [...ROW_OF.keys()];
export const DEFAULT_TEXT_SIZE = 14;
const KEY = "wt-text-size";

/** Writes the size on `root`, over the default that `.wt-root` declares for both tokens. */
export function applyTextSize(root: HTMLElement, px: number): void {
  const row = px === DEFAULT_TEXT_SIZE ? undefined : ROW_OF.get(px);
  root.style.setProperty("--wt-text-size", row === undefined ? "" : `${String(px)}px`);
  root.style.setProperty("--wt-row-height", row === undefined ? "" : `${String(row)}px`);
}

/** The size this device kept, or the default where it kept none that is on offer. */
export function keptTextSize(win: Window): number {
  try {
    const kept = win.localStorage.getItem(KEY);
    return TEXT_SIZES.find((px) => String(px) === kept) ?? DEFAULT_TEXT_SIZE;
  } catch {
    return DEFAULT_TEXT_SIZE; // a browser may refuse the store
  }
}

export function keepTextSize(win: Window, px: number): void {
  try {
    win.localStorage.setItem(KEY, String(px));
  } catch {
    /* the size then holds until the page goes */
  }
}
