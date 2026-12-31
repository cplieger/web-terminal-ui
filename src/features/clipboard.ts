import { windowOf } from "../kernel/realm.js";
import { selectionTextWithin } from "../kernel/selection.js";
import { isShortcutLetter } from "../kernel/shortcut-letter.js";
import type { TerminalFeature } from "../kernel/types.js";

// A program that retries a refused copy would otherwise re-toast and re-announce
// it on every attempt; each refusal from its session inside the window extends it.
const REFUSAL_QUIET_MS = 10_000;

/** The value a peer reads through `ctx.use(clipboard())`. Both members are
 *  fire-and-forget: the outcome reaches the user as a toast, never the caller.
 *  Outside a secure context (`navigator.clipboard` absent) they toast
 *  "Clipboard unavailable" and do nothing. */
export interface ClipboardApi {
  /** Write text to the system clipboard. */
  copy(text: string): void;
  /** Read the system clipboard and paste it through the sanitizing funnel. */
  paste(): void;
}

/** What became of the pictures of a paste. */
export type StoredPictures =
  | { readonly ok: true; readonly paths: readonly string[] }
  | { readonly ok: false; readonly tooLarge: boolean };

/** Where the pictures of a paste go: what `pictures(...)` of
 *  `@cplieger/web-terminal-ui/features/pictures` returns. */
export interface PicturePaste {
  /** How many pictures of one paste are stored. */
  readonly maxFiles: number;
  /** The pictures of a paste event, none for a paste of text. */
  inEvent(data: DataTransfer | null): readonly Blob[];
  /** The pictures on the clipboard, or its text when it holds none. */
  inClipboard(clip: Clipboard): Promise<readonly Blob[] | string>;
  /** Store them and answer the path of each. Never rejects. */
  store(pictures: readonly Blob[], signal: AbortSignal): Promise<StoredPictures>;
}

/** Options for the clipboard feature. */
export interface ClipboardOptions {
  /** Let a program in the terminal write to the system clipboard with OSC 52 (default
   *  true). With false its copies are ignored in silence; the user's own copy and
   *  paste stay. */
  readonly programCopy?: boolean;
  /** Store a pasted picture and type its path at the prompt. Without it a picture pastes
   *  nothing. */
  readonly pictures?: PicturePaste;
}

/** Build the clipboard feature: Ctrl+Shift+C copies the browser selection,
 *  Ctrl+Shift+V pastes, a plain Ctrl+V is consumed WITHOUT preventDefault so the
 *  browser's own paste event reaches the hidden textarea, an application's OSC 52
 *  copy is mirrored to the system clipboard, one the server refused as too large
 *  toasts that the clipboard is unchanged, and a native copy of a selection inside the
 *  terminal toasts "Copied". Absent, inbound OSC 52 is a no-op. */
export function clipboard(opts: ClipboardOptions = {}): TerminalFeature<ClipboardApi> {
  return {
    name: "clipboard",
    setup(ctx) {
      const surface = ctx.surface();
      const doc = ctx.shell.root.ownerDocument;
      const win = windowOf(doc);
      /** Write `text`, toasting the outcome only while `current()` still holds. */
      function write(text: string, current: () => boolean): void {
        // A property access on navigator.clipboard throws outside a secure context.
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- undefined outside secure contexts
        if (!win.navigator.clipboard) {
          ctx.toast("Clipboard unavailable", undefined, "warning");
          return;
        }
        win.navigator.clipboard
          .writeText(text)
          .then(() => {
            if (current()) {
              ctx.toast("Copied", undefined, "success");
            }
          })
          .catch(() => {
            if (current()) {
              ctx.toast("Copy failed", undefined, "warning");
            }
          });
      }

      function copy(text: string): void {
        write(text, () => true);
      }

      // A single terminal has no id that would change with its shell.
      let shells = 0;
      ctx.on("connection:state", (state) => {
        if (state === "restarted") {
          shells++;
        }
      });

      /** Whether what a wait ends with still belongs to the shell the user asked in, and
       *  not to one shown or started meanwhile. */
      function sameShell(): () => boolean {
        const session = ctx.session.id;
        const shell = shells;
        return () => ctx.session.id === session && shells === shell;
      }

      const life = new AbortController();
      ctx.defer(() => {
        life.abort();
      });

      async function insert(
        taker: PicturePaste,
        found: readonly Blob[],
        current: () => boolean,
      ): Promise<void> {
        const stored = await taker.store(found.slice(0, taker.maxFiles), life.signal);
        if (life.signal.aborted) {
          return;
        }
        if (!stored.ok) {
          const why = stored.tooLarge ? "Image too large to paste" : "Image upload failed";
          ctx.toast(why, undefined, "warning");
          return;
        }
        if (!current()) {
          ctx.toast("Image uploaded but not inserted: the terminal changed", undefined, "warning");
          return;
        }
        // Typed, not bracketed, and no Enter: the user goes on writing around it.
        if (stored.paths.length > 0) {
          ctx.send(new TextEncoder().encode(`${stored.paths.join(" ")} `));
        }
        const skipped = found.length - taker.maxFiles;
        if (skipped > 0) {
          ctx.toast(
            `Skipped ${String(skipped)} ${skipped === 1 ? "image" : "images"}: over ${String(taker.maxFiles)} at once`,
            undefined,
            "warning",
          );
        }
      }

      function paste(): void {
        // Undefined outside a secure context, whatever the DOM types say.
        const clip = win.navigator.clipboard as Clipboard | undefined;
        if (clip === undefined) {
          ctx.toast("Clipboard unavailable", undefined, "warning");
          return;
        }
        const taker = opts.pictures;
        // The read can wait on the browser's permission prompt.
        const current = sameShell();
        const text = (): Promise<string> => clip.readText();
        // A read() that is refused or unknown leaves the text, as without pictures.
        (taker === undefined ? text() : taker.inClipboard(clip).catch(text))
          .then((found) => {
            if (!current()) {
              ctx.toast("Paste cancelled", undefined, "warning");
              return;
            }
            if (typeof found === "string") {
              ctx.paste(found);
            } else if (taker !== undefined) {
              void insert(taker, found, current);
            }
          })
          .catch(() => {
            ctx.toast("Paste blocked", undefined, "warning");
          });
      }

      /** Whether a paste with nothing focused is this pane's: only a terminal over the
       *  whole window may take one, in its selected pane, with no dialog open over it. */
      const ownsPage = (): boolean =>
        ctx.shell.layoutMode === "viewport" &&
        ctx.shell.panes().find(({ root }) => root.contains(surface))?.side ===
          ctx.shell.selected() &&
        doc.querySelector("dialog:modal") === null;

      const { pictures } = opts;
      if (pictures !== undefined) {
        // Ahead of the input's own listener, which pastes the text of the same event.
        doc.addEventListener(
          "paste",
          (ev) => {
            const { target } = ev;
            const here =
              target === doc.body
                ? ownsPage()
                : target instanceof win.Node && surface.contains(target);
            const found = here ? pictures.inEvent(ev.clipboardData) : [];
            if (found.length > 0) {
              ev.preventDefault();
              ev.stopPropagation();
              void insert(pictures, found, sameShell());
            }
          },
          { capture: true, signal: life.signal },
        );
      }

      ctx.registerKeydown((ev) => {
        // Consuming plain Ctrl+V without preventDefault stops the kernel mapping
        // it to \x16 while the native paste still flows into the textarea, so no
        // clipboard read and no Firefox clipboard-read popup.
        if (ev.ctrlKey && !ev.shiftKey && !ev.altKey && !ev.metaKey && isShortcutLetter(ev, "v")) {
          return true;
        }
        if (ev.ctrlKey && ev.shiftKey && !ev.altKey && !ev.metaKey) {
          if (isShortcutLetter(ev, "c")) {
            const sel = selectionTextWithin(surface);
            if (sel !== "") {
              copy(sel);
            }
            ev.preventDefault();
            return true;
          }
          if (isShortcutLetter(ev, "v")) {
            paste();
            ev.preventDefault();
            return true;
          }
        }
        return false;
      });

      if (opts.programCopy !== false) {
        // This pane has one toast, so a write that settles after a later OSC 52
        // event must not replace that event's toast (a refusal with "Copied").
        let wireGeneration = 0;
        const refusalQuietUntil = new Map<string, number>();

        // An OSC 52 copy is an async push, not a user gesture, so some browsers
        // reject it and write() toasts "Copy failed".
        ctx.on("wire:clipboard", (text) => {
          refusalQuietUntil.clear();
          const generation = ++wireGeneration;
          write(text, () => generation === wireGeneration);
        });
        ctx.on("wire:clipboardRefused", ({ session }) => {
          wireGeneration++;
          const now = Date.now();
          const quiet = now < (refusalQuietUntil.get(session) ?? 0);
          refusalQuietUntil.set(session, now + REFUSAL_QUIET_MS);
          if (!quiet) {
            ctx.toast("Copy too large, clipboard unchanged", undefined, "warning");
          }
        });
      }

      const onCopy = (): void => {
        if (selectionTextWithin(surface) !== "") {
          ctx.toast("Copied", undefined, "success");
        }
      };
      doc.addEventListener("copy", onCopy);
      ctx.defer(() => {
        doc.removeEventListener("copy", onCopy);
      });

      return {
        api: { copy, paste },
        teardown: () => undefined,
      };
    },
  };
}
