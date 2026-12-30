// The settings menu when its frame cannot be loaded, as after the server stopped: the
// person reads why nothing is there and can try again.
import { expect, it, onTestFinished, vi } from "vitest";
import type * as Engine from "@cplieger/web-terminal-engine";
import { mountTerminal } from "../test-helpers/mount.js";
import { settingsMenu } from "./settings-menu.js";
import { rootIn, until } from "./tabs/test-helpers/split.js";

const fake = await vi.hoisted(async () => {
  const { createEngineFake } = await import("../test-helpers/fake-engine.js");
  return createEngineFake();
});
vi.mock("@cplieger/web-terminal-engine", async (importActual) => {
  const actual = await importActual<typeof Engine>();
  fake.bindActual(actual);
  return { ...actual, createTerminalEngine: fake.createTerminalEngine };
});
vi.mock("@cplieger/ui/settings", () => {
  throw new Error("offline");
});

it("says that the settings could not be loaded, and offers another try", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const root = rootIn();
  const menu = settingsMenu();
  const term = await mountTerminal(root, { features: () => [menu] });
  onTestFinished(() => {
    term.destroy();
    vi.restoreAllMocks();
  });
  menu.api?.open();
  const alert = (): Element | null => root.querySelector("dialog.wt-settings [role=alert]");
  await until(() => alert() !== null, 400);
  expect(alert()?.textContent).toContain("could not be loaded");

  const first = alert();
  alert()?.querySelector("button")?.click();
  await until(() => alert() !== first, 400);
  expect(alert()?.textContent).toContain("could not be loaded");
  menu.api?.close();
  expect(root.querySelector<HTMLDialogElement>("dialog.wt-settings")?.open).toBe(false);
});
