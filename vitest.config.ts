// The browser project is the default: a test runs in headless Chromium unless
// its name ends in `.node.test.ts`. The suffix is load-bearing because only one
// misplacement fails loudly: a test needing Node (`node:fs`, a golden write)
// throws in the browser, while a test needing a browser capability ABSENT passes
// vacuously in Node too, so it stays in the browser and removes it at the site.
import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";
import type { BrowserCommand } from "vitest/node";

// VITEST_TRACE=1 turns on trace view and the html reporter together, so one
// variable yields an openable report (.vitest/index.html). Off by default: the
// snapshots cost time on every browser test and CI has nowhere to publish them.
const traceView = process.env["VITEST_TRACE"] === "1";

// A test may wait for Safari's history limit (src/test-helpers/history-room.ts).
const HISTORY_WAIT_MS = 15_000;

const launchOptions = {
  channel: "chromium",
  // Chromium delivers animation frames at ~60Hz, so each frame a test awaits
  // costs it ~16.7ms; this removes the cap.
  args: ["--disable-frame-rate-limit"],
};
// CI names the engines (package.json, "cplieger"); without it a run is Chromium's.
const browsers = (process.env["CPLIEGER_BROWSERS"] ?? "chromium").split(",") as (
  "chromium" | "firefox" | "webkit"
)[];
/** Moves the mouse to `at`, in the test frame's coordinates. */
const move: BrowserCommand<[at: { x: number; y: number }]> = async (ctx, at) => {
  const frame = await (await (await ctx.frame()).frameElement()).boundingBox();
  if (frame === null) {
    throw new Error("the test frame has no box");
  }
  await ctx.page.mouse.move(frame.x + at.x, frame.y + at.y);
};
/** Presses or releases the main mouse button where the mouse is. */
const press: BrowserCommand<[state: "down" | "up"]> = async (ctx, state) => {
  await ctx.page.mouse[state]();
};
const gc: BrowserCommand<[]> = async (ctx) => {
  await ctx.page.requestGC();
};
const reducedMotion: BrowserCommand<[on: boolean]> = async (ctx, on) => {
  await ctx.page.emulateMedia({ reducedMotion: on ? "reduce" : null });
};
const browserCommon = {
  commands: { move, press, gc, reducedMotion },
  enabled: true,
  headless: true,
  traceView,
  // Fixed viewport so layout-dependent assertions are reproducible;
  // a real browser computes real boxes.
  viewport: { width: 1280, height: 720 },
  // A failure screenshot per failing test is noise in CI and cannot
  // be read from a job log; the assertion diff is the artifact.
  screenshotFailures: false,
};

export default defineConfig({
  test: {
    ...(traceView ? { reporters: ["default", ["html", { singleFile: true }]] as const } : {}),
    // `extends` is a key of the PROJECT, never of its `test`: spelled
    // `test: { extends: true }` it type-checks, runs and inherits nothing, and a
    // lost strictness option never fails a test. Written out although vitest 5
    // defaults it to true, so the correct placement is in front of the reader.
    projects: [
      {
        extends: true,
        test: {
          name: "node",
          environment: "node",
          include: ["src/**/*.node.test.ts"],
          // .stryker-tmp is Stryker's sandbox, a full copy of this directory; a
          // run that dies before cleanTempDir leaves it behind, and the next
          // plain `vitest --run` would then collect every test twice.
          exclude: ["node_modules/**", "**/.stryker-tmp/**"],
        },
      },
      {
        extends: true,
        test: {
          name: "browser",
          hookTimeout: HISTORY_WAIT_MS,
          include: ["src/**/*.test.ts"],
          exclude: [
            "src/**/*.node.test.ts",
            "src/**/*.touch.test.ts",
            "node_modules/**",
            "**/.stryker-tmp/**",
          ],
          browser: {
            ...browserCommon,
            instances: browsers.map((browser) => ({
              browser,
              provider: playwright({ launchOptions: browser === "chromium" ? launchOptions : {} }),
            })),
          },
        },
      },
      // A test needing a coarse pointer runs here, in pages that are touch devices
      // from creation. Touch emulation cannot be undone inside a page: switching
      // it off restores the platform's pointer (none, headless) rather than the
      // mouse Playwright's launch flags give a page, and every later file run in
      // that page would inherit it.
      {
        extends: true,
        test: {
          name: "browser-touch",
          hookTimeout: HISTORY_WAIT_MS,
          include: ["src/**/*.touch.test.ts"],
          exclude: ["node_modules/**", "**/.stryker-tmp/**"],
          browser: {
            ...browserCommon,
            instances: browsers.map((browser) => ({
              browser,
              provider: playwright({
                launchOptions: browser === "chromium" ? launchOptions : {},
                contextOptions: { hasTouch: true },
              }),
            })),
          },
        },
      },
    ],
    passWithNoTests: false,
    allowOnly: false,
    globals: false,
    expect: {
      requireAssertions: true,
    },
    clearMocks: true,
    mockReset: true,
    restoreMocks: true,
    unstubEnvs: true,
    unstubGlobals: true,
    bail: process.env["CI"] ? 1 : 0,
    testTimeout: 2000,
    hookTimeout: 5000,
    // Root-only in vitest 4: it cannot be set per project.
    slowTestThreshold: 100,
    sequence: {
      shuffle: { files: false, tests: false },
      concurrent: false,
      hooks: "stack",
    },
    // A setup file imports vitest, which a consumer does not install, so every
    // publish and analysis filter (package.json `files`, jsr.json, stryker, the
    // coverage exclude, deadset.json, scripts/verify.sh) excludes `*-setup.ts`:
    // keep the name.
    setupFiles: ["./src/fc-strict-setup.ts", "./src/mounted-terminal-setup.ts"],
    printConsoleTrace: true,
    expandSnapshotDiff: true,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts", "src/**/*.d.ts", "src/**/*-setup.ts"],
      reportOnFailure: true,
      reporter: ["text", "text-summary", "lcov"],
    },
    chaiConfig: {
      truncateThreshold: 0,
      showDiff: true,
      includeStack: true,
    },
    // The path is `.vitest-cache`, already gitignored, rather than vitest 5's
    // `node_modules/.vitest-cache`. A reinstall does not discard it and the key
    // omits dependency versions, so after a dependency bump serves a stale
    // transform, clear it by hand (`vitest --clearCache`).
    fsModuleCache: true,
    fsModuleCachePath: ".vitest-cache",
  },
});
