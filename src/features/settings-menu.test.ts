// The settings menu with the real frame of @cplieger/ui, opened from the tab bar of a
// split terminal whose engine is a fake: what a press shows, where the keyboard is, and
// that an app's own section stands in it.
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { userEvent } from "vitest/browser";
import type * as Engine from "@cplieger/web-terminal-engine";
import { shippedBundle } from "../test-helpers/stylesheet.js";
import { settingsMenu, type SettingsSection } from "./settings-menu.js";
import { fakeServer, rootIn, until } from "./tabs/test-helpers/split.js";
import { mountTerminal } from "../test-helpers/mount.js";
import { presetTabbed } from "../presets/tabbed.js";
import type { TerminalHandle } from "../kernel/types.js";

const fake = await vi.hoisted(async () => {
  const { createEngineFake } = await import("../test-helpers/fake-engine.js");
  return createEngineFake();
});
vi.mock("@cplieger/web-terminal-engine", async (importActual) => {
  const actual = await importActual<typeof Engine>();
  fake.bindActual(actual);
  return { ...actual, createTerminalEngine: fake.createTerminalEngine };
});

beforeEach(() => {
  fake.reset();
  localStorage.clear();
  document.body.replaceChildren();
});
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

async function mounted(
  sections: readonly SettingsSection[] = [],
): Promise<{ root: HTMLElement; term: TerminalHandle; menu: ReturnType<typeof settingsMenu> }> {
  const style = document.createElement("style");
  style.textContent = shippedBundle("MANIFEST.tabbed");
  document.head.append(style);
  onTestFinished(() => {
    style.remove();
  });
  const server = fakeServer();
  vi.stubGlobal("fetch", server.fetch);
  const root = rootIn();
  const menu = settingsMenu({ sections });
  const term = await mountTerminal(root, { features: () => presetTabbed({ settings: menu }) });
  onTestFinished(() => {
    term.destroy();
  });
  await until(() => root.querySelectorAll(".wt-tab").length > 0);
  return { root, term, menu };
}
/** How often something went to a program, queued or not. */
const sends = (): number =>
  fake.engines.reduce((n, e) => n + vi.mocked(e.connection.sendBinary).mock.calls.length, 0);
const button = (root: ParentNode, name: string): HTMLButtonElement => {
  const found = [...root.querySelectorAll("button")].find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent) === name && b.checkVisibility(),
  );
  if (found === undefined) {
    throw new Error(`no visible button "${name}"`);
  }
  return found;
};
async function opened(root: HTMLElement): Promise<HTMLDialogElement> {
  await userEvent.click(button(root, "Settings"));
  await until(() => root.querySelector(".wt-settings output") !== null, 400);
  const dialog = root.querySelector<HTMLDialogElement>("dialog.wt-settings");
  if (dialog === null) {
    throw new Error("no dialog");
  }
  return dialog;
}

describe("the settings menu", () => {
  it("opens over the terminal and closes to the same keyboard", async () => {
    const { root, term } = await mounted();
    term.focus();
    const input = document.activeElement;
    expect(input?.tagName).toBe("TEXTAREA");

    const dialog = await opened(root);
    expect(dialog.matches(":modal")).toBe(true);
    expect(dialog.contains(document.activeElement)).toBe(true);
    await userEvent.keyboard("x");
    expect(sends()).toBe(0);

    await userEvent.keyboard("{Escape}");
    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe(input);
  });

  it("types into the terminal again after somebody clicked in it", async () => {
    const { root, term } = await mounted();
    term.focus();
    await userEvent.keyboard("a");
    expect(sends()).toBe(1);
    const dialog = await opened(root);
    await userEvent.click(dialog.querySelector("h2") ?? dialog);
    await userEvent.keyboard("{Escape}");
    await until(() => document.activeElement?.tagName === "TEXTAREA");
    await new Promise((r) => setTimeout(r, 100)); // Chromium moves the caret a moment later
    await userEvent.keyboard("x");
    expect(sends()).toBe(2);
  });

  it("changes the text of the terminal step by step, and stops at the ends", async () => {
    const { root, term } = await mounted();
    const dialog = await opened(root);
    const shown = (): string => dialog.querySelector("output")?.textContent ?? "";
    expect(shown()).toBe("14 px");

    await userEvent.click(button(dialog, "Larger text"));
    expect([term.textSize(), shown()]).toEqual([16, "16 px"]);
    await userEvent.click(button(dialog, "Back to 14 px"));
    expect([term.textSize(), shown()]).toEqual([14, "14 px"]);

    const smaller = button(dialog, "Smaller text");
    smaller.focus();
    await userEvent.keyboard("{Enter}");
    expect(term.textSize()).toBe(12);
    expect(smaller.getAttribute("aria-disabled")).toBe("true");
    await userEvent.keyboard("{Enter}");
    expect(term.textSize()).toBe(12);
    expect(document.activeElement).toBe(smaller);
  });

  it("shows a section of the app, and opens at its name", async () => {
    const open = vi.fn((box: HTMLElement) => {
      box.append("my own words");
      return undefined;
    });
    const { root, menu } = await mounted([{ name: "mine", label: "Mine", open }]);
    await opened(root);
    expect(open).not.toHaveBeenCalled();
    menu.api?.open("mine");
    await until(() => open.mock.calls.length > 0);
    expect(root.querySelector(".wt-settings")?.textContent).toContain("my own words");
  });

  it("leaves nothing behind", async () => {
    const { root, term } = await mounted();
    await opened(root);
    term.destroy();
    expect(document.querySelector("dialog")).toBeNull();
  });
});
