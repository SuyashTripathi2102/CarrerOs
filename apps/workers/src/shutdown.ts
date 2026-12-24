/**
 * The workers' shutdown order. Every worker closes first, and BullMQ's close waits for that
 * worker's in-flight jobs (a crawl, its sync and its afterSync included); only then are the
 * resources those jobs used closed, one at a time, in the order given (S1, 2026-12-22: the
 * SmartRecruiters cursor connection).
 */
export async function closeWorkersThenResources(
  workers: { close(): Promise<void> }[],
  resources: (() => Promise<void>)[],
): Promise<void> {
  await Promise.all(workers.map((w) => w.close()));
  for (const close of resources) await close();
}

/**
 * The SIGTERM/SIGINT handler's body: close in order, then exit 0. If a worker fails to close,
 * the resources are left open (something may still use them) and the process exits 1 at once.
 * Before 2026-12-24 such a failure became an unhandled rejection, and the process guard swallows
 * transport faults (ECONNREFUSED and the like), so an unreachable Redis at shutdown could leave
 * the process running after the signal.
 */
export async function shutdownWorkers(
  workers: { close(): Promise<void> }[],
  resources: (() => Promise<void>)[],
  exit: (code: number) => void = (code) => process.exit(code),
  log: Pick<Console, 'error'> = console,
): Promise<void> {
  try {
    await closeWorkersThenResources(workers, resources);
  } catch (err) {
    log.error(
      '[shutdown] a worker did not close cleanly; exiting without closing what it used',
      err,
    );
    exit(1);
    return;
  }
  exit(0);
}
