// The server's terminals through the app's own API. Written against the shape of the
// generated client and of the live lists, so that this package needs neither.

/** One terminal of the list. */
interface TerminalRow {
  readonly id: string;
  readonly created_at: string;
  /** A short name for the page's address, which can pass to another terminal. */
  readonly alias: string;
  /** Names the run of the program that `status_seq` and `seen_seq` count for. */
  readonly program: string;
  readonly title: string;
  readonly name: string;
  readonly status: string;
  readonly activity?: string;
  readonly progress?: number;
  readonly activity_count: number;
  readonly status_seq: number;
  readonly seen_seq: number;
  readonly reports_activity: boolean;
}

/** What `terminals.all` answers, in the order each page shows. */
export interface TerminalRows {
  readonly terminals: readonly TerminalRow[];
  /** Saved terminals come back, so the list is not there yet. */
  readonly restoring: boolean;
  /** How many terminals the server keeps at once; 0 or absent is no limit. */
  readonly limit?: number;
  /** `false` where no page may keep a terminal's lines in the browser. See
   *  `TerminalServer.mayKeepLines`. */
  readonly kept_in_browser?: boolean;
  /** What the server waits for while it can open none: `starting`, `installing`, `retrying`,
   *  or `failed`, which does not end by waiting. */
  readonly not_ready_reason?: string;
}

/** What `terminals.messages` answers: what programs said once in the last minute. */
export interface TerminalSayings {
  /** Another one when the server has started again, and the numbers begin anew. */
  readonly run: string;
  readonly last: number;
  readonly messages: readonly {
    readonly at: string;
    readonly id: string;
    readonly number: number;
    readonly status_seq: number;
    readonly text?: string;
    readonly notes?: readonly {
      readonly volume: number;
      readonly duration: number;
      readonly note: number;
    }[];
  }[];
}

/** What a call of the generated client answers. */
export type ServerAnswer<T> =
  | { readonly ok: true; readonly data: T; readonly headers: Headers }
  | {
      readonly ok: false;
      /** 0 when no answer came. */
      readonly status: number;
      readonly failure?: string;
      readonly code?: string;
      /** The answer's error, with the finer reason some codes have. */
      readonly envelope?: { readonly reason?: string };
      readonly retryAfterMs?: number;
      readonly headers?: Headers;
    };

/** The options of a call that this package sets. */
export interface CallOptions {
  readonly signal?: AbortSignal;
  readonly keepalive?: true;
}

/** The functions of your generated client for the rows of the engine's `terminalwire`. */
export interface TerminalCalls {
  terminalsAll(o?: CallOptions): Promise<ServerAnswer<TerminalRows>>;
  terminalsMessages(o?: CallOptions): Promise<ServerAnswer<TerminalSayings>>;
  terminalsCreate(
    args: { readonly body: { id: string; if_none?: boolean } },
    o?: CallOptions,
  ): Promise<ServerAnswer<{ readonly id: string; readonly alias: string }>>;
  terminalsClose(args: { readonly id: string }, o?: CallOptions): Promise<ServerAnswer<unknown>>;
  terminalsRename(
    args: { readonly id: string; readonly body: { name: string } },
    o?: CallOptions,
  ): Promise<ServerAnswer<unknown>>;
  terminalsMove(
    args: { readonly id: string; readonly body: { before?: string } },
    o?: CallOptions,
  ): Promise<ServerAnswer<unknown>>;
  terminalsSeen(
    args: { readonly id: string; readonly body: { program: string; status_seq: number } },
    o?: CallOptions,
  ): Promise<ServerAnswer<unknown>>;
  /** The path of a terminal's socket, undefined for an id that no path can hold. */
  terminalsOpenAddress(args: { readonly id: string }): string | undefined;
  terminalsOpenCheck(
    args: { readonly id: string },
    o?: CallOptions,
  ): Promise<ServerAnswer<unknown>>;
}

/** The page's live lists, as `liveLists` of `@cplieger/httpwire/lists` makes them. */
export interface ServerLists {
  show<T>(list: {
    readonly read: (o: { readonly signal: AbortSignal }) => Promise<ServerAnswer<T>>;
    readonly draw: (data: T) => void;
    readonly clear: () => void;
  }): {
    now(): Promise<
      { readonly ok: true } | { readonly ok: false; readonly why: "refused" | "failed" | "stopped" }
    >;
    stop(): void;
  };
}

/** A server whose terminals are in an API of your app. */
export interface TerminalServer {
  /** Your generated client. Only the functions named here are used. */
  readonly calls: TerminalCalls;
  /** The live lists of your page. The terminal shows two of its own with them. */
  readonly lists: ServerLists;
  /** Called when the server ends a terminal's connection because the sign-in behind it is
   *  over. Cover the page, sign the person in, and resolve: the terminal then connects again.
   *  Without it an ended sign-in looks like a lost connection. */
  readonly signedOut?: () => Promise<void>;
  /** Called with each list the page takes, before its tabs are drawn: whether the server lets
   *  a page keep the lines of its terminals in the browser. With a `persistScrollback` of your
   *  own, save nothing after `false`, and delete what is there. `start` does so by itself. */
  readonly mayKeepLines?: (may: boolean) => void;
}
