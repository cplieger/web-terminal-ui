import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { userEvent } from "vitest/browser";
import type * as Engine from "@cplieger/web-terminal-engine";
import { STARTUP_FAILURE_COPY } from "./startup-copy.js";
import { mountTerminal } from "../test-helpers/mount.js";
import { recordingSurfaces } from "../test-helpers/surfaces.js";
import { destroyMounted } from "../test-helpers/mounted-registry.js";
import { clipboard } from "../features/clipboard.js";
import { softKeyboard } from "../features/tabs/test-helpers/paint.js";
import type {
  CreateTerminalOptions,
  TerminalContext,
  TerminalFeature,
  TerminalHandle,
  TerminalStartupFailure,
} from "./types.js";

const fake = await vi.hoisted(async () => {
  const { createEngineFake } = await import("../test-helpers/fake-engine.js");
  return createEngineFake();
});

vi.mock("@cplieger/web-terminal-engine", async (importActual) => {
  const actual = await importActual<typeof Engine>();
  fake.bindActual(actual);
  return { ...actual, createTerminalEngine: fake.createTerminalEngine };
});

const { sendBinary, connect, setSession } = fake.connection;
const {
  resetScrollback,
  resetScreen,
  browseCacheSize,
  lastBrowseActivityMs,
  dropBrowseCache,
  boundStore,
} = fake.renderer;
const { dispose } = fake;
const sentText = (): string => fake.sentInput().join("");
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  fake.reset();
  document.body.replaceChildren();
});

function rootIn(): HTMLElement {
  const root = document.createElement("div");
  document.body.appendChild(root);
  return root;
}

describe("bare kernel builds a working terminal with no chrome", () => {
  it("builds the display output and the hidden textarea, and no feature chrome", async () => {
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });

    expect(root.querySelector(".term-output")).not.toBeNull();
    expect(root.querySelector(".term-input")).not.toBeNull();
    // Input-model contract: the output is display-only, never focusable.
    const output = root.querySelector<HTMLElement>(".term-output");
    expect(output?.getAttribute("tabindex")).toBeNull();
    // No chrome from features (banner/toolbar/menu are features, none loaded).
    expect(root.querySelector(".key-toolbar")).toBeNull();
    expect(root.querySelector(".ctx-menu")).toBeNull();
  });

  it("sends typed text raw through the funnel (insertText)", async () => {
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    const ta = root.querySelector(".term-input") as HTMLTextAreaElement;
    ta.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "ab" }));
    expect(sentText()).toBe("ab");
    expect(sentText()).not.toContain("\x1b[200~");
  });

  it("brackets and sanitizes a paste (paste-jacking defense)", async () => {
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    fake.announceModes({ bracketedPaste: true });
    const ta = root.querySelector(".term-input") as HTMLTextAreaElement;
    ta.dispatchEvent(
      new InputEvent("input", { inputType: "insertFromPaste", data: "ls\n\x1b[201~rm -rf /" }),
    );
    const sent = sentText();
    expect(sent.startsWith("\x1b[200~")).toBe(true);
    expect(sent.endsWith("\x1b[201~")).toBe(true);
    expect(sent).toContain("\u241B[201~rm -rf /");
    expect(sent).not.toContain("\x1b[201~rm -rf /");
    expect(sent).toContain("ls\r");
  });

  it("normalizes a typed NBSP to a real space (iOS quirk)", async () => {
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    const ta = root.querySelector(".term-input") as HTMLTextAreaElement;
    ta.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "a\u00A0b" }));
    expect(sentText()).toBe("a b");
  });

  it("destroy() clears the built DOM", async () => {
    const root = rootIn();
    const term = await mountTerminal(root, { features: () => [] });
    expect(root.querySelector(".term-output")).not.toBeNull();
    term.destroy();
    expect(root.querySelector(".term-output")).toBeNull();
    expect(root.childElementCount).toBe(0);
  });
});

describe("startup connect gating (session-managed vs single-terminal)", () => {
  it("connects at startup for the single-terminal case (no session-managing feature)", async () => {
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    // No feature owns sessions, so the kernel opens the bare /ws itself.
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("does NOT connect to the bare /ws when a feature registers as session owner, and switches to the resolved session instead", async () => {
    const root = rootIn();
    const owner: TerminalFeature = {
      name: "session-owner",
      sessionOwner: {
        resolveInitialSession: () => Promise.resolve({ id: "s1" }),
      },
      setup() {
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(root, { features: () => [owner] });
    // A bare /ws here would 404 against a SessionManager.
    expect(connect).not.toHaveBeenCalled();
    await tick(); // setup completes
    await tick(); // the kernel awaits the resolver, then performs the switch
    expect(connect).not.toHaveBeenCalled();
    expect(setSession).toHaveBeenCalledWith("s1");
  });

  it("dismisses the loading overlay when the owner resolves no session (failed bootstrap shows the retry chrome)", async () => {
    const root = rootIn();
    const loading = document.createElement("div");
    document.body.appendChild(loading);
    const owner: TerminalFeature = {
      name: "session-owner",
      sessionOwner: {
        resolveInitialSession: () => Promise.resolve(null),
      },
      setup() {
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(root, { features: () => [owner], loading });
    await tick();
    await tick();
    // No session could be listed or spawned: the kernel saw the null directly
    // and lowered the overlay so the feature's retry chrome is visible.
    expect(loading.classList.contains("fade")).toBe(true);
    expect(setSession).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it("treats a rejecting resolver as null (reported, overlay dismissed) rather than wedging", async () => {
    const root = rootIn();
    const loading = document.createElement("div");
    document.body.appendChild(loading);
    const errors: string[] = [];
    const owner: TerminalFeature = {
      name: "session-owner",
      sessionOwner: {
        resolveInitialSession: () => Promise.reject(new Error("boom")),
      },
      setup(ctx) {
        ctx.onError((feature) => errors.push(feature));
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(root, { features: () => [owner], loading });
    await tick();
    await tick();
    expect(loading.classList.contains("fade")).toBe(true);
    expect(errors).toContain("session-owner");
  });

  it("throws when two features register as session owner", async () => {
    const root = rootIn();
    const mk = (name: string): TerminalFeature => ({
      name,
      sessionOwner: { resolveInitialSession: () => Promise.resolve(null) },
      setup() {
        return { teardown: () => undefined };
      },
    });
    await expect(mountTerminal(root, { features: () => [mk("a"), mk("b")] })).rejects.toThrow(
      // Names the collision: a consumer composing presets sees two features it
      // did not know both claimed sessions, and the names are the only way to
      // know which one to drop.
      /multiple session-owning features: a, b/,
    );
  });

  it("throws when one feature registers both ways of owning the first connect, naming it", async () => {
    const root = rootIn();
    const both: TerminalFeature = {
      name: "greedy",
      sessionOwner: { resolveInitialSession: () => Promise.resolve(null) },
      paneLayoutOwner: {
        resolveInitialLayout: () => Promise.resolve(false),
        shownIn: () => null,
        showIn: () => false,
      },
      setup() {
        return { teardown: () => undefined };
      },
    };
    await expect(mountTerminal(root, { features: () => [both] })).rejects.toThrow(
      /greedy registers both sessionOwner and paneLayoutOwner/,
    );
  });
});

describe("layout modes and root classes", () => {
  it("stamps wt-root + wt-viewport by default and removes them on destroy", async () => {
    const root = rootIn();
    const term = await mountTerminal(root, { features: () => [] });
    expect(root.classList.contains("wt-root")).toBe(true);
    expect(root.classList.contains("wt-viewport")).toBe(true);
    expect(root.classList.contains("wt-container")).toBe(false);
    term.destroy();
    expect(root.classList.contains("wt-root")).toBe(false);
    expect(root.classList.contains("wt-viewport")).toBe(false);
  });

  it("stamps wt-container for layout: container", async () => {
    const root = rootIn();
    await mountTerminal(root, { features: () => [], layout: "container" });
    expect(root.classList.contains("wt-container")).toBe(true);
    expect(root.classList.contains("wt-viewport")).toBe(false);
  });
});

describe("host handle send/reset", () => {
  it("send() routes through the sanitizing funnel and no-ops after destroy", async () => {
    const root = rootIn();
    const term = await mountTerminal(root, { features: () => [] });
    term.send(new TextEncoder().encode("echo hi\n"));
    expect(sentText()).toContain("echo hi");
    sendBinary.mockClear();
    term.destroy();
    term.send(new TextEncoder().encode("late"));
    expect(sendBinary).not.toHaveBeenCalled();
  });

  it("reset() drops the local scrollback and screen without injecting keystrokes", async () => {
    const root = rootIn();
    const term = await mountTerminal(root, { features: () => [] });
    sendBinary.mockClear();
    term.reset();
    expect(resetScrollback).toHaveBeenCalledTimes(1);
    expect(resetScreen).toHaveBeenCalledTimes(1);
    expect(sendBinary).not.toHaveBeenCalled();
  });
});

describe("process exit (the engine's definitive 4001 close)", () => {
  it("dismisses the loading overlay and emits 'ended', so a dead session can never wedge the page", async () => {
    const root = rootIn();
    const loading = document.createElement("div");
    document.body.appendChild(loading);
    const seen: string[] = [];
    const watcher: TerminalFeature = {
      name: "state-watcher",
      setup(ctx) {
        ctx.on("connection:state", (s) => {
          seen.push(s);
        });
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(root, { features: () => [watcher], loading });
    await tick(); // let feature setup complete
    expect(loading.classList.contains("fade")).toBe(false);

    // The engine reports the process-exited close on the active socket.
    const cbs = fake.callbacks();
    cbs.onProcessExit?.({ code: 4001, reason: "" });

    // The overlay comes down even though no screen frame ever rendered
    // (attach-to-already-dead-session): this is the anti-wedge guarantee.
    expect(loading.classList.contains("fade")).toBe(true);
    // And the state machine surfaces the definitive end, not a reconnect.
    expect(seen).toContain("ended");
  });

  it.each([
    ["start_failed", "Could not start the terminal"],
    [
      "input_overflow",
      "Could not start the terminal. Too much was typed or pasted before it was ready",
    ],
    ["a_newer_servers_code", "Could not start the terminal"],
    ["constructor", "Could not start the terminal"],
  ])(
    "words a start failure ending %s in its own text beside the ended state",
    async (reason, words) => {
      const root = rootIn();
      const seen: string[] = [];
      const watcher: TerminalFeature = {
        name: "start-failure-watcher",
        setup(ctx) {
          ctx.on("connection:state", (s) => {
            seen.push(s);
          });
          return { teardown: () => undefined };
        },
      };
      const surfaces = recordingSurfaces();
      await mountTerminal(root, { features: () => [watcher], ...surfaces.options });
      await tick();

      fake.callbacks().onProcessExit?.({ code: 4001, reason });

      expect(seen).toContain("ended");
      expect(surfaces.shownToast()).toBe(words);
      expect(surfaces.severityOf(words)).toBe("danger");
    },
  );

  it.each([
    ["a process that ran", { code: 4001, reason: "" }],
    ["a session the server does not know", { code: 4004, reason: "unknown session" }],
  ])("shows no start failure for %s", async (_what, close) => {
    const surfaces = recordingSurfaces();
    await mountTerminal(rootIn(), surfaces.options);
    await tick();

    fake.callbacks().onProcessExit?.(close);

    expect(surfaces.toastMessages()).toEqual([]);
  });

  it("dismisses the loading overlay and emits 'incompatible' on wire refusal", async () => {
    const root = rootIn();
    const loading = document.createElement("div");
    document.body.appendChild(loading);
    const seen: string[] = [];
    const watcher: TerminalFeature = {
      name: "wire-state-watcher",
      setup(ctx) {
        ctx.on("connection:state", (s) => {
          seen.push(s);
        });
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(root, { features: () => [watcher], loading });
    await tick();

    const cbs = fake.callbacks();
    cbs.onWireIncompatible?.({
      source: "server-close",
      clientVersion: 4,
      minimumServerVersion: 3,
      reason: "upgrade required",
    });

    expect(loading.classList.contains("fade")).toBe(true);
    expect(seen).toContain("incompatible");
  });

  it("tells the host, after doing its own work, so a throwing handler costs nothing", async () => {
    const root = rootIn();
    const loading = document.createElement("div");
    document.body.appendChild(loading);
    const seen: string[] = [];
    const watcher: TerminalFeature = {
      name: "throwing-host-watcher",
      setup(ctx) {
        ctx.on("connection:state", (s) => {
          seen.push(s);
        });
        return { teardown: () => undefined };
      },
    };
    const onSessionEnded = vi.fn(() => {
      throw new Error("host blew up");
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await mountTerminal(root, { features: () => [watcher], loading, onSessionEnded });
    await tick();

    const cbs = fake.callbacks();
    // The kernel must not rethrow into the engine's close handler either: the
    // socket teardown is mid-flight and has nowhere to put an exception.
    expect(() => {
      cbs.onProcessExit?.({ code: 4001, reason: "" });
    }).not.toThrow();

    expect(onSessionEnded).toHaveBeenCalledTimes(1);
    // Both unconditional halves survived the throw.
    expect(loading.classList.contains("fade")).toBe(true);
    expect(seen).toContain("ended");
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });

  it("leaves the host uninformed about an ordinary close, which is not an end", async () => {
    const onSessionEnded = vi.fn();
    await mountTerminal(rootIn(), { features: () => [], onSessionEnded });
    await tick();

    const cbs = fake.callbacks();
    cbs.onClose();

    expect(onSessionEnded).not.toHaveBeenCalled();
  });
});

// The host's way out of `ended`, which is the one connection state the kernel
// cannot leave on its own: the engine will not reconnect a definitively closed
// session, and only the host knows whether its endpoint yields a new one on the
// next connect.
describe("reattach", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("drops the dead session's content, leaves the ended state, and reconnects", async () => {
    const root = rootIn();
    const seen: string[] = [];
    const watcher: TerminalFeature = {
      name: "reattach-state-watcher",
      setup(ctx) {
        ctx.on("connection:state", (s) => {
          seen.push(s);
        });
        return { teardown: () => undefined };
      },
    };
    const term = await mountTerminal(root, { features: () => [watcher] });
    await tick();
    const cbs = fake.callbacks();
    cbs.onProcessExit?.({ code: 4001, reason: "" }); // the definitive close; also marks the kernel loaded
    resetScrollback.mockClear();
    resetScreen.mockClear();
    connect.mockClear();
    seen.length = 0;
    vi.useFakeTimers();

    term.reattach();

    // The old PTY's screen goes before the connect, so the resume cannot claim
    // lines above what the replacement has committed. connect(), because the
    // engine refuses the wake path's reconnectNow on an ended session.
    expect(resetScrollback).toHaveBeenCalledTimes(1);
    expect(resetScreen).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledTimes(1);
    // And the banner stops saying "Session ended" over the blanked screen. The
    // transition carries the machine's grace delay, so a connect that lands
    // promptly shows nothing at all.
    expect(seen).not.toContain("reconnecting");
    vi.advanceTimersByTime(1000);
    expect(seen).toContain("reconnecting");
  });

  it("a wake on an ended pane leaves it ended; only reattach leaves", async () => {
    const root = rootIn();
    const seen: string[] = [];
    const watcher: TerminalFeature = {
      name: "ended-wake-watcher",
      setup(ctx) {
        ctx.on("connection:state", (s) => {
          seen.push(s);
        });
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(root, { features: () => [watcher] });
    await tick();
    fake.callbacks().onProcessExit?.({ code: 4001, reason: "" });
    seen.length = 0;
    vi.useFakeTimers();

    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("pageshow"));
    window.dispatchEvent(new Event("online"));
    vi.advanceTimersByTime(1000);

    expect(seen).toEqual([]);
  });

  it("injects no keystrokes, and starts nothing: reconnecting is all it does", async () => {
    const term = await mountTerminal(rootIn(), { features: () => [] });
    await tick();
    sendBinary.mockClear();

    term.reattach();

    expect(sendBinary).not.toHaveBeenCalled();
    expect(setSession).not.toHaveBeenCalled();
  });

  it("is a no-op after destroy, like every other handle member", async () => {
    const term = await mountTerminal(rootIn(), { features: () => [] });
    await tick();
    term.destroy();
    connect.mockClear();
    resetScrollback.mockClear();

    term.reattach();

    expect(connect).not.toHaveBeenCalled();
    expect(resetScrollback).not.toHaveBeenCalled();
  });
});

describe("switch detach", () => {
  it("cancels IME composition, and runs onDetach before setSession and before onSwitch", async () => {
    const root = rootIn();
    const order: string[] = [];
    let ctx: TerminalContext | undefined;
    const spy: TerminalFeature = {
      name: "spy",
      setup(c) {
        ctx = c;
        return {
          teardown: () => undefined,
          onDetach: () => {
            order.push("detach");
            // Detach must precede the socket re-point, or latched input could
            // fire against the incoming session.
            expect(setSession).not.toHaveBeenCalled();
          },
          onSwitch: () => order.push("switch"),
        };
      },
    };
    await mountTerminal(root, { features: () => [spy] });
    await tick(); // setupFeatures runs in the background; let it capture ctx

    // Start an IME composition on the kernel's textarea, then switch.
    const ta = root.querySelector(".term-input") as HTMLTextAreaElement;
    const view = root.querySelector(".composition-view") as HTMLElement;
    ta.dispatchEvent(new CompositionEvent("compositionstart"));
    expect(view.classList.contains("active")).toBe(true);

    setSession.mockClear();
    ctx?.notifySwitch({ id: "s9" });

    // Composition was cancelled on detach, so nothing leaks to the new session,
    // and the input gate it held is open again.
    expect(view.classList.contains("active")).toBe(false);
    ta.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "x" }));
    expect(sentText()).toBe("x");
    // Ordering: every onDetach, then setSession, then every onSwitch.
    expect(order).toEqual(["detach", "switch"]);
    expect(setSession).toHaveBeenCalledWith("s9");
  });
});

describe("feature lifecycle", () => {
  interface FakeApi {
    ping(): string;
  }

  it("runs setup, surfaces the api on the feature value and via ctx.use, and mounts region chrome", async () => {
    const root = rootIn();
    let usedPeer: FakeApi | undefined;
    const fake: TerminalFeature<FakeApi> = {
      name: "fake",
      setup(ctx) {
        const region = ctx.region("bottom-inset-end", "keys");
        const btn = document.createElement("button");
        btn.className = "fake-btn";
        region.appendChild(btn);
        return { api: { ping: () => "pong" }, teardown: () => undefined };
      },
    };
    const peerReader: TerminalFeature = {
      name: "peer-reader",
      setup(ctx) {
        return {
          teardown: () => undefined,
          onSwitch: () => {
            usedPeer = ctx.use(fake);
          },
        };
      },
    };
    await mountTerminal(root, { features: () => [fake, peerReader] });
    await tick();

    // Region chrome mounted.
    expect(root.querySelector(".fake-btn")).not.toBeNull();
    // API surfaced on the feature value.
    expect(fake.api?.ping()).toBe("pong");
    // Retained for ctx.use (exercised via peerReader.onSwitch below).
    expect(usedPeer).toBeUndefined();
  });

  it("composes an input transform around send (a transform can drop input)", async () => {
    const root = rootIn();
    const dropAll: TerminalFeature = {
      name: "drop",
      setup(ctx) {
        const off = ctx.registerInputTransform(() => null);
        return { teardown: off };
      },
    };
    await mountTerminal(root, { features: () => [dropAll] });
    await tick();
    const ta = root.querySelector(".term-input") as HTMLTextAreaElement;
    ta.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "x" }));
    // The transform dropped the byte, so nothing reached the socket.
    expect(sendBinary).not.toHaveBeenCalled();
  });

  it("sends nothing for a paste a transform empties, not even the closing bracket", async () => {
    const root = rootIn();
    const emptyPastes: TerminalFeature = {
      name: "empty-pastes",
      setup(ctx) {
        const off = ctx.registerInputTransform((i) =>
          i.kind === "paste" ? { kind: "paste", text: "" } : i,
        );
        return { teardown: off };
      },
    };
    await mountTerminal(root, { features: () => [emptyPastes] });
    await tick();
    fake.announceModes({ bracketedPaste: true });
    const ta = root.querySelector(".term-input") as HTMLTextAreaElement;
    ta.dispatchEvent(new InputEvent("input", { inputType: "insertFromPaste", data: "abc" }));

    expect(sentText()).toBe("");
  });

  it("runs teardown on destroy", async () => {
    const root = rootIn();
    const teardown = vi.fn();
    const f: TerminalFeature = {
      name: "f",
      setup() {
        return { teardown };
      },
    };
    const term = await mountTerminal(root, { features: () => [f] });
    await tick();
    term.destroy();
    expect(teardown).toHaveBeenCalledTimes(1);
  });
});

describe("fatal startup (a feature's setup threw or rejected)", () => {
  const boom: TerminalFeature = {
    name: "boom",
    setup() {
      throw new Error("import graph broken");
    },
  };

  it("tears down the runtime and renders the modal recovery surface (viewport)", async () => {
    const root = rootIn();
    const loading = document.createElement("div");
    document.body.appendChild(loading);
    const peerTeardown = vi.fn();
    const peer: TerminalFeature = {
      name: "peer",
      setup() {
        return { teardown: peerTeardown };
      },
    };
    await mountTerminal(root, { features: () => [peer, boom], loading });
    await tick();

    // The completed peer rolled back, the socket closed, the terminal DOM is
    // gone — nothing half-live remains behind the recovery surface.
    expect(peerTeardown).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(root.querySelector(".term-output")).toBeNull();
    // The pre-JS overlay came down (nothing else would ever lower it), and the
    // surface is a REALLY modal dialog: a full-page terminal has no usable UI
    // behind it, and :modal is the browser's own answer rather than an
    // aria-modal attribute asserting what nothing enforced.
    expect(loading.classList.contains("fade")).toBe(true);
    const fatal = root.querySelector<HTMLDialogElement>("dialog.wt-fatal");
    expect(fatal).not.toBeNull();
    expect(fatal?.getAttribute("role")).toBe("alertdialog");
    expect(fatal?.matches(":modal")).toBe(true);
    // No authored aria-modal: showModal() carries modality into the
    // accessibility tree, and an authored value can contradict the UA's state.
    expect(fatal?.getAttribute("aria-modal")).toBeNull();
    expect(root.querySelector(".wt-fatal-reload")).not.toBeNull();
    // Boundary classes stay so the recovery surface keeps the design tokens.
    expect(root.classList.contains("wt-root")).toBe(true);
  });

  it("reports nothing and draws nothing when an error handler destroys the terminal as a setup fails", async () => {
    const root = rootIn();
    const loading = document.createElement("div");
    document.body.appendChild(loading);
    const handle: { term?: TerminalHandle } = {};
    let fail: (err: Error) => void = () => undefined;
    const destroyer: TerminalFeature = {
      name: "destroyer",
      scope: "shell",
      setup(ctx) {
        ctx.onError(() => {
          handle.term?.destroy();
        });
        return { teardown: () => undefined };
      },
    };
    const late: TerminalFeature = {
      name: "late",
      setup: () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    };
    const onFatalError = vi.fn();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    handle.term = await mountTerminal(root, {
      features: () => [destroyer, late],
      loading,
      onFatalError,
    });
    await tick();

    fail(new Error("import graph broken"));
    await tick();

    expect(onFatalError).not.toHaveBeenCalled();
    expect(root.querySelector("dialog.wt-fatal")).toBeNull();
    expect(loading.classList.contains("fade")).toBe(false);
  });

  it("stays non-modal in container layout, so the host page keeps its focusables", async () => {
    const root = rootIn();
    // A focusable OUTSIDE the terminal boundary: the embedded case's whole point
    // is that the app around a broken panel still works.
    const hostButton = document.createElement("button");
    document.body.appendChild(hostButton);
    await mountTerminal(root, { features: () => [boom], layout: "container" });
    await tick();
    const fatal = root.querySelector<HTMLDialogElement>("dialog.wt-fatal");
    expect(fatal?.getAttribute("role")).toBe("alertdialog");
    expect(fatal?.getAttribute("aria-modal")).toBeNull();
    // Open, and deliberately not modal: no top layer, no inerting.
    expect(fatal?.open).toBe(true);
    expect(fatal?.matches(":modal")).toBe(false);
    // The `open` attribute moves no focus of its own — showModal() does that, and
    // this half deliberately does not call it — so the panel's own focus call is
    // the only thing that lands the keyboard on the one available action.
    expect(document.activeElement).toBe(root.querySelector(".wt-fatal-reload"));
    // And the host page can take it straight back, which is the non-enforcement
    // an embedded panel wants.
    hostButton.focus();
    expect(document.activeElement).toBe(hostButton);
  });

  it("inerts the page behind the modal panel, so no host focusable is reachable", async () => {
    const root = rootIn();
    // Two host focusables, one either side of the terminal root in tab order.
    const before = document.createElement("button");
    document.body.insertBefore(before, root);
    const after = document.createElement("button");
    document.body.appendChild(after);
    await mountTerminal(root, { features: () => [boom] });
    await tick();
    const fatal = root.querySelector<HTMLDialogElement>("dialog.wt-fatal");
    const reload = root.querySelector<HTMLButtonElement>(".wt-fatal-reload");
    expect(fatal?.matches(":modal")).toBe(true);
    // The panel's only action holds the keyboard.
    expect(document.activeElement).toBe(reload);
    // Programmatic focus of an inert element moves nothing. This is the claim
    // the old aria-modal attribute made and could not keep.
    before.focus();
    expect(document.activeElement).toBe(reload);
    after.focus();
    expect(document.activeElement).toBe(reload);
    // And Tab out of the panel's sole tabbable never reaches either of them.
    // Four presses because Blink alternates reload -> <body> -> reload, so a
    // single press would leave the host buttons untried.
    for (let i = 0; i < 4; i += 1) {
      await userEvent.keyboard("{Tab}");
      expect([before, after]).not.toContain(document.activeElement);
    }
  });

  it("refuses the modal panel's Escape close request, which would leave a blank root", async () => {
    // showModal() makes Escape a close request, and the kernel has already
    // cleared the root, so a closed panel is an empty page with no way back.
    // Modal only: a non-modal <dialog open> gets no close watcher, so no kernel
    // change can redden a container twin. Its property, `:modal === false`, is
    // pinned by the container test above, the synchronous-throw one and
    // fatal-panel.test.ts's container geometry.
    const root = rootIn();
    await mountTerminal(root, { features: () => [boom] });
    await tick();
    const modal = root.querySelector<HTMLDialogElement>("dialog.wt-fatal");
    expect(modal?.matches(":modal")).toBe(true);
    await userEvent.keyboard("{Escape}");
    expect(modal?.open).toBe(true);
    expect(modal?.matches(":modal")).toBe(true);
  });

  it("renders the panel non-modally when the root is not in a document", async () => {
    // showModal() throws InvalidStateError on a disconnected element, and a
    // detached root is reachable from a typed call. Throwing here would replace
    // the real startup cause with a second error out of the catch.
    const root = document.createElement("div");
    await mountTerminal(root, { features: () => [boom] });
    await tick();
    const fatal = root.querySelector<HTMLDialogElement>("dialog.wt-fatal");
    expect(fatal?.open).toBe(true);
    expect(fatal?.querySelector(".wt-fatal-reload")).not.toBeNull();
  });

  it("handles an async setup rejection identically", async () => {
    const root = rootIn();
    const asyncBoom: TerminalFeature = {
      name: "async-boom",
      setup: () => Promise.reject(new Error("nope")),
    };
    await mountTerminal(root, { features: () => [asyncBoom] });
    await tick();
    await tick();
    expect(root.querySelector(".wt-fatal")).not.toBeNull();
  });

  it("lets onFatalError take over the surface and delivers the failure", async () => {
    const root = rootIn();
    const seen: TerminalStartupFailure[] = [];
    await mountTerminal(root, {
      features: () => [boom],
      onFatalError(failure) {
        seen.push(failure);
        const own = document.createElement("p");
        own.className = "host-recovery";
        root.appendChild(own);
        return true;
      },
    });
    await tick();
    expect(seen).toHaveLength(1);
    // Narrow on the discriminant before reading feature: only the
    // feature-setup member names one, because kernel-init fails before any
    // feature composition begins. This is the pattern a consumer follows.
    const failure = seen[0];
    expect(failure?.phase).toBe("feature-setup");
    if (failure?.phase !== "feature-setup") {
      throw new Error("expected a feature-setup failure");
    }
    expect(failure.feature).toBe("boom");
    expect(failure.cause).toBeInstanceOf(Error);
    // The handler claimed the surface, so the built-in panel never rendered.
    expect(root.querySelector(".wt-fatal")).toBeNull();
    expect(root.querySelector(".host-recovery")).not.toBeNull();
  });

  it("shows the built-in surface when the handler itself throws", async () => {
    const root = rootIn();
    await mountTerminal(root, {
      features: () => [boom],
      onFatalError() {
        throw new Error("reporter broke too");
      },
    });
    await tick();
    expect(root.querySelector(".wt-fatal")).not.toBeNull();
  });

  it("destroy() after a fatal removes the surface and boundary classes", async () => {
    const root = rootIn();
    const term = await mountTerminal(root, { features: () => [boom] });
    await tick();
    expect(root.querySelector(".wt-fatal")).not.toBeNull();
    term.destroy();
    expect(root.childElementCount).toBe(0);
    expect(root.classList.contains("wt-root")).toBe(false);
    expect(root.classList.contains("wt-viewport")).toBe(false);
  });

  it("destroy() after a viewport fatal releases the inerting it established", async () => {
    // In viewport mode destroy() is also the release of a top-layer entry and of
    // document-wide inerting. It is correct per spec — removing a node runs the
    // dialog removing steps for every descendant, so removing the root suffices
    // — and it is measured rather than reasoned about because the failure mode is
    // the worst available here: a host document that stays inert forever, with no
    // error and nothing on screen to explain it. The whole subject of this panel
    // is replacing an unenforced claim with an enforced one, so the enforcement's
    // teardown gets the same treatment as its setup.
    const root = rootIn();
    const hostButton = document.createElement("button");
    document.body.appendChild(hostButton);
    const term = await mountTerminal(root, { features: () => [boom] });
    await tick();
    // The page IS inert first, or the assertion after destroy() means nothing.
    hostButton.focus();
    expect(document.activeElement).not.toBe(hostButton);
    term.destroy();
    hostButton.focus();
    expect(document.activeElement).toBe(hostButton);
  });

  it("destroy() mid-setup still aborts quietly (no fatal surface)", async () => {
    const root = rootIn();
    let release: (() => void) | undefined;
    const slow: TerminalFeature = {
      name: "slow",
      setup: () =>
        new Promise((resolve) => {
          release = () => {
            resolve({ teardown: () => undefined });
          };
        }),
    };
    const term = await mountTerminal(root, { features: () => [slow, boom] });
    term.destroy();
    release?.();
    await tick();
    // An intentional destroy during setup is cancellation, not failure.
    expect(root.querySelector(".wt-fatal")).toBeNull();
    expect(root.childElementCount).toBe(0);
  });

  it("destroy() mid-setup releases what the pending setup handed to ctx.defer, and a later defer runs at once", async () => {
    // A setup that never settles is not in the instance list, so its scope is the
    // only owner of the timer or listener it took before the await.
    const root = rootIn();
    const released = vi.fn();
    const lateRelease = vi.fn();
    let captured: TerminalContext | undefined;
    const stuck: TerminalFeature = {
      name: "stuck",
      setup(ctx) {
        captured = ctx;
        ctx.defer(released);
        return new Promise(() => undefined);
      },
    };
    const term = await mountTerminal(root, { features: () => [stuck] });
    await tick();
    expect(released).not.toHaveBeenCalled();

    term.destroy();

    expect(released).toHaveBeenCalledTimes(1);
    captured?.defer(lateRelease);
    expect(lateRelease).toHaveBeenCalledTimes(1);
  });
});

describe("fatal startup (a SYNCHRONOUS throw out of createTerminal)", () => {
  // The multiple-session-owner guard is the one synchronous throw the kernel
  // raises itself, and it fires deliberately BEFORE any DOM work, so it is also
  // the worst case for the recovery surface: nothing has been built or stamped.
  const twoOwners = (): TerminalFeature[] =>
    ["a", "b"].map((name) => ({
      name,
      sessionOwner: { resolveInitialSession: () => Promise.resolve(null) },
      setup() {
        return { teardown: () => undefined };
      },
    }));

  it("still rethrows to the caller", async () => {
    const root = rootIn();
    await expect(mountTerminal(root, { features: () => twoOwners() })).rejects.toThrow(
      /multiple session-owning features/,
    );
  });

  it("renders the recovery surface and lowers the overlay instead of leaving a stuck spinner", async () => {
    const root = rootIn();
    const loading = document.createElement("div");
    document.body.appendChild(loading);

    await expect(mountTerminal(root, { features: () => twoOwners(), loading })).rejects.toThrow();

    // The pre-JS overlay came down. Before this phase was wired, nothing ever
    // lowered it on a synchronous throw: the page kept spinning forever.
    expect(loading.classList.contains("fade")).toBe(true);
    const fatal = root.querySelector<HTMLDialogElement>("dialog.wt-fatal");
    expect(fatal).not.toBeNull();
    expect(fatal?.getAttribute("role")).toBe("alertdialog");
    expect(fatal?.matches(":modal")).toBe(true);
    expect(root.querySelector(".wt-fatal-title")?.textContent).toBe("Terminal failed to start");
    expect(root.querySelector(".wt-fatal-reload")).not.toBeNull();
  });

  it("stamps the boundary classes even though the throw preceded the normal stamping", async () => {
    const root = rootIn();
    await expect(mountTerminal(root, { features: () => twoOwners() })).rejects.toThrow();
    // Load-bearing, not cosmetic: every .wt-fatal rule is scoped
    // :where(.wt-root), so without these the surface renders unstyled.
    expect(root.classList.contains("wt-root")).toBe(true);
    expect(root.classList.contains("wt-viewport")).toBe(true);
  });

  it("is non-modal in container layout, like the async phase", async () => {
    const root = rootIn();
    await expect(
      mountTerminal(root, { features: () => twoOwners(), layout: "container" }),
    ).rejects.toThrow();
    expect(root.classList.contains("wt-container")).toBe(true);
    const fatal = root.querySelector<HTMLDialogElement>("dialog.wt-fatal");
    expect(fatal?.open).toBe(true);
    expect(fatal?.matches(":modal")).toBe(false);
  });

  it("delivers the failure as phase kernel-init and lets a handler take over", async () => {
    const root = rootIn();
    const seen: TerminalStartupFailure[] = [];
    await expect(
      mountTerminal(root, {
        features: () => twoOwners(),
        onFatalError(failure) {
          seen.push(failure);
          root.replaceChildren(document.createElement("main"));
          return true;
        },
      }),
    ).rejects.toThrow();

    expect(seen).toHaveLength(1);
    expect(seen[0]?.phase).toBe("kernel-init");
    expect(seen[0]?.cause).toBeInstanceOf(Error);
    // Claimed: the built-in surface must not overwrite the handler's own UI.
    expect(root.querySelector(".wt-fatal")).toBeNull();
    expect(root.querySelector("main")).not.toBeNull();
  });

  it("falls back to the built-in surface when the handler itself throws", async () => {
    const root = rootIn();
    await expect(
      mountTerminal(root, {
        features: () => twoOwners(),
        onFatalError() {
          throw new Error("reporting broke");
        },
      }),
    ).rejects.toThrow(/multiple session-owning features/);
    // The ORIGINAL cause reaches the caller, not the handler's error, and a
    // reporting failure never leaves the page blank.
    expect(root.querySelector(".wt-fatal")).not.toBeNull();
  });
});

// The two failures that used to happen OUTSIDE this boundary, which is why every
// full-page consumer hand-built its own copy of the recovery surface: resolving
// the mount target (the caller did the lookup and the null-check) and building
// the feature list (evaluated as an argument, before createTerminal was
// entered). Taking a selector and a thunk pulls both inside. These tests are the
// contract that lets a consumer delete its own fatal dialog and not get it back.
describe("startup failures that used to escape the boundary", () => {
  it("resolves a mount selector so the caller never has to null-check one", async () => {
    const root = rootIn();
    root.id = "terminal";
    const term = await mountTerminal("#terminal", { features: () => [] });
    // Mounted into the element the selector named, not somewhere invented.
    expect(root.querySelector(".term-output")).not.toBeNull();
    term.destroy();
  });

  it("accepts an element too, for an embedder that already holds one", async () => {
    // The trap was never "passing an element", it was "passing the result of a
    // lookup". An embedder that created its own div must not be forced to invent
    // a selector for it.
    const root = rootIn();
    const term = await mountTerminal(root, { features: () => [] });
    expect(root.querySelector(".term-output")).not.toBeNull();
    term.destroy();
  });

  it("shows the recovery surface when the mount selector matches nothing", async () => {
    const loading = document.createElement("div");
    document.body.appendChild(loading);

    await expect(
      mountTerminal("#not-in-this-document", { features: () => [], loading }),
    ).rejects.toThrow(/no element matches the mount selector/);

    // There is no root to render into, so the kernel appends its own
    // full-viewport host rather than restyling document.body. Before the
    // boundary moved, this case could not even be reached through the library:
    // the caller resolved the element, and a null one made the CATCH throw a
    // second error, so the page stayed blank under a spinning overlay.
    const fatal = document.querySelector(".wt-fatal");
    expect(fatal).not.toBeNull();
    expect(fatal?.getAttribute("role")).toBe("alertdialog");
    expect(fatal?.closest(".wt-root")).not.toBeNull();
    expect(document.querySelector(".wt-fatal-title")?.textContent).toBe(STARTUP_FAILURE_COPY.title);
    expect(document.querySelector(".wt-fatal-reload")?.textContent).toBe(
      STARTUP_FAILURE_COPY.reloadLabel,
    );
    // The spinner comes down even though nothing mounted.
    expect(loading.classList.contains("fade")).toBe(true);
  });

  it("does NOT seize the page for an embedded terminal with a missing mount target", async () => {
    const before = document.body.className;
    const seen: TerminalStartupFailure[] = [];

    await expect(
      mountTerminal("#not-in-this-document", {
        features: () => [],
        layout: "container",
        onFatalError(failure) {
          seen.push(failure);
        },
      }),
    ).rejects.toThrow(/no element matches the mount selector/);

    // An embedded terminal is one panel in a host application that is otherwise
    // working. Claiming the viewport to report its own panel's failure would
    // break a healthy page, so the failure is reported and rethrown but no
    // surface is rendered and nothing of the host's is touched.
    expect(document.querySelector(".wt-fatal")).toBeNull();
    expect(document.body.className).toBe(before);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.phase).toBe("kernel-init");
    // A handler that wants to render its own UI is told there is nowhere to.
    expect(seen[0]?.surface).toBeUndefined();
  });

  it("routes a throwing feature thunk through the recovery surface", async () => {
    const root = rootIn();
    const boom = new Error("preset could not be built");
    const loading = document.createElement("div");
    document.body.appendChild(loading);

    await expect(
      mountTerminal(root, {
        features: () => {
          throw boom;
        },
        loading,
      }),
    ).rejects.toThrow(boom);

    // As an eagerly-evaluated array argument this throw never reached the
    // library at all: it happened at the call site, so the consumer's own
    // try/catch and its own hand-built dialog were the only thing standing
    // between the user and a page stuck on a spinner.
    expect(root.querySelector(".wt-fatal")).not.toBeNull();
    expect(loading.classList.contains("fade")).toBe(true);
  });

  it("names the resolved surface so a handler knows where to render", async () => {
    const root = rootIn();
    root.id = "terminal";
    const seen: TerminalStartupFailure[] = [];

    await expect(
      mountTerminal("#terminal", {
        features: (): never => {
          throw new Error("nope");
        },
        onFatalError(failure) {
          seen.push(failure);
          failure.surface?.replaceChildren(document.createElement("main"));
          return true;
        },
      }),
    ).rejects.toThrow();

    // The handler rendered into the element the failure named, and the built-in
    // surface stood down.
    expect(seen[0]?.surface).toBe(root);
    expect(root.querySelector("main")).not.toBeNull();
    expect(root.querySelector(".wt-fatal")).toBeNull();
  });

  it("rejects a selector that matches a non-HTML element with the reason", async () => {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.id = "mount";
    document.body.appendChild(svg);
    // Diagnosable at the boundary rather than as a missing-property crash deep
    // inside the build.
    await expect(mountTerminal("#mount", { features: () => [] })).rejects.toThrow(
      /matched a non-HTML element/,
    );
  });
});

// The title, the loading overlay, the status stream and the notification
// permission are the document's, so one live terminal per document is the rule.
// The ordinary fatal path would draw on the resolved root, and here that root may
// be the FIRST terminal's, so this failure is reported with no surface and no
// DOM write at all.
describe("one terminal per document", () => {
  /** Snapshot of everything the first terminal owns that a second call must
   *  leave alone: its child nodes by identity, the title and the engine count. */
  function snapshotOf(root: HTMLElement): {
    children: Node[];
    title: string;
    engines: number;
    bodyChildren: number;
  } {
    return {
      children: [...root.childNodes],
      title: document.title,
      engines: fake.createTerminalEngine.mock.calls.length,
      bodyChildren: document.body.childElementCount,
    };
  }
  function expectUntouched(root: HTMLElement, before: ReturnType<typeof snapshotOf>): void {
    const after = [...root.childNodes];
    expect(after).toHaveLength(before.children.length);
    // Identity, not structure: a rebuilt subtree with the same markup is exactly
    // the write this asserts never happened.
    for (const [i, node] of after.entries()) {
      expect(node).toBe(before.children[i]);
    }
    expect(document.title).toBe(before.title);
    expect(fake.createTerminalEngine).toHaveBeenCalledTimes(before.engines);
    expect(dispose).not.toHaveBeenCalled();
    expect(document.body.childElementCount).toBe(before.bodyChildren);
    expect(document.querySelector(".wt-fatal")).toBeNull();
  }

  it("refuses a second terminal on the SAME root and leaves the first one's DOM untouched", async () => {
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    const before = snapshotOf(root);
    const seen: TerminalStartupFailure[] = [];
    const loading = document.createElement("div");
    document.body.appendChild(loading);
    before.bodyChildren += 1;

    await expect(
      mountTerminal(root, {
        features: () => [],
        loading,
        onFatalError(failure) {
          seen.push(failure);
        },
      }),
    ).rejects.toThrow(/a terminal already exists in this document/);

    expectUntouched(root, before);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.phase).toBe("kernel-init");
    expect(seen[0]?.surface).toBeUndefined();
    // The second caller's own overlay is not faded: nothing was built behind it.
    expect(loading.classList.contains("fade")).toBe(false);
  });

  it("refuses a second terminal on a DIFFERENT root without stamping or filling it", async () => {
    const first = rootIn();
    await mountTerminal(first, { features: () => [] });
    const before = snapshotOf(first);
    const second = rootIn();
    before.bodyChildren += 1;

    await expect(mountTerminal(second, { features: () => [] })).rejects.toThrow(
      /a terminal already exists in this document/,
    );

    expectUntouched(first, before);
    expect(second.className).toBe("");
    expect(second.childElementCount).toBe(0);
  });

  it("admits a new terminal once the first has been destroyed", async () => {
    const root = rootIn();
    const first = await mountTerminal(root, { features: () => [] });
    first.destroy();

    const second = await mountTerminal(root, { features: () => [] });

    expect(root.querySelector(".term-input")).not.toBeNull();
    expect(fake.createTerminalEngine).toHaveBeenCalledTimes(2);
    second.destroy();
  });

  it("admits a terminal in a second document, each shell owning its own document", async () => {
    // The registration is keyed on the ROOT's document, so a same-origin iframe
    // holds a terminal of its own beside the page's, and neither refuses the other.
    const outer = rootIn();
    await mountTerminal(outer, { features: () => [] });
    const frame = document.createElement("iframe");
    document.body.appendChild(frame);
    const inner = frame.contentDocument;
    if (!inner) {
      throw new Error("no frame document");
    }
    const innerRoot = inner.createElement("div");
    inner.body.appendChild(innerRoot);
    try {
      const term = await mountTerminal(innerRoot, { features: () => [] });
      expect(innerRoot.querySelector(".term-input")).not.toBeNull();
      expect(fake.createTerminalEngine).toHaveBeenCalledTimes(2);

      await expect(
        mountTerminal(inner.createElement("div"), { features: () => [] }),
      ).rejects.toThrow(/a terminal already exists in this document/);
      term.destroy();
    } finally {
      frame.remove();
    }
  });

  it("refuses a root whose document has no window before claiming anything", async () => {
    // A created document has no browsing context, so nothing in it can lay out
    // or take focus; the failure is an ordinary kernel-init report on that root.
    const detached = document.implementation.createHTMLDocument("nowhere");
    const root = detached.createElement("div");
    detached.body.appendChild(root);
    const seen: TerminalStartupFailure[] = [];

    await expect(
      mountTerminal(root, {
        features: () => [],
        onFatalError(failure) {
          seen.push(failure);
        },
      }),
    ).rejects.toThrow(/document has no window/);

    expect(seen).toHaveLength(1);
    expect(seen[0]?.phase).toBe("kernel-init");
    expect(seen[0]?.surface).toBe(root);
    expect(fake.createTerminalEngine).not.toHaveBeenCalled();
    // The refused document was never registered, so it is not "in use" either.
    const again = detached.createElement("div");
    detached.body.appendChild(again);
    await expect(mountTerminal(again, { features: () => [] })).rejects.toThrow(
      /document has no window/,
    );
  });

  it("admits a new terminal after a build that failed before its pane, so a broken overlay cannot claim the document", async () => {
    // The overlay controller is acquired after the registration and before the
    // pane; a throw there is a kernel-init failure like any other and must give
    // the document back.
    const first = rootIn();
    const loading = document.createElement("div");
    document.body.appendChild(loading);
    loading.append = () => {
      throw new Error("overlay refused");
    };
    await expect(mountTerminal(first, { features: () => [], loading })).rejects.toThrow(
      "overlay refused",
    );
    expect(fake.createTerminalEngine).not.toHaveBeenCalled();
    expect(first.querySelector(".wt-fatal")).not.toBeNull();

    const second = rootIn();
    const term = await mountTerminal(second, { features: () => [] });

    expect(second.querySelector(".term-input")).not.toBeNull();
    expect(fake.createTerminalEngine).toHaveBeenCalledTimes(1);
    term.destroy();
  });
});

describe("snap-to-bottom on user input (classic-terminal follow re-engage)", () => {
  it("snaps the viewport to the bottom after accepted input reaches the socket", async () => {
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    await tick();
    const snap = fake.scroll.scrollToBottom;
    snap.mockClear();
    const ta = root.querySelector(".term-input") as HTMLTextAreaElement;
    ta.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "a" }));
    expect(snap).toHaveBeenCalledTimes(1);
  });

  it("does NOT snap when an input transform drops the bytes", async () => {
    const dropAll: TerminalFeature = {
      name: "drop",
      setup(ctx) {
        return { teardown: ctx.registerInputTransform(() => null) };
      },
    };
    const root = rootIn();
    await mountTerminal(root, { features: () => [dropAll] });
    await tick();
    const snap = fake.scroll.scrollToBottom;
    snap.mockClear();
    const ta = root.querySelector(".term-input") as HTMLTextAreaElement;
    ta.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "x" }));
    expect(snap).not.toHaveBeenCalled();
  });

  it("does NOT snap when sendBinary rejects the input", async () => {
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    await tick();
    const snap = fake.scroll.scrollToBottom;
    snap.mockClear();
    sendBinary.mockReturnValueOnce(false);
    const ta = root.querySelector(".term-input") as HTMLTextAreaElement;
    ta.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "a" }));
    expect(snap).not.toHaveBeenCalled();
  });
});

describe("wsPath", () => {
  it("connects the engine to the engine's /ws route when the option is unset", async () => {
    await mountTerminal(rootIn(), { features: () => [] });
    expect(fake.options().wsPath).toBe("/ws");
  });

  it("connects the engine to the consumer's path when one is given", async () => {
    await mountTerminal(rootIn(), { features: () => [], wsPath: "/pty" });
    expect(fake.options().wsPath).toBe("/pty");
  });
});

describe("scrollbackLines (the consumer retained-line budget)", () => {
  it("passes a valid cap to the engine renderer as maxLines", async () => {
    const root = rootIn();
    await mountTerminal(root, { features: () => [], scrollbackLines: 1500 });
    expect(fake.createTerminalEngine).toHaveBeenCalledTimes(1);
    expect(fake.options()).toMatchObject({ maxLines: 1500 });
  });

  it("omits maxLines entirely when the option is unset (engine default applies)", async () => {
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    expect(fake.createTerminalEngine).toHaveBeenCalledTimes(1);
    expect(fake.options()).not.toHaveProperty("maxLines");
  });

  it("ignores a non-integer or non-positive cap rather than clamping it", async () => {
    const root = rootIn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await mountTerminal(root, { features: () => [], scrollbackLines: 0.5 });
      expect(fake.options()).not.toHaveProperty("maxLines");
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("scrollbackLines"));
    } finally {
      warn.mockRestore();
    }
  });

  it("ctx.newLineStore() builds stores honoring the same cap (the tabs switching cache)", async () => {
    // LineStore is the REAL engine class (the mock spreads the actual module),
    // so the cap is observable through eviction: cap 8 retains the newest 8 of
    // 12 lines. This is the seam the tabs feature creates every per-tab store
    // through, so the one option governs those stores too.
    const root = rootIn();
    let captured: TerminalContext | undefined;
    const probe: TerminalFeature<void> = {
      name: "probe",
      setup(ctx) {
        captured = ctx;
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(root, { features: () => [probe], scrollbackLines: 8 });
    await tick();
    expect(captured).toBeDefined();
    const store = captured?.newLineStore();
    expect(store).toBeDefined();
    if (!store) {
      return;
    }
    const row = (t: string): { t: string; f: number; b: number; a: number; uc: number }[] => [
      { t, f: -1, b: -1, a: 0, uc: -1 },
    ];
    store.applyScroll({
      type: "scroll",
      firstIndex: 0,
      lines: Array.from({ length: 12 }, (_, i) => row(`l${String(i)}`)),
    });
    expect(store.highestIndex()).toBe(11);
    expect(store.oldestIndex()).toBe(4); // cap 8: the oldest 4 evicted
  });
});

describe("mouse selection: a press never turns into a native text drag", () => {
  // The bug this pins: a browser reads a left press INSIDE an existing selection
  // as the start of a drag-and-drop of the selected text, so the press neither
  // collapses the selection nor starts a new one — drag twice over the same text
  // and the selection is stuck, un-clearable (a real mouse jitters a pixel or
  // two, which re-enters the drag path on every retry). The kernel collapses the
  // selection on the press so the browser takes its ordinary select path.
  function selectOutputText(root: HTMLElement): Selection {
    const output = root.querySelector(".term-output");
    if (!output) {
      throw new Error("no .term-output");
    }
    const text = document.createTextNode("line 1 the quick brown fox");
    output.appendChild(text);
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 7);
    const sel = window.getSelection();
    if (!sel) {
      throw new Error("no selection");
    }
    sel.removeAllRanges();
    sel.addRange(range);
    expect(sel.isCollapsed).toBe(false);
    return sel;
  }
  const press = (root: HTMLElement, init: MouseEventInit): void => {
    const term = root.querySelector(".term");
    term?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, ...init }));
  };
  const collapsed = (): boolean => window.getSelection()?.isCollapsed ?? true;

  it("collapses the selection on a bare left press", async () => {
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    selectOutputText(root);
    press(root, { button: 0 });
    expect(collapsed()).toBe(true);
  });

  it("keeps the selection for a right press, so the context menu can copy it", async () => {
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    selectOutputText(root);
    press(root, { button: 2 });
    expect(collapsed()).toBe(false);
  });

  it("keeps the selection for a middle press, which pastes it on Linux", async () => {
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    selectOutputText(root);
    press(root, { button: 1 });
    expect(collapsed()).toBe(false);
  });

  it("keeps the selection for a modified press (Shift extends, Ctrl adds a range)", async () => {
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    selectOutputText(root);
    press(root, { button: 0, shiftKey: true });
    expect(collapsed()).toBe(false);
    press(root, { button: 0, ctrlKey: true });
    expect(collapsed()).toBe(false);
    press(root, { button: 0, altKey: true });
    expect(collapsed()).toBe(false);
    press(root, { button: 0, metaKey: true });
    expect(collapsed()).toBe(false);
  });

  it("takes no focus on a modified click that keeps the selection", async () => {
    // Shift+click extends a selection, here one started in the page; focusing
    // the input would collapse it.
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    (root.querySelector(".term-input") as HTMLTextAreaElement).blur();
    const inside = document.createTextNode("terminal output text");
    root.querySelector(".term-output")?.appendChild(inside);
    const outside = document.createTextNode("host page paragraph");
    document.body.insertBefore(outside, root);
    window.getSelection()?.setBaseAndExtent(outside, 0, inside, 8);
    await tick();
    const term = root.querySelector(".term");

    term?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
    press(root, { button: 0, shiftKey: true });
    term?.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, shiftKey: true }));

    expect(document.activeElement).not.toBe(root.querySelector(".term-input"));
    expect(collapsed()).toBe(false);
  });

  it("leaves a touch press alone: the platform's selection UI owns it", async () => {
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    const term = root.querySelector(".term");
    selectOutputText(root);
    term?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
    press(root, { button: 0 });
    expect(collapsed()).toBe(false);
  });
});

describe("type-to-focus: a mouse selection must not swallow the next keystroke", () => {
  // The bug this pins: a mouse gesture over the display output leaves the browser
  // no focusable target, so the key target becomes <body> and the hidden textarea
  // stops receiving keys. Select one cell and typing silently does nothing. The
  // click handler cannot fix it (focusing collapses the selection, so it declines
  // while one exists), so a document-level listener takes the keyboard back on the
  // first key that delivers something, sending that key itself.
  const ta = (root: HTMLElement): HTMLTextAreaElement =>
    root.querySelector(".term-input") as HTMLTextAreaElement;

  /** Appends text to the output and selects part of it (both endpoints inside). */
  function selectInOutput(root: HTMLElement, from = 0, to = 7): void {
    const output = root.querySelector(".term-output");
    if (!output) {
      throw new Error("no .term-output");
    }
    const text = document.createTextNode("line 1 the quick brown fox");
    output.appendChild(text);
    const range = document.createRange();
    range.setStart(text, from);
    range.setEnd(text, to);
    const sel = window.getSelection();
    if (!sel) {
      throw new Error("no selection");
    }
    sel.removeAllRanges();
    sel.addRange(range);
    expect(sel.isCollapsed).toBe(false);
  }

  /**
   * A keydown on the document, as a body-targeted key arrives in a browser. It
   * pins getModifierState rather than deriving it from the modifier flags, so a
   * test asserts the kernel's rule and not one engine's derivation: Chromium and
   * Firefox on Windows fold Ctrl+Alt into AltGraph only when the chord types a
   * character, while Firefox on macOS reports AltGraph for every Option chord.
   */
  function typeOnDocument(
    init: KeyboardEventInit & { key: string },
    opts: { altGraph?: boolean } = {},
  ): KeyboardEvent {
    const ev = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    Object.defineProperty(ev, "getModifierState", {
      value: (name: string): boolean => (name === "AltGraph" ? (opts.altGraph ?? false) : false),
    });
    document.body.dispatchEvent(ev);
    return ev;
  }

  const armed = async (): Promise<HTMLElement> => {
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    ta(root).blur();
    selectInOutput(root);
    return root;
  };

  /** The other arming state: nothing selected, the last press inside the shell. */
  const pressArmed = async (): Promise<HTMLElement> => {
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    root
      .querySelector(".term-output")
      ?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    ta(root).blur();
    window.getSelection()?.removeAllRanges();
    return root;
  };

  const fresh = (): void => {
    sendBinary.mockClear();
    destroyMounted();
    document.body.replaceChildren();
  };

  const setKeyboardFlags = (keyboardFlags: number): void => {
    fake.callbacks().onMessage({
      type: "modes",
      bracketedPaste: false,
      applicationCursor: false,
      applicationKeypad: false,
      mouseSGR: false,
      focusReporting: false,
      reverseVideo: false,
      mousePixels: false,
      mouseMode: 0,
      keyboardFlags,
    });
  };

  /** What the focused textarea sends for this key: the oracle for the body path. */
  async function focusedBytes(
    init: KeyboardEventInit & { key: string },
    keyboardFlags = 0,
  ): Promise<string> {
    fresh();
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    setKeyboardFlags(keyboardFlags);
    ta(root).focus();
    const ev = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    Object.defineProperty(ev, "getModifierState", { value: () => false });
    ta(root).dispatchEvent(ev);
    return sentText();
  }

  it("delivers Ctrl+G and Ctrl+X and takes the keyboard back, in both arming states", async () => {
    for (const arm of [armed, pressArmed]) {
      for (const [init, bytes] of [
        [{ key: "g", code: "KeyG", ctrlKey: true }, "\x07"],
        [{ key: "x", code: "KeyX", ctrlKey: true }, "\x18"],
      ] as [KeyboardEventInit & { key: string }, string][]) {
        fresh();
        const root = await arm();
        const ev = typeOnDocument(init);
        expect(sentText()).toBe(bytes);
        expect(sendBinary).toHaveBeenCalledOnce();
        expect(ev.defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(ta(root));
        expect(window.getSelection()?.isCollapsed).toBe(true);
      }
    }
  });

  it("sends every encoded chord exactly as the focused textarea does", async () => {
    for (const init of [
      { key: "g", code: "KeyG", ctrlKey: true },
      { key: "x", code: "KeyX", ctrlKey: true },
      { key: "a", code: "KeyA", ctrlKey: true },
      { key: "A", code: "KeyA", ctrlKey: true, shiftKey: true },
      { key: "[", code: "BracketLeft", ctrlKey: true },
      { key: " ", code: "Space", ctrlKey: true },
      { key: "x", code: "KeyX", altKey: true },
      { key: "ArrowLeft", code: "ArrowLeft", altKey: true },
      { key: "ArrowLeft", code: "ArrowLeft", ctrlKey: true },
      { key: "ArrowLeft", code: "ArrowLeft", metaKey: true },
      { key: "Backspace", code: "Backspace", altKey: true },
      { key: "Backspace", code: "Backspace", ctrlKey: true },
      { key: "Enter", code: "Enter", altKey: true },
      { key: "Delete", code: "Delete", ctrlKey: true },
    ]) {
      const oracle = await focusedBytes(init);
      expect(oracle, init.key).not.toBe("");
      fresh();
      await armed();
      typeOnDocument(init);
      expect(sentText(), JSON.stringify(init)).toBe(oracle);
    }
  });

  it("sends the kitty form of a chord under the disambiguate flag, as the focused path does", async () => {
    const init = { key: "g", code: "KeyG", ctrlKey: true };
    expect(await focusedBytes(init, 1)).toBe("\x1b[103;5u");
    fresh();
    await armed();
    setKeyboardFlags(1);
    typeOnDocument(init);
    expect(sentText()).toBe("\x1b[103;5u");
  });

  it("delivers a real Ctrl+G keystroke once, with no second copy through the textarea", async () => {
    const root = await armed();
    await userEvent.keyboard("{Control>}g{/Control}");
    expect(sentText()).toBe("\x07");
    expect(sendBinary).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(ta(root));
  });

  it("leaves a copy chord to the browser while this terminal owns the selection", async () => {
    for (const [init, keyboardFlags] of [
      [{ key: "c", code: "KeyC", ctrlKey: true }, 0],
      [{ key: "C", code: "KeyC", ctrlKey: true, shiftKey: true }, 0],
      [{ key: "Insert", code: "Insert", ctrlKey: true }, 0],
      // Unencoded on the legacy path; kitty encodes it as ctrl+c.
      [{ key: "\u0441", code: "KeyC", ctrlKey: true }, 1],
      [{ key: "c", code: "KeyC", metaKey: true }, 0],
    ] as [KeyboardEventInit & { key: string }, number][]) {
      fresh();
      const root = await armed();
      setKeyboardFlags(keyboardFlags);
      const ev = typeOnDocument(init);
      expect(sentText(), JSON.stringify(init)).toBe("");
      expect(ev.defaultPrevented).toBe(false);
      // The selection has to survive, or the copy would copy nothing.
      expect(window.getSelection()?.isCollapsed).toBe(false);
      expect(document.activeElement).not.toBe(ta(root));
    }
  });

  it("sends Ctrl+C as 0x03 when nothing is selected, as the focused path does", async () => {
    const root = await pressArmed();
    typeOnDocument({ key: "c", code: "KeyC", ctrlKey: true });
    expect(sentText()).toBe("\x03");
    expect(document.activeElement).toBe(ta(root));
  });

  it("leaves a modified key the terminal does not encode to the browser", async () => {
    for (const init of [
      { key: "v", code: "KeyV", metaKey: true },
      { key: "a", code: "KeyA", metaKey: true },
      { key: "1", code: "Digit1", ctrlKey: true },
      { key: "e", code: "KeyE", ctrlKey: true, altKey: true },
    ]) {
      fresh();
      const root = await armed();
      const ev = typeOnDocument(init);
      expect(sentText(), JSON.stringify(init)).toBe("");
      expect(ev.defaultPrevented).toBe(false);
      expect(window.getSelection()?.isCollapsed).toBe(false);
      expect(document.activeElement).not.toBe(ta(root));
    }
  });

  it("sends the character and takes the keyboard back", async () => {
    const root = await armed();
    typeOnDocument({ key: "x" });
    expect(sentText()).toBe("x");
    expect(sendBinary).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(ta(root));
    expect(window.getSelection()?.isCollapsed).toBe(true);
  });

  it("cancels the keystroke it sends, so no input event can duplicate it", async () => {
    await armed();
    const ev = typeOnDocument({ key: "x" });
    expect(ev.defaultPrevented).toBe(true);
  });

  it("sends a space, and an astral character, as one character each", async () => {
    // A fresh arming per case: the first send focuses the input and collapses the
    // selection, so a second key in the same state is correctly NOT armed.
    for (const key of [" ", "\u{1F600}"]) {
      sendBinary.mockClear();
      destroyMounted();
      document.body.replaceChildren();
      await armed();
      typeOnDocument({ key });
      expect(sentText()).toBe(key);
    }
  });

  it("stays out of the way while the textarea holds focus", async () => {
    // The textarea path owns a focused terminal: its keydown maps a printable to
    // "ignore" and the `input` event sends it. The document listener must not add
    // a second send when that keydown bubbles up to it.
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    selectInOutput(root);
    ta(root).focus();
    ta(root).dispatchEvent(
      new KeyboardEvent("keydown", { key: "x", bubbles: true, cancelable: true }),
    );
    expect(sentText()).toBe("");
  });

  it("sends nothing while any control holds focus", async () => {
    const cases: (() => void)[] = [
      () => {
        const b = document.createElement("button");
        document.body.appendChild(b);
        b.focus();
      },
      () => {
        const i = document.createElement("input");
        document.body.appendChild(i);
        i.focus();
      },
      () => {
        // The tabindex="0" ARIA widget: the standard accessible pattern, and the
        // case a blocklist of interactive TAG NAMES would miss.
        const w = document.createElement("div");
        w.setAttribute("tabindex", "0");
        w.setAttribute("role", "listbox");
        document.body.appendChild(w);
        w.focus();
      },
      () => {
        // Focus inside a shadow tree: activeElement reports the HOST, which is
        // still not the body, so the gate holds without knowing about shadow DOM.
        const host = document.createElement("div");
        document.body.appendChild(host);
        const sr = host.attachShadow({ mode: "open" });
        const i = document.createElement("input");
        sr.appendChild(i);
        i.focus();
      },
      () => {
        const e = document.createElement("div");
        e.contentEditable = "true";
        document.body.appendChild(e);
        e.focus();
      },
    ];
    for (const focusSomething of cases) {
      for (const init of [{ key: "x" }, { key: "g", code: "KeyG", ctrlKey: true }]) {
        fresh();
        const root = await armed();
        focusSomething();
        const focused = document.activeElement;
        typeOnDocument(init);
        expect(sentText()).toBe("");
        expect(document.activeElement).toBe(focused);
        expect(document.activeElement).not.toBe(ta(root));
      }
    }
  });

  it("leaves a real Ctrl+G typed into a host input with that input", async () => {
    const root = await armed();
    const field = document.createElement("input");
    document.body.appendChild(field);
    field.focus();
    await userEvent.keyboard("{Control>}g{/Control}");
    expect(sentText()).toBe("");
    expect(document.activeElement).toBe(field);
    expect(document.activeElement).not.toBe(ta(root));
  });

  it("sends nothing unless this terminal owns a real selection", async () => {
    // A caret is not a selection.
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    ta(root).blur();
    const output = root.querySelector(".term-output");
    const text = document.createTextNode("line 1 the quick brown fox");
    output?.appendChild(text);
    const caret = document.createRange();
    caret.setStart(text, 3);
    caret.setEnd(text, 3);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(caret);
    typeOnDocument({ key: "x" });
    expect(sentText()).toBe("");

    // A selection in the host page is the host's business.
    const hostText = document.createTextNode("host page paragraph");
    document.body.appendChild(hostText);
    const outside = document.createRange();
    outside.setStart(hostText, 0);
    outside.setEnd(hostText, 4);
    sel?.removeAllRanges();
    sel?.addRange(outside);
    typeOnDocument({ key: "x" });
    expect(sentText()).toBe("");
  });

  it("sends nothing for a selection that spans out of the output, either way", async () => {
    for (const reverse of [false, true]) {
      sendBinary.mockClear();
      destroyMounted();
      document.body.replaceChildren();
      const root = rootIn();
      await mountTerminal(root, { features: () => [] });
      ta(root).blur();
      const output = root.querySelector(".term-output");
      const inside = document.createTextNode("terminal output text");
      output?.appendChild(inside);
      const outside = document.createTextNode("host page paragraph");
      document.body.appendChild(outside);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      // setBaseAndExtent lets the anchor be the LATER node, which is what a
      // right-to-left drag produces; an anchor-only containment test passes one
      // direction and fails the other.
      if (reverse) {
        sel?.setBaseAndExtent(outside, 4, inside, 2);
      } else {
        sel?.setBaseAndExtent(inside, 2, outside, 4);
      }
      typeOnDocument({ key: "x" });
      expect(sentText()).toBe("");
    }
  });

  it("sends an AltGr character, which arrives with AltGraph and neither Ctrl nor Alt", async () => {
    for (const keyboardFlags of [0, 1]) {
      fresh();
      await armed();
      setKeyboardFlags(keyboardFlags);
      typeOnDocument({ key: "\u20AC", code: "KeyE" }, { altGraph: true });
      expect(sentText(), String(keyboardFlags)).toBe("\u20AC");
    }
  });

  it("leaves a Firefox macOS Option chord the terminal does not encode to the browser", async () => {
    // Firefox reports AltGraph with Option, so AltGraph must not make Ctrl+Option+a
    // or Cmd+Option+a typeable here: an unencoded Ctrl or Cmd chord is the browser's.
    for (const init of [
      { key: "\u00E5", code: "KeyA", ctrlKey: true, altKey: true },
      { key: "\u00E5", code: "KeyA", metaKey: true, altKey: true },
    ]) {
      fresh();
      const root = await armed();
      const ev = typeOnDocument(init, { altGraph: true });
      expect(sentText(), JSON.stringify(init)).toBe("");
      expect(ev.defaultPrevented).toBe(false);
      expect(window.getSelection()?.isCollapsed).toBe(false);
      expect(document.activeElement).not.toBe(ta(root));
    }
  });

  it("leaves Tab to the browser, so a keyboard user can move on", async () => {
    for (const init of [
      { key: "Tab" },
      { key: "Tab", shiftKey: true },
      { key: "Tab", ctrlKey: true },
      { key: "Tab", altKey: true },
    ]) {
      fresh();
      const root = await armed();
      const ev = typeOnDocument(init);
      expect(sentText()).toBe("");
      expect(ev.defaultPrevented).toBe(false);
      expect(document.activeElement).not.toBe(ta(root));
    }
  });

  it("encodes the functional keys exactly as the focused path does", async () => {
    for (const [init, bytes] of [
      [{ key: "Enter" }, "\r"],
      [{ key: "Backspace" }, "\x7f"],
      [{ key: "ArrowUp" }, "\x1b[A"],
      [{ key: "Escape" }, "\x1b"],
    ] as [KeyboardEventInit & { key: string }, string][]) {
      sendBinary.mockClear();
      destroyMounted();
      document.body.replaceChildren();
      await armed();
      typeOnDocument(init);
      expect(sentText()).toBe(bytes);
    }
  });

  it("hands a dead key and an IME start to the input to compose", async () => {
    for (const key of ["Dead", "Process"]) {
      sendBinary.mockClear();
      destroyMounted();
      document.body.replaceChildren();
      const root = await armed();
      const ev = typeOnDocument({ key });
      expect(sentText()).toBe("");
      expect(ev.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(ta(root));
    }
  });

  it("hands a key an IME has claimed (keyCode 229) to the input, sending nothing", async () => {
    // Safari reports a key an IME consumes with its ordinary `key`, so sending
    // that letter from here would put it on the wire ahead of the composed text.
    const root = await armed();
    const ev = typeOnDocument({ key: "a", keyCode: 229 });
    expect(sentText()).toBe("");
    expect(ev.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(ta(root));
  });

  it("keeps the application keypad's encoding for a numpad digit", async () => {
    // The typed character is only the fallback for a key the encoder leaves to
    // the `input` event; a key it maps is sent as mapped.
    await armed();
    fake.callbacks().onMessage({
      type: "modes",
      bracketedPaste: false,
      applicationCursor: false,
      applicationKeypad: true,
      mouseSGR: false,
      focusReporting: false,
      reverseVideo: false,
      mousePixels: false,
      mouseMode: 0,
      keyboardFlags: 0,
    });
    typeOnDocument({ key: "5", code: "Numpad5" });
    expect(sentText()).toBe("\x1bOu");
  });

  it("leaves a key to the page while text outside the terminal is selected, after a press inside it", async () => {
    // A press inside the shell arms typing only while nothing is selected
    // anywhere: taking this key would clear the page's selection.
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    root
      .querySelector(".term-output")
      ?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    ta(root).blur();
    const hostText = document.createTextNode("host page paragraph");
    document.body.appendChild(hostText);
    const range = document.createRange();
    range.setStart(hostText, 0);
    range.setEnd(hostText, 4);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);

    typeOnDocument({ key: "x" });

    expect(sentText()).toBe("");
    expect(window.getSelection()?.toString()).toBe("host");
    expect(document.activeElement).not.toBe(ta(root));
  });

  it("leaves an Unidentified key to the platform", async () => {
    const root = await armed();
    const ev = typeOnDocument({ key: "Unidentified" });
    expect(sentText()).toBe("");
    expect(ev.defaultPrevented).toBe(false);
    expect(document.activeElement).not.toBe(ta(root));
    expect(window.getSelection()?.isCollapsed).toBe(false);
  });

  it("leaves the selection alone for a key that delivers nothing", async () => {
    // The blocker this pins: taking focus before deciding what the key does meant
    // a bare Shift cleared the selection. Shift is how a user reaches Shift+click
    // to extend a selection and Ctrl+Shift+C to copy one, so clearing on it broke
    // the two gestures the selection exists for. Lock keys and media keys are the
    // same shape: no bytes, no character, no business touching the selection.
    for (const key of [
      "Shift",
      "Control",
      "Alt",
      "Meta",
      "CapsLock",
      "AltGraph",
      "AudioVolumeUp",
      "BrowserSearch",
    ]) {
      sendBinary.mockClear();
      destroyMounted();
      document.body.replaceChildren();
      const root = await armed();
      typeOnDocument({ key });
      expect(sentText()).toBe("");
      expect(window.getSelection()?.isCollapsed).toBe(false);
      expect(document.activeElement).not.toBe(ta(root));
    }
  });

  it("survives the Shift-first chord order of Ctrl+Shift+C", async () => {
    // Pressing Shift before Ctrl is an ordinary way to form the chord, and each
    // press is its own keydown. The two lead presses must leave the selection for
    // the third to copy.
    const seen: string[] = [];
    const probe: TerminalFeature<void> = {
      name: "copy-probe",
      setup(ctx) {
        ctx.registerKeydown((ev) => {
          if (ev.code === "KeyC" && ev.ctrlKey && ev.shiftKey) {
            seen.push(window.getSelection()?.toString() ?? "");
            return true;
          }
          return false;
        });
        return { api: undefined, teardown: vi.fn() };
      },
    };
    const root = rootIn();
    await mountTerminal(root, { features: () => [probe] });
    ta(root).blur();
    selectInOutput(root);
    typeOnDocument({ key: "Shift", shiftKey: true });
    typeOnDocument({ key: "Control", ctrlKey: true, shiftKey: true });
    typeOnDocument({ key: "C", code: "KeyC", ctrlKey: true, shiftKey: true });
    expect(seen).toEqual(["line 1 "]);
    expect(sentText()).toBe("");
  });

  it("leaves a key the host page already handled", async () => {
    // preventDefault is the platform's own way to say "handled", so an embedder
    // with a document-level keymap needs no option to opt out of this listener.
    for (const init of [{ key: "j" }, { key: "g", code: "KeyG", ctrlKey: true }]) {
      fresh();
      await armed();
      const ev = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      Object.defineProperty(ev, "getModifierState", { value: () => false });
      document.addEventListener("keydown", (e) => e.preventDefault(), {
        capture: true,
        once: true,
      });
      document.body.dispatchEvent(ev);
      expect(sentText()).toBe("");
      expect(window.getSelection()?.isCollapsed).toBe(false);
    }
  });

  it("leaves the keystroke to the IME while a composition is running", async () => {
    const root = rootIn();
    const handle = await mountTerminal(root, { features: () => [] });
    ta(root).blur();
    selectInOutput(root);
    ta(root).dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    typeOnDocument({ key: "a" });
    expect(sentText()).toBe("");
    expect(window.getSelection()?.isCollapsed).toBe(false);
    // The open composition goes with its pane: destroy() cancels it, which
    // kernel-lifecycle.test.ts pins directly.
    handle.destroy();
  });

  it("normalizes a typed NBSP to a space, as the focused path does", async () => {
    // One physical key must not produce two byte sequences depending on which
    // listener caught it. AltGr+Space yields U+00A0 on some Linux keymaps.
    await armed();
    typeOnDocument({ key: "\u00A0" });
    expect(sentText()).toBe(" ");
  });

  it("sends nothing when the input cannot actually take focus", async () => {
    // Focus can fail to land: an inert subtree under an open modal dialog, or a
    // released root. Bytes whose effect the user cannot see must not reach the
    // shell, so the listener fails closed rather than sending blind.
    for (const init of [{ key: "x" }, { key: "g", code: "KeyG", ctrlKey: true }]) {
      fresh();
      const root = await armed();
      Object.defineProperty(ta(root), "focus", { value: () => undefined });
      typeOnDocument(init);
      expect(sentText()).toBe("");
    }
  });

  it("pages the viewport through the engine for Shift+PageUp and Shift+PageDown", async () => {
    const root = await armed();
    typeOnDocument({ key: "PageUp", shiftKey: true });
    expect(fake.scroll.scrollByPage.mock.calls).toEqual([[-1]]);
    selectInOutput(root);
    ta(root).blur();
    typeOnDocument({ key: "PageDown", shiftKey: true });
    expect(fake.scroll.scrollByPage.mock.calls).toEqual([[-1], [1]]);
    expect(sentText()).toBe("");
  });

  it("lets the real clipboard feature copy the selection with focus on the body", async () => {
    // The probe test above cannot stand in for this integration: the real
    // handler keys on `ev.code`, not `ev.key`, and reads the ambient selection
    // itself.
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const root = rootIn();
    await mountTerminal(root, { features: () => [clipboard()] });
    ta(root).blur();
    selectInOutput(root);
    typeOnDocument({ key: "C", code: "KeyC", ctrlKey: true, shiftKey: true });
    expect(writeText).toHaveBeenCalledWith("line 1 ");
    expect(sentText()).toBe("");
    vi.unstubAllGlobals();
  });

  it("lets the real clipboard feature paste on Ctrl+Shift+V with focus on the body", async () => {
    const readText = vi.fn(() => Promise.resolve("pasted"));
    vi.stubGlobal("navigator", { clipboard: { readText } });
    const root = rootIn();
    await mountTerminal(root, { features: () => [clipboard()] });
    ta(root).blur();
    selectInOutput(root);
    const ev = typeOnDocument({ key: "V", code: "KeyV", ctrlKey: true, shiftKey: true });
    expect(readText).toHaveBeenCalledOnce();
    expect(ev.defaultPrevented).toBe(true);
    expect(sentText()).not.toContain("\x16");
    await tick();
    expect(sentText()).toContain("pasted");
    vi.unstubAllGlobals();
  });

  it("leaves plain Ctrl+V to the browser's paste, never sending 0x16", async () => {
    const root = rootIn();
    await mountTerminal(root, { features: () => [clipboard()] });
    ta(root).blur();
    selectInOutput(root);
    const ev = typeOnDocument({ key: "v", code: "KeyV", ctrlKey: true });
    expect(sentText()).toBe("");
    expect(ev.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(document.body);
  });

  it("runs the feature keydown chain with the selection still intact", async () => {
    // This is what makes clipboard's Ctrl+Shift+C reachable after a mouse
    // selection: the chain has to see the key BEFORE anything takes focus, or the
    // selection it copies is already gone.
    let sawSelection: string | null = null;
    const probe: TerminalFeature<void> = {
      name: "claims-keys",
      setup(ctx) {
        ctx.registerKeydown((ev) => {
          if (ev.key === "C" && ev.ctrlKey && ev.shiftKey) {
            sawSelection = window.getSelection()?.toString() ?? null;
            return true;
          }
          return false;
        });
        // FeatureInstance requires teardown. registerKeydown returns an
        // unsubscribe the kernel also drops wholesale on destroy, so this probe
        // has nothing of its own to release.
        return { api: undefined, teardown: vi.fn() };
      },
    };
    const root = rootIn();
    await mountTerminal(root, { features: () => [probe] });
    ta(root).blur();
    selectInOutput(root);
    typeOnDocument({ key: "C", ctrlKey: true, shiftKey: true });
    expect(sawSelection).toBe("line 1 ");
    expect(sentText()).toBe("");
    // A claimed key never focuses, so a second copy is still possible.
    expect(window.getSelection()?.isCollapsed).toBe(false);
  });

  it("stops listening once the terminal is destroyed", async () => {
    // destroy() also removes the output DOM, which would invalidate the selection
    // and make this pass for the wrong reason. A real browser will not select
    // detached nodes at all (addRange is ignored, and the selection reads back
    // empty), so the output is re-ATTACHED and armed against afterwards: it is
    // still the element the listener's `ownsSelection` closure captured, the
    // selection is genuine, and the only thing left to stop the send is the
    // aborted listener.
    const root = rootIn();
    const handle = await mountTerminal(root, { features: () => [] });
    const output = root.querySelector(".term-output");
    if (!output) {
      throw new Error("no .term-output");
    }
    handle.destroy();
    document.body.appendChild(output);
    const text = document.createTextNode("detached output text");
    output.appendChild(text);
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 8);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    expect(sel?.toString()).toBe("detached");
    sendBinary.mockClear();
    typeOnDocument({ key: "x" });
    expect(sentText()).toBe("");
  });
});

describe("the engine instance", () => {
  it("builds one engine over this pane's output and scroll container", async () => {
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    expect(fake.createTerminalEngine).toHaveBeenCalledTimes(1);
    const opts = fake.options();
    expect(opts.output).toBe(root.querySelector(".term-output"));
    expect(opts.termWrap).toBe(root.querySelector(".term"));
    expect(opts.sessionIdKey).toBe("vterm-session-id");
  });

  it("disposes the engine exactly once on destroy()", async () => {
    const term = await mountTerminal(rootIn(), { features: () => [] });
    term.destroy();
    term.destroy();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("asks for no more resume replay than it intends to keep resident", async () => {
    // The bound the server honours. Sending nothing is not an option: the server
    // bounds the replay regardless, and a client that predicted no bound would
    // miss the resulting replay jump.
    await mountTerminal(rootIn(), { features: () => [] });
    const cb = fake.callbacks();
    const max = cb.getReplayMax?.();
    expect(typeof max).toBe("number");
    expect(max).toBeGreaterThan(0);
  });
});

describe("browse-cache TTL", () => {
  // Paged-in history is disposable (recovery is one fetch), so it is evicted by
  // INACTIVITY — never eagerly, or rapid scrolling would pay an RTT every time.
  // The engine owns the mechanism and this layer owns the clock, because the
  // engine has no notion of a page.
  const TTL_MS = 5 * 60_000;

  afterEach(() => {
    vi.useRealTimers();
  });

  it("drops an idle cache on the sweep, and passes the page's visibility", async () => {
    vi.useFakeTimers();
    await mountTerminal(rootIn(), { features: () => [] });
    browseCacheSize.mockReturnValue(1200);
    lastBrowseActivityMs.mockReturnValue(Date.now() - TTL_MS - 1);

    vi.advanceTimersByTime(61_000);

    expect(dropBrowseCache).toHaveBeenCalled();
    // Visibility is forwarded rather than decided here: a VISIBLE page whose
    // reader is parked on cached rows must keep them, and only the store knows
    // where the reader is.
    expect(dropBrowseCache).toHaveBeenCalledWith(true);
  });

  it("leaves a recently-read cache alone", async () => {
    vi.useFakeTimers();
    await mountTerminal(rootIn(), { features: () => [] });
    browseCacheSize.mockReturnValue(1200);
    lastBrowseActivityMs.mockReturnValue(Date.now()); // just read

    vi.advanceTimersByTime(61_000);

    expect(dropBrowseCache).not.toHaveBeenCalled();
  });

  it("does NOT drop on the return transition, even with the TTL long expired", async () => {
    // An earlier version enforced the TTL the throttled hidden period owed, right
    // here, with hidden-page semantics (unconditional). That deleted the rows the
    // returning reader was parked on, in the one moment they are certain to look
    // at them — and it bought at most 60 s over the periodic sweep, which applies
    // the visible-page rule instead. The page is visible the instant this fires,
    // so the visible rule is the correct one and this branch has nothing to add.
    await mountTerminal(rootIn(), { features: () => [] });
    browseCacheSize.mockReturnValue(1200);
    lastBrowseActivityMs.mockReturnValue(Date.now() - TTL_MS - 1);

    document.dispatchEvent(new Event("visibilitychange"));

    expect(dropBrowseCache).not.toHaveBeenCalled();
  });

  it("drops every cache on FREEZE, TTL or no TTL", async () => {
    // The one state the periodic sweep cannot cover: a frozen page runs no code,
    // so without a last-chance hook its caches stay resident for the whole freeze
    // and a discard then throws them away unread. Unconditional here is the
    // opposite call from the return transition, and deliberately so — this fires
    // as the page STOPS running, with no reader and none imminent.
    let captured: TerminalContext | undefined;
    const grabber: TerminalFeature<void> = {
      name: "store-grabber",
      setup(ctx) {
        captured = ctx;
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(rootIn(), { features: () => [grabber] });
    const background = captured?.newLineStore("session-bg");
    if (background === undefined) {
      throw new Error("the feature never ran");
    }
    const bgDrop = vi.spyOn(background, "dropBrowseCache");
    // Both caches were read SECONDS ago, so the TTL is nowhere near expired.
    browseCacheSize.mockReturnValue(1200);
    lastBrowseActivityMs.mockReturnValue(Date.now());
    vi.spyOn(background, "browseCacheSize").mockReturnValue(900);
    vi.spyOn(background, "lastBrowseActivityMs").mockReturnValue(Date.now());

    document.dispatchEvent(new Event("freeze"));

    expect(dropBrowseCache).toHaveBeenCalledWith(false);
    expect(bgDrop).toHaveBeenCalledWith(-1, false);
  });

  it("drops on pagehide INTO bfcache, but not on an ordinary pagehide", async () => {
    // Safari's path to the same frozen state, on the platform this feature is
    // for: `freeze` is Chrome's signal and bfcache entry is Safari's, and either
    // can fire without the other. An ordinary pagehide (a real navigation away)
    // needs no drop — the page is going away with its memory.
    await mountTerminal(rootIn(), { features: () => [] });
    browseCacheSize.mockReturnValue(1200);
    lastBrowseActivityMs.mockReturnValue(Date.now());

    window.dispatchEvent(new Event("pagehide"));
    expect(dropBrowseCache).not.toHaveBeenCalled();

    const persisted = new Event("pagehide");
    Object.defineProperty(persisted, "persisted", { value: true });
    window.dispatchEvent(persisted);
    expect(dropBrowseCache).toHaveBeenCalledWith(false);
  });

  it("sweeps a BACKGROUND tab's store, which the renderer never sees", async () => {
    // render.* only ever reports the BOUND store, so a sweep written against it
    // reaches the visible tab and nothing else: every background tab's cache was
    // immortal for the life of the page, at up to the engine's whole cache budget
    // each. The kernel's store factory is the only place every store passes
    // through, so it is where they become reachable.
    vi.useFakeTimers();
    // The factory lives on the feature context, which is where the tabs feature
    // gets its per-tab stores from.
    let captured: TerminalContext | undefined;
    const grabber: TerminalFeature<void> = {
      name: "store-grabber",
      setup(ctx) {
        captured = ctx;
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(rootIn(), { features: () => [grabber] });
    const background = captured?.newLineStore("session-bg");
    if (background === undefined) {
      throw new Error("the feature never ran");
    }
    const bgDrop = vi.spyOn(background, "dropBrowseCache");
    vi.spyOn(background, "browseCacheSize").mockReturnValue(900);
    vi.spyOn(background, "lastBrowseActivityMs").mockReturnValue(Date.now() - TTL_MS - 1);
    // The bound store has nothing, so only the background one can be swept.
    browseCacheSize.mockReturnValue(0);

    vi.advanceTimersByTime(61_000);

    // No reader on a background tab, so no position to exempt: unconditional.
    expect(bgDrop).toHaveBeenCalledWith(-1, false);
  });
});

describe("the document title is composed from a base and the attention count", () => {
  // The kernel owns document.title precisely so these two inputs cannot erase each
  // other. Before it did, the OSC 0/2 branch assigned the title directly, so any
  // shell or editor in any tab wiped a feature's attention prefix, and no ordering
  // fixed it because both inputs change on their own schedule.
  //
  // ctx.shell.attention is exercised here through a throwaway feature rather than
  // through tabs, so this asserts the KERNEL's contract and not the tabs feature's
  // use of it.

  /** Mount a terminal carrying one feature that captures ctx, so a test can drive
   *  the attention reporter directly. */
  async function withTitleFeature(): Promise<{
    setCount: (count: number) => void;
    emitTitle: (title: string) => void;
    claim: () => ReturnType<TerminalContext["shell"]["claimPageTitle"]>;
    destroy: () => void;
  }> {
    let ctxRef: TerminalContext | undefined;
    const probe: TerminalFeature<void> = {
      name: "title-probe",
      setup(ctx) {
        ctxRef = ctx;
        // FeatureInstance requires teardown; this probe owns no DOM, so it has
        // nothing to release. vi.fn keeps it a real function without an empty body.
        return { api: undefined, teardown: vi.fn() };
      },
    };
    const root = document.createElement("div");
    document.body.appendChild(root);
    const term = await mountTerminal(root, { features: () => [probe] });
    await tick();
    if (!ctxRef) {
      throw new Error("the probe feature never ran");
    }
    const reporter = ctxRef.shell.attention({ icons: false });
    const cbs = fake.callbacks();
    return {
      setCount: (count) => {
        reporter.report({ count, icon: null });
      },
      emitTitle: (title) => cbs.onMessage?.({ type: "title", title } as never),
      claim: () => {
        if (!ctxRef) {
          throw new Error("the probe feature never ran");
        }
        return ctxRef.shell.claimPageTitle();
      },
      destroy: () => term.destroy(),
    };
  }

  it("puts the count first and keeps it across a later OSC 0/2 title", async () => {
    document.title = "Served page";
    const t = await withTitleFeature();

    t.setCount(2);
    expect(document.title).toBe("(2) Served page");

    // The program's title replaces the BASE only. This is the assertion the whole
    // kernel-owns-the-title change exists for.
    t.emitTitle("vim README.md");
    expect(document.title).toBe("(2) vim README.md");

    // A blank OSC title is ignored, so a shell redrawing its prompt cannot flicker
    // the page title to the bare prefix.
    t.emitTitle("   ");
    expect(document.title).toBe("(2) vim README.md");

    // A count of zero leaves the program's title in place.
    t.setCount(0);
    expect(document.title).toBe("vim README.md");
    t.destroy();
  });

  it("clears a SET count on destroy, leaving the base alone", async () => {
    // The pre-existing destroy assertion in features/tabs runs with the count
    // already zero, so paintTitle is a no-op there and the cleanup could be
    // deleted with that suite green. This is the case that actually pins it.
    document.title = "Served page";
    const t = await withTitleFeature();

    t.setCount(1);
    expect(document.title).toBe("(1) Served page");

    t.destroy();
    expect(document.title).toBe("Served page");
  });

  it("suffixes a claimed name with the served title, behind the count", async () => {
    document.title = "Served page";
    const t = await withTitleFeature();
    const page = t.claim();
    expect(document.title).toBe("Served page");

    page.set("fix build");
    expect(document.title).toBe("fix build · Served page");
    t.setCount(2);
    expect(document.title).toBe("(2) fix build · Served page");

    // The suffix comes from the title the page was served with, so neither a
    // program title nor a repaint of the composed title can stack it.
    t.emitTitle("vim README.md");
    page.set("fix build");
    page.set("bash");
    expect(document.title).toBe("(2) bash · Served page");

    page.set("");
    expect(document.title).toBe("(2) Served page");
    page.set(null);
    expect(document.title).toBe("(2) Served page");

    page.release();
    expect(document.title).toBe("(2) vim README.md");

    // A destroyed terminal leaves no program title behind.
    t.destroy();
    expect(document.title).toBe("Served page");
  });

  it("names an untitled page after the claimed name alone", async () => {
    document.title = "";
    const t = await withTitleFeature();
    t.claim().set("bash");
    expect(document.title).toBe("bash");
    t.destroy();
  });

  it("leaves a host's own title on destroy when the terminal never wrote one", async () => {
    document.title = "Served page";
    const t = await withTitleFeature();
    document.title = "Host renamed";
    t.destroy();
    expect(document.title).toBe("Host renamed");
  });

  it("writes nothing for a claim a setup still running past destroy() takes", async () => {
    document.title = "Served page";
    const t = await withTitleFeature();
    t.destroy();
    t.claim().set("late");
    expect(document.title).toBe("Served page");
  });

  it("composes the title of the ROOT's document, leaving the importing document's alone", async () => {
    // A same-origin iframe is a second document with a window of its own. The
    // one-shell-per-document rule admits a terminal there, and that terminal
    // owns THAT document's title, base and mark alike.
    document.title = "Outer page";
    const frame = document.createElement("iframe");
    document.body.appendChild(frame);
    const inner = frame.contentDocument;
    if (!inner) {
      throw new Error("no frame document");
    }
    inner.title = "Inner page";
    const root = inner.createElement("div");
    inner.body.appendChild(root);
    let ctxRef: TerminalContext | undefined;
    const probe: TerminalFeature<void> = {
      name: "title-probe",
      setup(ctx) {
        ctxRef = ctx;
        return { api: undefined, teardown: vi.fn() };
      },
    };
    try {
      const term = await mountTerminal(root, { features: () => [probe] });
      await tick();
      if (!ctxRef) {
        throw new Error("the probe feature never ran");
      }
      ctxRef.shell.attention({ icons: false }).report({ count: 3, icon: null });
      expect(inner.title).toBe("(3) Inner page");
      expect(document.title).toBe("Outer page");

      fake.callbacks().onMessage?.({ type: "title", title: "vim README.md" } as never);
      expect(inner.title).toBe("(3) vim README.md");
      expect(document.title).toBe("Outer page");

      term.destroy();
      expect(inner.title).toBe("Inner page");
      expect(document.title).toBe("Outer page");
    } finally {
      frame.remove();
    }
  });
});

describe("the built-in features follow the terminal's own document", () => {
  // A terminal mounted in a same-origin iframe hears THAT document's clicks and
  // copies, reads THAT window's clipboard, and judges "inside the terminal" by
  // that realm's own node types; the importing page's events are not its business.
  interface SecondDocument {
    readonly doc: Document;
    readonly win: Window & typeof globalThis;
    readonly root: HTMLElement;
  }
  function secondDocument(): SecondDocument {
    const frame = document.createElement("iframe");
    frame.style.width = "500px";
    frame.style.height = "300px";
    document.body.appendChild(frame);
    const doc = frame.contentDocument;
    const win = frame.contentWindow as (Window & typeof globalThis) | null;
    if (!doc || !win) {
      throw new Error("no frame document");
    }
    const root = doc.createElement("div");
    doc.body.appendChild(root);
    return { doc, win, root };
  }
  /** Select the whole of a text node planted in the pane's output, in that
   *  document's own selection. */
  function selectInFrame({ doc, win, root }: SecondDocument, text: string): void {
    const output = root.querySelector(".term-output");
    if (!output) {
      throw new Error("no .term-output");
    }
    const node = doc.createTextNode(text);
    output.appendChild(node);
    const range = doc.createRange();
    range.selectNodeContents(node);
    const sel = win.getSelection();
    if (!sel) {
      throw new Error("no selection");
    }
    sel.removeAllRanges();
    sel.addRange(range);
  }
  afterEach(() => {
    destroyMounted();
    for (const frame of document.querySelectorAll("iframe")) {
      frame.remove();
    }
  });

  it("copies the frame's selection through the frame's clipboard", async () => {
    const outerWrite = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { clipboard: { writeText: outerWrite } });
    const second = secondDocument();
    const innerWrite = vi.fn(() => Promise.resolve());
    Object.defineProperty(second.win.navigator, "clipboard", {
      configurable: true,
      value: { writeText: innerWrite },
    });
    await mountTerminal(second.root, { features: () => [clipboard()] });
    selectInFrame(second, "copy me");
    const input = second.root.querySelector(".term-input") as HTMLTextAreaElement;

    input.dispatchEvent(
      new second.win.KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "C",
        code: "KeyC",
        ctrlKey: true,
        shiftKey: true,
      }),
    );

    expect(innerWrite).toHaveBeenCalledWith("copy me");
    expect(outerWrite).not.toHaveBeenCalled();
  });

  it("toasts a native copy raised in the frame, and not one raised in the importing page", async () => {
    const second = secondDocument();
    const surfaces = recordingSurfaces();
    await mountTerminal(second.root, { features: () => [clipboard()], ...surfaces.options });
    selectInFrame(second, "copy me");

    document.dispatchEvent(new Event("copy", { bubbles: true }));
    expect(surfaces.toastMessages()).toEqual([]);

    second.doc.dispatchEvent(new second.win.Event("copy", { bubbles: true }));
    expect(surfaces.toastMessages()).toEqual(["Copied"]);
  });

  it("dismisses the context menu on a click in the frame and keeps it for a click on the menu", async () => {
    const { contextMenu } = await import("../features/context-menu.js");
    const second = secondDocument();
    await mountTerminal(second.root, { features: () => [contextMenu()] });
    const surface = second.root.querySelector(".term") as HTMLElement;
    const menu = second.root.querySelector(".wt-ctx-menu") as HTMLElement;
    const open = (): void => {
      surface.dispatchEvent(
        new second.win.MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 20,
          clientY: 20,
        }),
      );
    };

    open();
    expect(menu.classList.contains("visible")).toBe(true);
    // A click on the menu's own box is an item's business, not a click-away, and
    // the box is a node of the frame's document.
    menu.dispatchEvent(new second.win.MouseEvent("click", { bubbles: true }));
    expect(menu.classList.contains("visible")).toBe(true);
    // A click in the importing page is not a click in this terminal's document.
    document.body.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(menu.classList.contains("visible")).toBe(true);

    second.doc.body.dispatchEvent(new second.win.MouseEvent("click", { bubbles: true }));
    expect(menu.classList.contains("visible")).toBe(false);
  });

  it("keeps a long-press-opened context menu through its release click on the frame's clock", async () => {
    const { contextMenu } = await import("../features/context-menu.js");
    const second = secondDocument();
    await mountTerminal(second.root, { features: () => [contextMenu()] });
    const surface = second.root.querySelector(".term") as HTMLElement;
    const menu = second.root.querySelector(".wt-ctx-menu") as HTMLElement;
    const touch = (type: string, touches: unknown[], timeStamp: number): TouchEvent => {
      const e = new second.win.Event(type, { bubbles: true }) as unknown as TouchEvent;
      Object.defineProperty(e, "touches", { value: touches });
      Object.defineProperty(e, "timeStamp", { value: timeStamp });
      return e;
    };
    // The importing page's clock jumps far ahead between the release and the
    // click it emits; a swallow armed on that clock would already be over.
    const outerNow = vi.spyOn(performance, "now").mockReturnValue(1000);

    surface.dispatchEvent(touch("touchstart", [{ clientX: 30, clientY: 40 }], 1000));
    surface.dispatchEvent(touch("touchend", [], 6000));
    expect(menu.classList.contains("visible")).toBe(true);
    outerNow.mockReturnValue(999_999);

    second.doc.body.dispatchEvent(new second.win.MouseEvent("click", { bubbles: true }));
    expect(menu.classList.contains("visible")).toBe(true);
  });

  it("treats a focus move inside the frame's terminal as no blur", async () => {
    const second = secondDocument();
    await mountTerminal(second.root, { features: () => [] });
    const termWrap = second.root.querySelector(".term") as HTMLElement;
    const input = second.root.querySelector(".term-input") as HTMLTextAreaElement;
    const inside = second.doc.createElement("button");
    termWrap.appendChild(inside);
    const outside = second.doc.createElement("button");
    second.doc.body.appendChild(outside);
    input.focus();
    expect(second.doc.activeElement).toBe(input);
    fake.connection.setClientFocus.mockClear();

    inside.focus();
    expect(second.doc.activeElement).toBe(inside);
    expect(fake.connection.setClientFocus).not.toHaveBeenCalledWith(false);

    outside.focus();
    expect(fake.connection.setClientFocus).toHaveBeenCalledWith(false);
  });

  it("opens the status stream with the frame's EventSource, not the importing page's", async () => {
    class FakeSource {
      static readonly urls: string[] = [];
      readonly readyState = 0;
      constructor(url: string) {
        FakeSource.urls.push(url);
      }
      addEventListener(): void {
        /* the stream's wiring is the engine's to test */
      }
      close(): void {
        /* nothing to close */
      }
    }
    const outerUrls: string[] = [];
    vi.stubGlobal(
      "EventSource",
      class {
        constructor(url: string) {
          outerUrls.push(url);
        }
      },
    );
    const second = secondDocument();
    Object.defineProperty(second.win, "EventSource", { configurable: true, value: FakeSource });
    let ctxRef: TerminalContext | undefined;
    const probe: TerminalFeature<void> = {
      name: "status-probe",
      scope: "shell",
      setup(ctx) {
        ctxRef = ctx;
        return { api: undefined, teardown: () => undefined };
      },
    };
    await mountTerminal(second.root, { features: () => [probe] });
    await tick();
    if (!ctxRef) {
      throw new Error("the probe feature never ran");
    }
    const off = ctxRef.shell.subscribeStatus("/api/sessions/events", { onStatus: () => undefined });
    expect(FakeSource.urls).toEqual(["/api/sessions/events"]);
    expect(outerUrls).toEqual([]);
    off();
  });

  it("delivers the status stream's events to a subscriber and closes the stream with the last unsubscribe", async () => {
    const sources: { listeners: Map<string, () => void>; closed: number }[] = [];
    vi.stubGlobal(
      "EventSource",
      class {
        readonly readyState = 0;
        readonly record = { listeners: new Map<string, () => void>(), closed: 0 };
        constructor() {
          sources.push(this.record);
        }
        addEventListener(type: string, listener: () => void): void {
          this.record.listeners.set(type, listener);
        }
        close(): void {
          this.record.closed += 1;
        }
      },
    );
    let ctxRef: TerminalContext | undefined;
    const probe: TerminalFeature<void> = {
      name: "status-probe",
      scope: "shell",
      setup(ctx) {
        ctxRef = ctx;
        return { api: undefined, teardown: () => undefined };
      },
    };
    await mountTerminal(rootIn(), { features: () => [probe] });
    await tick();
    if (!ctxRef) {
      throw new Error("the probe feature never ran");
    }
    const onOpen = vi.fn();
    const off = ctxRef.shell.subscribeStatus("/api/sessions/events", {
      onStatus: () => undefined,
      onOpen,
    });
    expect(sources).toHaveLength(1);

    sources[0]?.listeners.get("open")?.();
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(sources[0]?.closed).toBe(0);

    off();
    expect(sources[0]?.closed).toBe(1);
  });

  it("arms the connection banner's grace timers on the frame's clock", async () => {
    const second = secondDocument();
    await mountTerminal(second.root, { features: () => [] });
    const frameTimeouts = vi.spyOn(second.win, "setTimeout");
    vi.useFakeTimers();
    try {
      // A server restart shows "restarted" and arms the timer that clears it.
      fake.callbacks().onServerRestart?.();
      expect(frameTimeouts.mock.calls.map((c) => c[1])).toEqual([4000]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      frameTimeouts.mockRestore();
    }
  });

  it("runs the scrollback keeper's save timer on the frame's clock, and stops it there", async () => {
    const second = secondDocument();
    const frameIntervals = vi.spyOn(second.win, "setInterval");
    const frameClears = vi.spyOn(second.win, "clearInterval");
    const pageIntervals = vi.spyOn(window, "setInterval");
    const storage = {
      load: () => null,
      save: () => undefined,
      drop: () => undefined,
      saveIntervalMs: 4321,
    };
    try {
      const term = await mountTerminal(second.root, {
        features: () => [],
        persistScrollback: storage,
      });
      const keeperIntervals = frameIntervals.mock.calls.filter((c) => c[1] === 4321);
      expect(keeperIntervals).toHaveLength(1);
      expect(pageIntervals.mock.calls.filter((c) => c[1] === 4321)).toEqual([]);
      const handle =
        frameIntervals.mock.results[frameIntervals.mock.calls.indexOf(keeperIntervals[0]!)]?.value;
      term.destroy();
      expect(frameClears.mock.calls.map((c) => c[0])).toContain(handle);
    } finally {
      frameIntervals.mockRestore();
      frameClears.mockRestore();
      pageIntervals.mockRestore();
    }
  });

  it("finalises an IME composition on the frame's own clock", async () => {
    const second = secondDocument();
    await mountTerminal(second.root, { features: () => [] });
    const input = second.root.querySelector(".term-input") as HTMLTextAreaElement;
    const frameTimeouts = vi.spyOn(second.win, "setTimeout");
    vi.useFakeTimers();
    try {
      input.dispatchEvent(new second.win.CompositionEvent("compositionstart", { bubbles: true }));
      input.value = "日本";
      input.dispatchEvent(new second.win.CompositionEvent("compositionend", { bubbles: true }));
      // The importing page's clock never sees the finalizer: nothing to run here.
      expect(vi.getTimerCount()).toBe(0);
      expect(frameTimeouts).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
    await new Promise((r) => second.win.setTimeout(r, 0));
    expect(fake.connection.sendBinary).toHaveBeenCalled();
    frameTimeouts.mockRestore();
  });
});

// --- Helpers for the suites below -------------------------------------------

/** Give a root real geometry. An unstyled root measures 0, and 0 is inside BOTH
 *  narrow breakpoints, so an un-sized root is unconditionally narrow and the two
 *  halves of the test are indistinguishable. */
function sizeRoot(root: HTMLElement, width: number, height: number): void {
  Object.defineProperty(root, "clientWidth", { value: width, configurable: true });
  Object.defineProperty(root, "clientHeight", { value: height, configurable: true });
}

/** A QUERY-AWARE matchMedia: the kernel asks several pointer questions that mean
 *  different things, so a blanket `matches` answers some of them wrongly. */
function stubMedia(answers: Record<string, boolean>): void {
  vi.stubGlobal(
    "matchMedia",
    (query: string) =>
      ({
        matches: answers[query] ?? false,
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
      }) as unknown as MediaQueryList,
  );
}

function latchHardwareKeyboard(root: HTMLElement): void {
  const input = root.querySelector<HTMLTextAreaElement>(".term-input");
  input?.focus();
  input?.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "ArrowLeft",
      code: "ArrowLeft",
      bubbles: true,
      cancelable: true,
    }),
  );
  sendBinary.mockClear();
}

describe("narrow layout: compact in EITHER dimension", () => {
  // The .wt-narrow class and ctx.layout().narrow are the same fact, published
  // once. Both breakpoints are load-bearing and they are NOT interchangeable: a
  // landscape phone (932x430) is far wider than the width breakpoint and still
  // wants the thumb-reach switcher, which is exactly the case a width-only test
  // cannot see.

  it("is not narrow on a desktop root", async () => {
    const root = rootIn();
    sizeRoot(root, 1280, 800);
    await mountTerminal(root, { features: () => [] });
    expect(root.classList.contains("wt-narrow")).toBe(false);
  });

  it("is narrow on a portrait phone (skinny)", async () => {
    const root = rootIn();
    sizeRoot(root, 390, 844);
    await mountTerminal(root, { features: () => [] });
    expect(root.classList.contains("wt-narrow")).toBe(true);
  });

  it("is narrow on a LANDSCAPE phone, which is wide but short", async () => {
    // 932x430: an iPhone 14 Pro Max rotated. Wider than the width breakpoint by
    // 330px, so only the height half can catch it.
    const root = rootIn();
    sizeRoot(root, 932, 430);
    await mountTerminal(root, { features: () => [] });
    expect(root.classList.contains("wt-narrow")).toBe(true);
  });

  it("is not narrow on a landscape tablet, which is the case the height bound separates", async () => {
    // The smallest iPad is 744 CSS px tall in landscape, so the 500px bound clears
    // it with margin — a tablet gets the desktop strip.
    const root = rootIn();
    sizeRoot(root, 1024, 744);
    await mountTerminal(root, { features: () => [] });
    expect(root.classList.contains("wt-narrow")).toBe(false);
  });

  it("counts the width breakpoint itself as narrow, and one pixel past it as not", async () => {
    const atBound = rootIn();
    sizeRoot(atBound, 600, 800);
    const first = await mountTerminal(atBound, { features: () => [] });
    expect(atBound.classList.contains("wt-narrow")).toBe(true);
    first.destroy();

    const pastBound = rootIn();
    sizeRoot(pastBound, 601, 800);
    await mountTerminal(pastBound, { features: () => [] });
    expect(pastBound.classList.contains("wt-narrow")).toBe(false);
  });

  it("counts the height breakpoint itself as narrow, and one pixel past it as not", async () => {
    const atBound = rootIn();
    sizeRoot(atBound, 1280, 500);
    const first = await mountTerminal(atBound, { features: () => [] });
    expect(atBound.classList.contains("wt-narrow")).toBe(true);
    first.destroy();

    const pastBound = rootIn();
    sizeRoot(pastBound, 1280, 501);
    await mountTerminal(pastBound, { features: () => [] });
    expect(pastBound.classList.contains("wt-narrow")).toBe(false);
  });

  it("reports the same fact through ctx.layout(), alongside pointer coarseness", async () => {
    // Two independent questions, deliberately: a narrow embedded panel on a
    // desktop is narrow with a fine pointer, and a landscape tablet is wide with
    // a coarse one. A feature that conflated them would get the mobile treatment
    // on a desktop panel.
    stubMedia({ "(pointer: coarse)": true });
    const root = rootIn();
    sizeRoot(root, 390, 844);
    let captured: TerminalContext | undefined;
    const probe: TerminalFeature<void> = {
      name: "layout-probe",
      setup(ctx) {
        captured = ctx;
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(root, { features: () => [probe] });
    await tick();

    expect(captured?.layout()).toEqual({ narrow: true, coarse: true });
  });

  it("reports coarse: false when the primary pointer is not a finger", async () => {
    stubMedia({ "(any-pointer: fine)": true });
    const root = rootIn();
    sizeRoot(root, 1280, 800);
    let captured: TerminalContext | undefined;
    const probe: TerminalFeature<void> = {
      name: "layout-probe-fine",
      setup(ctx) {
        captured = ctx;
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(root, { features: () => [probe] });
    await tick();

    expect(captured?.layout()).toEqual({ narrow: false, coarse: false });
  });

  it("drops the narrow class on destroy, so a re-mount starts clean", async () => {
    const root = rootIn();
    sizeRoot(root, 390, 844);
    const term = await mountTerminal(root, { features: () => [] });
    expect(root.classList.contains("wt-narrow")).toBe(true);
    term.destroy();
    expect(root.classList.contains("wt-narrow")).toBe(false);
  });
});

describe("consumer theme overrides", () => {
  // The theme is a consumer-supplied record that lands on the root as CSS custom
  // properties, and the `--` filter is what keeps it to custom properties: the
  // whole point is to override the shipped tokens for THIS instance, not to hand
  // a consumer arbitrary inline style on the terminal root.

  it("sets each custom property on the root", async () => {
    const root = rootIn();
    await mountTerminal(root, {
      features: () => [],
      theme: { "--wt-bg": "#101014", "--wt-fg": "#e6e6e6" },
    });
    expect(root.style.getPropertyValue("--wt-bg")).toBe("#101014");
    expect(root.style.getPropertyValue("--wt-fg")).toBe("#e6e6e6");
  });

  it("ignores a key that is not a custom property", async () => {
    const root = rootIn();
    await mountTerminal(root, {
      features: () => [],
      // A consumer reaching for `position` is reaching past the token contract:
      // the layout-mode class owns how the root claims space.
      theme: { position: "static", "--wt-bg": "#101014" } as Record<string, string>,
    });
    expect(root.style.getPropertyValue("position")).toBe("");
    expect(root.style.getPropertyValue("--wt-bg")).toBe("#101014");
  });

  it("ignores a key that merely CONTAINS the custom-property prefix", async () => {
    const root = rootIn();
    await mountTerminal(root, {
      features: () => [],
      theme: { "font-family--": "serif" } as Record<string, string>,
    });
    expect(root.style.getPropertyValue("font-family--")).toBe("");
  });

  it("writes no custom property of its own to the root with no theme", async () => {
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    // Not "the style attribute is absent": viewport.init() publishes the visual
    // viewport's geometry on the root as --kb-inset/--vv-top, which it is supposed
    // to do and which a real browser (a real window.visualViewport) makes happen
    // on every mount. Those two have a different owner and their own tests. What
    // the theme seam owes with no theme given is that it contributes nothing, so
    // that is what is asserted: every inline property present belongs to the
    // viewport, and no --wt-* token was invented.
    const written = [...root.style].sort();
    expect(written).toEqual(["--kb-inset", "--vv-top"]);
  });
});

describe("toast and announce (forwarded to the consumer's options)", () => {
  async function withProbe(
    opts: CreateTerminalOptions,
  ): Promise<{ root: HTMLElement; ctx: TerminalContext }> {
    const root = rootIn();
    let captured: TerminalContext | undefined;
    const probe: TerminalFeature<void> = {
      name: "surface-probe",
      setup(ctx) {
        captured = ctx;
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(root, { features: () => [probe], ...opts });
    await tick();
    if (captured === undefined) {
      throw new Error("the probe feature never ran");
    }
    return { root, ctx: captured };
  }

  it("raises a feature's toast through the option, its duration left to the consumer", async () => {
    const surfaces = recordingSurfaces();
    const { ctx } = await withProbe(surfaces.options);

    ctx.toast("Copied");

    expect(surfaces.toasts).toEqual([
      {
        message: "Copied",
        ms: undefined,
        sticky: undefined,
        busy: undefined,
        severity: undefined,
        updates: [],
        dismissed: false,
      },
    ]);
  });

  it("passes a caller's severity through", async () => {
    const surfaces = recordingSurfaces();
    const { ctx } = await withProbe(surfaces.options);

    ctx.toast("Saved", undefined, "success");
    ctx.toast("Lost", 500, "danger");

    expect(surfaces.toasts.map((t) => [t.message, t.ms, t.severity])).toEqual([
      ["Saved", undefined, "success"],
      ["Lost", 500, "danger"],
    ]);
  });

  it("passes a caller's own duration through", async () => {
    const surfaces = recordingSurfaces();
    const { ctx } = await withProbe(surfaces.options);

    ctx.toast("Brief", 500);

    expect(surfaces.toasts.map((t) => [t.message, t.ms])).toEqual([["Brief", 500]]);
  });

  it("speaks a feature's announcement through the option, with its politeness", async () => {
    const surfaces = recordingSurfaces();
    const { ctx } = await withProbe(surfaces.options);

    ctx.announce("Renamed");
    ctx.announce("Stopped", "assertive");

    expect(surfaces.spoken).toEqual([
      { message: "Renamed", politeness: undefined },
      { message: "Stopped", politeness: "assertive" },
    ]);
  });

  it("still ends a session that could not start when the toast handler throws", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const ended = vi.fn();
    await withProbe({
      onSessionEnded: ended,
      toast: () => {
        throw new Error("handler broke");
      },
    });

    fake.callbacks().onProcessExit?.({ code: 4001, reason: "start_failed" });

    expect(ended).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith("web-terminal-ui: toast handler failed", expect.any(Error));
  });

  it("with neither option, raises nothing and builds no toast or live region", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { root, ctx } = await withProbe({});

    ctx.toast("Copied", undefined, "success");
    ctx.announce("Renamed", "assertive");
    fake.callbacks().onPendingInput?.(2 * 1024 * 1024, true);
    fake.callbacks().onPendingInput?.(0, false);
    fake.callbacks().onProcessExit?.({ code: 4001, reason: "start_failed" });

    expect(logged).not.toHaveBeenCalled();
    expect(
      root.querySelector("[aria-live]:not([aria-live=off]), [role=status], [role=alert]"),
    ).toBeNull();
    expect(root.textContent).not.toContain("Copied");
    expect(root.textContent).not.toContain("Pasting");
    expect(root.textContent).not.toContain("Could not start the terminal");
  });
});

describe("feature error routing", () => {
  // A feature that throws must be attributed and contained. With no host handler
  // the kernel logs; with one, the host decides — and a host handler that itself
  // throws must not turn a feature bug into an unhandled rejection.

  it("logs a feature error, with the feature named, when no host handler is registered", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let captured: TerminalContext | undefined;
    const probe: TerminalFeature<void> = {
      name: "noisy",
      setup(ctx) {
        captured = ctx;
        ctx.on("connection:state", () => {
          throw new Error("handler blew up");
        });
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(rootIn(), { features: () => [probe] });
    await tick();
    if (captured === undefined) {
      throw new Error("the probe feature never ran");
    }
    logged.mockClear();

    // The definitive 4001 close, because it publishes its state immediately: an
    // ordinary close is suppressed until the first frame has landed (the loading
    // overlay owns the screen), so it would deliver no event to throw from.
    const cbs = fake.callbacks();
    cbs.onProcessExit?.({ code: 4001, reason: "" });

    expect(logged).toHaveBeenCalled();
    expect(String(logged.mock.calls[0]?.[0])).toContain("noisy");
    logged.mockRestore();
  });

  it("routes to a registered host handler instead of the console", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const onError = vi.fn();
    const probe: TerminalFeature<void> = {
      name: "noisy",
      setup(ctx) {
        ctx.onError(onError);
        ctx.on("connection:state", () => {
          throw new Error("handler blew up");
        });
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(rootIn(), { features: () => [probe] });
    await tick();
    logged.mockClear();

    const cbs = fake.callbacks();
    cbs.onProcessExit?.({ code: 4001, reason: "" });

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toBe("noisy");
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
  });

  it("survives a host error handler that throws, and still reaches the next one", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const second = vi.fn();
    const probe: TerminalFeature<void> = {
      name: "noisy",
      setup(ctx) {
        ctx.onError(() => {
          throw new Error("reporter blew up");
        });
        ctx.onError(second);
        ctx.on("connection:state", () => {
          throw new Error("handler blew up");
        });
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(rootIn(), { features: () => [probe] });
    await tick();
    const cbs = fake.callbacks();

    expect(() => {
      cbs.onProcessExit?.({ code: 4001, reason: "" });
    }).not.toThrow();

    expect(second).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });

  it("stops routing to a handler that unregistered itself", async () => {
    const onError = vi.fn();
    const probe: TerminalFeature<void> = {
      name: "noisy",
      setup(ctx) {
        const off = ctx.onError(onError);
        off();
        ctx.on("connection:state", () => {
          throw new Error("handler blew up");
        });
        return { teardown: () => undefined };
      },
    };
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await mountTerminal(rootIn(), { features: () => [probe] });
    await tick();

    const cbs = fake.callbacks();
    cbs.onProcessExit?.({ code: 4001, reason: "" });

    expect(onError).not.toHaveBeenCalled();
    logged.mockRestore();
  });
});

describe("the input funnel's transform and observer chains", () => {
  // A transform can rewrite or drop bytes; an observer only watches. The split is
  // what lets predictive echo paint a character without being able to corrupt what
  // the server receives — and observers see ACCEPTED input only, so a phantom is
  // never painted for bytes the socket refused.

  it("tells every observer what was accepted", async () => {
    const seen: string[] = [];
    const dec2 = new TextDecoder();
    const probe: TerminalFeature<void> = {
      name: "observer",
      setup(ctx) {
        ctx.registerInputObserver((b) => {
          seen.push(dec2.decode(b));
        });
        ctx.registerInputObserver((b) => {
          seen.push(`second:${dec2.decode(b)}`);
        });
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(rootIn(), { features: () => [probe] });
    await tick();

    const ta = document.querySelector(".term-input") as HTMLTextAreaElement;
    ta.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "q" }));

    expect(seen).toEqual(["q", "second:q"]);
  });

  it("tells observers the TRANSFORMED bytes, not the raw ones", async () => {
    const seen: string[] = [];
    const dec2 = new TextDecoder();
    const probe: TerminalFeature<void> = {
      name: "rewriter",
      setup(ctx) {
        ctx.registerInputTransform(() => ({ kind: "text", text: "Z" }));
        ctx.registerInputObserver((b) => {
          seen.push(dec2.decode(b));
        });
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(rootIn(), { features: () => [probe] });
    await tick();

    const ta = document.querySelector(".term-input") as HTMLTextAreaElement;
    ta.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "q" }));

    expect(seen).toEqual(["Z"]);
  });

  it("tells observers nothing when the socket refused the bytes", async () => {
    const observed = vi.fn();
    const probe: TerminalFeature<void> = {
      name: "observer",
      setup(ctx) {
        ctx.registerInputObserver(observed);
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(rootIn(), { features: () => [probe] });
    await tick();
    sendBinary.mockReturnValue(false); // the connection is disposed

    const ta = document.querySelector(".term-input") as HTMLTextAreaElement;
    ta.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "q" }));

    expect(observed).not.toHaveBeenCalled();
    sendBinary.mockReturnValue(true);
  });

  it("stops calling an unregistered transform, leaving the earlier one in place", async () => {
    // The unsubscribe has to remove the RIGHT entry: a splice at a stale index
    // silently drops somebody else's transform, which is the failure mode an
    // index-guard mutation produces and a single-transform test cannot see.
    const probe: TerminalFeature<void> = {
      name: "two-transforms",
      setup(ctx) {
        ctx.registerInputTransform((i) =>
          i.kind === "text" ? { kind: "text", text: `<${i.text}` } : i,
        );
        const off = ctx.registerInputTransform((i) =>
          i.kind === "text" ? { kind: "text", text: `${i.text}>` } : i,
        );
        off();
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(rootIn(), { features: () => [probe] });
    await tick();

    const ta = document.querySelector(".term-input") as HTMLTextAreaElement;
    ta.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "q" }));

    expect(sentText()).toBe("<q");
  });

  it("stops calling an unregistered observer, leaving the earlier one in place", async () => {
    const seen: string[] = [];
    const dec2 = new TextDecoder();
    const probe: TerminalFeature<void> = {
      name: "two-observers",
      setup(ctx) {
        ctx.registerInputObserver((b) => {
          seen.push(`first:${dec2.decode(b)}`);
        });
        const off = ctx.registerInputObserver((b) => {
          seen.push(`second:${dec2.decode(b)}`);
        });
        off();
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(rootIn(), { features: () => [probe] });
    await tick();

    const ta = document.querySelector(".term-input") as HTMLTextAreaElement;
    ta.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "q" }));

    expect(seen).toEqual(["first:q"]);
  });

  it("stops calling an unregistered keydown interceptor, leaving the earlier one in place", async () => {
    const seen: string[] = [];
    const probe: TerminalFeature<void> = {
      name: "two-keydowns",
      setup(ctx) {
        ctx.registerKeydown(() => {
          seen.push("first");
          return false;
        });
        const off = ctx.registerKeydown(() => {
          seen.push("second");
          return false;
        });
        off();
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(rootIn(), { features: () => [probe] });
    await tick();

    const ta = document.querySelector(".term-input") as HTMLTextAreaElement;
    ta.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true }));

    expect(seen).toEqual(["first"]);
  });

  it("unregistering the FIRST of two leaves the second working", async () => {
    // The index-zero case. A guard that admits only positive indices leaves entry
    // 0 in the list forever, so the removed transform keeps running.
    const probe: TerminalFeature<void> = {
      name: "drop-the-first",
      setup(ctx) {
        const off = ctx.registerInputTransform((i) =>
          i.kind === "text" ? { kind: "text", text: `<${i.text}` } : i,
        );
        ctx.registerInputTransform((i) =>
          i.kind === "text" ? { kind: "text", text: `${i.text}>` } : i,
        );
        off();
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(rootIn(), { features: () => [probe] });
    await tick();

    const ta = document.querySelector(".term-input") as HTMLTextAreaElement;
    ta.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "q" }));

    expect(sentText()).toBe("q>");
  });

  it("unregistering the FIRST observer leaves the second hearing input", async () => {
    const seen: string[] = [];
    const dec2 = new TextDecoder();
    const probe: TerminalFeature<void> = {
      name: "drop-the-first-observer",
      setup(ctx) {
        const off = ctx.registerInputObserver((b) => {
          seen.push(`first:${dec2.decode(b)}`);
        });
        ctx.registerInputObserver((b) => {
          seen.push(`second:${dec2.decode(b)}`);
        });
        off();
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(rootIn(), { features: () => [probe] });
    await tick();

    const ta = document.querySelector(".term-input") as HTMLTextAreaElement;
    ta.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "q" }));

    expect(seen).toEqual(["second:q"]);
  });

  it("unregistering the FIRST keydown interceptor leaves the second in the chain", async () => {
    const seen: string[] = [];
    const probe: TerminalFeature<void> = {
      name: "drop-the-first-keydown",
      setup(ctx) {
        const off = ctx.registerKeydown(() => {
          seen.push("first");
          return false;
        });
        ctx.registerKeydown(() => {
          seen.push("second");
          return false;
        });
        off();
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(rootIn(), { features: () => [probe] });
    await tick();

    const ta = document.querySelector(".term-input") as HTMLTextAreaElement;
    ta.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true }));

    expect(seen).toEqual(["second"]);
  });

  it("tolerates a double unregister of an observer without silencing the survivor", async () => {
    const seen: string[] = [];
    const dec2 = new TextDecoder();
    const probe: TerminalFeature<void> = {
      name: "double-off-observer",
      setup(ctx) {
        ctx.registerInputObserver((b) => {
          seen.push(`first:${dec2.decode(b)}`);
        });
        const off = ctx.registerInputObserver((b) => {
          seen.push(`second:${dec2.decode(b)}`);
        });
        off();
        off();
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(rootIn(), { features: () => [probe] });
    await tick();

    const ta = document.querySelector(".term-input") as HTMLTextAreaElement;
    ta.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "q" }));

    expect(seen).toEqual(["first:q"]);
  });

  it("tolerates a double unregister of a keydown interceptor without dropping the survivor", async () => {
    const seen: string[] = [];
    const probe: TerminalFeature<void> = {
      name: "double-off-keydown",
      setup(ctx) {
        ctx.registerKeydown(() => {
          seen.push("first");
          return false;
        });
        const off = ctx.registerKeydown(() => {
          seen.push("second");
          return false;
        });
        off();
        off();
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(rootIn(), { features: () => [probe] });
    await tick();

    const ta = document.querySelector(".term-input") as HTMLTextAreaElement;
    ta.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true }));

    expect(seen).toEqual(["first"]);
  });

  it("tolerates a double unregister without disturbing the survivors", async () => {
    // The second call finds nothing, and `indexOf` reports -1 — which a splice
    // would read as "the last entry", removing an innocent transform.
    const probe: TerminalFeature<void> = {
      name: "double-off",
      setup(ctx) {
        const off = ctx.registerInputTransform((i) =>
          i.kind === "text" ? { kind: "text", text: `<${i.text}` } : i,
        );
        ctx.registerInputTransform((i) =>
          i.kind === "text" ? { kind: "text", text: `${i.text}>` } : i,
        );
        off();
        off();
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(rootIn(), { features: () => [probe] });
    await tick();

    const ta = document.querySelector(".term-input") as HTMLTextAreaElement;
    ta.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "q" }));

    expect(sentText()).toBe("q>");
  });
});

describe("a stale composition gate must not leak control bytes (desktop/iOS CJK)", () => {
  // The staleness read opens the input gate after COMPOSITION_IDLE_MS so a
  // stranded composition cannot kill typing. That must not let a keydown through
  // while the PLATFORM still considers a composition live: a CJK user who left a
  // candidate window open past the bound would otherwise have Enter put \r on
  // the wire before the composed phrase, executing a half-typed line.
  const ta = (): HTMLTextAreaElement =>
    document.querySelector(".term-input") as HTMLTextAreaElement;

  it("sends nothing for a keydown the event itself marks as composing", async () => {
    await mountTerminal(rootIn(), { features: () => [] });
    const el = ta();
    el.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, isComposing: true }),
    );
    expect(sendBinary).not.toHaveBeenCalled();
  });

  it("still sends an ordinary Enter, so the guard has not swallowed the terminal", async () => {
    await mountTerminal(rootIn(), { features: () => [] });
    const el = ta();
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 13 }));
    expect(sentText()).toBe("\r");
  });

  it("still sends CR for an Android Enter, which reports 229 with no composition", async () => {
    // Android reports keyCode 229 for nearly every soft-keyboard key, so an
    // UNGATED 229 guard swallowed ordinary Enter and the terminal then received
    // the textarea's own LF instead of CR; the guard is gated on an open
    // composition.
    await mountTerminal(rootIn(), { features: () => [] });
    const el = ta();
    el.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, isComposing: false }),
    );
    expect(sentText()).toBe("\r");
  });

  it("still sends DEL for an Android Backspace, which reports 229 with no composition", async () => {
    // Same regression, other control: with the guard ungated, held Backspace did
    // nothing at all, because the input listener's deletion branch deliberately
    // sends nothing on the premise that keydown already sent the byte.
    await mountTerminal(rootIn(), { features: () => [] });
    const el = ta();
    el.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Backspace", keyCode: 229, isComposing: false }),
    );
    expect(sentText()).toBe("\x7f");
  });

  it("swallows the 229 commit key only while a composition is open", async () => {
    // The gate itself: the same event is a real Enter with no composition (above)
    // and a composition commit with one. Chrome and Safari both report keyCode
    // 229 for that commit key and Safari reports isComposing false for it
    // (measured in quill PR #3445), which is why the second signal exists.
    await mountTerminal(rootIn(), { features: () => [] });
    const el = ta();
    el.dispatchEvent(new CompositionEvent("compositionstart"));
    el.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, isComposing: false }),
    );
    expect(sendBinary).not.toHaveBeenCalled();
  });

  /** A composition opened, then left with no event for longer than the idle
   *  bound, so the reconciling read treats it as stranded. */
  function strandComposition(el: HTMLTextAreaElement): void {
    el.dispatchEvent(new CompositionEvent("compositionstart"));
    vi.setSystemTime(Date.now() + 6000);
  }

  it("withholds the 229 commit key of a composition quiet past the idle bound", async () => {
    await mountTerminal(rootIn(), { features: () => [] });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const el = ta();
      strandComposition(el);
      el.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, isComposing: false }),
      );
      expect(sendBinary).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends any other key once a composition has been quiet past the idle bound", async () => {
    await mountTerminal(rootIn(), { features: () => [] });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const el = ta();
      strandComposition(el);
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", keyCode: 37 }));
      expect(sentText()).toBe("\x1b[D");
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends CR for an Android Enter once a quiet composition has been released", async () => {
    await mountTerminal(rootIn(), { features: () => [] });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const el = ta();
      strandComposition(el);
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", keyCode: 37 }));
      el.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, isComposing: false }),
      );
      expect(sentText()).toBe("\x1b[D\r");
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends CR for an Android Enter pressed after a composition committed", async () => {
    await mountTerminal(rootIn(), { features: () => [] });
    const el = ta();
    el.dispatchEvent(new CompositionEvent("compositionstart"));
    el.dispatchEvent(new CompositionEvent("compositionend"));
    await tick();
    el.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, isComposing: false }),
    );
    expect(sentText()).toBe("\r");
  });
});

describe("autocorrect: a retroactive rewrite is dropped, not applied", () => {
  // inputType insertReplacementText is the spec's name for text replaced by a
  // spellcheck / autocorrect / autofill suggestion. The bytes it corrects have
  // already reached the pty and a terminal cannot retract them, so the rewrite
  // is refused rather than duplicated. Reported on Android Chrome with SwiftKey,
  // which ignores autocorrect="off" by policy.
  const ta = (): HTMLTextAreaElement =>
    document.querySelector(".term-input") as HTMLTextAreaElement;

  it("sends nothing when a suggestion rewrites text already typed", async () => {
    await mountTerminal(rootIn(), { features: () => [] });
    const el = ta();
    el.value = `${el.value}hello`;
    el.dispatchEvent(
      new InputEvent("input", { inputType: "insertReplacementText", data: "hello" }),
    );
    expect(sendBinary).not.toHaveBeenCalled();
  });

  it("restores the placeholder so the next keystroke and held-Backspace still work", async () => {
    await mountTerminal(rootIn(), { features: () => [] });
    const el = ta();
    const placeholder = el.value;
    el.value = `${placeholder}hello`;
    el.dispatchEvent(new InputEvent("input", { inputType: "insertReplacementText" }));
    expect(el.value).toBe(placeholder);
  });

  it("still sends ordinary typing, which is a different inputType", async () => {
    // The guard must not widen: insertText is the user typing.
    await mountTerminal(rootIn(), { features: () => [] });
    const el = ta();
    el.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "ls" }));
    expect(sentText()).toBe("ls");
  });

  it("still sends a glide-typed word, which arrives as one insertText", async () => {
    // A length-based guard would have refused this; SwiftKey's flagship input
    // method delivers a whole word in one event and it is real user intent.
    await mountTerminal(rootIn(), { features: () => [] });
    const el = ta();
    el.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "kubectl" }));
    expect(sentText()).toBe("kubectl");
  });
});

describe("blur must not leave a composition holding the input gate", () => {
  const ta = (): HTMLTextAreaElement =>
    document.querySelector(".term-input") as HTMLTextAreaElement;

  it("clears composition state so focus returning can type again", async () => {
    await mountTerminal(rootIn(), { features: () => [] });
    const el = ta();
    el.dispatchEvent(new CompositionEvent("compositionstart"));
    // The gate is closed: a keystroke while composing sends nothing.
    el.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "q" }));
    expect(sentText()).toBe("");

    el.dispatchEvent(new FocusEvent("blur"));

    el.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "x" }));
    expect(sentText()).toBe("x");
  });
});

describe("the input event's value-recovery path (Android/IME, where ev.data is null)", () => {
  // The `input` event does not always carry what was typed: on Android's Gboard
  // and several IMEs `data` is null and the typed text is only visible as the
  // textarea's VALUE. The textarea is seeded with a placeholder so a backspace at
  // column 0 has something to delete, so recovery means telling "placeholder plus
  // new text" apart from "the field was replaced outright" — and sending the
  // placeholder to the pty would type garbage into the user's shell.
  const ta = (): HTMLTextAreaElement =>
    document.querySelector(".term-input") as HTMLTextAreaElement;
  const fireValueInput = (value: string): void => {
    const el = ta();
    el.value = value;
    el.dispatchEvent(new InputEvent("input", { inputType: "insertText" }));
  };

  it("sends only the text appended after the placeholder", async () => {
    await mountTerminal(rootIn(), { features: () => [] });
    const placeholder = ta().value;
    expect(placeholder.length).toBeGreaterThan(0);

    fireValueInput(`${placeholder}hi`);

    expect(sentText()).toBe("hi");
  });

  it("sends nothing when the value is the untouched placeholder", async () => {
    await mountTerminal(rootIn(), { features: () => [] });
    fireValueInput(ta().value);
    expect(sendBinary).not.toHaveBeenCalled();
  });

  it("sends nothing when the field was emptied", async () => {
    // A cleared field is a delete, not a keystroke: the placeholder is restored
    // and nothing goes on the wire.
    await mountTerminal(rootIn(), { features: () => [] });
    fireValueInput("");
    expect(sendBinary).not.toHaveBeenCalled();
  });

  it("sends the whole value when it does not start with the placeholder", async () => {
    // An IME that REPLACES the field rather than appending to it. The value is
    // entirely the user's text, so all of it goes.
    await mountTerminal(rootIn(), { features: () => [] });
    fireValueInput("replaced");
    expect(sentText()).toBe("replaced");
  });

  it("sends the whole value when the placeholder is a SUFFIX rather than a prefix", async () => {
    // Position matters: text before the placeholder is the user's, and treating it
    // as a placeholder-prefixed value would slice the user's own characters off.
    await mountTerminal(rootIn(), { features: () => [] });
    const placeholder = ta().value;

    fireValueInput(`ab${placeholder}`);

    // The placeholder is an NBSP and every send path normalizes NBSP to a space
    // (the iOS quirk), so the recovered text arrives as "ab ".
    expect(sentText()).toBe("ab ");
  });

  it("normalizes an iOS NBSP recovered from the value", async () => {
    await mountTerminal(rootIn(), { features: () => [] });
    const placeholder = ta().value;
    fireValueInput(`${placeholder}a\u00A0b`);
    expect(sentText()).toBe("a b");
  });

  it("restores the placeholder afterwards, so the next backspace still has a target", async () => {
    await mountTerminal(rootIn(), { features: () => [] });
    const placeholder = ta().value;
    fireValueInput(`${placeholder}hi`);
    expect(ta().value).toBe(placeholder);
  });

  it("sends nothing for a deletion, whatever is left in the field", async () => {
    // Backspace and its three siblings are the reason the placeholder exists: the
    // engine's key encoder already sent the control byte on keydown, so the
    // resulting `input` event must send nothing at all. The residual value is what
    // makes this observable — an EMPTY field takes the same path either way, so a
    // test that clears the field proves nothing about the guard. A field still
    // holding text is the case where dropping the guard sends it a second time.
    for (const inputType of [
      "deleteContentBackward",
      "deleteContentForward",
      "deleteWordBackward",
      "deleteWordForward",
    ]) {
      sendBinary.mockClear();
      destroyMounted();
      document.body.replaceChildren();
      await mountTerminal(rootIn(), { features: () => [] });
      const el = ta();
      const placeholder = el.value;
      el.value = `${placeholder}ab`;

      el.dispatchEvent(new InputEvent("input", { inputType }));

      expect(sendBinary, `${inputType} must send nothing`).not.toHaveBeenCalled();
      expect(el.value, `${inputType} must restore the placeholder`).toBe(placeholder);
    }
  });

  it("prefers ev.data over the value when both are present", async () => {
    // The value still holds the placeholder at this point; taking the data path is
    // what keeps the placeholder out of the wire on the common browsers.
    await mountTerminal(rootIn(), { features: () => [] });
    const el = ta();
    el.value = `${el.value}ignored`;

    el.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "d" }));

    expect(sentText()).toBe("d");
  });

  it("falls back to the value when ev.data is an empty string", async () => {
    // An empty `data` is not "nothing typed": Gboard reports it while putting the
    // text in the value, so an empty-string check that admitted it would send
    // nothing at all.
    await mountTerminal(rootIn(), { features: () => [] });
    const el = ta();
    const placeholder = el.value;
    el.value = `${placeholder}gb`;

    el.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "" }));

    expect(sentText()).toBe("gb");
  });
});

describe("the keydown chain on the focused textarea", () => {
  const ta = (): HTMLTextAreaElement =>
    document.querySelector(".term-input") as HTMLTextAreaElement;
  const key = (init: KeyboardEventInit & { key: string }): KeyboardEvent => {
    const ev = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    ta().dispatchEvent(ev);
    return ev;
  };

  it("stops at the first feature that claims the key", async () => {
    // Ordering is the contract: clipboard's Ctrl+Shift+C must beat the encoder,
    // which would otherwise send an interrupt.
    const seen: string[] = [];
    const probe: TerminalFeature<void> = {
      name: "claimer",
      setup(ctx) {
        ctx.registerKeydown((ev) => {
          seen.push(`first:${ev.key}`);
          return true;
        });
        ctx.registerKeydown((ev) => {
          seen.push(`second:${ev.key}`);
          return false;
        });
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(rootIn(), { features: () => [probe] });
    await tick();

    key({ key: "c", ctrlKey: true, shiftKey: true });

    expect(seen).toEqual(["first:c"]);
    expect(sendBinary).not.toHaveBeenCalled();
  });

  it("falls through to the encoder when no feature claims the key", async () => {
    const probe: TerminalFeature<void> = {
      name: "declines",
      setup(ctx) {
        ctx.registerKeydown(() => false);
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(rootIn(), { features: () => [probe] });
    await tick();

    key({ key: "c", ctrlKey: true });

    // Ctrl+C is SIGINT: the encoder maps it, so the chain must reach it.
    expect(sentText()).toBe("\x03");
  });

  it("pages up through the engine on Shift+PageUp instead of sending it to the pty", async () => {
    // Scrollback paging is a CLIENT gesture: the pty has no scrollback to page,
    // so the bytes must not go on the wire and the browser's own PageUp must not
    // also fire.
    await mountTerminal(rootIn(), { features: () => [] });

    const ev = key({ key: "PageUp", shiftKey: true });

    expect(fake.scroll.scrollByPage.mock.calls).toEqual([[-1]]);
    expect(ev.defaultPrevented).toBe(true);
    expect(sendBinary).not.toHaveBeenCalled();
  });

  it("pages down through the engine on Shift+PageDown", async () => {
    await mountTerminal(rootIn(), { features: () => [] });

    const ev = key({ key: "PageDown", shiftKey: true });

    expect(fake.scroll.scrollByPage.mock.calls).toEqual([[1]]);
    expect(ev.defaultPrevented).toBe(true);
    expect(sendBinary).not.toHaveBeenCalled();
  });

  it("cancels a key it sends, so the browser cannot also act on it", async () => {
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    const ev = key({ key: "c", ctrlKey: true });
    expect(ev.defaultPrevented).toBe(true);
  });

  it("leaves a printable key to the input event, uncancelled", async () => {
    // The encoder defers a plain character on purpose: cancelling here would kill
    // IME and dead-key composition, which only produce text through `input`.
    await mountTerminal(rootIn(), { features: () => [] });
    const ev = key({ key: "a" });
    expect(ev.defaultPrevented).toBe(false);
    expect(sendBinary).not.toHaveBeenCalled();
  });
});

describe("tap-to-focus on touch (the gesture boundary with native selection)", () => {
  // A touch that opens the soft keyboard has to be a genuine tap. Everything else
  // belongs to the platform: a drag is a scroll or a selection-extend, a hold is a
  // long-press that native text selection and the context menu split between them.
  // The thresholds live in gesture.ts because the contextMenu feature classifies
  // the other side of the same boundary from them.
  function tapSequence(
    root: HTMLElement,
    opts: {
      from?: [number, number];
      to?: [number, number];
      heldMs?: number;
      pointerType?: string;
      target?: Element;
    } = {},
  ): void {
    const term = root.querySelector<HTMLElement>(".term");
    if (!term) {
      throw new Error("no .term");
    }
    const [x0, y0] = opts.from ?? [100, 100];
    const [x1, y1] = opts.to ?? [x0, y0];
    const pointerType = opts.pointerType ?? "touch";
    const down = new PointerEvent("pointerdown", {
      bubbles: true,
      pointerType,
      clientX: x0,
      clientY: y0,
    });
    Object.defineProperty(down, "timeStamp", { value: 1000, configurable: true });
    term.dispatchEvent(down);
    const up = new PointerEvent("pointerup", {
      bubbles: true,
      pointerType,
      clientX: x1,
      clientY: y1,
    });
    Object.defineProperty(up, "timeStamp", {
      value: 1000 + (opts.heldMs ?? 40),
      configurable: true,
    });
    Object.defineProperty(up, "target", { value: opts.target ?? term, configurable: true });
    (opts.target ?? term).dispatchEvent(up);
  }
  const focused = (root: HTMLElement): boolean =>
    document.activeElement === root.querySelector(".term-input");
  const blurTerminal = (root: HTMLElement): void => {
    (root.querySelector(".term-input") as HTMLTextAreaElement).blur();
  };

  it("focuses the input on a clean tap, which is what opens the soft keyboard", async () => {
    stubMedia({});
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    blurTerminal(root);

    tapSequence(root);

    expect(focused(root)).toBe(true);
  });

  it("bows out of a drag, which is a scroll or a selection-extend", async () => {
    stubMedia({});
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    blurTerminal(root);

    tapSequence(root, { from: [100, 100], to: [140, 100] });

    expect(focused(root)).toBe(false);
  });

  it("bows out of vertical movement too, not just horizontal", async () => {
    stubMedia({});
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    blurTerminal(root);

    tapSequence(root, { from: [100, 100], to: [100, 60] });

    expect(focused(root)).toBe(false);
  });

  it("counts the movement ceiling itself as still a tap", async () => {
    // At the threshold, not past it: the contextMenu feature classifies the other
    // side of this same boundary, so an off-by-one here opens a gap or an overlap.
    stubMedia({});
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    blurTerminal(root);

    tapSequence(root, { from: [100, 100], to: [110, 110] });

    expect(focused(root)).toBe(true);
  });

  it("bows out one pixel past the movement ceiling", async () => {
    stubMedia({});
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    blurTerminal(root);

    tapSequence(root, { from: [100, 100], to: [111, 100] });

    expect(focused(root)).toBe(false);
  });

  it("measures movement as a distance, so a leftward drag counts too", async () => {
    stubMedia({});
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    blurTerminal(root);

    tapSequence(root, { from: [100, 100], to: [40, 100] });

    expect(focused(root)).toBe(false);
  });

  it("bows out of a long-press, which belongs to native word-select", async () => {
    stubMedia({});
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    blurTerminal(root);

    tapSequence(root, { heldMs: 900 });

    expect(focused(root)).toBe(false);
  });

  it("counts the duration ceiling itself as still a tap", async () => {
    stubMedia({});
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    blurTerminal(root);

    tapSequence(root, { heldMs: 500 });

    expect(focused(root)).toBe(true);
  });

  it("bows out one millisecond past the duration ceiling", async () => {
    stubMedia({});
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    blurTerminal(root);

    tapSequence(root, { heldMs: 501 });

    expect(focused(root)).toBe(false);
  });

  it("leaves a tap on a link to the platform", async () => {
    // Neither this handler nor the context menu claims a link press: the OS's own
    // affordances (preview on hold, activate on tap) win.
    stubMedia({});
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    const output = root.querySelector(".term-output");
    const link = document.createElement("a");
    link.className = "term-link";
    link.href = "https://example.com/";
    output?.appendChild(link);
    blurTerminal(root);

    tapSequence(root, { target: link });

    expect(focused(root)).toBe(false);
  });

  it("ignores a mouse pointerup entirely: this handler is touch-only", async () => {
    // The click handler owns the mouse, and it applies the selection policy that
    // this one must not.
    stubMedia({});
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    blurTerminal(root);

    tapSequence(root, { pointerType: "mouse" });

    expect(focused(root)).toBe(false);
  });

  it("clears a selection on a clean tap WITHOUT popping the keyboard", async () => {
    // The deselect tap. iOS otherwise leaves the selection stuck, because the
    // synthetic mousedown the kernel cancels to preserve the keyboard also
    // suppresses the platform's own tap-to-deselect. Focusing here as well would
    // pop the keyboard right after a copy.
    stubMedia({});
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    const output = root.querySelector(".term-output");
    const text = document.createTextNode("selected output");
    output?.appendChild(text);
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 8);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    blurTerminal(root);

    tapSequence(root);

    expect(window.getSelection()?.isCollapsed).toBe(true);
    expect(focused(root)).toBe(false);
  });

  it("leaves a tap over a selection to the platform once a hardware keyboard is seen", async () => {
    stubMedia({ "(pointer: coarse)": true });
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    latchHardwareKeyboard(root);
    const output = root.querySelector(".term-output");
    const text = document.createTextNode("selected output");
    output?.appendChild(text);
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 8);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    blurTerminal(root);

    tapSequence(root);

    expect(window.getSelection()?.isCollapsed).toBe(false);
    expect(focused(root)).toBe(false);
  });

  it("does not focus on a clean tap once a hardware keyboard is seen", async () => {
    stubMedia({ "(pointer: coarse)": true });
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    latchHardwareKeyboard(root);
    blurTerminal(root);

    tapSequence(root);

    expect(focused(root)).toBe(false);
  });

  it("lets go of focus at a touch press on a fine-pointer device once a hardware keyboard is seen", async () => {
    // A fine primary pointer leaves only a MOUSE press to the browser's own
    // mousedown; a touch press has no mousedown until it ends.
    stubMedia({ "(pointer: fine)": true, "(any-pointer: fine)": true });
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    latchHardwareKeyboard(root);
    const output = root.querySelector(".term-output");

    output?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));

    expect(focused(root)).toBe(false);
  });

  it("cancels the synthetic mousedown after a bare-touch tap, which is what keeps the keyboard up", async () => {
    // iOS synthesises a mousedown after a touch tap, and letting it through blurs
    // and refocuses the textarea — which closes and reopens the soft keyboard. The
    // xterm.js focus-preservation pattern, scoped to touch.
    stubMedia({});
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    const term = root.querySelector(".term");
    term?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));

    const ev = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
    term?.dispatchEvent(ev);

    expect(ev.defaultPrevented).toBe(true);
  });

  it("lets that mousedown through once a hardware keyboard is seen", async () => {
    stubMedia({ "(pointer: coarse)": true });
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    latchHardwareKeyboard(root);
    const term = root.querySelector(".term");
    term?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));

    const ev = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
    term?.dispatchEvent(ev);

    expect(ev.defaultPrevented).toBe(false);
  });

  it("still cancels it for a Pencil user typing on the on-screen keyboard", async () => {
    stubMedia({ "(any-pointer: fine)": true, "(pointer: coarse)": true });
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    const term = root.querySelector(".term");
    term?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));

    const ev = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
    term?.dispatchEvent(ev);

    expect(ev.defaultPrevented).toBe(true);
  });
});

describe("clicking the terminal", () => {
  const clickOn = (el: Element): MouseEvent => {
    const ev = new MouseEvent("click", { bubbles: true, cancelable: true });
    el.dispatchEvent(ev);
    return ev;
  };
  const focused = (root: HTMLElement): boolean =>
    document.activeElement === root.querySelector(".term-input");
  const blurTerminal = (root: HTMLElement): void => {
    (root.querySelector(".term-input") as HTMLTextAreaElement).blur();
  };

  it("opens a linkified URL in a new tab, severed from this page", async () => {
    // noopener is the security property: without it the opened page gets a live
    // `window.opener` handle to the terminal, and the terminal is a shell.
    stubMedia({});
    const opened = vi.spyOn(window, "open").mockReturnValue(null);
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    const link = document.createElement("a");
    link.className = "term-link";
    link.href = "https://example.com/path";
    root.querySelector(".term-output")?.appendChild(link);

    const ev = clickOn(link);

    expect(opened).toHaveBeenCalledWith(
      "https://example.com/path",
      "_blank",
      "noopener,noreferrer",
    );
    // Cancelled, so the browser does not ALSO navigate this page to the href.
    expect(ev.defaultPrevented).toBe(true);
    opened.mockRestore();
  });

  it("focuses the terminal on an ordinary click", async () => {
    stubMedia({});
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    blurTerminal(root);

    const output = root.querySelector(".term-output");
    if (!output) {
      throw new Error("no .term-output");
    }
    clickOn(output);

    expect(focused(root)).toBe(true);
  });

  it("declines while text is selected, so a click does not destroy the selection", async () => {
    stubMedia({});
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    const output = root.querySelector(".term-output");
    if (!output) {
      throw new Error("no .term-output");
    }
    const text = document.createTextNode("selected output");
    output.appendChild(text);
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 8);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    blurTerminal(root);

    clickOn(output);

    expect(focused(root)).toBe(false);
    expect(window.getSelection()?.isCollapsed).toBe(false);
  });

  it("declines the synthetic click after a bare-touch tap, which pointerup already handled", async () => {
    // On bare touch the pointerup handler owns the gesture; letting the synthetic
    // click focus as well would pop the keyboard on a deselect tap.
    stubMedia({});
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    const output = root.querySelector(".term-output");
    if (!output) {
      throw new Error("no .term-output");
    }
    root
      .querySelector(".term")
      ?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
    blurTerminal(root);

    clickOn(output);

    expect(focused(root)).toBe(false);
  });

  it("declines the synthetic click after a touch tap once a hardware keyboard is seen", async () => {
    stubMedia({
      "(pointer: coarse)": true,
      "(any-pointer: fine)": true,
      "(any-hover: hover)": true,
    });
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    latchHardwareKeyboard(root);
    const output = root.querySelector(".term-output");
    if (!output) {
      throw new Error("no .term-output");
    }
    root
      .querySelector(".term")
      ?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
    blurTerminal(root);

    clickOn(output);

    expect(focused(root)).toBe(false);
  });

  it("declines an iPad trackpad click once a hardware keyboard is seen", async () => {
    stubMedia({
      "(pointer: coarse)": true,
      "(any-pointer: fine)": true,
      "(any-hover: hover)": true,
    });
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    latchHardwareKeyboard(root);
    const output = root.querySelector(".term-output");
    if (!output) {
      throw new Error("no .term-output");
    }
    output.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
    blurTerminal(root);

    clickOn(output);

    expect(focused(root)).toBe(false);
  });

  it("keeps click-to-focus for a desktop mouse with a keyboard seen", async () => {
    stubMedia({ "(pointer: fine)": true, "(any-pointer: fine)": true });
    const root = rootIn();
    await mountTerminal(root, { features: () => [] });
    latchHardwareKeyboard(root);
    const output = root.querySelector(".term-output");
    if (!output) {
      throw new Error("no .term-output");
    }
    output.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
    blurTerminal(root);

    clickOn(output);

    expect(focused(root)).toBe(true);
  });
});

describe("the keyboard inset is suppressed for a keyboard or a trackpad, never a Pencil", () => {
  it("publishes the on-screen keyboard's inset for a Pencil user", async () => {
    stubMedia({ "(any-pointer: fine)": true, "(pointer: coarse)": true });
    const kb = softKeyboard();
    try {
      const root = rootIn();
      await mountTerminal(root, { features: () => [] });
      root.querySelector<HTMLTextAreaElement>(".term-input")?.focus();

      kb.open(300);

      expect(root.style.getPropertyValue("--kb-inset")).toBe("300px");
    } finally {
      kb.restore();
    }
  });

  it("ignores the shortcut bar's inset once a hardware keyboard is seen", async () => {
    stubMedia({ "(pointer: coarse)": true });
    const kb = softKeyboard();
    try {
      const root = rootIn();
      await mountTerminal(root, { features: () => [] });
      latchHardwareKeyboard(root);

      kb.open(60);

      expect(root.style.getPropertyValue("--kb-inset")).toBe("0px");
    } finally {
      kb.restore();
    }
  });

  it("honours a docked on-screen keyboard that shows after a hardware key", async () => {
    stubMedia({ "(pointer: coarse)": true });
    const kb = softKeyboard();
    try {
      const root = rootIn();
      await mountTerminal(root, { features: () => [] });
      latchHardwareKeyboard(root);

      kb.open(300);

      expect(root.style.getPropertyValue("--kb-inset")).toBe("300px");
    } finally {
      kb.restore();
    }
  });

  it("ignores a keyboard-sized inset on an iPad with a trackpad, before any key", async () => {
    stubMedia({
      "(pointer: coarse)": true,
      "(any-pointer: fine)": true,
      "(any-hover: hover)": true,
    });
    const kb = softKeyboard();
    try {
      const root = rootIn();
      await mountTerminal(root, { features: () => [] });
      root.querySelector<HTMLTextAreaElement>(".term-input")?.focus();

      kb.open(300);

      expect(root.style.getPropertyValue("--kb-inset")).toBe("0px");
    } finally {
      kb.restore();
    }
  });

  it("keeps the latch and the suppression through that inset once a key is seen", async () => {
    stubMedia({
      "(pointer: coarse)": true,
      "(any-pointer: fine)": true,
      "(any-hover: hover)": true,
    });
    const kb = softKeyboard();
    try {
      const root = rootIn();
      await mountTerminal(root, { features: () => [] });
      latchHardwareKeyboard(root);

      kb.open(300);

      expect(root.style.getPropertyValue("--kb-inset")).toBe("0px");
      const output = root.querySelector(".term-output");
      if (!output) {
        throw new Error("no .term-output");
      }
      output.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }),
      );
      expect(document.activeElement).not.toBe(root.querySelector(".term-input"));
    } finally {
      kb.restore();
    }
  });
});

describe("browse-cache TTL boundaries and the visible/hidden asymmetry", () => {
  const TTL_MS = 5 * 60_000;

  afterEach(() => {
    vi.useRealTimers();
  });

  /** A terminal with one background store, under FAKE timers.
   *
   *  The timers have to be installed before createTerminal, because the sweep is a
   *  window.setInterval registered during the build: install them afterwards and
   *  advanceTimersByTime never fires it, so every "does not drop" assertion in this
   *  suite would pass without the sweep running at all. */
  async function withBackgroundStore(): Promise<Engine.LineStore> {
    vi.useFakeTimers();
    let captured: TerminalContext | undefined;
    const grabber: TerminalFeature<void> = {
      name: "store-grabber",
      setup(ctx) {
        captured = ctx;
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(rootIn(), { features: () => [grabber] });
    await vi.advanceTimersByTimeAsync(0);
    const store = captured?.newLineStore("session-bg");
    if (store === undefined) {
      throw new Error("the feature never ran");
    }
    return store;
  }

  it("leaves an EMPTY bound cache alone, however long ago it was read", async () => {
    // Nothing to evict. Calling into the store anyway is not free — the drop
    // schedules a reconcile — and it would run on every sweep for the life of the
    // page on a terminal that never paged any history in.
    vi.useFakeTimers();
    await mountTerminal(rootIn(), { features: () => [] });
    browseCacheSize.mockReturnValue(0);
    lastBrowseActivityMs.mockReturnValue(Date.now() - 60 * 60_000);

    vi.advanceTimersByTime(61_000);

    expect(dropBrowseCache).not.toHaveBeenCalled();
  });

  it("drops at exactly the TTL, not one tick later", async () => {
    vi.useFakeTimers();
    await mountTerminal(rootIn(), { features: () => [] });
    browseCacheSize.mockReturnValue(1200);
    lastBrowseActivityMs.mockReturnValue(Date.now() + 60_000 - TTL_MS);

    // The sweep runs 60s from now, at which point the cache has been idle for
    // exactly TTL_MS.
    vi.advanceTimersByTime(60_000);

    expect(dropBrowseCache).toHaveBeenCalledTimes(1);
  });

  it("holds one millisecond short of the TTL", async () => {
    vi.useFakeTimers();
    await mountTerminal(rootIn(), { features: () => [] });
    browseCacheSize.mockReturnValue(1200);
    lastBrowseActivityMs.mockReturnValue(Date.now() + 60_000 - TTL_MS + 1);

    vi.advanceTimersByTime(60_000);

    expect(dropBrowseCache).not.toHaveBeenCalled();
  });

  it("drops UNCONDITIONALLY on a hidden page, where there is no reader to protect", async () => {
    // The visible-page drop is conditional inside the store, because a reader
    // parked on cached rows is idle while looking straight at them. A hidden page
    // has no reader, so the same call must not exempt anything.
    vi.useFakeTimers();
    const visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("hidden" as Document["visibilityState"]);
    await mountTerminal(rootIn(), { features: () => [] });
    browseCacheSize.mockReturnValue(1200);
    lastBrowseActivityMs.mockReturnValue(Date.now() - TTL_MS - 1);

    vi.advanceTimersByTime(61_000);

    expect(dropBrowseCache).toHaveBeenCalledWith(false);
    visibility.mockRestore();
  });

  it("leaves an empty BACKGROUND cache alone", async () => {
    const background = await withBackgroundStore();
    const bgDrop = vi.spyOn(background, "dropBrowseCache");
    vi.spyOn(background, "browseCacheSize").mockReturnValue(0);
    vi.spyOn(background, "lastBrowseActivityMs").mockReturnValue(Date.now() - 60 * 60_000);
    browseCacheSize.mockReturnValue(0);

    vi.advanceTimersByTime(61_000);

    expect(bgDrop).not.toHaveBeenCalled();
  });

  it("leaves a recently-read BACKGROUND cache alone", async () => {
    // A background tab still has a reader who may come back to exactly these rows,
    // so inactivity is the test there too — not merely "is not the bound store".
    const background = await withBackgroundStore();
    const bgDrop = vi.spyOn(background, "dropBrowseCache");
    vi.spyOn(background, "browseCacheSize").mockReturnValue(900);
    vi.spyOn(background, "lastBrowseActivityMs").mockReturnValue(Date.now());
    browseCacheSize.mockReturnValue(0);

    vi.advanceTimersByTime(61_000);

    expect(bgDrop).not.toHaveBeenCalled();
  });

  it("drops a background cache at exactly the TTL", async () => {
    const background = await withBackgroundStore();
    const bgDrop = vi.spyOn(background, "dropBrowseCache");
    vi.spyOn(background, "browseCacheSize").mockReturnValue(900);
    vi.spyOn(background, "lastBrowseActivityMs").mockReturnValue(Date.now() + 60_000 - TTL_MS);
    browseCacheSize.mockReturnValue(0);

    vi.advanceTimersByTime(60_000);

    expect(bgDrop).toHaveBeenCalledWith(-1, false);
  });

  it("holds a background cache one millisecond short of the TTL", async () => {
    const background = await withBackgroundStore();
    const bgDrop = vi.spyOn(background, "dropBrowseCache");
    vi.spyOn(background, "browseCacheSize").mockReturnValue(900);
    vi.spyOn(background, "lastBrowseActivityMs").mockReturnValue(Date.now() + 60_000 - TTL_MS + 1);
    browseCacheSize.mockReturnValue(0);

    vi.advanceTimersByTime(60_000);

    expect(bgDrop).not.toHaveBeenCalled();
  });

  it("sweeps the BOUND store through the renderer, never directly", async () => {
    // The bound store is the one with a reader, so its drop is conditional and has
    // to go through the layer that knows where that reader is. Reaching it directly
    // from the store list would apply the no-reader rule to the visible tab and
    // delete the rows somebody is looking at.
    const background = await withBackgroundStore();
    const bgDrop = vi.spyOn(background, "dropBrowseCache");
    vi.spyOn(background, "browseCacheSize").mockReturnValue(900);
    vi.spyOn(background, "lastBrowseActivityMs").mockReturnValue(Date.now() - TTL_MS - 1);
    boundStore.mockReturnValue(background); // this store IS the visible tab's
    browseCacheSize.mockReturnValue(1200);
    lastBrowseActivityMs.mockReturnValue(Date.now() - TTL_MS - 1);

    vi.advanceTimersByTime(61_000);

    expect(dropBrowseCache).toHaveBeenCalledWith(true);
    expect(bgDrop).not.toHaveBeenCalled();
  });
});

describe("the loading overlay cannot be resurrected once it is down", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("ignores a second dismissal, so no late failure re-fades a lowered overlay", async () => {
    // Two independent paths lower the overlay and they can both run: a session owner
    // that resolves nothing lowers it so its retry chrome is visible, and any later
    // close lowers it again on its way through markReady. Without the one-shot the
    // second one re-arms the fade and the removal timer on an element the consumer
    // may have taken back, which is a spinner reappearing over a working page.
    const loading = document.createElement("div");
    document.body.appendChild(loading);
    const owner: TerminalFeature = {
      name: "session-owner",
      sessionOwner: { resolveInitialSession: () => Promise.resolve(null) },
      setup() {
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(rootIn(), { features: () => [owner], loading });
    await tick();
    await tick();
    expect(loading.classList.contains("fade")).toBe(true);
    loading.dispatchEvent(new Event("transitionend"));
    expect(loading.isConnected).toBe(false);
    document.body.appendChild(loading); // the consumer re-attached its own element

    const cbs = fake.callbacks();
    cbs.onProcessExit?.({ code: 4001, reason: "" }); // a second path that would lower the overlay
    loading.dispatchEvent(new Event("transitionend"));

    expect(loading.isConnected).toBe(true);
  });

  it("destroy() before the first frame stops the overlay's status writes and leaves the overlay to the consumer", async () => {
    // The status controller's rotation would otherwise keep writing into an
    // element the consumer owns, for as long as the page lives.
    vi.useFakeTimers();
    const loading = document.createElement("div");
    document.body.appendChild(loading);
    const term = await mountTerminal(rootIn(), { features: () => [], loading });
    await vi.advanceTimersByTimeAsync(0);
    expect(loading.querySelector(".wt-loading-text")).not.toBeNull();

    term.destroy();
    await vi.advanceTimersByTimeAsync(90_000);

    expect(loading.querySelector(".wt-loading-text")).toBeNull();
    expect(loading.childElementCount).toBe(0);
    expect(loading.classList.contains("fade")).toBe(false);
    expect(loading.isConnected).toBe(true);
  });
});

describe("the recovery surface's accessibility wiring", () => {
  // The one implementation of "Terminal failed to start", shared by the
  // synchronous and asynchronous startup phases. It is a dialog, so it has to name
  // and describe itself, and focus has to land on the only action available.

  async function fatalRoot(): Promise<HTMLElement> {
    const root = rootIn();
    const thrower: TerminalFeature = {
      name: "thrower",
      setup() {
        throw new Error("setup blew up");
      },
    };
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await mountTerminal(root, { features: () => [thrower] });
    logged.mockRestore();
    return root;
  }

  it("labels and describes the dialog from its own title and message", async () => {
    const root = await fatalRoot();
    await tick();
    const surface = root.querySelector<HTMLElement>(".wt-fatal");
    if (!surface) {
      throw new Error("no recovery surface");
    }
    const labelId = surface.getAttribute("aria-labelledby");
    const describedId = surface.getAttribute("aria-describedby");

    // Not merely present: the ids have to RESOLVE, or a screen reader announces an
    // unnamed dialog.
    expect(labelId).not.toBeNull();
    expect(describedId).not.toBeNull();
    expect(surface.querySelector(`#${String(labelId)}`)?.textContent).toBe(
      STARTUP_FAILURE_COPY.title,
    );
    expect(surface.querySelector(`#${String(describedId)}`)?.textContent).toBe(
      STARTUP_FAILURE_COPY.message,
    );
  });

  it("moves focus to the reload button, because the terminal input it left is gone", async () => {
    const root = await fatalRoot();
    await tick();
    const button = root.querySelector<HTMLButtonElement>(".wt-fatal-reload");
    expect(button).not.toBeNull();
    expect(document.activeElement).toBe(button);
  });
});

describe("the consumer's loading overlay is always removed, not merely faded", () => {
  // The fade is a transition, and `transitionend` is not guaranteed to fire — a
  // display:none ancestor, a reduced-motion setting, or a browser that drops the
  // event leaves the overlay sitting on top of a working terminal forever. The
  // timeout is the guarantee, and it is the one that actually runs under a test.

  it("removes the overlay from the document after the fade window", async () => {
    vi.useFakeTimers();
    try {
      const loading = document.createElement("div");
      document.body.appendChild(loading);
      await mountTerminal(rootIn(), { features: () => [], loading });
      await vi.advanceTimersByTimeAsync(0);
      const cbs = fake.callbacks();
      cbs.onProcessExit?.({ code: 4001, reason: "" }); // any path that lowers the overlay
      expect(loading.classList.contains("fade")).toBe(true);
      expect(loading.isConnected).toBe(true);

      await vi.advanceTimersByTimeAsync(1500);

      expect(loading.isConnected).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("removes it on transitionend without waiting for the timeout", async () => {
    vi.useFakeTimers();
    try {
      const loading = document.createElement("div");
      document.body.appendChild(loading);
      await mountTerminal(rootIn(), { features: () => [], loading });
      await vi.advanceTimersByTimeAsync(0);
      const cbs = fake.callbacks();
      cbs.onProcessExit?.({ code: 4001, reason: "" });

      loading.dispatchEvent(new Event("transitionend"));

      expect(loading.isConnected).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lowers the overlay only once, so a second close cannot restart the fade", async () => {
    const loading = document.createElement("div");
    document.body.appendChild(loading);
    await mountTerminal(rootIn(), { features: () => [], loading });
    await tick();
    const cbs = fake.callbacks();
    cbs.onProcessExit?.({ code: 4001, reason: "" });
    loading.dispatchEvent(new Event("transitionend"));
    expect(loading.isConnected).toBe(false);
    document.body.appendChild(loading); // a consumer re-attached it

    cbs.onWireIncompatible?.({
      source: "server-close",
      clientVersion: 4,
      minimumServerVersion: 3,
      reason: "upgrade required",
    });
    loading.dispatchEvent(new Event("transitionend"));

    // Still attached: the second dismissal was a no-op, so no listener and no
    // timer were armed to remove it again.
    expect(loading.isConnected).toBe(true);
  });
});

describe("ctx.loadingReason (progressive status on the consumer's overlay)", () => {
  it("writes the reason into the overlay's status element", async () => {
    const loading = document.createElement("div");
    document.body.appendChild(loading);
    let captured: TerminalContext | undefined;
    const probe: TerminalFeature<void> = {
      name: "status-probe",
      setup(ctx) {
        captured = ctx;
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(rootIn(), { features: () => [probe], loading });
    await tick();

    expect(captured?.loadingReason("Waiting for the session list")).toBe(true);

    // The status lines are built by the kernel's own overlay attachment, so a
    // consumer supplies a bare overlay element and gets both the visible and the
    // announced line.
    expect(loading.querySelector(".wt-loading-text")?.textContent).toBe(
      "Waiting for the session list",
    );
    expect(loading.querySelector(".wt-loading-live")?.textContent).toBe(
      "Waiting for the session list",
    );
  });

  it("is inert once the overlay has been lowered, so a late retry cannot resurrect it", async () => {
    const loading = document.createElement("div");
    document.body.appendChild(loading);
    let captured: TerminalContext | undefined;
    const probe: TerminalFeature<void> = {
      name: "status-probe",
      setup(ctx) {
        captured = ctx;
        return { teardown: () => undefined };
      },
    };
    await mountTerminal(rootIn(), { features: () => [probe], loading });
    await tick();
    captured?.loadingReason("Waiting for the session list");
    const cbs = fake.callbacks();
    cbs.onProcessExit?.({ code: 4001, reason: "" }); // lowers the overlay, which stops the status

    expect(captured?.loadingReason("too late")).toBe(false);

    // stop() detaches both lines, so a late reason has nowhere to land and cannot
    // put text back over a terminal that is already usable.
    expect(loading.querySelector(".wt-loading-text")).toBeNull();
    expect(loading.querySelector(".wt-loading-live")).toBeNull();
  });
});

describe("the switch path (ctx.notifySwitch and the kernel's owned first connect)", () => {
  async function withSwitchProbe(): Promise<{
    term: TerminalHandle;
    ctx: () => TerminalContext;
    detached: () => number;
    switched: () => { id: string }[];
    busSwitches: () => { id: string }[];
  }> {
    let captured: TerminalContext | undefined;
    let detaches = 0;
    const switches: { id: string }[] = [];
    const busSwitches: { id: string }[] = [];
    const probe: TerminalFeature<void> = {
      name: "switch-probe",
      setup(ctx) {
        captured = ctx;
        ctx.on("session:switch", (s) => {
          busSwitches.push(s);
        });
        return {
          teardown: () => undefined,
          onDetach: () => {
            detaches += 1;
          },
          onSwitch: (s) => {
            switches.push(s);
          },
        };
      },
    };
    const term = await mountTerminal(rootIn(), { features: () => [probe] });
    return {
      term,
      ctx: () => {
        if (captured === undefined) {
          throw new Error("the probe feature never ran");
        }
        return captured;
      },
      detached: () => detaches,
      switched: () => switches,
      busSwitches: () => busSwitches,
    };
  }

  it("detaches, re-points the socket, attaches, and announces — in that order", async () => {
    const probe = await withSwitchProbe();
    await tick();

    probe.ctx().notifySwitch({ id: "s2" });

    expect(probe.detached()).toBe(1);
    expect(setSession).toHaveBeenCalledWith("s2");
    expect(probe.switched()).toEqual([{ id: "s2" }]);
    // The bus event is for pure observers, on top of the instance callback.
    expect(probe.busSwitches()).toEqual([{ id: "s2" }]);
  });

  it("clears the textarea across a switch, so half-typed text reaches neither session", async () => {
    const probe = await withSwitchProbe();
    await tick();
    const ta = document.querySelector(".term-input") as HTMLTextAreaElement;
    const placeholder = ta.value;
    ta.value = `${placeholder}half-typed`;

    probe.ctx().notifySwitch({ id: "s2" });

    expect(ta.value).toBe(placeholder);
    expect(sendBinary).not.toHaveBeenCalled();
  });

  it("reports the new session as the active one", async () => {
    const probe = await withSwitchProbe();
    await tick();
    expect(probe.ctx().session.id).toBeNull();

    probe.ctx().notifySwitch({ id: "s2" });

    expect(probe.ctx().session.id).toBe("s2");
  });

  it("ignores a switch requested after destroy, so a late async cannot reopen the socket", async () => {
    // A feature's un-cancelled create() or poll can resolve after destroy(); without
    // this guard it re-points a torn-down terminal's connection at a session.
    const probe = await withSwitchProbe();
    await tick();
    const ctx = probe.ctx();
    probe.term.destroy();
    setSession.mockClear();

    ctx.notifySwitch({ id: "s3" });

    expect(setSession).not.toHaveBeenCalled();
  });
});
