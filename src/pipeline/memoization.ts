/**
 * Stage-keyed memoization (decision #6A).
 *
 * Each pipeline stage is keyed by `<sha>:<stage>`. If a stage was already
 * completed for a given commit, re-runs skip it and reuse the cached output.
 *
 * Phase 1 ships the SQLite backend. The Ruflo backend (Phase 4) will
 * implement the same protocol against Ruflo's persistent memory.
 */

import { mkdirSync } from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memoization (
    sha TEXT NOT NULL,
    stage TEXT NOT NULL,
    output_payload TEXT NOT NULL,
    completed_at TEXT NOT NULL,
    PRIMARY KEY (sha, stage)
);

CREATE INDEX IF NOT EXISTS idx_memoization_completed_at ON memoization (completed_at);
`;

export interface MemoBackend {
  get(sha: string, stage: string): unknown | null;
  set(sha: string, stage: string, payload: unknown): void;
  isDone(sha: string, stage: string): boolean;
  clearSha(sha: string): void;
  evictExpired(ttlDays: number): number;
}

export class SqliteMemoBackend implements MemoBackend {
  private readonly db: Database.Database;

  constructor(dbPath: string) {
    mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(SCHEMA);
  }

  get(sha: string, stage: string): unknown | null {
    const row = this.db
      .prepare("SELECT output_payload FROM memoization WHERE sha = ? AND stage = ?")
      .get(sha, stage) as { output_payload: string } | undefined;
    if (!row) return null;
    return JSON.parse(row.output_payload);
  }

  set(sha: string, stage: string, payload: unknown): void {
    this.db
      .prepare(
        `
        INSERT INTO memoization (sha, stage, output_payload, completed_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT (sha, stage) DO UPDATE SET
          output_payload = excluded.output_payload,
          completed_at = excluded.completed_at
        `,
      )
      .run(sha, stage, JSON.stringify(payload), new Date().toISOString());
  }

  isDone(sha: string, stage: string): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM memoization WHERE sha = ? AND stage = ?")
      .get(sha, stage);
    return row !== undefined;
  }

  clearSha(sha: string): void {
    this.db.prepare("DELETE FROM memoization WHERE sha = ?").run(sha);
  }

  evictExpired(ttlDays: number): number {
    const cutoff = new Date(Date.now() - ttlDays * 24 * 60 * 60 * 1000).toISOString();
    const result = this.db
      .prepare("DELETE FROM memoization WHERE completed_at < ?")
      .run(cutoff);
    return result.changes;
  }

  close(): void {
    this.db.close();
  }
}
