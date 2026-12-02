// Plays the notes a program sends with DEC's Play Sound sequence (DECPS), which
// the engine carries on the status stream. browserSoundEnv() is the one place
// that reads globals; everything else takes a SoundEnv.

import { MAX_TRACKED_SESSIONS } from "./notify.js";
import type { Unsubscribe } from "./types.js";

/** The sound fields of a status event. `sound` is untrusted wire data. */
interface SoundEvent {
  readonly id: string;
  readonly sound?: unknown;
  readonly soundSeq?: number;
  /** The `timeStamp` of the event that carried it: the engine status client's
   *  `receivedAt`. */
  readonly receivedAt?: number;
}

/** One page's DECPS player. */
export interface SoundPlayer {
  /** Schedule the event's notes; true when at least one note was accepted. A
   *  sound that is not playable now, or has no `receivedAt` at or after the
   *  gesture that last unlocked sound, is dropped, never queued. */
  deliver(ev: SoundEvent): boolean;
  /** The session left the page: stop its notes. Its dedupe state and the part
   *  of its budget already played stay, so a session the page re-admits under
   *  the same id neither replays a sound nor gets a fresh budget. */
  silence(id: string): void;
  /** Stop every note, keeping dedupe and budget state. */
  stop(): void;
  /** Remove every listener and close the audio context. */
  destroy(): void;
}

interface AudioParamLike {
  setValueAtTime(value: number, time: number): unknown;
  linearRampToValueAtTime(value: number, time: number): unknown;
}

interface AudioNodeLike {
  connect(destination: unknown): unknown;
  disconnect(): void;
}

interface OscillatorLike extends AudioNodeLike {
  type: string;
  readonly frequency: AudioParamLike;
  start(when: number): void;
  stop(when?: number): void;
}

interface GainLike extends AudioNodeLike {
  readonly gain: AudioParamLike;
}

/** The slice of `AudioContext` used here. */
interface AudioContextLike {
  readonly state: string;
  readonly currentTime: number;
  readonly destination: unknown;
  createOscillator(): OscillatorLike;
  createGain(): GainLike;
  resume(): Promise<void>;
  close(): Promise<void>;
  addEventListener(type: "statechange", listener: () => void): void;
  removeEventListener(type: "statechange", listener: () => void): void;
}

type AudioContextCtorLike = new () => AudioContextLike;

/** The fields of an input event the activation rule reads. */
export interface GestureLike {
  readonly type: string;
  readonly isTrusted: boolean;
  readonly timeStamp: number;
  readonly key?: string;
  readonly pointerType?: string;
}

/** The capabilities a player needs. */
export interface SoundEnv {
  /** The AudioContext constructor, or undefined where Web Audio is absent. */
  ctor: AudioContextCtorLike | undefined;
  /** Listen at the document, in the capture phase and passively. */
  listen(types: readonly string[], handler: (ev: GestureLike) => void): Unsubscribe;
  /** Listen at the window: `pagehide` fires there, never at the document. */
  listenWindow(types: readonly string[], handler: (ev: GestureLike) => void): Unsubscribe;
  /** `navigator.userActivation.isActive`, or undefined where it is absent. */
  activationActive(): boolean | undefined;
  /** Monotonic seconds: the timeline the budget runs on, which neither a
   *  suspension nor a replaced context moves. */
  now(): number;
}

const ACTIVATION_EVENTS = ["pointerdown", "pointerup", "mousedown", "keydown", "touchend"] as const;

/** The page holds at most the VT525's 16-note sound buffer, the bound the
 *  engine's queue also keeps. */
const MAX_HELD_NOTES = 16;
/** One maximum DECPS note (255/32 s) fits; two do not. */
const LOOK_AHEAD_S = 8;
/** A session occupies at most BUDGET_S of playback, rests included, in any
 *  rolling BUDGET_WINDOW_S, so it cannot refill the page's slots as they end. */
const BUDGET_S = 8;
const BUDGET_WINDOW_S = 30;
const TICKS_PER_S = 32;
const RAMP_S = 0.005;
const PEAK_GAIN = 0.25;
const MAX_VOLUME = 7;
const MAX_DURATION = 255;
const MAX_NOTE = 25;

/** HTML's activation-triggering input events
 *  (https://html.spec.whatwg.org/multipage/interaction.html#activation-triggering-input-event).
 *  A mouse press counts at its `pointerdown`, since a surface that cancels it
 *  suppresses the compatibility `mousedown`. */
function isActivation(ev: GestureLike): boolean {
  if (!ev.isTrusted) {
    return false;
  }
  switch (ev.type) {
    case "keydown":
      return ev.key !== "Escape";
    case "pointerdown":
      return ev.pointerType === "mouse";
    case "pointerup":
      return ev.pointerType !== "mouse";
    case "mousedown":
    case "touchend":
      return true;
    default:
      return false;
  }
}

interface Note {
  readonly volume: number;
  readonly duration: number;
  readonly note: number;
}

function inRange(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max;
}

function parseNotes(sound: unknown): Note[] | undefined {
  if (!Array.isArray(sound) || sound.length === 0 || sound.length > MAX_HELD_NOTES) {
    return undefined;
  }
  const notes: Note[] = [];
  for (const item of sound as unknown[]) {
    if (typeof item !== "object" || item === null) {
      return undefined;
    }
    const { volume, duration, note } = item as Record<string, unknown>;
    if (
      !inRange(volume, MAX_VOLUME) ||
      !inRange(duration, MAX_DURATION) ||
      !inRange(note, MAX_NOTE)
    ) {
      return undefined;
    }
    notes.push({ volume, duration, note });
  }
  return notes;
}

/** DECPS notes 1 to 25 are C5 to C7: MIDI note = note + 71. */
function frequency(note: number): number {
  return 440 * 2 ** ((note + 71 - 69) / 12);
}

/** A span of budget time, in `now()` seconds. */
interface Interval {
  start: number;
  end: number;
}

interface Voice {
  readonly osc: OscillatorLike;
  readonly gain: GainLike;
}

interface Held {
  readonly id: string;
  /** Audio times the note starts and ends. */
  readonly start: number;
  readonly end: number;
  /** The note's entry in its session's budget. */
  readonly interval: Interval;
  /** Absent for a rest or a zero-volume note, which only occupies time. */
  readonly voice: Voice | undefined;
}

function overlap(iv: Interval, from: number, to: number): number {
  return Math.max(0, Math.min(iv.end, to) - Math.max(iv.start, from));
}

export function createSoundPlayer(env: SoundEnv): SoundPlayer {
  const lastSeq = new Map<string, number>();
  const budget = new Map<string, Interval[]>();
  let held: Held[] = [];
  let playing: { id: string; end: number } | undefined;
  let ctx: AudioContextLike | undefined;
  let offState: Unsubscribe | undefined;
  let needsGesture = true;
  // Every loss sets needsGesture, so the gesture that clears it is later than
  // any loss, and a sound older than it predates the user's return.
  let unlockedAt = 0;
  let destroyed = false;
  let offActivation: Unsubscribe | undefined;

  function disconnect(h: Held): void {
    h.voice?.osc.disconnect();
    h.voice?.gain.disconnect();
  }

  function release(h: Held): void {
    h.voice?.osc.stop();
    disconnect(h);
  }

  /** Stop the notes `drop` selects, charging each what the audio clock played:
   *  it stops with rendering, which the page can observe much later. */
  function cut(drop: (h: Held) => boolean): void {
    const played = ctx?.currentTime;
    const touched = new Set<string>();
    held = held.filter((h) => {
      if (!drop(h)) {
        return true;
      }
      release(h);
      const elapsed = played === undefined ? 0 : Math.max(0, Math.min(played, h.end) - h.start);
      h.interval.end = h.interval.start + elapsed;
      touched.add(h.id);
      return false;
    });
    for (const id of touched) {
      const kept = (budget.get(id) ?? []).filter((iv) => iv.end > iv.start);
      if (kept.length > 0) {
        budget.set(id, kept);
      } else {
        budget.delete(id);
      }
    }
    if (playing && !held.some((h) => h.id === playing?.id)) {
      playing = undefined;
    }
  }

  function cancel(): void {
    cut(() => true);
  }

  function arm(): void {
    offActivation ??= env.listen(ACTIVATION_EVENTS, onGesture);
  }

  function disarmIfRunning(): void {
    if (ctx?.state === "running" && !needsGesture && offActivation) {
      offActivation();
      offActivation = undefined;
    }
  }

  function lose(): void {
    cancel();
    needsGesture = true;
    arm();
  }

  function discard(): void {
    offState?.();
    offState = undefined;
    ctx = undefined;
  }

  function construct(): AudioContextLike | undefined {
    const Ctor = env.ctor;
    if (!Ctor) {
      return undefined;
    }
    let made: AudioContextLike;
    try {
      made = new Ctor();
    } catch {
      return undefined;
    }
    const onState = (): void => {
      if (destroyed || made !== ctx) {
        return;
      }
      if (made.state === "running") {
        disarmIfRunning();
        return;
      }
      lose();
      if (made.state === "closed") {
        discard();
      }
    };
    made.addEventListener("statechange", onState);
    offState = () => {
      made.removeEventListener("statechange", onState);
    };
    return made;
  }

  function onGesture(ev: GestureLike): void {
    if (destroyed || !isActivation(ev) || env.activationActive() === false) {
      return;
    }
    ctx ??= construct();
    const current = ctx;
    if (!current) {
      return;
    }
    if (needsGesture) {
      needsGesture = false;
      // A message the browser received before this gesture can be dispatched
      // after it (https://html.spec.whatwg.org/multipage/server-sent-events.html#dispatchMessage),
      // but its timeStamp stays older than this one.
      unlockedAt = ev.timeStamp;
    }
    // Not awaited: statechange reports the start, and a resume() settling after
    // a loss must not stand in for the gesture the loss requires.
    current.resume().catch(() => undefined);
    disarmIfRunning();
  }

  function onLeave(): void {
    if (!destroyed) {
      lose();
    }
  }

  function admit(ev: SoundEvent): Note[] | undefined {
    if (typeof ev.id !== "string" || ev.id === "") {
      return undefined;
    }
    const seq = ev.soundSeq;
    const notes = parseNotes(ev.sound);
    if (notes === undefined || seq === undefined || !Number.isSafeInteger(seq) || seq <= 0) {
      return undefined;
    }
    if (seq <= (lastSeq.get(ev.id) ?? 0)) {
      return undefined;
    }
    lastSeq.set(ev.id, seq);
    while (lastSeq.size > MAX_TRACKED_SESSIONS) {
      const oldest = lastSeq.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      lastSeq.delete(oldest);
    }
    return notes;
  }

  function pruneBudget(now: number): void {
    for (const [id, list] of budget) {
      const kept = list.filter((iv) => iv.end >= now - BUDGET_WINDOW_S);
      if (kept.length > 0) {
        budget.set(id, kept);
      } else {
        budget.delete(id);
      }
    }
  }

  function fitsBudget(list: readonly Interval[], candidate: Interval): boolean {
    const from = candidate.end - BUDGET_WINDOW_S;
    let sum = candidate.end - candidate.start;
    for (const iv of list) {
      sum += overlap(iv, from, candidate.end);
    }
    return sum <= BUDGET_S;
  }

  function schedule(c: AudioContextLike, n: Note, start: number, end: number): Voice | undefined {
    if (n.volume === 0 || n.note === 0) {
      return undefined;
    }
    const osc = c.createOscillator();
    const gain = c.createGain();
    // Windows Terminal's DECPS plays a looped triangle wave (microsoft/terminal#13471).
    osc.type = "triangle";
    osc.frequency.setValueAtTime(frequency(n.note), start);
    const peak = (n.volume / MAX_VOLUME) * PEAK_GAIN;
    const mid = (start + end) / 2;
    gain.gain.setValueAtTime(0, start);
    gain.gain.linearRampToValueAtTime(peak, Math.min(start + RAMP_S, mid));
    gain.gain.setValueAtTime(peak, Math.max(end - RAMP_S, mid));
    gain.gain.linearRampToValueAtTime(0, end);
    osc.connect(gain);
    gain.connect(c.destination);
    osc.start(start);
    osc.stop(end);
    return { osc, gain };
  }

  function play(c: AudioContextLike, id: string, notes: readonly Note[]): boolean {
    const t0 = c.currentTime;
    const now = env.now();
    held = held.filter((h) => {
      if (h.end > t0) {
        return true;
      }
      disconnect(h);
      return false;
    });
    if (playing && playing.end <= t0) {
      playing = undefined;
    }
    if (playing && playing.id !== id) {
      return false;
    }
    pruneBudget(now);
    const list = budget.get(id) ?? [];
    let at = playing ? Math.max(t0, playing.end) : t0;
    let accepted = 0;
    for (const n of notes) {
      const d = n.duration / TICKS_PER_S;
      if (d === 0) {
        continue;
      }
      const end = at + d;
      const interval = { start: now + (at - t0), end: now + (end - t0) };
      if (held.length >= MAX_HELD_NOTES || end > t0 + LOOK_AHEAD_S || !fitsBudget(list, interval)) {
        break;
      }
      held.push({ id, start: at, end, interval, voice: schedule(c, n, at, end) });
      list.push(interval);
      at = end;
      accepted += 1;
    }
    if (accepted === 0) {
      return false;
    }
    budget.set(id, list);
    playing = { id, end: at };
    return true;
  }

  arm();
  const offFreeze = env.listen(["freeze"], onLeave);
  const offPagehide = env.listenWindow(["pagehide"], onLeave);

  return {
    deliver(ev): boolean {
      if (destroyed) {
        return false;
      }
      const notes = admit(ev);
      const fresh = ev.receivedAt !== undefined && ev.receivedAt >= unlockedAt;
      if (notes === undefined || needsGesture || !fresh || ctx?.state !== "running") {
        return false;
      }
      return play(ctx, ev.id, notes);
    },
    silence(id): void {
      cut((h) => h.id === id);
    },
    stop: cancel,
    destroy(): void {
      if (destroyed) {
        return;
      }
      cancel();
      destroyed = true;
      offActivation?.();
      offActivation = undefined;
      offFreeze();
      offPagehide();
      const closing = ctx;
      discard();
      if (closing) {
        closing.close().catch(() => undefined);
      }
    },
  };
}

/** Bind a player to `doc`'s browser realm. `AudioContext` is read through
 *  `unknown` because a host page's shim or a test DOM may replace it. */
export function browserSoundEnv(doc: Document): SoundEnv {
  const win = doc.defaultView;
  const on =
    (target: EventTarget | null | undefined, options: AddEventListenerOptions) =>
    (types: readonly string[], handler: (ev: GestureLike) => void): Unsubscribe => {
      if (!target) {
        return () => undefined;
      }
      for (const type of types) {
        target.addEventListener(type, handler, options);
      }
      return () => {
        for (const type of types) {
          target.removeEventListener(type, handler, options);
        }
      };
    };
  const perf = win?.performance ?? globalThis.performance;
  return {
    get ctor(): AudioContextCtorLike | undefined {
      const value = (win as { AudioContext?: unknown } | null)?.AudioContext;
      return typeof value === "function" ? (value as AudioContextCtorLike) : undefined;
    },
    listen: on(doc, { capture: true, passive: true }),
    listenWindow: on(win, { passive: true }),
    activationActive: (): boolean | undefined => {
      const activation = (win?.navigator as { userActivation?: { isActive?: unknown } } | undefined)
        ?.userActivation;
      return typeof activation?.isActive === "boolean" ? activation.isActive : undefined;
    },
    now: (): number => perf.now() / 1000,
  };
}
