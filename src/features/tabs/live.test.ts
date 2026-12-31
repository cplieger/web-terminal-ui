// The page over a server with its terminals in an API of its own, through the real feature
// and kernel. What the source does with lost calls stands in live.node.test.ts.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Engine from "@cplieger/web-terminal-engine";
import type { TerminalServer } from "../../kernel/server.js";
import { mountTerminal } from "../../test-helpers/mount.js";
import { presetTabbed } from "../../presets/tabbed.js";
import { mountScripted, type ScriptedMount } from "./test-helpers/scripted.js";
import {
  activeLabels,
  chips,
  menuItem,
  openTabMenu,
  rootIn,
  shown,
  tick,
  until,
} from "./test-helpers/split.js";
import { pushesSince } from "./test-helpers/history.js";
import { createTerminalsServer, type Line } from "./test-helpers/terminals-server.js";

const fake = await vi.hoisted(async () => {
  const { createEngineFake } = await import("../../test-helpers/fake-engine.js");
  return createEngineFake();
});
vi.mock("@cplieger/web-terminal-engine", async (importActual) => {
  const actual = await importActual<typeof Engine>();
  fake.bindActual(actual);
  return { ...actual, createTerminalEngine: fake.createTerminalEngine };
});

let server: ReturnType<typeof createTerminalsServer>;
const elsewhere = vi.fn();
const basePath = location.pathname + location.search;

beforeEach(() => {
  fake.reset();
  server = createTerminalsServer();
  elsewhere.mockReset();
  vi.stubGlobal("fetch", elsewhere);
  vi.stubGlobal("EventSource", elsewhere);
  localStorage.clear();
  sessionStorage.clear();
  document.body.replaceChildren();
  history.replaceState(null, "", basePath);
});
afterEach(() => {
  vi.unstubAllGlobals();
  history.replaceState(null, "", basePath);
});

const labels = (root: HTMLElement): string[] =>
  chips(root).map((c) => c.querySelector(".wt-tab-label")?.textContent ?? "");

/** Gives the first tab another name, as a person does. */
function renameFirst(page: HTMLElement, name: string): void {
  menuItem(openTabMenu(page, labels(page)[0] ?? ""), "Rename\u2026").click();
  const input = page.querySelector<HTMLInputElement>(".wt-tab-rename");
  if (input === null) {
    throw new Error("no field");
  }
  input.value = name;
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
}

async function open(
  line?: Partial<Line>,
  more?: Partial<TerminalServer>,
): Promise<ScriptedMount & { root: HTMLElement }> {
  const root = rootIn(1000);
  const page: TerminalServer = { ...server.page(line), ...more };
  return { ...(await mountScripted(root, { opts: { server: page } })), root };
}

describe("a page over a server with its own API", () => {
  it("opens a terminal where none lives, at the address the client gives", async () => {
    const { root, ctx } = await open();
    await until(() => shown(ctx(), "left") !== null);
    const id = server.rows[0]?.id ?? "";
    expect(shown(ctx(), "left")).toBe(id);
    expect(server.rows).toHaveLength(1);
    const { wsPath } = fake.options();
    expect(typeof wsPath === "function" ? wsPath(id) : wsPath).toBe(`/api/terminals/${id}/open`);
    server.add("two");
    await until(() => labels(root).length === 2);
    expect(elsewhere).not.toHaveBeenCalled();
  });

  it("goes back from a new tab and forward to it, before the list has it", async () => {
    let isLate = false;
    const { root, ctx } = await open({
      delay: (row) => (row === "all" && isLate ? 60_000 : 0),
    });
    await until(() => shown(ctx(), "left") !== null && location.hash !== "");
    const first = shown(ctx(), "left");
    const pushed = pushesSince();
    isLate = true;
    root.querySelector<HTMLElement>(".wt-tab-new")?.click();
    await until(() => labels(root).length === 2 && pushed() === 1);
    const second = shown(ctx(), "left");
    expect(second).not.toBe(first);
    expect(location.hash).toBe(`#a-${second ?? ""}`);
    history.back();
    await until(() => shown(ctx(), "left") === first);
    history.forward();
    await until(() => shown(ctx(), "left") === second);
    expect(labels(root)).toHaveLength(2);
  });

  it("waits for the saved terminals, says so, and opens none beside them", async () => {
    server.restoring = true;
    const { root, surfaces, ctx } = await open();
    await until(() => surfaces.toastMessages().length > 0);
    expect(surfaces.toastMessages()).toEqual(["Restoring sessions, waiting…"]);
    server.add("one");
    await tick();
    expect(labels(root)).toEqual([]);
    server.restoring = false;
    server.moved();
    await until(() => shown(ctx(), "left") === "one");
    expect(server.calls).not.toContain("create");
  });

  it.each([
    ["starting", "Server is not ready yet, waiting…"],
    ["installing", "Server is installing what the terminals need, waiting…"],
    ["retrying", "Server tries a failed installation again, waiting…"],
  ])("says what a server that is %s waits for, and opens the terminal then", async (why, words) => {
    server.notReady = why;
    const { surfaces, ctx } = await open();
    await until(() => surfaces.toastMessages().length > 0);
    expect(surfaces.toastMessages()).toEqual([words]);
    server.notReady = "";
    await until(() => shown(ctx(), "left") !== null);
  });

  it.each([
    ["failed", "Server could not get ready for terminals. Its log says why"],
    ["settings", "Look at the settings first. No terminal starts before that"],
  ])("does not wait for a server whose %s need a person", async (why, words) => {
    server.notReady = why;
    const { surfaces } = await open();
    await until(() => surfaces.toastMessages().length > 0);
    await tick();
    const asked = [...server.calls];
    await new Promise((over) => setTimeout(over, 600));
    expect(server.calls).toEqual(asked);
    expect(surfaces.toastMessages()).toEqual([`Could not open a terminal. ${words}`]);
  });

  it("says why the saved terminals are not back yet, each time it is another reason", async () => {
    server.restoring = true;
    server.notReady = "installing";
    const { surfaces } = await open();
    await until(() => surfaces.toastMessages().length > 0);
    server.notReady = "failed";
    server.moved();
    await until(() => surfaces.toastMessages().length > 1);
    server.moved();
    await tick();
    expect(surfaces.toastMessages()).toEqual([
      "Server is installing what the terminals need, waiting…",
      "Server could not get ready for terminals. Its log says why",
    ]);
  });

  it("waits for the list when its first reads get no answer, and opens where it was", async () => {
    server.add("one");
    server.add("two");
    localStorage.setItem(
      "wt-arrangement:terminals",
      JSON.stringify({
        version: 1,
        open: false,
        left: "two",
        right: null,
        handle: 0.5,
        selected: "left",
      }),
    );
    let reads = 0;
    const { surfaces, ctx } = await open({
      fate: (row) => (row === "all" && ++reads < 6 ? "unsent" : "ok"),
    });
    await until(() => shown(ctx(), "left") !== null, 400);
    expect(shown(ctx(), "left")).toBe("two");
    expect(surfaces.toastMessages()).toEqual([]);
  });

  it("does not count what was read of a program for the one that runs after a restart", async () => {
    server.add("one", { status: "done", status_seq: 40 });
    const { ctx } = await open({ delay: (row) => (row === "seen" ? 40 : 0) });
    await until(() => shown(ctx(), "left") === "one");
    server.restart({ keep: true });
    server.change("one", { status: "done", status_seq: 1 });
    await until(() => server.rows[0]?.seen_seq === 1, 400);
    expect(server.rows[0]?.seen_seq).toBe(1);
  });

  it("finds its tab again by the id when the short name has gone to another", async () => {
    server.add("one", { alias: "first" });
    server.add("two", { alias: "second" });
    const before = await open();
    await until(() => activeLabels(before.root).join() === "one");
    before.api.switchTo("two");
    await until(() => activeLabels(before.root).join() === "two");
    before.term.destroy();
    history.replaceState(null, "", basePath);
    server.change("one", { alias: "second" });
    server.change("two", { alias: "first" });
    const after = await open();
    await until(() => shown(after.ctx(), "left") !== null);
    expect(shown(after.ctx(), "left")).toBe("two");
  });

  it("shows no tab again that is being closed, whatever is read in between", async () => {
    for (const id of ["one", "two", "three", "four"]) {
      server.add(id);
    }
    const { root } = await open({ delay: () => 15 });
    await until(() => labels(root).length === 4);
    vi.stubGlobal("confirm", () => true);
    const seen: string[] = [];
    const watch = new MutationObserver(() => seen.push(labels(root).join()));
    menuItem(openTabMenu(root, "one"), "Close others").click();
    await until(() => labels(root).length === 1);
    watch.observe(root, { childList: true, subtree: true });
    for (let i = 0; i < 5; i++) {
      server.change("one", { title: `one ${String(i)}` });
      await new Promise((r) => setTimeout(r, 12));
    }
    await until(() => server.rows.length === 1);
    await new Promise((r) => setTimeout(r, 60));
    watch.disconnect();
    expect(seen.filter((x) => x.includes(","))).toEqual([]);
  });

  it("calls a tab what the list says, whatever its program tells the socket", async () => {
    server.add("one");
    const { root, ctx } = await open();
    await until(() => shown(ctx(), "left") === "one");
    fake.callbacks().onMessage({ type: "title", title: "newer" });
    await tick();
    expect(labels(root)).toEqual(["one"]);
    server.change("one", { title: "newer" });
    await until(() => labels(root).join() === "newer");
    expect(labels(root)).toEqual(["newer"]);
  });

  it("goes back to the name the server has when two are refused", async () => {
    server.add("one", { name: "before" });
    const { root, surfaces } = await open({
      delay: (row) => (row === "rename" ? 10 : 0),
      fate: () => "ok",
    });
    await until(() => labels(root).join() === "before");
    const rename = (name: string): void => {
      renameFirst(root, name);
    };
    server.refuses = "terminal_unknown";
    rename("draft");
    rename("final");
    await until(() => surfaces.toastMessages().length > 0, 400);
    await until(() => labels(root).join() === "before", 400);
    expect(labels(root)).toEqual(["before"]);
  });

  const plus = (root: HTMLElement): unknown[] =>
    [".wt-tab-new", ".wt-switcher-new"].map((c) => root.querySelector<HTMLElement>(c)?.hidden);

  it("takes both plus buttons away with the last tab the server takes, and says so", async () => {
    server.limit = 2;
    server.add("one");
    const { root, api, surfaces } = await open();
    await until(() => labels(root).length === 1);
    expect(plus(root)).toEqual([false, false]);
    root.querySelector<HTMLElement>(".wt-tab-new")?.click();
    await until(() => labels(root).length === 2);
    expect(plus(root)).toEqual([true, true]);
    expect(surfaces.toastMessages()).toEqual(["Max tab count reached"]);
    await api.create();
    expect(server.rows).toHaveLength(2);
    expect(surfaces.toastMessages()).toEqual(["Max tab count reached", "Max tab count reached"]);
    server.close("one");
    await until(() => labels(root).length === 1);
    expect(plus(root)).toEqual([false, false]);
  });

  it("says nothing of a full server that another device has filled", async () => {
    server.limit = 2;
    server.add("one");
    const { root, surfaces } = await open();
    await until(() => labels(root).length === 1);
    server.add("two");
    await until(() => labels(root).length === 2);
    expect(plus(root)).toEqual([true, true]);
    expect(surfaces.toastMessages()).toEqual([]);
  });

  it("keeps the plus buttons where the server sets no limit", async () => {
    for (const id of ["one", "two", "three"]) {
      server.add(id);
    }
    const { root } = await open();
    await until(() => labels(root).length === 3);
    expect(plus(root)).toEqual([false, false]);
  });

  it("opens the terminal once the server has ended the one just closed", async () => {
    server.limit = 2;
    server.add("one");
    server.add("two");
    const page = server.page();
    let refusals = 2;
    const busy: TerminalServer = {
      ...page,
      calls: {
        ...page.calls,
        terminalsCreate: (args) =>
          refusals-- > 0
            ? Promise.resolve({ ok: false, status: 409, code: "terminal_limit" } as const)
            : page.calls.terminalsCreate(args),
      },
    };
    const root = rootIn(1000);
    const { api, surfaces } = await mountScripted(root, { opts: { server: busy } });
    await until(() => labels(root).length === 2);
    await api.close("one");
    await api.create();
    expect(refusals).toBeLessThan(0);
    expect(server.rows).toHaveLength(2);
    expect(surfaces.toastMessages()).toEqual(["Max tab count reached"]);
  });

  it("asks what stands against a connection before it tries again, and reads both lists", async () => {
    server.add("one");
    const { ctx } = await open();
    await until(() => shown(ctx(), "left") === "one");
    await tick();
    server.calls.length = 0;
    await fake.callbacks().beforeReconnect?.();
    await until(() => server.calls.length === 3);
    expect([...server.calls].sort()).toEqual(["all", "messages", "open.check"]);
  });

  it("leaves a terminal that opened after the page had gone to the next page", async () => {
    server.add("one");
    const { api, term, root } = await open({ delay: () => 10 });
    await until(() => labels(root).length === 1);
    void api.create();
    term.destroy();
    await until(() => server.rows.length === 2);
    await new Promise((r) => setTimeout(r, 60));
    expect(server.calls).not.toContain("close");
  });

  /** The notifications of the page. */
  function posted(): { title: string; body: string | undefined; open: boolean }[] {
    const posts: ReturnType<typeof posted> = [];
    vi.stubGlobal(
      "Notification",
      class {
        static permission = "granted";
        readonly post;
        constructor(title: string, o?: { body?: string }) {
          this.post = { title, body: o?.body, open: true };
          posts.push(this.post);
        }
        close(): void {
          this.post.open = false;
        }
      },
    );
    return posts;
  }

  it("keeps its tabs when the sign-in has ended, and takes a program's message off the desktop", async () => {
    const posts = posted();
    server.add("one");
    server.add("two", { name: "builds" });
    const { root } = await open({}, { signedOut: () => new Promise(() => undefined) });
    await until(() => labels(root).length === 2);
    server.change("two", { status: "done", status_seq: 1, seen_seq: 0 });
    server.say("two", { text: "Task finished" });
    await until(() => posts.length === 1);
    server.refusesList = 401;
    server.shut();
    expect(posts[0]?.open).toBe(false);
    await tick();
    expect(labels(root)).toHaveLength(2);
  });

  it("keeps a terminal that was opened just before the sign-in ended", async () => {
    server.add("one");
    let pause = 0; // before the list is read
    const { root } = await open(
      { delay: (row) => (row === "all" ? pause : 0) },
      { signedOut: () => new Promise(() => undefined) },
    );
    await until(() => labels(root).length === 1);
    pause = 200;
    root.querySelector<HTMLElement>(".wt-tab-new")?.click();
    await until(() => labels(root).length === 2); // by the answer, and no list with it
    server.refusesList = 401;
    server.shut();
    await new Promise((over) => setTimeout(over, 500));
    expect(labels(root)).toHaveLength(2);
  });

  it("keeps it too when a list from before it arrives after the sign-in ended", async () => {
    server.add("one");
    let isLate = false;
    let halves = 0; // of a call: before the server has it, and before the page has the answer
    let arrives = (): void => undefined;
    const arrived = new Promise<void>((over) => {
      arrives = over;
    });
    const { root } = await open(
      { delay: (row) => (row === "all" && isLate && (halves += 1) === 2 ? arrived : 0) },
      { signedOut: () => new Promise(() => undefined) },
    );
    await until(() => labels(root).length === 1);
    await tick();
    isLate = true;
    server.moved();
    await until(() => halves === 2);
    root.querySelector<HTMLElement>(".wt-tab-new")?.click();
    await until(() => labels(root).length === 2);
    server.refusesList = 401;
    server.shut();
    arrives();
    const seen = new Set<number>();
    await until(() => {
      seen.add(labels(root).length);
      return halves >= 4; // the next list was asked for, and refused
    });
    await tick();
    seen.add(labels(root).length);
    expect(halves).toBeGreaterThanOrEqual(4);
    expect([...seen]).toEqual([2]);
  });

  it("gives a new name up while the saved terminals wait for a server that failed", async () => {
    server.add("one", { name: "builds" });
    const { root, surfaces } = await open();
    await until(() => labels(root).length === 1);
    server.restoring = true;
    server.notReady = "failed";
    server.moved();
    await until(() => surfaces.toastMessages().length > 0);
    renameFirst(root, "deploys");
    await until(() => server.calls.includes("rename"));
    await tick();
    await until(() => labels(root)[0] === "builds");
    expect(server.calls.filter((c) => c === "rename")).toHaveLength(1);
  });

  it("shows no terminal any more to somebody who has lost the right to see them", async () => {
    server.add("one");
    server.add("two");
    const { root } = await open({}, { signedOut: () => new Promise(() => undefined) });
    await until(() => labels(root).length === 2);
    server.refusesList = 403;
    server.shut();
    await until(() => labels(root).length === 0);
    expect(server.calls).not.toContain("create");
  });

  it("posts a program's message with the tab's name, until somebody has seen what it was about", async () => {
    const posts = posted();
    server.add("one");
    server.add("two", { name: "builds" });
    const { root } = await open();
    await until(() => labels(root).length === 2);
    server.change("two", { status: "done", status_seq: 1, seen_seq: 0 });
    server.say("two", { text: "Task finished" });
    await until(() => posts.length === 1);
    expect(posts).toEqual([{ title: "builds", body: "Task finished", open: true }]);
    await tick();
    server.change("two", { seen_seq: 1 }); // on another device
    await until(() => posts[0]?.open === false);
  });

  it("needs the tabs feature, and opens no status stream with a tabbed preset", async () => {
    await expect(mountTerminal(rootIn(), { server: server.page() })).rejects.toThrow(
      /server requires the tabs feature/,
    );
    document.body.replaceChildren();
    const root = rootIn();
    await mountTerminal(root, { server: server.page(), features: presetTabbed });
    await until(() => labels(root).length === 1);
    expect(elsewhere).not.toHaveBeenCalled();
  });
});
