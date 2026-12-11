import {
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  PullRequestOperationError,
  PullRequestUnavailableError,
  type PullRequestSummary,
  type OrchestrationV2ServerCommand as OrchestrationCommand,
  type OrchestrationProjectShell,
  type ThreadPullRequestLink,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import {
  type PullRequestTestThread,
  v2PullRequestThread,
} from "../orchestration-v2/testkit/pullRequestFixtures.ts";
import * as PullRequestService from "./PullRequestService.ts";
import * as PullRequestWatchService from "./PullRequestWatchService.ts";
import type { PullRequestTarget } from "./pullRequestTarget.ts";

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const testCrypto = SecureRandom.make((size) => new Uint8Array(size).fill(7));

function makeProject(
  repositoryIdentity: OrchestrationProjectShell["repositoryIdentity"] = {
    canonicalKey: "github.com/t3tools/t3code",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "git@github.com:T3Tools/T3Code.git",
    },
    provider: SourceControlProviderKind.make("github"),
    displayName: "T3Tools/T3Code",
    owner: "T3Tools",
    name: "T3Code",
  },
): OrchestrationProjectShell {
  return {
    id: PROJECT_ID,
    title: "Project",
    workspaceRoot: "/workspace/project",
    defaultModelSelection: null,
    scripts: [],
    repositoryIdentity,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
  };
}

function makeThread(pullRequests: ReadonlyArray<ThreadPullRequestLink>): PullRequestTestThread {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    pullRequests,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-20T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    latestUserMessageAt: "2026-08-20T00:00:00.000Z",
  };
}

function makeLink(
  number: number,
  overrides: Partial<ThreadPullRequestLink> & {
    readonly headBranch?: string;
    readonly baseBranch?: string;
  } = {},
): ThreadPullRequestLink {
  const { headBranch, baseBranch, ...rest } = overrides;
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
            baseBranch: baseBranch ?? "main",
            isDraft: false,
            updatedAt: null,
            syncedAt: "2026-08-27T00:00:00.000Z",
          },
    stack: null,
    ...rest,
  };
}

interface HarnessOptions {
  readonly thread?: PullRequestTestThread | null;
  readonly project?: OrchestrationProjectShell | null;
  readonly readFailure?: PullRequestService.PullRequestError;
  readonly readState?: PullRequestSummary["state"];
  /** Reads naming a port fail, as for projects known by hostname, where another server answers. */
  readonly portUnknown?: boolean;
  readonly readChecksState?: PullRequestSummary["checksState"];
  /** Holds only the first project lookup, so a later call can finish first. */
  readonly holdProject?: {
    readonly reached: Deferred.Deferred<void>;
    readonly release: Deferred.Deferred<void>;
  };
  /** Holds every summary read until this many reads are in flight at once. */
  readonly holdReadsUntil?: number;
  readonly snoozedUntil?: string;
}

const makeHarness = Effect.fn("makePullRequestWatchHarness")(function* (
  options: HarnessOptions = {},
) {
  const commands = yield* Ref.make<ReadonlyArray<OrchestrationCommand>>([]);
  const thread = options.thread === undefined ? makeThread([]) : options.thread;
  const project = options.project === undefined ? makeProject() : options.project;
  let projectLookups = 0;
  const { holdReadsUntil } = options;
  let reads = 0;
  const readsArrived = yield* Deferred.make<void>();
  const dependencies = Layer.mergeAll(
    Layer.mock(Orchestrator.OrchestratorV2)({
      getThreadShell: (id) =>
        Effect.succeed(
          id === thread?.id
            ? {
                ...v2PullRequestThread(thread),
                ...(options.snoozedUntil !== undefined && {
                  snoozedUntil: DateTime.makeUnsafe(options.snoozedUntil),
                }),
              }
            : null,
        ),
      dispatch: (command) =>
        Ref.update(commands, (recorded) => [...recorded, command]).pipe(
          Effect.as({ sequence: 1, storedEvents: [] }),
        ),
    }),
    Layer.mock(PullRequestService.PullRequestService)({
      addressedProject: () =>
        (options.holdProject === undefined || projectLookups++ > 0
          ? Effect.void
          : Deferred.succeed(options.holdProject.reached, undefined).pipe(
              Effect.andThen(Deferred.await(options.holdProject.release)),
            )
        ).pipe(Effect.as(project ?? undefined)),
      summary: (input) =>
        (holdReadsUntil === undefined
          ? Effect.void
          : Effect.suspend(() =>
              ++reads >= holdReadsUntil
                ? Deferred.succeed(readsArrived, undefined)
                : Deferred.await(readsArrived),
            )
        ).pipe(
          Effect.andThen(() =>
            options.readFailure !== undefined
              ? Effect.fail(options.readFailure)
              : options.portUnknown === true && input.host?.includes(":")
                ? Effect.fail(new PullRequestUnavailableError({ reason: "provider-unsupported" }))
                : Effect.succeed({
                    ...input,
                    provider: SourceControlProviderKind.make("github"),
                    title: "Pull request",
                    url: `https://github.com/${input.repository}/pull/${input.number}`,
                    state: options.readState ?? "open",
                    ...(options.readChecksState !== undefined && {
                      checksState: options.readChecksState,
                    }),
                    headBranch: "feature",
                    baseBranch: "main",
                    updatedAt: "2026-08-20T00:00:00.000Z",
                  }),
          ),
        ),
    }),
    Layer.succeed(SecureRandom.SecureRandom, testCrypto),
  );
  const service = yield* PullRequestWatchService.PullRequestWatchService.pipe(
    Effect.provide(PullRequestWatchService.layer.pipe(Layer.provide(dependencies))),
  );
  return {
    commands,
    setWatching: (watching: boolean, target: PullRequestTarget) =>
      service.setWatching({ threadId: THREAD_ID, target, watching }),
  };
});

describe("PullRequestWatchService", () => {
  it.effect("links an unlinked watch even while the host has a transient read failure", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [HarnessOptions, boolean | undefined]> = [
        [{ readChecksState: "pending" }, true],
        [{ readChecksState: "failing" }, false],
        [{}, false],
        [
          {
            readFailure: new PullRequestOperationError({
              operation: "summary",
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
      }
    }),
  );

  it.effect("tells the caller when the checks already passed, since no wake will report it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ readChecksState: "passing" });
      const result = yield* harness.setWatching(true, {
        url: "https://github.com/t3tools/t3code/pull/9",
      });
      expect(result).toMatchObject({ wasWatching: false, checksState: "passing" });
    }),
  );

  it.effect("reports merged PRs without watching and keeps an active watch usable offline", () =>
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
        readFailure: new PullRequestUnavailableError({ reason: "cli-missing" }),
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
    }),
  );

  // regression: the read left out the port, so the default port's merged MR answered for this one
  it.effect("watches an MR on :8443 whose twin on the default port is merged", () =>
    Effect.gen(function* () {
      const urlOn = (host: string) => `https://${host}/group/project/-/merge_requests/42`;
      const linkTo = (host: string) =>
        makeLink(42, {
          host: "git.example.test",
          repository: "group/project",
          url: urlOn(host),
          headBranch: "feature",
        });
      const ported = urlOn("git.example.test:8443");
      const cases: ReadonlyArray<ReadonlyArray<ThreadPullRequestLink>> = [
        [],
        [linkTo("git.example.test"), linkTo("git.example.test:8443")],
      ];
      for (const links of cases) {
        const harness = yield* makeHarness({
          thread: makeThread(links),
          readState: "merged",
          portUnknown: true,
        });
        yield* harness.setWatching(true, { url: ported });
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          { type: "thread.pull-request.watch", watching: true, link: { url: ported } },
        ]);
      }

      const twins = yield* makeHarness({ thread: makeThread(cases[1]!) });
      const ambiguous = yield* twins
        .setWatching(false, { host: "git.example.test", repository: "group/project", number: 42 })
        .pipe(Effect.flip);
      expect(ambiguous).toMatchObject({ _tag: "PullRequestTargetAmbiguousError" });
      expect(yield* Ref.get(twins.commands)).toEqual([]);
    }),
  );

  it.effect("watches a PR linked before a repository rename on its existing link", () =>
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
  );

  it.effect("refuses a watch from a subagent thread, whose parent owns the pull request", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        thread: {
          ...makeThread([makeLink(1, { headBranch: "feature" })]),
          lineage: {
            rootThreadId: ThreadId.make("parent"),
            parentThreadId: ThreadId.make("parent"),
            relationshipToParent: "subagent",
          },
        },
      });
      const error = yield* harness
        .setWatching(true, { repository: "t3tools/t3code", number: 1 })
        .pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "PullRequestWatchFromSubagentError" });
      expect(yield* Ref.get(harness.commands)).toEqual([]);
    }),
  );

  it.effect("does not end a watch silently on a thread snoozed with no end time", () =>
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
  );
});
