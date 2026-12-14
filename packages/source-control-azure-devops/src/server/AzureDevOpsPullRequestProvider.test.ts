import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import type { PullRequestCheck, PullRequestCheckStatus } from "@t3tools/contracts";

import * as AzureDevOpsPullRequestCli from "./AzureDevOpsPullRequestCli.ts";
import { make, MAX_DIFF_SPAWNS } from "./AzureDevOpsPullRequestProvider.ts";
import { MAX_DIFF_SLICE_BYTES } from "./azureDevOpsDiff.ts";
import type { AzureDevOpsChangeEntry } from "./azureDevOpsPullRequestJson.ts";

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
              listPolicyChecks: () => Effect.succeed([]),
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

  it.effect("shares the pull request and policy reads across a pull request open", () =>
    Effect.gen(function* () {
      const reads = { pullRequest: 0, policies: 0 };
      const release = yield* Deferred.make<void>();
      const provider = yield* make.pipe(
        Effect.provide(
          Layer.mock(AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli)({
            getPullRequest: () =>
              Effect.sync(() => {
                reads.pullRequest += 1;
              }).pipe(Effect.andThen(Deferred.await(release)), Effect.as(PULL_REQUEST)),
            listPolicyChecks: () =>
              Effect.sync(() => {
                reads.policies += 1;
              }).pipe(Effect.andThen(Effect.yieldNow), Effect.as([])),
            listIterations: () => Effect.succeed([ITERATION]),
            listIterationChanges: () => Effect.succeed({ changes: [], truncated: false }),
            listLabels: () => Effect.succeed([]),
            listThreads: () => Effect.succeed([]),
          }),
        ),
      );
      const input = { cwd: "/w", repository: "acme/web", host: "dev.azure.com", number: 7 };

      const open = yield* Effect.forkChild(
        Effect.all(
          [
            provider.getChangeRequest(input),
            provider.getChangeRequestSummary!(input),
            provider.getChangeRequestChecks!(input),
            provider.getChangeRequestPreview!(input),
            provider.getChangeRequestActivity(input),
          ],
          { concurrency: "unbounded" },
        ),
        { startImmediately: true },
      );
      yield* Effect.yieldNow;
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(open);

      expect(reads).toEqual({ pullRequest: 1, policies: 1 });
    }),
  );

  it.effect("reads again for a request that joined a read whose own request went away", () =>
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
          }),
        ),
      );
      const input = { cwd: "/w", repository: "acme/web", host: "dev.azure.com", number: 7 };

      const abandoned = yield* Effect.forkChild(provider.getChangeRequestPreview!(input), {
        startImmediately: true,
      });
      const joined = yield* Effect.forkChild(provider.getChangeRequestPreview!(input), {
        startImmediately: true,
      });
      yield* Fiber.interrupt(abandoned);
      yield* Deferred.succeed(release, undefined);
      const preview = yield* Fiber.join(joined);

      expect(preview.number).toBe(7);
      expect(reads).toBe(2);
    }),
  );

  it.effect("does not answer a refresh with a read from before the reads were dropped", () =>
    Effect.gen(function* () {
      let reads = 0;
      const release = yield* Deferred.make<void>();
      const provider = yield* make.pipe(
        Effect.provide(
          Layer.mock(AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli)({
            getPullRequest: () =>
              Effect.suspend(() => {
                reads += 1;
                return reads === 1
                  ? Deferred.await(release).pipe(Effect.as(PULL_REQUEST))
                  : Effect.succeed({ ...PULL_REQUEST, title: "Renamed" });
              }),
          }),
        ),
      );
      const input = { cwd: "/w", repository: "acme/web", host: "dev.azure.com", number: 7 };

      const before = yield* Effect.forkChild(provider.getChangeRequestPreview!(input), {
        startImmediately: true,
      });
      yield* provider.forgetChangeRequestReads!({ repository: "acme/web", number: 7 });
      const refreshed = yield* provider.getChangeRequestPreview!(input);
      yield* Deferred.succeed(release, undefined);

      expect(refreshed.title).toBe("Renamed");
      expect((yield* Fiber.join(before)).title).toBe(PULL_REQUEST.title);
    }),
  );

  it.effect("reads again for a request that joined a read that failed", () =>
    Effect.gen(function* () {
      let reads = 0;
      let threadReads = 0;
      const release = yield* Deferred.make<void>();
      const provider = yield* make.pipe(
        Effect.provide(
          Layer.mock(AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli)({
            getPullRequest: () =>
              Effect.suspend(() => {
                reads += 1;
                return reads === 1
                  ? Deferred.await(release).pipe(
                      Effect.andThen(
                        Effect.fail(
                          new AzureDevOpsPullRequestCli.AzureDevOpsPullRequestReadError({
                            command: "az",
                            cwd: "/w",
                            operation: "getPullRequest",
                            cause: "connection reset",
                          }),
                        ),
                      ),
                    )
                  : Effect.succeed(PULL_REQUEST);
              }),
            listThreads: () =>
              Effect.sync(() => {
                threadReads += 1;
                return [];
              }),
          }),
        ),
      );
      const input = { cwd: "/w", repository: "acme/web", host: "dev.azure.com", number: 7 };

      const preview = yield* Effect.forkChild(
        Effect.exit(provider.getChangeRequestPreview!(input)),
        {
          startImmediately: true,
        },
      );
      const activity = yield* Effect.forkChild(provider.getChangeRequestActivity(input), {
        startImmediately: true,
      });
      yield* Deferred.succeed(release, undefined);

      expect(Exit.isFailure(yield* Fiber.join(preview))).toBe(true);
      expect((yield* Fiber.join(activity)).commentsTruncated).toBe(false);
      expect({ reads, threadReads }).toEqual({ reads: 2, threadReads: 1 });
    }),
  );

  it.effect("stops the read again when the request that joined it goes away too", () =>
    Effect.gen(function* () {
      let reads = 0;
      let stopped = 0;
      const never = yield* Deferred.make<void>();
      const provider = yield* make.pipe(
        Effect.provide(
          Layer.mock(AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli)({
            getPullRequest: () =>
              Effect.sync(() => {
                reads += 1;
              }).pipe(
                Effect.andThen(Deferred.await(never)),
                Effect.as(PULL_REQUEST),
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    stopped += 1;
                  }),
                ),
              ),
          }),
        ),
      );
      const input = { cwd: "/w", repository: "acme/web", host: "dev.azure.com", number: 7 };

      const abandoned = yield* Effect.forkChild(provider.getChangeRequestPreview!(input), {
        startImmediately: true,
      });
      const joined = yield* Effect.forkChild(provider.getChangeRequestChecks!(input), {
        startImmediately: true,
      });
      yield* Fiber.interrupt(abandoned);
      expect(reads).toBe(2);
      yield* Effect.forkChild(Fiber.interrupt(joined), { startImmediately: true });
      yield* Effect.yieldNow;

      expect(stopped).toBe(2);
    }),
  );
});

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
    operation: "listPolicyChecks",
    cause: "unavailable",
  });

  const provide = (
    listPolicyChecks: AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli["Service"]["listPolicyChecks"],
    pullRequest = PULL_REQUEST,
  ) =>
    make.pipe(
      Effect.provide(
        Layer.mock(AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli)({
          getPullRequest: () => Effect.succeed(pullRequest),
          listIterations: () => Effect.succeed([ITERATION]),
          listIterationChanges: () => Effect.succeed({ changes: [], truncated: false }),
          listPolicyChecks,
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

  it.effect.each([{ statuses: ["pending", "failure"], expected: "failing" }] as const)(
    "summarizes $statuses as $expected",
    ({ statuses, expected }) =>
      Effect.gen(function* () {
        const provider = yield* provide(() => Effect.succeed(statuses.map(check)));
        const summary = yield* provider.getChangeRequestSummary!(REPOSITORY);
        expect(summary.checksState).toBe(expected);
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
});
