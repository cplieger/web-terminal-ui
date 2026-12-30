const PATIENCE_MS = 1000;
const now = performance.now.bind(performance);
const nextTask = (): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, 0));

/** Waits until `pred` holds, and gives up after `tries` turns and a second: engines differ
 *  in how long a turn takes, and a busy machine in how much of one the page gets. */
export async function until(
  pred: () => boolean,
  tries = 40,
  turn: () => Promise<unknown> = nextTask,
): Promise<void> {
  const began = now();
  for (let i = 0; !pred() && (i < tries || now() - began < PATIENCE_MS); i++) {
    await turn();
  }
}

/** Lets `n` turns pass. */
export async function turns(n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    await nextTask();
  }
}
