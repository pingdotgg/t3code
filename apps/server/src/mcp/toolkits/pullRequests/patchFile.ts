import type { PullRequestOmittedFileStat } from "@t3tools/contracts/pullRequest";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { PULL_REQUEST_DIFFS_FOLDER } from "@t3tools/provider-core/server/ProviderHost";
import { parseDiffFilePaths } from "@t3tools/source-control-core/server/diffFileRevisions";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

/** Up to this size the patch costs less inline than the extra call that reads it from a file. */
export const INLINE_PATCH_MAX_CHARS = 16_000;

const PATCH_FILE_MAX_AGE = Duration.days(1);

/** `git diff --numstat` lines for a patch, then the files the host left out of it. */
export function patchFiles(
  patch: string,
  omitted: ReadonlyArray<PullRequestOmittedFileStat> = [],
): string {
  const lines: string[] = [];
  for (const section of patch.split(/^(?=diff --git )/m)) {
    const hunks = section.search(/^@@ /m);
    const [file] = parseDiffFilePaths(hunks === -1 ? section : section.slice(0, hunks));
    if (file === undefined) continue;
    const { oldPath, newPath } = file;
    const path =
      oldPath !== null && newPath !== null && oldPath !== newPath
        ? `${oldPath} => ${newPath}`
        : (newPath ?? oldPath);
    const body = hunks === -1 ? "" : section.slice(hunks);
    lines.push(`${body.match(/^\+/gm)?.length ?? 0}\t${body.match(/^-/gm)?.length ?? 0}\t${path}`);
  }
  for (const { additions, deletions, path } of omitted) {
    lines.push(`${additions}\t${deletions}\t${path} (not in the patch)`);
  }
  return lines.join("\n");
}

/** The head commit is in the name, so a patch saved before a push cannot pass for the current one. */
export const patchFileName = (input: {
  readonly repository: string;
  readonly number: number;
  readonly headSha: string | null;
  readonly cursor: string | undefined;
}) =>
  `${[
    input.repository,
    input.number,
    input.headSha?.slice(0, 12) ?? "unknown-head",
    ...(input.cursor === undefined ? [] : ["from", input.cursor]),
  ]
    .join("-")
    .replace(/[^\w.-]+/g, "-")
    .slice(-200)}.patch`;

const removeOldPatches = Effect.fn("PullRequestsToolkit.removeOldPatches")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const now = yield* Clock.currentTimeMillis;
  yield* Effect.forEach(
    yield* fs.readDirectory(dir),
    (name) => {
      const file = path.join(dir, name);
      return fs.stat(file).pipe(
        Effect.flatMap(({ mtime }) =>
          Option.isSome(mtime) &&
          now - mtime.value.getTime() > Duration.toMillis(PATCH_FILE_MAX_AGE)
            ? fs.remove(file, { recursive: true, force: true })
            : Effect.void,
        ),
        Effect.ignore,
      );
    },
    { discard: true, concurrency: 4 },
  );
});

/**
 * Saves a patch where the agent's own tools can read it. The folder is inside `attachmentsDir`
 * because T3 already lets Claude and Antigravity read that without an approval; OpenCode 2 is
 * allowed this folder separately. Attachment URLs only resolve files directly in `attachmentsDir`,
 * so none reaches a patch.
 */
export const savePatch = Effect.fn("PullRequestsToolkit.savePatch")(function* (
  attachmentsDir: string,
  fileName: string,
  patch: string,
) {
  const path = yield* Path.Path;
  const dir = path.join(attachmentsDir, PULL_REQUEST_DIFFS_FOLDER);
  const filePath = path.join(dir, fileName);
  yield* writeFileStringAtomically({ filePath, contents: patch });
  yield* removeOldPatches(dir).pipe(Effect.ignore({ log: true }));
  return filePath;
});
