// A local model answers one request at a time: the rest wait here, the most urgent first.

/** 0: someone is waiting to hear it (explain, urgent translate); 1: narrate. */
export type Priority = 0 | 1;

interface Job {
  start: () => void;
  signal?: AbortSignal;
}

export class OneAtATime {
  private readonly levels: Job[][] = [[], []];
  private busy = false;

  get waiting(): number {
    return this.levels[0].length + this.levels[1].length;
  }

  /**
   * Run `fn` once everything ahead of it is done. Aborting `signal` takes a waiting task out of
   * the queue, or aborts the signal a running task was handed.
   */
  run<T>(priority: Priority, fn: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted) { reject(signal.reason); return; }
      const job: Job = {
        signal,
        start: () => {
          const ctl = new AbortController();
          const onAbort = () => ctl.abort(signal!.reason);
          signal?.addEventListener('abort', onAbort, { once: true });
          new Promise<T>((ok) => ok(fn(ctl.signal))).then(resolve, reject).finally(() => { // (a task that throws at once included)
            signal?.removeEventListener('abort', onAbort);
            this.busy = false;
            this.next();
          });
        },
      };
      const level = this.levels[priority];
      level.push(job);
      signal?.addEventListener('abort', () => {
        const i = level.indexOf(job);
        if (i >= 0) { level.splice(i, 1); reject(signal.reason); }
      }, { once: true });
      this.next();
    });
  }

  private next() {
    if (this.busy) return;
    const job = this.levels[0].shift() ?? this.levels[1].shift();
    if (!job) return;
    this.busy = true;
    job.start();
  }
}
