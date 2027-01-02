import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ServerCommand as OrchestrationCommand,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { PullRequestSummary } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { PullRequestProviderError } from "@t3tools/source-control-core/server/PullRequestProvider";
import {
  fakeDiscovery,
  fakePullRequestProvider,
  fakeSourceControlProvider,
} from "@t3tools/source-control-testing/fakeSourceControlDriver";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { evaluatePullRequestWatch } from "../orchestration-v2/pullRequestWatch.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { makePullRequestServiceHarness } from "../../testkit/PullRequestServiceHarness.ts";
import * as PullRequestWatchService from "./PullRequestWatchService.ts";
import type { PullRequestTarget } from "./pullRequestTarget.ts";

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const NOW = DateTime.makeUnsafe("2026-08-20T00:00:00.000Z");

function makeProject(proxyHost?: string): OrchestrationProjectShell {
  return {
    id: PROJECT_ID,
    title: "Project",
    workspaceRoot: "/workspace/project",
    defaultModelSelection: null,
    scripts: [],
    repositoryIdentity: {
      canonicalKey: `${proxyHost ?? "github.com"}/t3tools/t3code`,
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl:
          proxyHost === undefined
            ? "git@github.com:T3Tools/T3Code.git"
            : `https://${proxyHost}/T3Tools/T3Code.git`,
      },
      provider: SourceControlProviderKind.make("github"),
      displayName: "T3Tools/T3Code",
      owner: "T3Tools",
      name: "T3Code",
    },
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
  };
}

function makeThread(
  pullRequests: ReadonlyArray<ThreadPullRequestLink>,
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    pullRequests,
    lineage: {
      rootThreadId: THREAD_ID,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: DateTime.makeUnsafe("2026-08-01T00:00:00.000Z"),
    updatedAt: NOW,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeLink(
  number: number,
  overrides: Partial<ThreadPullRequestLink> & {
    readonly headBranch?: string;
  } = {},
): ThreadPullRequestLink {
  const { headBranch, ...rest } = overrides;
  return {
    host: "github.com",
    repository: "t3tools/t3code",
    number,
    url: `https://github.com/t3tools/t3code/pull/${number}`,
    source: "manual",
    linkedAt: "2026-08-10T00:00:00.000Z",
    snapshot:
      headBranch === undefined
        ? null
        : {
            state: "open",
            title: `PR ${number}`,
            headBranch,
            baseBranch: "main",
            isDraft: false,
            updatedAt: null,
            syncedAt: "2026-08-27T00:00:00.000Z",
          },
    stack: null,
    ...rest,
  };
}

interface HarnessOptions {
  /** Reach the repository through this GitHub proxy instead of github.com. */
  readonly proxyHost?: string;
  readonly thread?: OrchestrationV2AppThread;
  readonly readFailure?: PullRequestProviderError;
  readonly readState?: PullRequestSummary["state"];
  readonly readChecksState?: PullRequestSummary["checksState"];
  readonly snoozedUntil?: string;
}

const makeHarness = Effect.fn("makePullRequestWatchHarness")(function* (
  options: HarnessOptions = {},
) {
  const commands = yield* Ref.make<ReadonlyArray<OrchestrationCommand>>([]);
  const readHosts = yield* Ref.make<ReadonlyArray<string>>([]);
  const thread = options.thread ?? makeThread([]);
  let draws = 0;
  const testCrypto = SecureRandom.make((size) => new Uint8Array(size).fill(++draws));

  const databaseLayer = SqlitePersistence.layerMemory;
  const runtimeLayer = ProviderReplayHarness.layerWithRegistry(
    { name: "pr-watch-service" },
    ProviderAdapterRegistry.layerFromAdapters([]),
  ).pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(databaseLayer));

  const runtimeContext = yield* Layer.build(runtimeLayer);
  const engine = Context.get(runtimeContext, Orchestrator.OrchestratorV2);
  const eventSink = Context.get(runtimeContext, EventSink.EventSinkV2);
  const seededThread =
    options.snoozedUntil === undefined
      ? thread
      : { ...thread, snoozedUntil: DateTime.makeUnsafe(options.snoozedUntil) };
  yield* eventSink.write({
    events: [
      {
        id: EventId.make(`event:seed:${thread.id}`),
        type: "thread.created",
        threadId: thread.id,
        occurredAt: NOW,
        payload: seededThread,
      },
    ],
  });

  const observedOrchestrator = Layer.succeed(Orchestrator.OrchestratorV2, {
    ...engine,
    dispatch: (command) =>
      Ref.update(commands, (recorded) => [...recorded, command]).pipe(
        Effect.andThen(engine.dispatch(command)),
      ),
  });

  const prHarness = yield* makePullRequestServiceHarness({
    projects: [makeProject(options.proxyHost)],
    sourceControlRegistrations: [
      {
        kind: SourceControlProviderKind.make("github"),
        discovery: fakeDiscovery("github"),
        provider: fakeSourceControlProvider("github", {
          getRepositoryCloneUrls: ({ repository }) => {
            const url = `https://github.com/${repository}`;
            return Effect.succeed({ nameWithOwner: repository, url, sshUrl: url });
          },
        }),
      },
    ],
    providers: [
      fakePullRequestProvider("github", {
        getChangeRequestSummary: ({ host, number, repository }) =>
          Ref.update(readHosts, (hosts) => [...hosts, host]).pipe(
            Effect.andThen(
              options.readFailure !== undefined
                ? Effect.fail(options.readFailure)
                : Effect.succeed({
                    number,
                    title: "Pull request",
                    url: `https://github.com/${repository}/pull/${number}`,
                    state: options.readState ?? "open",
                    isDraft: false,
                    headBranch: "feature",
                    baseBranch: "main",
                    author: { login: "julius", name: null, avatarUrl: null },
                    createdAt: "2026-08-19T00:00:00.000Z",
                    updatedAt: "2026-08-20T00:00:00.000Z",
                    labels: [],
                    ...(options.readChecksState === undefined
                      ? {}
                      : { checksState: options.readChecksState }),
                  }),
            ),
          ),
      }),
    ],
  });

  const dependencies = Layer.mergeAll(
    observedOrchestrator,
    prHarness.layer,
    Layer.succeed(SecureRandom.SecureRandom, testCrypto),
  );
  const service = yield* PullRequestWatchService.PullRequestWatchService.pipe(
    Effect.provide(PullRequestWatchService.layer.pipe(Layer.provide(dependencies))),
  );
  return {
    commands,
    readHosts,
    getThread: () => engine.getThreadShell(THREAD_ID),
    setWatching: (watching: boolean, target: PullRequestTarget, until?: "merged") =>
      service.setWatching({ threadId: THREAD_ID, target, watching, until }),
  };
});

describe("PullRequestWatchService", () => {
  it.effect("links an unlinked watch even while the host has a transient read failure", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cases: ReadonlyArray<readonly [HarnessOptions, boolean | undefined]> = [
          [{ readChecksState: "pending" }, true],
          [{ readChecksState: "failing" }, false],
          [{}, false],
          [
            {
              readFailure: new PullRequestProviderError({
                provider: SourceControlProviderKind.make("github"),
                operation: "getChangeRequestSummary",
                reason: "failed",
                detail: "The host is temporarily unavailable.",
              }),
            },
            undefined,
          ],
        ];
        for (const [options, checksPending] of cases) {
          const harness = yield* makeHarness(options);
          const result = yield* harness.setWatching(true, {
            url: "https://github.com/t3tools/t3code/pull/9",
          });
          expect(result).toMatchObject({ number: 9, wasWatching: false });
          const commands = yield* Ref.get(harness.commands);
          expect(commands).toMatchObject([
            {
              type: "thread.pull-request.watch",
              number: 9,
              watching: true,
              link: { url: "https://github.com/t3tools/t3code/pull/9", source: "agent" },
            },
          ]);
          const [command] = commands;
          expect(command?.type === "thread.pull-request.watch" ? command.checksPending : null).toBe(
            checksPending,
          );
          const persisted = yield* harness.getThread();
          expect(persisted?.pullRequests?.some((link) => link.number === 9 && link.watch)).toBe(
            true,
          );
        }
      }),
    ),
  );

  it.effect("tells the caller when the checks already passed, since no wake will report it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness({ readChecksState: "passing" });
        const result = yield* harness.setWatching(true, {
          url: "https://github.com/t3tools/t3code/pull/9",
        });
        expect(result).toMatchObject({ wasWatching: false, checksState: "passing" });
      }),
    ),
  );

  it.effect("wakes once for CI that passes before the first read when none was reported yet", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness({ readChecksState: null });
        const result = yield* harness.setWatching(true, { number: 9 }, "merged");
        expect(result).toMatchObject({ watching: true, wasWatching: false });
        expect(result).not.toHaveProperty("checksState");
        const watch = (yield* harness.getThread())!.pullRequests![0]!.watch!;
        const green: Parameters<typeof evaluatePullRequestWatch>[1] = {
          capabilities: {
            diff: true,
            comment: true,
            actions: [],
            mergeMethods: [],
            search: false,
            review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
            reviewers: { request: false, listCandidates: false },
          },
          headSha: "abc1234",
          checks: [{ name: "test", status: "success", description: null, url: null }],
          mergeability: "mergeable",
          viewer: "julius",
          author: { login: "julius", name: null, avatarUrl: null },
        };
        const first = evaluatePullRequestWatch(watch, green, [], 0);
        expect(first.changes).toEqual([{ kind: "checks-passed", count: 1, required: false }]);
        expect(evaluatePullRequestWatch(first.next, green, [], 0).changes).toEqual([]);
      }),
    ),
  );

  it.effect("watches and unwatches a PR named by number alone in the project's repository", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        expect(yield* harness.setWatching(true, { number: 9 })).toMatchObject({
          host: "github.com",
          repository: "t3tools/t3code",
          number: 9,
          watching: true,
        });
        expect(yield* harness.setWatching(false, { number: 9 })).toMatchObject({
          repository: "t3tools/t3code",
          number: 9,
          wasWatching: true,
        });
      }),
    ),
  );

  it.effect("watches and unwatches the branch's PR when the call names none", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(7)], {
            branch: "feature",
            branchPullRequest: {
              projectId: PROJECT_ID,
              repository: "t3tools/t3code",
              number: 9,
              url: "https://github.com/t3tools/t3code/pull/9",
            },
          }),
        });
        expect(yield* harness.setWatching(true, {})).toMatchObject({ number: 9, watching: true });
        expect(yield* harness.setWatching(false, {})).toMatchObject({
          number: 9,
          wasWatching: true,
        });
        // A repository alone names no pull request, and may not be the branch's.
        expect(
          yield* harness.setWatching(false, { repository: "acme/web" }).pipe(Effect.flip),
        ).toMatchObject({ _tag: "PullRequestTargetIncompleteError" });

        const none = yield* makeHarness({ thread: makeThread([makeLink(7)]) });
        expect(yield* none.setWatching(false, {}).pipe(Effect.flip)).toMatchObject({
          _tag: "PullRequestBranchHasNoneError",
        });
      }),
    ),
  );

  it.effect("reports merged PRs without watching and keeps an active watch usable offline", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const freshMerged = yield* makeHarness({ readState: "merged" });
        expect(
          yield* freshMerged.setWatching(true, { repository: "t3tools/t3code", number: 1 }),
        ).toMatchObject({ number: 1, watching: false, wasWatching: false, state: "merged" });
        expect(yield* Ref.get(freshMerged.commands)).toEqual([]);

        const watch = {
          startedAt: "2026-08-20T00:00:00.000Z",
          headSha: null,
          failedChecks: [],
          passed: false,
          passedChecks: [],
          remarksThrough: "2026-08-20T00:00:00.000Z",
          remarkIds: [],
          conflicting: false,
          wakes: 0,
        };
        const merged = makeLink(1, { headBranch: "done" });
        const harness = yield* makeHarness({
          readFailure: new PullRequestProviderError({
            provider: SourceControlProviderKind.make("github"),
            operation: "getChangeRequestSummary",
            reason: "missing-tool",
            detail: "gh is not installed.",
          }),
          thread: makeThread([
            { ...merged, snapshot: merged.snapshot && { ...merged.snapshot, state: "merged" } },
            makeLink(2, { headBranch: "idle" }),
            makeLink(3, { headBranch: "watched", watch }),
          ]),
        });
        expect(
          yield* harness.setWatching(true, { repository: "t3tools/t3code", number: 1 }),
        ).toMatchObject({ number: 1, watching: false, state: "merged" });
        expect(
          yield* harness.setWatching(true, { repository: "t3tools/t3code", number: 3 }),
        ).toMatchObject({ watching: true, wasWatching: true });
        expect(
          yield* harness.setWatching(false, { repository: "t3tools/t3code", number: 3 }),
        ).toMatchObject({ wasWatching: true });
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          { type: "thread.pull-request.watch", number: 3, watching: true },
          { type: "thread.pull-request.watch", number: 3, watching: false },
        ]);
        const persisted = yield* harness.getThread();
        expect(persisted?.pullRequests?.find((link) => link.number === 3)?.watch).toBeUndefined();
      }),
    ),
  );

  it.effect("watches a PR linked before a repository rename on its existing link", () =>
    Effect.scoped(
      Effect.gen(function* () {
        // link_pull_request on the old name stores the old repository with the URL the host reports.
        const linked = makeLink(9, {
          repository: "t3tools/old-name",
          url: "https://github.com/t3tools/new-name/pull/9",
          source: "agent",
          headBranch: "feature",
        });
        const harness = yield* makeHarness({ thread: makeThread([linked]) });
        yield* harness.setWatching(true, { url: "https://github.com/t3tools/new-name/pull/9" });
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          {
            type: "thread.pull-request.watch",
            host: "github.com",
            repository: "t3tools/old-name",
            number: 9,
            watching: true,
          },
        ]);
      }),
    ),
  );

  it.effect("watches a PR behind a GitHub proxy, by number or URL, on one link", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const url = "https://github.com/t3tools/t3code/pull/9";
        // Saved while the proxy was down, and not synced since.
        const proxied = {
          host: "proxy.example",
          url: "https://proxy.example/t3tools/t3code/pull/9",
        };
        for (const links of [[], [makeLink(9)], [makeLink(9, proxied)]]) {
          for (const target of [{ number: 9 }, { url }]) {
            const harness = yield* makeHarness({
              proxyHost: "proxy.example",
              thread: makeThread(links),
            });
            expect(yield* harness.setWatching(true, target)).toMatchObject({ watching: true, url });
            expect(yield* Ref.get(harness.readHosts)).toEqual(["proxy.example"]);
            const persisted = (yield* harness.getThread())?.pullRequests;
            expect(persisted).toHaveLength(1);
            expect(persisted?.[0]).toMatchObject({
              host: links[0]?.host ?? "github.com",
              number: 9,
            });
            expect(yield* harness.setWatching(false, target)).toMatchObject({ wasWatching: true });
            expect((yield* harness.getThread())?.pullRequests?.[0]?.watch).toBeUndefined();
          }
        }
      }),
    ),
  );

  it.effect("refuses a watch from a subagent thread, whose parent owns the pull request", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(1, { headBranch: "feature" })], {
            lineage: {
              rootThreadId: ThreadId.make("parent"),
              parentThreadId: ThreadId.make("parent"),
              relationshipToParent: "subagent",
            },
          }),
        });
        const error = yield* harness
          .setWatching(true, { repository: "t3tools/t3code", number: 1 })
          .pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "PullRequestWatchFromSubagentError" });
        expect(yield* Ref.get(harness.commands)).toEqual([]);
      }),
    ),
  );

  it.effect("does not end a watch silently on a thread snoozed with no end time", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const watch = {
          startedAt: "2026-08-20T00:00:00.000Z",
          headSha: null,
          failedChecks: [],
          passed: false,
          passedChecks: [],
          remarksThrough: "2026-08-20T00:00:00.000Z",
          remarkIds: [],
          conflicting: false,
          wakes: 0,
        };
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(3, { headBranch: "approved", watch })]),
          snoozedUntil: "9999-12-31T23:59:59.000Z",
        });
        const result = yield* harness.setWatching(false, {
          repository: "t3tools/t3code",
          number: 3,
        });
        expect(result).toMatchObject({ wasWatching: true });
        // The watch was the only thing that could bring this thread back, so ending it must either
        // wake the thread or tell the agent it is still snoozed.
        const wokeThread = (yield* Ref.get(harness.commands)).some(
          (command) => command.type === "thread.unsnooze",
        );
        const toldStillSnoozed = JSON.stringify(result).toLowerCase().includes("snooze");
        expect({ wokeThread, toldStillSnoozed }).not.toEqual({
          wokeThread: false,
          toldStillSnoozed: false,
        });
      }),
    ),
  );
});
