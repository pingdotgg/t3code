import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import type { PullRequestCheck, PullRequestCheckStatus } from "@t3tools/contracts/pullRequest";

import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import * as AzureDevOpsPullRequestCli from "./AzureDevOpsPullRequestCli.ts";
import { make, MAX_DIFF_SPAWNS } from "./AzureDevOpsPullRequestProvider.ts";
import { MAX_DIFF_SLICE_BYTES } from "./azureDevOpsDiff.ts";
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

  it.effect.each([{ statuses: ["pending", "failure"], expected: "failing" }] as const)(
    "summarizes $statuses as $expected",
    ({ statuses, expected }) =>
      Effect.gen(function* () {
        const provider = yield* provide(() => Effect.succeed(policies(statuses.map(check))));
        const summary = yield* provider.getChangeRequestSummary!(REPOSITORY);
        expect(summary.checksState).toBe(expected);
      }),
  );

  it.effect(
    "reads PR and policy pages concurrently in getChangeRequestSummary when parallelization is allowed",
    () =>
      Effect.gen(function* () {
        const prStarted = yield* Deferred.make<void>();
        const policiesStarted = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let decodedDraft: boolean | undefined;

        const provider = yield* make.pipe(
          Effect.provide(
            Layer.mock(AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli)({
              batchesReads: true,
              canParallelizePolicyRead: () => Effect.succeed(true),
              getPullRequest: () =>
                Deferred.succeed(prStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as({ ...PULL_REQUEST, isDraft: true }),
                ),
              readPolicyPages: () =>
                Deferred.succeed(policiesStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as((isDraft: boolean) => {
                    decodedDraft = isDraft;
                    return Effect.succeed(policies([check("success")]));
                  }),
                ),
            }),
          ),
        );

        expect(provider.batchesReads).toBe(true);
        const fiber = yield* Effect.forkChild(provider.getChangeRequestSummary!(REPOSITORY), {
          startImmediately: true,
        });
        yield* Effect.all([Deferred.await(prStarted), Deferred.await(policiesStarted)], {
          concurrency: "unbounded",
        });
        yield* Deferred.succeed(release, undefined);
        const summary = yield* Fiber.join(fiber);
        expect(summary.isDraft).toBe(true);
        expect(summary.checksState).toBe("passing");
        expect(decodedDraft).toBe(true);
      }),
  );

  it.effect(
    "preserves getPullRequest not-found error precedence in parallel getChangeRequestChecks",
    () =>
      Effect.gen(function* () {
        const releasePr = yield* Deferred.make<void>();
        const provider = yield* make.pipe(
          Effect.provide(
            Layer.mock(AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli)({
              canParallelizePolicyRead: () => Effect.succeed(true),
              getPullRequest: () =>
                Deferred.await(releasePr).pipe(
                  Effect.andThen(
                    Effect.fail(
                      new AzureDevOpsCli.AzureDevOpsPullRequestNotFoundError({
                        operation: "execute",
                        command: "az",
                        cwd: "/w",
                        argumentCount: 3,
                      }),
                    ),
                  ),
                ),
              readPolicyPages: () =>
                Effect.fail(
                  new AzureDevOpsPullRequestCli.AzureDevOpsPullRequestReadError({
                    command: "az",
                    cwd: "/w",
                    operation: "readPolicies",
                    cause: "policy boom",
                  }),
                ),
            }),
          ),
        );

        expect(provider.batchesReads).toBe(false);
        const fiber = yield* Effect.forkChild(
          Effect.result(provider.getChangeRequestChecks!(REPOSITORY)),
          { startImmediately: true },
        );
        yield* Effect.yieldNow;
        yield* Deferred.succeed(releasePr, undefined);
        const result = yield* Fiber.join(fiber);
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure.reason).toBe("not-found");
        }

        // Fast PR failure must return immediately and interrupt a stalled policy read.
        const policiesStarted = yield* Deferred.make<void>();
        let policyInterrupted = false;
        const providerInterrupt = yield* make.pipe(
          Effect.provide(
            Layer.mock(AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli)({
              canParallelizePolicyRead: () => Effect.succeed(true),
              getPullRequest: () =>
                Deferred.await(policiesStarted).pipe(
                  Effect.andThen(
                    Effect.fail(
                      new AzureDevOpsCli.AzureDevOpsPullRequestNotFoundError({
                        operation: "execute",
                        command: "az",
                        cwd: "/w",
                        argumentCount: 3,
                      }),
                    ),
                  ),
                ),
              readPolicyPages: () =>
                Deferred.succeed(policiesStarted, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() =>
                    Effect.sync(() => {
                      policyInterrupted = true;
                    }),
                  ),
                ),
            }),
          ),
        );
        const fastErr = yield* Effect.result(providerInterrupt.getChangeRequestChecks!(REPOSITORY));
        expect(Result.isFailure(fastErr)).toBe(true);
        if (Result.isFailure(fastErr)) {
          expect(fastErr.failure.reason).toBe("not-found");
        }
        expect(policyInterrupted).toBe(true);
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
