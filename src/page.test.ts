// The whole page: `start` with its own stylesheet and fonts, over a fake engine and a fake
// server.
import type * as Engine from "@cplieger/web-terminal-engine";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeServer, until, type FakeSessionServer } from "./features/tabs/test-helpers/split.js";
import { TEXT_SIZES } from "./kernel/text-size.js";
import type { TerminalHandle } from "./kernel/types.js";
import { start, type PageAccount, type PageOptions, type PageServer } from "./page.js";
import { ackEpoch } from "./test-helpers/store-epoch.js";
import { record } from "./test-helpers/mounted-registry.js";

const fake = await vi.hoisted(async () => {
  const { createEngineFake } = await import("./test-helpers/fake-engine.js");
  return createEngineFake();
});
vi.mock("@cplieger/web-terminal-engine", async (importActual) => {
  const actual = await importActual<typeof Engine>();
  fake.bindActual(actual);
  return { ...actual, createTerminalEngine: fake.createTerminalEngine };
});

let root: HTMLElement;
let server: FakeSessionServer;
beforeEach(() => {
  fake.reset();
  server = fakeServer();
  vi.stubGlobal("fetch", server.fetch);
  root = document.createElement("div");
  document.body.replaceChildren(root);
});
afterEach(() => {
  document.body.replaceChildren();
});

/** Mika is signed in. */
const mika = (more: Partial<PageAccount> = {}): PageAccount => ({
  ended: () => Promise.resolve(),
  isAway: () => false,
  keptUnder: "cp-person:",
  ...more,
});

/** An app's own API with one terminal in it. */
function ownServer(more: Partial<PageServer> = {}): PageServer {
  const row = {
    ...{ id: "aaaaaaaaaaaaaaaa", created_at: "2026-12-31T00:00:00Z", alias: "a", program: "p" },
    ...{ title: "sh", name: "", status: "idle", reports_activity: false },
    ...{ activity_count: 0, status_seq: 0, seen_seq: 0 },
  };
  const answers: Record<string, unknown> = {
    terminalsAll: { terminals: [row], restoring: false },
    terminalsMessages: { run: "r", last: 0, messages: [] },
  };
  const ok = (data: unknown) => () => Promise.resolve({ ok: true, data, headers: new Headers() });
  return {
    client: {
      ...Object.fromEntries(Object.entries(answers).map(([name, data]) => [name, ok(data)])),
      terminalsOpenCheck: ok(undefined),
      terminalsSeen: ok(undefined),
      terminalsOpenAddress: ({ id }: { id: string }) => `/api/terminals/${id}/open`,
    },
    lists: {
      show({ read, draw }) {
        const now = async () => {
          const answer = await read({ signal: new AbortController().signal });
          if (answer.ok) {
            draw(answer.data);
          }
          return { ok: true } as const;
        };
        now().catch(reportError);
        return { now, stop: () => undefined };
      },
    },
    ...more,
  };
}

async function page(options: Partial<PageOptions> = {}): Promise<TerminalHandle> {
  const terminal = record(start(root, { name: "My terminals", ...options }));
  await until(() => root.querySelectorAll(".wt-tab").length === 2);
  return terminal;
}
const overlay = (): HTMLElement | null => root.querySelector(".wt-loading");
const toasts = (): Element[] => [...document.querySelectorAll(".cp-toast")];

describe("the page", () => {
  it("is named for a screen reader and has the terminal as its main part", async () => {
    await page();
    const heading = root.querySelector("h1");
    expect(heading?.textContent).toBe("My terminals");
    expect(heading?.getBoundingClientRect().width).toBe(1);
    expect(root.querySelectorAll("main.wt-root")).toHaveLength(1);
  });

  it("fills the window", async () => {
    await page();
    const box = root.querySelector("main")?.getBoundingClientRect();
    expect([box?.width, box?.height]).toEqual([innerWidth, innerHeight]);
  });

  it("covers itself until the first screen is drawn, in the app's accent", async () => {
    await page({ theme: { "--accent": "rgb(1, 2, 3)" } });
    expect(overlay()?.getAttribute("role")).toBe("status");
    expect(getComputedStyle(overlay() ?? root).position).toBe("fixed");
    expect(getComputedStyle(overlay() ?? root).color).toBe("rgb(1, 2, 3)");
    const main = root.querySelector("main") ?? root;
    expect(getComputedStyle(main).getPropertyValue("--accent")).toBe("rgb(1, 2, 3)");

    fake.engines[0]?.callbacks.onMessage?.({
      type: "screen",
      cursor: { row: 0, col: 0 },
      lines: [],
    } as never);
    await until(() => overlay() === null, 200);
    expect(overlay()).toBeNull();
  });

  it("takes the loading screen that the page showed before the script ran", async () => {
    root.innerHTML = `<div class="wt-loading" role="status"><div class="wt-loading-bar"></div></div>`;
    const shown = overlay();
    await page({ theme: { "--accent": "rgb(1, 2, 3)" } });
    expect(root.querySelectorAll(".wt-loading")).toHaveLength(1);
    expect(overlay()).toBe(shown);
    expect(getComputedStyle(overlay() ?? root).color).toBe("rgb(1, 2, 3)");
  });

  it("stays as it is when somebody starts it twice", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await page();
    const before = [...root.children];
    expect(() => start(root, { name: "Again" })).toThrow();
    expect([...root.children]).toEqual(before);
    expect(root.querySelector("h1")?.textContent).toBe("My terminals");
  });

  it("can split, has the settings, and shows no dot for a plain shell", async () => {
    const terminal = await page();
    expect(terminal.split).toBeDefined();
    expect(root.querySelector(".wt-tab-settings")?.checkVisibility()).toBe(true);
    expect([...root.querySelectorAll(".wt-tab-dot")].some((one) => one.checkVisibility())).toBe(
      false,
    );
  });

  it("shows the dot of an agent from the start", async () => {
    await page({ agents: true });
    await until(() => root.querySelector(".wt-tab-dot")?.checkVisibility() === true);
    expect(root.querySelector(".wt-tab-dot")?.checkVisibility()).toBe(true);
  });

  it("says at the top of the window what went wrong", async () => {
    await page();
    server.postStatus = 500;
    const plus = [...root.querySelectorAll<HTMLElement>('[aria-label="New terminal"]')];
    plus.find((one) => one.checkVisibility())?.click();
    await until(() => toasts().length > 0);
    expect(toasts().map((one) => one.textContent)).toEqual([
      expect.stringContaining("Could not open a terminal"),
    ]);
    expect(toasts()[0]?.getBoundingClientRect().top).toBeLessThan(40);
  });
});

it.each([
  ["its element is missing", "#nowhere", {}],
  ["an option is wrong", null, { pictures: { store: "/x", folder: "no path" } }],
])("offers to load the page again when %s", (_, target, options) => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  expect(() => start(target ?? root, { name: "My terminals", ...options })).toThrow();
  const panel = document.querySelector('[role="alertdialog"]');
  expect(panel?.textContent).toContain("Terminal failed to start");
  expect(panel?.querySelector("button")?.textContent).toMatch(/Reload/);
  expect(document.querySelector(".wt-loading:not(.fade)")).toBeNull();
});

describe("the lines a browser keeps", () => {
  const KEY = "wt.scrollback.s1";
  const kept = `${String(Date.now())}\n{}`;

  it("are deleted unless the app asks for them", async () => {
    localStorage.setItem(KEY, kept);
    await page();
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("stay when it does", async () => {
    localStorage.setItem(KEY, kept);
    record(start(root, { name: "My terminals", persistScrollback: true }));
    expect(localStorage.getItem(KEY)).toBe(kept);
    await until(() => root.querySelectorAll(".wt-tab").length === 2);
  });
});

it("sends a pasted picture where the app says", async () => {
  await page({ pictures: { store: "/api/pictures", folder: "/srv" } });
  const data = new DataTransfer();
  data.items.add(new File(["x"], "a.png", { type: "image/png" }));
  root
    .querySelector(".term-input")
    ?.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
    );
  const urls = (): string[] => server.fetch.mock.calls.map(([url]) => String(url));
  await until(() => urls().includes("/api/pictures"));
  expect(urls()).toContain("/api/pictures");
});

describe("the fonts", () => {
  const [cell] = Object.values(
    import.meta.glob("./test-helpers/*-cell.json", {
      query: "?raw",
      import: "default",
      eager: true,
    }),
  );
  const { family, companion, stack } = JSON.parse(cell ?? "{}") as {
    readonly family: string;
    readonly companion: { readonly advance: number; readonly unitsPerEm: number };
    readonly stack: readonly string[];
  };
  const drawnFrom = (font: string, text: string, px: number): number => {
    const pen = document.createElement("canvas").getContext("2d");
    if (pen === null) {
      return NaN;
    }
    pen.font = `${String(px)}px "${font}"`;
    return pen.measureText(text).width;
  };

  it("all come from this package's files", async () => {
    const faces = [...document.fonts].filter((one) =>
      stack.includes(one.family.replaceAll('"', "")),
    );
    expect(faces).toHaveLength(8);
    await Promise.all(faces.map((one) => one.load()));
    expect(faces.map(({ status }) => status)).toEqual(faces.map(() => "loaded"));
  });

  it.each(TEXT_SIZES)("fill the same cell at %i pixels, letters and drawings", async (px) => {
    await Promise.all(
      stack.map((one) => document.fonts.load(`${String(px)}px "${one}"`, "\u2588")),
    );
    const width = (100 * px * companion.advance) / companion.unitsPerEm;
    expect(drawnFrom(family, "\u2588".repeat(100), px)).toBeCloseTo(width, 0);
    expect(drawnFrom(stack[1] ?? "", "m".repeat(100), px)).toBeCloseTo(width, 0);
  });
});

describe("the page of an app with an API of its own", () => {
  const tabs = (): Element[] => [...root.querySelectorAll(".wt-tab")];

  it("shows the terminals of that API and asks no other address", async () => {
    record(start(root, { name: "My terminals" }, ownServer()));
    await until(() => tabs().length === 1);
    expect(server.fetch).not.toHaveBeenCalled();
  });

  it("stores a pasted picture by the call that the app names", async () => {
    const own = ownServer();
    const picturesAdd = vi.fn(() => Promise.resolve({ ok: false, status: 413 }));
    const options = { name: "My terminals", pictures: { call: "picturesAdd", folder: "/srv" } };
    record(start(root, options, { ...own, client: { ...own.client, picturesAdd } }));
    await until(() => tabs().length === 1);
    const picture = new File(["x"], "a.png", { type: "image/png" });
    const paste = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: { files: [picture] } });
    root.querySelector(".term-input")?.dispatchEvent(paste);
    await until(() => document.body.textContent.includes("Image too large to paste"));
    expect(picturesAdd).toHaveBeenCalledExactlyOnceWith(
      { body: expect.any(Blob) as Blob, bodyType: "image/png" },
      { signal: expect.any(AbortSignal) as AbortSignal },
    );
    expect(server.fetch).not.toHaveBeenCalled();
  });

  it("types no path once the sign-in has ended", async () => {
    let away = false;
    const own = ownServer({ account: mika({ isAway: () => away }) });
    const picturesAdd = vi.fn(() => {
      away = true;
      return Promise.resolve({ ok: true, data: { path: "/srv/a.png" } });
    });
    const options = { name: "My terminals", pictures: { call: "picturesAdd", folder: "/srv" } };
    record(start(root, options, { ...own, client: { ...own.client, picturesAdd } }));
    await until(() => tabs().length === 1);
    const send = vi.mocked(fake.engine().connection.sendBinary);
    send.mockClear();
    const two = ["a.png", "b.png"].map((name) => new File(["x"], name, { type: "image/png" }));
    const paste = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: { files: two } });
    root.querySelector(".term-input")?.dispatchEvent(paste);
    await until(() => picturesAdd.mock.calls.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(picturesAdd).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
  });

  it("says at the start when its API has no such call", () => {
    const options = { name: "My terminals", pictures: { call: "picturesAdd", folder: "/srv" } };
    expect(() => start(root, options, ownServer())).toThrow(/no "picturesAdd"/);
  });

  it("waits for the next sign-in when the last one has ended", async () => {
    let signIn = (): void => undefined;
    const ended = vi.fn(() => new Promise<void>((over) => (signIn = over)));
    record(start(root, { name: "My terminals" }, ownServer({ account: mika({ ended }) })));
    await until(() => tabs().length === 1);
    const connect = vi.mocked(fake.engine().connection.connect);
    const before = connect.mock.calls.length;
    fake.callbacks().onAccessEnded?.();
    expect(ended).toHaveBeenCalledOnce();
    expect(connect).toHaveBeenCalledTimes(before);
    signIn();
    await until(() => connect.mock.calls.length === before + 1);
  });

  const kept = (): string[] => Object.keys(localStorage).filter((k) => k.includes("scrollback"));
  /** The program writes a line, and the person leaves the page. */
  const writer = (): ((index: number) => void) => {
    const store = fake.engine().renderer.boundStore();
    ackEpoch(store, 1);
    return (index) => {
      const lines = [[{ t: `line ${String(index)}`, f: -1, b: -1, a: 0, uc: -1 }]];
      store.applyScroll({ type: "scroll", firstIndex: index, lines });
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    };
  };

  it("keeps no lines, and deletes those it has, once the server says so", async () => {
    const list = { kept_in_browser: true };
    const reads: (() => Promise<unknown>)[] = [];
    const own = ownServer({ account: mika() });
    const lists: PageServer["lists"] = {
      show(one) {
        const shown = own.lists!.show(one);
        reads.push(shown.now);
        return shown;
      },
    };
    const terminalsAll = (): Promise<unknown> =>
      (own.client["terminalsAll"] as () => Promise<{ data: object }>)().then((a) => ({
        ...a,
        data: { ...a.data, ...list },
      }));
    record(
      start(
        root,
        { name: "My terminals", persistScrollback: true },
        { ...own, client: { ...own.client, terminalsAll }, lists },
      ),
    );
    await until(() => tabs().length === 1);
    const writeAndLeave = writer();
    writeAndLeave(0);
    expect(kept()).toEqual(["cp-person:wt.scrollback.aaaaaaaaaaaaaaaa"]);
    list.kept_in_browser = false;
    await Promise.all(reads.map((read) => read()));
    expect(kept()).toEqual([]);
    writeAndLeave(1);
    expect(kept()).toEqual([]);
    list.kept_in_browser = true;
    await Promise.all(reads.map((read) => read()));
    writeAndLeave(2);
    expect(kept()).toHaveLength(1);
  });

  it("keeps lines and says something only while the person is there", async () => {
    let isAway = false;
    const own = ownServer({ account: mika({ isAway: () => isAway }) });
    localStorage.setItem("wt.scrollback.old", `${String(Date.now())}\n{}`);
    record(start(root, { name: "My terminals", persistScrollback: true }, own));
    await until(() => tabs().length === 1);
    expect(kept()).toEqual([]);
    const writeAndLeave = writer();
    isAway = true;
    writeAndLeave(0);
    expect(kept()).toEqual([]);
    isAway = false;
    writeAndLeave(1);
    expect(kept()).toEqual(["cp-person:wt.scrollback.aaaaaaaaaaaaaaaa"]);
  });

  it("keeps its tabs while nobody is signed in, and opens none", async () => {
    let clear = (): void => undefined;
    const own = ownServer({
      account: mika({ ended: () => new Promise<void>(() => undefined) }),
    });
    const create = vi.fn();
    record(
      start(
        root,
        { name: "My terminals" },
        {
          ...own,
          client: { ...own.client, terminalsCreate: create },
          lists: {
            show(list) {
              const before = clear;
              clear = () => {
                before();
                list.clear();
              };
              return own.lists!.show(list);
            },
          },
        },
      ),
    );
    await until(() => tabs().length === 1);
    clear();
    await new Promise((over) => setTimeout(over, 300));
    expect(tabs()).toHaveLength(1);
    expect(create).not.toHaveBeenCalled();
    expect(toasts()).toEqual([]);
  });

  it("has the sections of the account in its settings", async () => {
    const open = vi.fn((box: HTMLElement) => {
      box.append("signed in as Mika");
      return undefined;
    });
    const sections = [{ name: "account", label: "Account", terms: [], open }];
    const own = ownServer({ account: mika({ sections }) });
    record(start(root, { name: "My terminals" }, own));
    await until(() => tabs().length === 1);
    root.querySelector<HTMLElement>("button[aria-label='Settings']")?.click();
    const settings = root.querySelector(".wt-settings");
    await until(() => settings?.textContent.includes("Account") === true);
    [...(settings?.querySelectorAll<HTMLElement>("a, button") ?? [])]
      .find((one) => one.textContent.trim() === "Account")
      ?.click();
    await until(() => open.mock.calls.length === 1);
    expect(settings?.textContent).toContain("signed in as Mika");
  });

  it("takes the terminals from /api/sessions where that API has none", async () => {
    record(start(root, { name: "My terminals" }, { client: {} }));
    await until(() => tabs().length === 2);
    expect(server.fetch).toHaveBeenCalled();
  });

  it("says what is missing in the API of an app where people sign in, or without live lists", () => {
    const { client, lists } = ownServer();
    const from = (own: PageServer) => () => start(root, { name: "My terminals" }, own);
    expect(from({ client: {}, lists: lists!, account: mika() })).toThrow(/no terminals/u);
    expect(from({ client })).toThrow(/no live lists/u);
  });
});
