/**
 * The settings of a page, laid over its terminal: a button at the end of the tab bar
 * opens them, the programs go on meanwhile, and closing them shows the same screen. The
 * first thing in them is this library's own, the text size of this device. Once an app adds
 * sections, the list of them, the search and the forms are `@cplieger/ui/settings`, loaded
 * when somebody opens the settings for the first time.
 *
 * @module
 */

import type { FormSection, OwnSection, SettingsPage } from "@cplieger/ui/settings";
import type { SettingsMenuApi, ShellContext, TerminalFeature } from "../kernel/types.js";
import { DEFAULT_TEXT_SIZE, TEXT_SIZES } from "../kernel/text-size.js";
import { fromHTML } from "./dom.js";

/** A section of `@cplieger/ui/settings`: a form from its calls and fields, or a part of
 *  the page that the app draws itself. */
export type SettingsSection = FormSection | OwnSection;

export interface SettingsMenuOptions {
  /** The app's sections, after the one for this device, in the order they stand. */
  readonly sections?: readonly SettingsSection[];
}

const CLOSE_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>`;
const DIALOG_HTML = `
<dialog class="wt-settings cp" aria-label="Settings">
  <header class="wt-settings-head">
    <h1>Settings</h1>
    <button type="button" class="wt-btn wt-settings-close" aria-label="Close the settings">${CLOSE_SVG}</button>
  </header>
  <div class="wt-settings-body"></div>
</dialog>`;

const DEVICE_HTML = `
<div>
  <div class="wt-settings-row">
    <div>
      <strong id="wt-text-size-label">Text size</strong>
      <p>For the terminals on this device. Other devices keep their own.</p>
    </div>
    <div class="wt-settings-steps" role="group" aria-labelledby="wt-text-size-label">
      <button type="button" class="cp-button" data-step="-1" aria-label="Smaller text">A&minus;</button>
      <output></output>
      <button type="button" class="cp-button" data-step="1" aria-label="Larger text">A+</button>
      <button type="button" class="cp-button" data-step="0">Back to ${String(DEFAULT_TEXT_SIZE)} px</button>
    </div>
  </div>
  <pre class="wt-settings-sample" aria-hidden="true">$ git status
On branch main
nothing to commit, working tree clean</pre>
</div>`;

function pick(from: ParentNode, selector: string): HTMLElement {
  const el = from.querySelector<HTMLElement>(selector);
  if (el === null) {
    throw new Error(`web-terminal-ui: the settings have no ${selector}`);
  }
  return el;
}

function drawDevice(box: HTMLElement, shell: ShellContext): { changed: () => void } {
  const el = fromHTML(box.ownerDocument, DEVICE_HTML);
  const value = pick(el, "output");
  const sample = pick(el, ".wt-settings-sample");
  const steps = [...el.querySelectorAll<HTMLButtonElement>("[data-step]")];
  const after = (by: number): number | undefined =>
    by === 0 ? DEFAULT_TEXT_SIZE : TEXT_SIZES[TEXT_SIZES.indexOf(shell.textSize()) + by];
  function paint(): void {
    const px = shell.textSize();
    value.textContent = `${String(px)} px`;
    sample.style.fontSize = `${String(px)}px`;
    for (const btn of steps) {
      const to = after(Number(btn.dataset["step"]));
      // Not `disabled`, which would drop the focus of whoever pressed it by keyboard.
      btn.setAttribute("aria-disabled", String(to === undefined || to === px));
    }
  }
  for (const btn of steps) {
    btn.addEventListener("click", () => {
      const to = after(Number(btn.dataset["step"]));
      if (to !== undefined) {
        shell.setTextSize(to);
        paint();
      }
    });
  }
  paint();
  box.append(el);
  return { changed: paint };
}

/** Build the settings feature. Give it to the tabs, which draw the button
 *  (`TabsOptions.settings`, and `settings` of both tabbed presets); a page without tabs
 *  calls `open` from a control of its own. */
export function settingsMenu(opts: SettingsMenuOptions = {}): TerminalFeature<SettingsMenuApi> {
  return {
    name: "settingsMenu",
    scope: "shell",
    setup(ctx) {
      const { shell } = ctx;
      const { sections = [] } = opts;
      const doc = shell.root.ownerDocument;
      const life = new AbortController();
      const dialog = fromHTML(doc, DIALOG_HTML) as HTMLDialogElement;
      const body = pick(dialog, ".wt-settings-body");
      shell.root.append(dialog);
      // The section that was asked for and is not shown yet; the last call counts.
      let wanted: string | undefined;
      let hasSection = false;
      const close = (): void => {
        wanted = undefined;
        dialog.close();
      };
      const closeButton = pick(dialog, ".wt-settings-close");
      closeButton.addEventListener("click", close);

      let page: Promise<Pick<SettingsPage, "changed" | "show">> | null = null;
      function load(): NonNullable<typeof page> {
        if (page === null && sections.length === 0) {
          body.replaceChildren(fromHTML(doc, `<p class="wt-settings-note" role="status"></p>`));
          const note = pick(body, ".wt-settings-note");
          const device = drawDevice(body, shell);
          page = Promise.resolve({
            changed() {
              note.textContent = "";
              device.changed();
            },
            show({ section = "device" } = {}) {
              note.textContent =
                section === "device" ? "" : "This page of the settings is not there any more.";
            },
          });
        }
        page ??= import("@cplieger/ui/settings").then(({ settings }) => {
          body.replaceChildren();
          return settings(body, {
            sections: [
              {
                name: "device",
                label: "This device",
                terms: ["Text size"],
                open: (box) => drawDevice(box, shell),
              },
              ...sections,
            ],
            words: { search: "Search" },
            signal: life.signal,
          });
        });
        return page;
      }
      function show(): void {
        if (page === null) {
          if (body.contains(doc.activeElement)) {
            closeButton.focus(); // "Try again" goes
          }
          body.replaceChildren(fromHTML(doc, `<p role="status">Loading…</p>`));
        }
        load().then(
          (p) => {
            p.changed("device"); // the page may have set another size meanwhile
            if (dialog.open && (wanted !== undefined || !hasSection)) {
              p.show(wanted === undefined ? {} : { section: wanted });
              hasSection = true;
              wanted = undefined;
            }
          },
          (err: unknown) => {
            page = null;
            console.error("web-terminal-ui: the settings could not be loaded", err);
            const again = fromHTML(
              doc,
              `<div role="alert"><p>The settings could not be loaded. If it fails again, reload the page.</p><button type="button" class="cp-button">Try again</button></div>`,
            );
            pick(again, "button").addEventListener("click", show);
            body.replaceChildren(again);
          },
        );
      }
      return {
        api: {
          open(section) {
            if (life.signal.aborted) {
              return;
            }
            if (!dialog.open) {
              dialog.showModal();
            }
            wanted = section ?? wanted;
            show();
          },
          close,
        },
        teardown() {
          life.abort();
          close(); // first, so that the browser gives the focus back
          dialog.remove();
        },
      };
    },
  };
}
