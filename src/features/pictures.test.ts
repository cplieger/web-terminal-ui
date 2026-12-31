// Pasting pictures: the clipboard feature with `pictures(...)`, over a server that is a stub
// of fetch. The context is built by hand; the last suite mounts a real terminal.
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { FeatureInstance, TerminalContext } from "../kernel/types.js";
import { mountTerminal } from "../test-helpers/mount.js";
import { clipboard, type ClipboardApi } from "./clipboard.js";
import { pictures, type StorePicture } from "./pictures.js";

const FOLDER = "/srv/pictures";
const PATH = `${FOLDER}/pasted-2026-08-15T08-42-11.png`;
const taker = (more: { maxFiles?: number; maxBytes?: number } = {}): ReturnType<typeof pictures> =>
  pictures({ store: "/api/pictures", folder: FOLDER, ...more });

async function png(width = 8, height = 8): Promise<Blob> {
  const canvas = new OffscreenCanvas(width, height);
  canvas.getContext("2d")?.fillRect(0, 0, width, height);
  return canvas.convertToBlob({ type: "image/png" });
}
const file = async (): Promise<File> => new File([await png()], "image.png", { type: "image/png" });
async function size(blob: Blob | undefined): Promise<[number, number]> {
  const bitmap = await createImageBitmap(blob ?? new Blob());
  return [bitmap.width, bitmap.height];
}
const stored = (path: string): Response => Response.json({ path });

type Fetch = Mock<(url: string, init: RequestInit) => Promise<Response>>;
let fetched: Fetch;
/** The picture of each request. */
const sent = (): Blob[] => fetched.mock.calls.map(([, { body }]) => body as Blob);

beforeEach(() => {
  fetched = vi.fn(() => Promise.resolve(stored(PATH)));
  vi.stubGlobal("fetch", fetched);
});
afterEach(() => {
  Reflect.deleteProperty(navigator, "clipboard");
  document.body.replaceChildren();
});

describe("what goes to the server", () => {
  const store = (
    found: readonly Blob[],
    more = {},
  ): ReturnType<ReturnType<typeof taker>["store"]> =>
    taker(more).store(found, new AbortController().signal);

  it("is a request for each picture, in the order of the paste", async () => {
    const second = PATH.replace(".png", "-2.jpg");
    const broken = new Blob(["x"], { type: "image/jpeg" });
    let open = 0;
    fetched.mockImplementation(async (_, { body }) => {
      open++;
      expect(open).toBe(1);
      await settled();
      open--;
      return stored((body as Blob).type === "image/jpeg" ? second : PATH);
    });

    expect(await store([await png(), broken])).toEqual({ ok: true, paths: [PATH, second] });

    expect(fetched.mock.calls.map(([url, { method, headers }]) => [url, method, headers])).toEqual([
      ["/api/pictures", "POST", { "Content-Type": "image/png" }],
      ["/api/pictures", "POST", { "Content-Type": "image/jpeg" }],
    ]);
  });

  it("goes to a function of the app where it names one", async () => {
    const store = vi.fn<StorePicture>();
    store.mockResolvedValueOnce({ path: PATH });
    store.mockResolvedValueOnce({ status: 413 });
    const picture = await png();
    const own = pictures({ store, folder: FOLDER });
    const { signal } = new AbortController();
    expect(await own.store([picture], signal)).toEqual({ ok: true, paths: [PATH] });
    expect(store.mock.calls[0]?.[0]).toBe(picture);
    expect(await own.store([picture], signal)).toEqual({ ok: false, tooLarge: true });
    expect(fetched).not.toHaveBeenCalled();
  });

  it("sends no other picture once the terminal is gone", async () => {
    const life = new AbortController();
    const store = vi.fn<StorePicture>(() => {
      life.abort();
      return Promise.resolve({ path: PATH });
    });
    const own = pictures({ store, folder: FOLDER });
    await own.store([await png(), await png()], life.signal);
    expect(store).toHaveBeenCalledOnce();
  });

  it("ends with the first picture that is not stored", async () => {
    fetched.mockResolvedValueOnce(stored(PATH));
    fetched.mockResolvedValueOnce(new Response("{}", { status: 413 }));
    expect(await store([await png(), await png(), await png()])).toEqual({
      ok: false,
      tooLarge: true,
    });
    expect(fetched).toHaveBeenCalledTimes(2);
  });

  it("is a picture of at most 2000 pixels on its longest edge", async () => {
    await store([await png(4000, 1000)]);
    expect(await size(sent()[0])).toEqual([2000, 500]);
  });

  it("is a picture within bounds byte for byte", async () => {
    const small = await png(100, 50);
    await store([small]);
    expect(await sent()[0]?.bytes()).toEqual(await small.bytes());
  });

  it("is PNG where the browser can read a type that not every server knows", async () => {
    await store([new Blob([await png(10, 10)], { type: "image/gif" })]);
    expect(sent()[0]?.type).toBe("image/png");
    expect(await size(sent()[0])).toEqual([10, 10]);
  });

  it("is nothing at all when one of them can be turned into no known type", async () => {
    const scan = new Blob(["II*\u0000no picture"], { type: "image/tiff" });
    expect(await store([await png(), scan])).toEqual({ ok: false, tooLarge: false });
    expect(fetched).not.toHaveBeenCalled();
  });

  it("is nothing at all when one of them is larger than the server takes", async () => {
    const { size: bytes } = await png();
    const small = new Blob(["x"], { type: "image/png" });
    expect(await store([small, await png()], { maxBytes: bytes - 1 })).toEqual({
      ok: false,
      tooLarge: true,
    });
    expect(fetched).not.toHaveBeenCalled();
    expect(await store([await png()], { maxBytes: bytes })).toMatchObject({ ok: true });
  });

  it.each(["", "pictures", "/", "/srv/", "/srv/../etc", "/my pictures", "/srv\n", "/srv/$(id)"])(
    "refuses %j as the folder",
    (folder) => {
      expect(() => pictures({ store: "/x", folder })).toThrow(/no absolute path/);
    },
  );
});

interface Pane {
  readonly surface: HTMLElement;
  readonly input: HTMLTextAreaElement;
  readonly api: ClipboardApi;
  readonly send: Mock<(bytes: Uint8Array) => void>;
  readonly paste: Mock<(text: string) => void>;
  readonly toast: Mock<(...args: unknown[]) => void>;
  readonly session: { id: string | null };
  readonly shown: { side: "left" | "right"; layoutMode: "viewport" | "container" };
  restarted(): void;
  release(): void;
}

function pane(options = {}): Pane {
  const root = document.createElement("div");
  const surface = document.createElement("div");
  const input = document.createElement("textarea");
  surface.append(input);
  root.append(surface);
  document.body.append(root);
  const send = vi.fn<(bytes: Uint8Array) => void>();
  const paste = vi.fn<(text: string) => void>();
  const toast = vi.fn<(...args: unknown[]) => void>();
  const session: Pane["session"] = { id: "s1" };
  const shown: Pane["shown"] = { side: "left", layoutMode: "viewport" };
  const releases: (() => void)[] = [];
  let onState: (state: string) => void = () => undefined;
  const ctx = {
    surface: () => surface,
    send,
    paste,
    toast,
    session,
    shell: {
      root,
      get layoutMode() {
        return shown.layoutMode;
      },
      panes: () => [{ side: "left", root }],
      selected: () => shown.side,
    },
    registerKeydown: () => () => undefined,
    on: (topic: string, fn: (state: string) => void) => {
      if (topic === "connection:state") {
        onState = fn;
      }
      return () => undefined;
    },
    defer: (fn: () => void) => {
      releases.push(fn);
    },
  } as unknown as TerminalContext;
  const { api } = clipboard({ pictures: taker(options) }).setup(
    ctx,
  ) as FeatureInstance<ClipboardApi>;
  if (api === undefined) {
    throw new Error("no api");
  }
  return {
    surface,
    input,
    api,
    send,
    paste,
    toast,
    session,
    shown,
    restarted: () => {
      onState("restarted");
    },
    release: () => {
      for (const one of releases.splice(0)) {
        one();
      }
    },
  };
}
const typed = ({ send }: Pane): string => new TextDecoder().decode(send.mock.calls[0]?.[0]);
const settled = (): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, 20));

function pasteEvent(files: readonly File[], text?: string): ClipboardEvent {
  const data = new DataTransfer();
  for (const one of files) {
    data.items.add(one);
  }
  if (text !== undefined) {
    data.setData("text/plain", text);
  }
  return new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true });
}

describe("a paste of the browser", () => {
  let one: Pane;
  beforeEach(() => {
    one = pane();
  });
  afterEach(() => {
    one.release();
  });

  it.each(["", "a caption"])("with a picture types its path, beside the text %j", async (text) => {
    const native = vi.fn();
    one.input.addEventListener("paste", native);
    const ev = pasteEvent([await file()], text === "" ? undefined : text);
    one.input.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    await vi.waitFor(() => {
      expect(one.send).toHaveBeenCalledTimes(1);
    });
    expect(typed(one)).toBe(`${PATH} `);
    expect(native).not.toHaveBeenCalled();
    expect(one.paste).not.toHaveBeenCalled();
    expect(one.toast).not.toHaveBeenCalled();
  });

  it("of text is left to the terminal's own", () => {
    const native = vi.fn();
    one.input.addEventListener("paste", native);
    const ev = pasteEvent([], "hello\nworld");
    one.input.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
    expect(native).toHaveBeenCalledTimes(1);
    expect(fetched).not.toHaveBeenCalled();
  });

  it("without data is left alone", () => {
    const ev = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
    one.input.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
  });

  it("elsewhere in the page is left alone", async () => {
    const field = document.createElement("input");
    document.body.append(field);
    const ev = pasteEvent([await file()]);
    field.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
    expect(fetched).not.toHaveBeenCalled();
  });

  it("with nothing focused goes to the selected pane of a page that is all terminal", async () => {
    const ours = pasteEvent([await file()]);
    document.body.dispatchEvent(ours);
    expect(ours.defaultPrevented).toBe(true);
    await vi.waitFor(() => {
      expect(one.send).toHaveBeenCalledTimes(1);
    });
  });

  it.each<[string, (p: Pane) => void]>([
    ["another pane is selected", (p) => (p.shown.side = "right")],
    ["the terminal is a part of the page", (p) => (p.shown.layoutMode = "container")],
    [
      "a dialog is open over it",
      () => {
        const dialog = document.createElement("dialog");
        document.body.append(dialog);
        dialog.showModal();
      },
    ],
  ])("with nothing focused is left alone when %s", async (_, change) => {
    change(one);
    const ev = pasteEvent([await file()]);
    document.body.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
    expect(fetched).not.toHaveBeenCalled();
  });

  it.each([
    ["413", () => Promise.resolve(new Response("{}", { status: 413 })), "Image too large to paste"],
    ["500", () => Promise.resolve(new Response("{}", { status: 500 })), "Image upload failed"],
    ["nothing", () => Promise.reject(new TypeError("offline")), "Image upload failed"],
    ["null", () => Promise.resolve(Response.json(null)), "Image upload failed"],
    ["no JSON", () => Promise.resolve(new Response("<html>")), "Image upload failed"],
    ["paths", () => Promise.resolve(Response.json({ path: [PATH] })), "Image upload failed"],
    ...[
      "\u001b[2J",
      "/etc/passwd",
      `${FOLDER}/../etc/passwd`,
      `${FOLDER}/a/b.png`,
      `${FOLDER}/a b.png`,
      `${FOLDER}/-rf.png`,
      `${FOLDER}/`,
      `${FOLDER}/a.png\n`,
      `${FOLDER}s/a.png`,
    ].map((path): [string, () => Promise<Response>, string] => [
      `the path ${JSON.stringify(path)}`,
      () => Promise.resolve(stored(path)),
      "Image upload failed",
    ]),
  ] as readonly [string, () => Promise<Response>, string][])(
    "types nothing when the server answers with %s, and says so",
    async (_, answer, words) => {
      fetched.mockImplementation(answer);
      one.input.dispatchEvent(pasteEvent([await file()]));
      await vi.waitFor(() => {
        expect(one.toast).toHaveBeenCalledExactlyOnceWith(words, undefined, "warning");
      });
      expect(one.send).not.toHaveBeenCalled();
    },
  );

  it.each([
    [2, undefined],
    [3, "Skipped 1 image: over 2 at once"],
    [4, "Skipped 2 images: over 2 at once"],
  ])("of %i pictures, where 2 are taken, says %s", async (count, words) => {
    one.release();
    one = pane({ maxFiles: 2 });
    const paths = [PATH, PATH.replace(".png", "-2.png")];
    for (const path of paths) {
      fetched.mockResolvedValueOnce(stored(path));
    }
    one.input.dispatchEvent(pasteEvent(await Promise.all(Array.from({ length: count }, file))));
    await vi.waitFor(() => {
      expect(one.send).toHaveBeenCalledTimes(1);
    });
    expect(sent()).toHaveLength(2);
    expect(typed(one)).toBe(`${paths.join(" ")} `);
    expect(one.toast.mock.calls.map(([said]) => said)).toEqual(words === undefined ? [] : [words]);
  });

  it.each([
    ["the tab", (p: Pane) => (p.session.id = "s2")],
    ["the shell in it", (p: Pane) => p.restarted()],
  ])("types nothing once %s is another one", async (_, change) => {
    const { promise, resolve } = Promise.withResolvers<Response>();
    fetched.mockReturnValue(promise);
    one.input.dispatchEvent(pasteEvent([await file()]));
    await vi.waitFor(() => {
      expect(fetched).toHaveBeenCalledTimes(1);
    });
    change(one);
    resolve(stored(PATH));
    await vi.waitFor(() => {
      expect(one.toast).toHaveBeenCalledExactlyOnceWith(
        "Image uploaded but not inserted: the terminal changed",
        undefined,
        "warning",
      );
    });
    expect(one.send).not.toHaveBeenCalled();
  });

  it("types nothing where no picture is taken", async () => {
    one.release();
    one = pane({ maxFiles: 0 });
    one.input.dispatchEvent(pasteEvent([await file()]));
    await vi.waitFor(() => {
      expect(one.toast).toHaveBeenCalledExactlyOnceWith(
        "Skipped 1 image: over 0 at once",
        undefined,
        "warning",
      );
    });
    expect(one.send).not.toHaveBeenCalled();
  });

  it("types nothing into a tab that was opened meanwhile", async () => {
    one.session.id = null;
    const { promise, resolve } = Promise.withResolvers<Response>();
    fetched.mockReturnValue(promise);
    one.input.dispatchEvent(pasteEvent([await file()]));
    await vi.waitFor(() => {
      expect(fetched).toHaveBeenCalledTimes(1);
    });
    one.session.id = "s1";
    resolve(stored(PATH));
    await vi.waitFor(() => {
      expect(one.toast).toHaveBeenCalledOnce();
    });
    expect(one.send).not.toHaveBeenCalled();
  });

  it("ends with the terminal, without a word", async () => {
    let signal: AbortSignal | null | undefined;
    fetched.mockImplementation((_, init) => {
      ({ signal } = init);
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          reject(new DOMException("gone", "AbortError"));
        });
      });
    });
    one.input.dispatchEvent(pasteEvent([await file()]));
    await vi.waitFor(() => {
      expect(fetched).toHaveBeenCalledTimes(1);
    });
    one.release();
    await settled();
    expect(signal?.aborted).toBe(true);
    expect(one.toast).not.toHaveBeenCalled();

    const later = pasteEvent([await file()]);
    one.input.dispatchEvent(later);
    expect(later.defaultPrevented).toBe(false);
  });
});

function clipboardIs(clip: Partial<Clipboard>): void {
  Object.defineProperty(navigator, "clipboard", { value: clip, configurable: true });
}
const holding = (type: string, data: Blob | string): Partial<Clipboard> => ({
  read: () => Promise.resolve([new ClipboardItem({ [type]: Promise.resolve(data) })]),
});
const refused = (): Promise<never> => Promise.reject(new DOMException("denied", "NotAllowedError"));

describe("the paste of the shortcut and the menu", () => {
  let one: Pane;
  beforeEach(() => {
    one = pane();
  });
  afterEach(() => {
    one.release();
  });

  it("takes a picture", async () => {
    clipboardIs(holding("image/png", await png()));
    one.api.paste();
    await vi.waitFor(() => {
      expect(one.send).toHaveBeenCalledTimes(1);
    });
    expect(typed(one)).toBe(`${PATH} `);
    expect(one.paste).not.toHaveBeenCalled();
  });

  it("takes text as it does without pictures", async () => {
    clipboardIs(holding("text/plain", "hello\nworld"));
    one.api.paste();
    await vi.waitFor(() => {
      expect(one.paste).toHaveBeenCalledExactlyOnceWith("hello\nworld");
    });
    expect(fetched).not.toHaveBeenCalled();
  });

  it.each([
    ["text", "text/plain", () => "a secret"],
    ["a picture", "image/png", png],
  ] as const)("drops %s when the tab changed during the question", async (_, type, data) => {
    const held = holding(type, await data());
    clipboardIs({
      read: () => {
        one.session.id = "s2";
        return held.read?.() ?? Promise.resolve([]);
      },
    });
    one.api.paste();
    await vi.waitFor(() => {
      expect(one.toast).toHaveBeenCalledExactlyOnceWith("Paste cancelled", undefined, "warning");
    });
    expect(one.paste).not.toHaveBeenCalled();
    expect(fetched).not.toHaveBeenCalled();
  });

  it.each([
    ["is refused", { read: refused }],
    ["is not there", {}],
  ])("takes the text where reading the whole clipboard %s", async (_, clip) => {
    clipboardIs({ ...clip, readText: () => Promise.resolve("plain") });
    one.api.paste();
    await vi.waitFor(() => {
      expect(one.paste).toHaveBeenCalledExactlyOnceWith("plain");
    });
    expect(one.toast).not.toHaveBeenCalled();
  });

  it("says once that the browser refused both", async () => {
    clipboardIs({ read: refused, readText: refused });
    one.api.paste();
    await vi.waitFor(() => {
      expect(one.toast).toHaveBeenCalledExactlyOnceWith("Paste blocked", undefined, "warning");
    });
    expect(one.paste).not.toHaveBeenCalled();
  });
});

it("comes ahead of a real terminal's own paste", async () => {
  const box = document.createElement("div");
  box.style.height = "300px";
  document.body.append(box);
  const feature = clipboard({ pictures: taker() });
  await mountTerminal(box, { layout: "container", wsPath: "/__none__", features: () => [feature] });
  const input = box.querySelector<HTMLTextAreaElement>(".term-input");
  const native = vi.fn();
  input?.addEventListener("paste", native);
  input?.focus();
  input?.dispatchEvent(pasteEvent([await file()]));
  await vi.waitFor(() => {
    expect(fetched.mock.calls.map(([url]) => url)).toContain("/api/pictures");
  });
  expect(native).not.toHaveBeenCalled();
});
