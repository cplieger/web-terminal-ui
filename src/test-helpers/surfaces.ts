// A recording consumer for CreateTerminalOptions' toast and announce: a test
// passes `options` and reads back what the terminal raised and spoke.

import type { CreateTerminalOptions } from "../kernel/types.js";

type Politeness = "polite" | "assertive";
type ToastRequest = Parameters<NonNullable<CreateTerminalOptions["toast"]>>[0];

interface RaisedToast {
  readonly message: string;
  readonly ms: number | undefined;
  readonly sticky: boolean | undefined;
  readonly busy: boolean | undefined;
  readonly severity: ToastRequest["severity"];
  /** Every `update` the terminal made, in order. */
  readonly updates: string[];
  dismissed: boolean;
}

interface Spoken {
  readonly message: string;
  readonly politeness: Politeness | undefined;
}

export interface Surfaces {
  readonly options: Required<Pick<CreateTerminalOptions, "toast" | "announce">>;
  readonly toasts: RaisedToast[];
  readonly spoken: Spoken[];
  /** Every toast message raised, in order (updates excluded). */
  toastMessages(): string[];
  /** The severity of the last toast raised with `message`; throws when none was. */
  severityOf(message: string): ToastRequest["severity"];
  /** The latest toast's current text, "" once it is dismissed or when none was
   *  raised: a newer toast replaces an older one, as a single toast surface does. */
  shownToast(): string;
  /** Every message spoken at `politeness`, "polite" covering an omitted one. */
  spokenAt(politeness?: Politeness): string[];
  /** The last message spoken at `politeness`, "" when none. */
  lastSpoken(politeness?: Politeness): string;
}

export function recordingSurfaces(): Surfaces {
  const toasts: RaisedToast[] = [];
  const spoken: Spoken[] = [];
  const spokenAt = (politeness: Politeness = "polite"): string[] =>
    spoken.filter((s) => (s.politeness ?? "polite") === politeness).map((s) => s.message);
  return {
    toasts,
    spoken,
    options: {
      toast(t) {
        const raised: RaisedToast = {
          message: t.message,
          ms: t.ms,
          sticky: t.sticky,
          busy: t.busy,
          severity: t.severity,
          updates: [],
          dismissed: false,
        };
        toasts.push(raised);
        return {
          update(message) {
            raised.updates.push(message);
          },
          dismiss() {
            raised.dismissed = true;
          },
        };
      },
      announce(message, politeness) {
        spoken.push({ message, politeness });
      },
    },
    toastMessages: () => toasts.map((t) => t.message),
    severityOf(message) {
      const raised = toasts.findLast((t) => t.message === message);
      if (raised === undefined) {
        throw new Error(`no toast "${message}" was raised`);
      }
      return raised.severity;
    },
    shownToast() {
      const last = toasts.at(-1);
      if (last === undefined || last.dismissed) {
        return "";
      }
      return last.updates.at(-1) ?? last.message;
    },
    spokenAt,
    lastSpoken: (politeness) => spokenAt(politeness).at(-1) ?? "",
  };
}

const byRoot = new WeakMap<HTMLElement, Surfaces>();

/** `recordingSurfaces()`, kept for `surfacesOf(root)`: for a mount helper whose
 *  callers hold only the root. */
export function recordingSurfacesFor(root: HTMLElement): Surfaces {
  const surfaces = recordingSurfaces();
  byRoot.set(root, surfaces);
  return surfaces;
}

/** The surfaces `recordingSurfacesFor` made for `root`. */
export function surfacesOf(root: HTMLElement): Surfaces {
  const surfaces = byRoot.get(root);
  if (!surfaces) {
    throw new Error("no recording surfaces were made for this root");
  }
  return surfaces;
}
