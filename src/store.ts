// What Claude has said about each document, kept on disk in the extension's storage (serve.py
// kept the same in .reader-cache), plus the small concurrency tools the port of it needs.
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

let tmpSeq = 0;

export async function readJson<T = any>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

export async function writeJson(file: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  // Its own name for each writer: two requests for the same answer can finish together.
  const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data));
  await fs.rename(tmp, file);
}

/** One at a time. `tryAcquire` takes it only if it is free. */
export class Mutex {
  private held = false;
  private waiting: (() => void)[] = [];

  tryAcquire(): boolean {
    if (this.held) return false;
    this.held = true;
    return true;
  }

  async acquire(): Promise<void> {
    if (this.tryAcquire()) return;
    await new Promise<void>((resolve) => this.waiting.push(resolve));
  }

  release(): void {
    const next = this.waiting.shift();
    if (next) next(); // handed straight on: still held
    else this.held = false;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}

/** A one-off signal, like Python's threading.Event. */
export class Signal {
  private done = false;
  private resolve!: () => void;
  readonly promise = new Promise<void>((r) => { this.resolve = r; });

  set(): void {
    if (!this.done) { this.done = true; this.resolve(); }
  }

  /** Resolves when set, or after `ms`, whichever comes first. */
  wait(ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([this.promise, new Promise<void>((r) => { timer = setTimeout(r, Math.max(0, ms)); })])
      .finally(() => clearTimeout(timer));
  }
}
