// Safari throws at the 101st history write of a tab within 10 seconds, those of its frames
// together (WebKit, Source/WebCore/page/History.cpp), and quick tests get there. The writes
// are counted there, in the tab's top window since each test file has a frame of its own,
// and a test begins only with room for its own.

const SPAN_MS = 10_000;
const TAKEN = 60;
const sleep = setTimeout;
const now = Date.now;

function counted(): number[] {
  const top = globalThis.top as unknown as { historyWrites?: number[] };
  return (top.historyWrites ??= []);
}

if (typeof navigator !== "undefined" && /AppleWebKit\/(?!.*Chrom)/.test(navigator.userAgent)) {
  for (const name of ["pushState", "replaceState"] as const) {
    const real = History.prototype[name];
    History.prototype[name] = function (this: History, ...args) {
      counted().push(now());
      real.apply(this, args);
    };
  }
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
