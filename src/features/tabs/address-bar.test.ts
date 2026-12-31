import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { createAddressBar, type AddressBar, type RouteOrigin } from "./address-bar.js";
import { pushesSince } from "./test-helpers/history.js";

const basePath = location.pathname + location.search;
let bar: AddressBar | null = null;

afterEach(() => {
  bar?.dispose();
  bar = null;
  history.replaceState(null, "", basePath);
});

const nextTask = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

// A popstate after history.back() is a task the browser queues; wait for it.
const navigated = (): Promise<void> =>
  new Promise((resolve) => {
    window.addEventListener(
      "popstate",
      () => {
        setTimeout(resolve, 0);
      },
      { once: true },
    );
  });

function mount(shown: { value: string | null }, applied: [string, RouteOrigin][] = []): AddressBar {
  bar = createAddressBar(window, {
    read: () => shown.value,
    apply: (fragment, origin) => {
      applied.push([fragment, origin]);
    },
  });
  return bar;
}

describe("createAddressBar", () => {
  it("canonicalises on start without adding an entry, and marks it", () => {
    const shown = { value: "#aaaa" };
    const pushed = pushesSince();
    mount(shown).start(true);
    expect(location.hash).toBe("#aaaa");
    expect(pushed()).toBe(0);
    expect(history.state).toEqual({ wtTabs: 1 });
  });

  describe("when the browser refuses one more entry", () => {
    /** A bar that shows `#aaaa` and is refused its entry for `#bbbb`. */
    function refusedAt(applied: [string, RouteOrigin][] = []): {
      b: AddressBar;
      shown: { value: string | null };
      push: ReturnType<typeof vi.spyOn>;
    } {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const shown = { value: "#aaaa" as string | null };
      const b = mount(shown, applied);
      b.start(true);
      const push = vi.spyOn(history, "pushState").mockImplementation(() => {
        throw new DOMException("more than 100 times per 10 seconds", "SecurityError");
      });
      shown.value = "#bbbb";
      b.schedule("push");
      vi.advanceTimersByTime(0);
      return { b, shown, push };
    }

    it("writes what the page shows by then two seconds later, as one entry", () => {
      const { b, shown, push } = refusedAt();
      push.mockRestore();
      const pushed = pushesSince();
      shown.value = "#cccc";
      b.schedule("replace");
      vi.advanceTimersByTime(1999);
      expect(location.hash).toBe("#aaaa");
      vi.advanceTimersByTime(1);
      expect(location.hash).toBe("#cccc");
      expect(pushed()).toBe(1);
    });

    it("follows a step back onto the address that still stands, and writes nothing over it", () => {
      const applied: [string, RouteOrigin][] = [];
      const { shown, push } = refusedAt(applied);
      push.mockRestore();
      shown.value = "#aaaa";
      window.dispatchEvent(new PopStateEvent("popstate"));
      expect(applied).toEqual([["#aaaa", "history"]]);
      vi.advanceTimersByTime(5000);
      expect(location.hash).toBe("#aaaa");
    });

    it("sees a write that the browser dropped without a word", () => {
      const { push } = refusedAt();
      push.mockImplementation(() => undefined);
      vi.advanceTimersByTime(2000);
      expect(location.hash).toBe("#aaaa");
      push.mockRestore();
      vi.advanceTimersByTime(2000);
      expect(location.hash).toBe("#bbbb");
    });

    it("gives up once the limit cannot be the reason any more", () => {
      const { push } = refusedAt();
      vi.advanceTimersByTime(60_000);
      expect(push).toHaveBeenCalledTimes(7);
    });

    it("writes nothing once the bar is gone", () => {
      const { b, push } = refusedAt();
      b.dispose();
      vi.advanceTimersByTime(5000);
      expect(push).toHaveBeenCalledTimes(1);
    });
  });

  it("writes nothing before start", async () => {
    const shown = { value: "#aaaa" };
    mount(shown).schedule("push");
    await nextTask();
    expect(location.hash).toBe("");
  });

  it("leaves the fragment alone on start(false)", () => {
    history.replaceState(null, "", "#stale");
    mount({ value: "#aaaa" }).start(false);
    expect(location.hash).toBe("#stale");
  });

  it("pushes one entry per task and lets push win over replace", async () => {
    const shown = { value: "#aaaa" };
    const b = mount(shown);
    b.start(true);
    const pushed = pushesSince();
    shown.value = "#bbbb";
    b.schedule("replace");
    b.schedule("push");
    b.schedule("replace");
    await nextTask();
    expect(location.hash).toBe("#bbbb");
    expect(pushed()).toBe(1);
  });

  it("replaces without adding an entry", async () => {
    const shown = { value: "#aaaa" };
    const b = mount(shown);
    b.start(true);
    const pushed = pushesSince();
    shown.value = "#bbbb";
    b.schedule("replace");
    await nextTask();
    expect(location.hash).toBe("#bbbb");
    expect(pushed()).toBe(0);
  });

  it("writes nothing when the fragment is already current", async () => {
    const shown = { value: "#aaaa" };
    const b = mount(shown);
    b.start(true);
    const pushed = pushesSince();
    b.schedule("push");
    await nextTask();
    expect(pushed()).toBe(0);
  });

  it("writes nothing while there is nothing to name", async () => {
    const shown: { value: string | null } = { value: "#aaaa" };
    const b = mount(shown);
    b.start(true);
    shown.value = null;
    b.schedule("push");
    await nextTask();
    expect(location.hash).toBe("#aaaa");
  });

  describe("a step onto a tab that has no name yet", () => {
    /** A page that shows #aaaa and then a tab without a name. */
    function unnamed(): { b: AddressBar; shown: { value: string }; pushed: () => number } {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const shown = { value: "#aaaa" };
      const b = mount(shown);
      b.start(true);
      const pushed = pushesSince();
      shown.value = "";
      b.schedule("push");
      vi.advanceTimersByTime(0);
      return { b, shown, pushed };
    }

    it("is one entry once the name is there, and the one before stays", () => {
      const { b, shown, pushed } = unnamed();
      b.schedule("replace"); // something else on the page has changed meanwhile
      vi.advanceTimersByTime(500);
      expect(location.hash).toBe("#aaaa");
      shown.value = "#bbbb";
      b.schedule("replace");
      vi.advanceTimersByTime(0);
      expect(location.hash).toBe("#bbbb");
      expect(pushed()).toBe(1);
      shown.value = "#cccc";
      b.schedule("replace");
      vi.advanceTimersByTime(0);
      expect(pushed()).toBe(1);
    });

    it("leaves the address without a fragment, and adds no entry, when no name comes", () => {
      const { pushed } = unnamed();
      vi.advanceTimersByTime(1999);
      expect(location.hash).toBe("#aaaa");
      vi.advanceTimersByTime(1);
      expect(location.hash).toBe("");
      expect(pushed()).toBe(0);
    });
  });

  it("keeps the path and the query", async () => {
    history.replaceState(null, "", `${basePath}${basePath.includes("?") ? "&" : "?"}k=v`);
    const keep = location.pathname + location.search;
    const shown = { value: "#aaaa" };
    const b = mount(shown);
    b.start(true);
    shown.value = "#bbbb";
    b.schedule("push");
    await nextTask();
    expect(location.pathname + location.search).toBe(keep);
    expect(location.hash).toBe("#bbbb");
  });

  it("applies a typed fragment once, as a deep link, then canonicalises", async () => {
    const shown = { value: "#aaaa" };
    const applied: [string, RouteOrigin][] = [];
    mount(shown, applied).start(true);
    shown.value = "#cccc";
    location.hash = "#bbbb";
    await nextTask();
    await nextTask();
    expect(applied).toEqual([["#bbbb", "deeplink"]]);
    expect(location.hash).toBe("#cccc");
    expect(history.state).toEqual({ wtTabs: 1 });
  });

  it("applies a back onto its own entry as history", async () => {
    const shown = { value: "#aaaa" };
    const applied: [string, RouteOrigin][] = [];
    const b = mount(shown, applied);
    b.start(true);
    shown.value = "#bbbb";
    b.schedule("push");
    await nextTask();
    const done = navigated();
    history.back();
    await done;
    expect(applied).toEqual([["#aaaa", "history"]]);
  });

  it("drops a schedule made while applying", async () => {
    const shown = { value: "#aaaa" };
    const b: AddressBar = createAddressBar(window, {
      read: () => shown.value,
      apply: () => {
        shown.value = "#dddd";
        b.schedule("push");
      },
    });
    bar = b;
    b.start(true);
    const push = vi.spyOn(history, "pushState");
    location.hash = "#bbbb";
    await nextTask();
    await nextTask();
    expect(push).not.toHaveBeenCalled();
    expect(location.hash).toBe("#dddd");
  });

  it("does nothing after dispose", async () => {
    const shown = { value: "#aaaa" };
    const apply = vi.fn();
    const b = createAddressBar(window, { read: () => shown.value, apply });
    b.start(true);
    b.dispose();
    location.hash = "#bbbb";
    await nextTask();
    b.schedule("push");
    await nextTask();
    expect(apply).not.toHaveBeenCalled();
    expect(location.hash).toBe("#bbbb");
  });

  it("reads a reload as a restore and a fresh load as a deep link", () => {
    const b = mount({ value: null });
    const spy = vi.spyOn(performance, "getEntriesByType");
    spy.mockReturnValue([{ type: "reload" } as unknown as PerformanceEntry]);
    expect(b.bootOrigin()).toBe("restore");
    spy.mockReturnValue([{ type: "back_forward" } as unknown as PerformanceEntry]);
    expect(b.bootOrigin()).toBe("restore");
    spy.mockReturnValue([{ type: "navigate" } as unknown as PerformanceEntry]);
    expect(b.bootOrigin()).toBe("deeplink");
    spy.mockReturnValue([]);
    expect(b.bootOrigin()).toBe("deeplink");
  });
});
