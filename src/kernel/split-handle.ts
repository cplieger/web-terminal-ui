import { enhanceSplitter, type Splitter } from "@cplieger/ui/splitter";
import { clampRatio, SPLIT_GUTTER_PX } from "./layout-policy.js";
import { windowOf } from "./realm.js";
import { setAttr } from "./attr.js";
import type { PaneSide, ShellContext, SplitState, Unsubscribe } from "./types.js";

/** At most one resize pair per this interval while a drag or a held key moves
 *  the divider; the engine drops a size equal to the last sent. */
const RESIZE_INTERVAL_MS = 100;
/** One arrow press moves the divider this far: two fallback cells of 8 px. */
const KEY_STEP_PX = 16;
/** Pointer travel past a pane's minimum width that holds the pane AT the
 *  minimum, so a drag can set it; only past this does a release close. */
const GRACE_PX = 120;

/** The handle as the shell holds it. */
export interface SplitHandle {
  /** The `role="separator"` element, kept between the two pane roots. */
  readonly element: HTMLElement;
  dispose(): void;
}

/** What the handle reads off the shell: the root it measures, the controller it
 *  drives, and the panes it resizes. */
export type SplitHandleShell = Pick<ShellContext, "root" | "split" | "panes">;

interface Limits {
  readonly min: number;
  readonly max: number;
}

function clamp01(value: number): number {
  return Math.min(Math.max(value, 0), 1);
}

/** The grip handle between the two panes: `@cplieger/ui/splitter` over the left
 *  pane's share, which a pointer drags and the arrow keys, Home and End move.
 *  `leftPaneId` names the pane root on the left now. The caller places the
 *  element between the pane roots; the stylesheet shows it only while the split
 *  is open and not collapsed. Transactional: a throw during construction
 *  releases the subscription and the listeners taken before it. */
export function createSplitHandle(shell: SplitHandleShell, leftPaneId: () => string): SplitHandle {
  const root = shell.root;
  const doc = root.ownerDocument;
  const win = windowOf(doc);
  const split = shell.split;
  const own = new AbortController();

  const el = doc.createElement("div");
  el.className = "wt-split-handle";
  el.setAttribute("role", "separator");
  // Named after the pane whose size it reports, as the window splitter pattern
  // asks; the panes' own descriptions say "Left terminal" too.
  el.setAttribute("aria-label", "Left terminal");
  el.setAttribute("aria-controls", leftPaneId());

  /** The pane row minus the gutter: the width the ratio is a share of. */
  const span = (): number => Math.max(root.clientWidth - SPLIT_GUTTER_PX, 0);
  const size = (): number => split.state().ratio * span();
  const limits = (): Limits => {
    const width = root.clientWidth;
    return { min: clampRatio(0, width) * span(), max: clampRatio(1, width) * span() };
  };
  const percent = (px: number): string =>
    String(Math.round(clamp01(px / Math.max(span(), 1)) * 100));

  let lastSentAt = -Infinity;
  let trailing: number | null = null;
  function announceNow(): void {
    lastSentAt = win.Date.now();
    for (const pane of shell.panes()) {
      pane.announceSize();
    }
  }
  function cancelTrailing(): void {
    if (trailing !== null) {
      win.clearTimeout(trailing);
      trailing = null;
    }
  }
  function announceThrottled(): void {
    const elapsed = win.Date.now() - lastSentAt;
    if (elapsed >= RESIZE_INTERVAL_MS) {
      cancelTrailing();
      announceNow();
      return;
    }
    trailing ??= win.setTimeout(() => {
      trailing = null;
      announceNow();
    }, RESIZE_INTERVAL_MS - elapsed);
  }
  function flushAnnounce(): void {
    cancelTrailing();
    announceNow();
  }

  // The size and range the splitter read at the press of the drag under way,
  // which it keeps for the whole drag whatever the row's width does, and the
  // span then. `dipped`: the drag has been past the grace.
  let press: {
    readonly id: number;
    readonly px: number;
    readonly span: number;
    readonly limits: Limits;
    dipped: boolean;
  } | null = null;
  let gesture: AbortController | null = null;
  function endPress(): void {
    gesture?.abort();
    gesture = null;
    press = null;
  }
  // The splitter reports nothing when it ends a drag that sits at the press
  // size, which after a mid-drag resize is not the committed share.
  function revert(): void {
    const { ratio, committedRatio } = split.state();
    if (ratio !== clampRatio(committedRatio, root.clientWidth)) {
      split.setRatio(committedRatio, true);
      announceThrottled();
    }
  }
  // A re-press by the dragging pointer reverts before the splitter's listener
  // on the handle reads the new drag's start, so the capture phase.
  function onRepress(e: PointerEvent): void {
    if (e.target === el && press?.id === e.pointerId) {
      revert();
    }
  }
  // On the root, so it runs after the splitter's listener on the handle has
  // started the drag, and its window listeners after the splitter's own. It
  // follows the splitter's rules for which press starts a drag and which events
  // end one.
  function onPress(e: PointerEvent): void {
    if (e.target !== el) {
      return;
    }
    if (press !== null) {
      if (press.id !== e.pointerId) {
        return;
      }
      endPress();
    }
    if (e.button !== 0 || !e.isPrimary) {
      return;
    }
    press = { id: e.pointerId, px: size(), span: span(), limits: limits(), dipped: false };
    gesture = new AbortController();
    const opts = { passive: true, signal: gesture.signal };
    const end = (ev: PointerEvent): void => {
      if (ev.pointerId === press?.id) {
        revert();
        endPress();
      }
    };
    win.addEventListener("pointerup", end, opts);
    win.addEventListener("pointercancel", end, opts);
    win.addEventListener(
      "pointermove",
      (ev) => {
        if (ev.buttons === 0) {
          end(ev);
        }
      },
      opts,
    );
  }

  // The splitter reports the press size back once it has stopped the drag (a
  // cancel, a lost release), and commits it after a drag past the grace that
  // ends inside the range. That is the committed share, set as itself rather
  // than rebuilt from px against the width now, so a row resized during the
  // drag keeps the share the person chose. A live frame or a plain release at
  // the press size, after such a resize, is where the pointer is.
  function keepsCommitted(px: number, commit: boolean): boolean {
    if (px !== press?.px) {
      return false;
    }
    if (span() === press.span) {
      return true;
    }
    return commit ? press.dipped : !el.hasAttribute("data-cp-dragging");
  }
  // The size the splitter is reporting, whose values it has written already.
  let reported: number | null = null;
  function report(px: number, commit: boolean): void {
    const state = split.state();
    reported = px;
    try {
      if (keepsCommitted(px, commit)) {
        split.setRatio(state.committedRatio, true);
      } else {
        split.setRatio(clamp01(px / span()), commit);
      }
    } finally {
      reported = null;
    }
  }
  // Enter asks to close the left pane too, with it at its minimum or more; a
  // close is only a drag released past the grace.
  function onCollapse(pane: "primary" | "secondary"): boolean {
    const px = size();
    const { min, max } = limits();
    if (pane === "primary" ? px >= min - GRACE_PX : px <= max + GRACE_PX) {
      return false;
    }
    const side: PaneSide = pane === "primary" ? "left" : "right";
    return split.closeSide(side);
  }

  let splitter: Splitter | null = null;
  let shown = "";
  const values = (): string => {
    const { min, max } = limits();
    return `${String(size())} ${String(min)} ${String(max)}`;
  };
  function enhance(): void {
    splitter = enhanceSplitter(el, {
      orientation: "vertical",
      primary: "before",
      size,
      limits,
      onMove(px) {
        if (press !== null && el.hasAttribute("data-cp-collapsing")) {
          press.dipped = true;
        }
        report(px, false);
        announceThrottled();
      },
      onCommit(px) {
        report(px, true);
        flushAnnounce();
      },
      step: KEY_STEP_PX,
      valueText: percent,
      collapse: { grace: GRACE_PX, onCollapse },
      signal: own.signal,
    });
    shown = values();
  }

  let usable = false;
  function paint(state: SplitState): void {
    setAttr(el, "data-faces", state.selected);
    setAttr(el, "aria-controls", leftPaneId());
    const live = state.open && !state.collapsed;
    if (usable && !live) {
      // The splitter has no cancel: a second enhance replaces the first, ending
      // a press or a drag with no call, so the release decides nothing.
      cancelTrailing();
      endPress();
      enhance();
    }
    usable = live;
    const now = values();
    if (now !== shown) {
      shown = now;
      // A drag past the row's edge reports a size the pane cannot take, and a
      // drag frame after the row resized writes the range read at the press.
      const lim = limits();
      if (
        reported === null ||
        Math.round(size()) !== Math.round(reported) ||
        (press !== null && (lim.min !== press.limits.min || lim.max !== press.limits.max))
      ) {
        splitter?.refresh();
      }
    }
  }

  let offChange: Unsubscribe = () => undefined;
  function dispose(): void {
    own.abort();
    endPress();
    cancelTrailing();
    offChange();
    el.remove();
  }
  try {
    enhance();
    root.addEventListener("pointerdown", onRepress, {
      capture: true,
      passive: true,
      signal: own.signal,
    });
    root.addEventListener("pointerdown", onPress, { passive: true, signal: own.signal });
    paint(split.state());
    offChange = split.onChange(paint);
  } catch (err) {
    dispose();
    throw err;
  }

  return { element: el, dispose };
}
