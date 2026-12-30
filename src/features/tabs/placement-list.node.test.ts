import { describe, expect, it } from "vitest";
import {
  ackFailed,
  ackSettled,
  bootSettled,
  createModel,
  EMPTY_LAYOUT,
  layoutFor,
  setList,
  stepFor,
  type SessionFact,
  type TabsModel,
} from "./placement.js";
import type { StatusRecord } from "./model.js";

const row = (id: string, order: number, more: Partial<StatusRecord> = {}): StatusRecord => ({
  id,
  order,
  title: id,
  createdAt: `2026-01-01T00:00:0${String(order)}Z`,
  status: "idle",
  program: "p1",
  statusSeq: 0,
  seenSeq: 0,
  ...more,
});

/** A page that has booted on `rows`. */
function booted(...rows: StatusRecord[]): TabsModel {
  const m = setList(createModel(), rows, 0);
  return bootSettled(m, {
    sessions: rows,
    record: null,
    route: null,
    toastStale: false,
    now: 0,
    canOpen: true,
    splitEnabled: true,
  });
}
const fact = (m: TabsModel, id: string): SessionFact => {
  const f = m.sessions.get(id);
  if (f === undefined) {
    throw new Error(`no ${id}`);
  }
  return f;
};

describe("setList", () => {
  it("takes every value of a row, also a lower number, an older name and an empty title", () => {
    const m = booted(
      row("a", 0, { statusSeq: 5, title: "vim", pinnedTitle: "mine", progressValue: 40 }),
    );
    const next = setList(m, [row("a", 0, { statusSeq: 2, title: "", pinnedTitle: "" })], 0);
    expect(fact(next, "a")).toMatchObject({
      statusSeq: 2,
      title: "",
      pinnedTitle: "",
      progress: -1,
    });
  });

  it("drops what is not in it, and shows a session again that comes back", () => {
    const m = booted(row("a", 0), row("b", 1));
    const without = setList(m, [row("a", 0)], 0);
    expect([...without.sessions.keys()]).toEqual(["a"]);
    // No list is older than another one, so nothing is held against this one.
    expect([...setList(without, [row("a", 0), row("b", 1)], 1).sessions.keys()]).toEqual([
      "a",
      "b",
    ]);
  });

  it("keeps what this page has read, for the same run of the program only", () => {
    const seen = ackSettled(booted(row("a", 0, { status: "done", statusSeq: 3 })), "a", 3);
    expect(fact(seen, "a").seenSeq).toBe(3);
    const older = setList(seen, [row("a", 0, { status: "done", statusSeq: 3, seenSeq: 0 })], 0);
    expect(fact(older, "a").seenSeq).toBe(3);

    const failed = ackFailed(older, "a", 3, false);
    expect(fact(setList(failed, [row("a", 0, { statusSeq: 3 })], 0), "a").failedSeq).toBe(
      fact(failed, "a").failedSeq,
    );
    const again = setList(
      failed,
      [row("a", 0, { program: "p2", status: "done", statusSeq: 1 })],
      0,
    );
    expect(fact(again, "a")).toMatchObject({ seenSeq: 0, ackSeq: 0, failedSeq: 0, statusSeq: 1 });
  });

  it("brings an ended session back to life when its program runs again", () => {
    const m = setList(booted(row("a", 0)), [row("a", 0, { status: "exited" })], 0);
    const { endedAt } = fact(m, "a");
    expect(endedAt).not.toBeNull();
    expect(fact(setList(m, [row("a", 0, { status: "exited" })], 0), "a").endedAt).toBe(endedAt);
    expect(fact(setList(m, [row("a", 0, { program: "p2" })], 0), "a").endedAt).toBeNull();
  });

  it("keeps the panes as they are over a restart that keeps the terminals", () => {
    const m = booted(row("a", 0), row("b", 1));
    const before = layoutFor(m, EMPTY_LAYOUT);
    expect(before.panes.left).toBe("a");
    const after = stepFor(
      setList(m, [row("a", 0, { program: "p2" }), row("b", 1, { program: "p2" })], 0),
      before,
    );
    expect(after.layout.panes).toEqual(before.panes);
    expect(after.effects).toMatchObject({ moved: "none", resync: null, toasts: [] });
  });

  it("asks for a new set when none of the sessions is left", () => {
    const m = booted(row("a", 0), row("b", 1));
    for (const rows of [[], [row("c", 0)]]) {
      const next = setList(m, rows, 0);
      expect(next.resyncOwed?.ids).toEqual(["a", "b"]);
      expect([...next.sessions.keys()]).toEqual(["a", "b"]);
    }
  });

  it("places a session that came from elsewhere, and none of the boot", () => {
    const m = booted(row("a", 0));
    expect(fact(m, "a").origin).toBe("boot");
    expect(fact(setList(m, [row("a", 0), row("b", 1)], 0), "b").origin).toBe("elsewhere");
  });
});
