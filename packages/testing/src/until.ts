/**
 * Waits for something to become true, or fails saying what it was waiting for.
 *
 * Used wherever a test has to observe a process it does not drive: a worker
 * picking a job off a queue, a connection pool noticing that its server came
 * back. The alternative - a fixed sleep - is the thing that makes an
 * integration suite both slow and flaky, because the sleep that is long enough
 * on the slowest machine is wasted on every other run.
 *
 * `what` is mandatory rather than optional because the message is the entire
 * value of this helper on the day it fails in CI. "Timed out after 15000ms" is
 * not a bug report; "waiting for: the second worker to pick up the job" is.
 */
export async function until(
  what: string,
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    if (await predicate()) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `Timed out after ${String(timeoutMs)}ms waiting for: ${what}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
