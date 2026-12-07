// tabs feature: a session sounds only while the tabs model holds it, and the
// unlocking gesture leaves the status stream open. The SoundEnv is the fake,
// because a test cannot dispatch a trusted gesture.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Engine from "@cplieger/web-terminal-engine";
import type { SessionStatus, StatusStreamCallbacks } from "@cplieger/web-terminal-engine";
import { tabs } from "./index.js";
import { CLOSE_TOMBSTONE_MS } from "./model.js";
import { engineNumbering } from "./test-helpers/sessions-server.js";
import { mountTerminal } from "../../test-helpers/mount.js";
import { fakeSoundEnv, type FakeSoundEnv } from "../../test-helpers/fake-audio.js";
import type { TerminalFeature, TerminalHandle } from "../../kernel/types.js";
import { activityMonitor, type ActivityMonitorApi } from "../activity-monitor.js";
import { presetSingle } from "../../presets/single.js";
import type * as Sound from "../../kernel/sound.js";

const audio = vi.hoisted(() => ({ fake: undefined as FakeSoundEnv | undefined, envs: 0 }));
const wire = vi.hoisted(() => ({
  streams: [] as { callbacks: StatusStreamCallbacks; closed: boolean }[],
}));

vi.mock("@cplieger/web-terminal-engine", async (importActual) => {
  const actual = await importActual<typeof Engine>();
  return {
    ...actual,
    connectStatusStream: (_path: string, callbacks: StatusStreamCallbacks) => {
      const stream = { callbacks, closed: false };
      wire.streams.push(stream);
      return {
        close: () => {
          stream.closed = true;
        },
      };
    },
  };
});

vi.mock("../../kernel/sound.js", async (importActual) => {
  const actual = await importActual<typeof Sound>();
  return {
    ...actual,
    browserSoundEnv: () => {
      audio.envs += 1;
      if (!audio.fake) {
        throw new Error("no fake sound env");
      }
      return audio.fake.env;
    },
  };
});

interface Monitor {
  readonly feature: TerminalFeature<ActivityMonitorApi>;
  emit(s: SessionStatus): void;
  open(): void;
  error(): void;
}

function fakeMonitor(): Monitor {
  const subs = new Set<(s: SessionStatus) => void>();
  const openSubs = new Set<() => void>();
  const errorSubs = new Set<() => void>();
  const number = engineNumbering();
  const fire = (set: Set<() => void>): void => {
    for (const cb of [...set]) {
      cb();
    }
  };
  return {
    feature: {
      name: "activityMonitor",
      scope: "shell",
      setup() {
        return {
          api: {
            onStatus(cb) {
              subs.add(cb);
              return () => subs.delete(cb);
            },
            current: () => undefined,
            onStreamOpen(cb) {
              openSubs.add(cb);
              return () => openSubs.delete(cb);
            },
            onStreamError(cb) {
              errorSubs.add(cb);
              return () => errorSubs.delete(cb);
            },
          },
          teardown: () => undefined,
        };
      },
    },
    emit(s) {
      const rec = number(s);
      for (const cb of [...subs]) {
        cb(rec);
      }
    },
    open: () => {
      fire(openSubs);
    },
    error: () => {
      fire(errorSubs);
    },
  };
}

interface Server {
  list: { id: string; title: string; createdAt: string; status: string }[];
  deleteStatus: number;
}
let server: Server;

function jsonResponse(body: unknown, status: number): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const fetchMock = vi.fn((url: string | URL, init?: RequestInit) => {
  const method = init?.method ?? "GET";
  const path = String(url);
  if (path.endsWith("/layout")) {
    return Promise.resolve(
      method === "PUT"
        ? jsonResponse(null, 204)
        : jsonResponse(
            { left: null, right: null, handle: 0.5, selected: "left", open: false },
            200,
          ),
    );
  }
  if (method === "DELETE") {
    const ok = server.deleteStatus === 204;
    return Promise.resolve(jsonResponse(ok ? null : { error: "gone wrong" }, server.deleteStatus));
  }
  if (method === "GET" && path === "/api/sessions") {
    return Promise.resolve(jsonResponse(server.list, 200));
  }
  return Promise.resolve(jsonResponse(null, 204));
});

let term: TerminalHandle | undefined;

beforeEach(() => {
  audio.fake = fakeSoundEnv();
  audio.envs = 0;
  wire.streams.length = 0;
  server = {
    list: [
      { id: "s1", title: "one", createdAt: "1", status: "idle" },
      { id: "s2", title: "two", createdAt: "2", status: "idle" },
    ],
    deleteStatus: 204,
  };
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  document.body.replaceChildren();
  localStorage.clear();
});

afterEach(() => {
  term?.destroy();
  term = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function until(pred: () => boolean, tries = 60): Promise<void> {
  for (let i = 0; i < tries && !pred(); i++) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

function chips(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(".wt-tab")];
}

async function mount(monitor: Monitor): Promise<HTMLElement> {
  const root = document.createElement("div");
  document.body.appendChild(root);
  term = await mountTerminal(root, {
    features: () => [monitor.feature, tabs({ activityMonitor: monitor.feature })],
  });
  await until(() => chips(root).length === server.list.length);
  expect(chips(root)).toHaveLength(server.list.length);
  return root;
}

function fake(): FakeSoundEnv {
  if (!audio.fake) {
    throw new Error("no fake sound env");
  }
  return audio.fake;
}

/** A qualifying gesture, and the browser starting the context it resumed. */
function unlock(): void {
  fake().gesture();
  fake().ctx().setState("running");
}

const CHIME = [
  { volume: 3, duration: 5, note: 13 },
  { volume: 3, duration: 5, note: 17 },
  { volume: 3, duration: 13, note: 20 },
];
/** One 7 s note, long enough to still be playing when the test acts. */
const LONG = [{ volume: 3, duration: 224, note: 13 }];

function withSound(id: string, sound: unknown, soundSeq: number): SessionStatus {
  const title = id === "s1" ? "one" : "two";
  return {
    id,
    title,
    createdAt: id === "s1" ? "1" : "2",
    status: "idle",
    sound,
    soundSeq,
  } as SessionStatus;
}

function oscillators(): number {
  return fake().contexts.reduce((n, c) => n + c.oscillators.length, 0);
}

function closeTab(root: HTMLElement, index: number): void {
  chips(root)[index]?.dispatchEvent(
    new MouseEvent("contextmenu", { clientX: 10, clientY: 10, bubbles: true, cancelable: true }),
  );
  [...root.querySelectorAll<HTMLButtonElement>(".wt-tab-menu button")]
    .find((b) => b.textContent === "Close")
    ?.click();
}

/** Move the wall clock the tombstone reads past its window. */
function passTombstone(): void {
  const later = Date.now() + CLOSE_TOMBSTONE_MS + 1;
  vi.spyOn(Date, "now").mockReturnValue(later);
}

describe("tabs: sounds from the status stream", () => {
  it("stays silent before a gesture and plays a session's sound after one", async () => {
    const monitor = fakeMonitor();
    await mount(monitor);

    monitor.emit(withSound("s2", CHIME, 1));
    expect(fake().contexts).toHaveLength(0);

    unlock();
    monitor.emit(withSound("s2", CHIME, 2));
    const freqs = fake()
      .ctx()
      .oscillators.map((o) => Math.round((o.frequency.events[0]?.value ?? 0) * 10) / 10);
    expect(freqs).toEqual([1046.5, 1318.5, 1568]);
  });

  it("forgets a session the server removed, and drops its late sound", async () => {
    const monitor = fakeMonitor();
    const root = await mount(monitor);
    unlock();
    monitor.emit(withSound("s2", LONG, 1));
    const playing = fake().ctx().oscillators[0];
    expect(playing?.cancelled).toBe(false);

    monitor.emit({ id: "s2", removed: true } as SessionStatus);
    await until(() => chips(root).length === 1);
    expect(chips(root)).toHaveLength(1);
    expect(playing?.cancelled).toBe(true);

    monitor.emit(withSound("s2", CHIME, 2));
    expect(oscillators()).toBe(1);
  });

  it("stops on a stream error, and drops a session deleted while the stream was down", async () => {
    const monitor = fakeMonitor();
    const root = await mount(monitor);
    unlock();
    monitor.emit(withSound("s2", LONG, 1));
    const playing = fake().ctx().oscillators[0];

    monitor.error();
    expect(playing?.cancelled).toBe(true);

    server.list = server.list.filter((s) => s.id !== "s2");
    monitor.open();
    await until(() => chips(root).length === 1);
    expect(chips(root)).toHaveLength(1);

    monitor.emit(withSound("s2", CHIME, 2));
    expect(oscillators()).toBe(1);
  });

  it("a failed close re-admitted after the tombstone keeps the budget it already spent", async () => {
    server.deleteStatus = 500;
    const monitor = fakeMonitor();
    const root = await mount(monitor);
    unlock();
    monitor.emit(withSound("s2", LONG, 1));
    fake().clock.t = 7;
    closeTab(root, 1);
    await until(() => chips(root).length === 1);
    expect(chips(root)).toHaveLength(1);

    passTombstone();
    fake().clock.t = 23;
    monitor.emit(withSound("s2", LONG, 2));
    expect(oscillators()).toBe(1);
    monitor.emit(withSound("s2", CHIME, 3));
    expect(oscillators()).toBe(4);
  });

  it("stops a new session's sound when it is removed before any commit builds its chip", async () => {
    const monitor = fakeMonitor();
    const root = await mount(monitor);
    unlock();
    monitor.emit({ ...withSound("s3", LONG, 1), title: "three", createdAt: "3" });
    const playing = fake().ctx().oscillators[0];
    expect(playing?.cancelled).toBe(false);
    monitor.emit({ id: "s3", removed: true } as SessionStatus);
    expect(playing?.cancelled).toBe(true);
    await until(() => false, 5);
    expect(chips(root)).toHaveLength(2);
  });

  it("plays again for a session a reconcile re-adds after a failed close", async () => {
    server.deleteStatus = 500;
    const monitor = fakeMonitor();
    const root = await mount(monitor);
    unlock();
    monitor.emit(withSound("s2", LONG, 1));
    const playing = fake().ctx().oscillators[0];

    closeTab(root, 1);
    await until(() => chips(root).length === 1);
    expect(chips(root)).toHaveLength(1);
    expect(playing?.cancelled).toBe(true);
    monitor.emit(withSound("s2", CHIME, 2));
    expect(oscillators()).toBe(1);

    passTombstone();
    monitor.open();
    await until(() => chips(root).length === 2);
    expect(chips(root)).toHaveLength(2);

    monitor.emit(withSound("s2", CHIME, 3));
    expect(oscillators()).toBe(4);
  });

  it("plays the sound of the status event that re-admits a session, before its chip is built", async () => {
    server.deleteStatus = 500;
    const monitor = fakeMonitor();
    const root = await mount(monitor);
    unlock();

    closeTab(root, 1);
    await until(() => chips(root).length === 1);
    expect(chips(root)).toHaveLength(1);

    passTombstone();
    monitor.emit(withSound("s2", CHIME, 1));
    expect(oscillators()).toBe(3);
    expect(chips(root)).toHaveLength(1);
    await until(() => chips(root).length === 2);
    expect(chips(root)).toHaveLength(2);
  });

  it.each([
    ["the first gesture", false],
    ["the gesture after an audio interruption", true],
  ])(
    "across %s, the stream stays open, a sound before it stays silent and each notification posts once",
    async (_name, interrupted) => {
      const posts: string[] = [];
      vi.stubGlobal(
        "Notification",
        class {
          static permission = "granted";
          onclick = null;
          constructor(_title: string, options?: { body?: string }) {
            posts.push(options?.body ?? "");
          }
          close = (): void => undefined;
        },
      );
      const monitorFeature = activityMonitor();
      const root = document.createElement("div");
      document.body.appendChild(root);
      term = await mountTerminal(root, {
        features: () => [monitorFeature, tabs({ activityMonitor: monitorFeature })],
      });
      await until(() => chips(root).length === server.list.length);
      const number = engineNumbering();
      if (interrupted) {
        unlock();
        fake().ctx().setState("interrupted");
      }
      const streams = wire.streams.length;
      const stream = wire.streams.at(-1);
      stream?.callbacks.onStatus(
        number({ ...withSound("s2", CHIME, 1), notification: "Task finished", notificationSeq: 1 }),
      );
      expect(oscillators()).toBe(0);
      expect(posts).toEqual(["Task finished"]);
      const inFlight = number({
        id: "s2",
        title: "two",
        createdAt: "2",
        status: "idle",
        notification: "Needs input",
        notificationSeq: 2,
      });

      fake().gesture();
      fake().ctx().setState("running");
      expect(wire.streams).toHaveLength(streams);
      expect(stream?.closed).toBe(false);
      stream?.callbacks.onStatus(inFlight);
      expect(posts).toEqual(["Task finished", "Needs input"]);

      stream?.callbacks.onStatus(number(withSound("s2", CHIME, 2)));
      expect(oscillators()).toBe(3);
      expect(posts).toEqual(["Task finished", "Needs input"]);
    },
  );

  it("two distinct batches the browser hands over after the return tap both play, and their notification posts once", async () => {
    const posts: string[] = [];
    vi.stubGlobal(
      "Notification",
      class {
        static permission = "granted";
        onclick = null;
        constructor(_title: string, options?: { body?: string }) {
          posts.push(options?.body ?? "");
        }
        close = (): void => undefined;
      },
    );
    const monitorFeature = activityMonitor();
    const root = document.createElement("div");
    document.body.appendChild(root);
    term = await mountTerminal(root, {
      features: () => [monitorFeature, tabs({ activityMonitor: monitorFeature })],
    });
    await until(() => chips(root).length === server.list.length);
    const number = engineNumbering();
    unlock();
    fake().ctx().setState("interrupted");
    const queued = [
      number({ ...withSound("s2", CHIME, 1), notification: "Task finished", notificationSeq: 1 }),
      number(withSound("s2", CHIME, 2)),
    ];

    fake().gesture();
    fake().ctx().setState("running");
    const stream = wire.streams.at(-1);
    for (const status of queued) {
      stream?.callbacks.onStatus(status);
    }
    expect(oscillators()).toBe(6);
    expect(posts).toEqual(["Task finished"]);
    stream?.callbacks.onStatus(queued[1] as SessionStatus);
    expect(oscillators()).toBe(6);
  });

  it("stops its sounds, drops its listeners and closes its context when the terminal is destroyed", async () => {
    const monitor = fakeMonitor();
    await mount(monitor);
    unlock();
    monitor.emit(withSound("s2", LONG, 1));
    const ctx = fake().ctx();
    const playing = ctx.oscillators[0];
    expect(playing?.cancelled).toBe(false);

    term?.destroy();
    term = undefined;
    expect(playing?.cancelled).toBe(true);
    expect(ctx.closes).toBe(1);
    expect(fake().registered).toHaveLength(0);
  });

  it("builds no player when tabs has no status monitor", async () => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    term = await mountTerminal(root, { features: () => [tabs()] });
    fake().gesture();
    expect(audio.envs).toBe(0);
    expect(fake().contexts).toHaveLength(0);
  });

  it("builds no player in presetSingle", async () => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    term = await mountTerminal(root, { features: () => presetSingle() });
    fake().gesture();
    expect(audio.envs).toBe(0);
    expect(fake().contexts).toHaveLength(0);
  });
});
