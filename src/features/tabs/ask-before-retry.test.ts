// A browser does not say why a server refused a WebSocket. One reason is that what let
// the page in has run out, such as a cookie: a plain request to the server renews it.
// Driven through the real feature and kernel; the engine's hook is called as the engine
// calls it, before it tries a refused connection again.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as Engine from "@cplieger/web-terminal-engine";
import { rootIn, shown, tick, until } from "./test-helpers/split.js";
import {
  held,
  mountScripted,
  ok,
  refuse,
  row,
  scriptedServer,
  type ScriptedServer,
} from "./test-helpers/scripted.js";

const fake = await vi.hoisted(async () => {
  const { createEngineFake } = await import("../../test-helpers/fake-engine.js");
  return createEngineFake();
});

vi.mock("@cplieger/web-terminal-engine", async (importActual) => {
  const actual = await importActual<typeof Engine>();
  fake.bindActual(actual);
  return { ...actual, createTerminalEngine: fake.createTerminalEngine };
});

let server: ScriptedServer;
const basePath = location.pathname + location.search;

beforeEach(() => {
  fake.reset();
  server = scriptedServer();
  server.list = [ok([row("X", "a", "1")])];
  vi.stubGlobal("fetch", server.fetch);
  document.body.replaceChildren();
  history.replaceState(null, "", basePath);
});

afterEach(() => {
  vi.unstubAllGlobals();
  history.replaceState(null, "", basePath);
});

async function page(): ReturnType<typeof mountScripted> {
  const m = await mountScripted(rootIn(1000));
  await until(() => shown(m.ctx(), "left") === "X");
  return m;
}

const lists = (): number => server.count("GET", "/api/sessions");

it("reads the tabs before it tries a refused connection again", async () => {
  await page();
  const answer = held(ok([row("X", "a", "1")]));
  server.list = [answer.answer];
  const before = lists();

  let again: boolean | undefined;
  void fake
    .callbacks()
    .beforeReconnect?.()
    .then((v) => (again = v));
  await until(() => lists() === before + 1);
  await tick();
  expect(again).toBeUndefined(); // the cookie comes with the answer

  answer.release();
  await until(() => again !== undefined);
  expect(again).toBe(true);
});

it("asks once for all panes that wait, and anew for the next try", async () => {
  await page();
  const answer = held(ok([row("X", "a", "1")]));
  server.list = [answer.answer];
  const before = lists();

  const both = [fake.callbacks().beforeReconnect?.(), fake.callbacks().beforeReconnect?.()];
  await until(() => lists() > before);
  await tick();
  answer.release();
  await expect(Promise.all(both)).resolves.toEqual([true, true]);
  expect(lists()).toBe(before + 1);

  await fake.callbacks().beforeReconnect?.();
  expect(lists()).toBe(before + 2);
});

it("tries again also when the server refuses that request", async () => {
  await page();
  server.list = [refuse()];
  const before = lists();

  await expect(fake.callbacks().beforeReconnect?.()).resolves.toBe(true);
  expect(lists()).toBe(before + 1);
});

it("asks again for a later try after a feature that never answered", async () => {
  const m = await page();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    m.ctx().shell.beforeRetry?.(() => new Promise(() => undefined));
    const before = lists();

    const first = fake.callbacks().beforeReconnect?.();
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(first).resolves.toBe(true);
    expect(lists()).toBe(before + 1);

    void fake.callbacks().beforeReconnect?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(lists()).toBe(before + 2);
  } finally {
    vi.useRealTimers();
  }
});

it("asks nothing for a terminal that is gone", async () => {
  const m = await page();
  const callbacks = fake.callbacks();
  m.term.destroy();
  const before = lists();

  await callbacks.beforeReconnect?.();
  expect(lists()).toBe(before);
});
