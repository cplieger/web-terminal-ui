// kernel/status-share.ts tests: the one-stream-per-path rule, the fan-out, the
// two ways a stream is closed (the last subscriber leaving, and dispose), the
// suspend and restore a page freeze or return drives, and reopen's overlap.

import { describe, it, expect, vi } from "vitest";
import type { SessionStatus, StatusStreamCallbacks } from "@cplieger/web-terminal-engine";
import { createStatusShare, type StatusShare } from "./status-share.js";
import { createSoundPlayer } from "./sound.js";
import { fakeSoundEnv } from "../test-helpers/fake-audio.js";

interface FakeStream {
  readonly path: string;
  readonly callbacks: StatusStreamCallbacks;
  readonly close: ReturnType<typeof vi.fn>;
}

/** A share over a recording connector: every stream it opened, oldest first.
 *  A path in `failing` throws on open, as EventSource does on a bad URL. */
function harness(failing = new Set<string>()): { share: StatusShare; streams: FakeStream[] } {
  const streams: FakeStream[] = [];
  const share = createStatusShare((path, callbacks) => {
    if (failing.has(path)) {
      throw new SyntaxError(`bad URL ${path}`);
    }
    const close = vi.fn();
    streams.push({ path, callbacks, close });
    return { close };
  });
  return { share, streams };
}

const status = (id: string): SessionStatus => ({
  id,
  status: "working",
  title: "",
  createdAt: "2026-01-01T00:00:00Z",
});

function only(streams: FakeStream[]): FakeStream {
  expect(streams).toHaveLength(1);
  const s = streams[0];
  if (!s) {
    throw new Error("no stream");
  }
  return s;
}

describe("status share: one stream per path", () => {
  it("opens one stream for two subscribers of the same path and fans every event out to both", () => {
    const { share, streams } = harness();
    const seen: string[] = [];
    share.subscribe("/events", { onStatus: (s) => seen.push(`a:${s.id}`) });
    share.subscribe("/events", { onStatus: (s) => seen.push(`b:${s.id}`) });

    const stream = only(streams);
    expect(stream.path).toBe("/events");
    stream.callbacks.onStatus(status("s1"));
    expect(seen).toEqual(["a:s1", "b:s1"]);
  });

  it("opens a second stream for a second path", () => {
    const { share, streams } = harness();
    share.subscribe("/events", { onStatus: vi.fn() });
    share.subscribe("/other/events", { onStatus: vi.fn() });
    expect(streams.map((s) => s.path)).toEqual(["/events", "/other/events"]);
  });

  it("forwards open and error to every subscriber", () => {
    const { share, streams } = harness();
    const a = { onStatus: vi.fn(), onOpen: vi.fn(), onError: vi.fn() };
    const b = { onStatus: vi.fn(), onOpen: vi.fn(), onError: vi.fn() };
    share.subscribe("/events", a);
    share.subscribe("/events", b);

    only(streams).callbacks.onOpen?.();
    only(streams).callbacks.onError?.();
    expect(a.onOpen).toHaveBeenCalledTimes(1);
    expect(b.onOpen).toHaveBeenCalledTimes(1);
    expect(a.onError).toHaveBeenCalledTimes(1);
    expect(b.onError).toHaveBeenCalledTimes(1);
  });

  it("calls a late subscriber's onOpen at once when the stream has already opened", () => {
    const { share, streams } = harness();
    const early = { onStatus: vi.fn(), onOpen: vi.fn() };
    share.subscribe("/events", early);
    expect(early.onOpen).not.toHaveBeenCalled();

    only(streams).callbacks.onOpen?.();
    const late = { onStatus: vi.fn(), onOpen: vi.fn() };
    share.subscribe("/events", late);
    expect(late.onOpen).toHaveBeenCalledTimes(1);
    expect(early.onOpen).toHaveBeenCalledTimes(1);
  });

  it("a late subscriber whose immediate onOpen throws is still subscribed and still owns its unsubscribe", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { share, streams } = harness();
    const offEarly = share.subscribe("/events", { onStatus: vi.fn() });
    only(streams).callbacks.onOpen?.();

    const late = {
      onStatus: vi.fn(),
      onOpen: () => {
        throw new Error("boom");
      },
    };
    let offLate: (() => void) | undefined;
    expect(() => {
      offLate = share.subscribe("/events", late);
    }).not.toThrow();
    expect(errSpy).toHaveBeenCalledTimes(1);
    only(streams).callbacks.onStatus(status("s1"));
    expect(late.onStatus).toHaveBeenCalledTimes(1);

    offEarly();
    expect(only(streams).close).not.toHaveBeenCalled();
    offLate?.();
    expect(only(streams).close).toHaveBeenCalledTimes(1);
    errSpy.mockRestore();
  });

  it("keeps delivering to the peer of a subscriber that throws", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { share, streams } = harness();
    const peer = vi.fn();
    share.subscribe("/events", {
      onStatus: () => {
        throw new Error("boom");
      },
    });
    share.subscribe("/events", { onStatus: peer });

    expect(() => only(streams).callbacks.onStatus(status("s1"))).not.toThrow();
    expect(peer).toHaveBeenCalledTimes(1);
    expect(errSpy).toHaveBeenCalledTimes(1);
    errSpy.mockRestore();
  });
});

describe("status share: the stream closes when its subscriber count reaches zero", () => {
  it("first subscriber out, then the second: the stream closes once, at the second", () => {
    const { share, streams } = harness();
    const offA = share.subscribe("/events", { onStatus: vi.fn() });
    const offB = share.subscribe("/events", { onStatus: vi.fn() });
    const stream = only(streams);

    offA();
    expect(stream.close).not.toHaveBeenCalled();
    offB();
    expect(stream.close).toHaveBeenCalledTimes(1);
  });

  it("second subscriber out, then the first: the stream closes once, at the first", () => {
    const { share, streams } = harness();
    const offA = share.subscribe("/events", { onStatus: vi.fn() });
    const offB = share.subscribe("/events", { onStatus: vi.fn() });
    const stream = only(streams);

    offB();
    expect(stream.close).not.toHaveBeenCalled();
    offA();
    expect(stream.close).toHaveBeenCalledTimes(1);
  });

  it("an unsubscribed callback receives nothing more while its peer still does", () => {
    const { share, streams } = harness();
    const a = vi.fn();
    const b = vi.fn();
    const offA = share.subscribe("/events", { onStatus: a });
    share.subscribe("/events", { onStatus: b });

    offA();
    only(streams).callbacks.onStatus(status("s1"));
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledTimes(1);
  });

  it("a second call of one unsubscribe releases nothing: the peer's stream stays open", () => {
    const { share, streams } = harness();
    const offA = share.subscribe("/events", { onStatus: vi.fn() });
    share.subscribe("/events", { onStatus: vi.fn() });

    offA();
    offA();
    expect(only(streams).close).not.toHaveBeenCalled();
  });

  it("a subscribe after the last unsubscribe opens a fresh stream", () => {
    const { share, streams } = harness();
    const off = share.subscribe("/events", { onStatus: vi.fn() });
    off();
    share.subscribe("/events", { onStatus: vi.fn() });

    expect(streams).toHaveLength(2);
    expect(streams[0]?.close).toHaveBeenCalledTimes(1);
    expect(streams[1]?.close).not.toHaveBeenCalled();
  });
});

describe("status share: dispose", () => {
  it("closes every open stream once, and a later unsubscribe closes nothing again", () => {
    const { share, streams } = harness();
    const offA = share.subscribe("/events", { onStatus: vi.fn() });
    share.subscribe("/other/events", { onStatus: vi.fn() });

    share.dispose();
    expect(streams.map((s) => s.close.mock.calls.length)).toEqual([1, 1]);

    expect(() => offA()).not.toThrow();
    expect(streams.map((s) => s.close.mock.calls.length)).toEqual([1, 1]);
  });

  it("delivers nothing that arrives after dispose", () => {
    const { share, streams } = harness();
    const seen = vi.fn();
    share.subscribe("/events", { onStatus: seen });

    share.dispose();
    only(streams).callbacks.onStatus(status("late"));
    expect(seen).not.toHaveBeenCalled();
  });
});

describe("status share: suspend and restore", () => {
  it("closes on suspend, reopens on restore for the same subscriber, and its last unsubscribe closes the new stream", () => {
    const { share, streams } = harness();
    const a = { onStatus: vi.fn(), onOpen: vi.fn() };
    const off = share.subscribe("/events", a);
    share.suspend();
    expect(streams[0]?.close).toHaveBeenCalledTimes(1);
    share.restore();
    expect(streams).toHaveLength(2);
    streams[1]?.callbacks.onOpen?.();
    expect(a.onOpen).toHaveBeenCalledTimes(1);
    streams[1]?.callbacks.onStatus(status("s1"));
    expect(a.onStatus).toHaveBeenCalledTimes(1);
    off();
    expect(streams[1]?.close).toHaveBeenCalledTimes(1);
  });

  it("forwards nothing a suspended stream still delivers, before or after the restore", () => {
    const { share, streams } = harness();
    const a = { onStatus: vi.fn(), onOpen: vi.fn(), onError: vi.fn() };
    share.subscribe("/events", a);
    const old = streams[0];
    share.suspend();
    old?.callbacks.onStatus(status("s1"));
    share.restore();
    old?.callbacks.onStatus(status("s2"));
    old?.callbacks.onOpen?.();
    old?.callbacks.onError?.();
    expect(a.onStatus).not.toHaveBeenCalled();
    expect(a.onOpen).not.toHaveBeenCalled();
    expect(a.onError).not.toHaveBeenCalled();
  });

  it("restore() with no prior suspend() opens nothing and fans out nothing", () => {
    const { share, streams } = harness();
    const a = { onStatus: vi.fn(), onOpen: vi.fn() };
    share.subscribe("/events", a);
    share.restore();
    expect(streams).toHaveLength(1);
    expect(a.onOpen).not.toHaveBeenCalled();
  });

  it("a doubled suspend and restore opens one new stream per path and one onOpen per subscriber", () => {
    const { share, streams } = harness();
    const a = { onStatus: vi.fn(), onOpen: vi.fn() };
    const b = { onStatus: vi.fn(), onOpen: vi.fn() };
    share.subscribe("/events", a);
    share.subscribe("/other", b);
    share.suspend();
    share.suspend();
    share.restore();
    share.restore();
    expect(streams.map((s) => s.path)).toEqual(["/events", "/other", "/events", "/other"]);
    expect(streams.slice(0, 2).map((s) => s.close.mock.calls.length)).toEqual([1, 1]);
    streams[2]?.callbacks.onOpen?.();
    streams[3]?.callbacks.onOpen?.();
    expect(a.onOpen).toHaveBeenCalledTimes(1);
    expect(b.onOpen).toHaveBeenCalledTimes(1);
  });

  it("a subscriber joining while suspended opens nothing and gets onOpen only from the fresh stream", () => {
    const { share, streams } = harness();
    const a = { onStatus: vi.fn(), onOpen: vi.fn() };
    const b = { onStatus: vi.fn(), onOpen: vi.fn() };
    share.subscribe("/events", a);
    streams[0]?.callbacks.onOpen?.();
    expect(a.onOpen).toHaveBeenCalledTimes(1);
    share.suspend();
    share.subscribe("/events", b);
    share.subscribe("/new", { onStatus: vi.fn() });
    expect(streams).toHaveLength(1);
    expect(b.onOpen).not.toHaveBeenCalled();
    share.restore();
    expect(streams.map((s) => s.path)).toEqual(["/events", "/events", "/new"]);
    expect(a.onOpen).toHaveBeenCalledTimes(1);
    expect(b.onOpen).not.toHaveBeenCalled();
    streams[1]?.callbacks.onOpen?.();
    expect(a.onOpen).toHaveBeenCalledTimes(2);
    expect(b.onOpen).toHaveBeenCalledTimes(1);
  });

  it("an unsubscribe while suspended deletes the path, so restore reopens nothing for it", () => {
    const { share, streams } = harness();
    const off = share.subscribe("/events", { onStatus: vi.fn() });
    share.suspend();
    off();
    share.restore();
    expect(streams).toHaveLength(1);
    expect(streams[0]?.close).toHaveBeenCalledTimes(1);
  });

  it("a sound queued on the old stream never plays; only the fresh stream's sound does", () => {
    const { share, streams } = harness();
    const f = fakeSoundEnv();
    const player = createSoundPlayer(f.env);
    share.subscribe("/events", { onStatus: (s) => player.deliver(s) });
    const old = streams[0];
    share.suspend();
    share.restore();
    f.gesture();
    f.ctx().setState("running");
    const sound = [{ volume: 3, duration: 5, note: 13 }];
    const stale = { ...status("s1"), sound, soundSeq: 1 };
    const fresh = { ...status("s1"), sound, soundSeq: 2 };
    old?.callbacks.onStatus(stale);
    expect(f.ctx().oscillators).toHaveLength(0);
    streams[1]?.callbacks.onStatus(fresh);
    expect(f.ctx().oscillators).toHaveLength(1);
  });
});

describe("status share: reopen", () => {
  it("keeps the old stream forwarding without sound until the fresh one opens, then closes it", () => {
    const { share, streams } = harness();
    const a = { onStatus: vi.fn(), onOpen: vi.fn(), onError: vi.fn() };
    share.subscribe("/events", a);
    const old = streams[0];
    old?.callbacks.onOpen?.();
    share.reopen();
    expect(streams).toHaveLength(2);
    expect(old?.close).not.toHaveBeenCalled();

    const note = { ...status("s1"), notification: "done", notificationSeq: 4 };
    old?.callbacks.onStatus({
      ...note,
      sound: [{ volume: 3, duration: 5, note: 13 }],
      soundSeq: 2,
    });
    expect(a.onStatus).toHaveBeenCalledTimes(1);
    expect(a.onStatus).toHaveBeenLastCalledWith(note);
    old?.callbacks.onError?.();
    old?.callbacks.onOpen?.();
    expect(a.onError).not.toHaveBeenCalled();
    expect(a.onOpen).toHaveBeenCalledTimes(1);

    streams[1]?.callbacks.onOpen?.();
    expect(old?.close).toHaveBeenCalledTimes(1);
    expect(a.onOpen).toHaveBeenCalledTimes(2);
    old?.callbacks.onStatus(status("s2"));
    expect(a.onStatus).toHaveBeenCalledTimes(1);
    const sounding = {
      ...status("s1"),
      sound: [{ volume: 3, duration: 5, note: 13 }],
      soundSeq: 3,
    };
    streams[1]?.callbacks.onStatus(sounding);
    expect(a.onStatus).toHaveBeenLastCalledWith(sounding);
  });

  it("closes the old stream when the fresh one errors before it opens, and forwards that error", () => {
    const { share, streams } = harness();
    const a = { onStatus: vi.fn(), onError: vi.fn() };
    share.subscribe("/events", a);
    share.reopen();
    streams[1]?.callbacks.onError?.();
    expect(streams[0]?.close).toHaveBeenCalledTimes(1);
    expect(a.onError).toHaveBeenCalledTimes(1);
    streams[0]?.callbacks.onStatus(status("s1"));
    expect(a.onStatus).not.toHaveBeenCalled();
  });

  it("a second reopen closes the stream the first one replaced", () => {
    const { share, streams } = harness();
    const a = { onStatus: vi.fn() };
    share.subscribe("/events", a);
    share.reopen();
    share.reopen();
    expect(streams).toHaveLength(3);
    expect(streams[0]?.close).toHaveBeenCalledTimes(1);
    expect(streams[1]?.close).not.toHaveBeenCalled();
    streams[0]?.callbacks.onStatus(status("s0"));
    streams[1]?.callbacks.onStatus(status("s1"));
    expect(a.onStatus.mock.calls.map(([s]) => (s as SessionStatus).id)).toEqual(["s1"]);
  });

  it.each([
    ["suspend", (share: StatusShare) => share.suspend()],
    ["dispose", (share: StatusShare) => share.dispose()],
  ])("%s closes the replaced stream as well as the fresh one", (_name, end) => {
    const { share, streams } = harness();
    const a = { onStatus: vi.fn() };
    share.subscribe("/events", a);
    share.reopen();
    end(share);
    expect(streams[0]?.close).toHaveBeenCalledTimes(1);
    expect(streams[1]?.close).toHaveBeenCalledTimes(1);
    streams[0]?.callbacks.onStatus(status("s1"));
    expect(a.onStatus).not.toHaveBeenCalled();
  });

  it("the last unsubscribe during a reopen closes both streams", () => {
    const { share, streams } = harness();
    const off = share.subscribe("/events", { onStatus: vi.fn() });
    share.reopen();
    off();
    expect(streams[0]?.close).toHaveBeenCalledTimes(1);
    expect(streams[1]?.close).toHaveBeenCalledTimes(1);
  });

  it("does nothing while suspended", () => {
    const { share, streams } = harness();
    share.subscribe("/events", { onStatus: vi.fn() });
    share.suspend();
    share.reopen();
    expect(streams).toHaveLength(1);
    share.restore();
    expect(streams).toHaveLength(2);
  });

  it("a sound the browser queued on the old stream never plays after the reopen", () => {
    const { share, streams } = harness();
    const f = fakeSoundEnv();
    const player = createSoundPlayer(f.env, { onUnlock: () => share.reopen() });
    share.subscribe("/events", { onStatus: (s) => player.deliver(s) });
    const queued = streams[0];
    f.gesture();
    f.ctx().setState("running");
    const sound = [{ volume: 3, duration: 5, note: 13 }];
    queued?.callbacks.onStatus({ ...status("s1"), sound, soundSeq: 1 });
    expect(f.ctx().oscillators).toHaveLength(0);
    streams[1]?.callbacks.onStatus({ ...status("s1"), sound, soundSeq: 2 });
    expect(f.ctx().oscillators).toHaveLength(1);
  });
});

describe("status share: a stream that fails to open", () => {
  it("a reopen whose fresh open throws closes the old stream and reports the failure", () => {
    const failing = new Set<string>();
    const { share, streams } = harness(failing);
    const a = { onStatus: vi.fn(), onError: vi.fn() };
    share.subscribe("/events", a);
    failing.add("/events");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    share.reopen();
    expect(streams[0]?.close).toHaveBeenCalledTimes(1);
    expect(a.onError).toHaveBeenCalledTimes(1);
    streams[0]?.callbacks.onStatus(status("s1"));
    expect(a.onStatus).not.toHaveBeenCalled();
  });

  it("a failed first open propagates, keeps no entry, and the next subscribe opens", () => {
    const failing = new Set(["/bad"]);
    const { share, streams } = harness(failing);
    const refused = { onStatus: vi.fn() };
    expect(() => share.subscribe("/bad", refused)).toThrow(SyntaxError);
    failing.clear();
    const a = { onStatus: vi.fn() };
    share.subscribe("/bad", a);
    expect(streams.map((s) => s.path)).toEqual(["/bad"]);
    streams[0]?.callbacks.onStatus(status("s1"));
    expect(a.onStatus).toHaveBeenCalledTimes(1);
    expect(refused.onStatus).not.toHaveBeenCalled();
  });

  it("restore opens the other paths, reports the failure to that path's subscribers, and retries it later", () => {
    const failing = new Set<string>();
    const { share, streams } = harness(failing);
    const bad = { onStatus: vi.fn(), onError: vi.fn() };
    const good = { onStatus: vi.fn(), onError: vi.fn() };
    share.suspend();
    share.subscribe("/bad", bad);
    share.subscribe("/good", good);
    failing.add("/bad");
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() => {
      share.restore();
    }).not.toThrow();
    expect(logged).toHaveBeenCalled();
    expect(bad.onError).toHaveBeenCalledTimes(1);
    expect(good.onError).not.toHaveBeenCalled();
    expect(streams.map((s) => s.path)).toEqual(["/good"]);
    streams[0]?.callbacks.onStatus(status("s1"));
    expect(good.onStatus).toHaveBeenCalledTimes(1);

    failing.clear();
    share.subscribe("/bad", { onStatus: vi.fn() });
    expect(streams.map((s) => s.path)).toEqual(["/good", "/bad"]);
    streams[1]?.callbacks.onStatus(status("s2"));
    expect(bad.onStatus).toHaveBeenCalledTimes(1);
    logged.mockRestore();
  });
});
