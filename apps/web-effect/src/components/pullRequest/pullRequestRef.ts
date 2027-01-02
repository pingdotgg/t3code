import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  PullRequestReferenceSigil,
  type PullRequestCapabilities,
  type PullRequestRef,
} from "@t3tools/contracts/pullRequest";
import * as Schema from "effect/Schema";

import type { InEnvironment } from "../../services/SourceControlApi.ts";

/** A pull request, as its environment's project reads it. */
export const PullRequestRefArgs = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  host: Schema.String,
  repository: Schema.String,
  number: Schema.Number,
});
export type PullRequestRefArgs = typeof PullRequestRefArgs.Type;

export const DetailTab = Schema.Literals(["summary", "guide", "timeline", "code", "artifacts"]);
export type DetailTab = typeof DetailTab.Type;

export function toPullRequestRef(ref: PullRequestRefArgs): InEnvironment<PullRequestRef> {
  return {
    environmentId: ref.environmentId,
    projectId: ref.projectId,
    // The contract's host is non-empty or absent; absent means the provider's public host.
    ...(ref.host.length === 0 ? {} : { host: ref.host }),
    repository: ref.repository,
    number: ref.number,
  };
}

/**
 * apps/web's pullRequestEntryKey: one row per environment, so a repository cloned on two
 * machines lists its pull requests under each.
 */
export function pullRequestRefKey(ref: {
  readonly environmentId?: EnvironmentId | undefined;
  readonly host: string;
  readonly repository: string;
  readonly number: number;
}): string {
  const scope = ref.environmentId === undefined ? "" : `${ref.environmentId}:`;
  return `${scope}${ref.host.toLowerCase()}:${ref.repository.toLowerCase()}#${ref.number}`;
}

export const PullRequestFile = Schema.Struct({
  path: Schema.String,
  previousPath: Schema.NullOr(Schema.String),
  changeType: Schema.Literals(["modified", "added", "deleted", "renamed"]),
  patch: Schema.String,
  additions: Schema.Number,
  deletions: Schema.Number,
});
export type PullRequestFile = typeof PullRequestFile.Type;

function unquote(path: string): string {
  const trimmed = path.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function stripPrefix(path: string): string {
  const clean = unquote(path);
  return clean.startsWith("a/") || clean.startsWith("b/") ? clean.slice(2) : clean;
}

/** Splits a unified multi-file patch into one entry per file, in patch order. */
export function splitPullRequestPatch(patch: string): ReadonlyArray<PullRequestFile> {
  const chunks = patch.split(/^(?=diff --git )/m).filter((chunk) => chunk.trim().length > 0);
  return chunks.map((chunk) => {
    const lines = chunk.split("\n");
    let oldPath: string | null = null;
    let newPath: string | null = null;
    let renameFrom: string | null = null;
    let renameTo: string | null = null;
    let fileMode: "new" | "deleted" | null = null;
    let additions = 0;
    let deletions = 0;
    let inHunk = false;
    for (const line of lines) {
      if (line.startsWith("@@")) {
        inHunk = true;
        continue;
      }
      if (!inHunk) {
        if (line.startsWith("--- ")) oldPath = line.slice(4);
        else if (line.startsWith("+++ ")) newPath = line.slice(4);
        else if (line.startsWith("rename from ")) renameFrom = line.slice(12);
        else if (line.startsWith("rename to ")) renameTo = line.slice(10);
        // A header without `---`/`+++` lines, as a withheld or binary file's, still names its mode.
        else if (line.startsWith("new file mode ")) fileMode = "new";
        else if (line.startsWith("deleted file mode ")) fileMode = "deleted";
        continue;
      }
      if (line.startsWith("+")) additions += 1;
      else if (line.startsWith("-")) deletions += 1;
    }
    const header = /^diff --git (\S+|"[^"]+") (\S+|"[^"]+")/.exec(lines[0] ?? "");
    const fromHeaderOld = header?.[1] ? stripPrefix(header[1]) : null;
    const fromHeaderNew = header?.[2] ? stripPrefix(header[2]) : null;
    const added = oldPath?.trim() === "/dev/null" || fileMode === "new";
    const deleted = newPath?.trim() === "/dev/null" || fileMode === "deleted";
    const resolvedNew =
      renameTo ?? (newPath && !deleted ? stripPrefix(newPath) : null) ?? fromHeaderNew;
    const resolvedOld =
      renameFrom ?? (oldPath && !added ? stripPrefix(oldPath) : null) ?? fromHeaderOld;
    const path = (deleted ? resolvedOld : resolvedNew) ?? resolvedOld ?? "unknown";
    const renamed = !added && !deleted && resolvedOld !== null && resolvedOld !== path;
    return {
      path,
      previousPath: renamed ? resolvedOld : null,
      changeType: added ? "added" : deleted ? "deleted" : renamed ? "renamed" : "modified",
      patch: chunk,
      additions,
      deletions,
    };
  });
}

export type LinePosition =
  | { readonly kind: "added"; readonly newLine: number }
  | { readonly kind: "deleted"; readonly oldLine: number }
  | {
      readonly kind: "context";
      readonly oldLine: number;
      readonly newLine: number;
      readonly side: "left" | "right";
    };

/** Finds the diff line a reviewer means by a line number on one side, or null if not in a hunk. */
export function findReviewPosition(
  patch: string,
  side: "left" | "right",
  line: number,
): LinePosition | null {
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  for (const raw of patch.split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      inHunk = true;
      continue;
    }
    if (!inHunk || raw.startsWith("\\")) continue;
    if (raw.startsWith("diff --git ")) {
      inHunk = false;
      continue;
    }
    if (raw.startsWith("+")) {
      if (side === "right" && newLine === line) return { kind: "added", newLine };
      newLine += 1;
    } else if (raw.startsWith("-")) {
      if (side === "left" && oldLine === line) return { kind: "deleted", oldLine };
      oldLine += 1;
    } else {
      if ((side === "right" && newLine === line) || (side === "left" && oldLine === line)) {
        return { kind: "context", oldLine, newLine, side };
      }
      oldLine += 1;
      newLine += 1;
    }
  }
  return null;
}

// Only what `git diff -w` ignores: Unicode spaces and the byte-order mark are real changes.
const GIT_IGNORED_WHITESPACE = /[ \t\r\n]/g;
const squash = (line: string) => line.slice(1).replace(GIT_IGNORED_WHITESPACE, "");

/** The longest run of pairs whose text matches once whitespace is dropped, in order. */
function matchedPairs(
  deleted: ReadonlyArray<string>,
  added: ReadonlyArray<string>,
): ReadonlyArray<readonly [number, number]> {
  const squashedLeft = deleted.map(squash);
  const squashedRight = added.map(squash);
  // The table costs lines times lines, so a rewritten file would freeze the app. A line that only
  // one side has never matches: leaving those lines out gives the same pairs.
  const inLeft = new Set(squashedLeft);
  const inRight = new Set(squashedRight);
  const leftIndex = [...squashedLeft.keys()].filter((i) => inRight.has(squashedLeft[i]!));
  const rightIndex = [...squashedRight.keys()].filter((j) => inLeft.has(squashedRight[j]!));
  const left = leftIndex.map((i) => squashedLeft[i]!);
  const right = rightIndex.map((j) => squashedRight[j]!);
  const width = right.length + 1;
  const lengths = new Uint32Array((left.length + 1) * width);
  for (let i = left.length - 1; i >= 0; i--) {
    for (let j = right.length - 1; j >= 0; j--) {
      lengths[i * width + j] =
        left[i] === right[j]
          ? lengths[(i + 1) * width + j + 1]! + 1
          : Math.max(lengths[(i + 1) * width + j]!, lengths[i * width + j + 1]!);
    }
  }
  const pairs: Array<readonly [number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) pairs.push([leftIndex[i++]!, rightIndex[j++]!]);
    else if (lengths[(i + 1) * width + j]! >= lengths[i * width + j + 1]!) i++;
    else j++;
  }
  return pairs;
}

/**
 * apps/web's "Hide whitespace changes": a removed line and an added line that differ only in
 * whitespace become one context line. Line numbers and hunk counts stay as they were.
 */
export function hideWhitespaceChanges(patch: string): string {
  const out: Array<string> = [];
  let deleted: Array<string> = [];
  let added: Array<string> = [];
  const flush = () => {
    let di = 0;
    let ai = 0;
    for (const [i, j] of matchedPairs(deleted, added)) {
      out.push(...deleted.slice(di, i), ...added.slice(ai, j), ` ${added[j]!.slice(1)}`);
      di = i + 1;
      ai = j + 1;
    }
    out.push(...deleted.slice(di), ...added.slice(ai));
    deleted = [];
    added = [];
  };
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) inHunk = false;
    else if (line.startsWith("@@")) inHunk = true;
    if (inHunk && line.startsWith("-")) deleted.push(line);
    else if (inHunk && line.startsWith("+")) added.push(line);
    else {
      flush();
      out.push(line);
    }
  }
  flush();
  return out.join("\n");
}

/** The repository whose users `@` completes and whose issues and change requests `#` does. */
export const PullRequestCompletionScope = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  mentions: Schema.optional(Schema.Boolean),
  referenceSigils: Schema.optional(Schema.Array(PullRequestReferenceSigil)),
});
export type PullRequestCompletionScope = typeof PullRequestCompletionScope.Type;

/** apps/web's pullRequestCompletionScope: null on hosts that complete nothing. */
export function pullRequestCompletionScope(
  capabilities: Pick<PullRequestCapabilities, "mentions" | "referenceSigils">,
  reference: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId },
): PullRequestCompletionScope | null {
  const { mentions, referenceSigils } = capabilities;
  return mentions === true || (referenceSigils?.length ?? 0) > 0
    ? {
        environmentId: reference.environmentId,
        projectId: reference.projectId,
        ...(mentions === undefined ? {} : { mentions }),
        ...(referenceSigils === undefined ? {} : { referenceSigils }),
      }
    : null;
}
