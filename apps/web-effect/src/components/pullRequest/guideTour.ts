import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import { type DiffRow, excerptRows, rowsToPatch } from "@t3tools/client-runtime/review-guide-tour";
import type { PullRequestReviewGuideExcerpt } from "@t3tools/contracts/pullRequestReviewGuide";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { PatchFile } from "../../domain/patch.ts";
import { type PullRequestRefArgs, pullRequestRefKey } from "./pullRequestRef.ts";

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u;

/**
 * A file's unified patch as client-runtime's review-guide rows (`fileDiffRows` reads them from
 * Pierre's parse; the guide here reads the patch text it already has).
 */
export function patchRows(diffStr: string): ReadonlyArray<DiffRow> {
  const rows: Array<DiffRow> = [];
  let hunk = -1;
  let oldAt = 0;
  let newAt = 0;
  for (const line of diffStr.split("\n")) {
    const header = HUNK.exec(line);
    if (header !== null) {
      hunk += 1;
      oldAt = Number(header[1]);
      newAt = Number(header[2]);
      continue;
    }
    if (hunk < 0 || line.startsWith("\\")) continue;
    const text = `${line.slice(1)}\n`;
    if (line.startsWith("+")) {
      rows.push({ kind: "addition", oldLine: null, newLine: newAt, oldAt, newAt, text, hunk });
      newAt += 1;
    } else if (line.startsWith("-")) {
      rows.push({ kind: "deletion", oldLine: oldAt, newLine: null, oldAt, newAt, text, hunk });
      oldAt += 1;
    } else if (line.startsWith(" ")) {
      rows.push({ kind: "context", oldLine: oldAt, newLine: newAt, oldAt, newAt, text, hunk });
      oldAt += 1;
      newAt += 1;
    }
  }
  return rows;
}

/** The patch of the lines an excerpt points at, as apps/web's GuideExcerpt draws them. */
export function excerptPatch(file: PatchFile, excerpt: PullRequestReviewGuideExcerpt): string {
  return rowsToPatch(
    file.path,
    file.previousPath ?? file.path,
    excerptRows(patchRows(file.diffStr), excerpt),
  );
}

/** apps/web's GuideProgress: the stop shown and the stops read. */
export const GuideProgress = Schema.Struct({
  position: Schema.Number,
  seen: Schema.Array(Schema.Number),
});
export type GuideProgress = typeof GuideProgress.Type;

// apps/web keeps it in its in-memory run store: a tour reopened in this tab resumes where it was,
// and a new head commit starts over.
const progressByTour = new Map<string, GuideProgress>();

/** apps/web's guideProgressKey: the pull request, in its environment, at one head commit. */
export const guideProgressKey = (ref: PullRequestRefArgs, headSha: string) =>
  `${pullRequestRefKey(ref)}:${headSha}`;

export const ReadGuideProgress = Command.make(
  "ReadGuideProgress",
  { args: { key: Schema.String } },
  ({ key }): Effect.Effect<GuideProgress | null> =>
    Effect.sync(() => progressByTour.get(key) ?? null),
);

export const SaveGuideProgress = Command.make(
  "SaveGuideProgress",
  { args: { key: Schema.String, progress: GuideProgress } },
  ({ key, progress }) =>
    Effect.sync(() => {
      progressByTour.set(key, progress);
      return Component.noop;
    }),
);
