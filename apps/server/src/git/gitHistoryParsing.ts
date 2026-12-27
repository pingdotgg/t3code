import * as NodeUtil from "node:util";
import {
  GitHistoryError,
  type GitHistoryCommit,
  type GitHistoryFile,
  type GitStashEntry,
  type GitWorkingTreeFile,
  type GitWorkingTreeFileStatus,
} from "@t3tools/contracts";

export const HISTORY_FORMAT = "%H%x00%P%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%s";
const MAX_CONSOLE_OUTPUT_CHARS = 16_384;

export function parseHistoryCommits(stdout: string): GitHistoryCommit[] {
  if (!stdout) return [];
  const fields = stdout.split("\0");
  if (fields.pop() !== "" || fields.length % 9 !== 0)
    throw new GitHistoryError({ reason: "invalidOutput" });
  const commits: GitHistoryCommit[] = [];
  for (let index = 0; index < fields.length; index += 9) {
    const [
      sha,
      parents,
      author,
      authorEmail,
      authoredAt,
      committer,
      committerEmail,
      committedAt,
      subject,
    ] = fields.slice(index, index + 9);
    commits.push({
      sha: sha!,
      parents: parents ? parents.split(" ") : [],
      author: author!,
      authorEmail: authorEmail!,
      authoredAt: authoredAt!,
      committer: committer!,
      committerEmail: committerEmail!,
      committedAt: committedAt!,
      subject: subject!,
    });
  }
  return commits;
}

export function parseHistoryFiles(stdout: string, truncated: boolean): GitHistoryFile[] {
  const fields = stdout.split("\0");
  fields.pop();
  const files: GitHistoryFile[] = [];
  for (let index = 0; index < fields.length;) {
    const status = fields[index++];
    const firstPath = fields[index++];
    const renamed = status?.startsWith("R") || status?.startsWith("C");
    const path = renamed ? fields[index++] : firstPath;
    if (!status || firstPath === undefined || path === undefined) {
      if (truncated) break;
      throw new GitHistoryError({ reason: "invalidOutput" });
    }
    files.push({ status, path, oldPath: renamed ? firstPath : null });
  }
  return files;
}

function normalizePorcelainStatus(xy: string): GitWorkingTreeFileStatus {
  const staged = xy[0] ?? ".";
  const unstaged = xy[1] ?? ".";
  if (staged === "U" || unstaged === "U" || xy === "AA" || xy === "DD") return "U";
  if (staged === "R" || unstaged === "R") return "R";
  if (staged === "C" || unstaged === "C") return "C";
  if (staged === "A" || unstaged === "A") return "A";
  if (staged === "D" || unstaged === "D") return "D";
  return "M";
}

export function parsePorcelainV2WorkingTree(
  stdout: string,
  truncated: boolean,
): {
  readonly changes: GitWorkingTreeFile[];
  readonly unversioned: GitWorkingTreeFile[];
  readonly conflictPaths: string[];
} {
  if (!stdout) return { changes: [], unversioned: [], conflictPaths: [] };
  const records = stdout.split("\0");
  if (records.at(-1) === "") records.pop();
  const changes: GitWorkingTreeFile[] = [];
  const unversioned: GitWorkingTreeFile[] = [];
  const conflictPaths: string[] = [];

  for (let index = 0; index < records.length;) {
    const record = records[index++];
    if (!record) continue;
    const tag = record[0];
    if (tag === "?") {
      const filePath = record.slice(2);
      if (filePath) {
        unversioned.push({
          path: filePath,
          oldPath: null,
          status: "?",
          staged: false,
          unstaged: true,
        });
      }
      continue;
    }
    if (tag === "1") {
      const match = /^1 (..) \S+ \S+ \S+ \S+ \S+ \S+ ([\s\S]+)$/.exec(record);
      if (!match) {
        if (truncated) break;
        continue;
      }
      const xy = match[1]!;
      const filePath = match[2]!;
      const status = normalizePorcelainStatus(xy);
      if (status === "U") conflictPaths.push(filePath);
      changes.push({
        path: filePath,
        oldPath: null,
        status,
        staged: xy[0] !== ".",
        unstaged: xy[1] !== ".",
      });
      continue;
    }
    if (tag === "2") {
      const origPath = records[index++];
      const match = /^2 (..) \S+ \S+ \S+ \S+ \S+ \S+ \S+ ([\s\S]+)$/.exec(record);
      if (!match || origPath === undefined) {
        if (truncated) break;
        continue;
      }
      const xy = match[1]!;
      const filePath = match[2]!;
      const status = normalizePorcelainStatus(xy);
      changes.push({
        path: filePath,
        oldPath: origPath,
        status,
        staged: xy[0] !== ".",
        unstaged: xy[1] !== ".",
      });
      continue;
    }
    if (tag === "u") {
      const match = /^u (..) \S+ \S+ \S+ \S+ \S+ \S+ \S+ \S+ ([\s\S]+)$/.exec(record);
      if (!match) {
        if (truncated) break;
        continue;
      }
      const filePath = match[2]!;
      conflictPaths.push(filePath);
      changes.push({
        path: filePath,
        oldPath: null,
        status: "U",
        staged: true,
        unstaged: true,
      });
    }
  }
  return { changes, unversioned, conflictPaths };
}

export function parseStashList(stdout: string): GitStashEntry[] {
  if (!stdout) return [];
  const fields = stdout.split("\0");
  if (fields.at(-1) === "") fields.pop();
  const stashes: GitStashEntry[] = [];
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const ref = fields[index]!;
    const summary = fields[index + 1]!;
    const createdAt = fields[index + 2]!;
    const match = /^stash@\{(\d+)\}$/.exec(ref);
    if (!match) continue;
    const branchMatch = /^(?:WIP on|On) ([^:]+):\s*(.*)$/.exec(summary);
    stashes.push({
      ref,
      index: Number(match[1]),
      branch: branchMatch?.[1]?.trim() || "HEAD",
      message: branchMatch?.[2]?.trim() || summary,
      createdAt,
    });
  }
  return stashes;
}

export function redactGitConsoleText(raw: string): string {
  if (!raw) return "";
  const stripped = NodeUtil.stripVTControlCharacters(raw);
  const redacted = stripped
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^\s/@]+@)/gi, "$1<redacted>@")
    .replace(/((?:Proxy-)?Authorization\s*[:=]\s*)[^\r\n"']+/gi, "$1<redacted>")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 <redacted>")
    .replace(
      /\b(gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{16,}|sk-[A-Za-z0-9_-]{20,})\b/g,
      "<redacted>",
    )
    .replace(
      /\b(token|access_token|password|passwd|secret|api[_-]?key)(\s*[:=]\s*)([^\s"'&]+)/gi,
      "$1$2<redacted>",
    );
  return redacted.length <= MAX_CONSOLE_OUTPUT_CHARS
    ? redacted
    : `${redacted.slice(0, MAX_CONSOLE_OUTPUT_CHARS)}\n[truncated]`;
}

export function redactGitConsoleArgs(args: readonly string[]): string[] {
  return args.map((arg) => redactGitConsoleText(arg));
}
