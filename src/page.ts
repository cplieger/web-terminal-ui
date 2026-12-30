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
import { pictures, type PicturesOptions } from "./features/pictures.js";
import { settingsMenu } from "./features/settings-menu.js";
import { hideVisually } from "./kernel/a11y.js";
import { createTerminal } from "./kernel/kernel.js";
import { clearLocalScrollback, localScrollbackStorage } from "./kernel/scrollback-storage.js";
import type { TerminalServer } from "./kernel/server.js";
import { LOADING_OVERLAY_CLASSES, type PublicThemeToken } from "./kernel/style-contract.js";
import type { CreateTerminalOptions, TerminalHandle } from "./kernel/types.js";
import { buildTabbed } from "./presets/tabbed.js";

/** What an app says about its terminal page. All of it but `server` is plain data. */
export interface PageOptions {
  /** The name of the app, which is the page's heading for a screen reader. */
  readonly name: string;
  /** Every tab runs a program that reports what it is doing, as an agent does, so each tab
   *  shows its activity dot from the start. */
  readonly agents?: boolean;
  /** The page serves the status variants of its icons; `docs/tabs.md` names the files. */
  readonly statusIcons?: boolean;
  /** Keep the last lines of each terminal in this browser, for the next load of the page.
   *  Without it nothing is kept, and what an earlier load kept is deleted. */
  readonly keepLines?: boolean;
  /** Where a pasted picture goes. Without it only text is pasted. */
  readonly pictures?: PicturesOptions;
  /** The app's colors. The accent also colors the loading screen. */
  readonly theme?: Readonly<Partial<Record<PublicThemeToken, string>>>;
  /** The terminals in an API of the app's own, in place of `/ws` and `/api/sessions`. */
  readonly server?: TerminalServer;
}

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

function loadingScreen(doc: Document, accent: string | undefined): HTMLElement {
  const screen = doc.createElement("div");
  screen.className = LOADING_OVERLAY_CLASSES.overlay;
  screen.setAttribute("role", "status");
  screen.setAttribute("aria-label", "Loading");
  if (accent !== undefined) {
    screen.style.setProperty("--wt-loading-accent", accent);
  }
  const bar = doc.createElement("div");
  bar.className = LOADING_OVERLAY_CLASSES.bar;
  bar.setAttribute("aria-hidden", "true");
  screen.append(bar);
  return screen;
}

/** Makes `root`, an element that holds nothing yet, the whole page of an app. Call it once. */
export function start(root: HTMLElement, options: PageOptions): TerminalHandle {
  const { name, agents, statusIcons, keepLines, theme = {}, server } = options;
  const doc = root.ownerDocument;
  const heading = doc.createElement("h1");
  heading.textContent = name;
  hideVisually(heading);
  const main = doc.createElement("main");
  const loading = loadingScreen(doc, theme["--accent"]);
  root.replaceChildren(heading, main, loading);

  if (keepLines !== true) {
    clearLocalScrollback();
  }
  installAnnouncer();
  return createTerminal(main, {
    features: () =>
      buildTabbed(agents === true, {
        attentionIcons: statusIcons === true,
        settings: settingsMenu(),
        ...(options.pictures === undefined ? {} : { pictures: pictures(options.pictures) }),
      }),
    split: true,
    loading,
    announce,
    toast: raiseToast,
    theme,
    ...(keepLines === true ? { persistScrollback: localScrollbackStorage() } : {}),
    ...(server === undefined ? {} : { server }),
  });
}
