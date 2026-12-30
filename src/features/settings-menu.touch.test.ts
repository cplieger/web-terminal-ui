// The phone's switcher bar carries the settings button too. It is drawn only under a
// coarse pointer, which this project's browser context has.
import { expect, it, vi } from "vitest";
import type * as Engine from "@cplieger/web-terminal-engine";
import { shippedBundle } from "../test-helpers/stylesheet.js";
import { mountTerminal } from "../test-helpers/mount.js";
import { presetTabbed } from "../presets/tabbed.js";
import { settingsMenu } from "./settings-menu.js";
import { fakeServer, rootIn, until } from "./tabs/test-helpers/split.js";

const fake = await vi.hoisted(async () => {
  const { createEngineFake } = await import("../test-helpers/fake-engine.js");
  return createEngineFake();
});
vi.mock("@cplieger/web-terminal-engine", async (importActual) => {
  const actual = await importActual<typeof Engine>();
  fake.bindActual(actual);
  return { ...actual, createTerminalEngine: fake.createTerminalEngine };
});

it("opens the settings from the bar of a phone", async () => {
  const style = document.createElement("style");
  style.textContent = shippedBundle("MANIFEST.tabbed");
  document.head.append(style);
  vi.stubGlobal("fetch", fakeServer().fetch);
  const root = rootIn(390);
  const term = await mountTerminal(root, {
    features: () => presetTabbed({ settings: settingsMenu() }),
  });
  const gear = (): HTMLButtonElement | null => root.querySelector(".wt-switcher-settings");
  await until(() => gear()?.checkVisibility() === true);
  expect(gear()?.checkVisibility()).toBe(true);
  expect(root.querySelector(".wt-tab-settings")?.checkVisibility()).toBe(false);
  gear()?.click();
  await until(() => root.querySelector("dialog.wt-settings output") !== null, 400);
  expect(root.querySelector<HTMLDialogElement>("dialog.wt-settings")?.open).toBe(true);
  term.destroy();
  style.remove();
  vi.unstubAllGlobals();
});
