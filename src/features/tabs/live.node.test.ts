import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLiveTerminals, type Saying } from "./live.js";
import type { ServerAnswer, TerminalServer } from "../../kernel/server.js";
import { SessionAPIError, type StatusRecord } from "./model.js";
import { createTerminalsServer, type Fate, type Line } from "./test-helpers/terminals-server.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

type Server = ReturnType<typeof createTerminalsServer>;

/** One page of the server, and every list it was told of. */
function page(server: Server, line?: Partial<Line>, over: TerminalServer = server.page(line)) {
  const gone = new AbortController();
  const api = createLiveTerminals(
    over,
    globalThis as unknown as Window & typeof globalThis,
    gone.signal,
  );
  const lists: (readonly StatusRecord[])[] = [];
  const said: Saying[] = [];
  let restoring = 0;
  let back = 0;
  api.start({
    list: (rows) => lists.push(rows),
    said: (m) => said.push(m),
    restoring: () => (restoring += 1),
    back: () => (back += 1),
    away: () => (back += 1),
  });
  return {
    api,
    lists,
    said,
    gone,
    restoring: () => restoring,
    back: () => back,
    rows: () =>
      (lists.at(-1) ?? []).map((r) => `${r.id}${r.pinnedTitle ? `=${r.pinnedTitle}` : ""}`),
  };
}

/** What `call` comes to while the clock runs. */
async function settled(call: Promise<unknown>, ms?: number): Promise<unknown> {
  const end = call.catch((err: unknown) => err);
  await settle(ms);
  return end;
}
const settle = (ms = 20): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const rowsOf = (server: Server): string[] =>
  server.rows.map((r) => `${r.id}${r.name === "" ? "" : `=${r.name}`}`);

describe("the list of a server with an API of its own", () => {
  it("is what the last read says, after each change", async () => {
    const server = createTerminalsServer();
    server.add("one");
    const p = page(server);
    await settle();
    server.add("two", { name: "builds", progress: 40, activity: "working", activity_count: 2 });
    await settle();
    expect(p.lists.at(-1)).toMatchObject([
      { id: "one", order: 0, pinnedTitle: "", progressValue: -1, activity: "" },
      {
        id: "two",
        order: 1,
        title: "two",
        alias: "a-two",
        pinnedTitle: "builds",
        progressValue: 40,
        activity: "working",
        activityCount: 2,
      },
    ]);
  });

  it("keeps what it shows while the saved terminals come back", async () => {
    const server = createTerminalsServer();
    server.add("one");
    const p = page(server);
    await settle();
    server.restoring = true;
    server.moved();
    await settle();
    expect(p.rows()).toEqual(["one"]);
    expect(p.restoring()).toBe(1);

    let complete: readonly StatusRecord[] | undefined;
    void p.api.complete().then((rows) => (complete = rows));
    await settle(60_000);
    expect({ complete, told: p.restoring() }).toEqual({ complete: undefined, told: 1 });

    server.restoring = false;
    server.add("two");
    await settle();
    expect(complete?.map((r) => r.id)).toEqual(["one", "two"]);
  });

  it("keeps what it shows over an answer that is not of the API, and says when the list is back", async () => {
    const server = createTerminalsServer();
    server.add("one");
    let proxy: ServerAnswer<never> | undefined;
    const page_ = server.page();
    const p = page(server, undefined, {
      ...page_,
      calls: {
        ...page_.calls,
        terminalsAll: async (o) => proxy ?? (await page_.calls.terminalsAll(o)),
      },
    });
    await settle();
    for (const status of [404, 401, 502]) {
      proxy = { ok: false, status, failure: "unexpected", headers: new Headers() };
      server.moved();
      await settle(300);
      expect(p.rows()).toEqual(["one"]);
      const failure = await settled(p.api.list(), 300);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(SessionAPIError);
    }
    expect(p.back()).toBe(0);
    proxy = undefined;
    await settle(300);
    expect(p.back()).toBe(1);
    // The API's own word takes everything back.
    proxy = { ok: false, status: 403, failure: "http", code: "denied", headers: new Headers() };
    server.moved();
    await settle();
    expect(p.rows()).toEqual([]);
  });

  it("stops when the page goes", async () => {
    const server = createTerminalsServer();
    const p = page(server);
    await settle();
    const { length } = p.lists;
    p.gone.abort();
    server.add("one");
    await settle();
    expect(p.lists).toHaveLength(length);
  });
});

describe("what this page asks for", () => {
  it("stands in every list from then on, and is dropped once a read has it", async () => {
    const server = createTerminalsServer();
    server.add("one");
    server.add("two");
    const p = page(server, { delay: () => 50 });
    await settle(200);
    const before = p.lists.length;

    void p.api.setPinnedTitle("one", "mine");
    server.add("three"); // a list is read while the name is on its way
    await settle(60);
    void p.api.close("two");
    await settle(1000);
    expect(p.lists.slice(before).map((l) => l.map((r) => r.pinnedTitle || r.id).join())).toEqual([
      ...new Array<string>(p.lists.length - before).fill("mine,three"),
    ]);

    server.change("one", { name: "theirs" });
    await settle(1000);
    expect(p.rows()).toEqual(["one=theirs", "three"]);
  });

  it("is taken back when the server refuses it, and the error says why", async () => {
    const server = createTerminalsServer();
    server.add("one");
    server.add("two");
    const p = page(server, { delay: () => 50 });
    await settle(200);
    server.rows.splice(0, 1); // gone, and this page has not heard of it
    const failed = p.api.setPinnedTitle("one", "mine").catch((err: unknown) => err);
    await settle(1000);
    expect(await failed).toMatchObject({ status: 404, code: "session_unknown" });
    expect(p.rows()).toEqual(["two"]);
  });

  it("sends a lost change again, and one of a terminal after the other", async () => {
    const server = createTerminalsServer();
    server.add("one");
    const fates: Fate[] = ["unsent", "unanswered", "ok", "ok"];
    const p = page(server, { fate: (row) => (row === "rename" ? (fates.shift() ?? "ok") : "ok") });
    await settle();
    const names: string[] = [];
    vi.spyOn(server, "moved").mockImplementation(() => names.push(server.rows[0]?.name ?? ""));
    void p.api.setPinnedTitle("one", "first");
    void p.api.setPinnedTitle("one", "second");
    await settle(10_000);
    expect(names).toEqual(["first", "second"]); // the lost answer's name was read, not sent again
  });

  it("does not undo what another device did after an answer was lost", async () => {
    const server = createTerminalsServer();
    for (const id of ["a", "b", "c"]) {
      server.add(id, { name: "old" });
    }
    const lost = new Set(["rename", "move"]);
    const p = page(server, { fate: (row) => (lost.delete(row) ? "unanswered" : "ok") });
    await settle();
    const named = p.api.setPinnedTitle("a", "draft");
    await settle(5);
    expect(server.rows[0]?.name).toBe("draft");
    server.change("a", { name: "final" });
    const placed = p.api.setOrder(["b", "a", "c"], "a");
    await settle(5);
    expect(rowsOf(server)).toEqual(["b=old", "a=final", "c=old"]);
    server.rows.splice(
      0,
      3,
      ...["b", "c", "a"].flatMap((id) => server.rows.filter((r) => r.id === id)),
    );
    server.moved();
    await settle(9000);
    expect([await named, await placed]).toEqual([undefined, undefined]);
    expect(rowsOf(server)).toEqual(["b=old", "c=old", "a=final"]);
    expect(p.rows()).toEqual(rowsOf(server));
  });

  it("sends a name again that never arrived, also behind another one of its own", async () => {
    const server = createTerminalsServer();
    server.add("a");
    let renames = 0;
    const p = page(server, {
      fate: (row) => (row === "rename" && ++renames === 2 ? "unsent" : "ok"),
    });
    await settle();
    void p.api.setPinnedTitle("a", "first");
    void p.api.setPinnedTitle("a", "second");
    await settle(9000);
    expect(rowsOf(server)).toEqual(["a=second"]);
  });

  it("keeps nothing of its own when the list is taken back", async () => {
    const server = createTerminalsServer();
    server.add("one");
    let away = false;
    const calm = server.page({ delay: (row) => (row === "all" ? 200 : 0) });
    const p = page(server, undefined, {
      ...calm,
      calls: {
        ...calm.calls,
        terminalsAll: async (o) =>
          away
            ? { ok: false, status: 401, code: "auth_required", headers: new Headers() }
            : calm.calls.terminalsAll(o),
      },
    });
    await settle(500);
    const opened = p.api.create();
    await settle();
    expect(((await opened) as StatusRecord).id).toMatch(/^[a-z2-7]{16}$/);
    away = true;
    await settle(1000);
    server.moved();
    await settle(1000);
    expect(p.rows()).toEqual([]);
    expect(await settled(p.api.complete(), 1000)).toBeInstanceOf(Error);
  });

  it("holds a change while the saved terminals come back, and does it then", async () => {
    const server = createTerminalsServer();
    server.add("one");
    server.add("two");
    const p = page(server);
    await settle();
    server.restoring = true;
    server.moved();
    void p.api.close("two");
    void p.api.setPinnedTitle("one", "mine");
    await settle(60_000);
    expect(rowsOf(server)).toEqual(["one", "two"]);
    server.restoring = false;
    server.moved();
    await settle(2000);
    expect(rowsOf(server)).toEqual(["one=mine"]);
    expect(p.lists.slice(1).filter((l) => l.length !== 1)).toEqual([]);
  });

  it("gives a change up that gets no answer for eight seconds", async () => {
    const server = createTerminalsServer();
    server.add("one");
    const p = page(server, { fate: (row) => (row === "close" ? "unsent" : "ok") });
    await settle();
    const failed = p.api.close("one").catch((err: unknown) => err);
    await settle();
    expect(p.rows()).toEqual(["one"]); // told once, before it was asked to close
    await settle(9000);
    expect(await failed).toBeInstanceOf(Error);
    expect(await failed).not.toBeInstanceOf(SessionAPIError);
    expect(p.rows()).toEqual(["one"]);
  });

  it("opens one terminal, however often its answer is lost", async () => {
    const server = createTerminalsServer();
    let answers = 0;
    const p = page(server, {
      fate: (row) => (row === "create" && ++answers < 8 ? "unanswered" : "ok"),
    });
    await settle();
    const first = p.api.create().catch((err: unknown) => err);
    await settle(20_000);
    expect(await first).toBeInstanceOf(Error);
    expect(server.rows).toHaveLength(1);
  });

  it("asks again with the id nobody confirmed, and shows a new terminal before a read has it", async () => {
    const server = createTerminalsServer();
    let down = true;
    const p = page(server, { fate: (row) => (row === "create" && down ? "unsent" : "ok") });
    await settle();
    const first = p.api.create().catch((err: unknown) => err);
    await settle(20_000);
    expect(await first).toBeInstanceOf(Error);
    down = false;
    const second = p.api.create();
    await settle();
    expect((await second).id).toMatch(/^[a-z2-7]{16}$/);
    expect(server.rows.map((r) => r.id)).toEqual([(await second).id]);
    const third = p.api.create();
    await settle();
    expect(server.rows.map((r) => r.id)).toEqual([(await second).id, (await third).id]);
  });

  it("tells the server that a new terminal's cue was seen, before a read has it", async () => {
    const server = createTerminalsServer();
    let isLate = false;
    const p = page(server, { delay: (row) => (row === "all" && isLate ? 60_000 : 0) });
    await settle();
    isLate = true;
    const { id } = (await settled(p.api.create())) as StatusRecord;
    server.change(id, { status: "done", status_seq: 1 });
    await settled(p.api.markSeen(id, 1));
    expect(server.rows[0]?.seen_seq).toBe(1);
  });

  it("takes the living terminal of another page where it only needs one", async () => {
    const server = createTerminalsServer();
    const [a, b] = [page(server), page(server)];
    await settle();
    const both = Promise.all([a.api.create(true), b.api.create(true)]);
    await settle();
    expect(new Set((await both).map((r) => r.id))).toEqual(new Set(server.rows.map((r) => r.id)));
    expect(server.rows).toHaveLength(1);
  });

  it("does not take a closed terminal that nobody knows for a failure", async () => {
    const server = createTerminalsServer();
    server.add("one");
    server.add("two");
    const p = page(server);
    await settle();
    server.rows.shift();
    const done = p.api.close("one");
    await settle();
    await expect(done).resolves.toBeUndefined();
  });

  it("opens a new one when the terminal nobody confirmed was seen in the list and closed since", async () => {
    const server = createTerminalsServer();
    let answers = 0;
    const p = page(server, {
      fate: (row) => (row === "create" && ++answers < 6 ? "unanswered" : "ok"),
    });
    await settle();
    expect(await settled(p.api.create(), 20_000)).toBeInstanceOf(Error);
    const [first] = p.rows();
    await settled(p.api.close(first ?? ""));
    const second = (await settled(p.api.create())) as StatusRecord;
    expect(second.id).not.toBe(first);
    expect(p.rows()).toEqual([second.id]);
  });

  it("opens a new one when it was opened and closed without this page ever hearing of it", async () => {
    const server = createTerminalsServer();
    const asked: string[] = [];
    let lost = true;
    const calm = server.page();
    const p = page(server, undefined, {
      ...calm,
      calls: {
        ...calm.calls,
        terminalsCreate: async (args) => {
          asked.push(args.body.id);
          if (lost) {
            server.closed.add(args.body.id);
            return { ok: false, status: 0, failure: "network" };
          }
          return calm.calls.terminalsCreate(args);
        },
      },
    });
    await settle();
    expect(await settled(p.api.create(), 20_000)).toBeInstanceOf(Error);
    lost = false;
    const opened = (await settled(p.api.create())) as StatusRecord;
    expect(new Set(asked).size).toBe(2);
    expect(rowsOf(server)).toEqual([opened.id]);
  });

  it("moves one terminal, and names the one it stands before", async () => {
    const server = createTerminalsServer();
    for (const id of ["one", "two", "three"]) {
      server.add(id);
    }
    const p = page(server);
    await settle();
    void p.api.setOrder(["three", "one", "two"], "three");
    await settle();
    expect(rowsOf(server)).toEqual(["three", "one", "two"]);
    void p.api.setOrder(["one", "two", "three"], "three");
    await settle();
    expect(rowsOf(server)).toEqual(["one", "two", "three"]);
    // Another device has moved one meanwhile, and this person moves another: both stay.
    server.rows.reverse();
    void p.api.setOrder(["two", "one", "three"], "one");
    await settle();
    expect(rowsOf(server)).toEqual(["one", "three", "two"]);
    expect(server.calls.filter((c) => c === "move")).toHaveLength(3);
  });

  it("sends one move after the other, since each depends on where the others stand", async () => {
    const server = createTerminalsServer();
    for (const id of ["a", "b", "c", "d"]) {
      server.add(id);
    }
    let moves = 0;
    const p = page(server, {
      fate: (row) => (row === "move" && ++moves === 1 ? "unsent" : "ok"),
    });
    await settle();
    void p.api.setOrder(["d", "a", "b", "c"], "d");
    void p.api.setOrder(["c", "d", "a", "b"], "c");
    await settle(2000);
    expect(rowsOf(server)).toEqual(["c", "d", "a", "b"]);
    expect(p.rows()).toEqual(["c", "d", "a", "b"]);
  });

  it("marks a state as seen for the run of the program that it saw", async () => {
    const server = createTerminalsServer();
    server.add("one", { status: "input", status_seq: 3 });
    let seens = 0;
    const p = page(server, {
      fate: (row) => (row === "seen" && ++seens === 1 ? "unsent" : "ok"),
    });
    await settle();
    await settled(p.api.markSeen("one", 3), 1000); // lost once, and sent again
    expect(server.rows[0]?.seen_seq).toBe(3);
    const seen = p.api.markSeen("one", 3);
    server.restart({ keep: true });
    server.change("one", { status: "input", status_seq: 3 });
    await settle();
    await seen;
    expect(server.rows[0]?.seen_seq).toBe(0);
  });
});

describe("what programs said", () => {
  it("is told once, and only what came after the page did", async () => {
    const server = createTerminalsServer();
    server.add("one", { status_seq: 4 });
    server.say("one", { text: "old" });
    const p = page(server);
    await settle();
    server.say("one", { text: "done" });
    await settle();
    server.say("one", { notes: [{ volume: 7, duration: 8, note: 1 }] });
    await settle();
    expect(p.said).toEqual([
      {
        id: "one",
        notification: "done",
        notificationSeq: 1,
        sound: undefined,
        soundSeq: 1,
        statusSeq: 4,
      },
      {
        id: "one",
        notification: undefined,
        notificationSeq: 2,
        sound: [{ volume: 7, duration: 8, note: 1 }],
        soundSeq: 2,
        statusSeq: 4,
      },
    ]);
  });

  it("counts from the beginning after a restart of the server", async () => {
    const server = createTerminalsServer();
    server.add("one");
    server.say("one", { text: "a" });
    server.say("one", { text: "b" });
    const p = page(server);
    await settle();
    server.restart({ keep: true });
    server.say("one", { text: "c" });
    await settle();
    expect(p.said.map((m) => m.notification)).toEqual(["c"]);
  });

  it("does not play a sound that is ten seconds old", async () => {
    const server = createTerminalsServer();
    server.add("one");
    let away = false;
    const p = page(server, { fate: (row) => (row === "messages" && away ? "unsent" : "ok") });
    await settle();
    away = true;
    server.say("one", { notes: [{ volume: 7, duration: 8, note: 1 }] });
    await settle(12_000);
    away = false;
    await settle(1000);
    expect(p.said.map((m) => m.sound)).toEqual([undefined]);
  });
});

/** Numbers that a seed fixes (mulberry32). */
function dice(seed: number): (n: number) => number {
  let a = seed;
  return (n) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

describe("two pages of one server, with calls and answers that get lost", () => {
  it.each(Array.from({ length: 200 }, (_, i) => i + 1))(
    "end with the server's list, seed %i",
    async (seed) => {
      const roll = dice(seed);
      const server = createTerminalsServer();
      server.add("one");
      let calm = false;
      const line = (): Partial<Line> => ({
        delay: () => (calm ? 1 : roll(120)),
        fate: () => (calm || roll(10) > 1 ? "ok" : roll(2) === 0 ? "unsent" : "unanswered"),
      });
      const pages = [page(server, line()), page(server, line())];
      await settle(500);
      let asked = 0;
      const had = pages.map(() => new Set<string>());
      const left = pages.map(() => new Set<string>());
      const looked = pages.map(() => 0);
      const look = (): void => {
        for (const [i, p] of pages.entries()) {
          for (const rows of p.lists.slice(looked[i])) {
            const ids = rows.map((r) => r.id);
            expect(new Set(ids).size).toBe(ids.length);
            expect(ids.filter((id) => left[i]?.has(id))).toEqual([]);
            for (const id of ids) {
              had[i]?.add(id);
            }
            for (const id of server.closed) {
              if (!ids.includes(id) && had[i]?.has(id) === true) {
                left[i]?.add(id);
              }
            }
          }
          looked[i] = p.lists.length;
        }
      };
      for (let step = 0; step < 60; step++) {
        const p = pages[roll(2)];
        const id = p?.lists.at(-1)?.[roll(4)]?.id;
        const quietly = (x: Promise<unknown> | undefined): void => void x?.catch(() => undefined);
        switch (roll(8)) {
          case 0:
          case 1:
            asked += 1;
            quietly(p?.api.create());
            break;
          case 2:
            quietly(id === undefined ? undefined : p?.api.close(id));
            break;
          case 3:
          case 4:
            quietly(id === undefined ? undefined : p?.api.setPinnedTitle(id, `n${String(step)}`));
            break;
          case 5: {
            const ids = p?.lists.at(-1)?.map((r) => r.id) ?? [];
            const [moved] = ids.splice(roll(4), 1);
            if (moved !== undefined) {
              ids.splice(roll(ids.length + 1), 0, moved);
              quietly(p?.api.setOrder(ids, moved));
            }
            break;
          }
          case 6:
            server.change(server.rows[0]?.id ?? "", { title: `t${String(step)}` });
            break;
          default:
            if (server.restoring) {
              server.restoring = false;
              server.moved();
            } else if (roll(4) === 0) {
              const keep = roll(3) > 0;
              server.restoring = keep && roll(2) === 0;
              server.restart({ keep });
            }
        }
        await settle(roll(200));
        look();
      }
      calm = true;
      server.restoring = false;
      server.moved();
      await settle(30_000);
      look();
      for (const p of pages) {
        expect(p.rows()).toEqual(rowsOf(server));
      }
      expect(server.rows.length + server.closed.size).toBeLessThanOrEqual(asked + 1);
      for (const p of pages) {
        const opened = (await settled(p.api.create())) as StatusRecord;
        expect(p.rows()).toContain(opened.id);
      }
      await settle();
      expect(pages.map((p) => p.rows())).toEqual([rowsOf(server), rowsOf(server)]);
    },
  );
});
