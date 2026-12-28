import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type * as Engine from "@cplieger/web-terminal-engine";
import { MIN_PANE_PX, SPLIT_GUTTER_PX } from "../../kernel/layout-policy.js";
import { keepOnDevice, keptHere, openWithoutAddress } from "./test-helpers/kept.js";
import {
  chipOf,
  gate,
  fakeMonitor,
  fakeServer,
  lateRejecting,
  menuItem,
  mountTabbed,
  nextCommit,
  openTabMenu,
  politeText,
  rootIn,
  settle,
  shown,
  tick,
  until,
  type FakeSessionServer,
} from "./test-helpers/split.js";

const fake = await vi.hoisted(async () => {
  const { createEngineFake } = await import("../../test-helpers/fake-engine.js");
  return createEngineFake();
});

vi.mock("@cplieger/web-terminal-engine", async (importActual) => {
  const actual = await importActual<typeof Engine>();
  fake.bindActual(actual);
  return { ...actual, createTerminalEngine: fake.createTerminalEngine };
});

let server: FakeSessionServer;

beforeEach(() => {
  fake.reset();
  server = fakeServer();
  vi.stubGlobal("fetch", server.fetch);
  document.body.replaceChildren();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A tab made earlier, as the server lists it: the ids change when a server starts
 *  again, the aliases stay. */
const row = (id: string, alias: string, createdAt: string) => ({
  id,
  alias,
  title: alias,
  createdAt,
  status: "idle",
});

describe("a page load opens on what was kept", () => {
  it("shows both panes, with the divider remembered and clamped, and the selected side, and asks the server for no arrangement", async () => {
    keepOnDevice({ open: true, left: "s1", right: "s2", handle: 0.3, selected: "right" });
    const root = rootIn();
    const { term, ctx, kept } = await mountTabbed(root, server);
    await tick();

    expect(server.lists()).toBe(1);
    expect(server.layoutReads()).toBe(1);
    expect(term.split?.isOpen()).toBe(true);
    expect(shown(ctx, "left")).toBe("s1");
    expect(shown(ctx, "right")).toBe("s2");
    expect(ctx.shell.selected()).toBe("right");
    expect(term.split?.state().committedRatio).toBe(0.3);
    expect(term.split?.state().ratio).toBe(MIN_PANE_PX / (1000 - SPLIT_GUTTER_PX));
    expect(root.style.getPropertyValue("--wt-split-ratio")).toBe(
      String(MIN_PANE_PX / (1000 - SPLIT_GUTTER_PX)),
    );
    expect(kept).toEqual([]);
    const writes = server.fetch.mock.calls.filter((c) => c[1]?.method === "PUT");
    expect(writes).toEqual([]);
  });

  it("restores the selection with no announcement of its own: the live region carries the split state alone", async () => {
    keepOnDevice({ open: true, left: "s1", right: "s2", handle: 0.5, selected: "right" });
    const root = rootIn();
    const { ctx } = await mountTabbed(root, server);

    expect(ctx.shell.selected()).toBe("right");
    expect(root.querySelector(".wt-split-handle")?.getAttribute("data-faces")).toBe("right");
    expect(politeText(root)).toBe("Split open");
  });

  it("shows an empty pane for a tab that is gone, and keeps it so", async () => {
    keepOnDevice({ open: true, left: "s1", right: "ghost", handle: 0.5, selected: "left" });
    const root = rootIn();
    const { term, ctx, kept } = await mountTabbed(root, server);
    await tick();

    expect(term.split?.isOpen()).toBe(true);
    expect(shown(ctx, "left")).toBe("s1");
    expect(ctx.shell.pane("right")?.state()).toBe("empty");
    expect(ctx.shell.selected()).toBe("left");
    expect(kept).toEqual([]);
  });

  it("opens the split collapsed when the row is too narrow for two panes", async () => {
    keepOnDevice({ open: true, left: "s1", right: "s2", handle: 0.5, selected: "left" });
    const root = rootIn(720);
    const { term, ctx, kept } = await mountTabbed(root, server);
    await tick();

    expect(term.split?.isOpen()).toBe(true);
    expect(term.split?.state().collapsed).toBe(true);
    expect(root.classList.contains("wt-split-collapsed")).toBe(true);
    expect(shown(ctx, "left")).toBe("s1");
    expect(shown(ctx, "right")).toBe("s2");
    expect(kept).toEqual([]);
  });

  it("opens on the first tab when none of the kept tabs exists any more", async () => {
    keepOnDevice({ open: true, left: "ghost", right: "gone", handle: 0.5, selected: "left" });
    const root = rootIn();
    const { term, ctx } = await mountTabbed(root, server);
    await tick();

    expect(term.split?.isOpen()).toBe(false);
    expect(shown(ctx, "left")).toBe("s1");
  });

  it("opens on the first tab, in one pane, on a device that kept nothing", async () => {
    const { term, ctx } = await mountTabbed(rootIn(), server);

    expect(term.split?.isOpen()).toBe(false);
    expect(shown(ctx, "left")).toBe("s1");
    expect(keptHere()).toEqual({
      left: "s1",
      right: null,
      handle: 0.5,
      selected: "left",
      open: false,
    });
  });

  it("finds the kept tabs again after a restart of the server gave them other ids", async () => {
    server.list = [row("s1", "one", "1"), row("s2", "two", "2")];
    const first = await mountTabbed(rootIn(), server);
    expect(first.api.snap("s2", "right")).toBe(true);
    first.term.destroy();
    openWithoutAddress();

    server.list = [row("t1", "one", "1"), row("t2", "two", "2")];
    const { ctx } = await mountTabbed(rootIn(), server);
    expect([shown(ctx, "left"), shown(ctx, "right")]).toEqual(["t1", "t2"]);
    expect(ctx.shell.selected()).toBe("right");
  });

  it("keeps its own arrangement when another window of the browser has another", async () => {
    const first = await mountTabbed(rootIn(), server);
    chipOf(first.root, "two").click();
    first.term.destroy();
    openWithoutAddress();
    localStorage.setItem(
      "wt-arrangement:/api/sessions",
      JSON.stringify({
        left: "s1",
        right: null,
        handle: 0.5,
        selected: "left",
        open: false,
        version: 1,
      }),
    );

    const reloaded = await mountTabbed(rootIn(), server);
    expect(shown(reloaded.ctx, "left")).toBe("s2");
  });
});

describe("what a page keeps", () => {
  it("a snap is kept once, and creates or closes no session", async () => {
    const root = rootIn();
    const { ctx, kept } = await mountTabbed(root, server);
    await tick();
    expect(kept).toEqual([]);

    menuItem(openTabMenu(root, "two"), "Snap to right").click();
    expect(shown(ctx, "left")).toBe("s1");
    expect(shown(ctx, "right")).toBe("s2");
    await tick();
    expect(kept).toEqual([{ left: "s1", right: "s2", handle: 0.5, selected: "right", open: true }]);
    expect(server.posts()).toBe(0);
    expect(server.deletes()).toEqual([]);
  });

  it("a swap is kept once, with no empty side in between", async () => {
    keepOnDevice({ open: true, left: "s1", right: "s2", handle: 0.5, selected: "right" });
    const root = rootIn();
    const { ctx, kept } = await mountTabbed(root, server);
    await tick();
    expect(kept).toEqual([]);

    menuItem(openTabMenu(root, "two"), "Snap to left").click();
    expect(shown(ctx, "left")).toBe("s2");
    expect(shown(ctx, "right")).toBe("s1");
    await tick();
    expect(kept).toEqual([{ left: "s2", right: "s1", handle: 0.5, selected: "left", open: true }]);
  });

  it("closing the only tab while the other pane is empty keeps nothing until the replacement exists, then the closed split", async () => {
    server.list = [{ id: "s1", title: "one", createdAt: "1", status: "idle" }];
    const root = rootIn();
    const { term, ctx, kept } = await mountTabbed(root, server);
    term.split?.open();
    const held = gate();
    server.postGate = held;

    menuItem(openTabMenu(root, "one"), "Close").click();
    await until(() => server.posts() === 1);
    await tick();
    await tick();
    expect(kept).toHaveLength(1);

    held.resolve();
    await until(() => shown(ctx, "left") === "s-new");
    await tick();
    expect(kept.at(-1)).toEqual({
      left: "s-new",
      right: null,
      handle: 0.5,
      selected: "left",
      open: false,
    });
  });

  it("closing the UNSELECTED pane's shown tab keeps the closed split once, the selected tab alone in it", async () => {
    const root = rootIn();
    const { ctx, kept } = await mountTabbed(root, server);
    menuItem(openTabMenu(root, "two"), "Snap to right").click();
    await tick();
    expect(ctx.shell.selected()).toBe("right");

    chipOf(root, "one").querySelector<HTMLElement>(".wt-tab-close")?.click();
    await until(() => server.deletes().includes("s1"));
    await tick();
    expect(shown(ctx, "left")).toBe("s2");
    expect(ctx.shell.selected()).toBe("left");
    expect(kept).toHaveLength(2);
    expect(kept[1]).toEqual({
      left: "s2",
      right: null,
      handle: 0.5,
      selected: "left",
      open: false,
    });
  });

  it("'Close others' removing the UNSELECTED pane's shown tab keeps the closed split once, the selected tab alone in it", async () => {
    server.list = [
      { id: "s1", title: "one", createdAt: "1", status: "idle" },
      { id: "s2", title: "two", createdAt: "2", status: "idle" },
      { id: "s3", title: "three", createdAt: "3", status: "idle" },
    ];
    const root = rootIn();
    const { ctx, kept } = await mountTabbed(root, server);
    menuItem(openTabMenu(root, "two"), "Snap to right").click();
    await tick();
    expect(ctx.shell.selected()).toBe("right");
    vi.spyOn(window, "confirm").mockReturnValue(true);

    menuItem(openTabMenu(root, "two"), "Close others").click();
    await until(() => server.deletes().length === 2);
    await tick();
    expect(shown(ctx, "left")).toBe("s2");
    expect(ctx.shell.selected()).toBe("left");
    expect(server.posts()).toBe(0);
    expect(kept).toHaveLength(2);
    expect(kept[1]).toEqual({
      left: "s2",
      right: null,
      handle: 0.5,
      selected: "left",
      open: false,
    });
  });

  it("a removed status for the UNSELECTED pane's shown tab keeps the closed split once, with no DELETE", async () => {
    const monitor = fakeMonitor();
    const root = rootIn();
    const { ctx, kept } = await mountTabbed(root, server, {
      tabsOpts: { activityMonitor: monitor.feature },
      before: [monitor.feature],
    });
    menuItem(openTabMenu(root, "two"), "Snap to right").click();
    await tick();

    monitor.emit({ id: "s1", title: "one", createdAt: "1", status: "idle", removed: true });
    await nextCommit();
    expect(shown(ctx, "left")).toBe("s2");
    expect(server.deletes()).toEqual([]);
    expect(kept).toHaveLength(2);
    expect(kept[1]).toEqual({
      left: "s2",
      right: null,
      handle: 0.5,
      selected: "left",
      open: false,
    });
  });

  it("a shown but UNSELECTED pane whose setup rejects keeps the emptied side once, selection unchanged", async () => {
    const late = lateRejecting();
    const root = rootIn();
    const { ctx, api, kept } = await mountTabbed(root, server, {
      opts: { onFatalError: () => true },
      panes: () => [late.feature()],
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(api.snap("s2", "right")).toBe(true);
    api.switchTo("s1");
    await tick();
    expect(shown(ctx, "right")).toBe("s2");
    expect(ctx.shell.selected()).toBe("left");
    const before = kept.length;

    late.reject();
    await tick();
    await tick();

    expect(ctx.shell.pane("right")?.state()).toBe("failed");
    expect(ctx.shell.selected()).toBe("left");
    expect(kept).toHaveLength(before + 1);
    expect(kept[before]).toEqual({
      left: "s1",
      right: null,
      handle: 0.5,
      selected: "left",
      open: true,
    });
  });

  it("closing every tab keeps the last arrangement until the replacement exists, then the closed split", async () => {
    const root = rootIn();
    const { term, ctx, kept } = await mountTabbed(root, server);
    menuItem(openTabMenu(root, "two"), "Snap to right").click();
    const held = gate();
    server.postGate = held;
    vi.spyOn(window, "confirm").mockReturnValue(true);

    menuItem(openTabMenu(root, "one"), "Close all").click();
    await until(() => server.posts() === 1);
    expect(term.split?.isOpen()).toBe(true);
    expect([shown(ctx, "left"), shown(ctx, "right")]).toEqual(["s1", "s2"]);
    await tick();
    await tick();
    expect(kept).toHaveLength(1);

    held.resolve();
    await until(() => shown(ctx, "left") === "s-new");
    expect(term.split?.isOpen()).toBe(false);
    expect(kept.at(-1)).toEqual({
      left: "s-new",
      right: null,
      handle: 0.5,
      selected: "left",
      open: false,
    });
  });

  it("the divider keeps the share a drag or an arrow key commits, and nothing for a move still under way, Enter or a double-click", async () => {
    const root = rootIn();
    const { term, kept } = await mountTabbed(root, server);
    menuItem(openTabMenu(root, "two"), "Snap to right").click();
    await tick();
    const handle = root.querySelector<HTMLElement>(":scope > .wt-split-handle");
    if (!handle) {
      throw new Error("the shell built no handle");
    }
    const pointer = { pointerId: 7, clientY: 100, bubbles: true, buttons: 1 };

    // The press at 500 grips the divider at 495 of the 990 px the panes share.
    handle.dispatchEvent(
      new PointerEvent("pointerdown", {
        ...pointer,
        clientX: 500,
        cancelable: true,
        isPrimary: true,
      }),
    );
    window.dispatchEvent(new PointerEvent("pointermove", { ...pointer, clientX: 401 }));
    await new Promise((r) => requestAnimationFrame(r));
    await tick();
    expect(term.split?.state().ratio).toBe(0.4);
    expect(kept).toHaveLength(1);
    window.dispatchEvent(new PointerEvent("pointerup", { ...pointer, clientX: 401 }));
    expect(kept[1]).toMatchObject({ open: true, handle: 0.4 });

    handle.focus();
    handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    handle.dispatchEvent(new KeyboardEvent("keyup", { key: "ArrowLeft", bubbles: true }));
    expect(kept[2]).toMatchObject({ open: true, handle: 380 / 990 });

    handle.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    handle.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
    handle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await tick();
    await tick();
    expect(term.split?.isOpen()).toBe(true);
    expect(kept).toHaveLength(3);
  });

  it("a collapse under the width two panes need, and the restore above it, change nothing", async () => {
    const root = rootIn();
    const { term, kept } = await mountTabbed(root, server);
    menuItem(openTabMenu(root, "two"), "Snap to right").click();
    await tick();

    root.style.width = "720px";
    await settle();
    expect(term.split?.state().collapsed).toBe(true);
    root.style.width = "730px";
    await settle();
    expect(term.split?.state().collapsed).toBe(false);
    await tick();
    expect(kept).toHaveLength(1);
  });
});
