import { describe, it, expect, afterEach, vi } from "vitest";
import { clipboard } from "./clipboard.js";
import type { ClipboardApi, ClipboardOptions } from "./clipboard.js";
import type { TerminalContext, FeatureInstance, Unsubscribe } from "../kernel/types.js";

const COPIED = ["Copied", undefined, "success"] as const;

/** Everything the fakes below mounted into the document, removed after each case
 *  so a later case cannot find an earlier one's surface or selection. */
const mounted: HTMLElement[] = [];
afterEach(() => {
  window.getSelection()?.removeAllRanges();
  for (const el of mounted.splice(0)) {
    el.remove();
  }
});

/** A connected element, so a real selection can be placed inside or outside it. */
function connected(): HTMLElement {
  const el = document.createElement("div");
  document.body.appendChild(el);
  mounted.push(el);
  return el;
}

/** Select `text` as the whole content of `el`, the way a drag across it would. */
function selectInside(el: HTMLElement, text: string): void {
  el.textContent = text;
  const range = document.createRange();
  range.selectNodeContents(el);
  const sel = window.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(range);
}

function fakeCtx(): {
  ctx: TerminalContext;
  surface: HTMLElement;
  keydown: (ev: KeyboardEvent) => boolean;
  emit: (topic: string, payload: unknown) => void;
  drainScope: () => void;
  toast: ReturnType<typeof vi.fn>;
  paste: ReturnType<typeof vi.fn>;
  session: { id: string | null };
} {
  let keydownFn: ((ev: KeyboardEvent) => boolean) | undefined;
  const toast = vi.fn();
  const paste = vi.fn();
  const session: { id: string | null } = { id: "s1" };
  const surfaceEl = connected();
  // The feature's cleanup scope, as the terminal keeps it: every release taken
  // through ctx lands here beside what the feature hands to ctx.defer, and the
  // terminal drains it after the instance's teardown.
  const scope: Unsubscribe[] = [];
  // The kernel bus, captured: the feature's only inbound-OSC-52 seam is the
  // handler it hands ctx.on, so a test that never delivers on that topic cannot
  // see the mirror path at all.
  const handlers = new Map<string, (payload: never) => void>();
  const ctx = {
    registerKeydown: (fn: (ev: KeyboardEvent) => boolean): Unsubscribe => {
      keydownFn = fn;
      const off = (): void => {
        keydownFn = undefined;
      };
      scope.push(off);
      return off;
    },
    on: (topic: string, fn: (payload: never) => void): Unsubscribe => {
      handlers.set(topic, fn);
      const off = (): void => {
        handlers.delete(topic);
      };
      scope.push(off);
      return off;
    },
    defer: (release: () => void) => {
      scope.push(release);
    },
    surface: () => surfaceEl,
    shell: { root: surfaceEl },
    toast,
    paste,
    session,
  } as unknown as TerminalContext;
  return {
    ctx,
    surface: surfaceEl,
    keydown: (ev) => keydownFn?.(ev) ?? false,
    emit: (topic, payload) => {
      handlers.get(topic)?.(payload as never);
    },
    drainScope: () => {
      while (scope.length > 0) {
        scope.pop()?.();
      }
    },
    toast,
    paste,
    session,
  };
}

/** A keydown; `key` defaults to what a US layout types on `code`'s letter key. */
function keyEvent(o: {
  code: string;
  key?: string;
  ctrl?: boolean;
  shift?: boolean;
  alt?: boolean;
  meta?: boolean;
}): KeyboardEvent {
  const letter = /^Key([A-Z])$/.exec(o.code)?.[1] ?? "";
  return {
    code: o.code,
    key: o.key ?? (o.shift === true ? letter : letter.toLowerCase()),
    ctrlKey: o.ctrl ?? false,
    shiftKey: o.shift ?? false,
    altKey: o.alt ?? false,
    metaKey: o.meta ?? false,
    preventDefault: vi.fn(),
  } as unknown as KeyboardEvent;
}

function setup(opts?: ClipboardOptions): ReturnType<typeof fakeCtx> & {
  api: ClipboardApi;
  inst: FeatureInstance<ClipboardApi>;
} {
  const f = fakeCtx();
  const inst = clipboard(opts).setup(f.ctx) as FeatureInstance<ClipboardApi>;
  return { ...f, api: inst.api as ClipboardApi, inst };
}

describe("clipboard: desktop keyboard shortcuts", () => {
  it("plain Ctrl+V is consumed WITHOUT preventDefault, so the browser's native paste still fires", () => {
    const { keydown } = setup();
    const ev = keyEvent({ code: "KeyV", ctrl: true });
    expect(keydown(ev)).toBe(true);
    expect(ev.preventDefault).not.toHaveBeenCalled();
  });

  it("Ctrl+Shift+C copies the current selection and preventDefaults", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { keydown, surface } = setup();
    selectInside(surface, "hello");
    const ev = keyEvent({ code: "KeyC", ctrl: true, shift: true });
    expect(keydown(ev)).toBe(true);
    expect(ev.preventDefault).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith("hello");
  });

  it("Ctrl+Shift+C with an empty selection preventDefaults but writes nothing", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { keydown } = setup();
    window.getSelection()?.removeAllRanges();
    const ev = keyEvent({ code: "KeyC", ctrl: true, shift: true });
    expect(keydown(ev)).toBe(true);
    expect(ev.preventDefault).toHaveBeenCalledTimes(1);
    expect(writeText).not.toHaveBeenCalled();
  });

  it("Ctrl+Shift+C with a selection in the host page, outside this pane, copies nothing", () => {
    // Two panes share one document selection: a copy chord in pane A must not
    // lift the text selected in pane B, or in the host page around them.
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { keydown } = setup();
    selectInside(connected(), "elsewhere");
    const ev = keyEvent({ code: "KeyC", ctrl: true, shift: true });
    expect(keydown(ev)).toBe(true);
    expect(writeText).not.toHaveBeenCalled();
  });

  it("Ctrl+Shift+V reads the clipboard and pastes through the sanitizing funnel", async () => {
    const readText = vi.fn().mockResolvedValue("pasted-text");
    vi.stubGlobal("navigator", { clipboard: { readText } });
    const { keydown, paste } = setup();
    const ev = keyEvent({ code: "KeyV", ctrl: true, shift: true });
    expect(keydown(ev)).toBe(true);
    expect(ev.preventDefault).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => {
      expect(paste).toHaveBeenCalledWith("pasted-text");
    });
  });

  it("an unrelated keystroke is not consumed", () => {
    const { keydown } = setup();
    expect(keydown(keyEvent({ code: "KeyA" }))).toBe(false);
  });

  it("plain Ctrl+A is not consumed: the native-paste bail is for KeyV only", () => {
    const { keydown } = setup();
    const ev = keyEvent({ code: "KeyA", ctrl: true });
    expect(keydown(ev)).toBe(false);
  });
});

describe("clipboard: the copy shortcut requires exactly Ctrl+Shift", () => {
  function armed(): {
    keydown: (ev: KeyboardEvent) => boolean;
    writeText: ReturnType<typeof vi.fn>;
  } {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { keydown, surface } = setup();
    selectInside(surface, "hello");
    return { keydown, writeText };
  }

  it("Ctrl+C without Shift is left to the kernel's key mapping", () => {
    const { keydown, writeText } = armed();
    expect(keydown(keyEvent({ code: "KeyC", ctrl: true }))).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
  });

  it("Shift+C without Ctrl types a capital C and copies nothing", () => {
    const { keydown, writeText } = armed();
    expect(keydown(keyEvent({ code: "KeyC", shift: true }))).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
  });

  it("an unmodified C copies nothing", () => {
    const { keydown, writeText } = armed();
    expect(keydown(keyEvent({ code: "KeyC" }))).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
  });

  it("Ctrl+Shift+Alt+C is a different chord and copies nothing", () => {
    const { keydown, writeText } = armed();
    expect(keydown(keyEvent({ code: "KeyC", ctrl: true, shift: true, alt: true }))).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
  });

  it("Ctrl+Shift+Cmd+C is a different chord and copies nothing", () => {
    const { keydown, writeText } = armed();
    expect(keydown(keyEvent({ code: "KeyC", ctrl: true, shift: true, meta: true }))).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
  });

  it("Ctrl+Shift with any other key falls through: no copy, no paste", () => {
    const readText = vi.fn().mockResolvedValue("x");
    vi.stubGlobal("navigator", { clipboard: { readText } });
    const { keydown } = setup();
    expect(keydown(keyEvent({ code: "KeyX", ctrl: true, shift: true }))).toBe(false);
    expect(readText).not.toHaveBeenCalled();
  });
});

describe("clipboard: the shortcuts follow the layout's letters", () => {
  it("Dvorak Ctrl+K, on the V key, is left to the kernel's key mapping", () => {
    const { keydown } = setup();
    expect(keydown(keyEvent({ code: "KeyV", key: "k", ctrl: true }))).toBe(false);
  });

  it("Dvorak Ctrl+V, on the Period key, is consumed for the native paste", () => {
    const { keydown } = setup();
    const ev = keyEvent({ code: "Period", key: "v", ctrl: true });
    expect(keydown(ev)).toBe(true);
    expect(ev.preventDefault).not.toHaveBeenCalled();
  });

  it("Caps Lock's capital V is still the paste key", () => {
    const { keydown } = setup();
    expect(keydown(keyEvent({ code: "KeyV", key: "V", ctrl: true }))).toBe(true);
  });

  it("a key the browser cannot name, on the V key, is the paste key", () => {
    const { keydown } = setup();
    expect(keydown(keyEvent({ code: "KeyV", key: "Unidentified", ctrl: true }))).toBe(true);
  });

  it("a non-ASCII Latin letter on the V key leaves the physical V key the paste key", () => {
    const { keydown } = setup();
    expect(keydown(keyEvent({ code: "KeyV", key: "\u00e9", ctrl: true }))).toBe(true);
  });

  it("Dvorak Ctrl+Shift+C, on the I key, copies; Ctrl+Shift+J on the C key does not", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { keydown, surface } = setup();
    selectInside(surface, "hello");
    expect(keydown(keyEvent({ code: "KeyC", key: "J", ctrl: true, shift: true }))).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
    expect(keydown(keyEvent({ code: "KeyI", key: "C", ctrl: true, shift: true }))).toBe(true);
    expect(writeText).toHaveBeenCalledWith("hello");
  });

  it("Dvorak Ctrl+Shift+V, on the Period key, pastes; Ctrl+Shift+K on the V key does not", async () => {
    const readText = vi.fn().mockResolvedValue("pasted-text");
    vi.stubGlobal("navigator", { clipboard: { readText } });
    const { keydown, paste } = setup();
    expect(keydown(keyEvent({ code: "KeyV", key: "K", ctrl: true, shift: true }))).toBe(false);
    expect(readText).not.toHaveBeenCalled();
    expect(keydown(keyEvent({ code: "Period", key: "V", ctrl: true, shift: true }))).toBe(true);
    await vi.waitFor(() => {
      expect(paste).toHaveBeenCalledWith("pasted-text");
    });
  });

  it("a layout typing no Latin letter there uses the physical C and V keys (Russian С, М)", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const readText = vi.fn().mockResolvedValue("pasted-text");
    vi.stubGlobal("navigator", { clipboard: { writeText, readText } });
    const { keydown, surface, paste } = setup();
    selectInside(surface, "hello");
    expect(keydown(keyEvent({ code: "KeyV", key: "\u043c", ctrl: true }))).toBe(true);
    expect(keydown(keyEvent({ code: "KeyC", key: "\u0421", ctrl: true, shift: true }))).toBe(true);
    expect(writeText).toHaveBeenCalledWith("hello");
    expect(keydown(keyEvent({ code: "KeyV", key: "\u041c", ctrl: true, shift: true }))).toBe(true);
    await vi.waitFor(() => {
      expect(paste).toHaveBeenCalledWith("pasted-text");
    });
  });
});

describe("clipboard: each clipboard outcome surfaces its own toast", () => {
  it("a successful copy toasts 'Copied'", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { api, toast } = setup();
    api.copy("text");
    await vi.waitFor(() => {
      expect(toast).toHaveBeenCalledWith(...COPIED);
    });
  });

  it("a read that ends after a single terminal's shell was replaced pastes nothing", async () => {
    const read = Promise.withResolvers<string>();
    vi.stubGlobal("navigator", { clipboard: { readText: () => read.promise } });
    const { api, toast, paste, session, emit } = setup();
    session.id = null; // a single terminal keeps no id
    api.paste();
    emit("connection:state", "restarted");
    read.resolve("for the first shell");
    await vi.waitFor(() => {
      expect(toast).toHaveBeenCalledWith("Paste cancelled", undefined, "warning");
    });
    expect(paste).not.toHaveBeenCalled();
  });

  it("a rejected write toasts 'Copy failed'", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { api, toast } = setup();
    api.copy("text");
    await vi.waitFor(() => {
      expect(toast).toHaveBeenCalledWith("Copy failed", undefined, "warning");
    });
  });

  it("a read that ends after the user switched tabs pastes nothing and says so", async () => {
    const read = Promise.withResolvers<string>();
    vi.stubGlobal("navigator", { clipboard: { readText: () => read.promise } });
    const { api, toast, paste, session } = setup();
    api.paste();
    session.id = "s2";
    read.resolve("for the first tab");
    await vi.waitFor(() => {
      expect(toast).toHaveBeenCalledWith("Paste cancelled", undefined, "warning");
    });
    expect(paste).not.toHaveBeenCalled();
  });

  it("a rejected read toasts 'Paste blocked' and pastes nothing", async () => {
    const readText = vi.fn().mockRejectedValue(new Error("denied"));
    vi.stubGlobal("navigator", { clipboard: { readText } });
    const { api, toast, paste } = setup();
    api.paste();
    await vi.waitFor(() => {
      expect(toast).toHaveBeenCalledWith("Paste blocked", undefined, "warning");
    });
    expect(paste).not.toHaveBeenCalled();
  });
});

describe("clipboard: inbound OSC 52 mirrors to the system clipboard", () => {
  it("a wire:clipboard payload is written to the system clipboard", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { emit } = setup();
    emit("wire:clipboard", "from-the-app");
    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("from-the-app");
    });
  });
});

describe("clipboard: programs may not copy", () => {
  it("leaves the system clipboard alone in silence, while the user still copies", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { emit, api, toast } = setup({ programCopy: false });
    emit("wire:clipboard", "from-the-app");
    emit("wire:clipboardRefused", { session: "s1" });
    expect(writeText).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
    api.copy("from-the-user");
    await vi.waitFor(() => {
      expect(toast).toHaveBeenCalledWith(...COPIED);
    });
    expect(writeText.mock.calls).toEqual([["from-the-user"]]);
  });
});

describe("clipboard: an OSC 52 copy the server refused", () => {
  const REFUSED = "Copy too large, clipboard unchanged";
  const REFUSAL = [REFUSED, undefined, "warning"] as const;
  const refusal = (session = "s1"): { session: string } => ({ session });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A writeText that stays pending until the test settles it. */
  function pendingWrite(): {
    resolve: () => void;
    reject: () => void;
  } {
    let resolve = (): void => undefined;
    let reject = (): void => undefined;
    const writeText = vi.fn(
      () =>
        new Promise<void>((res, rej) => {
          resolve = res;
          reject = () => {
            rej(new Error("denied"));
          };
        }),
    );
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    return {
      resolve: () => {
        resolve();
      },
      reject: () => {
        reject();
      },
    };
  }

  it("toasts that the clipboard is unchanged, once", () => {
    const { emit, toast } = setup();
    emit("wire:clipboardRefused", refusal());
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith(...REFUSAL);
  });

  it("toasts once while a program keeps retrying, and again after it has gone quiet", () => {
    vi.useFakeTimers();
    const { emit, toast } = setup();
    for (let i = 0; i < 30; i++) {
      emit("wire:clipboardRefused", refusal());
      vi.advanceTimersByTime(2_000);
    }
    expect(toast).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(10_000);
    emit("wire:clipboardRefused", refusal());
    expect(toast).toHaveBeenCalledTimes(2);
  });

  it("one session's retries do not silence another session's first refusal", () => {
    vi.useFakeTimers();
    const { emit, toast } = setup();
    emit("wire:clipboardRefused", refusal("s1"));
    vi.advanceTimersByTime(2_000);
    emit("wire:clipboardRefused", refusal("s2"));
    vi.advanceTimersByTime(2_000);
    emit("wire:clipboardRefused", refusal("s1"));
    emit("wire:clipboardRefused", refusal("s2"));
    expect(toast.mock.calls).toEqual([REFUSAL, REFUSAL]);
  });

  it("shows the next refusal at once after a copy that went through", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { emit, toast } = setup();
    emit("wire:clipboardRefused", refusal());
    emit("wire:clipboard", "small");
    await vi.waitFor(() => {
      expect(toast).toHaveBeenCalledWith(...COPIED);
    });
    emit("wire:clipboardRefused", refusal());
    expect(toast.mock.calls).toEqual([REFUSAL, COPIED, REFUSAL]);
  });

  it("a copy still being written when a later one is refused does not replace the refusal with 'Copied'", async () => {
    const write = pendingWrite();
    const { emit, toast } = setup();
    emit("wire:clipboard", "small");
    emit("wire:clipboardRefused", refusal());
    write.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(toast.mock.calls).toEqual([REFUSAL]);
  });

  it("a copy still being written when a later one is refused does not replace the refusal with 'Copy failed'", async () => {
    const write = pendingWrite();
    const { emit, toast } = setup();
    emit("wire:clipboard", "small");
    emit("wire:clipboardRefused", refusal());
    write.reject();
    await new Promise((r) => setTimeout(r, 0));
    expect(toast.mock.calls).toEqual([REFUSAL]);
  });

  it("a gesture copy still toasts 'Copied' after a refusal", async () => {
    const write = pendingWrite();
    const { api, emit, toast } = setup();
    api.copy("picked");
    emit("wire:clipboardRefused", refusal());
    write.resolve();
    await vi.waitFor(() => {
      expect(toast.mock.calls).toEqual([REFUSAL, COPIED]);
    });
  });

  it("a copy that went through toasts no refusal", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { emit, toast } = setup();
    emit("wire:clipboard", "small");
    await vi.waitFor(() => {
      expect(toast).toHaveBeenCalledWith(...COPIED);
    });
    expect(toast).not.toHaveBeenCalledWith(...REFUSAL);
  });
});

describe("clipboard: feature-detection when navigator.clipboard is absent", () => {
  it("copy() toasts 'Clipboard unavailable' rather than throwing", () => {
    vi.stubGlobal("navigator", { clipboard: undefined });
    const { api, toast } = setup();
    api.copy("x");
    expect(toast).toHaveBeenCalledWith("Clipboard unavailable", undefined, "warning");
  });

  it("paste() toasts 'Clipboard unavailable' rather than throwing", () => {
    vi.stubGlobal("navigator", { clipboard: undefined });
    const { api, toast } = setup();
    api.paste();
    expect(toast).toHaveBeenCalledWith("Clipboard unavailable", undefined, "warning");
  });
});

describe("clipboard: native-copy feedback toast is scoped to the terminal surface", () => {
  it("toasts 'Copied' when the copied selection lies inside the terminal surface", () => {
    const { surface, toast } = setup();
    selectInside(surface, "hello");
    document.dispatchEvent(new Event("copy"));
    expect(toast).toHaveBeenCalledWith(...COPIED);
  });

  it("does NOT toast when the copied selection lies outside the terminal surface", () => {
    const { toast } = setup();
    selectInside(connected(), "elsewhere");
    document.dispatchEvent(new Event("copy"));
    expect(toast).not.toHaveBeenCalled();
  });

  it("does NOT toast when a range starts in the surface and ends in the host page", () => {
    // A drag that leaves the terminal takes host content with it; the toast
    // answers for the terminal's text only.
    const { surface, toast } = setup();
    surface.textContent = "inside";
    const outside = connected();
    outside.textContent = "outside";
    const range = document.createRange();
    range.setStart(surface.firstChild ?? surface, 0);
    range.setEnd(outside.firstChild ?? outside, 3);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    document.dispatchEvent(new Event("copy"));
    expect(toast).not.toHaveBeenCalled();
  });

  it("does NOT toast on a copy event with no selection", () => {
    const { toast } = setup();
    window.getSelection()?.removeAllRanges();
    document.dispatchEvent(new Event("copy"));
    expect(toast).not.toHaveBeenCalled();
  });

  it("stops toasting once the scope has drained: the document listener is released", () => {
    // The listener is handed to ctx.defer at the acquisition, so a setup that
    // throws after it releases it too; the terminal drains the scope after
    // teardown, which is what this drains by hand.
    const { surface, toast, inst, drainScope } = setup();
    selectInside(surface, "hello");
    inst.teardown();
    drainScope();
    document.dispatchEvent(new Event("copy"));
    expect(toast).not.toHaveBeenCalled();
  });
});

describe("clipboard: the terminal releases both kernel seams after teardown", () => {
  // Both registrations are taken through ctx, so the feature retains neither
  // release: the terminal drains its scope after teardown, and a feature that
  // released them itself would release them twice.
  it("keeps the keydown registration through teardown and loses it at the drain, so Ctrl+Shift+V then reads nothing", () => {
    const readText = vi.fn().mockResolvedValue("x");
    vi.stubGlobal("navigator", { clipboard: { readText } });
    const { keydown, inst, drainScope } = setup();
    expect(keydown(keyEvent({ code: "KeyV", ctrl: true, shift: true }))).toBe(true);

    inst.teardown();
    expect(keydown(keyEvent({ code: "KeyV", ctrl: true, shift: true }))).toBe(true);
    drainScope();

    expect(keydown(keyEvent({ code: "KeyV", ctrl: true, shift: true }))).toBe(false);
    expect(readText).toHaveBeenCalledTimes(2);
  });

  it("keeps the wire:clipboard subscription through teardown and loses it at the drain, so a late OSC 52 mirrors nothing", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { emit, toast, inst, drainScope } = setup();
    emit("wire:clipboard", "from the app");
    expect(writeText).toHaveBeenCalledWith("from the app");
    await vi.waitFor(() => {
      expect(toast).toHaveBeenCalledTimes(1);
    });

    inst.teardown();
    emit("wire:clipboard", "still subscribed");
    expect(writeText).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => {
      expect(toast).toHaveBeenCalledTimes(2);
    });
    drainScope();
    emit("wire:clipboard", "after the drain");
    await new Promise((r) => setTimeout(r, 0));

    expect(writeText).toHaveBeenCalledTimes(2);
    // Two "Copied" toasts for the two mirrors and none for the third: a mirror
    // after the drain would surface one over a terminal the host has taken down.
    expect(toast).toHaveBeenCalledTimes(2);
    expect(toast).toHaveBeenCalledWith(...COPIED);
  });
});
