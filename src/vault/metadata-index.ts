/**
 * SQLite metadata index over the vault (decision #15A).
 *
 * Schema mirrors the Python version. Curator updates this on every
 * successful promote (atomic with the file moves). Phase 2+ agents query
 * it for historical context instead of scanning the vault directory.
 *
 * If the DB file is missing or corrupt, the index can be rebuilt from
 * the filesystem with `MetadataIndex.rebuild()`.
 */

import { mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

import { parseFrontmatter } from "../renderers/frontmatter.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS notes (
    path TEXT PRIMARY KEY,
    kp_type TEXT NOT NULL,
    kp_schema_version INTEGER NOT NULL,
    project TEXT NOT NULL,
    created TEXT NOT NULL,
    updated TEXT NOT NULL,
    tags TEXT,
    outbound_links TEXT,
    inbound_links TEXT,
    short_summary TEXT
);

CREATE INDEX IF NOT EXISTS idx_notes_type ON notes (kp_type);
CREATE INDEX IF NOT EXISTS idx_notes_project ON notes (project);

CREATE TABLE IF NOT EXISTS backlinks (
    source_path TEXT NOT NULL,
    target_path TEXT NOT NULL,
    PRIMARY KEY (source_path, target_path)
);

CREATE INDEX IF NOT EXISTS idx_backlinks_target ON backlinks (target_path);
`;

export interface NoteRow {
  path: string;
  kp_type: string;
  kp_schema_version: number;
  project: string;
  created: string;
  updated: string;
  tags: string;
  outbound_links: string;
  inbound_links: string;
  short_summary: string | null;
}

export interface UpsertNoteArgs {
  path: string;
  kp_type: string;
  kp_schema_version: number;
  project: string;
  created: string; // ISO datetime
  updated: string;
  tags: string[];
  outbound_links: string[];
  short_summary?: string;
}

export class MetadataIndex {
  private readonly db: Database.Database;

  constructor(public readonly dbPath: string) {
    mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(SCHEMA);
  }

  // ---------- writes ----------

  upsertNote(args: UpsertNoteArgs): void {
    // We update the metadata row + refresh outbound→backlinks atomically
    // in a single transaction so concurrent reads never see partial state.
    const tx = this.db.transaction((a: UpsertNoteArgs) => {
      this.db
        .prepare(
          `
          INSERT INTO notes
            (path, kp_type, kp_schema_version, project, created, updated, tags,
             outbound_links, inbound_links, short_summary)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(path) DO UPDATE SET
            kp_type = excluded.kp_type,
            kp_schema_version = excluded.kp_schema_version,
            project = excluded.project,
            updated = excluded.updated,
            tags = excluded.tags,
            outbound_links = excluded.outbound_links,
            short_summary = excluded.short_summary
          `,
        )
        .run(
          a.path,
          a.kp_type,
          a.kp_schema_version,
          a.project,
          a.created,
          a.updated,
          JSON.stringify(a.tags),
          JSON.stringify(a.outbound_links),
          JSON.stringify([]),
          a.short_summary ?? "",
        );

      this.db.prepare("DELETE FROM backlinks WHERE source_path = ?").run(a.path);
      const insertBacklink = this.db.prepare(
        "INSERT OR IGNORE INTO backlinks (source_path, target_path) VALUES (?, ?)",
      );
      for (const target of a.outbound_links) {
        insertBacklink.run(a.path, target);
      }
    });
    tx(args);
  }

  deleteNote(notePath: string): void {
    const tx = this.db.transaction((p: string) => {
      this.db.prepare("DELETE FROM notes WHERE path = ?").run(p);
      this.db.prepare("DELETE FROM backlinks WHERE source_path = ?").run(p);
      this.db.prepare("DELETE FROM backlinks WHERE target_path = ?").run(p);
    });
    tx(notePath);
  }

  // ---------- reads ----------

  getNote(notePath: string): NoteRow | null {
    const row = this.db.prepare("SELECT * FROM notes WHERE path = ?").get(notePath);
    return (row as NoteRow | undefined) ?? null;
  }

  listNotesByType(kp_type: string, project?: string, limit?: number): NoteRow[] {
    let sql = "SELECT * FROM notes WHERE kp_type = ?";
    const params: (string | number)[] = [kp_type];
    if (project !== undefined) {
      sql += " AND project = ?";
      params.push(project);
    }
    sql += " ORDER BY updated DESC";
    if (limit !== undefined) {
      sql += " LIMIT ?";
      params.push(limit);
    }
    return this.db.prepare(sql).all(...params) as NoteRow[];
  }

  backlinksTo(targetPath: string): string[] {
    const rows = this.db
      .prepare("SELECT source_path FROM backlinks WHERE target_path = ?")
      .all(targetPath) as { source_path: string }[];
    return rows.map((r) => r.source_path);
  }

  allPaths(): Set<string> {
    const rows = this.db.prepare("SELECT path FROM notes").all() as { path: string }[];
    return new Set(rows.map((r) => r.path));
  }

  // ---------- maintenance ----------

  /**
   * Rescan the vault and rebuild rows for any pipeline-produced notes.
   * Returns the number of notes indexed.
   */
  rebuild(vaultRoot: string, projectFolder: string): number {
    const tx = this.db.transaction(() => {
      this.db.exec("DELETE FROM notes; DELETE FROM backlinks;");
    });
    tx();

    const scanRoot = path.join(vaultRoot, projectFolder);
    let count = 0;
    if (!safeExists(scanRoot)) return 0;

    for (const mdPath of walkMarkdown(scanRoot)) {
      let text: string;
      try {
        text = readFileSync(mdPath, "utf-8");
      } catch {
        continue;
      }
      const [fm, body] = parseFrontmatter(text);
      if (!fm || fm["generated_by"] !== "knowledge-pipeline") continue;

      const rel = path.relative(vaultRoot, mdPath).replaceAll(path.sep, "/");
      const outbound = MetadataIndex.extractWikilinks(body);

      const created = String(fm["created"] ?? "");
      const updated = String(fm["updated"] ?? "");
      if (!created || !updated) continue;

      this.upsertNote({
        path: rel,
        kp_type: String(fm["kp_type"] ?? ""),
        kp_schema_version: Number(fm["kp_schema_version"] ?? 1),
        project: String(fm["project"] ?? ""),
        created,
        updated,
        tags: Array.isArray(fm["tags"]) ? (fm["tags"] as string[]) : [],
        outbound_links: outbound,
      });
      count += 1;
    }
    return count;
  }

  /** Find [[wikilink]] targets. Strips display text after `|`. */
  static extractWikilinks(text: string): string[] {
    const results: string[] = [];
    const re = /\[\[([^\]\|]+)(?:\|[^\]]*)?\]\]/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      const target = (match[1] ?? "").trim();
      if (target && !results.includes(target)) {
        results.push(target);
      }
    }
    return results;
  }

  close(): void {
    this.db.close();
  }
}

function safeExists(p: string): boolean {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
}

function* walkMarkdown(root: string): IterableIterator<string> {
  const stack = [root];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        yield full;
      }
    }
  }
}
