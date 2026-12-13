import { describe, it, expect, beforeEach, vi } from "vitest";
import type { SessionStatus, StatusStreamCallbacks } from "@cplieger/web-terminal-engine";
import type { TerminalContext } from "../kernel/types.js";
import { activityMonitor } from "./activity-monitor.js";

// activityMonitor.setup reads two things off its ctx: `shell.subscribeStatus`,
// the terminal's shared status stream, and `defer`, where it parks the
// unsubscribe for the terminal to run after teardown. The fake records the
// callbacks so a test can play the stream, and keeps the releases so a test can
// drain them the way the terminal does.
const stream: { callbacks: StatusStreamCallbacks | undefined } = { callbacks: undefined };
const off = vi.fn();
const subscribeStatus = vi.fn((_path: string, cb: StatusStreamCallbacks) => {
  stream.callbacks = cb;
  return off;
});
const captured = (s: SessionStatus): void => stream.callbacks?.onStatus(s);
const capturedOpen = (): void => stream.callbacks?.onOpen?.();
const capturedError = (): void => stream.callbacks?.onError?.();

let deferred: (() => void)[] = [];
const ctx = {
  shell: { subscribeStatus },
  defer: (release: () => void) => {
    deferred.push(release);
  },
} as unknown as TerminalContext;
function drainDeferred(): void {
  for (const release of deferred.reverse()) {
    release();
  }
  deferred = [];
}

const status = (id: string, extra: Partial<SessionStatus> = {}): SessionStatus => ({
  id,
  status: "working",
  title: "",
  createdAt: "2026-01-01T00:00:00Z",
  ...extra,
});

beforeEach(() => {
  subscribeStatus.mockClear();
  off.mockClear();
  stream.callbacks = undefined;
  deferred = [];
});

describe("activityMonitor: status map + fan-out", () => {
  it("subscribes once, to the events path it was given", async () => {
    await activityMonitor({ eventsPath: "/custom/events" }).setup(ctx);
    expect(subscribeStatus).toHaveBeenCalledTimes(1);
    expect(subscribeStatus.mock.calls[0]?.[0]).toBe("/custom/events");
  });

  it("subscribes to the engine's /api/sessions/events stream when no path is given", async () => {
    await activityMonitor().setup(ctx);
    expect(subscribeStatus.mock.calls[0]?.[0]).toBe("/api/sessions/events");
  });

  it("records each session's latest status and returns it from current()", async () => {
    const inst = await activityMonitor().setup(ctx);
    captured(status("s1", { status: "idle" }));
    expect(inst.api?.current("s1")?.status).toBe("idle");
    captured(status("s1", { status: "working" }));
    expect(inst.api?.current("s1")?.status).toBe("working");
    expect(inst.api?.current("absent")).toBeUndefined();
  });

  it("fans every status event out to all subscribers", async () => {
    const inst = await activityMonitor().setup(ctx);
    const seen: string[] = [];
    inst.api?.onStatus((s) => seen.push(`a:${s.id}`));
    inst.api?.onStatus((s) => seen.push(`b:${s.id}`));
    captured(status("s1"));
    expect(seen).toEqual(["a:s1", "b:s1"]);
  });

  it("drops a session from current() when a removed event arrives", async () => {
    const inst = await activityMonitor().setup(ctx);
    captured(status("s1"));
    expect(inst.api?.current("s1")).toBeDefined();
    captured(status("s1", { removed: true }));
    expect(inst.api?.current("s1")).toBeUndefined();
  });

  it("the onStatus unsubscribe stops further delivery", async () => {
    const inst = await activityMonitor().setup(ctx);
    let calls = 0;
    const off = inst.api?.onStatus(() => {
      calls++;
    });
    captured(status("s1"));
    off?.();
    captured(status("s1"));
    expect(calls).toBe(1);
  });

  it("teardown clears state, and the deferred release unsubscribes from the stream", async () => {
    const inst = await activityMonitor().setup(ctx);
    captured(status("s1"));
    inst.teardown();
    expect(inst.api?.current("s1")).toBeUndefined();
    // The unsubscribe is parked with the terminal at the subscribe, so a setup
    // that throws after subscribing releases it too; the terminal runs it after
    // teardown.
    expect(off).not.toHaveBeenCalled();
    drainDeferred();
    expect(off).toHaveBeenCalledTimes(1);
  });
});

describe("activityMonitor: subscriber isolation", () => {
  it("isolates a throwing subscriber: peers still run and the throw never propagates", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const inst = await activityMonitor().setup(ctx);
    let bCalled = false;
    inst.api?.onStatus(() => {
      throw new Error("boom");
    });
    inst.api?.onStatus(() => {
      bCalled = true;
    });
    // Must not throw out of the stream's onStatus callback.
    captured(status("s1"));
    expect(bCalled).toBe(true);
    expect(inst.api?.current("s1")).toBeDefined();
    expect(errSpy).toHaveBeenCalledTimes(1);
  });
});

describe("activityMonitor: stream-open fan-out (restart reconcile hook)", () => {
  it("notifies open subscribers on every stream (re)open", async () => {
    const inst = await activityMonitor().setup(ctx);
    let opens = 0;
    inst.api?.onStreamOpen?.(() => {
      opens++;
    });
    capturedOpen(); // initial connect
    capturedOpen(); // reconnect (e.g. after a manager restart)
    expect(opens).toBe(2);
  });

  it("catches a late subscriber up when the stream already opened", async () => {
    const inst = await activityMonitor().setup(ctx);
    capturedOpen(); // stream opens before anyone subscribes
    let opens = 0;
    inst.api?.onStreamOpen?.(() => {
      opens++;
    });
    expect(opens).toBe(1); // immediate catch-up
    capturedOpen();
    expect(opens).toBe(2);
  });

  it("the onStreamOpen unsubscribe stops further delivery", async () => {
    const inst = await activityMonitor().setup(ctx);
    capturedOpen();
    let opens = 0;
    const off = inst.api?.onStreamOpen?.(() => {
      opens++;
    });
    off?.();
    capturedOpen();
    expect(opens).toBe(1); // only the catch-up call
  });

  it("isolates a throwing open subscriber from its peers", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const inst = await activityMonitor().setup(ctx);
    let peerRan = false;
    inst.api?.onStreamOpen?.(() => {
      throw new Error("boom");
    });
    inst.api?.onStreamOpen?.(() => {
      peerRan = true;
    });
    capturedOpen();
    expect(peerRan).toBe(true);
    expect(errSpy).toHaveBeenCalledTimes(1);
    errSpy.mockRestore();
  });
});

describe("activityMonitor: stream-error fan-out", () => {
  it("notifies error subscribers on every stream error, and stops after unsubscribe", async () => {
    const inst = await activityMonitor().setup(ctx);
    const errors = vi.fn();
    const off = inst.api?.onStreamError?.(errors);
    capturedError();
    capturedError();
    expect(errors).toHaveBeenCalledTimes(2);
    off?.();
    capturedError();
    expect(errors).toHaveBeenCalledTimes(2);
  });

  it("isolates a throwing error subscriber from its peers", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const inst = await activityMonitor().setup(ctx);
    const peer = vi.fn();
    inst.api?.onStreamError?.(() => {
      throw new Error("boom");
    });
    inst.api?.onStreamError?.(peer);
    capturedError();
    expect(peer).toHaveBeenCalledTimes(1);
    expect(errSpy).toHaveBeenCalledTimes(1);
    errSpy.mockRestore();
  });

  it("delivers no stream error to a subscriber registered before teardown", async () => {
    const inst = await activityMonitor().setup(ctx);
    const errors = vi.fn();
    inst.api?.onStreamError?.(errors);
    inst.teardown();
    capturedError();
    expect(errors).not.toHaveBeenCalled();
  });
});

describe("activityMonitor: teardown releases the subscribers", () => {
  // The unsubscribe stops the stream's delivery, but an event already handed to
  // the callback is in flight and arrives afterwards; and the consumer (tabs)
  // holds its subscription across a whole page lifetime. So teardown drops the
  // subscriber sets rather than trusting the transport to fall silent, which is
  // what keeps a torn-down feature from calling back into a torn-down consumer.
  it("delivers no status to a subscriber registered before teardown", async () => {
    const inst = await activityMonitor().setup(ctx);
    const seen: string[] = [];
    inst.api?.onStatus((s) => seen.push(s.id));
    captured(status("before"));
    expect(seen).toEqual(["before"]);

    inst.teardown();
    captured(status("after"));

    expect(seen).toEqual(["before"]);
  });

  it("delivers no stream-open signal to a subscriber registered before teardown", async () => {
    // The open signal is the one that makes tabs run a full GET /api/sessions
    // reconcile, so a late one against a torn-down consumer is a request nobody
    // asked for, against state nobody owns any more.
    const inst = await activityMonitor().setup(ctx);
    const opens = vi.fn();
    inst.api?.onStreamOpen?.(opens);
    capturedOpen();
    expect(opens).toHaveBeenCalledTimes(1);

    inst.teardown();
    capturedOpen();

    expect(opens).toHaveBeenCalledTimes(1);
  });
});
