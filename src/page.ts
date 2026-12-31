/**
 * The terminal as the whole page of an app. `start` puts together what a full page needs
 * around `createTerminal`: tabs, split view, the settings menu, toasts, what a screen reader
 * hears and the loading screen. It brings its stylesheet and fonts along, so it is for a page
 * that a bundler with support for CSS builds.
 *
 * @module
 */

// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- the ambient module of a stylesheet, which no import can bring to a consumer
/// <reference path="./css.d.ts" />
import "../css/bundles/page.css";

import { announce, installAnnouncer } from "@cplieger/ui/announce";
import { toast } from "@cplieger/ui/toast";
import { pictures, type PicturesOptions, type StorePicture } from "./features/pictures.js";
import { settingsMenu, type SettingsSection } from "./features/settings-menu.js";
import { hideVisually } from "./kernel/a11y.js";
import { createTerminal } from "./kernel/kernel.js";
import { clearLocalScrollback, localScrollbackStorage } from "./kernel/scrollback-storage.js";
import type { CallOptions, ServerAnswer, TerminalServer } from "./kernel/server.js";
import { LOADING_OVERLAY_CLASSES, type PublicThemeToken } from "./kernel/style-contract.js";
import type { CreateTerminalOptions, TerminalHandle } from "./kernel/types.js";
import { buildTabbed } from "./presets/tabbed.js";

/** What an app says about its terminal page, all of it plain data. */
export interface PageOptions {
  /** The name of the app, which is the page's heading for a screen reader. */
  readonly name: string;
  /** Every tab runs a program that reports what it is doing, as an agent does, so each tab
   *  shows its activity dot from the start. */
  readonly agents?: boolean;
  /** Keep the last lines of each terminal in this browser, for the next load of the page.
   *  Without it nothing is kept, and what an earlier load kept is deleted. The end of a
   *  sign-in deletes it too. */
  readonly persistScrollback?: boolean;
  /** Whether a program may write to the clipboard, true by default; see `docs/input.md`. */
  readonly programCopy?: boolean;
  /** Where a pasted picture goes. Without it only text is pasted. */
  readonly pictures?: PagePictures;
  /** The app's colors. The accent also colors the loading screen. */
  readonly theme?: Readonly<Partial<Record<PublicThemeToken, string>>>;
}

/** Where a pasted picture goes: `store` is an address, or `call` the function of the app's
 *  client for a call that takes the picture as its body and answers its `path`. */
export type PagePictures = Omit<PicturesOptions, "store"> &
  ({ readonly store: string } | { readonly call: string });

/** The app's own API, in place of `/ws` and `/api/sessions`. An app built with
 *  `@cplieger/pages` hands it over by itself. */
export interface PageServer {
  /** The generated client, with the calls of the engine's `terminalwire`. */
  readonly client: Readonly<Record<string, unknown>>;
  readonly lists?: TerminalServer["lists"];
  /** In an app where people sign in. */
  readonly account?: PageAccount;
}

export interface PageAccount {
  /** Call it when a sign-in has ended: it resolves once the same person is there again. */
  readonly ended: () => Promise<void>;
  /** Whether nobody may see the page now: it says and keeps nothing then. */
  readonly isAway: () => boolean;
  /** How the key of everything begins that is kept in `localStorage` for this person. The
   *  app deletes it when the sign-in ends. */
  readonly keptUnder: string;
  /** What a person sets about their sign-in, for the settings of the page. */
  readonly sections?: readonly SettingsSection[];
}

/** `server` as the terminal takes it, or nothing where the app's API has no terminals: they
 *  are at `/ws` and `/api/sessions` then. With accounts they have to be in the API, which says
 *  when a sign-in has ended. */
function terminalsOf(
  { client, lists, account }: PageServer,
  mayKeepLines: (may: boolean) => void,
): TerminalServer | undefined {
  const hasTerminals = typeof client["terminalsAll"] === "function";
  if (!hasTerminals && account === undefined) {
    return undefined;
  }
  if (!hasTerminals || lists === undefined) {
    throw new Error("web-terminal-ui: the app's API has no terminals, or no live lists");
  }
  return {
    calls: client as unknown as TerminalServer["calls"],
    lists,
    mayKeepLines,
    ...(account === undefined ? {} : { signedOut: account.ended }),
  };
}

type PictureCall = (
  args: { readonly body: Blob; readonly bodyType: string },
  options: CallOptions,
) => Promise<ServerAnswer<{ readonly path: string }>>;

function picturesOf(
  options: PagePictures,
  client: PageServer["client"],
  isAway: () => boolean,
): PicturesOptions {
  if ("store" in options) {
    return options;
  }
  const { call, ...rest } = options;
  const add = Object.hasOwn(client, call) ? client[call] : undefined;
  if (typeof add !== "function") {
    throw new Error(`web-terminal-ui: pictures: the app's API has no "${call}"`);
  }
  // A paste belongs to the sign-in in which it was made: once that has ended, no picture
  // follows and no path is typed.
  const store: StorePicture = async (picture, signal) => {
    const args = { body: picture, bodyType: picture.type };
    const answer = isAway() ? null : await (add as PictureCall).call(client, args, { signal });
    if (answer === null || isAway()) {
      return { status: 401 };
    }
    return answer.ok ? answer.data : { status: answer.status };
  };
  return { ...rest, store };
}

/** The handle of a message that nobody may see. */
const UNSAID = { update: (): void => undefined, dismiss: (): void => undefined };

const raiseToast: NonNullable<CreateTerminalOptions["toast"]> = ({
  message,
  ms,
  sticky,
  busy,
  severity,
}) => {
  const rest = {
    ...(severity === undefined ? {} : { kind: severity }),
    ...(ms === undefined ? {} : { life: ms }),
    ...(sticky === undefined ? {} : { sticky }),
    ...(busy === undefined ? {} : { busy }),
  };
  const handle = toast({ ...rest, title: message });
  return {
    // An update replaces every option of the toast, so the others come again.
    update: (next) => {
      handle.update({ ...rest, title: next });
    },
    dismiss: () => {
      handle.dismiss();
    },
  };
};

function loadingScreen(doc: Document): HTMLElement {
  const screen = doc.createElement("div");
  screen.className = LOADING_OVERLAY_CLASSES.overlay;
  screen.setAttribute("role", "status");
  screen.setAttribute("aria-label", "Loading");
  const bar = doc.createElement("div");
  bar.className = LOADING_OVERLAY_CLASSES.bar;
  bar.setAttribute("aria-hidden", "true");
  screen.append(bar);
  return screen;
}

/** What stands in the page: the heading, the place of the terminal and the loading screen,
 *  which is the page's own where it has one already. */
function furnish(
  root: HTMLElement,
  name: string,
  accent: string | undefined,
): { main: HTMLElement; loading: HTMLElement } {
  const doc = root.ownerDocument;
  const heading = doc.createElement("h1");
  heading.textContent = name;
  hideVisually(heading);
  const main = doc.createElement("main");
  const loading =
    root.querySelector<HTMLElement>(`.${LOADING_OVERLAY_CLASSES.overlay}`) ?? loadingScreen(doc);
  if (accent !== undefined) {
    loading.style.setProperty("--wt-loading-accent", accent);
  }
  root.replaceChildren(heading, main, loading);
  return { main, loading };
}

/** Makes `target`, an element or a selector for one, the whole page of an app. The element
 *  holds nothing yet, or the loading screen. Call it once: a second call throws and leaves
 *  the page as it is. When the element is missing, or something else ends the start, the
 *  page shows the panel of `createTerminal` with its Reload button. */
export function start(
  target: HTMLElement | string,
  options: PageOptions,
  server?: PageServer,
): TerminalHandle {
  const { name, agents, persistScrollback, programCopy, theme = {} } = options;
  const root = typeof target === "string" ? document.querySelector<HTMLElement>(target) : target;
  // With a terminal in it already, `createTerminal` refuses, and nothing is touched before.
  const free = root?.querySelector(".wt-root") === null;
  const made = root !== null && free ? furnish(root, name, theme["--accent"]) : null;

  const account = server?.account;
  const isAway = (): boolean => account?.isAway() === true;
  const own = account === undefined ? {} : { prefix: `${account.keptUnder}wt.scrollback.` };
  const doesKeep = persistScrollback === true;
  let mayKeep = true;
  if (!doesKeep || account !== undefined) {
    // With accounts, what stands under no person's key is from before there were any.
    clearLocalScrollback();
  }
  if (!doesKeep) {
    clearLocalScrollback(own);
  }
  installAnnouncer();
  const kept = doesKeep ? localScrollbackStorage(own) : undefined;
  const terminals =
    server === undefined
      ? undefined
      : terminalsOf(server, (may) => {
          mayKeep = may;
          if (!may) {
            clearLocalScrollback(own);
          }
        });
  return createTerminal(made?.main ?? target, {
    features: () =>
      buildTabbed(agents === true, {
        attentionIcons: "drawn",
        settings: settingsMenu({ sections: account?.sections ?? [] }),
        ...(programCopy === undefined ? {} : { programCopy }),
        ...(options.pictures === undefined
          ? {}
          : { pictures: pictures(picturesOf(options.pictures, server?.client ?? {}, isAway)) }),
      }),
    split: true,
    announce: (...words) => {
      if (!isAway()) {
        announce(...words);
      }
    },
    toast: (message) => (isAway() ? UNSAID : raiseToast(message)),
    theme,
    ...(made === null ? {} : { loading: made.loading }),
    ...(kept === undefined
      ? {}
      : {
          persistScrollback: {
            ...kept,
            save: (session, entry) => {
              if (mayKeep && !isAway()) {
                kept.save(session, entry);
              }
            },
          },
        }),
    ...(terminals === undefined ? {} : { server: terminals }),
  });
}
