// A server whose terminals are rows of an app's API, as the engine's `terminalwire` answers
// them, and the live lists over it. Several pages share one server, each over a line of
// its own that can lose a call or its answer.

import type {
  ServerAnswer,
  ServerLists,
  TerminalCalls,
  TerminalRows,
  TerminalSayings,
  TerminalServer,
} from "../../../kernel/server.js";

type Row = TerminalRows["terminals"][number];
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** What becomes of one call: nothing arrives, its answer is lost, or all is well. */
export type Fate = "ok" | "unsent" | "unanswered";

export interface Line {
  /** Asked for each call, by the name of its row. */
  fate: (row: string) => Fate;
  /** How long a call waits before the server has it, and its answer before the page has: in
   *  milliseconds, or until the promise is settled. */
  delay: (row: string) => number | Promise<void>;
}

interface TerminalsServer {
  readonly rows: Mutable<Row>[];
  /** Every id that was ever closed. */
  readonly closed: Set<string>;
  /** Each call that reached the server, by the name of its row. */
  readonly calls: string[];
  notReady: string;
  add(id: string, row?: Partial<Row>): void;
  change(id: string, row: Partial<Row>): void;
  close(id: string): void;
  say(id: string, what: Pick<TerminalSayings["messages"][number], "text" | "notes">): void;
  /** Starts again: with its terminals, whose programs are new ones, or with none. */
  restart(o: { readonly keep: boolean }): void;
  restoring: boolean;
  /** How many terminals it keeps at once, 0 for no limit. */
  limit: number;
  /** What each change of a terminal is refused with, "" for none. */
  refuses: string;
  /** What the list is refused with, 0 for not. */
  refusesList: 0 | 401 | 403;
  /** Tells every page that it may not read the lists, as the line of changes does. */
  shut(): void;
  moved(): void;
  page(line?: Partial<Line>): TerminalServer;
}

const lost = { ok: false, status: 0, failure: "network" } as const;
const sleep = (ms: number | Promise<void>): Promise<void> =>
  typeof ms === "number" ? new Promise((r) => setTimeout(r, ms)) : ms;

export function createTerminalsServer(): TerminalsServer {
  const moves = new Set<() => void>();
  const shuts = new Set<() => void>();
  let version = 0;
  let run = 1;
  let born = 0;
  let number = 0;
  let said: TerminalSayings["messages"][number][] = [];
  const refuse = (status: number, code: string): ServerAnswer<never> => ({
    ok: false,
    status,
    failure: "http",
    code,
    headers: new Headers(),
  });

  const s: TerminalsServer = {
    rows: [],
    closed: new Set(),
    calls: [],
    notReady: "",
    restoring: false,
    limit: 0,
    refuses: "",
    refusesList: 0,
    shut() {
      for (const shut of shuts) {
        shut();
      }
    },
    moved() {
      version += 1;
      for (const f of [...moves]) {
        f();
      }
    },
    add(id, row) {
      born += 1;
      s.rows.push({
        id,
        created_at: new Date(Date.UTC(2026, 0, 1) + born * 1000).toISOString(),
        alias: `a-${id}`,
        program: String(born),
        title: id,
        name: "",
        status: "idle",
        activity_count: 0,
        status_seq: 0,
        seen_seq: 0,
        reports_activity: true,
        ...row,
      });
      s.moved();
    },
    change(id, row) {
      Object.assign(find(id) ?? {}, row);
      s.moved();
    },
    close(id) {
      s.closed.add(id);
      s.rows.splice(0, s.rows.length, ...s.rows.filter((r) => r.id !== id));
      s.moved();
    },
    say(id, what) {
      number += 1;
      said.push({
        at: new Date().toISOString(),
        id,
        number,
        status_seq: find(id)?.status_seq ?? 0,
        ...what,
      });
      s.moved();
    },
    restart({ keep }) {
      run += 1;
      number = 0;
      said = [];
      for (const r of s.rows) {
        if (!keep) {
          s.closed.add(r.id);
        }
        born += 1;
        r.program = String(born);
        r.status = "idle";
        r.status_seq = 0;
        r.seen_seq = 0;
      }
      if (!keep) {
        s.rows.length = 0;
      }
      s.moved();
    },
    page: (line = {}) => {
      const l: Line = { fate: () => "ok", delay: () => 0, ...line };
      return { calls: callsOver(l), lists: listsOver() };
    },
  };
  const find = (id: string): Mutable<Row> | undefined => s.rows.find((r) => r.id === id);

  function callsOver(line: Line): TerminalCalls {
    const send = async <T>(row: string, f: () => ServerAnswer<T>): Promise<ServerAnswer<T>> => {
      const fate = line.fate(row);
      await sleep(line.delay(row));
      if (fate === "unsent") {
        return lost;
      }
      s.calls.push(row);
      const answer = f();
      await sleep(line.delay(row));
      return fate === "unanswered" ? lost : answer;
    };
    const ok = <T>(data: T): ServerAnswer<T> => ({
      ok: true,
      data,
      headers: new Headers({ "List-Version": String(version), Date: new Date().toUTCString() }),
    });
    const write = (row: string, id: string, f: (r: Mutable<Row>) => void) =>
      send(row, () => {
        const r = find(id);
        if (s.restoring) {
          return refuse(503, "terminals_restoring");
        }
        if (r === undefined) {
          return refuse(404, "terminal_unknown");
        }
        if (s.refuses !== "") {
          return refuse(409, s.refuses);
        }
        f(r);
        return ok(undefined);
      });
    return {
      terminalsAll: () =>
        send("all", () =>
          s.refusesList !== 0
            ? refuse(s.refusesList, "auth_required")
            : ok({
                restoring: s.restoring,
                ...(s.notReady !== "" && { not_ready_reason: s.notReady }),
                limit: s.limit,
                terminals: s.restoring ? [] : s.rows.map((r) => ({ ...r })),
              }),
        ),
      terminalsMessages: () =>
        send("messages", () => ok({ run: String(run), last: number, messages: [...said] })),
      terminalsCreate: ({ body }) =>
        send("create", () => {
          const living = s.rows.find((r) => r.status !== "exited");
          if (s.restoring) {
            return refuse(503, "terminals_restoring");
          }
          if (s.notReady !== "") {
            const envelope = { reason: s.notReady };
            return { ...refuse(503, "terminal_not_ready"), envelope, retryAfterMs: 1 };
          }
          if (s.closed.has(body.id)) {
            return refuse(404, "terminal_unknown");
          }
          if (body.if_none === true && living !== undefined) {
            return ok({ id: living.id, alias: living.alias });
          }
          if (s.limit > 0 && s.rows.length >= s.limit && find(body.id) === undefined) {
            return refuse(409, "terminal_limit");
          }
          if (find(body.id) === undefined) {
            s.add(body.id);
          }
          return ok({ id: body.id, alias: find(body.id)?.alias ?? "" });
        }),
      terminalsClose: ({ id }) =>
        write("close", id, () => {
          s.close(id);
        }),
      terminalsRename: ({ id, body }) =>
        write("rename", id, (r) => {
          r.name = body.name;
          s.moved();
        }),
      terminalsMove: ({ id, body: { before } }) =>
        send("move", () => {
          const r = find(id);
          if (s.restoring) {
            return refuse(503, "terminals_restoring");
          }
          if (r === undefined) {
            return refuse(404, "terminal_unknown");
          }
          if (before !== undefined && find(before) === undefined) {
            return refuse(409, "terminal_order_stale");
          }
          const rest = s.rows.filter((x) => x !== r);
          const at = before === undefined ? rest.length : rest.findIndex((x) => x.id === before);
          rest.splice(at, 0, r);
          s.rows.splice(0, s.rows.length, ...rest);
          s.moved();
          return ok(undefined);
        }),
      terminalsSeen: ({ id, body }) =>
        write("seen", id, (r) => {
          if (r.program === body.program && body.status_seq > r.seen_seq) {
            r.seen_seq = Math.min(body.status_seq, r.status_seq);
            s.moved();
          }
        }),
      terminalsOpenAddress: ({ id }) => `/api/terminals/${id}/open`,
      terminalsOpenCheck: ({ id }) => write("open.check", id, () => undefined),
    };
  }

  // What `@cplieger/httpwire/lists` promises: one read after another, again when the server
  // has another version, and `now()` answered by a read that begins after it was asked.
  function listsOver(): ServerLists {
    return {
      show(list) {
        const abort = new AbortController();
        const over = (): boolean => abort.signal.aborted;
        let drawn = -1;
        let busy = false;
        const asked: ((ok: boolean) => void)[] = [];
        const work = async (): Promise<void> => {
          if (busy) {
            return;
          }
          busy = true;
          while (!over() && (drawn !== version || asked.length > 0)) {
            const mine = asked.splice(0);
            const a = await list.read({ signal: abort.signal });
            if (over()) {
              break;
            }
            if (a.ok) {
              drawn = Number(a.headers.get("List-Version"));
              list.draw(a.data);
            } else if ([401, 403, 404, 410].includes(a.status)) {
              drawn = version; // refused, until the server has another version
              list.clear();
            } else {
              drawn = -1; // read again until one succeeds
              await sleep(100);
            }
            for (const done of mine) {
              done(a.ok);
            }
          }
          busy = false;
        };
        const heard = (): void => void work();
        moves.add(heard);
        const shut = (): void => {
          drawn = version;
          list.clear();
        };
        shuts.add(shut);
        queueMicrotask(heard);
        return {
          now: () =>
            new Promise((resolve) => {
              asked.push((ok) => {
                resolve(ok ? { ok } : { ok, why: "failed" });
              });
              heard();
            }),
          stop() {
            moves.delete(heard);
            shuts.delete(shut);
            abort.abort();
          },
        };
      },
    };
  }
  return s;
}
