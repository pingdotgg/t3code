import { expect, it } from "@effect/vitest";
import { Persistence } from "@t3tools/client-runtime/platform";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { layer as environmentOwnedData } from "../../connection/environmentOwnedData.ts";
import { m, type MessageResolver } from "../../i18n/messages.ts";
import {
  buildNativeReviewDiffData,
  getCachedNativeReviewDiffData,
  type ReviewInlineComment,
} from "./nativeReviewDiffAdapter.ts";
import {
  applyReviewDiffMetadata,
  buildReviewParsedDiff,
  parseReviewDiff,
  type ReviewSectionItem,
} from "./reviewModel.ts";

const patch = (path: string, after: string) =>
  [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    "@@ -1 +1 @@",
    '-const panel = renderPanel({ label: "before", enabled: true });',
    `+const panel = renderPanel({ label: "${after}", enabled: true });`,
    "",
  ].join("\n");

const stat = (path: string, additions: number) => ({
  path,
  previousPath: null,
  additions,
  deletions: 1,
});

interface Section extends Pick<ReviewSectionItem, "files" | "truncated"> {
  readonly scope: string;
  readonly diff: string;
  readonly resolve?: MessageResolver;
  readonly comments?: ReadonlyArray<ReviewInlineComment>;
}

const changes: Section = {
  scope: "/repo:git:branch-range",
  diff: patch("a.ts", "after") + patch("b.ts", "after"),
  files: [stat("a.ts", 1), stat("b.ts", 1)],
  truncated: false,
};
const uncommitted: Section = {
  scope: "/repo:git:working-tree",
  diff: patch("a.ts", "uncommitted"),
  files: [stat("a.ts", 1)],
  truncated: false,
};

function open({ scope, diff, resolve = m, comments = [], ...metadata }: Section) {
  const parsedDiff = applyReviewDiffMetadata(
    buildReviewParsedDiff(diff, scope, resolve),
    metadata,
    resolve,
  );
  return getCachedNativeReviewDiffData({ parsedDiff, comments });
}

it("rebuilds no diff rows when a reviewed section is opened again", () => {
  const seen = new Set<unknown>([...open(changes).rows, ...open(uncommitted).rows]);
  // An expired preview is fetched again and decodes into equal, new file totals.
  const refetched = { ...changes, files: changes.files?.map((file) => ({ ...file })) };
  const rebuilt = [changes, uncommitted, changes, refetched].map(
    (section) => open(section).rows.filter((row) => !seen.has(row)).length,
  );
  expect(rebuilt, "diff rows rebuilt on a warm Review return").toEqual([0, 0, 0, 0]);
});

it("shows what a fresh parse gives after a section's text, totals, language or comments change", () => {
  const comment: ReviewInlineComment = {
    id: "comment",
    sectionId: "git:branch-range",
    sectionTitle: "Changes",
    filePath: "b.ts",
    startIndex: 1,
    endIndex: 1,
    rangeLabel: "+1",
    text: "Rename this",
    diff: '@@ -0,0 +1,1 @@\n+const panel = renderPanel({ label: "after", enabled: true });',
  };
  const german = ((message, values) => `de: ${m(message, values)}`) as MessageResolver;
  const steps: ReadonlyArray<Section> = [
    changes,
    { ...changes, comments: [comment] },
    { ...changes, comments: [{ ...comment, text: "Edited" }] },
    { ...changes, files: [stat("a.ts", 9)] },
    { ...changes, files: [stat("a.ts", 9), stat("b.ts", 1)] },
    { ...changes, files: [stat("a.ts", 9), stat("b.ts", 2)] },
    { ...changes, truncated: true },
    { ...changes, truncated: true, resolve: german },
    { ...changes, diff: `${changes.diff}\n[truncated]` },
    { ...changes, diff: changes.diff + patch("a.ts", "again") },
    { ...changes, diff: patch("b.ts", "later"), comments: [comment] },
    { ...changes, scope: uncommitted.scope },
    { ...changes, diff: "" },
    changes,
  ];
  for (const section of steps) {
    const { scope, diff, resolve = m, comments = [], ...metadata } = section;
    const fresh = applyReviewDiffMetadata(parseReviewDiff(diff, scope, resolve), metadata, resolve);
    expect(
      applyReviewDiffMetadata(buildReviewParsedDiff(diff, scope, resolve), metadata, resolve),
    ).toEqual(fresh);
    expect(open(section)).toEqual(buildNativeReviewDiffData({ parsedDiff: fresh, comments }));
  }
});

it.effect("keeps only recent, small diffs and drops them when an environment is removed", () =>
  Effect.gen(function* () {
    const parse = (scope: string, diff = changes.diff) => buildReviewParsedDiff(diff, scope);
    const first = parse("1");
    const second = parse("2");
    parse("3");
    parse("4");
    expect(parse("1")).toBe(first);
    parse("5");
    expect(parse("1")).toBe(first);
    expect(parse("2")).not.toBe(second);

    const huge = patch("a.ts", "x".repeat(500_000));
    expect(parse("huge", huge)).not.toBe(parse("huge", huge));
    expect(parse("1")).toBe(first);

    const cleanup = yield* Persistence.EnvironmentOwnedDataCleanup;
    yield* cleanup.clear(EnvironmentId.make("removed"));
    expect(parse("1")).not.toBe(first);
  }).pipe(Effect.provide(environmentOwnedData)),
);
