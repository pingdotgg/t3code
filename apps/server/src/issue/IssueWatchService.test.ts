import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import {
  IssueTrackerKind,
  ProjectId,
  ThreadId,
  IssueOperationError,
  type IssueDetail,
  type ThreadIssueLink,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as IssueService from "./IssueService.ts";
import * as Watch from "./IssueWatchService.ts";
import { v2PullRequestThread } from "../orchestration-v2/testkit/pullRequestFixtures.ts";
import { ProviderInstanceId } from "@t3tools/contracts";
const detail: IssueDetail = {
  tracker: IssueTrackerKind.make("redmine"),
  host: "github.com",
  scope: "t3tools/t3code",
  key: "7",
  displayKey: "#7",
  title: "Seven",
  url: "https://github.com/T3Tools/T3Code/issues/7",
  author: null,
  state: { category: "open", name: "open" },
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-02T00:00:00.000Z",
  closedAt: null,
  assignees: [],
  labels: [],
  commentCount: 0,
  projectId: ProjectId.make("project"),
  projectTitle: "Project",
  writable: true,
  capabilities: {
    create: true,
    edit: true,
    comment: true,
    labels: true,
    assignees: true,
    reactions: false,
    templates: false,
    linkedPullRequests: true,
    events: true,
    search: true,
  },
  states: [],
  viewerPermissions: { setState: true, comment: true, edit: true, labels: true, assignees: true },
  viewer: null,
  body: "",
  comments: [],
  commentsCursor: null,
  events: [],
  linkedPullRequests: [],
};

const threadId = ThreadId.make("thread");
const link: ThreadIssueLink = {
  tracker: detail.tracker,
  host: detail.host,
  scope: detail.scope,
  key: detail.key,
  projectId: detail.projectId,
  url: detail.url,
  displayKey: detail.displayKey,
  title: detail.title,
  source: "agent",
  linkedAt: detail.createdAt,
};
const thread = v2PullRequestThread({
  id: threadId,
  projectId: detail.projectId,
  title: "Watch",
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  createdAt: detail.createdAt,
  updatedAt: detail.updatedAt,
  archivedAt: null,
  pullRequests: [],
  latestUserMessageAt: detail.updatedAt,
  settledAt: null,
  settledOverride: null,
});

const harness = Effect.fn("watchHarness")(function* (
  read: () => Effect.Effect<IssueDetail, IssueOperationError>,
) {
  const commands: OrchestrationV2ServerCommand[] = [];
  let links = [link];
  let handoff: typeof thread.handoff;
  const dependencies = Layer.mergeAll(
    NodeCrypto.layer,
    Layer.mock(IssueService.IssueService)({ detail: read }),
    Layer.mock(Orchestrator.OrchestratorV2)({
      getThreadShell: () =>
        Effect.succeed({ ...thread, issues: links, ...(handoff === undefined ? {} : { handoff }) }),
      getShellSnapshot: () =>
        Effect.succeed({
          schemaVersion: 1,
          snapshotSequence: 0,
          threads: [{ ...thread, issues: links, ...(handoff === undefined ? {} : { handoff }) }],
          archivedThreads: [],
        }),
      dispatch: (command) =>
        Effect.sync(() => {
          commands.push(command);
          if (command.type === "thread.issue-watch.sync")
            links = links.map((l) => {
              const { watch: _, ...rest } = l;
              return command.watch === null ? rest : { ...rest, watch: command.watch };
            });
          return { sequence: 1, storedEvents: [] };
        }),
    }),
  );
  const service = yield* Watch.IssueWatchService.pipe(
    Effect.provide(Watch.layer.pipe(Layer.provide(dependencies))),
  );
  return {
    service,
    commands,
    setHandoff: (value: typeof thread.handoff) => {
      handoff = value;
    },
  };
});

describe("issue watches", () => {
  it.effect(
    "baselines existing notes, wakes once per change and stops without reading the tracker",
    () =>
      Effect.gen(function* () {
        let current = detail;
        let reads = 0;
        const h = yield* harness(() =>
          Effect.sync(() => {
            reads++;
            return current;
          }),
        );
        yield* h.service.setWatching({ threadId, ref: link, watching: true });
        yield* h.service.poll;
        expect(
          h.commands.filter((c) => c.type === "thread.issue-watch.sync" && c.wake !== undefined),
        ).toHaveLength(0);
        current = { ...detail, title: "Changed" };
        yield* h.service.poll;
        yield* h.service.poll;
        expect(
          h.commands.filter((c) => c.type === "thread.issue-watch.sync" && c.wake !== undefined),
        ).toHaveLength(1);
        const beforeStop = reads;
        yield* h.service.setWatching({ threadId, ref: link, watching: false });
        expect(reads).toBe(beforeStop);
        yield* h.service.poll;
        expect(reads).toBe(beforeStop);
      }),
  );
  it.effect("reports a permanently failing tracker and stops after eight failures", () =>
    Effect.gen(function* () {
      let failed = false;
      const h = yield* harness(() =>
        failed
          ? Effect.fail(new IssueOperationError({ operation: "read", detail: "offline" }))
          : Effect.succeed(detail),
      );
      yield* h.service.setWatching({ threadId, ref: link, watching: true });
      failed = true;
      for (let n = 0; n < 8; n++) yield* h.service.poll;
      const last = h.commands.at(-1);
      expect(last).toMatchObject({
        type: "thread.issue-watch.sync",
        watch: null,
        wake: { final: true },
      });
    }),
  );
  it.effect("bounds a hanging tracker read", () =>
    Effect.gen(function* () {
      let hang = false;
      const h = yield* harness(() => (hang ? Effect.never : Effect.succeed(detail)));
      yield* h.service.setWatching({ threadId, ref: link, watching: true });
      hang = true;
      const polling = yield* h.service.poll.pipe(Effect.forkChild);
      yield* TestClock.adjust("46 seconds");
      expect(yield* Fiber.await(polling)).toMatchObject({ _tag: "Success" });
    }),
  );
  it.effect("resumes issue reads after a failed handoff", () =>
    Effect.gen(function* () {
      let current = detail;
      const h = yield* harness(() => Effect.succeed(current));
      yield* h.service.setWatching({ threadId, ref: link, watching: true });
      h.setHandoff({
        state: "failed",
        handoffId: "failed-move",
        environmentId: EnvironmentId.make("remote"),
        label: "Remote",
        lastError: "Move failed",
      });
      current = { ...detail, title: "Changed after failed move" };
      yield* h.service.poll;
      expect(
        h.commands.filter((c) => c.type === "thread.issue-watch.sync" && c.wake !== undefined),
      ).toHaveLength(1);
    }),
  );
});
