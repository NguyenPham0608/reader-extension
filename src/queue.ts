// A local model answers one request at a time: the rest wait here, the most urgent first.

/** 0: someone is waiting to hear it (explain, urgent translate, one paragraph); 1: a page being prepared. */
export type Priority = 0 | 1;

interface Job {
  priority: Priority;
  signal?: AbortSignal;
  start: () => void;
  /** Stop it to make way for something more urgent; it runs again after. */
  preempt?: () => void;
}

export class OneAtATime {
  private readonly levels: Job[][] = [[], []];
  private running: Job | null = null;

  get waiting(): number {
    return this.levels[0].length + this.levels[1].length;
  }

  /**
   * Run `fn` once everything ahead of it is done. Aborting `signal` takes a waiting task out of
   * the queue, or aborts the signal a running task was handed. A priority 1 task that is running
   * when a priority 0 one arrives is stopped and run again afterwards (asking again costs nothing).
   */
  run<T>(priority: Priority, fn: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted) { reject(signal.reason); return; }
      const level = this.levels[priority];
      const job: Job = {
        priority,
        signal,
        start: () => {
          const ctl = new AbortController();
          let preempted = false;
          job.preempt = () => { preempted = true; ctl.abort(); };
          const onAbort = () => ctl.abort(signal!.reason);
          signal?.addEventListener('abort', onAbort, { once: true });
          // (a task that throws at once included)
          new Promise<T>((ok) => ok(fn(ctl.signal))).then(resolve, (e) => {
            if (preempted && !signal?.aborted) level.unshift(job); // first in line again at its level
            else reject(e);
          }).finally(() => {
            signal?.removeEventListener('abort', onAbort);
            job.preempt = undefined;
            this.running = null;
            this.next();
          });
        },
      };
      level.push(job);
      signal?.addEventListener('abort', () => {
        const i = level.indexOf(job);
        if (i >= 0) { level.splice(i, 1); reject(signal.reason); }
      }, { once: true });
      if (priority === 0 && this.running?.priority === 1) this.running.preempt?.();
      this.next();
    });
  }

  private next() {
    if (this.running) return;
    const job = this.levels[0].shift() ?? this.levels[1].shift();
    if (!job) return;
    this.running = job;
    job.start();
  }
}
