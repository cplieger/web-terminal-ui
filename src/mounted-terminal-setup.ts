// Vitest setup: every terminal a test mounted through `mountTerminal` is
// destroyed after the test, and what a page leaves in the browser (its address, the
// arrangement it keeps) is gone before the next, so no case starts where the last
// one ended.

import { afterEach, beforeEach } from "vitest";
import { historyRoom } from "./test-helpers/history-room.js";
import { destroyMounted } from "./test-helpers/mounted-registry.js";

const inBrowser = typeof document !== "undefined";

beforeEach(async () => {
  if (!inBrowser) {
    return;
  }
  await historyRoom();
  localStorage.clear();
  sessionStorage.clear();
  if (location.hash !== "") {
    history.replaceState(null, "", location.pathname + location.search);
  }
});

afterEach(() => {
  destroyMounted();
});
