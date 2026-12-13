/** Run a consumer's `announce` or `toast` handler. One that throws is logged
 *  and yields `undefined`, so it cannot abort the transition that called it. */
export function consumerCall<T>(handler: "announce" | "toast", call: () => T): T | undefined {
  try {
    return call();
  } catch (err) {
    console.error(`web-terminal-ui: ${handler} handler failed`, err);
    return undefined;
  }
}
