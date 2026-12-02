// One status stream per path for the whole page, shared by every subscriber:
// the server caps its stream subscribers, so two features that both want the
// live session set must not cost two connections.

import type { StatusStream, StatusStreamCallbacks } from "@cplieger/web-terminal-engine";
import type { Unsubscribe } from "./types.js";

/** Opens the server's status stream at a path; the engine's `connectStatusStream`
 *  in production. */
type StatusConnector = (path: string, callbacks: StatusStreamCallbacks) => StatusStream;

/** The shell's shared status streams. */
export interface StatusShare {
  /** Subscribe to the stream at `path`. The first subscriber opens it, the last
   *  one's unsubscribe closes it; a subscriber joining a stream that has already
   *  opened has its `onOpen` called at once, since the stream carries only future
   *  changes and that subscriber missed the open it would resync on. A callback
   *  that throws is logged and never propagated, from this call as from the stream.
   *  When the path has no stream, because its last open threw, this call opens
   *  it; a throw from that open propagates and leaves this subscriber out. */
  subscribe(path: string, callbacks: StatusStreamCallbacks): Unsubscribe;
  /** The page is freezing or leaving: close every stream and forward nothing a
   *  closed stream still delivers. Subscriptions stay. Idempotent. */
  suspend(): void;
  /** Reopen each subscribed path after `suspend()`, for the same subscribers,
   *  whose `onOpen` fires when the fresh stream opens. A path whose open throws
   *  calls its subscribers' `onError` and opens again on its next `subscribe`;
   *  the other paths open regardless. Does nothing unless suspended. */
  restore(): void;
  /** Close every stream and open a fresh one per path at once, for the same
   *  subscribers, forwarding nothing the closed streams still deliver; a failed
   *  open is handled as in `restore()`. Does nothing while suspended. */
  reopen(): void;
  /** Close every stream. A later unsubscribe releases nothing and throws nothing. */
  dispose(): void;
}

/** One path's subscribers, which outlive any one stream across suspend and
 *  restore. */
interface SharedStream {
  readonly subscribers: Set<StatusStreamCallbacks>;
  stream: StatusStream | undefined;
  opened: boolean;
}

function deliver(cb: StatusStreamCallbacks, call: (cb: StatusStreamCallbacks) => void): void {
  try {
    call(cb);
  } catch (err) {
    console.error("web-terminal-ui: status stream subscriber threw", err);
  }
}

function fanOut(
  subscribers: Set<StatusStreamCallbacks>,
  call: (cb: StatusStreamCallbacks) => void,
): void {
  for (const cb of [...subscribers]) {
    deliver(cb, call);
  }
}

export function createStatusShare(connect: StatusConnector): StatusShare {
  const streams = new Map<string, SharedStream>();
  let suspended = false;
  // Raised by suspend(), reopen() and dispose(). A stream's callbacks forward only while
  // the generation they opened under is current: a callback the browser queued
  // before a freeze must not reach a subscriber after the return.
  let generation = 0;

  function open(path: string, shared: SharedStream): void {
    const gen = generation;
    const live = (): boolean => gen === generation;
    shared.stream = connect(path, {
      onOpen() {
        if (live()) {
          shared.opened = true;
          fanOut(shared.subscribers, (cb) => cb.onOpen?.());
        }
      },
      onStatus(status) {
        if (live()) {
          fanOut(shared.subscribers, (cb) => {
            cb.onStatus(status);
          });
        }
      },
      onError() {
        if (live()) {
          fanOut(shared.subscribers, (cb) => cb.onError?.());
        }
      },
    });
  }

  function openAll(): void {
    for (const [path, shared] of streams) {
      try {
        open(path, shared);
      } catch (err) {
        shared.stream = undefined;
        console.error("web-terminal-ui: status stream failed to open", path, err);
        fanOut(shared.subscribers, (cb) => cb.onError?.());
      }
    }
  }

  function closeAll(): void {
    generation += 1;
    for (const shared of streams.values()) {
      shared.stream?.close();
      shared.stream = undefined;
      shared.opened = false;
    }
  }

  function entry(path: string): SharedStream {
    let shared = streams.get(path);
    if (!shared) {
      shared = { subscribers: new Set(), stream: undefined, opened: false };
      streams.set(path, shared);
    }
    return shared;
  }

  return {
    subscribe(path, callbacks) {
      const shared = entry(path);
      shared.subscribers.add(callbacks);
      if (!suspended && !shared.stream) {
        try {
          open(path, shared);
        } catch (err) {
          shared.subscribers.delete(callbacks);
          if (shared.subscribers.size === 0) {
            streams.delete(path);
          }
          throw err;
        }
      }
      if (shared.opened) {
        deliver(callbacks, (cb) => cb.onOpen?.());
      }
      return () => {
        shared.subscribers.delete(callbacks);
        if (shared.subscribers.size > 0) {
          return;
        }
        if (streams.get(path) === shared) {
          streams.delete(path);
          shared.stream?.close();
          shared.stream = undefined;
        }
      };
    },
    suspend() {
      if (suspended) {
        return;
      }
      suspended = true;
      closeAll();
    },
    restore() {
      if (!suspended) {
        return;
      }
      suspended = false;
      openAll();
    },
    reopen() {
      if (suspended) {
        return;
      }
      closeAll();
      openAll();
    },
    dispose() {
      generation += 1;
      for (const shared of streams.values()) {
        shared.subscribers.clear();
        shared.stream?.close();
        shared.stream = undefined;
      }
      streams.clear();
    },
  };
}
