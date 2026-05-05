/**
 * Bounded FIFO queue (decision #16A).
 *
 * JSONL-backed file that survives process restarts. Cap defaults to 20.
 * On overflow, oldest entries are dropped and the dropped record is
 * returned alongside the new one.
 *
 * Concurrency model: the post-commit hook appends; the worker pops.
 * Each operation grabs an advisory lock via proper-lockfile.
 */

import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync, fsyncSync, existsSync } from "node:fs";
import path from "node:path";

import lockfile from "proper-lockfile";

export interface QueueEntry {
  sha: string;
  repo_path: string;
  enqueued_at: string;
}

export interface EnqueueResult {
  entry: QueueEntry;
  dropped: QueueEntry | null;
}

async function withLock<T>(filePath: string, fn: () => T): Promise<T> {
  // proper-lockfile creates a sibling .lock file. The retry config is
  // generous so two near-simultaneous post-commit hooks don't fail.
  const release = await lockfile.lock(filePath, {
    retries: { retries: 10, factor: 1.2, minTimeout: 50, maxTimeout: 500 },
    realpath: false,
    stale: 5000,
  });
  try {
    return fn();
  } finally {
    await release();
  }
}

export class PipelineQueue {
  constructor(public readonly filePath: string, public readonly maxDepth = 20) {
    mkdirSync(path.dirname(filePath), { recursive: true });
    if (!existsSync(filePath)) {
      writeFileSync(filePath, "");
    }
  }

  /**
   * Append a new entry. Returns the new entry plus the oldest dropped
   * entry (if the queue overflowed).
   */
  async enqueue(sha: string, repoPath: string): Promise<EnqueueResult> {
    const entry: QueueEntry = {
      sha,
      repo_path: repoPath,
      enqueued_at: new Date().toISOString(),
    };
    return withLock(this.filePath, () => {
      const lines = readLines(this.filePath);
      lines.push(JSON.stringify(entry));
      let dropped: QueueEntry | null = null;
      while (lines.length > this.maxDepth) {
        const droppedLine = lines.shift();
        if (droppedLine !== undefined) {
          try {
            dropped = JSON.parse(droppedLine) as QueueEntry;
          } catch {
            dropped = null;
          }
        }
      }
      writeLinesFsync(this.filePath, lines);
      return { entry, dropped };
    });
  }

  /** Non-destructively look at the head. */
  async peek(): Promise<QueueEntry | null> {
    return withLock(this.filePath, () => {
      const lines = readLines(this.filePath);
      const head = lines[0];
      if (head === undefined) return null;
      return JSON.parse(head) as QueueEntry;
    });
  }

  /** Remove and return the head, or null if empty. */
  async pop(): Promise<QueueEntry | null> {
    return withLock(this.filePath, () => {
      const lines = readLines(this.filePath);
      if (lines.length === 0) return null;
      const head = lines.shift()!;
      writeLinesFsync(this.filePath, lines);
      return JSON.parse(head) as QueueEntry;
    });
  }

  async depth(): Promise<number> {
    return withLock(this.filePath, () => readLines(this.filePath).length);
  }
}

function readLines(filePath: string): string[] {
  const text = readFileSync(filePath, "utf-8");
  return text.split("\n").filter((line) => line.trim().length > 0);
}

function writeLinesFsync(filePath: string, lines: string[]): void {
  const content = lines.length > 0 ? lines.join("\n") + "\n" : "";
  writeFileSync(filePath, content);
  // Match Python's os.fsync() — durability after the write.
  const fd = openSync(filePath, "r");
  try {
    fstatSync(fd);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
