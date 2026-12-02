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
   *  one's unsubscribe closes it. A subscriber joining an opened stream gets
   *  `onOpen` at once, since the stream carries only future changes. A throwing
   *  callback is logged, never propagated. A path with no stream (its last open
   *  threw) is opened here; a throw from that open propagates and leaves this
   *  subscriber out. */
  subscribe(path: string, callbacks: StatusStreamCallbacks): Unsubscribe;
  /** The page is freezing or leaving: close every stream and forward nothing a
   *  closed stream still delivers. Subscriptions stay. Idempotent. */
  suspend(): void;
  /** Reopen each subscribed path after `suspend()`, firing `onOpen` as each opens.
   *  A path whose open throws calls only its subscribers' `onError` and reopens
   *  on the path's next `subscribe`. Does nothing unless suspended. */
  restore(): void;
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

  // A stream's callbacks act only while it is its entry's current stream,
  // checked before any subscriber runs: a callback queued before a freeze or a
  // close must not reach a subscriber.
  function open(path: string, shared: SharedStream): void {
    const self: { stream?: StatusStream } = {};
    const current = (): boolean => self.stream !== undefined && shared.stream === self.stream;
    self.stream = connect(path, {
      onOpen() {
        if (current()) {
          shared.opened = true;
          fanOut(shared.subscribers, (cb) => cb.onOpen?.());
        }
      },
      onStatus(status) {
        if (current()) {
          fanOut(shared.subscribers, (cb) => {
            cb.onStatus(status);
          });
        }
      },
      onError() {
        if (current()) {
          fanOut(shared.subscribers, (cb) => cb.onError?.());
        }
      },
    });
    shared.stream = self.stream;
  }

  // A subscriber's onError can subscribe, unsubscribe or suspend, so each path
  // is checked again before its open: opening a path that already has a stream
  // would orphan that stream's only handle.
  function openAll(): void {
    for (const [path, shared] of [...streams]) {
      if (
        suspended ||
        streams.get(path) !== shared ||
        shared.subscribers.size === 0 ||
        shared.stream
      ) {
        continue;
      }
      try {
        open(path, shared);
      } catch (err) {
        console.error("web-terminal-ui: status stream failed to open", path, err);
        fanOut(shared.subscribers, (cb) => cb.onError?.());
      }
    }
  }

  function closeAll(): void {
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
    dispose() {
      for (const shared of streams.values()) {
        shared.subscribers.clear();
        shared.stream?.close();
        shared.stream = undefined;
      }
      streams.clear();
    },
  };
}
