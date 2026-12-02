// kernel/sound.ts tests: the DECPS player behind the tabs feature. Every
// capability is injected (SoundEnv), so the autoplay gate, the scheduling and
// the drop rules run against a recording AudioContext and a test clock.

import { describe, it, expect, vi } from "vitest";
import { browserSoundEnv, createSoundPlayer, type GestureLike, type SoundPlayer } from "./sound.js";
import {
  fakeSoundEnv,
  type FakeAudioContext,
  type FakeSoundEnv,
} from "../test-helpers/fake-audio.js";

interface N {
  volume: number;
  duration: number;
  note: number;
}
const n = (volume: number, duration: number, note: number): N => ({ volume, duration, note });
const chime = [n(3, 5, 13), n(3, 5, 17), n(3, 13, 20)];

/** Each player's env, so a delivery is stamped on its clock. */
const envs = new WeakMap<SoundPlayer, FakeSoundEnv>();

function setup(opts: { ctor?: boolean } = {}): { f: FakeSoundEnv; player: SoundPlayer } {
  const f = fakeSoundEnv(opts);
  const player = createSoundPlayer(f.env);
  envs.set(player, f);
  return { f, player };
}

/** A player whose context runs after one qualifying gesture. */
function unlocked(): { f: FakeSoundEnv; player: SoundPlayer; ctx: FakeAudioContext } {
  const { f, player } = setup();
  f.gesture();
  const ctx = f.ctx();
  ctx.setState("running");
  return { f, player, ctx };
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/** Deliver a sound the stream received now, by the player's clock. */
function play(player: SoundPlayer, id: string, seq: number, sound: unknown): boolean {
  const receivedAt = (envs.get(player)?.clock.t ?? 0) * 1000;
  return player.deliver({ id, sound, soundSeq: seq, receivedAt });
}

describe("sound: before a gesture", () => {
  it("a sound event constructs no context and plays nothing", () => {
    const { f, player } = setup();
    expect(play(player, "a", 1, chime)).toBe(false);
    expect(f.contexts).toHaveLength(0);
  });
});

describe("sound: the gesture filter", () => {
  it("an Escape keydown constructs no context and leaves the listeners armed", () => {
    const { f } = setup();
    f.fire("keydown", { key: "Escape" });
    expect(f.contexts).toHaveLength(0);
    expect(f.armed("keydown")).toBe(true);
  });

  it("an untrusted event and a mouse pointerup construct no context", () => {
    const { f } = setup();
    f.fire("keydown", { key: "a", isTrusted: false });
    f.fire("pointerup", { pointerType: "mouse" });
    f.fire("pointerdown", { pointerType: "touch" });
    expect(f.contexts).toHaveLength(0);
  });

  it("a trusted keydown the user agent reports as no activation constructs no context", () => {
    const { f } = setup();
    f.activation = false;
    f.gesture();
    expect(f.contexts).toHaveLength(0);
  });

  it("transient activation never admits an untrusted keydown or an Escape", () => {
    const { f } = setup();
    f.gesture();
    expect(f.ctx().resumes).toHaveLength(1);
    f.activation = true;
    f.fire("keydown", { key: "a", isTrusted: false });
    f.fire("keydown", { key: "Escape" });
    expect(f.ctx().resumes).toHaveLength(1);
  });

  it("a mouse pointerdown alone constructs and resumes the context", () => {
    const { f } = setup();
    f.fire("pointerdown", { pointerType: "mouse" });
    expect(f.contexts).toHaveLength(1);
    expect(f.ctx().resumes).toHaveLength(1);
  });

  it.each([
    ["mousedown", {}],
    ["touchend", {}],
    ["pointerup", { pointerType: "touch" }],
  ] as const)("a trusted %s unlocks", (type, init) => {
    const { f } = setup();
    f.fire(type, init);
    expect(f.contexts).toHaveLength(1);
  });

  it("registers the activation events and freeze on the document and pagehide on the window", () => {
    const { f } = setup();
    const at = (target: "doc" | "win"): string[] =>
      f.registered
        .filter((r) => r.target === target)
        .map((r) => r.type)
        .sort();
    expect(at("doc")).toEqual([
      "freeze",
      "keydown",
      "mousedown",
      "pointerdown",
      "pointerup",
      "touchend",
    ]);
    expect(at("win")).toEqual(["pagehide"]);
  });
});

describe("sound: unlock", () => {
  it("keeps the listeners while resume() is pending and drops them once the context runs", () => {
    const { f } = setup();
    f.gesture();
    expect(f.ctx().resumes).toHaveLength(1);
    expect(f.armed("keydown")).toBe(true);
    f.ctx().setState("running");
    expect(f.armed("keydown")).toBe(false);
    expect(f.armed("pointerdown")).toBe(false);
    expect(f.registered.map((r) => r.type).sort()).toEqual(["freeze", "pagehide"]);
  });

  it("a second gesture after one that left the context suspended resumes the same context again", () => {
    const { f } = setup();
    f.gesture();
    f.gesture();
    expect(f.contexts).toHaveLength(1);
    expect(f.ctx().resumes).toHaveLength(2);
  });

  it("a delivery never calls resume(), and a late settle schedules nothing", async () => {
    const { f, player } = setup();
    f.gesture();
    for (let seq = 1; seq <= 50; seq++) {
      expect(play(player, "a", seq, chime)).toBe(false);
    }
    expect(f.ctx().resumes).toHaveLength(1);
    f.gesture();
    expect(f.ctx().resumes).toHaveLength(2);
    for (const p of f.ctx().resumes) {
      p.resolve();
    }
    await flush();
    expect(f.ctx().oscillators).toHaveLength(0);
  });
});

describe("sound: interruption", () => {
  it("stops every source when the context leaves running, and a return plays none of the rest", () => {
    const { f, player, ctx } = unlocked();
    expect(play(player, "a", 1, chime)).toBe(true);
    f.clock.t = 0.2;
    ctx.setState("interrupted");
    expect(ctx.oscillators.every((o) => o.cancelled && o.disconnected)).toBe(true);
    expect(ctx.gains.every((g) => g.disconnected)).toBe(true);
    f.clock.t = 300;
    ctx.setState("running");
    expect(ctx.oscillators).toHaveLength(3);
    expect(ctx.live()).toHaveLength(0);
  });

  it("re-arms the listeners on loss; the return gesture resumes and a fresh sound plays", () => {
    const { f, player, ctx } = unlocked();
    ctx.setState("suspended");
    expect(f.armed("keydown")).toBe(true);
    f.gesture();
    expect(ctx.resumes).toHaveLength(2);
    ctx.setState("running");
    expect(play(player, "a", 1, chime)).toBe(true);
  });

  it("a spontaneous running after an interruption, before any tap, leaves a fresh sound dropped", () => {
    const { player, ctx } = unlocked();
    ctx.setState("interrupted");
    ctx.setState("running");
    expect(play(player, "a", 1, chime)).toBe(false);
  });

  it("a resume() from before the interruption settling after it plays nothing and needs a new tap", async () => {
    const { f, player, ctx } = unlocked();
    ctx.setState("interrupted");
    ctx.resumes[0]?.resolve();
    await flush();
    ctx.setState("running");
    expect(play(player, "a", 1, chime)).toBe(false);
    expect(f.armed("keydown")).toBe(true);
  });

  it("discards a closed context: the next gesture builds and resumes a new one", () => {
    const { f, player, ctx } = unlocked();
    ctx.setState("closed");
    f.gesture();
    expect(f.contexts).toHaveLength(2);
    const second = f.ctx();
    expect(second.resumes).toHaveLength(1);
    expect(() => {
      ctx.setState("running");
    }).not.toThrow();
    expect(play(player, "a", 1, chime)).toBe(false);
    second.setState("running");
    expect(play(player, "a", 2, chime)).toBe(true);
    expect(ctx.oscillators).toHaveLength(0);
  });

  it("after destroy() a late statechange touches nothing and throws nothing", () => {
    const { player, ctx } = unlocked();
    player.destroy();
    expect(() => {
      ctx.setState("suspended");
    }).not.toThrow();
    expect(ctx.closes).toBe(1);
  });
});

describe("sound: page lifecycle", () => {
  it.each([
    ["freeze", "doc"],
    ["pagehide", "win"],
  ] as const)("after %s nothing plays until the next gesture", (type, target) => {
    const { f, player, ctx } = unlocked();
    expect(play(player, "a", 1, chime)).toBe(true);
    f.fire(type, {}, target);
    expect(ctx.live()).toHaveLength(0);
    expect(play(player, "a", 2, chime)).toBe(false);
    f.gesture();
    expect(play(player, "a", 3, chime)).toBe(true);
  });
});

describe("sound: playback", () => {
  it("schedules triangle oscillators at the DECPS pitches, back to back", () => {
    const { f, player, ctx } = unlocked();
    f.clock.t = 1;
    expect(play(player, "a", 1, chime)).toBe(true);
    expect(ctx.oscillators.map((o) => o.type)).toEqual(["triangle", "triangle", "triangle"]);
    expect(ctx.oscillators.map((o) => o.frequency.events[0]?.value.toFixed(1))).toEqual([
      "1046.5",
      "1318.5",
      "1568.0",
    ]);
    expect(ctx.oscillators.map((o) => o.startAt)).toEqual([1, 1 + 5 / 32, 1 + 10 / 32]);
    expect(ctx.oscillators.map((o) => o.stopAt)).toEqual([1 + 5 / 32, 1 + 10 / 32, 1 + 23 / 32]);
  });

  it("scales the gain by volume with ramps inside the note", () => {
    const { player, ctx } = unlocked();
    play(player, "a", 1, [n(7, 32, 13)]);
    play(player, "a", 2, [n(1, 32, 13)]);
    const shape = (i: number): [string, number, number][] =>
      (ctx.gains[i]?.gain.events ?? []).map((e) => [e.kind, e.value, Math.round(e.time * 1000)]);
    expect(shape(0)).toEqual([
      ["set", 0, 0],
      ["ramp", 0.25, 5],
      ["set", 0.25, 995],
      ["ramp", 0, 1000],
    ]);
    expect(shape(1)[1]?.[1]).toBeCloseTo(0.25 / 7);
  });

  it("a rest schedules no oscillator but advances time", () => {
    const { player, ctx } = unlocked();
    play(player, "a", 1, [n(3, 5, 0), n(3, 5, 13)]);
    expect(ctx.oscillators).toHaveLength(1);
    expect(ctx.oscillators[0]?.startAt).toBe(5 / 32);
  });

  it("a zero-volume note reserves its time and charges the budget", () => {
    const { f, player, ctx } = unlocked();
    expect(play(player, "a", 1, [n(0, 32, 13)])).toBe(true);
    expect(ctx.oscillators).toHaveLength(0);
    expect(play(player, "a", 2, [n(3, 5, 13)])).toBe(true);
    expect(ctx.oscillators[0]?.startAt).toBe(1);
    f.clock.t = 1.5;
    expect(play(player, "a", 3, [n(3, 225, 13)])).toBe(false);
    expect(play(player, "a", 4, [n(3, 219, 13)])).toBe(true);
  });

  it("a zero-duration entry creates nothing and leaves the next note its full span", () => {
    const { player, ctx } = unlocked();
    expect(() => play(player, "a", 1, [n(3, 0, 13), n(3, 5, 17)])).not.toThrow();
    expect(ctx.oscillators).toHaveLength(1);
    expect(ctx.oscillators[0]?.startAt).toBe(0);
    expect(ctx.oscillators[0]?.stopAt).toBe(5 / 32);
    const times = [...ctx.oscillators, ...ctx.gains].flatMap((node) =>
      "frequency" in node ? node.frequency.events : node.gain.events,
    );
    expect(times.every((e) => e.time >= 0)).toBe(true);
  });

  it("very short notes keep every automation time inside the note", () => {
    const { player, ctx } = unlocked();
    play(player, "a", 1, [n(3, 1, 13)]);
    const times = ctx.gains[0]?.gain.events.map((e) => e.time) ?? [];
    expect(Math.min(...times)).toBe(0);
    expect(Math.max(...times)).toBe(1 / 32);
  });
});

describe("sound: dropped sounds", () => {
  it("drops a sound while the context is suspended, and a late settle schedules none", async () => {
    const { f, player } = setup();
    f.gesture();
    expect(play(player, "a", 1, chime)).toBe(false);
    f.ctx().resumes[0]?.resolve();
    await flush();
    expect(f.ctx().oscillators).toHaveLength(0);
  });

  it("drops another session's sound while one plays", () => {
    const { player, ctx } = unlocked();
    expect(play(player, "a", 1, chime)).toBe(true);
    expect(play(player, "b", 1, chime)).toBe(false);
    expect(ctx.oscillators).toHaveLength(3);
  });

  it("drops a repeated or older soundSeq", () => {
    const { f, player } = unlocked();
    expect(play(player, "a", 5, [n(3, 1, 13)])).toBe(true);
    f.clock.t = 1;
    expect(play(player, "a", 5, [n(3, 1, 13)])).toBe(false);
    expect(play(player, "a", 4, [n(3, 1, 13)])).toBe(false);
    expect(play(player, "a", 6, [n(3, 1, 13)])).toBe(true);
  });

  it.each([
    ["a non-array", { volume: 3, duration: 5, note: 13 }],
    ["an empty array", []],
    ["17 entries", Array.from({ length: 17 }, () => n(3, 1, 13))],
    ["a float", [n(3, 1.5, 13)]],
    ["a negative value", [n(-1, 5, 13)]],
    ["an out-of-range volume", [n(8, 5, 13)]],
    ["an out-of-range duration", [n(3, 256, 13)]],
    ["an out-of-range note", [n(3, 5, 26)]],
    ["a string field", [{ volume: "3", duration: 5, note: 13 }]],
    ["a null entry", [null]],
    ["one bad entry among good ones", [n(3, 5, 13), n(3, 5, 99)]],
  ])("rejects %s without advancing the sequence", (_name, sound) => {
    const { player, ctx } = unlocked();
    expect(play(player, "a", 1, sound)).toBe(false);
    expect(ctx.oscillators).toHaveLength(0);
    expect(play(player, "a", 1, chime)).toBe(true);
  });

  it.each([
    ["absent", undefined],
    ["0", 0],
    ["negative", -1],
    ["a float", 1.5],
    ["2 ** 53", 2 ** 53],
    ["NaN", Number.NaN],
  ])("rejects a soundSeq that is %s, and the next valid one still plays", (_name, seq) => {
    const { player } = unlocked();
    expect(
      player.deliver(
        seq === undefined
          ? { id: "a", sound: chime, receivedAt: 0 }
          : { id: "a", sound: chime, soundSeq: seq, receivedAt: 0 },
      ),
    ).toBe(false);
    expect(play(player, "a", 1, chime)).toBe(true);
  });

  it("rejects an event with no session id", () => {
    const { player, ctx } = unlocked();
    expect(play(player, "", 1, chime)).toBe(false);
    expect(ctx.oscillators).toHaveLength(0);
  });
});

describe("sound: dedupe runs before the drop checks", () => {
  it("a sound dropped while another session played is not played when redelivered", () => {
    const { f, player } = unlocked();
    play(player, "a", 1, chime);
    expect(play(player, "b", 7, chime)).toBe(false);
    f.clock.t = 2;
    expect(play(player, "b", 7, chime)).toBe(false);
    expect(play(player, "b", 8, chime)).toBe(true);
  });

  it("a sound dropped before the gesture is not played when redelivered after it", () => {
    const { f, player } = setup();
    expect(play(player, "a", 3, chime)).toBe(false);
    f.gesture();
    f.ctx().setState("running");
    expect(play(player, "a", 3, chime)).toBe(false);
    expect(play(player, "a", 4, chime)).toBe(true);
  });
});

describe("sound: same-session append", () => {
  it("a continuation from the playing session starts at the first sound's end", () => {
    const { player, ctx } = unlocked();
    play(player, "a", 1, chime);
    expect(play(player, "a", 2, [n(3, 5, 13)])).toBe(true);
    expect(ctx.oscillators[3]?.startAt).toBe(23 / 32);
  });

  it("a continuation after the first sound ended starts now with its full duration", () => {
    const { f, player, ctx } = unlocked();
    play(player, "a", 1, [n(3, 5, 13)]);
    f.clock.t = 0.25;
    expect(play(player, "a", 2, [n(3, 5, 17), n(3, 5, 20)])).toBe(true);
    expect(ctx.oscillators.slice(1).map((o) => [o.startAt, o.stopAt])).toEqual([
      [0.25, 0.25 + 5 / 32],
      [0.25 + 5 / 32, 0.25 + 10 / 32],
    ]);
  });
});

describe("sound: the 16-note bound", () => {
  it("holds at most 16 notes scheduled and not yet ended, then schedules again once they end", () => {
    const { f, player, ctx } = unlocked();
    const ten = Array.from({ length: 10 }, () => n(3, 1, 13));
    expect(play(player, "a", 1, ten)).toBe(true);
    expect(play(player, "a", 2, ten)).toBe(true);
    expect(ctx.oscillators).toHaveLength(16);
    f.clock.t = 1;
    expect(play(player, "a", 3, [n(3, 1, 13)])).toBe(true);
    expect(ctx.oscillators).toHaveLength(17);
  });

  it("counts positive-duration rests among the held notes", () => {
    const { player, ctx } = unlocked();
    const rests = Array.from({ length: 16 }, () => n(3, 1, 0));
    expect(play(player, "a", 1, rests)).toBe(true);
    expect(play(player, "a", 2, [n(3, 1, 13)])).toBe(false);
    expect(ctx.oscillators).toHaveLength(0);
  });
});

describe("sound: look-ahead and budget", () => {
  it("never schedules past 8 s ahead: 100 maximal deliveries with the clock held schedule one note", () => {
    const { player, ctx } = unlocked();
    const max = Array.from({ length: 16 }, () => n(7, 255, 25));
    for (let seq = 1; seq <= 100; seq++) {
      play(player, "a", seq, max);
    }
    expect(ctx.oscillators).toHaveLength(1);
    expect(ctx.oscillators[0]?.stopAt).toBe(255 / 32);
  });

  it.each([
    [24, false],
    [29, true],
  ])("overlap decides: a second 7 s note delivered at %i is accepted: %s", (at, accepted) => {
    const { f, player } = unlocked();
    expect(play(player, "a", 1, [n(3, 224, 13)])).toBe(true);
    f.clock.t = at;
    expect(play(player, "a", 2, [n(3, 224, 13)])).toBe(accepted);
  });

  it.each([
    [224, true],
    [225, false],
  ])(
    "a cancellation keeps the elapsed part only: a %i-tick note after it is accepted: %s",
    (ticks, accepted) => {
      const { f, player, ctx } = unlocked();
      expect(play(player, "a", 1, [n(3, 64, 13), n(3, 64, 13), n(3, 64, 13)])).toBe(true);
      f.clock.t = 1;
      ctx.setState("interrupted");
      f.clock.t = 2;
      ctx.setState("running");
      f.gesture();
      expect(play(player, "a", 2, [n(3, ticks, 13)])).toBe(accepted);
    },
  );

  it.each([
    [128, true],
    [129, false],
  ])("across an interruption at 4: a %i-tick note at 5 is accepted: %s", (ticks, accepted) => {
    const { f, player, ctx } = unlocked();
    play(player, "a", 1, [n(3, 224, 13)]);
    f.clock.t = 4;
    ctx.setState("interrupted");
    f.clock.t = 5;
    ctx.setState("running");
    f.gesture();
    expect(play(player, "a", 2, [n(3, ticks, 13)])).toBe(accepted);
  });

  it("an interruption the page observes late charges only what the audio clock played", () => {
    const { f, player, ctx } = unlocked();
    play(player, "a", 1, [n(3, 224, 13)]);
    f.clock.t = 1;
    ctx.renderState("interrupted");
    f.clock.t = 6;
    ctx.setState("interrupted");
    f.clock.t = 7;
    ctx.setState("running");
    f.gesture();
    expect(play(player, "a", 2, [n(3, 224, 13)])).toBe(true);
  });

  it("an interruption the page observes late still charges a note it played whole", () => {
    const { f, player, ctx } = unlocked();
    play(player, "a", 1, [n(3, 224, 13)]);
    f.clock.t = 1;
    ctx.renderState("interrupted");
    f.clock.t = 6;
    ctx.setState("interrupted");
    f.clock.t = 7;
    ctx.setState("running");
    f.gesture();
    expect(play(player, "a", 2, [n(3, 225, 13)])).toBe(false);
  });

  it("a note played whole still counts after a later interruption", () => {
    const { f, player, ctx } = unlocked();
    play(player, "a", 1, [n(3, 224, 13)]);
    f.clock.t = 10;
    ctx.setState("interrupted");
    f.clock.t = 11;
    ctx.setState("running");
    f.gesture();
    expect(play(player, "a", 2, [n(3, 64, 13)])).toBe(false);
  });

  it("charges silent rests too, and frees the budget as the window moves on", () => {
    const { f, player } = unlocked();
    expect(play(player, "a", 1, [n(3, 32, 13), n(3, 32, 13), n(3, 32, 13), n(3, 32, 13)])).toBe(
      true,
    );
    f.clock.t = 4;
    expect(play(player, "a", 2, [n(0, 32, 0), n(3, 32, 0), n(0, 32, 0), n(3, 32, 0)])).toBe(true);
    f.clock.t = 8;
    expect(play(player, "a", 3, [n(0, 32, 0)])).toBe(false);
    expect(play(player, "a", 4, [n(3, 32, 0)])).toBe(false);
    f.clock.t = 31.5;
    expect(play(player, "a", 5, [n(3, 32, 0)])).toBe(true);
  });

  it("another session plays during the first one's cooldown", () => {
    const { f, player } = unlocked();
    play(player, "a", 1, [n(3, 255, 13)]);
    f.clock.t = 9;
    expect(play(player, "a", 2, [n(3, 32, 13)])).toBe(false);
    expect(play(player, "b", 1, [n(3, 32, 13)])).toBe(true);
  });
});

describe("sound: a sound received before the unlocking gesture", () => {
  it("stays silent when its dispatch runs after the gesture, and a later one plays", () => {
    const { f, player } = setup();
    f.clock.t = 1;
    const queued = { id: "a", sound: chime, soundSeq: 1, receivedAt: 1000 };
    f.clock.t = 2;
    f.gesture();
    f.ctx().setState("running");
    expect(player.deliver(queued)).toBe(false);
    expect(f.ctx().oscillators).toHaveLength(0);
    expect(play(player, "a", 2, chime)).toBe(true);
  });

  it("stays silent after a loss when it predates the return gesture, and a later one plays", () => {
    const { f, player, ctx } = unlocked();
    f.clock.t = 1;
    ctx.setState("interrupted");
    f.clock.t = 2;
    const queued = { id: "a", sound: chime, soundSeq: 1, receivedAt: 2000 };
    f.clock.t = 3;
    f.gesture();
    ctx.setState("running");
    expect(player.deliver(queued)).toBe(false);
    expect(play(player, "a", 2, chime)).toBe(true);
  });

  it("stays silent after a freeze when it predates the return gesture", () => {
    const { f, player, ctx } = unlocked();
    f.clock.t = 1;
    const queued = { id: "a", sound: chime, soundSeq: 1, receivedAt: 1000 };
    f.fire("freeze");
    f.clock.t = 2;
    f.gesture();
    ctx.setState("running");
    expect(player.deliver(queued)).toBe(false);
    expect(play(player, "a", 2, chime)).toBe(true);
  });

  it("a later gesture that unlocks nothing moves no boundary", () => {
    const { f, player } = unlocked();
    f.clock.t = 2;
    const received = { id: "a", sound: chime, soundSeq: 1, receivedAt: 1000 };
    f.gesture();
    expect(player.deliver(received)).toBe(true);
  });

  it("drops a sound with no receivedAt", () => {
    const { player, ctx } = unlocked();
    expect(player.deliver({ id: "a", sound: chime, soundSeq: 1 })).toBe(false);
    expect(ctx.oscillators).toHaveLength(0);
  });
});

describe("sound: silence and stop", () => {
  it("silence() stops that session's sources, frees the slot, and keeps its dedupe and played budget", () => {
    const { f, player, ctx } = unlocked();
    play(player, "a", 1, [n(3, 224, 13)]);
    f.clock.t = 4;
    player.silence("a");
    expect(ctx.oscillators.every((o) => o.cancelled && o.disconnected)).toBe(true);
    expect(play(player, "b", 1, [n(3, 5, 13)])).toBe(true);
    player.silence("b");
    expect(play(player, "a", 1, [n(3, 1, 13)])).toBe(false);
    expect(play(player, "a", 2, [n(3, 129, 13)])).toBe(false);
    expect(play(player, "a", 3, [n(3, 128, 13)])).toBe(true);
  });

  it("silence() of a silent session leaves the playing one alone", () => {
    const { player, ctx } = unlocked();
    play(player, "a", 1, chime);
    player.silence("b");
    expect(ctx.live()).toHaveLength(3);
    expect(play(player, "b", 1, chime)).toBe(false);
  });

  it("a failed close re-admitted after the tombstone gets no fresh budget", () => {
    const { f, player } = unlocked();
    play(player, "a", 1, [n(3, 224, 13)]);
    f.clock.t = 7;
    player.silence("a");
    f.clock.t = 23;
    expect(play(player, "a", 2, [n(3, 224, 13)])).toBe(false);
    f.clock.t = 29;
    expect(play(player, "a", 3, [n(3, 224, 13)])).toBe(true);
  });

  it("stop() cancels every source and keeps dedupe and budget history", () => {
    const { f, player, ctx } = unlocked();
    play(player, "a", 1, [n(3, 224, 13)]);
    f.clock.t = 4;
    player.stop();
    expect(ctx.live()).toHaveLength(0);
    expect(play(player, "a", 1, [n(3, 1, 13)])).toBe(false);
    expect(play(player, "a", 2, [n(3, 160, 13)])).toBe(false);
    expect(play(player, "a", 3, [n(3, 128, 13)])).toBe(true);
  });
});

describe("sound: failure paths", () => {
  it("no AudioContext: a gesture and a sound throw nothing", () => {
    const { f, player } = setup({ ctor: false });
    expect(() => {
      f.gesture();
    }).not.toThrow();
    expect(play(player, "a", 1, chime)).toBe(false);
  });

  it("a throwing constructor: nothing throws and nothing plays", () => {
    const { f, player } = setup();
    f.ctorThrows = true;
    expect(() => {
      f.gesture();
    }).not.toThrow();
    expect(play(player, "a", 1, chime)).toBe(false);
    f.ctorThrows = false;
    f.gesture();
    expect(f.contexts).toHaveLength(1);
  });

  it("a rejected resume(): nothing throws and nothing plays", async () => {
    const { f, player } = setup();
    f.gesture();
    f.ctx().rejectResume = true;
    expect(() => {
      f.gesture();
    }).not.toThrow();
    await flush();
    expect(play(player, "a", 1, chime)).toBe(false);
    expect(f.armed("keydown")).toBe(true);
  });
});

describe("sound: teardown", () => {
  it("destroy() removes every listener, stops the sources and closes the context", () => {
    const { f, player, ctx } = unlocked();
    play(player, "a", 1, chime);
    player.destroy();
    expect(f.registered).toHaveLength(0);
    expect(ctx.live()).toHaveLength(0);
    expect(ctx.closes).toBe(1);
    expect(play(player, "a", 2, chime)).toBe(false);
    player.destroy();
    expect(ctx.closes).toBe(1);
  });

  it("destroy() before any gesture removes the listeners and closes nothing", () => {
    const { f, player } = setup();
    player.destroy();
    expect(f.registered).toHaveLength(0);
    expect(f.contexts).toHaveLength(0);
  });
});

describe("browserSoundEnv", () => {
  it("reads the realm's AudioContext and a boolean activation state", () => {
    const env = browserSoundEnv(document);
    expect(env.ctor).toBe(window.AudioContext);
    expect(typeof env.activationActive()).toBe("boolean");
  });

  it("reads a non-callable AudioContext and an absent userActivation as absent", () => {
    const fakeWin = { AudioContext: 42, navigator: {}, performance };
    const env = browserSoundEnv({ defaultView: fakeWin } as unknown as Document);
    expect(env.ctor).toBeUndefined();
    expect(env.activationActive()).toBeUndefined();
  });

  it("listens at the document for listen() and at the window for listenWindow(), until unsubscribed", () => {
    const env = browserSoundEnv(document);
    const atDoc: string[] = [];
    const atWin: string[] = [];
    const offDoc = env.listen(["wt-sound-probe"], (ev: GestureLike) => atDoc.push(ev.type));
    const offWin = env.listenWindow(["wt-sound-probe"], (ev: GestureLike) => atWin.push(ev.type));
    document.dispatchEvent(new Event("wt-sound-probe"));
    window.dispatchEvent(new Event("wt-sound-probe"));
    expect(atDoc).toEqual(["wt-sound-probe"]);
    expect(atWin).toEqual(["wt-sound-probe"]);
    offDoc();
    offWin();
    document.dispatchEvent(new Event("wt-sound-probe"));
    window.dispatchEvent(new Event("wt-sound-probe"));
    expect(atDoc).toHaveLength(1);
    expect(atWin).toHaveLength(1);
  });

  it("hears a document event in the capture phase, before a target listener stops it", () => {
    const env = browserSoundEnv(document);
    const heard = vi.fn();
    const off = env.listen(["keydown"], heard);
    const el = document.createElement("div");
    document.body.appendChild(el);
    el.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
    });
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    off();
    el.remove();
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it("reports monotonic seconds", () => {
    const env = browserSoundEnv(document);
    const a = env.now();
    const b = env.now();
    expect(b).toBeGreaterThanOrEqual(a);
    expect(a).toBeCloseTo(performance.now() / 1000, 0);
  });
});
