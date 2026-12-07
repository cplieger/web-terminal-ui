// A recording Web Audio and page-event stand-in for kernel/sound.ts, on one
// test clock; a context's audio clock advances only while it runs.

import type { GestureLike, SoundEnv } from "../kernel/sound.js";

export interface Clock {
  t: number;
}

interface ParamEvent {
  readonly kind: "set" | "ramp";
  readonly value: number;
  readonly time: number;
}

class FakeParam {
  readonly events: ParamEvent[] = [];
  setValueAtTime(value: number, time: number): this {
    this.events.push({ kind: "set", value, time });
    return this;
  }
  linearRampToValueAtTime(value: number, time: number): this {
    this.events.push({ kind: "ramp", value, time });
    return this;
  }
}

export class FakeGain {
  readonly gain = new FakeParam();
  disconnected = false;
  connect(): void {
    /* recorded by the oscillator side */
  }
  disconnect(): void {
    this.disconnected = true;
  }
}

export class FakeOscillator {
  type = "sine";
  readonly frequency = new FakeParam();
  startAt: number | undefined;
  stopAt: number | undefined;
  /** stop() called with no time: cancelled. */
  cancelled = false;
  disconnected = false;
  connect(): void {
    /* the graph shape is not under test */
  }
  disconnect(): void {
    this.disconnected = true;
  }
  start(when: number): void {
    this.startAt = when;
  }
  stop(when?: number): void {
    if (when === undefined) {
      this.cancelled = true;
    } else {
      this.stopAt = when;
    }
  }
}

interface Pending {
  readonly resolve: () => void;
  readonly reject: (err: unknown) => void;
}

export class FakeAudioContext {
  state = "suspended";
  readonly destination = {};
  readonly oscillators: FakeOscillator[] = [];
  readonly gains: FakeGain[] = [];
  readonly resumes: Pending[] = [];
  closes = 0;
  rejectResume = false;
  private readonly listeners = new Set<() => void>();
  private audioAt = 0;
  private runningSince = 0;
  private stalled = false;
  constructor(private readonly clock: Clock) {}
  get currentTime(): number {
    return this.state === "running" && !this.stalled
      ? this.audioAt + this.clock.t - this.runningSince
      : this.audioAt;
  }
  createOscillator(): FakeOscillator {
    const osc = new FakeOscillator();
    this.oscillators.push(osc);
    return osc;
  }
  createGain(): FakeGain {
    const gain = new FakeGain();
    this.gains.push(gain);
    return gain;
  }
  resume(): Promise<void> {
    if (this.rejectResume) {
      return Promise.reject(new Error("not allowed"));
    }
    return new Promise((resolve, reject) => {
      this.resumes.push({ resolve, reject });
    });
  }
  close(): Promise<void> {
    this.closes += 1;
    return Promise.resolve();
  }
  addEventListener(_type: "statechange", listener: () => void): void {
    this.listeners.add(listener);
  }
  removeEventListener(_type: "statechange", listener: () => void): void {
    this.listeners.delete(listener);
  }
  /** Move to `state` and fire `statechange`, as the browser does. */
  setState(state: string): void {
    this.renderState(state);
    for (const l of [...this.listeners]) {
      l();
    }
  }
  /** Move to `state` without firing `statechange`: rendering stopped or
   *  started before the page's task observes it. */
  renderState(state: string): void {
    if (this.state === "running" && state !== "running") {
      this.audioAt = this.currentTime;
    } else if (this.state !== "running" && state === "running") {
      this.runningSince = this.clock.t;
    }
    this.state = state;
  }
  /** Hold the audio clock while the state stays running, as a stalled output
   *  device does, so the test clock alone moves on. */
  stall(): void {
    this.audioAt = this.currentTime;
    this.stalled = true;
  }
  /** Oscillators not cancelled, in creation order. */
  live(): FakeOscillator[] {
    return this.oscillators.filter((o) => !o.cancelled);
  }
}

type Target = "doc" | "win";

interface Registered {
  readonly target: Target;
  readonly type: string;
  readonly handler: (ev: GestureLike) => void;
}

export interface FakeSoundEnv {
  readonly env: SoundEnv;
  readonly clock: Clock;
  readonly contexts: FakeAudioContext[];
  readonly registered: Registered[];
  /** Set to make the constructor throw. */
  ctorThrows: boolean;
  activation: boolean | undefined;
  fire(type: string, init?: Partial<GestureLike>, target?: Target): void;
  /** A trusted, qualifying key press. */
  gesture(): void;
  /** The newest context; throws when none was made. */
  ctx(): FakeAudioContext;
  armed(type: string): boolean;
}

export function fakeSoundEnv(opts: { ctor?: boolean } = {}): FakeSoundEnv {
  const clock: Clock = { t: 0 };
  const contexts: FakeAudioContext[] = [];
  const registered: Registered[] = [];
  const listen =
    (target: Target) =>
    (types: readonly string[], handler: (ev: GestureLike) => void): (() => void) => {
      const mine = types.map((type) => ({ target, type, handler }));
      registered.push(...mine);
      return () => {
        for (const r of mine) {
          const at = registered.indexOf(r);
          if (at >= 0) {
            registered.splice(at, 1);
          }
        }
      };
    };
  const fake: FakeSoundEnv = {
    clock,
    contexts,
    registered,
    ctorThrows: false,
    activation: undefined,
    env: {
      ctor: undefined,
      listen: listen("doc"),
      listenWindow: listen("win"),
      activationActive: () => fake.activation,
      now: () => clock.t,
    },
    fire(type, init = {}, target = "doc") {
      const ev: GestureLike = { type, isTrusted: true, ...init };
      for (const r of registered.filter((x) => x.target === target && x.type === type)) {
        r.handler(ev);
      }
    },
    gesture() {
      fake.fire("keydown", { key: "a" });
    },
    ctx() {
      const c = contexts.at(-1);
      if (!c) {
        throw new Error("no audio context");
      }
      return c;
    },
    armed(type) {
      return registered.some((r) => r.target === "doc" && r.type === type);
    },
  };
  if (opts.ctor !== false) {
    const Ctor = class extends FakeAudioContext {
      constructor() {
        if (fake.ctorThrows) {
          throw new Error("no audio");
        }
        super(clock);
        contexts.push(this);
      }
    };
    fake.env.ctor = Ctor;
  }
  return fake;
}
