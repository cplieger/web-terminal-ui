// The tabs of a server whose terminals are in the app's own API. The page shows the last
// list it read, one read after another, and over it only what it has asked for itself and
// not read back yet. Nothing is put together from two sources, so nothing is compared by
// time.

import type {
  ServerAnswer,
  TerminalRows,
  TerminalSayings,
  TerminalServer,
} from "../../kernel/server.js";
import {
  PROGRESS_ABSENT,
  SessionAPIError,
  type SessionAPI,
  type SessionErrorCode,
  type SessionInfo,
  type StatusRecord,
} from "./model.js";

/** A call whose answer was lost goes out again after a pause that doubles from the first,
 *  as long as the next one would not begin past the second. The server does each of them
 *  once, however often it comes. */
const RESEND_FIRST_MS = 500;
const RESEND_MAX_MS = 8000;

/** How long a restoring server is left alone when it does not say itself. */
const RESTORING_MS = 1000;
const CREATE = "create";

/** A sound heard late is wrong: a page that slept plays none from before. */
const SOUND_LATE_MS = 10_000;

/** The line of the moves, which no terminal's id can be. */
const MOVES = "";

/** What this page's words for a refusal are kept under. */
const CODES: ReadonlyMap<string | undefined, SessionErrorCode> = new Map([
  ["terminal_unknown", "session_unknown"],
  ["terminal_limit", "session_limit"],
  ["terminal_rate_limited", "session_rate_limited"],
  ["terminal_not_ready", "session_not_ready"],
  ["terminal_order_stale", "session_order_stale"],
  ["terminal_close_unsaved", "session_close_unsaved"],
  ["terminals_restoring", "session_restoring"],
  ["terminals_stopping", "session_shutting_down"],
  ["cross_origin_refused", "cross_origin_refused"],
]);

/** What a server can wait for that does not end by itself. */
export const NEEDS_A_PERSON: ReadonlySet<string | undefined> = new Set(["failed", "settings"]);

/** A refusal with what the server waits for: a `not_ready_reason` of `TerminalRows`. */
export class WaitingServerError extends SessionAPIError {
  constructor(
    operation: string,
    status: number,
    retryAfterMs: number | undefined,
    code: SessionErrorCode | undefined,
    readonly waitsFor: string | undefined,
  ) {
    super(operation, status, retryAfterMs, code);
  }
}

/** What a program said once, in the form the notifier and the sound player take. */
export interface Saying {
  readonly id: string;
  readonly notification: string | undefined;
  readonly notificationSeq: number;
  readonly sound: unknown;
  readonly soundSeq: number;
  /** The occurrence of the terminal's status that it belongs to. */
  readonly statusSeq: number;
}

interface LiveHandlers {
  /** The list as it is now. */
  list(rows: readonly StatusRecord[]): void;
  /** The list that was just told could not be read for a while. */
  back(): void;
  said(m: Saying): void;
  /** The list is not there yet: the saved terminals come back, once the server has what it
   *  waits for. */
  restoring(waitsFor: string | undefined): void;
  /** Nobody may see the terminals until the person has signed in again. */
  away(): void;
}

interface LiveTerminals extends SessionAPI {
  /** Begins to read. Call it once, before any call of the API. */
  start(on: LiveHandlers): void;
  /** Reads both lists now, or as soon as the server answers: a connection to it broke, which
   *  the line that tells of changes can take half a minute to notice. */
  again(): void;
}

type Rows = readonly StatusRecord[];

/** One thing this page asked for, as it changes the list until the list has it. */
interface Own {
  readonly on: (rows: Rows) => Rows;
  answered: boolean;
}

/** What became of a call whose answer was lost: done or overtaken, still to do, or nobody
 *  can say because the server is away. */
type Stands = "settled" | "open" | "away";

type Lists = TerminalServer["lists"];

export function createLiveTerminals(
  { calls, lists, signedOut, mayKeepLines }: TerminalServer,
  win: Window & typeof globalThis,
  signal: AbortSignal,
): LiveTerminals {
  let on: LiveHandlers | undefined;
  let shown: ReturnType<Lists["show"]> | undefined;
  let sayings: typeof shown;
  let last: Rows = [];
  let known = false;
  let restoring = false;
  let waitsFor: string | undefined;
  let failed = false;
  // Goes up when the server or the account takes the list back: nothing of before counts then.
  let era = 0;
  let refusal: number | undefined;
  let limit = 0;
  const whole: (() => void)[] = [];
  // The id of a terminal that was asked for and that neither an answer nor a list has
  // confirmed: asking again with it cannot open a second one.
  let wanted: string | undefined;
  const own = new Set<Own>();
  // Those answered before the read under way began: that read has them.
  let readBack: readonly Own[] = [];
  // What was closed while a create was on its way: the late answer to a create does not
  // bring a terminal back that somebody has closed since.
  let creating = 0;
  const closed = new Set<string>();

  function view(): SessionInfo[] {
    let rows = last;
    for (const o of own) {
      rows = o.on(rows);
    }
    return rows.map((r, order) => ({ ...r, order }));
  }
  function tell(): void {
    if (!signal.aborted) {
      on?.list(view());
    }
  }
  function drawList(data: TerminalRows): void {
    refusal = undefined;
    if (data.restoring) {
      // What is shown stays until the list is there.
      if (!restoring || waitsFor !== data.not_ready_reason) {
        restoring = true;
        waitsFor = data.not_ready_reason;
        on?.restoring(waitsFor);
      }
      return;
    }
    restoring = false;
    waitsFor = undefined;
    mayKeepLines?.(data.kept_in_browser !== false);
    const before = view();
    for (const o of readBack) {
      own.delete(o);
    }
    last = data.terminals.map(recordOf);
    limit = data.limit ?? 0;
    known = true;
    if (last.some((r) => r.id === wanted)) {
      wanted = undefined;
    }
    const now = new Set(view().map((r) => r.id));
    for (const { id } of before) {
      if (!now.has(id)) {
        noteClosed(id);
      }
    }
    tell();
    if (failed) {
      failed = false;
      on?.back();
    }
    settled();
  }
  function noteClosed(id: string): void {
    if (creating > 0) {
      closed.add(id);
    }
  }
  function settled(): void {
    for (const done of whole.splice(0)) {
      done();
    }
  }

  let run: string | undefined;
  let heard = 0;
  let told = 0;
  let answeredAt = NaN;
  function drawSayings(data: TerminalSayings): void {
    if (run !== data.run) {
      // What was said before the page came is not news. What a new run says is.
      heard = run === undefined ? data.last : 0;
      run = data.run;
    }
    for (const m of data.messages) {
      if (m.number > heard) {
        told += 1;
        on?.said({
          id: m.id,
          notification: m.text,
          notificationSeq: told,
          sound: answeredAt - Date.parse(m.at) > SOUND_LATE_MS ? undefined : m.notes,
          soundSeq: told,
          statusSeq: m.status_seq,
        });
      }
    }
    heard = data.last;
  }

  async function fresh(): Promise<void> {
    const r = await shown?.now();
    if (r?.ok !== true) {
      throw refusal === undefined
        ? new Error("web-terminal-ui: the list of terminals could not be read")
        : new SessionAPIError("list", refusal);
    }
  }

  // After a lost answer `stands` says what became of the call, where sending it again could
  // undo what somebody else has done since.
  async function send<T>(
    operation: string,
    call: () => Promise<ServerAnswer<T>>,
    stands?: () => Promise<Stands>,
  ): Promise<T | undefined> {
    const mine = era;
    let began = win.Date.now();
    let a = await call();
    for (let pause = RESEND_FIRST_MS; ; pause *= 2) {
      if (era !== mine) {
        throw takenBack(operation);
      }
      if (a.ok) {
        return a.data;
      }
      const isWaiting = a.code === "terminals_restoring" && !NEEDS_A_PERSON.has(waitsFor);
      if (isWaiting && operation !== CREATE && !signal.aborted) {
        // The server takes it once its saved terminals are back. Who creates one is told to wait.
        await wait(win, a.retryAfterMs ?? RESTORING_MS, signal);
        began = win.Date.now();
        pause = RESEND_FIRST_MS / 2;
        a = await call();
        continue;
      }
      const lost =
        a.code === undefined &&
        (a.status >= 500 ||
          (a.status === 0 && a.failure !== "invalid" && a.failure !== "cancelled"));
      if (!lost || signal.aborted || win.Date.now() + pause - began > RESEND_MAX_MS) {
        throw a.status === 0
          ? new Error(`web-terminal-ui: session ${operation} got no answer`)
          : new WaitingServerError(
              operation,
              a.status,
              a.retryAfterMs,
              CODES.get(a.code),
              a.envelope?.reason ?? waitsFor,
            );
      }
      await wait(win, pause, signal);
      const now = (await stands?.()) ?? "open";
      if (now === "settled") {
        return undefined;
      }
      if (now === "open") {
        a = await call();
      }
    }
  }

  /** `stands` for a change of a terminal: `at` reads from the rows what the change is about.
   *  Another value than the page has shown since it asked is somebody else's, and stays. */
  function standing(at: (rows: Rows) => string | undefined, to: string): () => Promise<Stands> {
    const before = new Set([at(last), at(view())]);
    return async () => {
      try {
        await fresh();
      } catch {
        return "away";
      }
      const now = at(last);
      return now !== to && before.has(now) ? "open" : "settled";
    };
  }

  // One change of a terminal is on its way at a time, so an older name never arrives after
  // a newer one. All moves share one line, since each depends on where the others stand.
  const lines = new Map<string, Promise<unknown>>();
  function inLine<T>(line: string, f: () => Promise<T>): Promise<T> {
    const mine = (lines.get(line) ?? Promise.resolve()).then(f, f);
    lines.set(line, mine);
    const done = (): void => {
      if (lines.get(line) === mine) {
        lines.delete(line);
      }
    };
    mine.then(done, done);
    return mine;
  }

  /** Asks for a change that is shown at once, until a read has it or the server refuses. */
  async function change(
    operation: string,
    line: string,
    call: () => Promise<ServerAnswer<unknown>>,
    onRows: Own["on"],
    stands?: () => Promise<Stands>,
  ): Promise<void> {
    const mine: Own = { on: onRows, answered: false };
    own.add(mine);
    try {
      await inLine(line, () => send(operation, call, stands));
      mine.answered = true;
    } catch (err) {
      if (err instanceof SessionAPIError && err.code === "session_close_unsaved") {
        mine.answered = true; // it is closed, and only a restart could bring it back
      } else {
        own.delete(mine);
        tell();
      }
      throw err;
    } finally {
      void shown?.now();
    }
  }

  const api: SessionAPI = {
    limit: () => limit,
    async complete() {
      // What is known is of now, since every change is read.
      if (!known || failed) {
        await fresh();
      }
      const mine = era;
      if (restoring) {
        await new Promise<void>((resolve) => {
          whole.push(resolve);
        });
      }
      if (era !== mine) {
        throw takenBack("list");
      }
      return view();
    },
    async list() {
      await fresh();
      if (restoring) {
        throw new WaitingServerError("list", 503, undefined, "session_restoring", waitsFor);
      }
      return view();
    },
    async create(ifNone = false) {
      const askedBefore = wanted !== undefined;
      const id = (wanted ??= newId(win));
      creating += 1;
      // With its short name, by which the page's address names it at once.
      let got: { readonly id: string; readonly alias?: string };
      let here: boolean;
      try {
        const answer = await send(CREATE, () =>
          calls.terminalsCreate({ body: ifNone ? { id, if_none: true } : { id } }),
        );
        got = answer ?? { id };
        here = !closed.has(got.id);
      } catch (err) {
        // It was opened after all, and somebody has closed it since.
        if (err instanceof SessionAPIError && err.code === "session_unknown") {
          forget(id);
          if (askedBefore) {
            return await api.create(ifNone);
          }
        }
        throw err;
      } finally {
        creating -= 1;
        if (creating === 0) {
          closed.clear();
        }
      }
      forget(id);
      const row: SessionInfo = {
        ...got,
        title: "",
        status: "",
        createdAt: new win.Date().toISOString(),
      };
      if (here) {
        own.add({
          on: (rows) => (rows.some((r) => r.id === got.id) ? rows : [...rows, row]),
          answered: true,
        });
      }
      void shown?.now();
      return view().find((r) => r.id === got.id) ?? row;
    },
    close(id) {
      noteClosed(id);
      return change(
        "close",
        id,
        async () => {
          const a = await calls.terminalsClose({ id });
          return !a.ok && a.code === "terminal_unknown"
            ? { ok: true, data: undefined, headers: a.headers ?? new win.Headers() }
            : a;
        },
        (rows) => rows.filter((r) => r.id !== id),
      );
    },
    setPinnedTitle: rename,
    clearPinnedTitle: (id) => rename(id, ""),
    setOrder(ids, id) {
      const before = ids[ids.indexOf(id) + 1];
      return change(
        "set order",
        MOVES,
        () => calls.terminalsMove({ id, body: before === undefined ? {} : { before } }),
        (rows) => moved(rows, id, before),
        standing((rows) => placeOf(rows, id), before ?? ""),
      );
    },
    async markSeen(id, seq) {
      const program = last.find((r) => r.id === id)?.program ?? "";
      await send("mark seen", () =>
        calls.terminalsSeen({ id, body: { program, status_seq: seq } }, { keepalive: true }),
      );
    },
  };
  function forget(id: string): void {
    if (wanted === id) {
      wanted = undefined;
    }
  }
  function rename(id: string, name: string): Promise<void> {
    return change(
      "set pinned title",
      id,
      () => calls.terminalsRename({ id, body: { name } }),
      (rows) => rows.map((r) => (r.id === id ? { ...r, pinnedTitle: name } : r)),
      standing((rows) => rows.find((r) => r.id === id)?.pinnedTitle, name),
    );
  }

  return {
    ...api,
    orphansStay: true,
    again() {
      void shown?.now();
      void sayings?.now();
    },
    start(handlers) {
      on = handlers;
      shown = lists.show<TerminalRows>({
        async read(o) {
          const mine = era;
          const after = [...own].filter((x) => x.answered);
          const a = await calls.terminalsAll(o);
          if (era !== mine) {
            return { ok: false, status: 0 };
          }
          readBack = after;
          if (a.ok) {
            return a;
          }
          failed = true;
          if (a.code !== undefined && a.status === 403 && last.length > 0) {
            last = []; // the person is still there, and may not see them any more
            tell();
          }
          if (a.code === undefined) {
            // No answer, or one of a proxy while the server is away: it takes nothing back.
            return { ok: false, status: 0 };
          }
          refusal = a.status;
          return a;
        },
        draw: drawList,
        clear() {
          era += 1;
          // The page is covered until the same person is back, and then this list is read
          // anew. Without its tabs it would try to open one.
          const isOver = signedOut !== undefined && refusal !== 403;
          last = isOver ? view() : [];
          own.clear();
          readBack = [];
          wanted = undefined;
          known = restoring = false;
          waitsFor = undefined;
          if (isOver) {
            on?.away();
            if (refusal === undefined) {
              // Without a read nobody knows yet whether the person has gone or only the right.
              void shown?.now();
            }
          }
          tell();
          settled();
        },
      });
      sayings = lists.show<TerminalSayings>({
        async read(o) {
          const a = await calls.terminalsMessages(o);
          answeredAt = Date.parse(a.headers?.get("Date") ?? "");
          return a;
        },
        draw: drawSayings,
        clear: () => undefined,
      });
      signal.addEventListener("abort", () => {
        shown?.stop();
        sayings?.stop();
        settled();
      });
    },
  };
}

function recordOf(t: TerminalRows["terminals"][number]): StatusRecord {
  return {
    id: t.id,
    createdAt: t.created_at,
    alias: t.alias,
    program: t.program,
    title: t.title,
    pinnedTitle: t.name,
    status: t.status,
    statusSeq: t.status_seq,
    seenSeq: t.seen_seq,
    reportsActivity: t.reports_activity,
    progressValue: t.progress ?? PROGRESS_ABSENT,
    activity: t.activity ?? "",
    activityCount: t.activity_count,
  };
}

function takenBack(operation: string): Error {
  return new Error(`web-terminal-ui: the list was taken back during session ${operation}`);
}

/** Which terminal `id` stands before, "" at the end, undefined where it is gone. */
function placeOf(rows: Rows, id: string): string | undefined {
  const at = rows.findIndex((r) => r.id === id);
  return at < 0 ? undefined : (rows[at + 1]?.id ?? "");
}

function moved(rows: Rows, id: string, before: string | undefined): Rows {
  const row = rows.find((r) => r.id === id);
  const rest = rows.filter((r) => r.id !== id);
  const at = before === undefined ? rest.length : rest.findIndex((r) => r.id === before);
  return row === undefined || at < 0 ? rows : [...rest.slice(0, at), row, ...rest.slice(at)];
}

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** An id for a new terminal: 16 characters, 80 random bits. */
function newId(win: Window & typeof globalThis): string {
  const bytes = win.crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => ID_ALPHABET[b % 32]).join("");
}

function wait(win: Window, ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      win.clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = win.setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}
