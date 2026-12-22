import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import type { PullRequestCheck, PullRequestCheckStatus } from "@t3tools/contracts";

import * as AzureDevOpsPullRequestCli from "./AzureDevOpsPullRequestCli.ts";
import {
  BLOB_BATCH_FILES,
  LOCATION_CACHE_CAPACITY,
  make,
  MAX_DIFF_SPAWNS,
} from "./AzureDevOpsPullRequestProvider.ts";
import {
  byteLength,
  MAX_DIFF_SLICE_BYTES,
  MAX_DIFF_SLICE_FILES,
  MAX_FILE_DIFF_EDITS,
  parseAzureDevOpsDiffCursor,
} from "./azureDevOpsDiff.ts";
import type {
  AzureDevOpsChangeEntry,
  AzureDevOpsMergeStrategy,
} from "./azureDevOpsPullRequestJson.ts";

const ITERATION = { id: 3, headCommit: "head", mergeBaseCommit: "base" };

const PULL_REQUEST = {
  number: 7,
  title: "Pull request 7",
  url: "https://dev.azure.com/acme/web/_git/web/pullrequest/7",
  author: null,
  headBranch: "feat/page",
  baseBranch: "main",
  state: "open" as const,
  isDraft: false,
  mergeability: "mergeable" as const,
  createdAt: "2026-07-01T00:00:00Z",
  updatedAt: "2026-07-02T00:00:00Z",
  closedAt: null,
  body: "",
  reviewRequestLogins: [],
  reviewers: [],
  labels: [],
  location: { project: "acme", repository: "web" },
  autoMergeEnabled: false,
};

function change(
  path: string,
  changeKind: AzureDevOpsChangeEntry["changeKind"] = "change",
): AzureDevOpsChangeEntry {
  return { path, oldPath: path, changeKind, objectId: "8f80", originalObjectId: "0ca4" };
}

const policies = (
  checks: ReadonlyArray<PullRequestCheck>,
  forbidden: ReadonlyArray<AzureDevOpsMergeStrategy> = [],
) => ({ checks, forbiddenMergeStrategies: new Set(forbidden) });

/** A batch that returns nothing, so every file takes the per-file read. */
const NO_BLOBS = { readBlobs: () => Effect.succeed(new Map()) };

function side(prefix: string, lines: number, width: number): string {
  const pad = "z".repeat(width);
  return `${Array.from({ length: lines }, (_, line) => `${prefix} ${line} ${pad}`).join("\n")}\n`;
}

const readSlice = (input: {
  readonly paths: ReadonlyArray<string>;
  readonly lines: number;
  readonly width: number;
  readonly refused?: ReadonlyArray<string>;
  readonly created?: ReadonlyArray<string>;
  readonly cursor?: string;
}) =>
  Effect.gen(function* () {
    const reads: string[] = [];
    const refused = new Set(input.refused ?? []);
    const created = new Set(input.created ?? []);
    let inFlight = 0;
    let peakInFlight = 0;

    const provider = yield* make.pipe(
      Effect.provide(
        Layer.mock(AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli)({
          ...NO_BLOBS,
          getPullRequest: () => Effect.succeed(PULL_REQUEST),
          listIterations: () => Effect.succeed([ITERATION]),
          listIterationChanges: () =>
            Effect.succeed({
              changes: input.paths.map((path) =>
                change(path, created.has(path) ? "new" : "change"),
              ),
              truncated: false,
            }),
          readItemContent: (item) =>
            Effect.gen(function* () {
              reads.push(item.path);
              inFlight += 1;
              peakInFlight = Math.max(peakInFlight, inFlight);
              // Yield like a subprocess to exercise concurrency.
              const answersAfter = input.paths.length - input.paths.indexOf(item.path);
              for (let turn = 0; turn < answersAfter; turn += 1) yield* Effect.yieldNow;
              inFlight -= 1;
              if (refused.has(item.path)) {
                return yield* new AzureDevOpsPullRequestCli.AzureDevOpsPullRequestReadError({
                  command: "az",
                  cwd: "/w",
                  operation: "readItemContent",
                  cause: "refused",
                });
              }
              const isOldSide = item.commit !== ITERATION.headCommit;
              if (isOldSide && created.has(item.path)) return { contents: "", isBinary: false };
              return {
                contents: side(isOldSide ? "old" : "new", input.lines, input.width),
                isBinary: false,
              };
            }),
        }),
      ),
    );

    const slice = yield* provider.getDiff({
      cwd: "/w",
      repository: "acme/web",
      host: "dev.azure.com",
      number: 7,
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    });
    return { slice, reads, peakInFlight };
  });

function patchedPaths(patch: string): ReadonlyArray<string> {
  return [...patch.matchAll(/^diff --git a\/(?<path>\S+) b\//gmu)].map(
    (match) => match.groups?.path ?? "",
  );
}

describe("getChangeRequest", () => {
  it.effect("preserves the newest head when file counting fails", () =>
    Effect.gen(function* () {
      const provider = yield* make.pipe(
        Effect.provide(
          Layer.mock(AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli)({
            getPullRequest: () => Effect.succeed(PULL_REQUEST),
            readPolicies: () => Effect.succeed(policies([])),
            listLabels: () => Effect.succeed([]),
            listIterations: () =>
              Effect.succeed([ITERATION, { ...ITERATION, id: 4, headCommit: "new-head" }]),
            listIterationChanges: () =>
              Effect.fail(
                new AzureDevOpsPullRequestCli.AzureDevOpsPullRequestReadError({
                  command: "az",
                  cwd: "/w",
                  operation: "listIterationChanges",
                  cause: "unavailable",
                }),
              ),
          }),
        ),
      );

      const detail = yield* provider.getChangeRequest({
        cwd: "/w",
        repository: "acme/web",
        host: "dev.azure.com",
        number: 7,
      });
      expect(detail.headSha).toBe("new-head");
      expect(detail.changedFiles).toBe(0);
    }),
  );

  it.effect.each(["missing", "failed"] as const)(
    "leaves the head unavailable when the iteration read is %s",
    (state) =>
      Effect.gen(function* () {
        const provider = yield* make.pipe(
          Effect.provide(
            Layer.mock(AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli)({
              getPullRequest: () => Effect.succeed(PULL_REQUEST),
              readPolicies: () => Effect.succeed(policies([])),
              listLabels: () => Effect.succeed([]),
              listIterations: () =>
                state === "missing"
                  ? Effect.succeed([])
                  : Effect.fail(
                      new AzureDevOpsPullRequestCli.AzureDevOpsPullRequestReadError({
                        command: "az",
                        cwd: "/w",
                        operation: "listIterations",
                        cause: "unavailable",
                      }),
                    ),
            }),
          ),
        );
        const detail = yield* provider.getChangeRequest({
          cwd: "/w",
          repository: "acme/web",
          host: "dev.azure.com",
          number: 7,
        });
        expect(detail.headSha).toBeUndefined();
        expect(detail.changedFiles).toBe(0);
      }),
  );

  it.effect(
    "reads the pull request once for overlapping detail and conversation, then its diff",
    () =>
      Effect.gen(function* () {
        let reads = 0;
        const release = yield* Deferred.make<void>();
        const provider = yield* make.pipe(
          Effect.provide(
            Layer.mock(AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli)({
              getPullRequest: () =>
                Effect.sync(() => {
                  reads += 1;
                }).pipe(Effect.andThen(Deferred.await(release)), Effect.as(PULL_REQUEST)),
              listIterations: () => Effect.succeed([ITERATION]),
              listIterationChanges: () =>
                Effect.succeed({ changes: [change("a.ts")], truncated: false }),
              readItemContent: () =>
                Effect.succeed({ contents: side("new", 2, 4), isBinary: false }),
              ...NO_BLOBS,
              readPolicies: () => Effect.succeed(policies([])),
              listLabels: () => Effect.succeed([]),
              listThreads: () => Effect.succeed([]),
            }),
          ),
        );
        const input = { cwd: "/w", repository: "acme/web", host: "dev.azure.com", number: 7 };

        // Clients request detail and conversation together; both start before the read returns.
        const detail = yield* Effect.forkChild(provider.getChangeRequest(input), {
          startImmediately: true,
        });
        const activity = yield* Effect.forkChild(provider.getChangeRequestActivity(input), {
          startImmediately: true,
        });
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(detail);
        yield* Fiber.join(activity);
        yield* provider.getDiff(input);

        expect(reads).toBe(1);
      }),
  );

  it.effect("fetches iterations, policy checks, and labels concurrently after reading the PR", () =>
    Effect.gen(function* () {
      const iterationsStarted = yield* Deferred.make<void>();
      const checksStarted = yield* Deferred.make<void>();
      const labelsStarted = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const check: PullRequestCheck = {
        name: "PR validation",
        status: "success",
        description: null,
        url: null,
        required: true,
      };
      const provider = yield* make.pipe(
        Effect.provide(
          Layer.mock(AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli)({
            getPullRequest: () => Effect.succeed(PULL_REQUEST),
            listIterations: () =>
              Deferred.succeed(iterationsStarted, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as([ITERATION]),
              ),
            listIterationChanges: () =>
              Effect.succeed({ changes: [change("a.ts")], truncated: false }),
            readPolicies: () =>
              Deferred.succeed(checksStarted, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as(policies([check])),
              ),
            listLabels: () =>
              Deferred.succeed(labelsStarted, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as([{ name: "backend", color: null }]),
              ),
          }),
        ),
      );
      const input = { cwd: "/w", repository: "acme/web", host: "dev.azure.com", number: 7 };
      const detailFiber = yield* Effect.forkChild(provider.getChangeRequest(input), {
        startImmediately: true,
      });

      yield* Effect.all(
        [
          Deferred.await(iterationsStarted),
          Deferred.await(checksStarted),
          Deferred.await(labelsStarted),
        ],
        { concurrency: "unbounded" },
      );
      yield* Deferred.succeed(release, undefined);

      const detail = yield* Fiber.join(detailFiber);
      expect(detail.headSha).toBe(ITERATION.headCommit);
      expect(detail.changedFiles).toBe(1);
      expect(detail.checks).toEqual([check]);
      expect(detail.labels).toEqual([{ name: "backend", color: null }]);
    }),
  );
});

it.effect("offers rebase as a merge method", () =>
  Effect.gen(function* () {
    const provider = yield* make.pipe(
      Effect.provide(Layer.mock(AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli)({})),
    );
    expect(provider.capabilities.mergeMethods).toContain("rebase");
  }),
);

describe("policy checks", () => {
  const REPOSITORY = {
    cwd: "/w",
    repository: "acme/web",
    host: "dev.azure.com",
    number: 7,
  };
  const check = (status: PullRequestCheckStatus): PullRequestCheck => ({
    name: "PR validation",
    status,
    description: null,
    url: null,
    required: true,
  });
  const readFailure = new AzureDevOpsPullRequestCli.AzureDevOpsPullRequestReadError({
    command: "az",
    cwd: "/w",
    operation: "readPolicies",
    cause: "unavailable",
  });

  const provide = (
    readPolicies: AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli["Service"]["readPolicies"],
    pullRequest = PULL_REQUEST,
  ) =>
    make.pipe(
      Effect.provide(
        Layer.mock(AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli)({
          getPullRequest: () => Effect.succeed(pullRequest),
          listIterations: () => Effect.succeed([ITERATION]),
          listIterationChanges: () => Effect.succeed({ changes: [], truncated: false }),
          readPolicies,
          listLabels: () => Effect.succeed([]),
        }),
      ),
    );

  it.effect("keeps the detail readable when the policies are not", () =>
    Effect.gen(function* () {
      const provider = yield* provide(() => Effect.fail(readFailure));
      const detail = yield* provider.getChangeRequest(REPOSITORY);
      expect(detail.checks).toEqual([]);
    }),
  );

  it.effect("reports the checks and state of a watched pull request", () =>
    Effect.gen(function* () {
      const provider = yield* provide(() => Effect.succeed(policies([check("pending")])));
      const watched = yield* provider.getChangeRequestChecks!(REPOSITORY);
      expect(watched).toEqual({ state: "open", checks: [check("pending")] });
    }),
  );

  it.effect.each([
    {
      forbidden: ["noFastForward", "squash", "rebaseMerge"],
      expected: { merge: false, squash: false, rebase: true },
    },
    {
      forbidden: ["noFastForward", "squash", "rebase"],
      expected: { merge: false, squash: false, rebase: true },
    },
    {
      forbidden: ["rebase", "rebaseMerge"],
      expected: { merge: true, squash: true, rebase: false },
    },
  ] as const)("offers what is left when $forbidden are forbidden", ({ forbidden, expected }) =>
    Effect.gen(function* () {
      const provider = yield* provide(() => Effect.succeed(policies([], forbidden)));
      const detail = yield* provider.getChangeRequest(REPOSITORY);
      expect(detail.mergeCapabilities).toEqual(expected);
    }),
  );

  it.effect.each([
    { statuses: ["pending", "failure"], expected: "failing" },
    { statuses: [], expected: null },
  ] as const)("summarizes $statuses as $expected", ({ statuses, expected }) =>
    Effect.gen(function* () {
      const provider = yield* provide(() => Effect.succeed(policies(statuses.map(check))));
      const summary = yield* provider.getChangeRequestSummary!(REPOSITORY);
      expect(summary.checksState).toBe(expected);
    }),
  );

  it.effect("leaves the last known state alone when the policies cannot be read", () =>
    Effect.gen(function* () {
      const provider = yield* provide(() => Effect.fail(readFailure));
      const summary = yield* provider.getChangeRequestSummary!(REPOSITORY);
      expect(summary.checksState).toBeUndefined();
    }),
  );
});

describe("getDiff reads", () => {
  it.effect("holds every reader together to one request's worth of processes", () =>
    Effect.gen(function* () {
      const paths = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"];
      let inFlight = 0;
      let peakInFlight = 0;

      const provider = yield* make.pipe(
        Effect.provide(
          Layer.mock(AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli)({
            ...NO_BLOBS,
            getPullRequest: () => Effect.succeed(PULL_REQUEST),
            listIterations: () => Effect.succeed([ITERATION]),
            listIterationChanges: () =>
              Effect.succeed({ changes: paths.map((path) => change(path)), truncated: false }),
            readItemContent: () =>
              Effect.gen(function* () {
                inFlight += 1;
                peakInFlight = Math.max(peakInFlight, inFlight);
                // Yield like a subprocess to exercise concurrency.
                yield* Effect.yieldNow;
                yield* Effect.yieldNow;
                inFlight -= 1;
                return { contents: side("new", 2, 4), isBinary: false };
              }),
          }),
        ),
      );

      const readDiff = (number: number) =>
        provider.getDiff({ cwd: "/w", repository: "acme/web", host: "dev.azure.com", number });

      yield* Effect.all([readDiff(7), readDiff(8)], { concurrency: 2 });

      expect(peakInFlight).toBeLessThanOrEqual(MAX_DIFF_SPAWNS);
    }),
  );

  it.effect("reads a slice's files in one blob batch, and per file only what it missed", () =>
    Effect.gen(function* () {
      const paths = ["a.ts", "b.ts", "c.ts", "gone.ts", "added.ts"];
      const changes = [
        ...["a.ts", "b.ts", "c.ts"].map((path) => ({
          ...change(path),
          objectId: `${path.toUpperCase()}-NEW`,
          originalObjectId: `${path.toUpperCase()}-OLD`,
        })),
        { ...change("gone.ts", "deleted"), objectId: null, originalObjectId: "GONE-OLD" },
        { ...change("added.ts", "new"), objectId: "ADDED-NEW", originalObjectId: null },
      ];
      const batches: ReadonlyArray<string>[] = [];
      const reads: string[] = [];

      const provider = yield* make.pipe(
        Effect.provide(
          Layer.mock(AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli)({
            getPullRequest: () => Effect.succeed(PULL_REQUEST),
            listIterations: () => Effect.succeed([ITERATION]),
            listIterationChanges: () => Effect.succeed({ changes, truncated: false }),
            readBlobs: (input) =>
              Effect.sync(() => {
                batches.push(input.objectIds);
                // Azure left one side of b.ts out, as it does for a file only it can decode.
                return new Map(
                  input.objectIds
                    .filter((id) => id !== "B.TS-OLD")
                    .map((id) => [
                      id.toLowerCase(),
                      {
                        contents: side(id.endsWith("NEW") ? "new" : "old", 2, 4),
                        isBinary: false,
                      },
                    ]),
                );
              }),
            readItemContent: (item) =>
              Effect.sync(() => {
                reads.push(`${item.commit}:${item.path}`);
                return {
                  contents: side(item.commit === ITERATION.headCommit ? "new" : "old", 2, 4),
                  isBinary: false,
                };
              }),
          }),
        ),
      );

      const slice = yield* provider.getDiff({
        cwd: "/w",
        repository: "acme/web",
        host: "dev.azure.com",
        number: 7,
      });

      expect(patchedPaths(slice.patch)).toEqual(paths);
      expect(slice.patch.match(/^@@ /gmu)).toHaveLength(paths.length);
      expect(batches).toEqual([
        [
          "A.TS-OLD",
          "A.TS-NEW",
          "B.TS-OLD",
          "B.TS-NEW",
          "C.TS-OLD",
          "C.TS-NEW",
          "GONE-OLD",
          "ADDED-NEW",
        ],
      ]);
      expect(reads.toSorted()).toEqual(["base:b.ts", "head:b.ts"]);
    }),
  );

  it.effect("starts a new blob batch where the last one's files run out", () =>
    Effect.gen(function* () {
      const paths = Array.from({ length: BLOB_BATCH_FILES + 3 }, (_, at) => `f${at}.ts`);
      // Added lines that bring the slice near its edit budget by file 96, so the read batches
      // there narrow to 3 and the one from file 99 would reach past the blob batch.
      const added = (at: number) => (at < 60 ? 41 : at < 96 ? 40 : at < 99 ? 0 : 10);
      const batchSizes: number[] = [];
      let fileReads = 0;

      const provider = yield* make.pipe(
        Effect.provide(
          Layer.mock(AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli)({
            getPullRequest: () => Effect.succeed(PULL_REQUEST),
            listIterations: () => Effect.succeed([ITERATION]),
            listIterationChanges: () =>
              Effect.succeed({
                changes: paths.map((path) => ({
                  ...change(path),
                  objectId: `${path}-new`,
                  originalObjectId: `${path}-old`,
                })),
                truncated: false,
              }),
            readBlobs: (input) =>
              Effect.sync(() => {
                batchSizes.push(input.objectIds.length);
                return new Map(
                  input.objectIds.map((id) => {
                    const at = Number(id.slice(1, id.indexOf(".")));
                    const lines = id.endsWith("-new") ? added(at) : 0;
                    return [
                      id,
                      { contents: lines === 0 ? "" : side("+", lines, 1), isBinary: false },
                    ];
                  }),
                );
              }),
            readItemContent: () =>
              Effect.sync(() => ((fileReads += 1), { contents: "", isBinary: false })),
          }),
        ),
      );

      const slice = yield* provider.getDiff({
        cwd: "/w",
        repository: "acme/web",
        host: "dev.azure.com",
        number: 7,
      });

      expect(patchedPaths(slice.patch)).toHaveLength(paths.length);
      expect(batchSizes).toEqual([2 * BLOB_BATCH_FILES, 6]);
      expect(fileReads).toBe(0);
    }),
  );

  it.effect("keeps a byte-identical binary rename complete without reading it", () =>
    Effect.gen(function* () {
      const reads: string[] = [];
      const provider = yield* make.pipe(
        Effect.provide(
          Layer.mock(AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli)({
            getPullRequest: () => Effect.succeed(PULL_REQUEST),
            listIterations: () => Effect.succeed([ITERATION]),
            listIterationChanges: () =>
              Effect.succeed({
                changes: [
                  {
                    path: "new.png",
                    oldPath: "old.png",
                    changeKind: "rename-pure",
                    objectId: "5a1e",
                    originalObjectId: "5a1e",
                  },
                ],
                truncated: false,
              }),
            readBlobs: (input) =>
              Effect.sync(() => {
                reads.push(...input.objectIds);
                return new Map(input.objectIds.map((id) => [id, { contents: "", isBinary: true }]));
              }),
            readItemContent: (item) =>
              Effect.sync(() => {
                reads.push(item.path);
                return { contents: "", isBinary: true };
              }),
          }),
        ),
      );

      const slice = yield* provider.getDiff({
        cwd: "/w",
        repository: "acme/web",
        host: "dev.azure.com",
        number: 7,
      });

      expect(reads).toEqual([]);
      expect(slice.truncated).toBe(false);
      expect(slice.patch).toContain("similarity index 100%");
      expect(slice.patch).not.toContain("Binary files");
    }),
  );

  it.effect("serves a later slice from the iteration and change list the first one read", () =>
    Effect.gen(function* () {
      const paths = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"];
      let iterationReads = 0;
      let changeReads = 0;

      const provider = yield* make.pipe(
        Effect.provide(
          Layer.mock(AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli)({
            ...NO_BLOBS,
            getPullRequest: () => Effect.succeed(PULL_REQUEST),
            listIterations: () => Effect.sync(() => ((iterationReads += 1), [ITERATION])),
            listIterationChanges: () =>
              Effect.sync(() => {
                changeReads += 1;
                return { changes: paths.map((path) => change(path)), truncated: false };
              }),
            readItemContent: (item) =>
              Effect.succeed({
                contents: side(item.commit === ITERATION.headCommit ? "new" : "old", 100, 900),
                isBinary: false,
              }),
          }),
        ),
      );
      const readDiff = (cursor?: string) =>
        provider.getDiff({
          cwd: "/w",
          repository: "acme/web",
          host: "dev.azure.com",
          number: 7,
          ...(cursor === undefined ? {} : { cursor }),
        });

      const first = yield* readDiff();
      const second = yield* readDiff(first.nextCursor ?? undefined);

      expect(patchedPaths(second.patch)).toEqual(["c.ts", "d.ts"]);
      expect(iterationReads).toBe(1);
      expect(changeReads).toBe(1);
    }),
  );

  it.effect("leaves a run of files it could not diff at all for the next slice", () =>
    Effect.gen(function* () {
      const paths = Array.from({ length: MAX_DIFF_SLICE_FILES + 20 }, (_, at) => `gen/a${at}.bin`);
      const read = yield* readSlice({ paths, lines: 2, width: 4, refused: paths });

      expect(patchedPaths(read.slice.patch)).toHaveLength(MAX_DIFF_SLICE_FILES);
      expect(byteLength(read.slice.patch)).toBeLessThan(MAX_DIFF_SLICE_BYTES);
      expect(parseAzureDevOpsDiffCursor(read.slice.nextCursor)?.fileIndex).toBe(
        MAX_DIFF_SLICE_FILES,
      );
    }),
  );

  it.effect("keeps the patch in the order the change was listed, whoever answered first", () =>
    Effect.gen(function* () {
      const paths = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"];
      const read = yield* readSlice({ paths, lines: 2, width: 4 });

      expect(patchedPaths(read.slice.patch)).toEqual(paths);
      expect(read.slice.nextCursor).toBeNull();
    }),
  );

  it.effect("leaves a file the host refused listed without its hunks, in its place", () =>
    Effect.gen(function* () {
      const paths = ["a.ts", "b.ts", "c.ts"];
      const read = yield* readSlice({ paths, lines: 2, width: 4, refused: ["b.ts"] });

      expect(patchedPaths(read.slice.patch)).toEqual(paths);
      expect(read.slice.truncated).toBe(true);
      expect(read.slice.patch).toContain("+++ b/b.ts\ndiff --git a/c.ts");
      expect(read.slice.patch.match(/^@@ /gmu)).toHaveLength(2);
    }),
  );
});

describe("what one diff slice spends", () => {
  it.effect("stops on the byte ceiling without carrying what it read past it", () =>
    Effect.gen(function* () {
      const paths = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"];
      const read = yield* readSlice({ paths, lines: 100, width: 900 });

      expect(read.slice.patch.length).toBeGreaterThan(MAX_DIFF_SLICE_BYTES);
      expect(patchedPaths(read.slice.patch)).toEqual(["a.ts", "b.ts"]);
      expect(read.slice.nextCursor).toBe(`${ITERATION.id}:2`);
      expect(new Set(read.reads)).toEqual(new Set(["a.ts", "b.ts", "c.ts", "d.ts"]));
    }),
  );

  it.effect("stops once the diff work one request may do is spent", () =>
    Effect.gen(function* () {
      const paths = Array.from({ length: 12 }, (_, file) => `file-${file}.ts`);
      const read = yield* readSlice({ paths, lines: MAX_FILE_DIFF_EDITS / 4, width: 1 });

      expect(read.slice.patch.length).toBeLessThan(MAX_DIFF_SLICE_BYTES);
      expect(patchedPaths(read.slice.patch)).toEqual(paths.slice(0, 5));
      expect(read.slice.nextCursor).toBe(`${ITERATION.id}:5`);
    }),
  );

  it.effect("carries a whole new file and stops the slice on what it weighed", () =>
    Effect.gen(function* () {
      const paths = ["new.ts", "b.ts", "c.ts", "d.ts"];
      const read = yield* readSlice({ paths, lines: 8_000, width: 30, created: ["new.ts"] });

      expect(patchedPaths(read.slice.patch)).toEqual(["new.ts"]);
      expect(read.slice.patch).toContain("--- /dev/null");
      expect(read.slice.patch).toContain("@@ -0,0 +1,8000 @@");
      expect(read.slice.patch.length).toBeGreaterThan(MAX_DIFF_SLICE_BYTES);
      expect(read.slice.nextCursor).toBe(`${ITERATION.id}:1`);
    }),
  );

  it.effect("carries on from where the last slice stopped", () =>
    Effect.gen(function* () {
      const paths = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"];
      const read = yield* readSlice({
        paths,
        lines: 100,
        width: 900,
        cursor: `${ITERATION.id}:2`,
      });

      expect(patchedPaths(read.slice.patch)).toEqual(["c.ts", "d.ts"]);
      expect(read.slice.nextCursor).toBe(`${ITERATION.id}:4`);
    }),
  );
  it.effect("keeps the pull request being read, not the one looked up first", () =>
    Effect.gen(function* () {
      const HOT = 7;
      const readsOf = new Map<number, number>();

      const provider = yield* make.pipe(
        Effect.provide(
          Layer.mock(AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli)({
            ...NO_BLOBS,
            getPullRequest: (input) =>
              Effect.sync(() => {
                readsOf.set(input.number, (readsOf.get(input.number) ?? 0) + 1);
                return { ...PULL_REQUEST, number: input.number };
              }),
            listIterations: () => Effect.succeed([ITERATION]),
            listIterationChanges: () =>
              Effect.succeed({ changes: [change("a.ts")], truncated: false }),
            readItemContent: () => Effect.succeed({ contents: side("new", 2, 4), isBinary: false }),
          }),
        ),
      );

      const readDiff = (number: number) =>
        provider.getDiff({ cwd: "/w", repository: "acme/web", host: "dev.azure.com", number });

      yield* readDiff(HOT);
      for (let filled = 0; filled < LOCATION_CACHE_CAPACITY; filled += 1) {
        yield* readDiff(HOT + 1 + filled);
        yield* readDiff(HOT);
      }

      expect(readsOf.get(HOT)).toBe(1);
    }),
  );
});
