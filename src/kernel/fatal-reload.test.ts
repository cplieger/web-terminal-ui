import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as Engine from "@cplieger/web-terminal-engine";
import { mountTerminal } from "../test-helpers/mount.js";
import type {
  CreateTerminalOptions,
  TerminalContext,
  TerminalFeature,
  TerminalHandle,
  TerminalStartupFailure,
} from "./types.js";

// A replaced navigation module, never a spy through to it: the real reload
// navigates the runner's own frame (navigation.ts records why).
const reloadSpy = vi.hoisted(() => vi.fn());
vi.mock("./navigation.js", () => ({ reloadPage: reloadSpy }));

const fake = await vi.hoisted(async () => {
  const { createEngineFake } = await import("../test-helpers/fake-engine.js");
  return createEngineFake();
});

vi.mock("@cplieger/web-terminal-engine", async (importActual) => {
  const actual = await importActual<typeof Engine>();
  fake.bindActual(actual);
  return { ...actual, createTerminalEngine: fake.createTerminalEngine };
});

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  fake.reset();
  document.body.replaceChildren();
});

/** A root with room for two panes. */
function rootIn(): HTMLElement {
  const root = document.createElement("div");
  root.style.width = "1000px";
  root.style.height = "600px";
  document.body.appendChild(root);
  return root;
}

const boom: TerminalFeature<void> = {
  name: "boom",
  setup() {
    throw new Error("import graph broken");
  },
};

/** The split's layout owner; it shows nothing itself. */
const owner: TerminalFeature<void> = {
  name: "owner",
  scope: "shell",
  paneLayoutOwner: {
    resolveInitialLayout: () => Promise.resolve(false),
    shownIn: () => null,
    showIn: () => false,
  },
  setup() {
    return { api: undefined, teardown: () => undefined };
  },
};

/** A new pane feature for each pane (the kernel refuses a reused one); the
 *  second pane's setup, the second call, rejects. */
function secondFails(): () => TerminalFeature<void> {
  let setups = 0;
  return () => ({
    name: "second-fails",
    setup() {
      setups += 1;
      if (setups === 2) {
        return Promise.reject(new Error("second pane broken"));
      }
      return { api: undefined, teardown: () => undefined };
    },
  });
}

function reloadIn(scope: ParentNode): HTMLButtonElement {
  const button = scope.querySelector<HTMLButtonElement>(".wt-fatal-reload");
  if (!button) {
    throw new Error("no Reload button");
  }
  return button;
}

/** Draws the panel on one path, checks the failure it reports, and returns the
 *  panel's Reload button. */
type Path = (extra: Partial<CreateTerminalOptions>) => Promise<HTMLButtonElement>;

const paths: readonly (readonly [string, Path])[] = [
  [
    "createTerminal's own failure (a mount selector that matches nothing)",
    async (extra) => {
      const seen: TerminalStartupFailure[] = [];
      await expect(
        mountTerminal("#wt-no-such-root", { ...extra, onFatalError: (f) => void seen.push(f) }),
      ).rejects.toThrow();
      expect(seen.map((f) => f.phase)).toEqual(["kernel-init"]);
      return reloadIn(document);
    },
  ],
  [
    "a feature whose setup throws",
    async (extra) => {
      const root = rootIn();
      const seen: TerminalStartupFailure[] = [];
      await mountTerminal(root, {
        features: () => [boom],
        ...extra,
        onFatalError: (f) => void seen.push(f),
      });
      await tick();
      expect(seen).toMatchObject([{ phase: "feature-setup", feature: "boom", surface: root }]);
      return reloadIn(root);
    },
  ],
  [
    "the second pane's feature setup failing at its first open",
    async (extra) => {
      const root = rootIn();
      let ctx: TerminalContext | undefined;
      const probe: TerminalFeature<void> = {
        name: "shell-probe",
        scope: "shell",
        setup(c) {
          ctx = c;
          return { api: undefined, teardown: () => undefined };
        },
      };
      const paneFeature = secondFails();
      const seen: TerminalStartupFailure[] = [];
      const term: TerminalHandle = await mountTerminal(root, {
        split: true,
        features: () => [owner, probe, paneFeature()],
        ...extra,
        onFatalError: (f) => void seen.push(f),
      });
      await tick();
      ctx?.notifySwitch({ id: "a" });
      term.split?.open();
      await tick();
      const right = root.querySelectorAll<HTMLElement>(":scope > .wt-split-pane")[1];
      if (!right) {
        throw new Error("no second pane");
      }
      expect(seen).toMatchObject([
        { phase: "feature-setup", feature: "second-fails", surface: right },
      ]);
      return reloadIn(right);
    },
  ],
];

describe.each(paths)("the Reload button after %s", (_name, draw) => {
  it("runs the host's reload once, in place of the page reload", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const reload = vi.fn();
    const button = await draw({ reload });
    expect(reload).not.toHaveBeenCalled();
    expect(reloadSpy).not.toHaveBeenCalled();

    button.click();
    await tick();

    expect(reload).toHaveBeenCalledTimes(1);
    expect(reloadSpy).not.toHaveBeenCalled();
  });

  it("reloads the page when the host gives no reload", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const button = await draw({});
    expect(reloadSpy).not.toHaveBeenCalled();

    button.click();

    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(reloadSpy).toHaveBeenCalledWith(window);
  });

  it("logs a throwing host reload and reloads the page anyway", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const broken = new Error("host reload broke");
    const button = await draw({
      reload: () => {
        throw broken;
      },
    });
    expect(reloadSpy).not.toHaveBeenCalled();

    button.click();
    await tick();

    expect(error).toHaveBeenCalledWith("web-terminal-ui: reload handler failed", broken);
    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(reloadSpy).toHaveBeenCalledWith(window);
  });

  it("logs a host reload whose promise rejects and reloads the page anyway", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const broken = new Error("host writes failed");
    const reload = vi.fn(() => Promise.reject(broken));
    const button = await draw({ reload });
    expect(reloadSpy).not.toHaveBeenCalled();

    button.click();
    expect(reloadSpy).not.toHaveBeenCalled();
    await tick();

    expect(error).toHaveBeenCalledWith("web-terminal-ui: reload handler failed", broken);
    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(reloadSpy).toHaveBeenCalledWith(window);

    // A page reload the browser does not carry out leaves the button working.
    button.click();
    await tick();

    expect(reload).toHaveBeenCalledTimes(2);
    expect(reloadSpy).toHaveBeenCalledTimes(2);
  });

  const broken = new Error("host thenable broke");
  it.each([
    [
      "whose then getter throws",
      {
        get then(): never {
          throw broken;
        },
      },
    ],
    [
      "whose then throws",
      {
        then(): never {
          throw broken;
        },
      },
    ],
  ])(
    "logs a host reload returning a thenable %s and reloads the page anyway",
    async (_kind, thenable) => {
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const button = await draw({ reload: () => thenable });
      expect(reloadSpy).not.toHaveBeenCalled();

      button.click();
      await tick();

      expect(error).toHaveBeenCalledWith("web-terminal-ui: reload handler failed", broken);
      expect(reloadSpy).toHaveBeenCalledTimes(1);
      expect(reloadSpy).toHaveBeenCalledWith(window);
    },
  );

  it("leaves the page to the host while its reload works and after it declines", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let finish: ((reloaded: boolean) => void) | undefined;
    const reload = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    const button = await draw({ reload });
    expect(reload).not.toHaveBeenCalled();

    button.click();
    await tick();
    expect(reloadSpy).not.toHaveBeenCalled();
    finish?.(false);
    await tick();

    expect(reload).toHaveBeenCalledTimes(1);
    expect(reloadSpy).not.toHaveBeenCalled();
  });

  it("ignores a second press while the host's reload is pending, then calls it again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let finish: ((reloaded: boolean) => void) | undefined;
    const reload = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    const button = await draw({ reload });

    button.click();
    button.click();
    await tick();
    expect(reload).toHaveBeenCalledTimes(1);
    finish?.(false);
    await tick();
    button.click();

    expect(reload).toHaveBeenCalledTimes(2);
    expect(reloadSpy).not.toHaveBeenCalled();
  });
});
