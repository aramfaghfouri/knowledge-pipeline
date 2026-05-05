/**
 * Stage 1: Sentinel.
 *
 * Deterministic in Phase 1 (no LLM). Wraps RTK-compressed git commands
 * and produces a CommitMeta for downstream stages.
 */

import type { ChangedFile, ChangeType } from "../models/commit.js";
import {
  gitCurrentBranch,
  gitDiffCompressed,
  gitLogOne,
  gitNameStatus,
  gitNumstat,
} from "../rtk-wrapper.js";
import type { CommitMeta } from "./messages.js";

interface ParsedLog {
  sha: string;
  parent_shas: string[];
  author_name: string;
  author_email: string;
  committer_name: string;
  committer_email: string;
  timestamp_iso: string;
  message_subject: string;
  message_body: string;
}

function parseLogOne(text: string): ParsedLog {
  // Format: %H, %P, %an, %ae, %cn, %ce, %aI, %s, %b...--BODYEND--
  const parts = text.split("\n");
  if (parts.length < 8) {
    throw new Error(`Unexpected git log output:\n${JSON.stringify(text)}`);
  }
  const sha = (parts[0] ?? "").trim();
  const parents_raw = (parts[1] ?? "").trim();
  const parent_shas = parents_raw.length > 0 ? parents_raw.split(/\s+/) : [];

  const bodyLines: string[] = [];
  for (const line of parts.slice(8)) {
    if (line.trim() === "--BODYEND--") break;
    bodyLines.push(line);
  }
  return {
    sha,
    parent_shas,
    author_name: parts[2] ?? "",
    author_email: parts[3] ?? "",
    committer_name: parts[4] ?? "",
    committer_email: parts[5] ?? "",
    timestamp_iso: parts[6] ?? "",
    message_subject: parts[7] ?? "",
    message_body: bodyLines.join("\n").trim(),
  };
}

function parseNumstat(text: string): Map<string, [number, number]> {
  const out = new Map<string, [number, number]>();
  for (const line of text.split("\n")) {
    if (line.trim().length === 0) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const adds_s = parts[0] ?? "0";
    const dels_s = parts[1] ?? "0";
    const path = parts.slice(2).join("\t");
    const adds = adds_s === "-" ? 0 : Number.parseInt(adds_s, 10);
    const dels = dels_s === "-" ? 0 : Number.parseInt(dels_s, 10);
    out.set(path, [adds, dels]);
  }
  return out;
}

interface NameStatusEntry {
  change_type: ChangeType;
  rename_from: string | null;
  path: string;
}

function parseNameStatus(text: string): NameStatusEntry[] {
  const entries: NameStatusEntry[] = [];
  const valid: ReadonlySet<string> = new Set(["A", "C", "D", "M", "R", "T", "U"]);
  for (const line of text.split("\n")) {
    if (line.trim().length === 0) continue;
    const parts = line.split("\t");
    const status_raw = parts[0] ?? "";
    // R100 / C75 etc. — first char is the change type, digits are similarity score.
    const m = /^([ACDMRTU])(\d+)?$/.exec(status_raw);
    let change_type: ChangeType;
    if (m && m[1] !== undefined) {
      change_type = m[1] as ChangeType;
    } else {
      const fallback = (status_raw[0] ?? "M");
      change_type = (valid.has(fallback) ? fallback : "M") as ChangeType;
    }
    if (change_type === "R" && parts.length >= 3) {
      entries.push({
        change_type,
        rename_from: parts[1] ?? null,
        path: parts[2] ?? "",
      });
    } else {
      entries.push({
        change_type,
        rename_from: null,
        path: parts.length >= 2 ? parts.slice(1).join("\t") : "",
      });
    }
  }
  return entries;
}

/** The Sentinel's main entry point: SHA + repo path → CommitMeta. */
export function collectCommitMeta(sha: string, repo: string): CommitMeta {
  const logText = gitLogOne(sha, repo);
  const parsed = parseLogOne(logText);

  const numstat = parseNumstat(gitNumstat(sha, repo));
  const nameStatus = parseNameStatus(gitNameStatus(sha, repo));

  // Try to fetch the diff; on rare failures (e.g. very large binary diff), leave empty.
  let diffCompressed = "";
  try {
    diffCompressed = gitDiffCompressed(sha, repo);
  } catch {
    diffCompressed = "";
  }

  const branch = gitCurrentBranch(repo);

  const changedFiles: ChangedFile[] = [];
  let additionsTotal = 0;
  let deletionsTotal = 0;
  for (const entry of nameStatus) {
    const [adds, dels] = numstat.get(entry.path) ?? [0, 0];
    changedFiles.push({
      path: entry.path,
      change_type: entry.change_type,
      additions: adds,
      deletions: dels,
      rename_from: entry.rename_from,
    });
    additionsTotal += adds;
    deletionsTotal += dels;
  }

  return {
    sha: parsed.sha,
    sha_short: parsed.sha.slice(0, 7),
    parent_shas: parsed.parent_shas,
    author_name: parsed.author_name,
    author_email: parsed.author_email,
    committer_name: parsed.committer_name,
    committer_email: parsed.committer_email,
    timestamp_iso: parsed.timestamp_iso,
    message_subject: parsed.message_subject,
    message_body: parsed.message_body,
    branch,
    is_merge_commit: parsed.parent_shas.length > 1,
    changed_files: changedFiles,
    additions_total: additionsTotal,
    deletions_total: deletionsTotal,
    raw_diff_compressed: diffCompressed,
  };
}
