import type { CouncilHandoffDiffSummary } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

const GIT_DIFF_TIMEOUT_MS = 15_000;
const GIT_DIFF_MAX_OUTPUT_BYTES = 16_384;
const GIT_STATUS_LINE_RE = /^[ MARCUD?!]{2} /;

function countChangedFiles(statusShort: string): number {
  let count = 0;
  for (const line of statusShort.split(/\r?\n/)) {
    if (GIT_STATUS_LINE_RE.test(line)) count += 1;
  }
  return count;
}

export const collectWorktreeDiffSummary = Effect.fnUntraced(function* (
  git: GitVcsDriver.GitVcsDriver["Service"],
  operationPrefix: string,
  worktreePath: string | null,
  baseRef: string,
): Effect.fn.Return<CouncilHandoffDiffSummary | null> {
  if (worktreePath === null) return null;
  const statusRes = yield* git
    .execute({
      operation: `${operationPrefix}.status`,
      cwd: worktreePath,
      args: ["status", "--short"],
      allowNonZeroExit: true,
      timeoutMs: GIT_DIFF_TIMEOUT_MS,
      maxOutputBytes: GIT_DIFF_MAX_OUTPUT_BYTES,
      appendTruncationMarker: true,
    })
    .pipe(Effect.option);
  if (Option.isNone(statusRes)) return null;

  let effectiveBaseRef = baseRef;
  let statRes = yield* git
    .execute({
      operation: `${operationPrefix}.diffStat`,
      cwd: worktreePath,
      args: ["diff", "--stat", "--no-color", effectiveBaseRef],
      allowNonZeroExit: true,
      timeoutMs: GIT_DIFF_TIMEOUT_MS,
      maxOutputBytes: GIT_DIFF_MAX_OUTPUT_BYTES,
      appendTruncationMarker: true,
    })
    .pipe(Effect.option);
  if (Option.isSome(statRes) && statRes.value.exitCode !== 0 && effectiveBaseRef !== "HEAD") {
    effectiveBaseRef = "HEAD";
    statRes = yield* git
      .execute({
        operation: `${operationPrefix}.diffStat`,
        cwd: worktreePath,
        args: ["diff", "--stat", "--no-color", effectiveBaseRef],
        allowNonZeroExit: true,
        timeoutMs: GIT_DIFF_TIMEOUT_MS,
        maxOutputBytes: GIT_DIFF_MAX_OUTPUT_BYTES,
        appendTruncationMarker: true,
      })
      .pipe(Effect.option);
  }

  const diffRes =
    Option.isSome(statRes) && statRes.value.exitCode === 0
      ? yield* git
          .execute({
            operation: `${operationPrefix}.diff`,
            cwd: worktreePath,
            args: ["diff", "--no-color", effectiveBaseRef],
            allowNonZeroExit: true,
            timeoutMs: GIT_DIFF_TIMEOUT_MS,
            maxOutputBytes: GIT_DIFF_MAX_OUTPUT_BYTES,
            appendTruncationMarker: true,
            stopAtOutputLimit: true,
          })
          .pipe(Effect.option)
      : Option.none();

  const statusShort = statusRes.value.exitCode === 0 ? statusRes.value.stdout : "";
  const diffStat =
    Option.isSome(statRes) && statRes.value.exitCode === 0 ? statRes.value.stdout : "";
  const diffPreview =
    Option.isSome(diffRes) && diffRes.value.exitCode === 0 ? diffRes.value.stdout : "";
  return {
    baseRef: effectiveBaseRef,
    statusShort,
    diffStat,
    diffPreview,
    truncated:
      statusRes.value.stdoutTruncated ||
      (Option.isSome(statRes) && statRes.value.stdoutTruncated) ||
      (Option.isSome(diffRes) && diffRes.value.stdoutTruncated),
    changedFileCount: countChangedFiles(statusShort),
  } satisfies CouncilHandoffDiffSummary;
});
