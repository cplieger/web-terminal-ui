// What quick tests meet in Safari and no person does.
//
// It throws at the 101st history write of a tab within 10 seconds, those of its frames
// together (WebKit, Source/WebCore/page/History.cpp). The writes are counted there, in the
// tab's top window since each test file has a frame of its own, and a test begins only with
// room for its own.
//
// It lets a timer of 0 ms fire at once, but one that ten others led to after 4 ms, so a
// test's turn can be over before the page's. Every timer waits 4 ms there.

const SPAN_MS = 10_000;
const TAKEN = 60;
const SHORTEST_TIMER_MS = 4;
const sleep = setTimeout;
const now = Date.now;
const isSafari =
  typeof navigator !== "undefined" && /AppleWebKit\/(?!.*Chrom)/.test(navigator.userAgent);

function counted(): number[] {
  const top = globalThis.top as unknown as { historyWrites?: number[] };
  return (top.historyWrites ??= []);
}

if (isSafari) {
  for (const name of ["pushState", "replaceState"] as const) {
    const real = History.prototype[name];
    History.prototype[name] = function (this: History, ...args) {
      counted().push(now());
      real.apply(this, args);
    };
  }
  const waiting = (run: () => void, ms = 0): ReturnType<typeof setTimeout> =>
    sleep(run, Math.max(ms, SHORTEST_TIMER_MS));
  window.setTimeout = waiting as unknown as typeof window.setTimeout;
}

/** Resolves once the page may write to its history again, at once in every other browser. */
export async function historyRoom(): Promise<void> {
  const writes = counted();
  for (;;) {
    while (writes[0] !== undefined && writes[0] <= now() - SPAN_MS) {
      writes.shift();
    }
    if (writes.length <= TAKEN) {
      return;
    }
    await new Promise((resolve) => sleep(resolve, 100));
  }
}
