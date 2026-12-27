import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import type { PullRequestOmittedFileStat } from "@t3tools/contracts/pullRequest";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { parseDiffFilePaths } from "@t3tools/source-control-core/server/diffFileRevisions";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import type { ResolvedTarget } from "../../../pullRequest/pullRequestTarget.ts";

/** Up to this size the patch costs less inline than the extra call that reads it from a file. */
export const INLINE_PATCH_MAX_CHARS = 16_000;

const PATCH_FILE_MAX_AGE = Duration.days(1);

/** One `git diff --numstat` line per file, with the host's counts for files whose hunks it withheld. */
export function patchFiles(
  patch: string,
  omitted: ReadonlyArray<PullRequestOmittedFileStat> = [],
): string {
  const lines: string[] = [];
  const remaining = new Map(omitted.map((stat) => [stat.path, stat]));
  const omittedLine = (stat: PullRequestOmittedFileStat, path = stat.path) =>
    `${stat.additions}\t${stat.deletions}\t${path} (not in the patch)`;
  for (const section of patch.split(/^(?=diff --git )/m)) {
    const hunks = section.search(/^@@ /m);
    const [file] = parseDiffFilePaths(hunks === -1 ? section : section.slice(0, hunks));
    if (file === undefined) continue;
    const { oldPath, newPath } = file;
    const path = newPath ?? oldPath;
    if (path === null) continue;
    const name = oldPath !== null && oldPath !== path ? `${oldPath} => ${path}` : path;
    // GitHub and GitCafe keep a withheld file's header in the patch.
    const stat = remaining.get(path);
    remaining.delete(path);
    if (hunks === -1 && stat !== undefined) {
      lines.push(omittedLine(stat, name));
      continue;
    }
    const body = hunks === -1 ? "" : section.slice(hunks);
    lines.push(`${body.match(/^\+/gm)?.length ?? 0}\t${body.match(/^-/gm)?.length ?? 0}\t${name}`);
  }
  for (const stat of remaining.values()) lines.push(omittedLine(stat));
  return lines.join("\n");
}

export const patchFileName = (input: {
  readonly target: ResolvedTarget;
  readonly headSha: string | null;
  readonly cursor: string | undefined;
}) => {
  const { host, url, repository, number } = input.target;
  // Some providers omit the web port from host. Keep the key outside the clipped label.
  const origin = URL.parse(url)?.origin;
  const key = canonicalJsonDigest([host, origin, repository, number, input.headSha, input.cursor]);
  const maxLabelLength = 200 - key.length - 1;
  const label = [
    repository,
    number,
    input.headSha?.slice(0, 12) ?? "unknown-head",
    ...(input.cursor === undefined ? [] : ["from", input.cursor]),
  ]
    .join("-")
    .replace(/[^\w.-]+/g, "-");
  return `${key}-${label.slice(-maxLabelLength)}.patch`;
};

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
 * because that is the folder outside the workspace that T3 already lets Claude and Antigravity read
 * without an approval; attachment URLs only resolve files directly in it, so none reaches a patch.
 */
export const savePatch = Effect.fn("PullRequestsToolkit.savePatch")(function* (
  attachmentsDir: string,
  fileName: string,
  patch: string,
) {
  const path = yield* Path.Path;
  const dir = path.join(attachmentsDir, "pull-request-diffs");
  const filePath = path.join(dir, fileName);
  yield* writeFileStringAtomically({ filePath, contents: patch });
  yield* removeOldPatches(dir).pipe(Effect.ignore({ log: true }));
  return filePath;
});
