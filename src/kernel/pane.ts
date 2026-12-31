import {
  createTerminalEngine,
  keyboard,
  LineStore,
  PROCESS_EXITED_CLOSE_CODE,
  type Connection,
  type DeferredInput,
  type KnownEndReason,
  type TerminalEngine,
  WS_PATH,
} from "@cplieger/web-terminal-engine";
import { createComposition } from "../composition.js";
import { createViewport, type KeyboardInsets } from "../viewport.js";
import { INPUT_PLACEHOLDER, resetToPlaceholder } from "../input-placeholder.js";
import { createBus } from "./bus.js";
import { TAP_MAX_MS, TAP_MOVEMENT_PX, isLinkTarget } from "./gesture.js";
import { createRegions } from "./regions.js";
import { createPaneTablist, type PaneTablist } from "./a11y.js";
import { createConnState } from "./conn-state.js";
import { selectionTextWithin } from "./selection.js";
import { isShortcutLetter } from "./shortcut-letter.js";
import { primaryPointerFine } from "./keyboard-presence.js";
import { windowOf } from "./realm.js";
import { setAttr } from "./attr.js";
import { consumerCall } from "./consumer-call.js";
import {
  createCleanupScope,
  createFeatureHost,
  type CleanupScope,
  type FeatureSetupOutcome,
} from "./feature-host.js";
import type {
  AcceptedInput,
  CreateTerminalOptions,
  KeyboardPresence,
  KeyEncoder,
  KeyModes,
  PaneHandle,
  PaneSide,
  SessionRef,
  ShellContext,
  TablistController,
  TerminalContext,
  TerminalEvents,
  TerminalFeature,
  Unsubscribe,
} from "./types.js";
import { applyTextSize } from "./text-size.js";

const { mapKeyboardEvent, bracketPaste, prepareTextForTerminal } = keyboard;

type GridSize = ReturnType<TerminalEngine["renderer"]["computeSize"]>;

// The family that carries the CELL METRICS, alone, never --font-mono's list:
// WebKit settles load() over a list as soon as the FIRST family covering the
// sample has loaded, so naming the tiling overlay (11 KB, no "M" glyph) would
// open the gate while the companion the metrics come from is still loading.
const DEFAULT_FONT_READY = '14px "Monaspace Neon NF"';
// Neither document.fonts.load nor document.fonts.ready carries a deadline, and a
// response held open leaves both pending. 3s is the block period font-display:
// block buys; once the engine has painted the fallback, the cell on screen IS
// the fallback cell.
const FONT_READY_TIMEOUT_MS = 3000;

/** This UI's words for each end reason the engine documents (its
 *  error-codes.json); any other reason, a newer server's, gets
 *  `START_FAILED_GENERIC`. Never the server's own text. */
export const END_REASON_WORDING: Record<KnownEndReason, string> = {
  start_failed: "Could not start the terminal",
  input_overflow: "Could not start the terminal. Too much was typed or pasted before it was ready",
};
const START_FAILED_GENERIC = "Could not start the terminal";

function startFailedWording(reason: string): string {
  return Object.hasOwn(END_REASON_WORDING, reason)
    ? END_REASON_WORDING[reason as KnownEndReason]
    : START_FAILED_GENERIC;
}

// Paged-in history is disposable by construction (recovery is one fetch), so it
// is evicted by INACTIVITY, never eagerly, to keep rapid scrolling instant.
const BROWSE_CACHE_TTL_MS = 5 * 60_000;

// Kernel-owned core subtree: the display-only output, the hidden textarea (the
// single keyboard target), and the IME composition view. Static, trusted markup.
const CORE_TEMPLATE = `
<div class="term">
  <div class="term-output" role="log" aria-live="off" aria-roledescription="Terminal" aria-label="Terminal"></div>
  <textarea class="term-input" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false" aria-label="Terminal input" tabindex="-1"></textarea>
  <div class="composition-view" aria-hidden="true"></div>
</div>`;

// Which key an input is reads from its legacy encoding, whatever keyboard
// protocol the program asked for.
const LEGACY_KEYBOARD: KeyModes = {
  isApplicationCursor: () => false,
  isApplicationKeypad: () => false,
  getKeyboardFlags: () => 0,
};

/**
 * The single character this key types, or null when it types none. `codePointAt`
 * consumes a surrogate pair whole, so a key whose first scalar is the whole
 * string is exactly one character; "Shift", "Dead", "F5" and "Process" are not.
 * A key "associated with multiple characters" (macros, some dead-key sequences)
 * returns null and is not recovered, a stated limitation.
 */
function typedChar(ev: KeyboardEvent): string | null {
  const first = ev.key.codePointAt(0);
  return first !== undefined && String.fromCodePoint(first) === ev.key ? ev.key : null;
}

/** Ctrl+C (Shift allowed) or Ctrl+Insert: the chords that copy a selection. */
function isCopyChord(ev: KeyboardEvent): boolean {
  if (!ev.ctrlKey || ev.altKey || ev.metaKey) {
    return false;
  }
  return ev.key === "Insert" || isShortcutLetter(ev, "c");
}

/** iOS sends U+00A0 where a space was typed; shared by every send path so one
 *  physical key cannot produce two byte sequences. */
function normalizeTypedText(text: string): string {
  return text.replace(/\u00A0/g, " ");
}

/** `KeyboardEvent.keyCode` for a key an IME has claimed (VK_PROCESS). Deprecated
 *  and the only carrier of this fact: for the key that commits a composition both
 *  Blink and WebKit report `key` as the ordinary "Enter", and Safari reports
 *  `isComposing` false. Read only while a composition is open, because Android
 *  reports 229 for nearly every soft-keyboard key. */
const IME_COMMIT_KEYCODE = 229;

function pick(root: ParentNode, selector: string): HTMLElement {
  const el = root.querySelector<HTMLElement>(selector);
  if (!el) {
    throw new Error(`web-terminal-ui: createTerminal failed to build ${selector}`);
  }
  return el;
}

/** The overlay service the shell gives each pane. */
interface PaneLoading {
  reason(message: string): boolean;
  /** The first frame from ANY pane dismisses the overlay. */
  firstFrame(): void;
  /** Dismisses the overlay once every built pane has failed. */
  failed(): void;
}

/** The shell-owned store registry every pane's stores go through: a tab's store
 *  belongs to the tab and follows it into whichever pane shows it. */
export interface StoreRegistry {
  /** Whether the consumer supplied scrollback persistence. */
  readonly persisting: boolean;
  /** `ctx.newLineStore`: a store hydrated from persistence when one exists,
   *  tracked for saving and for the browse-cache sweep. */
  newLineStore(sessionId: string | undefined): LineStore;
  /** The unmanaged pane's implicit store: the hydrated store when persistence
   *  holds a usable entry (registered under `sessionId`), else null after
   *  tracking `current` under that id. */
  implicitStore(sessionId: string, current: LineStore): LineStore | null;
  /** Drop restored scrollback no resumeAck will confirm
   *  (`LineStore.isUnconfirmedRestore`): one session's (a 4001 says one process
   *  is gone) or every one (a wire refusal). The renderer holding the store is
   *  reconciled; a background store is reset. */
  discardUnverified(scope: { session: string } | "page"): void;
  /** Every live tracked store except `bound`. */
  backgroundStores(bound: LineStore): LineStore[];
  /** Save every tracked store whose content advanced (the page-lifecycle hooks). */
  flush(): void;
}

/** What the shell hands `buildPane` beyond the consumer's options: the members a
 *  feature must not see. */
export interface PaneServices {
  readonly side: PaneSide;
  readonly shell: ShellContext;
  /** The `sessionStorage` key of this pane's unmanaged session id. */
  readonly sessionIdKey: string;
  /** A session owner or a pane layout owner exists, so no bare startup connect. */
  readonly managed: boolean;
  /** The resolved retained-line cap (`CreateTerminalOptions.scrollbackLines`),
   *  honored by the renderer's implicit store and every `ctx.newLineStore()`. */
  readonly scrollbackLines: number | undefined;
  /** The narrow classification for this pane (the shell root's width, this
   *  pane's height). */
  narrowProbe(): boolean;
  /** The document's keyboard geometry, published on the shell root, which this
   *  pane's root inherits rather than publishes. */
  readonly keyboardInsets: KeyboardInsets;
  readonly keyboard: KeyboardPresence;
  /** The document's last press landed inside the shell root. */
  pressedInsideShell(): boolean;
  /** This pane's base title (the served `<title>`, or its program's OSC 0/2). */
  titleBase(text: string): void;
  /** `TerminalHandle.setShown`'s last word as this pane is built. */
  shown(): boolean;
  textSize(): number;
  readonly loading: PaneLoading;
  /** `ShellContext.beforeRetry`: settles once every question has an answer. */
  askBeforeRetry(): Promise<void>;
  /** `TerminalServer.signedOut`. */
  readonly signedOut: (() => Promise<void>) | undefined;
  onSessionEnded(): void;
  /** This pane's tabpanel half of the ARIA seam, as soon as the panel exists. */
  registerTablist(controller: PaneTablist): void;
  /** The tab row's half, for `ctx.tablist()`. */
  tablist(): TablistController;
  /** The shell's keydown chain, run before this pane's own. */
  onKeydown(ev: KeyboardEvent): boolean;
  /** The two selection drivers. */
  onPointerDown(): void;
  onFocusIn(): void;
  /** This pane attached a session or became empty. */
  onSessionChange(): void;
  /** This pane's connection, registered as soon as the engine exists so
   *  `dropSession` reaches every pane. */
  registerConnection(connection: PaneKernel["connection"]): void;
  readonly stores: StoreRegistry;
  /** `ctx.dropSession`: forget the session on every pane and in the keeper. */
  dropSession(id: string): void;
  /** The terminal's one feature-error channel. */
  reportError(feature: string, err: unknown): void;
  onError(fn: (feature: string, err: unknown) => void): Unsubscribe;
}

/** The pane as the shell drives it: the feature-facing handle plus the members
 *  only the shell calls. */
export interface PaneKernel extends PaneHandle {
  readonly connection: Pick<Connection, "forgetSession">;
  /** `TerminalContext.touchOwned` for this pane's surface. */
  touchOwned(e: Event): boolean;
  /** End this pane's touch gesture: input moved to another pane or this one
   *  became unreachable. */
  interruptGesture(): void;
  setupFeature(feature: TerminalFeature<unknown>): Promise<FeatureSetupOutcome>;
  /** `PaneHandle.on` with the feature the handler belongs to, for error attribution. */
  busOn<K extends keyof TerminalEvents>(
    featureName: string,
    e: K,
    fn: (p: TerminalEvents[K]) => void,
  ): Unsubscribe;
  connectionInitiated(): boolean;
  isDestroyed(): boolean;
  toast: TerminalContext["toast"];
  announce(message: string, politeness?: "polite" | "assertive"): void;
  paste(text: string): void;
  addInputTransform(fn: (input: AcceptedInput) => AcceptedInput | null): Unsubscribe;
  addInputObserver(fn: (bytes: Uint8Array) => void): Unsubscribe;
  updateNarrow(): void;
  /** Drop the LOCAL display: the client-side scrollback and screen. */
  reset(): void;
  reattach(): void;
  /** Release the live runtime, the engine included, leaving the root's boundary
   *  classes for a recovery surface. */
  cleanupRuntime(): void;
  /** Record that this pane's startup failed, so `state()` reads `failed`. */
  markFailed(): void;
  /** Record whether a closed split hides this pane, so `state()` reads `hidden`
   *  from the moment the split closes rather than from the class the display
   *  gets when the closing transition ends. */
  setHidden(value: boolean): void;
  /** `TerminalHandle.setShown` for this pane. */
  setShown(value: boolean): void;
  /** Draw at another text size, one of `TEXT_SIZES`. */
  setTextSize(px: number): void;
  /** The shell is about to slide this pane's box: nothing it measures from now
   *  until its viewport settles after the returned release is final, and the
   *  settle sends the size. Live panes only: a failed pane is torn down before
   *  the split next opens. */
  holdGeometry(): () => void;
  /** Whether this pane's input is a stop in the document's Tab order. On while
   *  the split is open and the pane shows a tab, so Tab runs left input, divider,
   *  right input, chrome; off otherwise, where typing or a click enters the one
   *  pane and Tab from outside lands on the chrome. */
  setTabStop(value: boolean): void;
  /** `cleanupRuntime()` plus the root's classes and children. */
  destroy(): void;
}

/** The consumer's theme as custom properties on `root`, so the whole subtree
 *  inherits them over the token defaults of css/00-tokens.css. */
export function applyTheme(root: HTMLElement, theme: CreateTerminalOptions["theme"]): void {
  if (!theme) {
    return;
  }
  for (const [key, value] of Object.entries(theme)) {
    if (key.startsWith("--")) {
      root.style.setProperty(key, value);
    }
  }
}

/** Build one pane kernel inside `root`: the output surface, the hidden textarea
 *  that owns the keyboard, one engine instance, and the pane's regions and
 *  primitives; everything visible above the raw terminal is an opt-in feature.
 *  The pane REPORTS focus and blur to the transport and never writes DEC 1004
 *  bytes itself, because the server derives the answer from every attached
 *  client's report plus its own hold. Synchronous and transactional: every
 *  acquisition pushes its release onto one disposer stack, which a throw drains
 *  before it propagates and `cleanupRuntime()` drains on the way out. */
export function buildPane(
  root: HTMLElement,
  opts: CreateTerminalOptions,
  services: PaneServices,
): PaneKernel {
  // One list of what this pane holds, drained by the throw path and the destroy
  // path alike, so a half-built pane cannot leak.
  const held = createCleanupScope((err) => {
    console.error("web-terminal-ui: release failed during teardown", err);
  });
  try {
    return buildPaneInto(root, opts, services, held);
  } catch (err) {
    held.drain();
    throw err;
  }
}

function buildPaneInto(
  root: HTMLElement,
  opts: CreateTerminalOptions,
  services: PaneServices,
  held: CleanupScope,
): PaneKernel {
  const acquire = (release: () => void): void => {
    held.push(release);
  };
  const { server } = opts;
  const wsPath =
    server === undefined
      ? (opts.wsPath ?? WS_PATH)
      : (id: string): string => {
          const path = server.calls.terminalsOpenAddress({ id });
          if (path === undefined) {
            throw new Error("web-terminal-ui: the client has no address for a terminal");
          }
          return path;
        };
  const fontReady = opts.fontReady ?? DEFAULT_FONT_READY;
  const scrollbackLines = services.scrollbackLines;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  // The root's realm, never the importing one: a pane in another document reads
  // and listens to that document.
  const doc = root.ownerDocument;
  const win = windowOf(doc);
  // `destroyed` means the runtime is no longer usable, whether through destroy()
  // or a rollback; `rootReleased` (below) is narrower: the boundary classes are
  // gone too. The flag is the stack's own, so a callback the build already armed
  // (the fonts wait) finds it set after a throw as after destroy().
  let destroyed = false;
  acquire(() => {
    destroyed = true;
  });
  const kernelAbort = new AbortController();
  const { signal } = kernelAbort;
  acquire(() => {
    kernelAbort.abort();
  });

  applyTheme(root, opts.theme);
  applyTextSize(root, services.textSize());

  // .wt-root scopes every library token and style rule to this subtree; the
  // layout-mode class decides how the root claims space (the full viewport, or
  // the parent element). All chrome positions against the root, never the page.
  const layoutMode = opts.layout ?? "viewport";
  root.classList.add("wt-root", layoutMode === "container" ? "wt-container" : "wt-viewport");

  const tpl = doc.createElement("template");
  tpl.innerHTML = CORE_TEMPLATE;
  root.replaceChildren(tpl.content);
  acquire(() => {
    root.classList.remove("wt-narrow");
    root.replaceChildren();
  });
  const termWrap = pick(root, ".term");
  const outputEl = pick(root, ".term-output");
  const input = pick(root, ".term-input") as HTMLTextAreaElement;
  const compositionViewEl = pick(root, ".composition-view");

  const regions = createRegions(root);
  acquire(() => {
    regions.destroy();
  });
  const bus = createBus();
  acquire(() => {
    bus.clear();
  });
  services.registerTablist(createPaneTablist(outputEl));

  // Narrow = compact in EITHER dimension: skinny (a portrait phone, a narrow
  // panel) or short (a landscape phone). ResizeObserver is a hard requirement
  // of this library, so it is constructed with no guard.
  function updateNarrow(): void {
    root.classList.toggle("wt-narrow", services.narrowProbe());
  }
  updateNarrow();
  const narrowObserver = new win.ResizeObserver(updateNarrow);
  narrowObserver.observe(root);
  acquire(() => {
    narrowObserver.disconnect();
  });

  // A released runtime stays silent: a feature's closure can outlive destroy().
  function speak(message: string, politeness?: "polite" | "assertive"): void {
    if (!destroyed) {
      consumerCall("announce", () => opts.announce?.(message, politeness));
    }
  }
  type ToastHandle = ReturnType<NonNullable<CreateTerminalOptions["toast"]>>;
  function raise(
    t: Parameters<NonNullable<CreateTerminalOptions["toast"]>>[0],
  ): ToastHandle | undefined {
    return destroyed ? undefined : consumerCall("toast", () => opts.toast?.(t));
  }
  const toast: TerminalContext["toast"] = (message, ms, severity) =>
    raise({
      message,
      ...(ms === undefined ? {} : { ms }),
      ...(severity === undefined ? {} : { severity }),
    }) !== undefined;
  // Stays up while the active session has paste bytes the engine has not sent.
  // Spoken once: a count changing every 250 ms in a live region would talk over
  // the program.
  let pasteProgress: ToastHandle | undefined;
  let pasteProgressShown = false;
  function showPasteProgress(bytes: number): void {
    if (bytes === 0) {
      pasteProgressShown = false;
      const shown = pasteProgress;
      pasteProgress = undefined;
      consumerCall("toast", () => shown?.dismiss());
      return;
    }
    const message = `Pasting: ${String(Math.ceil(bytes / 1024))} KB left. Ctrl+C or Escape cancels`;
    if (pasteProgressShown) {
      consumerCall("toast", () => pasteProgress?.update(message));
      return;
    }
    pasteProgressShown = true;
    pasteProgress = raise({ message, sticky: true, busy: true });
    if (pasteProgress === undefined) {
      speak(message, "polite");
    }
  }
  acquire(() => {
    showPasteProgress(0);
  });

  const reportError = (feature: string, err: unknown): void => {
    services.reportError(feature, err);
  };

  const inputTransforms: ((input: AcceptedInput) => AcceptedInput | null)[] = [];
  const inputObservers: ((b: Uint8Array) => void)[] = [];
  const keydownHandlers: ((ev: KeyboardEvent) => boolean)[] = [];
  acquire(() => {
    inputTransforms.length = 0;
    inputObservers.length = 0;
    keydownHandlers.length = 0;
  });
  function removeFrom<T>(list: T[], item: T): () => void {
    return () => {
      const i = list.indexOf(item);
      if (i >= 0) {
        list.splice(i, 1);
      }
    };
  }

  // Every input enters here. What the press decides (a transform's latch, an
  // interrupt) is fixed now; the engine connection owns the input from here and
  // encodes it once the session's modes are known, with its view effect (see
  // `deferred`). `scrollPress` is a key press those modes may still make a
  // local scroll.
  function accept(input: AcceptedInput, scrollPress?: KeyboardEvent): void {
    // A managed pane with no session (before its first attach, or emptied) sends
    // nothing: the connection would mint an unmanaged session id and park the
    // bytes in its outbox for whatever attaches next.
    if (services.managed && activeSession === null) {
      return;
    }
    let next: AcceptedInput | null = input;
    try {
      for (const t of inputTransforms) {
        next = t(next);
        if (next === null) {
          return;
        }
      }
      if (next.kind !== "key" && next.text === "") {
        return;
      }
      // cancelPendingInput reports the new count first, which takes the progress
      // toast down before this one goes up.
      if (isInterrupt(next) && engine.connection.cancelPendingInput()) {
        toast("Paste cancelled");
      }
    } catch (err) {
      reportError("input", err);
      return;
    }
    engine.connection.sendBinary(deferred(next, next === input ? scrollPress : undefined));
  }
  // User input re-engages follow and snaps to the bottom (GNOME/xterm), and is
  // the ONLY thing that scrolls a held view down; mouse reports bypass `accept`
  // or the view would snap on every motion report. A held scroll press pages
  // instead when the modes it is encoded under make it a local scroll.
  function viewEffect(scrollPress: KeyboardEvent | undefined): void {
    const kind =
      scrollPress === undefined ? "send" : mapKeyboardEvent(scrollPress, engine.modes).kind;
    if (kind === "scroll-up" || kind === "scroll-down") {
      engine.scroll.scrollByPage(kind === "scroll-up" ? -1 : 1);
    } else {
      engine.scroll.scrollToBottom();
    }
  }
  /** Escape or Ctrl+C: it cancels the pastes accepted before it. */
  function isInterrupt(input: AcceptedInput): boolean {
    switch (input.kind) {
      case "paste":
        return false;
      case "text":
        return keyboard.isInterruptInput(input.text);
      case "key":
        return keyboard.isInterruptInput(decoder.decode(input.encode(LEGACY_KEYBOARD)));
    }
  }
  function deferred(input: AcceptedInput, scrollPress: KeyboardEvent | undefined): DeferredInput {
    return {
      paste: input.kind === "paste",
      size: input.kind === "key" ? 0 : encoder.encode(input.text).length,
      encode: () => {
        try {
          // Here, not at accept: the queue runs encoders in typing order, so a
          // held page scroll can never land after a later key's snap.
          viewEffect(scrollPress);
          const out = encodeNow(input);
          // Observers see the bytes as sent, in wire order, so predictive echo
          // follows the same modes the program does.
          for (const part of out.tail === undefined ? [out.body] : [out.body, out.tail]) {
            if (part.length > 0) {
              notifyObservers(part);
            }
          }
          return out;
        } catch (err) {
          reportError("input", err);
          return null;
        }
      },
    };
  }
  function encodeNow(input: AcceptedInput): { body: Uint8Array; tail?: Uint8Array } {
    switch (input.kind) {
      case "text":
        return { body: encoder.encode(input.text) };
      case "paste": {
        const { body, tail } = bracketPaste(input.text, engine.modes);
        return { body: encoder.encode(body), tail: encoder.encode(tail) };
      }
      case "key":
        return { body: input.encode(engine.modes) };
    }
  }
  function notifyObservers(bytes: Uint8Array): void {
    for (const obs of inputObservers) {
      try {
        obs(bytes);
      } catch (err) {
        reportError("input", err);
      }
    }
  }
  function sendBytes(input: Uint8Array | KeyEncoder): void {
    if (typeof input === "function") {
      accept({ kind: "key", encode: input });
      return;
    }
    const bytes = new Uint8Array(input);
    accept({ kind: "key", encode: () => bytes });
  }
  function sendText(text: string): void {
    accept({ kind: "text", text });
  }
  function paste(text: string): void {
    accept({ kind: "paste", text: prepareTextForTerminal(text) });
  }

  let activeSession: SessionRef | null = null;
  // The wake handlers (visibilitychange/pageshow/online) must not open a socket
  // before the first connect: a bare wsPath on a session-gated server 404s, and
  // pageshow fires on the initial load.
  let connectionInitiated = false;
  let failed = false;
  let hidden = false;
  let shown = services.shown();
  let rootReleased = false;

  let firstFrameRendered = false;
  let fontsLoaded = false;
  let wsOpen = false;
  function markReady(): void {
    connState.setLoaded();
    services.loading.firstFrame();
  }

  const connState = createConnState({
    onState: (s) => {
      bus.emit("connection:state", s);
    },
    onGiveUp: () => {
      services.loading.failed();
    },
    timers: win,
  });
  acquire(() => {
    connState.destroy();
  });

  // The functions above and below read `engine` from a DOM event, a socket
  // message or a timer, none of which fires before createTerminalEngine returns.
  function updateMousePointer(): void {
    termWrap.classList.toggle("wt-mouse-app", engine.modes.getMouseMode() !== 0);
  }
  function measurableSize(): GridSize | null {
    // A pane hidden by a closed split, or in a closed panel of the host, can be
    // `display: none`: the cell width it would
    // measure is 0, and the first render after a reveal would lay out on it.
    if (!fontsLoaded || hidden || !shown || viewport.isInTransition()) {
      return null;
    }
    engine.renderer.updateFontMetrics();
    return engine.renderer.computeSize();
  }
  // Whether the last request held the rows under the measured box, so the two
  // events that end a hold (the reader follows, the alternate screen) know to
  // announce again without measuring on every frame.
  let holdingRows = false;
  // The size this pane asks the server for, on every socket and at every
  // announce: the measured box, except that a taller box at the same width waits
  // at the last announced height while the reader is up in main-screen history,
  // because a program repaints on resize and that repaint can erase or reflow
  // what is being read. The engine connection keeps the record of what it sent.
  function requestedSize(measured: GridSize): GridSize {
    const last = engine.connection.lastAnnouncedSize();
    holdingRows =
      last?.cols === measured.cols &&
      measured.rows > last.rows &&
      engine.scroll.isUserScrolledUp() &&
      !engine.renderer.boundStore().isAlt();
    return holdingRows && last !== null ? last : measured;
  }
  function announce(): void {
    if (measurableSize() !== null) {
      engine.connection.sendResize();
    }
  }

  const engine: TerminalEngine = createTerminalEngine({
    output: outputEl,
    termWrap,
    wsPath,
    sessionIdKey: services.sessionIdKey,
    ...(scrollbackLines !== undefined ? { maxLines: scrollbackLines } : {}),
    onCursorMove: () => {
      composition.positionCompositionView();
      bus.emit("render:cursor", undefined);
    },
    onUserScrollChange: (scrolledUp) => {
      bus.emit("scroll:state", { scrolledUp });
      if (holdingRows && !scrolledUp) {
        announce();
      }
    },
    callbacks: {
      computeSize: () => requestedSize(engine.renderer.computeSize()),
      getReplayMax: () => engine.renderer.replayMaxForResume(),
      initialSize: () => {
        const size = measurableSize();
        return size === null ? null : requestedSize(size);
      },
      onMessage(msg) {
        if (msg.type === "screen") {
          firstFrameRendered = true;
          if (fontsLoaded) {
            markReady();
          }
          // The engine applies a frame to the bound store before this callback,
          // and the alternate screen has no scrollback to hold a size for.
          if (holdingRows && engine.renderer.boundStore().isAlt()) {
            announce();
          }
          bus.emit("wire:screen", msg);
        } else if (msg.type === "title") {
          // A shell clears its window title when it redraws its prompt after
          // idling, so a blank OSC 0/2 keeps the last good title.
          if (msg.title.trim() !== "") {
            services.titleBase(msg.title);
          }
          bus.emit("wire:title", { session: activeSession?.id ?? "", title: msg.title });
        } else if (msg.type === "modes") {
          bus.emit("wire:modes", msg);
        } else if (msg.type === "clipboard") {
          bus.emit("wire:clipboard", msg.text);
        } else if (msg.type === "clipboardRefused") {
          bus.emit("wire:clipboardRefused", { session: activeSession?.id ?? "" });
        }
      },
      onOpen() {
        connState.open();
        wsOpen = true;
        announce();
      },
      onInputReady(size) {
        bus.emit("input:ready", size);
      },
      onConnecting() {
        connState.reconnecting();
      },
      onPendingInput(bytes, cancelable) {
        showPasteProgress(cancelable ? bytes : 0);
      },
      onClose() {
        connState.closed();
      },
      async beforeReconnect() {
        await services.askBeforeRetry();
        return true;
      },
      ...(services.signedOut && {
        onAccessEnded() {
          connState.closed();
          services.signedOut?.().then(
            () => {
              engine.connection.connect();
            },
            (err: unknown) => {
              console.error("web-terminal-ui: no sign-in after the last one ended", err);
            },
          );
        },
      }),
      onProcessExit({ code, reason }) {
        // The definitive 4001 close, or 4004 for a session the server does not
        // know. markReady() first, so an exit that lands before any screen frame
        // still lowers the overlay; then the end state (no reconnect is coming);
        // the host's turn LAST, so a throwing handler cannot leave the page
        // without its banner. A 4001 reason is the engine's end-reason code for a
        // session that never started; a process that ran sends none.
        const session = engine.connection.currentSessionId();
        services.stores.discardUnverified({ session });
        markReady();
        connState.ended();
        if (code === PROCESS_EXITED_CLOSE_CODE && reason !== "") {
          toast(startFailedWording(reason), undefined, "danger");
          bus.emit("session:startFailed", { session, reason });
        }
        services.onSessionEnded();
      },
      onWireIncompatible() {
        services.stores.discardUnverified("page");
        markReady();
        connState.incompatible();
      },
      onServerRestart() {
        // The engine has already discarded what the dead process left.
        connState.restarted();
      },
    },
  });
  acquire(() => {
    engine.dispose();
  });
  services.registerConnection(engine.connection);
  if (shown) {
    engine.renderer.updateFontMetrics();
  } else {
    engine.renderer.setShown?.(false);
  }
  acquire(engine.modes.subscribe(updateMousePointer));
  updateMousePointer();

  // A press over the display-only output takes focus off the hidden textarea and
  // the click handler puts it back; that blur/focus pair is an artifact of this
  // input model, not a focus change the application should be told about (xterm.js
  // never emits one). So a blur raised inside a press is withheld and the
  // gesture's REAL end state is reported once it resolves.
  let pressHoldsFocus = false;
  let focusResolve: number | null = null;
  function reportFocusNow(): void {
    engine.connection.setClientFocus(
      doc.activeElement !== null && termWrap.contains(doc.activeElement),
    );
  }
  // The focus restore happens in the `click` handler, dispatched after pointerup
  // within the same task, so a task boundary is the first settled point.
  function endPressFocusGesture(): void {
    if (focusResolve !== null) {
      win.clearTimeout(focusResolve);
    }
    focusResolve = win.setTimeout(() => {
      focusResolve = null;
      pressHoldsFocus = false;
      reportFocusNow();
    }, 0);
  }
  acquire(() => {
    if (focusResolve !== null) {
      win.clearTimeout(focusResolve);
      focusResolve = null;
    }
  });
  termWrap.addEventListener(
    "focusin",
    () => {
      engine.connection.setClientFocus(true);
    },
    { signal },
  );
  // Any focus move into the pane selects it, a control in the pane's own regions
  // included, not only the textarea.
  root.addEventListener(
    "focusin",
    () => {
      services.onFocusIn();
    },
    { signal },
  );
  // Only focus moving to a control other than the terminal input ends a touch
  // gesture. Where focus rests says nothing: a swipe moves no focus, and the
  // press's own blur lands on the body, which raises no focusin; a fling must
  // outlive both. A shadow root retargets a composed event to its host and a
  // closed one hides the path, so each root the pane sits in at mount listens,
  // and one that sees only the host of an inner root holding focus leaves the
  // call to that root.
  const focusRoots: (Document | ShadowRoot)[] = [doc];
  const innerRoots = new Map<Element, ShadowRoot>();
  for (let at = termWrap.getRootNode(); at instanceof win.ShadowRoot; at = at.host.getRootNode()) {
    focusRoots.push(at);
    innerRoots.set(at.host, at);
  }
  // Focus moving inside a same-origin frame raises focusin only in that frame's
  // document, so a touch on the pane listens in each frame focus rests in, and
  // again after each load since a navigation replaces its document. A
  // cross-origin frame gives no document and stays unheard.
  function onFrameFocusIn(): void {
    engine.mouse.interruptGesture?.();
  }
  function onFrameLoad(ev: Event): void {
    watchFrame(ev.currentTarget);
  }
  function watchFrame(target: EventTarget | null): void {
    const view = (target as { readonly ownerDocument?: Document | null } | null)?.ownerDocument
      ?.defaultView;
    if (!view || !(target instanceof view.HTMLIFrameElement)) {
      return;
    }
    target.addEventListener("load", onFrameLoad, { signal });
    const frameDoc = target.contentDocument;
    if (frameDoc !== null) {
      frameDoc.addEventListener("focusin", onFrameFocusIn, { capture: true, signal });
      watchFrame(frameDoc.activeElement);
    }
  }
  termWrap.addEventListener(
    "touchstart",
    () => {
      for (const focusRoot of focusRoots) {
        watchFrame(focusRoot.activeElement);
      }
    },
    { capture: true, passive: true, signal },
  );
  const focusDecided = new WeakSet<Event>();
  for (const focusRoot of focusRoots) {
    focusRoot.addEventListener(
      "focusin",
      (ev) => {
        const target = ev.composedPath()[0] ?? ev.target;
        const inner = target instanceof win.Element ? innerRoots.get(target) : undefined;
        if (focusDecided.has(ev) || (inner !== undefined && inner.activeElement !== null)) {
          return;
        }
        focusDecided.add(ev);
        if (target !== input) {
          engine.mouse.interruptGesture?.();
        }
      },
      { capture: true, signal },
    );
  }
  termWrap.addEventListener(
    "focusout",
    (ev) => {
      if (ev.relatedTarget instanceof win.Node && termWrap.contains(ev.relatedTarget)) {
        return;
      }
      if (pressHoldsFocus) {
        return;
      }
      engine.connection.setClientFocus(false);
    },
    { signal },
  );
  reportFocusNow();

  const composition = createComposition({
    textarea: input,
    compositionView: compositionViewEl,
    getCursorPx: () => engine.renderer.getCursorPx(),
    send: sendText,
    paste,
  });
  acquire(() => {
    composition.teardown();
  });

  resetToPlaceholder(input);
  input.addEventListener(
    "input",
    (e: Event) => {
      if (composition.isComposing()) {
        return;
      }
      const ev = e as InputEvent;
      const inputType = ev.inputType;
      if (
        inputType === "deleteContentBackward" ||
        inputType === "deleteContentForward" ||
        inputType === "deleteWordBackward" ||
        inputType === "deleteWordForward"
      ) {
        resetToPlaceholder(input);
        return;
      } else if (inputType === "insertReplacementText") {
        // A spellcheck, autocorrect or system-substitution REWRITE of text the pty
        // already has. A terminal cannot retract bytes, and applying the rewrite
        // forward duplicates (xterm.js #3600: `helo` corrected to `hello` puts
        // `helohello` on the wire), so drop it and leave the typed text standing.
        resetToPlaceholder(input);
        return;
      } else if (typeof ev.data === "string" && ev.data.length > 0) {
        if (inputType === "insertFromPaste") {
          paste(ev.data);
        } else {
          sendText(normalizeTypedText(ev.data));
        }
      } else {
        const v = input.value;
        if (v.length > INPUT_PLACEHOLDER.length && v.startsWith(INPUT_PLACEHOLDER)) {
          sendText(normalizeTypedText(v.slice(INPUT_PLACEHOLDER.length)));
        } else if (v !== INPUT_PLACEHOLDER && v.length > 0) {
          sendText(normalizeTypedText(v));
        }
      }
      resetToPlaceholder(input);
    },
    { signal },
  );
  input.addEventListener(
    "focus",
    () => {
      termWrap.classList.add("focus");
    },
    { signal },
  );
  input.addEventListener(
    "blur",
    () => {
      // cancelComposition, not just resetToPlaceholder: `composing` gates both
      // input listeners, so a composition abandoned by losing focus would keep
      // the gate shut when focus came back.
      composition.cancelComposition();
      termWrap.classList.remove("focus");
    },
    { signal },
  );

  // What a key press does; keyboard.keyActionBeforeModes owns the decision
  // until the modes are known.
  function keyAction(ev: KeyboardEvent): keyboard.KeyboardResult["kind"] {
    return engine.modes.isKnown()
      ? mapKeyboardEvent(ev, engine.modes).kind
      : keyboard.keyActionBeforeModes(ev);
  }
  // The press mapped under the modes it is sent with. Its keydown cancelled the
  // input event, so a key those modes leave to it types its character here; a
  // scroll sends nothing (`viewEffect` runs it).
  function pressEncoder(ev: KeyboardEvent): KeyEncoder {
    return (modes) => {
      const result = mapKeyboardEvent(ev, modes);
      if (result.kind === "send") {
        return encoder.encode(result.bytes);
      }
      const char = typedChar(ev);
      if (result.kind === "ignore" && char !== null && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
        return encoder.encode(normalizeTypedText(char));
      }
      return new Uint8Array(0);
    };
  }
  // Before the modes are known a keypad PageUp/PageDown is DECKPAM's key or the
  // local scroll the power-on modes give it; nothing else is undecided this way.
  function mayScrollAtEncode(ev: KeyboardEvent): boolean {
    const kind = mapKeyboardEvent(ev, LEGACY_KEYBOARD).kind;
    return !engine.modes.isKnown() && (kind === "scroll-up" || kind === "scroll-down");
  }
  /** Applies a `keyAction` identically on BOTH keydown paths (the
   *  focused textarea and the document-level type-to-focus fallback), so the two
   *  cannot drift: handling only "send" in the fallback silently dropped
   *  Shift+PageUp, which is what a reader who just selected scrollback presses. */
  function applyMappedKey(ev: KeyboardEvent, kind: keyboard.KeyboardResult["kind"]): void {
    switch (kind) {
      case "send":
        ev.preventDefault();
        accept({ kind: "key", encode: pressEncoder(ev) }, mayScrollAtEncode(ev) ? ev : undefined);
        return;
      case "scroll-up":
        ev.preventDefault();
        engine.scroll.scrollByPage(-1);
        return;
      case "scroll-down":
        ev.preventDefault();
        engine.scroll.scrollByPage(1);
        return;
      case "ignore":
        return;
    }
  }
  /** The shell's chain first, then this pane's features'. */
  function runKeydownChain(ev: KeyboardEvent): boolean {
    if (services.onKeydown(ev)) {
      return true;
    }
    for (const h of keydownHandlers) {
      if (h(ev)) {
        return true;
      }
    }
    return false;
  }

  input.addEventListener(
    "keydown",
    (ev: KeyboardEvent) => {
      // Three gates, in this order. `isComposing` covers every engine except the
      // key that COMMITS a composition (keyCode 229, Safari reports isComposing
      // false), read against the RAW latch before the reconciling read clears it:
      // a CJK user past the idle bound is still committing a real composition.
      if (ev.isComposing) {
        return;
      }
      // eslint-disable-next-line @typescript-eslint/no-deprecated -- the only carrier of the IME-commit fact; see IME_COMMIT_KEYCODE
      if (composition.isCompositionOpen() && ev.keyCode === IME_COMMIT_KEYCODE) {
        return;
      }
      if (composition.isComposing()) {
        return;
      }
      // Text and a paste need the caret in the input, where it always stands at the end.
      // Chromium leaves it in the page when it gives the focus back from a modal dialog
      // that somebody clicked in, and both then go nowhere. Selected output stays: the key
      // may be the one that copies it.
      const end = input.value.length;
      if (input.selectionStart !== end && doc.getSelection()?.isCollapsed !== false) {
        input.setSelectionRange(end, end);
      }
      if (runKeydownChain(ev)) {
        return;
      }
      // An "ignore" needs nothing more: the `input` listener delivers the character.
      applyMappedKey(ev, keyAction(ev));
    },
    { signal },
  );

  // On touch the output is the native text-selection surface, so this does the
  // MINIMUM: it opens the keyboard on a clean tap and otherwise gets out of the
  // browser's way.
  let lastPointerType = "mouse";
  let pointerDownX = 0;
  let pointerDownY = 0;
  let pointerDownTime = 0;
  let pressMadeSelection = false;
  const ownsSelection = (): boolean => selectionTextWithin(outputEl) !== "";
  function focusTerminal(): void {
    if (destroyed) {
      return;
    }
    input.focus({ preventScroll: true });
  }
  /** A gesture's focus, never over a selection: iOS refuses every selection
   *  gesture outside a focused editable (`textInteractionGesture:shouldBeginAtPoint:`,
   *  https://github.com/WebKit/WebKit/blob/main/Source/WebKit/UIProcess/ios/WKContentViewInteraction.mm). */
  function focusFromGesture(): void {
    if (pressMadeSelection || ownsSelection()) {
      return;
    }
    focusTerminal();
  }
  const touchOwned = (e: Event): boolean => engine.mouse.touchOwned?.(e) === true;
  // At the PRESS, not the tap: WebKit decides about 500ms into a long-press
  // whether it may select (focusFromGesture), and the input must be gone by then.
  function releaseFocusOnPress(e: PointerEvent): void {
    if (!services.keyboard.hardwareSeen() || doc.activeElement !== input) {
      return;
    }
    if (e.pointerType !== "touch" && primaryPointerFine(win)) {
      return;
    }
    if (!(e.target instanceof win.Node) || !outputEl.contains(e.target)) {
      return;
    }
    if (isLinkTarget(win, e.target)) {
      return;
    }
    input.blur();
  }
  doc.addEventListener(
    "selectionchange",
    () => {
      if (pressHoldsFocus && ownsSelection()) {
        pressMadeSelection = true;
      }
    },
    { signal },
  );
  // A passive listener on the pane root: a touch that starts a native selection
  // never focuses the textarea, so focus alone would leave the touched pane
  // unselected.
  root.addEventListener(
    "pointerdown",
    () => {
      services.onPointerDown();
    },
    { passive: true, signal },
  );
  termWrap.addEventListener(
    "pointerdown",
    (e) => {
      lastPointerType = e.pointerType;
      pointerDownX = e.clientX;
      pointerDownY = e.clientY;
      pointerDownTime = e.timeStamp;
      pressHoldsFocus = true;
      pressMadeSelection = false;
      releaseFocusOnPress(e);
    },
    { passive: true, signal },
  );
  for (const end of ["pointerup", "pointercancel", "lostpointercapture"] as const) {
    termWrap.addEventListener(end, endPressFocusGesture, { passive: true, signal });
  }
  termWrap.addEventListener(
    "pointerup",
    (e) => {
      // With a hardware keyboard seen, a tap is the platform's: the press already
      // released focus, and the uncancelled mousedown lets it deselect natively.
      if (e.pointerType !== "touch" || services.keyboard.hardwareSeen()) {
        return;
      }
      if (isLinkTarget(win, e.target)) {
        return;
      }
      // A swipe the engine scrolled, a tap that stopped its fling, or a touch a
      // session switch interrupted is not a tap.
      if (engine.mouse.touchClaimed?.() === true || touchOwned(e)) {
        return;
      }
      const dx = Math.abs(e.clientX - pointerDownX);
      const dy = Math.abs(e.clientY - pointerDownY);
      // A drag or a long-press is not a tap-to-focus.
      if (dx > TAP_MOVEMENT_PX || dy > TAP_MOVEMENT_PX) {
        return;
      }
      if (e.timeStamp - pointerDownTime > TAP_MAX_MS) {
        return;
      }
      // A clean tap while text is selected means "done selecting": the synthetic
      // mousedown cancelled below also suppresses iOS's own tap-to-deselect. It
      // does not pop the soft keyboard.
      const sel = doc.getSelection();
      if (sel && !sel.isCollapsed) {
        sel.removeAllRanges();
        return;
      }
      focusFromGesture();
    },
    { passive: true, signal },
  );
  termWrap.addEventListener(
    "mousedown",
    (e) => {
      if (lastPointerType === "touch") {
        // Cancelling the synthetic mousedown after a tap keeps the soft keyboard
        // up. With a hardware keyboard likely there is none to keep, and the
        // uncancelled default is what moves focus off the textarea.
        if (!services.keyboard.likely()) {
          e.preventDefault();
        }
        return;
      }
      // A bare left press INSIDE the current selection starts a native
      // drag-and-drop of the selected text in Blink and Gecko, and a real mouse
      // always moves a pixel, so the selection would be stuck. Collapsing it
      // before the browser resolves the gesture keeps it on the select path; a
      // modified or non-left press keeps the selection for its own purpose.
      if (e.button !== 0 || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) {
        return;
      }
      const pressSel = doc.getSelection();
      if (pressSel && !pressSel.isCollapsed) {
        pressSel.removeAllRanges();
      }
    },
    { signal },
  );
  termWrap.addEventListener(
    "click",
    (e) => {
      const link = (e.target as HTMLElement).closest<HTMLAnchorElement>(".term-link");
      if (link) {
        e.preventDefault();
        win.open(link.href, "_blank", "noopener,noreferrer");
        return;
      }
      // A touch's synthetic click: the pointerup handler owned that gesture.
      if (lastPointerType === "touch") {
        return;
      }
      // An iPad trackpad click releases focus as a tap does once a hardware
      // keyboard is seen; a desktop mouse keeps click-to-focus.
      if (services.keyboard.hardwareSeen() && !primaryPointerFine(win)) {
        return;
      }
      const sel = doc.getSelection();
      if (sel && sel.toString().length > 0) {
        return;
      }
      focusFromGesture();
    },
    { signal },
  );

  const keysUnclaimed = (): boolean =>
    (doc.getSelection()?.toString() ?? "") === "" &&
    services.shell.selected() === services.side &&
    services.pressedInsideShell();
  // Focusing on the press would collapse a selection, so the browser's model
  // stands and typing takes the keyboard back, as Windows Terminal does.
  doc.addEventListener(
    "keydown",
    (ev: KeyboardEvent) => {
      // Reachable in one window: the feature teardowns run before the abort that
      // removes this listener.
      if (destroyed) {
        return;
      }
      // A host that handled the key marked it; the platform's own convention.
      if (ev.defaultPrevented) {
        return;
      }
      // Nobody owns the keyboard: focus in a shadow root, a dialog or an ARIA
      // widget all report non-body and all bail. So does an open modal dialog whose
      // words somebody clicked, which leaves the focus on the body.
      if (doc.activeElement !== doc.body || doc.querySelector("dialog:modal") !== null) {
        return;
      }
      if (composition.isComposing()) {
        return;
      }
      if (!ownsSelection() && !keysUnclaimed()) {
        return;
      }
      // Features while the selection is STILL INTACT and before the key is
      // encoded: clipboard's Ctrl+Shift+C reads the selection, and its claim on
      // Ctrl+V keeps 0x16 off the wire.
      if (runKeydownChain(ev)) {
        return;
      }
      // Composition happens only in a focused editable (a body target gets no
      // beforeinput or input, `_tryToHandlePressesEvent:` in
      // https://github.com/WebKit/WebKit/blob/main/Source/WebKit/UIProcess/ios/WKContentViewInteraction.mm),
      // so a dead key or an IME takes focus and passes through, ahead of the
      // decision below, which drops a key that types nothing.
      if (
        ev.key === "Dead" ||
        ev.key === "Process" ||
        ev.isComposing ||
        // eslint-disable-next-line @typescript-eslint/no-deprecated -- the only carrier of the IME-commit fact; see IME_COMMIT_KEYCODE
        ev.keyCode === IME_COMMIT_KEYCODE
      ) {
        if (ownsSelection()) {
          doc.getSelection()?.removeAllRanges();
        }
        focusTerminal();
        return;
      }
      // Decided before taking focus, because a bare modifier press (Shift on its
      // way to Shift+click) must leave the selection alone. Modifiers alone never
      // reject a key the encoder maps, as on the focused path.
      const kind = keyAction(ev);
      const char = kind === "ignore" ? typedChar(ev) : null;
      if (kind === "ignore") {
        if (char === null) {
          return;
        }
        // An unencoded character with Ctrl, Alt or Cmd is the browser's (Cmd+V,
        // Ctrl+1). A desktop AltGr character needs no exception: it arrives with
        // neither modifier (the engine's encodeKittyDisambiguate cites why), and
        // Firefox sets AltGraph on every macOS Option chord.
        if (ev.ctrlKey || ev.metaKey || ev.altKey) {
          return;
        }
      }
      // Tab leaves the page (no keyboard trap); a copy chord over this
      // terminal's selection is the browser's copy, not a key for the shell.
      if (ev.key === "Tab" || (ownsSelection() && isCopyChord(ev))) {
        return;
      }
      doc.getSelection()?.removeAllRanges();
      focusTerminal();
      // Fail closed: bytes whose effect the user cannot see do not belong in a
      // shell.
      if (doc.activeElement !== input) {
        return;
      }
      if (char !== null) {
        // No `input` event is coming for a key that targeted the body, so send it
        // here. Cancelling the keydown cancels its insertion
        // (https://w3c.github.io/uievents/#event-type-keydown), which Chromium
        // would otherwise route into the textarea just focused: one copy, not two.
        ev.preventDefault();
        sendText(normalizeTypedText(char));
        return;
      }
      applyMappedKey(ev, kind);
    },
    { signal },
  );

  const viewport = createViewport({
    termWrap,
    box: root,
    keyboard: services.keyboardInsets,
    scroll: engine.scroll,
    onSettled() {
      // The settle is the one resize a keyboard slide or rotation should cost;
      // sendResize deduplicates.
      announce();
      composition.positionCompositionView();
    },
  });
  acquire(() => {
    viewport.teardown();
  });

  // Both handles are owned so a pane destroyed inside the font wait fires
  // nothing afterwards: the settled callback would fade the consumer's overlay
  // and measure a disposed renderer.
  let fontDeadline: number | null = null;
  let firstResizeFrame: number | null = null;
  let settleFont: () => void = () => undefined;
  const fontSettled = new Promise<void>((resolve) => {
    settleFont = resolve;
  });
  acquire(() => {
    if (fontDeadline !== null) {
      win.clearTimeout(fontDeadline);
      fontDeadline = null;
    }
    if (firstResizeFrame !== null) {
      win.cancelAnimationFrame(firstResizeFrame);
      firstResizeFrame = null;
    }
    // Clearing the deadline leaves a stalled load as the race's only arm.
    settleFont();
  });
  const onFontSettled = (): void => {
    settleFont();
    if (destroyed) {
      return;
    }
    fontsLoaded = true;
    if (firstFrameRendered) {
      markReady();
    }
    firstResizeFrame = win.requestAnimationFrame(() => {
      firstResizeFrame = null;
      if (wsOpen) {
        announce();
      }
    });
  };
  try {
    // The race covers the whole wait: a stalled request leaves load() itself
    // pending, so a deadline armed on the rejection alone would bound one of the
    // ways a font can hang.
    const landed: Promise<boolean> = doc.fonts.load(fontReady).then(
      () => false,
      (err: unknown) => {
        console.warn(`web-terminal-ui: web font ${fontReady} failed to load`, err);
        // One load() over a stack rejects as a UNIT, so the families that ARE
        // served still land before the first resize is measured.
        return doc.fonts.ready.then(() => false);
      },
    );
    const deadline = new Promise<boolean>((resolve) => {
      fontDeadline = win.setTimeout(() => {
        fontDeadline = null;
        resolve(true);
      }, FONT_READY_TIMEOUT_MS);
    });
    void Promise.race([landed, deadline]).then((timedOut) => {
      onFontSettled();
      if (destroyed || !timedOut) {
        return;
      }
      // The gate opened on fallback metrics and the swap period is infinite, so
      // one corrective announce once the bytes land; sendResize deduplicates.
      void doc.fonts.ready.then(() => {
        if (!destroyed) {
          announce();
        }
      });
    }, onFontSettled);
  } catch (err) {
    console.warn(`web-terminal-ui: invalid fontReady ${fontReady}`, err);
    onFontSettled();
  }

  const browseSweep = win.setInterval(() => {
    // The BOUND store has a reader, so its drop is conditional and goes through
    // the renderer; every other store belongs to a background tab. The engine
    // stamps browse activity with its own module's Date.now, so the age is read
    // off that clock and not the mounted window's.
    const bound = engine.renderer.boundStore();
    if (
      engine.renderer.browseCacheSize() > 0 &&
      Date.now() - engine.renderer.lastBrowseActivityMs() >= BROWSE_CACHE_TTL_MS
    ) {
      engine.renderer.dropBrowseCache(doc.visibilityState === "visible");
    }
    for (const store of services.stores.backgroundStores(bound)) {
      if (
        store.browseCacheSize() > 0 &&
        Date.now() - store.lastBrowseActivityMs() >= BROWSE_CACHE_TTL_MS
      ) {
        store.dropBrowseCache(-1, false);
      }
    }
  }, 60_000);
  acquire(() => {
    win.clearInterval(browseSweep);
  });
  // Unconditional, for the page about to stop executing: a frozen page runs no
  // code, so its caches would stay resident for the whole freeze. Wrong on the
  // return transition, where a reader is arriving.
  const dropEveryBrowseCache = (): void => {
    const bound = engine.renderer.boundStore();
    engine.renderer.dropBrowseCache(false);
    for (const store of services.stores.backgroundStores(bound)) {
      store.dropBrowseCache(-1, false);
    }
  };
  // `freeze` is Chrome's Page Lifecycle signal; `pagehide` with `persisted` is
  // the Safari bfcache path. Either can fire without the other.
  doc.addEventListener(
    "freeze",
    () => {
      // Persist BEFORE dropping: a hidden page's socket keeps delivering, and
      // `freeze` is the last code that runs.
      services.stores.flush();
      dropEveryBrowseCache();
    },
    { signal },
  );

  doc.addEventListener(
    "visibilitychange",
    () => {
      if (doc.visibilityState === "visible") {
        if (connectionInitiated) {
          engine.connection.reconnectNow();
        }
        if (services.shell.selected() === services.side) {
          focusFromGesture();
        }
        return;
      }
      services.stores.flush();
    },
    { signal },
  );
  win.addEventListener(
    "pageshow",
    () => {
      if (connectionInitiated) {
        engine.connection.reconnectNow();
      }
      if (services.shell.selected() === services.side) {
        focusFromGesture();
      }
    },
    { signal },
  );
  win.addEventListener(
    "pagehide",
    (event) => {
      services.stores.flush();
      if (event.persisted) {
        dropEveryBrowseCache();
      }
    },
    { signal },
  );
  win.addEventListener(
    "online",
    () => {
      if (connectionInitiated) {
        engine.connection.reconnectNow();
      }
    },
    { signal },
  );

  const host = createFeatureHost(reportError);
  acquire(() => {
    host.teardownAll();
  });

  function detachSession(): void {
    // Make input safe before the socket is re-pointed: end any in-flight IME
    // composition, clear the textarea, and let every feature disarm latched input
    // state (mobileToolbar's sticky-Ctrl). The connection owns a held mouse
    // gesture: it forgets one only when the session changes.
    composition.cancelComposition();
    resetToPlaceholder(input);
    for (const instance of host.instances()) {
      instance.onDetach?.();
    }
  }

  function performSwitch(session: SessionRef): void {
    // A feature's un-cancelled async can request a switch after destroy().
    if (destroyed) {
      return;
    }
    detachSession();
    activeSession = session;
    engine.connection.setSession(session.id);
    connectionInitiated = true;
    for (const instance of host.instances()) {
      instance.onSwitch?.(session);
    }
    bus.emit("session:switch", session);
    services.onSessionChange();
  }

  function clearActiveSession(): void {
    if (destroyed || activeSession === null) {
      return;
    }
    const outgoing = activeSession.id;
    detachSession();
    engine.connection.forgetSession(outgoing);
    activeSession = null;
    // `connectionInitiated` must go false here or the wake handlers reconnect a
    // pane that holds no session, under a fresh id the server has never seen.
    connectionInitiated = false;
    engine.renderer.bind(new LineStore(scrollbackLines));
    engine.renderer.resetScreen();
    connState.idle();
    services.onSessionChange();
  }

  const modes = engine.modes;
  const session = {
    get id() {
      return activeSession?.id ?? null;
    },
    size: () => engine.renderer.gridSize(),
    highestIndex: () => engine.renderer.getHighestIndex(),
  };
  const layout = (): { narrow: boolean; coarse: boolean } => ({
    narrow: services.narrowProbe(),
    coarse: typeof win.matchMedia === "function" && win.matchMedia("(pointer: coarse)").matches,
  });
  function busOn<K extends keyof TerminalEvents>(
    featureName: string,
    e: K,
    fn: (p: TerminalEvents[K]) => void,
  ): Unsubscribe {
    // Wrapped so a throwing feature handler is isolated and attributed.
    return bus.on(e, (p) => {
      try {
        fn(p);
      } catch (err) {
        reportError(featureName, err);
      }
    });
  }

  function makeContext(featureName: string, scope: CleanupScope): TerminalContext {
    const track = (off: Unsubscribe): Unsubscribe => {
      scope.push(off);
      return off;
    };
    return {
      region: (name, slot) => regions.region(name, slot),
      surface: () => termWrap,
      touchOwned,
      send: sendBytes,
      paste,
      registerInputTransform(fn) {
        inputTransforms.push(fn);
        return track(removeFrom(inputTransforms, fn));
      },
      registerInputObserver(fn) {
        inputObservers.push(fn);
        return track(removeFrom(inputObservers, fn));
      },
      registerKeydown(fn) {
        keydownHandlers.push(fn);
        return track(removeFrom(keydownHandlers, fn));
      },
      render: engine.renderer,
      scroll: engine.scroll,
      modes,
      session,
      shell: services.shell,
      on: (e, fn) => track(busOn(featureName, e, fn)),
      defer(release) {
        scope.push(release);
      },
      use<A>(feature: TerminalFeature<A>): A | undefined {
        return host.use(feature) as A | undefined;
      },
      toast,
      announce: speak,
      loadingReason: (message) => services.loading.reason(message),
      tablist: () => services.tablist(),
      newLineStore: (sessionId) => services.stores.newLineStore(sessionId),
      layout,
      notifySwitch(s) {
        performSwitch(s);
      },
      dropSession(id) {
        services.dropSession(id);
      },
      onError: (fn) => track(services.onError(fn)),
    };
  }

  function cleanupRuntime(): void {
    if (destroyed) {
      return;
    }
    destroyed = true;
    activeSession = null;
    held.drain();
  }

  if (shown) {
    engine.renderer.updateFontMetrics();
    composition.positionCompositionView();
  }
  if (!services.managed) {
    // A single unmanaged pane has no feature to own its store, so the shell
    // hydrates the renderer's implicit one here, before connect(), because the
    // resume announces what this client already holds. Restored content does not
    // dismiss the overlay: it is last session's output until the resume confirms
    // it.
    if (services.stores.persisting) {
      const sessionId = engine.connection.currentSessionId();
      const restored = services.stores.implicitStore(sessionId, engine.renderer.boundStore());
      if (restored !== null) {
        engine.renderer.bind(restored);
      }
    }
    engine.connection.connect();
    connectionInitiated = true;
  }
  if (services.shell.selected() === services.side) {
    focusTerminal();
  }

  return {
    get side() {
      return services.side;
    },
    root,
    surface: () => termWrap,
    render: engine.renderer,
    scroll: engine.scroll,
    modes,
    session,
    state() {
      if (failed) {
        return "failed";
      }
      if (hidden) {
        return "hidden";
      }
      return activeSession === null ? "empty" : "shown";
    },
    region: (name, slot) => regions.region(name, slot),
    on: (e, fn) => busOn("shell", e, fn),
    busOn,
    notifySwitch: performSwitch,
    clearActiveSession,
    announceSize() {
      if (!destroyed && fontsLoaded && shown) {
        viewport.fitRows();
        engine.connection.sendResize();
      }
    },
    fontSettled,
    inputReady: () => !destroyed && engine.connection.inputReady(),
    touchOwned,
    interruptGesture() {
      engine.mouse.interruptGesture?.();
    },
    holdInput() {
      return destroyed ? () => undefined : engine.connection.holdInput();
    },
    focus: focusTerminal,
    send(bytes) {
      if (destroyed) {
        return;
      }
      sendBytes(bytes);
    },
    connection: engine.connection,
    setupFeature: (feature) =>
      host.setup(
        feature,
        (scope) => makeContext(feature.name, scope),
        () => destroyed,
      ),
    connectionInitiated: () => connectionInitiated,
    isDestroyed: () => destroyed,
    toast,
    announce: speak,
    paste,
    addInputTransform(fn) {
      inputTransforms.push(fn);
      return removeFrom(inputTransforms, fn);
    },
    addInputObserver(fn) {
      inputObservers.push(fn);
      return removeFrom(inputObservers, fn);
    },
    updateNarrow,
    reset() {
      if (destroyed) {
        return;
      }
      engine.renderer.resetScrollback();
      engine.renderer.resetScreen();
    },
    reattach() {
      if (destroyed) {
        return;
      }
      // The old session's content goes first: holding it would put a
      // `haveThrough` on the resume that claims lines the replacement has never
      // reached. Off `ended`, or the banner would contradict the blanked screen.
      // connect(), not reconnectNow(): the engine refuses the wake path once the
      // session has ended.
      engine.renderer.resetScrollback();
      engine.renderer.resetScreen();
      connState.reconnecting();
      engine.connection.connect();
    },
    cleanupRuntime,
    markFailed() {
      failed = true;
    },
    setHidden(value) {
      hidden = value;
      if (!value && !destroyed) {
        // Without a layout no letter has a width: a size chosen meanwhile is measured now.
        engine.renderer.updateFontMetrics();
      }
    },
    setShown(value) {
      shown = value;
      if (destroyed) {
        return;
      }
      engine.renderer.setShown?.(value);
      if (value) {
        viewport.fitRows();
        announce();
      }
    },
    setTextSize(px) {
      if (destroyed) {
        return;
      }
      const { renderer } = engine;
      // Taken before the letters change: the browser lays the rows out anew at once, and
      // the offset then stands at another line.
      const view = renderer.captureViewMemory();
      applyTextSize(root, px);
      renderer.updateFontMetrics();
      // Every row is drawn anew: a wide character carries the width of its own cells.
      if (view?.following === false) {
        renderer.bind(renderer.boundStore(), { view });
      } else {
        renderer.rebuild();
      }
      // The way of a resize: the rows are fitted and the server is told once it settles.
      viewport.hold()();
    },
    holdGeometry() {
      return viewport.hold();
    },
    setTabStop(value) {
      setAttr(input, "tabindex", value ? "0" : "-1");
    },
    destroy() {
      if (rootReleased) {
        return;
      }
      rootReleased = true;
      cleanupRuntime();
      root.classList.remove("wt-root", "wt-viewport", "wt-container", "wt-narrow");
      // A fatal handler may have rendered replacement UI after the drain.
      root.replaceChildren();
    },
  };
}
