import { describe, expect, it, vi } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type { PullRequestCheck, PullRequestCheckStatus } from "@t3tools/contracts/pullRequest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  PullRequestCheckoutRemote,
  type PullRequestProviderError,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import * as AzureDevOpsCredentials from "./AzureDevOpsCredentials.ts";
import * as AzureDevOpsPullRequestCli from "./AzureDevOpsPullRequestCli.ts";
import { make, MAX_DIFF_SPAWNS } from "./AzureDevOpsPullRequestProvider.ts";
import * as AzureDevOpsRest from "./AzureDevOpsRest.ts";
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
  it.effect.each(["REST", "CLI fallback"] as const)(
    "loads an uncached detail through %s with the selected organization's token",
    (mode) => {
      const projectId = "11112222-3333-4444-8555-666677778888";
      const organization = "https://dev.azure.com/acme";
      const repositoryApi = `${organization}/platform/_apis/git/repositories/web`;
      const pullRequest = {
        pullRequestId: 7,
        title: "Add the page",
        status: "active",
        sourceRefName: "refs/heads/feat/page",
        targetRefName: "refs/heads/main",
        creationDate: "2026-07-01T00:00:00Z",
        repository: {
          name: "web",
          url: repositoryApi,
          webUrl: `${organization}/platform/_git/web`,
          project: { id: projectId, name: "platform" },
        },
      };
      const policy = (name: string, type = "0609b952-1397-4640-95ec-e00a01b2c241") => ({
        status: "approved",
        configuration: { type: { id: type }, isBlocking: true, settings: { displayName: name } },
      });
      const mergePolicy = (settings: Record<string, boolean>) => ({
        status: "approved",
        configuration: {
          type: { id: "fa4e907d-c16b-4a4c-9dfa-4916e5d171ab" },
          isBlocking: true,
          settings,
        },
      });
      const cliReads: string[] = [];
      const host = TestSourceControlHost.layer({
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sourceControlHosts: {
            "azure-devops": {
              tokens: { "dev.azure.com/acme": "acme-pat", "dev.azure.com/other": "other-pat" },
            },
          },
        },
        process: {
          run: ({ command, args, env }) =>
            Effect.sync(() => {
              expect(command).toBe("az");
              expect(args).toContain(organization);
              expect(env?.AZURE_DEVOPS_EXT_PAT).toBe("acme-pat");
              if (args[2] === "show") {
                cliReads.push("show");
                return TestSourceControlHost.processOutput(JSON.stringify(pullRequest));
              }
              if (args[2] === "policy") {
                cliReads.push(`policy:${args[args.indexOf("--skip") + 1]}`);
                return TestSourceControlHost.processOutput(
                  JSON.stringify([policy("CLI checks"), mergePolicy({ allowRebase: true })]),
                );
              }
              expect(args).toContain("pullRequestLabels");
              cliReads.push("labels");
              return TestSourceControlHost.processOutput(
                JSON.stringify({ value: [{ name: "cli-label" }] }),
              );
            }),
        },
      });
      const policyOffsets: Array<string | null> = [];
      const httpReads: string[] = [];
      const http = HttpClient.make((request, url) =>
        Effect.sync(() => {
          expect(request.headers.authorization).toBe(
            `Basic ${Buffer.from(":acme-pat").toString("base64")}`,
          );
          expect(url.host).toBe("dev.azure.com");
          expect(url.pathname.startsWith("/acme/")).toBe(true);
          httpReads.push(url.pathname);
          const answer = (body: unknown) =>
            HttpClientResponse.fromWeb(request, Response.json(body));
          if (url.pathname === "/acme/_apis/git/pullrequests/7") {
            return answer(
              mode === "REST"
                ? pullRequest
                : {
                    ...pullRequest,
                    title: "Wrong organization",
                    repository: {
                      ...pullRequest.repository,
                      url: repositoryApi.replace("/acme/", "/other/"),
                    },
                  },
            );
          }
          if (url.pathname.endsWith("/labels")) {
            return mode === "REST"
              ? answer({ value: [{ name: "rest-label" }] })
              : HttpClientResponse.fromWeb(request, new Response(null, { status: 503 }));
          }
          if (url.pathname.endsWith("/iterations")) return answer({ value: [] });
          expect(url.pathname).toBe(`/acme/${projectId}/_apis/policy/evaluations`);
          expect(url.searchParams.get("api-version")).toBe("7.1-preview.1");
          expect(url.searchParams.get("artifactId")).toBe(
            `vstfs:///CodeReview/CodeReviewId/${projectId}/7`,
          );
          expect(url.searchParams.get("$top")).toBe("100");
          const offset = url.searchParams.get("$skip");
          policyOffsets.push(offset);
          return answer({
            value:
              offset === "0"
                ? [
                    policy("First page"),
                    mergePolicy({ allowNoFastForward: true, allowSquash: true }),
                    ...Array.from({ length: 98 }, () => policy("Filtered", "reviewer")),
                  ]
                : mode === "REST"
                  ? [policy("Second page"), mergePolicy({ allowSquash: true, allowRebase: true })]
                  : [{ status: "running" }],
          });
        }),
      );
      const cliLayer = AzureDevOpsPullRequestCli.layer.pipe(
        Layer.provide(AzureDevOpsRest.layer),
        Layer.provide(AzureDevOpsCli.layer),
        Layer.provide(AzureDevOpsCredentials.layer),
        Layer.provide(host),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
        Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
        Layer.provide(Layer.succeed(HostProcess.Environment, { AZURE_EXTENSION_DIR: "/ext" })),
        Layer.provide(NodeServices.layer),
      );
      return Effect.gen(function* () {
        const provider = yield* make;
        const detail = yield* provider
          .getChangeRequest({
            cwd: "/w",
            repository: "platform/web",
            host: "dev.azure.com",
            number: 7,
          })
          .pipe(
            Effect.provideService(
              PullRequestCheckoutRemote,
              "git@ssh.dev.azure.com:v3/acme/platform/web",
            ),
          );
        expect(detail.title).toBe("Add the page");
        expect(detail.labels.map(({ name }) => name)).toEqual([
          mode === "REST" ? "rest-label" : "cli-label",
        ]);
        expect(detail.checks.map(({ name }) => name).sort()).toEqual(
          mode === "REST" ? ["First page", "Second page"] : ["CLI checks"],
        );
        expect(detail.mergeCapabilities).toEqual({
          merge: false,
          squash: mode === "REST",
          rebase: mode === "CLI fallback",
        });
        expect(policyOffsets).toEqual(["0", "100"]);
        expect(httpReads).toHaveLength(5);
        expect(cliReads.sort()).toEqual(mode === "REST" ? [] : ["labels", "policy:0", "show"]);
      }).pipe(Effect.provide(cliLayer));
    },
  );

  it.effect.each([
    "/labels",
    "/iterations",
    "/changes",
    "/policy/evaluations",
    "/threads",
  ] as const)("pauses instead of running az when Azure throttles %s", (throttled) => {
    const run = vi.fn();
    const organization = "https://dev.azure.com/acme";
    const pullRequest = {
      pullRequestId: 7,
      title: "Add the page",
      status: "active",
      sourceRefName: "refs/heads/feat/page",
      targetRefName: "refs/heads/main",
      creationDate: "2026-07-01T00:00:00Z",
      repository: {
        name: "web",
        url: `${organization}/platform/_apis/git/repositories/web`,
        webUrl: `${organization}/platform/_git/web`,
        project: { id: "4f1c7c0e-0000-4000-8000-000000000001", name: "platform" },
      },
    };
    const iteration = {
      id: 1,
      sourceRefCommit: { commitId: "a".repeat(40) },
      commonRefCommit: { commitId: "b".repeat(40) },
    };
    const http = HttpClient.make((request, url) =>
      Effect.sync(() =>
        HttpClientResponse.fromWeb(
          request,
          url.pathname.endsWith(throttled)
            ? new Response(null, { status: 429, headers: { "retry-after": "120" } })
            : Response.json(
                url.pathname.endsWith("/pullrequests/7")
                  ? pullRequest
                  : { value: url.pathname.endsWith("/iterations") ? [iteration] : [] },
              ),
        ),
      ),
    );
    const cliLayer = AzureDevOpsPullRequestCli.layer.pipe(
      Layer.provide(AzureDevOpsRest.layer),
      Layer.provide(AzureDevOpsCli.layer),
      Layer.provide(AzureDevOpsCredentials.layer),
      Layer.provide(
        TestSourceControlHost.layer({
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            sourceControlHosts: {
              "azure-devops": { tokens: { "dev.azure.com/acme": "acme-pat" } },
            },
          },
          process: { run },
        }),
      ),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
      Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
      Layer.provide(Layer.succeed(HostProcess.Environment, { AZURE_EXTENSION_DIR: "/ext" })),
      Layer.provide(NodeServices.layer),
    );
    return Effect.gen(function* () {
      const provider = yield* make;
      const input = { cwd: "/w", repository: "platform/web", host: "dev.azure.com", number: 7 };
      const read: Effect.Effect<object, PullRequestProviderError> =
        throttled === "/threads"
          ? provider.getChangeRequestActivity(input)
          : provider.getChangeRequest(input);
      const error = yield* read.pipe(
        Effect.provideService(
          PullRequestCheckoutRemote,
          "git@ssh.dev.azure.com:v3/acme/platform/web",
        ),
        Effect.flip,
      );
      expect(error).toMatchObject({ reason: "rate-limited", retryAt: 120_000 });
      expect(run).not.toHaveBeenCalled();
    }).pipe(Effect.provide(cliLayer));
  });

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

  it.effect("shares a throttled pull request read with the conversation waiting on it", () =>
    Effect.gen(function* () {
      let reads = 0;
      const release = yield* Deferred.make<void>();
      const provider = yield* make.pipe(
        Effect.provide(
          Layer.mock(AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli)({
            getPullRequest: () =>
              Effect.sync(() => {
                reads += 1;
              }).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(
                  new AzureDevOpsRest.AzureDevOpsRestRateLimitError({
                    status: 429,
                    retryAt: 120_000,
                  }),
                ),
              ),
          }),
        ),
      );
      const input = { cwd: "/w", repository: "acme/web", host: "dev.azure.com", number: 7 };
      const detail = yield* Effect.forkChild(Effect.flip(provider.getChangeRequest(input)), {
        startImmediately: true,
      });
      const activity = yield* Effect.forkChild(
        Effect.flip(provider.getChangeRequestActivity(input)),
        { startImmediately: true },
      );
      yield* Deferred.succeed(release, undefined);

      const throttled = { reason: "rate-limited", retryAt: 120_000 };
      expect(yield* Fiber.join(detail)).toMatchObject(throttled);
      expect(yield* Fiber.join(activity)).toMatchObject(throttled);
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

describe("pull request locations", () => {
  it.effect("reads the location again when the checkout's remote names another organization", () =>
    Effect.gen(function* () {
      const acme = {
        project: "platform",
        repository: "web",
        apiUrl: "https://dev.azure.com/acme/platform/_apis/git/repositories/r1",
      };
      const globex = {
        ...acme,
        apiUrl: "https://dev.azure.com/globex/platform/_apis/git/repositories/r2",
      };
      let checkoutLocation = acme;
      let locationReads = 0;
      let iterationReads = 0;
      let changeReads = 0;
      const provider = yield* make.pipe(
        Effect.provide(
          Layer.mock(AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli)({
            getPullRequest: () =>
              Effect.sync(() => {
                locationReads += 1;
                return { ...PULL_REQUEST, location: checkoutLocation };
              }),
            listIterations: () =>
              Effect.sync(() => {
                iterationReads += 1;
                return [ITERATION];
              }),
            listIterationChanges: ({ location }) =>
              Effect.sync(() => {
                changeReads += 1;
                const path = location.apiUrl === acme.apiUrl ? "acme.ts" : "globex.ts";
                return { changes: [change(path, "new")], truncated: false };
              }),
            readItemContent: ({ location }) =>
              Effect.succeed({ contents: `${location.apiUrl}\n`, isBinary: false }),
            ...NO_BLOBS,
          }),
        ),
      );
      // Both organizations hold a repository of this name, which is all the service passes.
      const readDiff = (organization: string) =>
        provider
          .getDiff({ cwd: "/w", repository: "web", host: "dev.azure.com", number: 7 })
          .pipe(
            Effect.provideService(
              PullRequestCheckoutRemote,
              `https://dev.azure.com/${organization}/platform/_git/web`,
            ),
          );

      const first = yield* readDiff("acme");
      const repeated = yield* readDiff("acme");
      checkoutLocation = globex;
      const second = yield* readDiff("globex");

      expect(patchedPaths(first.patch)).toEqual(["acme.ts"]);
      expect(repeated.patch).toBe(first.patch);
      expect(patchedPaths(second.patch)).toEqual(["globex.ts"]);
      expect(second.patch).toContain(`+${globex.apiUrl}`);
      // A first page always lists iterations again, to see a new push.
      expect(locationReads).toBe(2);
      expect(iterationReads).toBe(3);
      expect(changeReads).toBe(2);
    }),
  );
});

describe("getViewer", () => {
  it.effect("reports an unreadable saved token as its own failure, not an az sign-in", () =>
    Effect.gen(function* () {
      const provider = yield* make.pipe(
        Effect.provide(
          Layer.mock(AzureDevOpsPullRequestCli.AzureDevOpsPullRequestCli)({
            getViewer: () =>
              Effect.fail(
                new AzureDevOpsCli.AzureDevOpsSavedTokenUnreadableError({
                  operation: "execute",
                  command: "az",
                  cwd: "/w",
                  argumentCount: 0,
                  cause: "locked",
                }),
              ),
          }),
        ),
      );

      const error = yield* Effect.flip(provider.getViewer({ cwd: "/w" }));

      expect(error.reason).toBe("failed");
      expect(error.detail).toContain("secret provider");
    }),
  );
});
