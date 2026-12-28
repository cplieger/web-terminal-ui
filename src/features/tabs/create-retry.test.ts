// createSessionHonouringRetry against a host that TEMPORARILY refuses session
// creation (a 503 + Retry-After while it starts up). index.test.ts covers
// the retry's happy shape; this pins the arithmetic those tests never reach:
// the ELAPSED-TIME bound that ends the wait, the throttle that keeps a
// twenty-minute wait from becoming a toast storm, the fallback delay when the
// server sent no usable hint, and the teardown check that stops a destroyed
// page from resurrecting a create. The only fake is fetch at the REST boundary,
// with real Response objects so the production parser reads Retry-After.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tabs } from "./index.js";
import { mountTerminal } from "../../test-helpers/mount.js";
import { recordingSurfacesFor, surfacesOf } from "../../test-helpers/surfaces.js";
import type { TerminalHandle } from "../../kernel/types.js";

let term: TerminalHandle | undefined;

// The loop's own constants, restated here as the numbers the SERVER sees rather
// than imported: the module does not export them, and a test that reached into
// the module for them could not tell a retuned bound from a broken one.
const MAX_TOTAL_MS = 1200000; // the elapsed-time ceiling on the whole wait
const REANNOUNCE_MS = 60000; // how often the wait re-announces itself

function jsonResponse(body: unknown, status: number, headers?: Record<string, string>): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

// A controllable clock. The retry bound is measured in elapsed milliseconds, so a
// test that wants to stand at the boundary has to own Date.now rather than wait
// out twenty real minutes.
let now = 0;
/** Where a scripted `at` lands: the page's clock, or a frame's when a test
 *  mounts the terminal in one. */
let setClock: (t: number) => void = (t) => {
  now = t;
};

// POST bodies the server hands back, one per attempt; the last entry repeats once
// the attempts outrun the script.
interface Refusal {
  status: number;
  /** The envelope's `code`: an engine's, a host's own, or absent. */
  code?: string;
  message?: string;
  retryAfter?: string;
  /** Advance the fake clock to this instant before answering. */
  at?: number;
}
let script: Refusal[];
let posts = 0;
/** The ids of every DELETE /api/sessions/{id} the feature sent, in order. */
let deletes: string[];
// Armed by a test that wants the page torn down mid-wait.
let destroyOnPost = 0;
// Armed by a test that wants the first POST held open until it says so.
let holdFirstPost = false;
let releasePost: (() => void) | null = null;
let refuseDeletes = false;

const fetchMock = vi.fn((url: string | URL, init?: RequestInit) => {
  const method = init?.method ?? "GET";
  if (String(url).endsWith("/layout")) {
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
    deletes.push(String(url).split("/").pop() ?? "");
    return Promise.resolve(
      refuseDeletes ? jsonResponse({ error: "busy" }, 500) : jsonResponse(null, 204),
    );
  }
  if (method !== "POST") {
    return Promise.resolve(jsonResponse([], 200)); // no live sessions: the bootstrap must create
  }
  posts++;
  if (destroyOnPost === posts) {
    // Fires while the loop's own wait timer is still pending: this timer is armed
    // first, and the loop only arms its own after the rejection has propagated.
    setTimeout(() => {
      term?.destroy();
      term = undefined;
    }, 0);
  }
  if (holdFirstPost && posts === 1) {
    return new Promise<Response>((res) => {
      releasePost = () => {
        res(jsonResponse({ id: "s-new", title: "", createdAt: "1", status: "idle" }, 201));
      };
    });
  }
  const step = script[Math.min(posts - 1, script.length - 1)];
  if (!step) {
    return Promise.resolve(
      jsonResponse({ id: "s-new", title: "", createdAt: "1", status: "idle" }, 201),
    );
  }
  if (step.at !== undefined) {
    setClock(step.at);
  }
  if (step.status < 400) {
    return Promise.resolve(
      jsonResponse({ id: "s-new", title: "", createdAt: "1", status: "idle" }, step.status),
    );
  }
  return Promise.resolve(
    jsonResponse(
      { code: step.code, message: step.message ?? "not ready", remediation: "try again later" },
      step.status,
      step.retryAfter === undefined ? undefined : { "Retry-After": step.retryAfter },
    ),
  );
});

beforeEach(() => {
  fetchMock.mockClear();
  posts = 0;
  deletes = [];
  destroyOnPost = 0;
  holdFirstPost = false;
  releasePost = null;
  refuseDeletes = false;
  now = 0;
  setClock = (t) => {
    now = t;
  };
  script = [];
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.stubGlobal("fetch", fetchMock);
  document.body.replaceChildren();
  localStorage.clear();
});

afterEach(() => {
  term?.destroy();
  term = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function until(pred: () => boolean, tries = 60): Promise<void> {
  for (let i = 0; i < tries && !pred(); i++) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

// Let the loop run to a standstill: enough turns for several more attempts than
// any case here expects, so a loop that should have stopped is caught running.
async function settle(): Promise<void> {
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

async function mount(loading?: HTMLElement, withToast = true): Promise<HTMLElement> {
  const root = document.createElement("div");
  document.body.appendChild(root);
  const { toast, announce } = recordingSurfacesFor(root).options;
  // Spread rather than pass `loading: undefined`: the kernel's options are
  // exactOptionalPropertyTypes, so an absent overlay is an ABSENT key.
  term = await mountTerminal(root, {
    features: () => [tabs()],
    ...(loading ? { loading } : {}),
    ...(withToast ? { toast } : {}),
    announce,
  });
  return root;
}

function toastText(root: HTMLElement): string {
  return surfacesOf(root).shownToast();
}

describe("session-create retry: the elapsed-time bound", () => {
  it("gives up once the wait has spent its whole budget, naming the code's reason", async () => {
    // Two refusals: the first well inside the budget, the second landing exactly
    // ON the ceiling. The bound is inclusive, so the second is the last one.
    script = [
      { status: 503, code: "session_restoring", message: "host text", retryAfter: "0", at: 10 },
      {
        status: 503,
        code: "session_restoring",
        message: "host text",
        retryAfter: "0",
        at: MAX_TOTAL_MS,
      },
    ];
    const root = await mount();

    await until(() => toastText(root).startsWith("Could not open a terminal"), 2000);
    await settle();
    expect(posts).toBe(2);
    expect(toastText(root)).toBe("Could not open a terminal. Restoring sessions");
  });

  it("keeps waiting while the budget still has a millisecond left", async () => {
    // One millisecond under the ceiling is still inside it: this attempt must
    // wait rather than give up, which is what separates the bound from an
    // off-by-one that ends the wait a tick early.
    script = [
      { status: 503, retryAfter: "0", at: MAX_TOTAL_MS - 1 },
      { status: 201, at: MAX_TOTAL_MS },
    ];
    const root = await mount();

    await until(() => root.querySelectorAll(".wt-tab").length === 1, 2000);
    expect(root.querySelectorAll(".wt-tab").length).toBe(1);
    expect(posts).toBe(2);
    // Still the waiting line, never the give-up line: the budget was not spent.
    expect(toastText(root)).toBe("Server is not ready yet, waiting…");
    expect(surfacesOf(root).severityOf("Server is not ready yet, waiting…")).toBe("warning");
  });

  it.each([
    [503, "session_not_ready", "Server is not ready yet, waiting…"],
    [429, "session_rate_limited", "Too many were opened at once, waiting…"],
  ])("waits out %i %s, however often it comes", async (status, code, words) => {
    script = [
      { status, code, message: "tools installing", retryAfter: "0", at: 10 },
      { status, code, message: "tools installing", retryAfter: "0", at: 20 },
      { status: 201, at: 30 },
    ];
    const root = await mount();

    await until(() => root.querySelectorAll(".wt-tab").length === 1, 2000);
    expect(posts).toBe(3);
    expect(toastText(root)).toBe(words);
  });

  it("pauses before each new try, also when the server says 0 seconds", async () => {
    script = Array.from({ length: 200 }, () => ({ status: 503, retryAfter: "0", at: 10 }));
    await mount();
    await until(() => posts === 1);
    const first = performance.now();
    await until(() => posts === 4, 2000);
    expect(performance.now() - first).toBeGreaterThanOrEqual(740); // three pauses of 250 ms
  });

  it("does not retry a refusal the server never called temporary", async () => {
    // A 429 without the engine's code is somebody else's limit and a 500 is a broken
    // server; neither is "come back shortly", so both end the wait on the first answer.
    script = [{ status: 429, message: "slow down", retryAfter: "0" }];
    const root = await mount();

    await until(() => toastText(root).startsWith("Could not open a terminal"), 2000);
    await settle();
    expect(posts).toBe(1);
    expect(toastText(root)).toBe("Could not open a terminal");
    expect(surfacesOf(root).severityOf("Could not open a terminal")).toBe("danger");
  });

  it("says why when the server holds as many sessions as it takes", async () => {
    // Waiting would not help: only closing a terminal makes room.
    script = [{ status: 409, code: "session_limit" }];
    const root = await mount();

    await until(() => toastText(root).startsWith("Could not open a terminal"), 2000);
    await settle();
    expect(posts).toBe(1);
    expect(toastText(root)).toBe(
      "Could not open a terminal. Too many are open, so close one first",
    );
  });

  it("does not wait out a server that is shutting down", async () => {
    // Another 503, but the engine's code says the server is going away: waiting
    // on Retry-After would only spend the budget against a process that is ending.
    script = [{ status: 503, code: "session_shutting_down", retryAfter: "0", at: 10 }];
    const root = await mount();

    await until(() => toastText(root).startsWith("Could not open a terminal"), 2000);
    await settle();
    expect(posts).toBe(1);
    expect(toastText(root)).toBe("Could not open a terminal. Server is shutting down");
  });
});

describe("session-create retry: the wait runs on the frame's clock", () => {
  it("measures the budget by the frame the terminal is mounted in, not the importing page", async () => {
    // The page's clock stands at 0 throughout; only the frame's advances, and it
    // is the frame's that reaches the ceiling and ends the wait.
    const frame = document.createElement("iframe");
    document.body.appendChild(frame);
    const inner = frame.contentDocument;
    const innerWin = frame.contentWindow as (Window & typeof globalThis) | null;
    if (!inner || !innerWin) {
      throw new Error("no frame document");
    }
    innerWin.fetch = fetchMock as unknown as typeof fetch;
    let frameNow = 0;
    vi.spyOn(innerWin.Date, "now").mockImplementation(() => frameNow);
    setClock = (t) => {
      frameNow = t;
    };
    script = [
      { status: 503, code: "session_restoring", retryAfter: "0", at: 10 },
      { status: 503, code: "session_restoring", retryAfter: "0", at: MAX_TOTAL_MS },
    ];
    const root = inner.createElement("div");
    inner.body.appendChild(root);
    try {
      term = await mountTerminal(root, {
        features: () => [tabs()],
        ...recordingSurfacesFor(root).options,
      });
      await until(() => toastText(root).startsWith("Could not open a terminal"), 2000);
      await settle();
      expect(posts).toBe(2);
      expect(toastText(root)).toBe("Could not open a terminal. Restoring sessions");
      expect(now).toBe(0);
    } finally {
      term?.destroy();
      term = undefined;
      frame.remove();
    }
  });
});

describe("session-create retry: what the user is told", () => {
  it("says the wait once, not once per attempt", async () => {
    // The refusals carry DIFFERENT codes, so the toast reveals which attempt last
    // spoke. Inside one re-announce window only the first may:
    // a page that retries for twenty minutes must be neither silent nor a storm.
    //
    // The two instants are deep into the wait and 10s apart, so what separates
    // them is the GAP and not their size: a rule that added the two readings
    // instead of subtracting them would clear the window here and speak twice.
    script = [
      { status: 503, code: "session_restoring", retryAfter: "0", at: 30000 },
      { status: 503, retryAfter: "0", at: 40000 },
      { status: 201, at: 40010 },
    ];
    const root = await mount();

    await until(() => root.querySelectorAll(".wt-tab").length === 1, 2000);
    expect(posts).toBe(3);
    expect(toastText(root)).toBe("Restoring sessions, waiting…");
  });

  it("leaves speaking the wait to the toast when the page passes one", async () => {
    script = [
      { status: 503, code: "session_restoring", retryAfter: "0", at: 10 },
      { status: 201, at: 20 },
    ];
    const root = await mount();

    await until(() => root.querySelectorAll(".wt-tab").length === 1, 2000);
    expect(surfacesOf(root).toastMessages()).toContain("Restoring sessions, waiting…");
    expect(surfacesOf(root).spokenAt()).not.toContain("Restoring sessions, waiting…");
  });

  it("leaves speaking the wait to the overlay while it is up", async () => {
    // The overlay is a live region of its own, so a toast or announce for the
    // same words would make a screen reader hear them twice.
    script = [
      { status: 503, code: "session_restoring", retryAfter: "0", at: 10 },
      { status: 201, at: 20 },
    ];
    const loading = document.createElement("div");
    document.body.appendChild(loading);
    const root = await mount(loading);

    await until(() => root.querySelectorAll(".wt-tab").length === 1, 2000);
    expect(loading.querySelector(".wt-loading-live")?.textContent).toBe(
      "Restoring sessions, waiting…",
    );
    expect(surfacesOf(root).toastMessages()).not.toContain("Restoring sessions, waiting…");
    expect(surfacesOf(root).spokenAt()).not.toContain("Restoring sessions, waiting…");
  });

  it("toasts a re-announce the overlay does not repeat", async () => {
    // The overlay's live line ignores an unchanged reason, so once the window
    // has passed the toast is what says the wait is still on.
    script = [
      { status: 503, code: "session_restoring", retryAfter: "0", at: 10 },
      { status: 503, code: "session_restoring", retryAfter: "0", at: 10 + REANNOUNCE_MS },
      { status: 201, at: 20 + REANNOUNCE_MS },
    ];
    const loading = document.createElement("div");
    document.body.appendChild(loading);
    const root = await mount(loading);

    await until(() => root.querySelectorAll(".wt-tab").length === 1, 2000);
    expect(posts).toBe(3);
    expect(
      surfacesOf(root)
        .toastMessages()
        .filter((m) => m === "Restoring sessions, waiting…"),
    ).toHaveLength(1);
    expect(surfacesOf(root).spokenAt()).not.toContain("Restoring sessions, waiting…");
  });

  it("announces the wait when the page passes no toast", async () => {
    script = [
      { status: 503, code: "session_restoring", retryAfter: "0", at: 10 },
      { status: 201, at: 20 },
    ];
    const root = await mount(undefined, false);

    await until(() => root.querySelectorAll(".wt-tab").length === 1, 2000);
    expect(surfacesOf(root).spokenAt()).toContain("Restoring sessions, waiting…");
  });

  it("speaks again once the re-announce window has passed", async () => {
    // A wait long enough to outlast the window earns a fresh line: the second
    // reason is what the user is now waiting on.
    script = [
      { status: 503, code: "session_restoring", retryAfter: "0", at: 10 },
      { status: 503, code: "not_ready", retryAfter: "0", at: 10 + REANNOUNCE_MS },
      { status: 201, at: 20 + REANNOUNCE_MS },
    ];
    const root = await mount();

    await until(() => root.querySelectorAll(".wt-tab").length === 1, 2000);
    expect(posts).toBe(3);
    expect(toastText(root)).toBe("Server is not ready yet, waiting…");
  });

  it("throttles from the FIRST refusal even when it arrives on the same millisecond", async () => {
    // The clock has not moved when the first refusal lands (a server on the same
    // host answers inside a millisecond), so the elapsed reading is 0. That must
    // still count as "already spoken": 0 is a legitimate elapsed value, not the
    // absence of an announcement.
    script = [
      { status: 503, code: "session_restoring", retryAfter: "0", at: 0 },
      { status: 503, retryAfter: "0", at: 0 },
      { status: 201, at: 0 },
    ];
    const root = await mount();

    await until(() => root.querySelectorAll(".wt-tab").length === 1, 2000);
    expect(posts).toBe(3);
    expect(toastText(root)).toBe("Restoring sessions, waiting…");
  });

  it("writes the reason onto the loading overlay, which is the only surface up yet", async () => {
    // The toast and the banner both paint UNDER the consumer's loading overlay,
    // so before the first frame this is the one channel a user can actually read.
    script = [
      { status: 503, code: "session_restoring", retryAfter: "0", at: 10 },
      { status: 201, at: 20 },
    ];
    const loading = document.createElement("div");
    document.body.appendChild(loading);
    const root = await mount(loading);

    await until(() => (loading.textContent ?? "").includes("Restoring sessions"), 120);
    expect(loading.querySelector(".wt-loading-text")?.textContent).toBe(
      "Restoring sessions, waiting…",
    );
    await until(() => root.querySelectorAll(".wt-tab").length === 1, 2000);
    expect(root.querySelectorAll(".wt-tab").length).toBe(1);
  });

  it("falls back to library wording when the server refused without explaining", async () => {
    script = [
      { status: 503, retryAfter: "0", at: 10 },
      { status: 201, at: 20 },
    ];
    // A 503 whose body carries no message at all.
    fetchMock.mockImplementation((_url: string | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET") !== "POST") {
        return Promise.resolve(jsonResponse([], 200));
      }
      posts++;
      now = posts * 10;
      if (posts === 1) {
        return Promise.resolve(jsonResponse({}, 503, { "Retry-After": "0" }));
      }
      return Promise.resolve(
        jsonResponse({ id: "s-new", title: "", createdAt: "1", status: "idle" }, 201),
      );
    });
    const loading = document.createElement("div");
    document.body.appendChild(loading);
    const root = await mount(loading);

    await until(() => root.querySelectorAll(".wt-tab").length === 1, 2000);
    expect(loading.querySelector(".wt-loading-text")?.textContent).toBe(
      "Server is not ready yet, waiting…",
    );
  });
});

describe("session-create retry: text the server chose", () => {
  // Secret-looking, so a leak into the page or a console line is unmistakable.
  const SECRET = "token=ghp_0123456789abcdefghijklmnopqrstuvwxyz";

  /** Every string a user or a log could read: the page, the overlay, each toast
   *  and announcement, and each console.warn and console.error argument. */
  function everythingShown(
    root: HTMLElement,
    warn: ReturnType<typeof vi.spyOn>,
    error: ReturnType<typeof vi.spyOn>,
  ): string {
    const logged = [...warn.mock.calls, ...error.mock.calls]
      .flat()
      .map((a) => (a instanceof Error ? `${a.message} ${a.stack ?? ""}` : String(a)));
    const surfaces = surfacesOf(root);
    const raised = surfaces.toasts.flatMap((t) => [t.message, ...t.updates]);
    const spoken = surfaces.spoken.map((s) => s.message);
    return [document.body.textContent ?? "", ...raised, ...spoken, ...logged].join("\n");
  }

  it("waits out a host's own 503 code in the UI's wording, never the host's", async () => {
    // A code the engine does not document is no engine code at all, so the 503
    // alone decides: a host starting up is waited out like any temporary refusal.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    script = [
      { status: 503, code: "not_ready", message: SECRET, retryAfter: "0", at: 10 },
      { status: 201, at: 20 },
    ];
    const loading = document.createElement("div");
    document.body.appendChild(loading);
    const root = await mount(loading);

    await until(() => root.querySelectorAll(".wt-tab").length === 1, 2000);
    expect(posts).toBe(2);
    expect(loading.querySelector(".wt-loading-text")?.textContent).toBe(
      "Server is not ready yet, waiting…",
    );
    expect(everythingShown(root, warn, error)).not.toContain("ghp_");
  });

  it("reads a code named `constructor` as no engine code", async () => {
    script = [
      { status: 503, code: "constructor", message: SECRET, retryAfter: "0", at: 10 },
      { status: 201, at: 20 },
    ];
    const root = await mount();

    await until(() => root.querySelectorAll(".wt-tab").length === 1, 2000);
    expect(posts).toBe(2);
    expect(toastText(root)).toBe("Server is not ready yet, waiting…");
  });

  it("gives up on a refusal without showing or logging its message", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    script = [{ status: 500, code: "session_events_unsupported", message: SECRET }];
    const root = await mount();

    await until(() => toastText(root).startsWith("Could not open a terminal"), 2000);
    await settle();
    expect(toastText(root)).toBe("Could not open a terminal");
    expect(everythingShown(root, warn, error)).not.toContain("ghp_");
  });

  it("waits out a 503 with no envelope at all, a proxy's answer", async () => {
    fetchMock.mockImplementation((_url: string | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET") !== "POST") {
        return Promise.resolve(jsonResponse([], 200));
      }
      posts++;
      now = posts * 10;
      if (posts === 1) {
        return Promise.resolve(
          new Response(`<html>${SECRET}</html>`, {
            status: 503,
            headers: { "Content-Type": "text/html", "Retry-After": "0" },
          }),
        );
      }
      return Promise.resolve(
        jsonResponse({ id: "s-new", title: "", createdAt: "1", status: "idle" }, 201),
      );
    });
    const root = await mount();

    await until(() => root.querySelectorAll(".wt-tab").length === 1, 2000);
    expect(posts).toBe(2);
    expect(toastText(root)).toBe("Server is not ready yet, waiting…");
  });
});

describe("session-create retry: the delay itself", () => {
  it("waits its own fallback when the server sent no usable hint", async () => {
    // No Retry-After at all. The fallback is seconds long, so within this test's
    // window the second attempt must NOT have happened: a loop that treated the
    // missing hint as "no delay" would hammer the server it was asked to spare.
    script = [{ status: 503, message: "no hint", at: 10 }];
    await mount();

    await until(() => posts >= 1, 120);
    await settle();
    expect(posts).toBe(1);
  });
});

describe("session-create retry: teardown", () => {
  it("abandons the wait when the page is destroyed under it", async () => {
    // A reload or a destroy during the wait must not resurrect a create: the
    // session would be spawned for a page that is already gone, and nothing
    // would ever close it.
    script = [{ status: 503, message: "service starting", retryAfter: "0", at: 10 }];
    destroyOnPost = 1;
    await mount();

    await until(() => posts >= 1, 120);
    await settle();
    expect(posts).toBe(1);
  });

  it("releases the wait timer when the page is destroyed under it", async () => {
    // Abandoning the retry is not enough: a wait timer left pending holds the
    // feature's closure for as long as the server's hint said, on a page that
    // has already torn the feature down.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    script = [{ status: 503, message: "service starting", retryAfter: "5", at: 10 }];
    await mount();
    for (let i = 0; i < 20 && posts < 1; i++) {
      await vi.advanceTimersByTimeAsync(0);
    }
    // The refusal has propagated and the five-second wait is armed.
    await vi.advanceTimersByTimeAsync(0);
    expect(posts).toBe(1);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    term?.destroy();
    term = undefined;

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10000);
    expect(posts).toBe(1);
  });

  it("closes a session whose create finished after the page was destroyed, rather than attaching it", async () => {
    // The POST is in flight when the page goes; the server still answers with a
    // session. Attaching it would run a tab on chrome that no longer exists, and
    // leaving it would run a shell nobody can ever close.
    holdFirstPost = true;
    await mount();
    await until(() => releasePost !== null, 120);

    term?.destroy();
    term = undefined;
    releasePost?.();
    await settle();

    expect(deletes).toEqual(["s-new"]);
    expect(posts).toBe(1);
  });

  it("warns, naming the session, when that late session cannot be closed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    holdFirstPost = true;
    refuseDeletes = true;
    await mount();
    await until(() => releasePost !== null, 120);

    term?.destroy();
    term = undefined;
    releasePost?.();
    await settle();

    expect(deletes).toEqual(["s-new"]);
    expect(warn).toHaveBeenCalledWith(
      "web-terminal-ui: session s-new was created after teardown and could not be closed",
      expect.objectContaining({ status: 500 }),
    );
  });
});

describe("session-create retry: a bootstrap that opens nothing", () => {
  it("lifts the loading overlay so the retry chrome is reachable", async () => {
    script = [{ status: 500, message: "no shells left" }];
    const loading = document.createElement("div");
    document.body.appendChild(loading);
    await mount(loading);

    await until(() => loading.classList.contains("fade"), 120);
    expect(loading.classList.contains("fade")).toBe(true);
  });
});
