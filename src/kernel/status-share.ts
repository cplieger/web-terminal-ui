// One status stream per path for the whole page, shared by every subscriber:
// the server caps its stream subscribers, so two features that both want the
// live session set must not cost two connections.

import type {
  SessionStatus,
  StatusStream,
  StatusStreamCallbacks,
} from "@cplieger/web-terminal-engine";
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
  /** Open a fresh stream per path at once, for the same subscribers, whose
   *  `onOpen` fires when it opens. Until then the replaced stream keeps
   *  forwarding its events with `sound` and `soundSeq` removed, and its errors
   *  not at all; the fresh stream's open or first error closes it. A failed
   *  open closes it at once and is handled as in `restore()`. An event the
   *  replaced stream has not delivered when the fresh one opens is lost, as
   *  across any reconnect. Does nothing while suspended. */
  reopen(): void;
  /** Close every stream. A later unsubscribe releases nothing and throws nothing. */
  dispose(): void;
}

/** One path's subscribers, which outlive any one stream across suspend and
 *  restore. */
interface SharedStream {
  readonly subscribers: Set<StatusStreamCallbacks>;
  stream: StatusStream | undefined;
  /** The stream a `reopen()` replaced, still open until `stream` opens. */
  draining: StatusStream | undefined;
  opened: boolean;
}

function withoutSound(status: SessionStatus): SessionStatus {
  if (status.sound === undefined && status.soundSeq === undefined) {
    return status;
  }
  const { sound: _sound, soundSeq: _soundSeq, ...rest } = status;
  return rest;
}

function retire(shared: SharedStream): void {
  shared.draining?.close();
  shared.draining = undefined;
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

  // A stream's callbacks act only while it is its entry's current or draining
  // stream, checked before any subscriber runs: a callback queued before a
  // freeze or a close, or on a replaced stream after it retires, must not reach
  // a subscriber.
  function open(path: string, shared: SharedStream): void {
    const self: { stream?: StatusStream } = {};
    const current = (): boolean => self.stream !== undefined && shared.stream === self.stream;
    const draining = (): boolean => self.stream !== undefined && shared.draining === self.stream;
    self.stream = connect(path, {
      onOpen() {
        if (current()) {
          retire(shared);
          shared.opened = true;
          fanOut(shared.subscribers, (cb) => cb.onOpen?.());
        }
      },
      onStatus(status) {
        const forwarded = current() ? status : draining() ? withoutSound(status) : undefined;
        if (forwarded) {
          fanOut(shared.subscribers, (cb) => {
            cb.onStatus(forwarded);
          });
        }
      },
      onError() {
        if (current()) {
          // A refused open (the server's subscriber cap) frees the slot the
          // draining stream holds, so the retry can take it.
          retire(shared);
          fanOut(shared.subscribers, (cb) => cb.onError?.());
        }
      },
    });
    shared.stream = self.stream;
  }

  function openAll(): void {
    for (const [path, shared] of streams) {
      try {
        open(path, shared);
      } catch (err) {
        retire(shared);
        shared.stream = undefined;
        shared.opened = false;
        console.error("web-terminal-ui: status stream failed to open", path, err);
        fanOut(shared.subscribers, (cb) => cb.onError?.());
      }
    }
  }

  function closeAll(): void {
    for (const shared of streams.values()) {
      retire(shared);
      shared.stream?.close();
      shared.stream = undefined;
      shared.opened = false;
    }
  }

  function entry(path: string): SharedStream {
    let shared = streams.get(path);
    if (!shared) {
      shared = { subscribers: new Set(), stream: undefined, draining: undefined, opened: false };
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
          retire(shared);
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
      for (const shared of streams.values()) {
        retire(shared);
        shared.draining = shared.stream;
        shared.stream = undefined;
      }
      openAll();
    },
    dispose() {
      for (const shared of streams.values()) {
        shared.subscribers.clear();
        retire(shared);
        shared.stream?.close();
        shared.stream = undefined;
      }
      streams.clear();
    },
  };
}
