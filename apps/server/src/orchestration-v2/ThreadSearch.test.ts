import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type ServerProvider,
  IssueTrackerKind,
  type ThreadIssueLink,
  type ThreadLinkedPullRequest,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { traceSqlRouting } from "../persistence/testkit/SqliteRouting.ts";
import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import { turnItemUpdatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadSearch from "./ThreadSearch.ts";
import { fillCommandSearch, resetCommandSearch } from "./commandSearchIndex.ts";
import { plainSearchText, readableSearchText, rebuildMessageSearch } from "./messageSearchIndex.ts";
import { resolveSearchThreadInput } from "../ws.ts";

const layerTest = Layer.mergeAll(
  ThreadSearch.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  ProjectStore.layer,
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const providerInstanceId = ProviderInstanceId.make("codex");
const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 8, 27, 0, minute));

const createProject = (projectId: ProjectId) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`created:${projectId}`),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: DateTime.formatIso(at(0)),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: projectId,
        workspaceRoot: `/work/${projectId}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(at(0)),
        updatedAt: DateTime.formatIso(at(0)),
      },
    }),
  );

const thread = (
  threadId: ThreadId,
  projectId: ProjectId,
  overrides: {
    readonly archivedAt?: DateTime.Utc;
    readonly deletedAt?: DateTime.Utc;
    readonly subagentOf?: ThreadId;
    readonly sideChatOf?: ThreadId;
    readonly workflowStep?: boolean;
    readonly delegatedFrom?: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly title: string;
    };
    readonly departed?: boolean;
    readonly createdBy?: "user" | "agent" | "system";
    readonly title?: string;
    readonly settledAt?: DateTime.Utc;
    readonly linkedPullRequest?: ThreadLinkedPullRequest;
    readonly branchPullRequest?: ThreadLinkedPullRequest;
    readonly issues?: ReadonlyArray<ThreadIssueLink>;
  } = {},
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`created:${threadId}`),
  type: "thread.created",
  threadId,
  providerInstanceId,
  occurredAt: at(0),
  payload: {
    createdBy: overrides.createdBy ?? "user",
    creationSource: overrides.createdBy === "agent" ? "mcp" : "web",
    id: threadId,
    projectId,
    title: overrides.title ?? threadId,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    pullRequests: [],
    linkedPullRequest: overrides.linkedPullRequest ?? null,
    branchPullRequest: overrides.branchPullRequest ?? null,
    ...(overrides.issues === undefined ? {} : { issues: overrides.issues }),
    activeProviderThreadId: null,
    ...(overrides.delegatedFrom === undefined ? {} : { delegatedFrom: overrides.delegatedFrom }),
    ...(overrides.departed === true
      ? {
          handoff: {
            handoffId: "handoff-1",
            state: "departed" as const,
            environmentId: EnvironmentId.make("env-target"),
            label: "Target",
            threadId: ThreadId.make(`moved:${threadId}`),
          },
        }
      : {}),
    lineage: overrides.subagentOf
      ? {
          parentThreadId: overrides.subagentOf,
          relationshipToParent: "subagent",
          rootThreadId: overrides.subagentOf,
        }
      : overrides.sideChatOf
        ? {
            parentThreadId: overrides.sideChatOf,
            relationshipToParent: "fork",
            rootThreadId: overrides.sideChatOf,
            sideChat: true,
          }
        : {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: threadId,
            ...(overrides.workflowStep === true ? { workflowStep: true } : {}),
          },
    forkedFrom: null,
    createdAt: at(0),
    updatedAt: at(0),
    archivedAt: overrides.archivedAt ?? null,
    settledOverride: overrides.settledAt === undefined ? null : "settled",
    settledAt: overrides.settledAt ?? null,
    lastVisitedAt: null,
    deletedAt: overrides.deletedAt ?? null,
  },
});

const message = (
  threadId: ThreadId,
  id: string,
  role: "user" | "assistant" | "system",
  text: string,
  options: {
    readonly minute?: number;
    readonly streaming?: boolean;
    readonly createdBy?: "user" | "agent";
    readonly runId?: RunId;
    readonly scheduledTaskId?: string;
  } = {},
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`message:${id}`),
  type: "message.updated",
  threadId,
  providerInstanceId,
  occurredAt: at(options.minute ?? 1),
  payload: {
    createdBy: options.createdBy ?? (role === "user" ? "user" : "agent"),
    creationSource: role === "user" ? "web" : "provider",
    ...(options.scheduledTaskId === undefined
      ? {}
      : { scheduledTaskId: ScheduledTaskId.make(options.scheduledTaskId) }),
    id: MessageId.make(id),
    threadId,
    runId: options.runId ?? null,
    nodeId: null,
    role,
    text,
    attachments: [],
    streaming: options.streaming ?? false,
    createdAt: at(options.minute ?? 1),
    updatedAt: at(options.minute ?? 1),
  },
});

const run = (
  threadId: ThreadId,
  runId: RunId,
  status: OrchestrationV2Run["status"],
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`run:${runId}`),
  type: "run.created",
  threadId,
  runId,
  occurredAt: at(0),
  payload: {
    id: runId,
    threadId,
    ordinal: 1,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    providerThreadId: null,
    userMessageId: MessageId.make(`message:${runId}`),
    rootNodeId: NodeId.make(`node:${runId}`),
    activeAttemptId: null,
    status,
    requestedAt: at(0),
    startedAt: at(0),
    completedAt: at(1),
    checkpointId: null,
    contextHandoffId: null,
  },
});

const turnItemBase = (threadId: ThreadId, id: string, ordinal: number, runId: RunId | null) => ({
  id: TurnItemId.make(id),
  threadId,
  runId,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  title: null,
  startedAt: at(ordinal),
  completedAt: at(ordinal),
  updatedAt: at(ordinal),
});

const command = (
  threadId: ThreadId,
  id: string,
  ordinal: number,
  input: string,
  options: { readonly status?: "running" | "failed"; readonly runId?: RunId } = {},
): OrchestrationV2DomainEvent => {
  const status = options.status ?? "completed";
  return turnItemUpdatedEvent(`item:${id}:${status}:${input}`, {
    ...turnItemBase(threadId, id, ordinal, options.runId ?? null),
    status,
    type: "command_execution",
    input,
  });
};

const olderSettledIds = (
  search: ThreadSearch.ThreadSearch["Service"],
  input: Parameters<ThreadSearch.ThreadSearch["Service"]["searchOlderSettled"]>[0],
) => search.searchOlderSettled(input).pipe(Effect.map(({ threadIds }) => threadIds));

it.layer(layerTest)("ThreadSearch", (it) => {
  it.effect("reads the newest hits without sorting all of them", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const [match, cjkMatch] of [
        ['"needle"', null],
        [null, '"部署"'],
        [null, null],
      ] as const) {
        for (const beforeRowid of [undefined, 500]) {
          const plan = yield* sql<{
            readonly detail: string;
          }>`EXPLAIN QUERY PLAN ${ThreadSearch.messageHitsQuery(sql, { match, cjkMatch, substrings: "[]", shortSpellings: "[]", hitLimit: 2000, projectIds: null, excludedThreadIds: "[]", ...(beforeRowid === undefined ? {} : { beforeRowid }) })}`;
          assert.isFalse(
            plan.some((row) => row.detail.includes("TEMP B-TREE")),
            plan.map((row) => row.detail).join("\n"),
          );
          if (match !== null || cjkMatch !== null) {
            // Once for the hits, once for the threads of a search with few hits.
            assert.lengthOf(
              plan.filter((row) =>
                row.detail.startsWith("SEARCH messages USING INTEGER PRIMARY KEY"),
              ),
              2,
              plan.map((row) => row.detail).join("\n"),
            );
          }
          // A cancelled run can hold tens of thousands of items; scanning them per hit took 50 s.
          assert.isTrue(
            plan.some(
              (row) =>
                row.detail.includes("orchestration_v2_projection_turn_items_message_ordinal_idx") &&
                row.detail.includes("<expr>=?"),
            ),
            plan.map((row) => row.detail).join("\n"),
          );
        }
      }
    }),
  );

  it.effect("reads only the scoped projects' threads through the project index", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const [match, cjkMatch] of [
        ['"needle"', null],
        [null, '"部署"'],
      ] as const) {
        const plan = yield* sql<{
          readonly detail: string;
        }>`EXPLAIN QUERY PLAN ${ThreadSearch.messageHitsQuery(sql, { match, cjkMatch, substrings: "[]", shortSpellings: "[]", hitLimit: 2000, projectIds: '["project"]', excludedThreadIds: "[]" })}`;
        const details = plan.map((row) => row.detail);
        assert.isTrue(
          details.some((detail) =>
            detail.includes("orchestration_v2_projection_threads_project_settled_idx"),
          ),
          details.join("\n"),
        );
        assert.isFalse(
          details.some((detail) => detail.includes("TEMP B-TREE")),
          details.join("\n"),
        );
        // Hits outside the scope must leave before the run and item lookups, not after.
        const eligibleLookup = details.findIndex((detail) => detail.startsWith("SEARCH eligible"));
        assert.isAtLeast(eligibleLookup, 0, details.join("\n"));
        assert.isBelow(
          eligibleLookup,
          details.findIndex((detail) => detail.startsWith("SEARCH runs")),
          details.join("\n"),
        );
      }
    }),
  );

  it.effect("reads unscoped eligible threads through the active shell index", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const plan = yield* sql<{
        readonly detail: string;
      }>`EXPLAIN QUERY PLAN ${ThreadSearch.messageHitsQuery(sql, { match: '"needle"', cjkMatch: null, substrings: "[]", shortSpellings: "[]", hitLimit: 2000, projectIds: null, excludedThreadIds: "[]" })}`;
      assert.isTrue(
        plan.some((row) =>
          row.detail.includes("orchestration_v2_projection_threads_active_shell_idx"),
        ),
        plan.map((row) => row.detail).join("\n"),
      );

      // Older settled title search must reject rows on indexed settled and lineage columns
      // before SQLite reads the table row and parses payload_json.
      const olderSettled = yield* sql<{
        readonly opcode: string;
        readonly p1: number;
        readonly p3: number;
        readonly p4: string | null;
      }>`EXPLAIN ${ThreadSearch.olderSettledTitleCandidatesQuery(sql, { before: "2026-06-01T00:00:00.000Z", projectIds: null })}`;
      const seekIndex = olderSettled.findIndex((row) => row.opcode === "DeferredSeek");
      assert.isAtLeast(seekIndex, 0);
      const seek = olderSettled[seekIndex]!;
      const tableReadIndex = olderSettled.findIndex(
        (row, index) => index > seekIndex && row.opcode === "Column" && row.p1 === seek.p3,
      );
      const indexReadsBeforeTable = olderSettled
        .slice(seekIndex + 1, tableReadIndex)
        .filter((row) => row.opcode === "Column" && row.p1 === seek.p1);
      assert.isAtLeast(indexReadsBeforeTable.length, 4);
      // The scored fields come from one multi-path extract, not one parse of payload_json each.
      const payloadExtracts = olderSettled.filter(
        (row) => row.opcode.includes("Function") && row.p4?.startsWith("json_extract("),
      );
      assert.isAtMost(payloadExtracts.length, 3);
    }),
  );

  it.effect("returns one finished user or assistant match per active thread", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:search");
      const deletedProject = ProjectId.make("project:search-deleted");
      yield* createProject(project);
      yield* createProject(deletedProject);
      yield* Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
        projects.apply({
          sequence: 0,
          eventId: EventId.make("deleted:project"),
          aggregateKind: "project",
          aggregateId: deletedProject,
          occurredAt: DateTime.formatIso(at(2)),
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.deleted",
          payload: { projectId: deletedProject, deletedAt: DateTime.formatIso(at(2)) },
        }),
      );

      const both = ThreadId.make("thread:both");
      const assistantOnly = ThreadId.make("thread:assistant");
      const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
        thread(both, project),
        message(both, "both-assistant", "assistant", "needle from the answer", { minute: 3 }),
        message(both, "both-user-old", "user", "older needle question", { minute: 1 }),
        message(both, "both-user-new", "user", "newer needle question", { minute: 2 }),
        thread(assistantOnly, project),
        message(assistantOnly, "assistant-only", "assistant", "needle in an answer"),
        message(assistantOnly, "assistant-streaming", "user", "needle still typing", {
          streaming: true,
        }),
        message(assistantOnly, "assistant-system", "system", "needle system prompt"),
        thread(ThreadId.make("thread:archived"), project, { archivedAt: at(1) }),
        message(ThreadId.make("thread:archived"), "archived", "user", "needle archived"),
        thread(ThreadId.make("thread:deleted"), project, { deletedAt: at(1) }),
        message(ThreadId.make("thread:deleted"), "deleted", "user", "needle deleted"),
        thread(ThreadId.make("thread:orphaned"), deletedProject),
        message(ThreadId.make("thread:orphaned"), "orphaned", "user", "needle orphaned"),
      ];
      yield* Effect.forEach(events, projections.apply, { discard: true });

      const result = yield* search.search({ query: "NEEDLE", limit: 20 });
      assert.deepEqual(
        result.matches
          .map((match) => [match.threadId, match.source, match.snippet, match.messageId])
          .toSorted(([left], [right]) => String(left).localeCompare(String(right))),
        [
          [assistantOnly, "assistant", "needle in an answer", "assistant-only"],
          [both, "user", "newer needle question", "both-user-new"],
        ],
      );
      assert.lengthOf((yield* search.search({ query: "needle", limit: 1 })).matches, 1);
      assert.deepEqual((yield* search.search({ query: "ne%le" })).matches, []);
    }),
  );

  it.effect("indexes a message when it finishes streaming and follows later edits", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:search-sync");
      const threadId = ThreadId.make("thread:sync");
      yield* createProject(project);
      yield* projections.apply(thread(threadId, project));
      const threadIds = (query: string) =>
        search.search({ query }).pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));

      yield* projections.apply(
        message(threadId, "sync", "assistant", "streaming draft", { streaming: true }),
      );
      assert.deepEqual(yield* threadIds("draft"), []);

      yield* projections.apply(message(threadId, "sync", "assistant", "finished answer"));
      assert.deepEqual(yield* threadIds("finished"), [threadId]);

      yield* projections.apply(message(threadId, "sync", "assistant", "edited reply"));
      assert.deepEqual(yield* threadIds("finished"), []);
      assert.deepEqual(yield* threadIds("edited"), [threadId]);
    }),
  );

  it.effect("matches inside identifiers and skips hidden threads and short tokens", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:search-tokens");
      const parent = ThreadId.make("thread:tokens-parent");
      const subagent = ThreadId.make("thread:tokens-subagent");
      const sideChat = ThreadId.make("thread:tokens-side-chat");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(parent, project),
          message(parent, "parent", "user", "Rename ThreadSearchService before shipping"),
          message(
            parent,
            "webhook",
            "assistant",
            "Run it with https://relay.test/v1/hooks/0123456789abcdef/scheduled-task:7f3a9c1e/whk_secretvalue",
          ),
          thread(subagent, project, { subagentOf: parent }),
          message(subagent, "subagent", "assistant", "ThreadSearchService renamed"),
          thread(sideChat, project, { sideChatOf: parent, title: "ThreadSearchService question" }),
          message(sideChat, "side-chat", "user", "Why rename ThreadSearchService?"),
        ],
        projections.apply,
        { discard: true },
      );

      const result = yield* search.search({ query: "search servi" });
      assert.deepEqual(
        result.matches.map((match) => [match.threadId, match.snippet]),
        [[parent, "Rename ThreadSearchService before shipping"]],
      );
      // A snippet cut inside a webhook URL shows its token as withheld, and the token is not searchable.
      assert.deepEqual(
        (yield* search.search({ query: "7f3a9c1e" })).matches.map((match) => match.snippet),
        ["…89abcdef/scheduled-task:7f3a9c1e/[withheld]"],
      );
      assert.deepEqual((yield* search.search({ query: "whk_secretvalue" })).matches, []);
      // "ab" alone cannot use the index; with a longer token it narrows the hits.
      assert.deepEqual((yield* search.search({ query: "ab" })).matches, []);
      assert.lengthOf((yield* search.search({ query: "renam be" })).matches, 1);
      assert.lengthOf((yield* search.search({ query: "renam ab" })).matches, 0);
    }),
  );

  it.effect(
    "excludes remote delegates, workflow steps, and departed moves from message and title search",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const search = yield* ThreadSearch.ThreadSearch;
        const project = ProjectId.make("project:search-excluded-kinds");
        const listed = ThreadId.make("thread:listed-pelican");
        const delegate = ThreadId.make("thread:delegate-pelican");
        const workflow = ThreadId.make("thread:workflow-pelican");
        const departed = ThreadId.make("thread:departed-pelican");
        yield* createProject(project);
        yield* Effect.forEach(
          [
            thread(listed, project, { title: "Pelican rollout" }),
            message(listed, "listed-pelican", "assistant", "pelican payload ready"),
            thread(delegate, project, {
              title: "Pelican rollout",
              delegatedFrom: {
                environmentId: EnvironmentId.make("env-origin"),
                threadId: listed,
                title: "Pelican rollout",
              },
            }),
            message(delegate, "delegate-pelican", "assistant", "pelican payload ready"),
            thread(workflow, project, { title: "Pelican step", workflowStep: true }),
            message(workflow, "workflow-pelican", "assistant", "pelican payload ready"),
            thread(departed, project, { title: "Pelican rollout", departed: true }),
            message(departed, "departed-pelican", "assistant", "pelican payload ready"),
          ],
          projections.apply,
          { discard: true },
        );
        assert.deepEqual(
          (yield* search.search({ query: "pelican" })).matches.map((m) => m.threadId),
          [listed],
        );
        assert.deepEqual(
          (yield* search.searchThreads({ query: "pelican" })).matches.map((m) => m.threadId),
          [listed],
        );
      }),
  );

  it.effect("demotes untouched user-created scheduled threads below normal threads", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:scheduled-demotion");
      const regular = ThreadId.make("thread:regular-plover");
      const scheduled = ThreadId.make("thread:scheduled-plover");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(regular, project),
          message(regular, "regular-plover", "assistant", "We updated plover routing.", {
            minute: 2,
          }),
          // User-created scheduled task stamps createdBy: "user" + scheduledTaskId on prompt.
          thread(scheduled, project, { createdBy: "user" }),
          message(scheduled, "sched-prompt", "user", "Run nightly check", {
            minute: 5,
            createdBy: "user",
            scheduledTaskId: "task-nightly",
          }),
          message(scheduled, "sched-plover", "assistant", "Nightly plover check passed.", {
            minute: 6,
          }),
        ],
        projections.apply,
        { discard: true },
      );
      const { matches } = yield* search.search({ query: "plover" });
      assert.deepEqual(
        matches.map((m) => m.threadId),
        [regular, scheduled],
      );
    }),
  );
});

it.layer(layerTest)("ThreadSearch filters before it ranks", (it) => {
  it.effect("finds a visible match behind hundreds of hidden or narrower hits", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:crowded");
      const parent = ThreadId.make("thread:crowded-parent");
      const subagent = ThreadId.make("thread:crowded-subagent");
      const older = ThreadId.make("thread:crowded-older");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(parent, project),
          thread(subagent, project, { subagentOf: parent }),
          thread(older, project),
          ...Array.from({ length: 450 }, (_, index) =>
            message(subagent, `subagent-${index}`, "assistant", "needle needle"),
          ),
          ...Array.from({ length: 450 }, (_, index) =>
            message(older, `older-${index}`, "assistant", "pnpm 11 pnpm"),
          ),
          message(parent, "parent-needle", "user", "a needle in a long haystack of other words"),
          // Agent-written notices in user messages are not indexed, so they never read as "You".
          message(older, "older-notice", "user", "needle update from a watched pull request", {
            createdBy: "agent",
          }),
          message(parent, "parent-pnpm", "user", "moved the repo to pnpm 12 today"),
        ],
        projections.apply,
        { discard: true },
      );

      const threadIds = (query: string) =>
        search.search({ query }).pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));
      assert.deepEqual(yield* threadIds("needle"), [parent]);
      assert.deepEqual(yield* threadIds("pnpm 12"), [parent]);
    }),
  );

  it.effect("matches messages as they read, with links as their text", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:heron");
      const labeled = ThreadId.make("thread:heron-label");
      const addressOnly = ThreadId.make("thread:heron-address");
      const mention = ThreadId.make("thread:heron-mention");
      const escaped = ThreadId.make("thread:heron-escaped");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(labeled, project),
          message(labeled, "heron-label", "assistant", "See [the heron plan](https://x.dev/a) now"),
          thread(addressOnly, project),
          message(addressOnly, "heron-address", "user", "Read [this](https://heron.dev/b)"),
          thread(mention, project),
          message(
            mention,
            "heron-mention",
            "user",
            String.raw`Fix [\_\_init\_\_.py](pkg/__init__.py), [\_café\_.py](pkg/_caf%C3%A9_.py), [\~\~draft\~\~.md](./notes/~~draft~~.md), [&#91;TODO&#93;.md](notes/%5BTODO%5D.md), and [\&#91;lit\&#93;.md](./notes/%26%2391;lit%26%2393;.md)`,
          ),
          thread(escaped, project),
          message(
            escaped,
            "heron-citations",
            "assistant",
            String.raw`Updated [posts.\$postId.tsx](<src/routes/posts.$postId.tsx#L12>) and [\[\[...slug\]\].tsx](<src/pages/[[...slug]].tsx#L1>)`,
          ),
          message(
            escaped,
            "heron-controls",
            "user",
            String.raw`See \[kept](https://esc.dev/x), [v1\.2 \#3](https://release.dev/n) and [\[fix\](retention)](t3-thread://v1/t2)`,
          ),
          message(
            escaped,
            "heron-badge",
            "user",
            String.raw`Open [![\_badge\_](https://img.example/badge-artwork.png)](https://docs.example/releases) now`,
          ),
          message(
            escaped,
            "heron-code",
            "user",
            "Open [\\_caption\\_ `[sample](literalneedle)` now](https://example.test/outerneedle).",
          ),
          message(
            escaped,
            "heron-code-cr",
            "user",
            "See [\\_first\\_ `one](https://example.test/firsthidden).\r\rSee [\\_secondparagraph\\_ `two](https://example.test/secondhidden).",
          ),
          message(
            escaped,
            "heron-nested-tails",
            "user",
            String.raw`Inspect [\_\_nested\_\_.py](https://example.test/Foo_(bar_(baz))) and [quoted-plan](https://example.test/double-hidden "say \"v2\"") now`,
          ),
          message(escaped, "heron-multiline-tail", "user", "Keep [c](https://x.dev/multi-kept\n)"),
        ],
        projections.apply,
        { discard: true },
      );
      const { matches } = yield* search.search({ query: "heron" });
      assert.deepEqual(
        matches.map((match) => [match.threadId, match.snippet]),
        [[labeled, "See the heron plan now"]],
      );
      for (const query of [
        "__init__.py",
        "_café_.py",
        "~~draft~~.md",
        "[TODO",
        "[TODO].md",
        "&#91;lit&#93;.md",
      ]) {
        const mentions = yield* search.search({ query });
        assert.deepEqual(
          mentions.matches.map((match) => [match.threadId, match.snippet.includes(query)]),
          [[mention, true]],
        );
      }
      assert.deepEqual((yield* search.search({ query: "[lit" })).matches, []);
      for (const [query, expectedSnippetPart] of [
        ["posts.$postId.tsx", "posts.$postId.tsx"],
        ["[[...slug]].tsx", "[[...slug]].tsx"],
        ["esc.dev", String.raw`\[kept](https://esc.dev/x)`],
        ["retention", "[fix](retention)"],
        ["v1.2 #3", "v1.2 #3"],
        ["_badge_", "Open _badge_ now"],
        ["_caption_", "_caption_"],
        ["literalneedle", "[sample](literalneedle)"],
        ["_secondparagraph_", "_secondparagraph_"],
        ["__nested__.py", "Inspect __nested__.py and quoted-plan now"],
        ["multi-kept", "[c](https://x.dev/multi-kept )"],
      ] as const) {
        const hits = (yield* search.search({ query })).matches;
        assert.deepEqual(
          hits.map((match) => match.threadId),
          [escaped],
          query,
        );
        assert.isTrue(
          hits[0]!.snippet.includes(expectedSnippetPart),
          `${query}: expected ${hits[0]!.snippet} to include ${expectedSnippetPart}`,
        );
      }
      for (const hidden of [
        "src/pages",
        "src/routes",
        "t3-thread",
        "release.dev",
        "badge-artwork",
        "docs.example",
        "outerneedle",
        "firsthidden",
        "secondhidden",
        "bar_(baz)",
        "double-hidden",
      ]) {
        assert.deepEqual((yield* search.search({ query: hidden })).matches, [], hidden);
      }
    }),
  );
});

it.layer(layerTest)("ThreadSearch across scripts and without the index", (it) => {
  it.effect(
    "matches Korean, Japanese, and two-character Chinese words, and whole short words",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const search = yield* ThreadSearch.ThreadSearch;
        const sql = yield* SqlClient.SqlClient;
        const project = ProjectId.make("project:scripts");
        const threadId = ThreadId.make("thread:scripts");
        const drafts = ThreadId.make("thread:drafts");
        const addresses = ThreadId.make("thread:addresses");
        yield* createProject(project);
        yield* Effect.forEach(
          [
            thread(threadId, project),
            message(threadId, "korean", "user", "검색 기능을 고쳐 주세요"),
            message(threadId, "japanese", "user", "がんばって検索します"),
            message(threadId, "chinese", "user", "明天部署到生产环境"),
            message(threadId, "fts", "assistant", "the FTS index is ready"),
            thread(drafts, project),
            message(drafts, "drafts", "assistant", "saved two drafts and shifts"),
            message(threadId, "camel", "assistant", "Configure enableFTS today"),
            message(threadId, "accented", "user", "Review Résumé indexing"),
            thread(addresses, project),
            message(addresses, "addresses", "user", "This addresses Résumé indexing"),
          ],
          projections.apply,
          { discard: true },
        );
        const threadIds = (query: string) =>
          search
            .search({ query })
            .pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));

        // Short words must start a word, which camelCase and accented words do.
        for (const query of ["검색 기능", "がんばって", "部署", "fts", "enable"]) {
          assert.deepEqual(yield* threadIds(query), [threadId], query);
        }
        // "res" inside "addresses" does not hide the accented word after it.
        assert.sameMembers(yield* threadIds("res"), [threadId, addresses]);
        // Beside a two-character CJK word, an accented word still finds its plain spelling.
        const resume = ThreadId.make("thread:resume");
        const decomposed = ThreadId.make("thread:decomposed");
        yield* Effect.forEach(
          [
            thread(resume, project),
            message(resume, "resume", "user", "Review resume 部署"),
            thread(decomposed, project),
            message(decomposed, "decomposed", "user", "Review re\u0301sume\u0301 部署"),
          ],
          projections.apply,
          { discard: true },
        );
        for (const query of ["résumé 部署", "resume 部署", "résumé"]) {
          assert.include(yield* threadIds(query), resume, query);
        }
        // The scan strips separate accents as the index does.
        assert.include(yield* threadIds("resume 部署"), decomposed);
        // Beside a CJK word, other words fold as the scan folds them, strokes included.
        const strokes = ThreadId.make("thread:strokes");
        yield* Effect.forEach(
          [thread(strokes, project), message(strokes, "strokes", "user", "Łódź điện 部署")],
          projections.apply,
          { discard: true },
        );
        for (const query of ["lodz 部署", "dien 部署"]) {
          assert.deepEqual(yield* threadIds(query), [strokes], query);
        }
        // A short word's plain letter still finds that letter written as an accented capital.
        const capitals = ThreadId.make("thread:capitals");
        yield* Effect.forEach(
          [thread(capitals, project), message(capitals, "capitals", "user", "Review résumé ÇÀ")],
          projections.apply,
          { discard: true },
        );
        assert.include(yield* threadIds("résumé ça"), capitals);
        // A short accented or stroke word finds its plain spelling and sibling accents.
        const latin = ThreadId.make("thread:latin");
        yield* Effect.forEach(
          [
            thread(latin, project),
            message(latin, "latin", "user", "Kestrel lo nè"),
            message(latin, "ascii-latin", "user", "Falcon LO ne"),
          ],
          projections.apply,
          { discard: true },
        );
        for (const query of ["kestrel ło", "kestrel né", "falcon ło", "falcon né"]) {
          assert.include(yield* threadIds(query), latin, query);
        }
        // A word beats the same letters inside a longer word, even in an older message.
        const trust = ThreadId.make("thread:trust");
        const rust = ThreadId.make("thread:rust");
        yield* Effect.forEach(
          [
            thread(rust, project),
            message(rust, "rust", "assistant", "Rust rewrite notes"),
            thread(trust, project),
            message(trust, "trust", "user", "We trust the build"),
          ],
          projections.apply,
          { discard: true },
        );
        const { matches } = yield* search.search({ query: "rust" });
        assert.deepEqual(
          matches.map((match) => [match.threadId, (match.quality ?? 1) <= 0.3]),
          [
            [rust, false],
            [trust, true],
          ],
        );
        const cyrillic = ThreadId.make("thread:cyrillic");
        yield* Effect.forEach(
          [
            thread(cyrillic, project),
            message(cyrillic, "cyrillic", "user", "Обновить ПОИСК ΟΔΥΣΣΕΑΣ"),
          ],
          projections.apply,
          { discard: true },
        );
        // Without the indexes (an SQLite build without those FTS5 options) search scans instead.
        yield* sql`DROP TABLE orchestration_v2_message_search`;
        yield* sql`DROP TABLE orchestration_v2_message_cjk_search`;
        assert.deepEqual(yield* threadIds("検索"), [threadId]);
        assert.deepEqual(yield* threadIds("fts"), [threadId]);
        // lower() folds only ASCII, so a scan still matches other scripts in any case.
        for (const query of ["обновить поиск", "οδυσσεας"]) {
          assert.deepEqual(yield* threadIds(query), [cyrillic], query);
        }
      }),
  );
});

it.layer(layerTest)("ThreadSearch.searchOlderSettled", (it) => {
  it.effect("returns older settled title matches in scope, then older message hits", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:kestrel");
      const other = ProjectId.make("project:kestrel-other");
      yield* createProject(project);
      yield* createProject(other);
      const id = (name: string) => ThreadId.make(`thread:kestrel-${name}`);
      const old = at(10);
      yield* Effect.forEach(
        [
          thread(id("old"), project, { title: "Kestrel nest", settledAt: old }),
          thread(id("recent"), project, { title: "Kestrel nest", settledAt: at(50) }),
          thread(id("open"), project, { title: "Kestrel nest" }),
          thread(id("child"), project, { title: "Kestrel nest", subagentOf: id("old") }),
          thread(id("elsewhere"), other, { title: "Kestrel nest", settledAt: old }),
          thread(id("note"), project, { title: "Unrelated", settledAt: old }),
          thread(id("new-note"), project, { title: "Unrelated", settledAt: at(50) }),
          thread(id("archived"), project, {
            title: "Kestrel nest",
            settledAt: old,
            archivedAt: old,
          }),
          thread(id("archived-note"), project, {
            title: "Unrelated",
            settledAt: old,
            archivedAt: old,
          }),
        ],
        projections.apply,
        { discard: true },
      );
      const before = DateTime.formatIso(at(30));
      const messageThreadIds = [id("new-note"), id("note"), id("archived-note"), id("old")];
      assert.sameMembers(
        [...(yield* olderSettledIds(search, { query: "kestrel", before, messageThreadIds }))],
        [id("old"), id("elsewhere"), id("note")],
      );
      // The scope applies to titles and message hits; message hits follow the titles in order.
      assert.deepEqual(
        yield* olderSettledIds(search, {
          query: "kestrel",
          before,
          projectIds: [project],
          messageThreadIds: [id("elsewhere"), ...messageThreadIds],
        }),
        [id("old"), id("note")],
      );
      // A palette also matches the environment's name.
      assert.include(
        yield* olderSettledIds(search, {
          query: "laptop unrelated",
          before,
          environmentLabel: "Laptop",
          messageThreadIds: [],
        }),
        id("note"),
      );
      assert.notInclude(
        yield* olderSettledIds(search, {
          query: "laptop unrelated",
          before,
          messageThreadIds: [],
        }),
        id("note"),
      );
      // A renamed thread is scored by its new title on the next search.
      yield* projections.apply(
        thread(id("note"), project, { title: "Kestrel feathers", settledAt: old }),
      );
      assert.notInclude(
        yield* olderSettledIds(search, { query: "unrelated", before, messageThreadIds: [] }),
        id("note"),
      );
      assert.include(
        yield* olderSettledIds(search, { query: "feathers", before, messageThreadIds: [] }),
        id("note"),
      );
      // A thread linked to the issue a query names comes before one that only mentions it.
      yield* Effect.forEach(
        [
          thread(id("mentions-issue"), project, { title: "Kestrel 41 notes", settledAt: old }),
          thread(id("linked-issue"), project, {
            title: "Weekly notes",
            settledAt: old,
            issues: [
              {
                tracker: IssueTrackerKind.make("github"),
                host: "github.com",
                scope: "pingdotgg/t3code",
                key: "41",
                projectId: project,
                url: "https://github.com/pingdotgg/t3code/issues/41",
                source: "manual",
                linkedAt: DateTime.formatIso(old),
                displayKey: "#41",
                title: "Crash on start",
              },
            ],
          }),
        ],
        projections.apply,
        { discard: true },
      );
      assert.deepEqual(
        yield* olderSettledIds(search, { query: "#41", before, messageThreadIds: [] }),
        [id("linked-issue"), id("mentions-issue")],
      );
    }),
  );

  it.effect("reads older settled candidates once while typing and follows every change", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:falcon");
      yield* createProject(project);
      const id = (name: string) => ThreadId.make(`thread:falcon-${name}`);
      yield* Effect.forEach(
        [
          ...Array.from({ length: 12 }, (_, index) =>
            thread(id(`fix-${index}`), project, {
              title: `Fix auth falcon ${index % 3}`,
              settledAt: at(10),
              ...(index % 4 === 0 ? { createdBy: "agent" as const } : {}),
            }),
          ),
          message(id("fix-1"), "falcon-1", "user", "fix it", { minute: 4 }),
          message(id("fix-4"), "falcon-4", "user", "fix it", { minute: 2 }),
          thread(id("other"), project, { title: "Falcon feathers", settledAt: at(10) }),
        ],
        projections.apply,
        { discard: true },
      );
      const before = DateTime.formatIso(at(30));
      const traced = traceSqlRouting();
      const run = (
        query: string,
        options: {
          readonly projectIds?: ReadonlyArray<ProjectId>;
          readonly environmentLabel?: string;
          readonly before?: string;
        } = {},
      ) =>
        Effect.gen(function* () {
          const input = { query, before, messageThreadIds: [id("other")], ...options };
          const warm = yield* traced.trace(search.searchOlderSettled(input));
          const fresh = yield* (yield* ThreadSearch.make).searchOlderSettled(input);
          assert.deepEqual(warm, fresh, `warm and fresh results differ for "${query}"`);
          return warm.threadIds;
        });
      // Typing in one project, then across every project: each scope reads its candidates once.
      for (const scope of [{ projectIds: [project] }, {}]) {
        for (const query of ["f", "fi", "fix", "fix ", "fix a", "fix auth", "falcon 1"]) {
          yield* run(query, scope);
        }
      }
      const extracts = traced.queries.filter(({ query }) =>
        /json_extract\(\s*threads\.payload_json,\s*'\$\.title'/.test(query),
      ).length;
      assert.equal(extracts, 2, "re-extracted older settled candidates for an unchanged database");
      assert.include(yield* run("fix auth", { projectIds: [project] }), id("fix-1"));
      // Scope (an empty one too), label and cut each read their own candidates.
      assert.deepEqual(yield* run("falcon", { projectIds: [] }), []);
      assert.include(yield* run("laptop falcon", { environmentLabel: "Laptop" }), id("fix-0"));
      assert.deepEqual(yield* run("falcon", { before: DateTime.formatIso(at(5)) }), []);
      // A rename, a direct project update and an archive show on the next search.
      yield* projections.apply(
        thread(id("other"), project, { title: "Osprey", settledAt: at(10) }),
      );
      assert.include(yield* run("osprey", { projectIds: [project] }), id("other"));
      yield* sql`UPDATE projection_projects SET title = 'Kestrel' WHERE project_id = ${project}`;
      assert.lengthOf(yield* run("kestrel", { projectIds: [project] }), 13);
      yield* projections.apply(
        thread(id("other"), project, { title: "Osprey", settledAt: at(10), archivedAt: at(11) }),
      );
      assert.notInclude(yield* run("osprey", { projectIds: [project] }), id("other"));
      // A search inside a transaction that rolls back leaves nothing of it for the next one.
      let inside: ReadonlyArray<ThreadId> = [];
      const rolledBack = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`UPDATE projection_projects SET title = 'Heron' WHERE project_id = ${project}`;
            inside = yield* olderSettledIds(search, {
              query: "heron",
              before,
              projectIds: [project],
              messageThreadIds: [],
            });
            return yield* Effect.fail("rollback" as const);
          }),
        )
        .pipe(Effect.flip);
      assert.equal(rolledBack, "rollback");
      assert.lengthOf(inside, 12);
      assert.deepEqual(yield* run("heron", { projectIds: [project] }), []);
      assert.lengthOf(yield* run("kestrel", { projectIds: [project] }), 12);
    }),
  );
});

it.layer(layerTest)("ThreadSearch.searchThreadsWithOlderSettledRows", (it) => {
  it.effect("adds older settled rows to message hits, or alone for titles only", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:plover");
      const otherProject = ProjectId.make("project:plover-other");
      yield* createProject(project);
      yield* createProject(otherProject);
      const old = ThreadId.make("thread:plover-old");
      const recent = ThreadId.make("thread:plover-recent");
      yield* Effect.forEach(
        [
          thread(old, project, { title: "Plover nest", settledAt: at(10) }),
          thread(recent, project, { title: "Plover nest", settledAt: at(50) }),
          message(recent, "plover-note", "user", "a plover note", { minute: 2 }),
        ],
        projections.apply,
        { discard: true },
      );
      const run = (request: { readonly titlesOnly?: boolean }) =>
        ThreadSearch.searchThreadsWithOlderSettledRows({
          request: { query: "plover", olderSettledBefore: DateTime.formatIso(at(30)), ...request },
          search: search.search,
          searchOlderSettled: search.searchOlderSettled,
          sql,
          readThreads: (threadIds) =>
            projections.readShellSnapshot({ location: "active", threadIds }),
          latestSequence: Effect.succeed(7),
        });
      const withMessages = yield* run({});
      assert.deepEqual(
        withMessages.matches.map((match) => match.threadId),
        [recent],
      );
      assert.equal(withMessages.snapshotSequence, 7);
      assert.deepEqual(
        withMessages.threads?.map((row) => row.id),
        [old],
      );
      const titles = yield* run({ titlesOnly: true });
      assert.deepEqual(titles.matches, []);
      assert.deepEqual(
        titles.threads?.map((row) => row.id),
        [old],
      );
      yield* Effect.forEach(
        Array.from({ length: 50 }, (_, index) => {
          const other = ThreadId.make(`thread:plover-other-${index}`);
          return [
            thread(other, otherProject),
            message(other, `plover-other-${index}`, "user", "plover", { minute: 3 }),
          ];
        }).flat(),
        projections.apply,
        { discard: true },
      );
      const searchMessages = (projectIds?: ReadonlyArray<ProjectId>, expanded = false) =>
        ThreadSearch.searchThreadsWithOlderSettledRows({
          request: {
            query: "plover",
            ...(projectIds === undefined ? {} : { projectIds }),
            ...(expanded ? { expanded } : {}),
          },
          search: search.search,
          searchOlderSettled: search.searchOlderSettled,
          sql,
          readThreads: (threadIds) =>
            projections.readShellSnapshot({ location: "active", threadIds }),
          latestSequence: Effect.succeed(7),
        });
      // Without the cut it is the plain message search.
      const unscoped = yield* searchMessages();
      assert.isUndefined(unscoped.threads);
      assert.lengthOf(unscoped.matches, 50);
      assert.isTrue(unscoped.hasMore);
      assert.notInclude(
        unscoped.matches.map((match) => match.threadId),
        recent,
      );
      assert.deepEqual(
        (yield* searchMessages([project])).matches.map((match) => match.threadId),
        [recent],
      );
      assert.deepEqual((yield* searchMessages([])).matches, []);

      // More newer hits in one thread than a search reads hide the threads before them, until
      // the search is asked for the rest.
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2500)
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json
        )
        SELECT 'plover-crowd-' || i, 'thread:plover-other-0', 'user', 0,
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{"text":"plover"}'
        FROM n
      `;
      const crowded = yield* searchMessages();
      assert.lengthOf(crowded.matches, 1);
      assert.isTrue(crowded.hasMore);
      const expanded = yield* searchMessages(undefined, true);
      assert.lengthOf(expanded.matches, 51);
      assert.isUndefined(expanded.hasMore);
      assert.include(
        expanded.matches.map((match) => match.threadId),
        recent,
      );
    }),
  );
});

it.layer(layerTest)("ThreadSearch.searchThreads", (it) => {
  it.effect("ranks title matches like the palette, then message matches, within one project", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:titles");
      const otherProject = ProjectId.make("project:titles-other");
      yield* createProject(project);
      yield* createProject(otherProject);
      const wordStart = ThreadId.make("thread:word-start");
      const midWord = ThreadId.make("thread:mid-word");
      const messageOnly = ThreadId.make("thread:message-only");
      const elsewhere = ThreadId.make("thread:elsewhere");
      yield* Effect.forEach(
        [
          thread(midWord, project, { title: "Fix oauth redirect" }),
          thread(wordStart, project, { title: "Clean up auth tokens" }),
          thread(messageOnly, project, { title: "Unrelated" }),
          message(messageOnly, "message-only", "user", "the auth flow broke again"),
          thread(elsewhere, otherProject, { title: "Auth everywhere" }),
        ],
        projections.apply,
        { discard: true },
      );

      // Stronger message hits in another project must not use up this project's limit.
      yield* Effect.forEach(
        Array.from({ length: 55 }, (_, index) => {
          const busy = ThreadId.make(`thread:elsewhere-${index}`);
          return [
            thread(busy, otherProject),
            message(busy, `elsewhere-${index}`, "user", "auth auth auth"),
          ];
        }).flat(),
        projections.apply,
        { discard: true },
      );
      const result = yield* search.searchThreads({ query: "auth", projectId: project, limit: 3 });
      assert.deepEqual(
        result.matches.map((match) => [match.threadId, match.source]),
        [
          [wordStart, "title"],
          [midWord, "title"],
          [messageOnly, "user"],
        ],
      );
      // With one slot, an exact title keeps it.
      assert.deepEqual(
        (yield* search.searchThreads({ query: "auth", projectId: project, limit: 1 })).matches.map(
          (match) => match.threadId,
        ),
        [wordStart],
      );
      // Exact matching finds nothing, so one typo is forgiven.
      assert.deepEqual(
        (yield* search.searchThreads({ query: "tokesn", projectId: project })).matches.map(
          (match) => match.title,
        ),
        ["Clean up auth tokens"],
      );

      // Repeated searches follow renames, project titles, hidden threads and the scope.
      const sql = yield* SqlClient.SqlClient;
      const titleIds = (query: string, projectId?: ProjectId) =>
        search
          .searchThreads({ query, ...(projectId === undefined ? {} : { projectId }) })
          .pipe(Effect.map(({ matches }) => matches.map((match) => match.threadId)));
      yield* projections.apply(thread(midWord, project, { title: "Fix redirect loop" }));
      assert.deepEqual(yield* titleIds("auth", project), [wordStart, messageOnly]);
      yield* sql`UPDATE projection_projects SET title = 'Kestrel' WHERE project_id = ${project}`;
      assert.sameMembers(yield* titleIds("kestrel", project), [wordStart, midWord, messageOnly]);
      yield* projections.apply(thread(wordStart, project, { archivedAt: at(5) }));
      assert.deepEqual(yield* titleIds("auth", project), [messageOnly]);
      assert.include(yield* titleIds("auth"), elsewhere);
    }),
  );

  it.effect("reads only the fields it scores from each candidate thread", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:wren");
      const narrow = ThreadId.make("thread:narrow");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(narrow, project, { title: "Narrow reads" }),
          thread(ThreadId.make("thread:narrow-other"), project, { title: "Other" }),
        ],
        projections.apply,
        { discard: true },
      );
      const traced = traceSqlRouting();
      const { matches } = yield* traced.trace(
        search.searchThreads({ query: "narrow", projectId: project }),
      );
      assert.deepEqual(
        matches.map((match) => match.threadId),
        [narrow],
      );
      // Every payload_json must sit inside a JSON function; anything else selects the whole payload.
      const wholePayloadReads = traced.queries.filter(({ query }) =>
        /\bpayload_json\b/.test(query.replace(/\bjson_\w+\(\s*(?:\w+\.)?payload_json\b/g, "")),
      ).length;
      assert.equal(wholePayloadReads, 0, "searchThreads read whole thread payloads");
    }),
  );

  it.effect("finds a two-character CJK word in any message, however many newer ones hold it", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:cjk-index");
      yield* createProject(project);
      const zh = ThreadId.make("thread:cjk-zh");
      const ko = ThreadId.make("thread:cjk-ko");
      const crowd = ThreadId.make("thread:cjk-crowd");
      yield* Effect.forEach(
        [
          thread(zh, project),
          message(zh, "cjk-zh", "user", "把服务部署到生产环境 deploy pipeline"),
          thread(ko, project),
          message(ko, "cjk-ko", "user", "검색 기능을 빠르게 개선"),
          thread(crowd, project),
        ],
        projections.apply,
        { discard: true },
      );
      // More newer messages holding only the pair than any limit on hits or scanned rows, in a
      // thread search shows: the word beside the pair is checked before hits are cut off.
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 25000)
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json, cjk_bigrams
        )
        SELECT 'cjk-crowd-' || i, ${crowd}, 'user', 0,
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{"text":"部署"}', '部署'
        FROM n
      `;
      const threadIds = (query: string) =>
        search.search({ query }).pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));

      assert.deepEqual(yield* threadIds("部署"), [crowd]);
      assert.deepEqual(yield* threadIds("검색"), [ko]);
      assert.deepEqual(yield* threadIds("deploy 部署"), [zh]);
      // Longer CJK words read the pair index too when a query also holds a two-character one.
      assert.deepEqual(yield* threadIds("生产环境 服务"), [zh]);
      assert.deepEqual(yield* threadIds("pipeline 검색"), []);

      // The pair index follows a thread out of and back into search, and a rebuild refills it.
      yield* projections.apply(thread(zh, project, { archivedAt: at(3) }));
      assert.deepEqual(yield* threadIds("deploy 部署"), []);
      yield* projections.apply(thread(zh, project));
      assert.deepEqual(yield* threadIds("deploy 部署"), [zh]);
      yield* sql`
        INSERT INTO orchestration_v2_message_cjk_search (orchestration_v2_message_cjk_search)
        VALUES ('delete-all')
      `;
      assert.deepEqual(yield* threadIds("검색"), []);
      yield* rebuildMessageSearch(sql);
      assert.deepEqual(yield* threadIds("검색"), [ko]);
    }),
  );

  it.effect(
    "indexes archived threads separately across archive, unarchive, delete, and rebuild",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const search = yield* ThreadSearch.ThreadSearch;
        const sql = yield* SqlClient.SqlClient;
        const project = ProjectId.make("project:archived");
        const otherProject = ProjectId.make("project:archived-other");
        yield* createProject(project);
        yield* createProject(otherProject);

        const activeThread = ThreadId.make("thread:active-url");
        const archivedThread = ThreadId.make("thread:archived-url");
        const cjkArchived = ThreadId.make("thread:archived-cjk");
        const deployUrl = "https://deploy.example.com/release-notes";
        yield* Effect.forEach(
          [
            thread(activeThread, project, { title: "Active deploy" }),
            message(activeThread, "active-url-1", "assistant", `Live at ${deployUrl}`),
            thread(archivedThread, otherProject, { title: "Old deploy note" }),
            message(archivedThread, "archived-url-1", "assistant", `Deployed to ${deployUrl}`),
            thread(cjkArchived, project, { title: "CJK archive" }),
            message(cjkArchived, "archived-cjk-1", "user", "部署 archived check"),
          ],
          projections.apply,
          { discard: true },
        );

        // Before archiving, both threads live in active FTS only.
        const countRows = (table: string, threadId: ThreadId) =>
          sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count
            FROM ${sql.literal(table)}
            WHERE rowid IN (
              SELECT rowid FROM orchestration_v2_projection_messages WHERE thread_id = ${threadId}
            )
          `.pipe(Effect.map((rows) => rows[0]?.count ?? 0));

        assert.equal(yield* countRows("orchestration_v2_message_search", archivedThread), 1);
        assert.equal(
          yield* countRows("orchestration_v2_archived_message_search", archivedThread),
          0,
        );

        // Archiving moves index rows out of active FTS and into archived FTS.
        yield* projections.apply(thread(archivedThread, otherProject, { archivedAt: at(10) }));
        yield* projections.apply(thread(cjkArchived, project, { archivedAt: at(11) }));
        assert.equal(yield* countRows("orchestration_v2_message_search", archivedThread), 0);
        assert.equal(
          yield* countRows("orchestration_v2_archived_message_search", archivedThread),
          1,
        );
        assert.equal(
          yield* countRows("orchestration_v2_archived_message_cjk_search", cjkArchived),
          1,
        );

        // Active query plan still uses active shell + active FTS index untouched.
        const plan = yield* sql<{
          readonly detail: string;
        }>`EXPLAIN QUERY PLAN ${ThreadSearch.messageHitsQuery(sql, { match: '"release-notes"', cjkMatch: null, substrings: "[]", shortSpellings: "[]", hitLimit: 2000, projectIds: null, excludedThreadIds: "[]" })}`;
        assert.isTrue(
          plan.some((row) =>
            row.detail.includes("orchestration_v2_projection_threads_active_shell_idx"),
          ),
          plan.map((row) => row.detail).join("\n"),
        );

        // Archived search matches full URL and two-character CJK bigrams.
        const archivedUrl = yield* search.search({ query: deployUrl, archived: true });
        assert.deepEqual(
          archivedUrl.matches.map((match) => match.threadId),
          [archivedThread],
        );
        assert.include(archivedUrl.matches[0]?.snippet ?? "", "deploy.example.com/release-notes");

        const archivedCjk = yield* search.search({ query: "部署", archived: true });
        assert.deepEqual(
          archivedCjk.matches.map((match) => match.threadId),
          [cjkArchived],
        );

        // searchThreads with includeArchived + allProjects returns archived hits with archived: true and respects limit.
        const mcpAll = yield* search.searchThreads({
          query: deployUrl,
          projectId: project,
          allProjects: true,
          includeArchived: true,
          limit: 4,
        });
        assert.isTrue(
          mcpAll.matches.some((match) => match.threadId === activeThread && !match.archived),
        );
        assert.isTrue(
          mcpAll.matches.some((match) => match.threadId === archivedThread && match.archived),
        );
        assert.isAtMost(mcpAll.matches.length, 4);

        // searchThreadsWithOlderSettledRows keeps archived shells strictly out of `threads`.
        const archivedOnly = yield* ThreadSearch.searchThreadsWithOlderSettledRows({
          request: { query: deployUrl, archivedOnly: true },
          search: search.search,
          searchOlderSettled: search.searchOlderSettled,
          searchArchived: search.searchArchived,
          sql,
          readThreads: (threadIds) =>
            projections.readShellSnapshot({ location: "active", threadIds }),
          readArchivedThreads: (threadIds) =>
            projections.readShellSnapshot({ location: "archive", threadIds }),
          latestSequence: Effect.succeed(12),
        });
        assert.deepEqual(
          archivedOnly.matches.map((match) => match.threadId),
          [archivedThread],
        );
        assert.isUndefined(archivedOnly.threads);

        const combined = yield* ThreadSearch.searchThreadsWithOlderSettledRows({
          request: {
            query: deployUrl,
            olderSettledBefore: DateTime.formatIso(at(20)),
            includeArchived: true,
          },
          search: search.search,
          searchOlderSettled: search.searchOlderSettled,
          searchArchived: search.searchArchived,
          sql,
          readThreads: (threadIds) =>
            projections.readShellSnapshot({ location: "active", threadIds }),
          readArchivedThreads: (threadIds) =>
            projections.readShellSnapshot({ location: "archive", threadIds }),
          latestSequence: Effect.succeed(12),
        });
        assert.deepEqual(
          combined.matches.map((match) => match.threadId),
          [activeThread],
        );
        assert.notInclude(
          (combined.threads ?? []).map((row) => row.id),
          archivedThread,
        );
        assert.deepEqual(
          (combined.archivedMatches ?? []).map((match) => match.threadId),
          [archivedThread],
        );
        assert.deepEqual(
          (combined.archivedThreads ?? []).map((row) => row.id),
          [archivedThread],
        );

        // Clearing archived FTS5 and running rebuildMessageSearch refills it.
        yield* sql`
          INSERT INTO orchestration_v2_archived_message_search (orchestration_v2_archived_message_search)
          VALUES ('delete-all')
        `;
        assert.deepEqual((yield* search.search({ query: deployUrl, archived: true })).matches, []);
        yield* rebuildMessageSearch(sql);
        assert.deepEqual(
          (yield* search.search({ query: deployUrl, archived: true })).matches.map(
            (match) => match.threadId,
          ),
          [archivedThread],
        );

        // Unarchiving moves rows back to active FTS; re-archiving and deleting removes them.
        yield* projections.apply(thread(archivedThread, otherProject));
        assert.equal(yield* countRows("orchestration_v2_message_search", archivedThread), 1);
        assert.equal(
          yield* countRows("orchestration_v2_archived_message_search", archivedThread),
          0,
        );
        yield* projections.apply(thread(archivedThread, otherProject, { archivedAt: at(15) }));
        yield* projections.apply(
          thread(archivedThread, otherProject, { archivedAt: at(15), deletedAt: at(16) }),
        );
        assert.equal(
          yield* countRows("orchestration_v2_archived_message_search", archivedThread),
          0,
        );

        // Dropping both archived FTS5 tables falls back to scanning archived messages.
        yield* sql`DROP TABLE orchestration_v2_archived_message_search`;
        yield* sql`DROP TABLE orchestration_v2_archived_message_cjk_search`;
        assert.deepEqual(
          (yield* search.search({ query: "部署", archived: true })).matches.map(
            (match) => match.threadId,
          ),
          [cjkArchived],
        );
      }),
  );
});

it.layer(layerTest)("ThreadSearch subagents", (it) => {
  it.effect("finds a listed thread by what its subagents wrote", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:subagents");
      yield* createProject(project);
      const id = (name: string) => ThreadId.make(`thread:${name}`);
      yield* Effect.forEach(
        [
          thread(id("parent"), project),
          thread(id("child"), project, { subagentOf: id("parent") }),
          thread(id("grandchild"), project, { subagentOf: id("child") }),
          thread(id("both"), project),
          thread(id("both-child"), project, { subagentOf: id("both") }),
          thread(id("archived"), project, { archivedAt: at(5) }),
          thread(id("archived-child"), project, { subagentOf: id("archived") }),
          thread(id("deleted"), project, { deletedAt: at(5) }),
          thread(id("deleted-child"), project, { subagentOf: id("deleted") }),
          thread(id("orphan"), project, { subagentOf: id("missing") }),
          message(id("parent"), "parent-1", "assistant", "Two agents are on it."),
          message(id("child"), "child-1", "assistant", "The oystercatcher count is 12."),
          message(id("grandchild"), "grandchild-1", "assistant", "A turnstone 部署 was seen."),
          message(id("both"), "both-1", "assistant", "Asked for an oystercatcher count."),
          message(id("both-child"), "both-child-1", "assistant", "The oystercatcher left."),
          message(id("archived-child"), "archived-child-1", "assistant", "An oystercatcher nest."),
          message(id("deleted-child"), "deleted-child-1", "assistant", "One oystercatcher."),
          message(id("orphan"), "orphan-1", "assistant", "Another oystercatcher."),
        ],
        projections.apply,
        { discard: true },
      );
      const found = (query: string, archived = false) =>
        search
          .search({ query, archived, includeSubagents: true })
          .pipe(
            Effect.map(({ matches }) =>
              matches.map((match): ReadonlyArray<string | undefined> => [
                match.threadId,
                match.subagentThreadId,
                match.messageId,
              ]),
            ),
          );
      const own = [id("both"), undefined, "both-1"];
      const child = [id("parent"), id("child"), "child-1"];
      const nested = [id("parent"), id("grandchild"), "grandchild-1"];

      // A thread's own message wins, and a subagent without a listed thread above it is left out.
      assert.deepEqual(yield* found("oystercatcher"), [own, child]);
      assert.deepEqual(yield* found("turnstone"), [nested]);
      assert.deepEqual(yield* found("部署"), [nested]);
      // The thread above decides which list a subagent's message belongs to.
      assert.deepEqual(yield* found("oystercatcher", true), [
        [id("archived"), id("archived-child"), "archived-child-1"],
      ]);
      // An agent's search names the subagent to read, and says when its limit left threads out.
      const agentHits = (limit: number) =>
        search.searchThreads({ query: "oystercatcher", projectId: project, limit }).pipe(
          Effect.map(({ matches, hasMore }) => ({
            hits: matches.map((match) => [match.threadId, match.subagentThreadId]),
            hasMore,
          })),
        );
      assert.deepEqual(yield* agentHits(10), {
        hits: [
          [id("both"), undefined],
          [id("parent"), id("child")],
        ],
        hasMore: undefined,
      });
      assert.deepEqual(yield* agentHits(1), { hits: [[id("both"), undefined]], hasMore: true });
      // Clients that do not ask keep getting only the threads' own messages.
      assert.deepEqual(
        (yield* search.search({ query: "oystercatcher" })).matches.map((match) => match.threadId),
        [id("both")],
      );

      yield* rebuildMessageSearch(sql);
      assert.deepEqual(yield* found("oystercatcher"), [own, child]);
      yield* projections.apply(
        thread(id("child"), project, { subagentOf: id("parent"), deletedAt: at(6) }),
      );
      assert.deepEqual(yield* found("oystercatcher"), [own]);
      yield* projections.apply(thread(id("child"), project, { subagentOf: id("parent") }));

      // Without the indexes, the messages are scanned instead.
      yield* sql`DROP TABLE orchestration_v2_subagent_message_search`;
      yield* sql`DROP TABLE orchestration_v2_subagent_message_cjk_search`;
      assert.deepEqual(yield* found("oystercatcher"), [own, child]);
      assert.deepEqual(yield* found("部署"), [nested]);
    }),
  );
});

it.layer(layerTest)("ThreadSearch words apart", (it) => {
  it.effect("finds a thread whose messages hold the words between them", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:words-apart");
      const otherProject = ProjectId.make("project:words-apart-other");
      yield* createProject(project);
      yield* createProject(otherProject);
      const id = (name: string) => ThreadId.make(`thread:${name}`);
      yield* Effect.forEach(
        [
          thread(id("apart"), project),
          thread(id("together"), project),
          thread(id("half"), project),
          thread(id("unreachable"), project),
          thread(id("elsewhere"), otherProject),
          thread(id("archived"), project, { archivedAt: at(5) }),
          message(id("apart"), "apart-1", "user", "List each sandpiper, 部署 first."),
          message(id("apart"), "apart-2", "assistant", "The api is ready."),
          message(id("apart"), "apart-3", "assistant", "A lighthouse was rapid, 检查 done."),
          message(id("together"), "together-1", "assistant", "A sandpiper by the lighthouse."),
          message(id("half"), "half-1", "assistant", "One sandpiper, a rapid one."),
          message(id("half"), "half-2", "assistant", "Another sandpiper."),
          message(id("unreachable"), "unreachable-1", "assistant", "A sandpiper."),
          message(id("unreachable"), "async-answer:1", "user", "The lighthouse."),
          message(id("elsewhere"), "elsewhere-1", "assistant", "A sandpiper."),
          message(id("elsewhere"), "elsewhere-2", "assistant", "The lighthouse."),
          message(id("archived"), "archived-1", "assistant", "A sandpiper."),
          message(id("archived"), "archived-2", "assistant", "The lighthouse."),
          thread(id("titled"), project, { title: "Curlew survey" }),
          message(id("titled"), "titled-1", "assistant", "The harbour is quiet."),
          thread(id("named"), project, { title: "Curlew harbour" }),
          message(id("named"), "named-1", "assistant", "Nothing yet."),
          thread(id("lead"), project),
          message(id("lead"), "lead-1", "assistant", "Asked for a curlew count."),
          thread(id("lead-child"), project, { subagentOf: id("lead") }),
          message(id("lead-child"), "lead-child-1", "assistant", "The harbour has three."),
        ],
        projections.apply,
        { discard: true },
      );
      const found = (query: string, archived = false, includeSubagents = false) =>
        search
          .search({ query, archived, includeSubagents, projectIds: [project] })
          .pipe(
            Effect.map(({ matches }) =>
              matches.map((match): ReadonlyArray<string | undefined> => [
                match.threadId,
                match.messageId,
              ]),
            ),
          );

      // One message with every word ranks first. Else the rarest word's message is shown.
      assert.deepEqual(yield* found("sandpiper lighthouse"), [
        [id("together"), "together-1"],
        [id("apart"), "apart-3"],
      ]);
      assert.deepEqual(yield* found("lighthouse sandpiper", true), [
        [id("archived"), "archived-2"],
      ]);
      // A short word still has to start a word: "rapid" does not hold "api".
      assert.deepEqual(yield* found("sandpiper api"), [[id("apart"), "apart-2"]]);
      assert.deepEqual(yield* found("sandpiper 检查"), [[id("apart"), "apart-3"]]);
      assert.deepEqual(yield* found('"sandpiper lighthouse"'), []);
      assert.deepEqual(yield* found("sandpiper turnstone"), []);
      // The title or a subagent can hold a word too. A title with every word lists its thread
      // without a message.
      assert.deepEqual(yield* found("harbour curlew"), [[id("titled"), "titled-1"]]);
      // Nor does such a title use up the limit.
      const one = yield* search.search({
        query: "harbour curlew",
        projectIds: [project],
        limit: 1,
      });
      assert.deepEqual([one.matches[0]?.threadId, one.hasMore], [id("titled"), undefined]);
      assert.deepEqual(yield* found("harbour curlew", false, true), [
        [id("titled"), "titled-1"],
        [id("lead"), "lead-child-1"],
      ]);
    }),
  );
});

it.layer(layerTest)("ThreadSearch commands", (it) => {
  it.effect("finds threads by the commands their agents ran", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:commands");
      yield* createProject(project);
      const id = (name: string) => ThreadId.make(`thread:${name}`);
      const rolledBack = RunId.make("run:rolled-back");
      yield* Effect.forEach(
        [
          thread(id("ran"), project),
          thread(id("said"), project),
          thread(id("delegated"), project),
          thread(id("delegated-child"), project, { subagentOf: id("delegated") }),
          thread(id("undone"), project),
          thread(id("archived"), project, { archivedAt: at(5) }),
          run(id("undone"), rolledBack, "rolled_back"),
          message(id("said"), "said-1", "assistant", "Run wrangler deploy next."),
          turnItemUpdatedEvent("item:ran-ask", {
            ...turnItemBase(id("ran"), "ran-ask-item", 1, null),
            status: "completed",
            type: "user_message",
            messageId: MessageId.make("ran-ask"),
            inputIntent: "turn_start",
            createdBy: "user",
            creationSource: "web",
            text: "Please ship it.",
            attachments: [],
          }),
          command(id("ran"), "ran-1", 2, "npx wrangler deploy --env staging"),
          command(id("ran"), "ran-2", 3, "wrangler tail && echo deployed"),
          command(id("delegated-child"), "child-1", 1, "wrangler deploy"),
          command(id("undone"), "undone-1", 1, "wrangler deploy", { runId: rolledBack }),
          command(id("archived"), "archived-1", 1, "wrangler deploy"),
          command(id("ran"), "ran-running", 4, "sleep 90210", { status: "running" }),
          command(id("ran"), "ran-setup", 5, "Preparing workspace"),
          command(id("ran"), "ran-camel", 6, "vp test run ThreadSearch.test.ts"),
          command(id("ran"), "ran-camels", 7, "wc -l MessagesTimeline.tsx useThreadFind.ts"),
          command(id("ran"), "ran-camel-end", 8, "rg -n foo ProjectionStore commandSearch.ts"),
          command(id("ran"), "ran-short", 9, "gh pr view 12"),
        ],
        projections.apply,
        { discard: true },
      );
      const found = (query: string, archived = false) =>
        search
          .search({ query, archived, includeSubagents: true, includeCommands: true })
          .pipe(
            Effect.map(({ matches }) =>
              matches.map((match): ReadonlyArray<string | undefined> => [
                match.threadId,
                match.subagentThreadId,
                match.turnItemId ?? match.messageId,
              ]),
            ),
          );
      const said = [id("said"), undefined, "said-1"];
      const ran = [id("ran"), undefined, "ran-1"];
      const delegated = [id("delegated"), id("delegated-child"), "child-1"];

      // A message match ranks above every command.
      assert.deepEqual(yield* found('"wrangler deploy"'), [said, ran, delegated]);
      assert.deepEqual(yield* found("wrangler deploy", true), [
        [id("archived"), undefined, "archived-1"],
      ]);
      const [hit] = (yield* search.search({ query: "env staging", includeCommands: true })).matches;
      assert.deepInclude(hit, {
        source: "command",
        messageId: MessageId.make("ran-ask"),
        snippet: "npx wrangler deploy --env staging",
      });
      // Words inside a name are found, and a command is only found once it has finished.
      assert.deepEqual(yield* found("search.test"), [[id("ran"), undefined, "ran-camel"]]);
      for (const [query, item] of [
        ['"Timeline.tsx useThreadFind"', "ran-camels"],
        ['"store commandSearch"', "ran-camel-end"],
        ['"search.test.ts"', "ran-camel"],
        ["gh pr", "ran-short"],
        ['"gh pr"', "ran-short"],
      ] as const)
        assert.deepEqual(yield* found(query), [[id("ran"), undefined, item]], query);
      assert.deepEqual(yield* found('"sages useThreadFind"'), []);
      assert.deepEqual(yield* found("-- ."), []);
      assert.deepEqual(yield* found("90210"), []);
      yield* projections.apply(command(id("ran"), "ran-running", 4, "sleep 90210"));
      assert.deepEqual(yield* found("90210"), [[id("ran"), undefined, "ran-running"]]);
      // A finished command can be written again: with another outcome, reworded, or running again.
      yield* projections.apply(
        command(id("ran"), "ran-running", 4, "sleep 90210", { status: "failed" }),
      );
      assert.deepEqual(yield* found("90210"), [[id("ran"), undefined, "ran-running"]]);
      yield* projections.apply(
        command(id("ran"), "ran-running", 4, "sleep 90211", { status: "failed" }),
      );
      assert.deepEqual(yield* found("90210"), []);
      assert.deepEqual(yield* found("90211"), [[id("ran"), undefined, "ran-running"]]);
      yield* projections.apply(
        command(id("ran"), "ran-running", 4, "sleep 90211", { status: "running" }),
      );
      assert.deepEqual(yield* found("90211"), []);
      assert.deepEqual(yield* found("preparing workspace"), []);
      // Clients that do not ask get no source they cannot read.
      assert.deepEqual(
        (yield* search.search({ query: "wrangler deploy", includeSubagents: true })).matches.map(
          (match) => match.source,
        ),
        ["assistant"],
      );

      // After a reset the fill finds the same commands, and a second one starts where a stopped
      // one left off.
      yield* resetCommandSearch(sql);
      assert.deepEqual(yield* found("wrangler deploy"), [said]);
      let batches = 0;
      yield* fillCommandSearch(
        sql,
        Effect.suspend(() => (++batches === 3 ? Effect.interrupt : Effect.void)),
      ).pipe(Effect.exit);
      const rest = yield* fillCommandSearch(sql, Effect.void);
      assert.isAbove(rest, 0);
      assert.isBelow(rest, 11);
      assert.deepEqual(yield* found('"wrangler deploy"'), [said, ran, delegated]);
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'child-1'`;
      assert.deepEqual(yield* found('"wrangler deploy"'), [said, ran]);
      assert.deepEqual(yield* found("preparing workspace"), []);

      // Two newer threads flooded with rolled-back commands must not starve an older valid hit.
      const fairOlder = id("fair-older");
      const fairNewA = id("fair-new-a");
      const fairNewB = id("fair-new-b");
      const fairRunA = RunId.make("run:fair-rolled-back-a");
      const fairRunB = RunId.make("run:fair-rolled-back-b");
      yield* Effect.forEach(
        [
          thread(fairOlder, project),
          thread(fairNewA, project),
          thread(fairNewB, project),
          run(fairNewA, fairRunA, "rolled_back"),
          run(fairNewB, fairRunB, "rolled_back"),
          command(fairOlder, "fair-old-1", 1, "fairnessprobe deploy"),
        ],
        projections.apply,
        { discard: true },
      );
      for (const [tid, rid, prefix] of [
        [fairNewA, fairRunA, "fa"],
        [fairNewB, fairRunB, "fb"],
      ] as const) {
        const payload = JSON.stringify({
          type: "command_execution",
          status: "completed",
          input: "fairnessprobe rolled",
        });
        yield* sql`
          WITH RECURSIVE cnt(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM cnt WHERE n < 510)
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json, inline_work_output
          )
          SELECT
            ${prefix} || '-' || n, ${tid}, ${rid}, NULL, NULL, NULL,
            NULL, n, 'command_execution', 'completed', '2026-10-01T00:20:00.000Z', ${payload}, 0
          FROM cnt
        `;
      }
      const fairHits = yield* search.search({
        query: "fairnessprobe",
        limit: 1,
        includeCommands: true,
      });
      assert.deepEqual(
        fairHits.matches.map((match) => match.threadId),
        [fairOlder],
      );
    }),
  );
});

it.effect("starts snippets a few words before the match so one line shows it", () =>
  Effect.sync(() => {
    const snippet = (text: string, word: string) =>
      ThreadSearch.buildSearchSnippet(text, text.indexOf(word));
    const long = `${"lead ".repeat(60)}the NEEDLE sits here ${"tail ".repeat(60)}`;
    const cut = snippet(long, "NEEDLE");
    assert.isAtMost(cut.length, 240);
    assert.match(cut, /^…(lead ){2,4}the NEEDLE sits here/);
    assert.isTrue(cut.endsWith("…"));
    // Whitespace collapses only in the shown part, so the offset still lands.
    assert.match(snippet(`${"word\n\n  ".repeat(60)}un café`, "café"), /un café$/);
    // A cut never splits an emoji's surrogate pair.
    assert.notMatch(
      snippet(`x${"🚀".repeat(200)}needle`, "needle"),
      /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/,
    );
    assert.equal(snippet(`needle${" ".repeat(473)}🚀 tail`, "needle"), "needle 🚀…");
    assert.equal(snippet(`match${" ".repeat(474)}🇺🇸 🇫🇷 rest`, "match"), "match 🇺🇸…");
    assert.equal(snippet(`match${" ".repeat(470)}👨‍👩‍👧 rest`, "match"), "match 👨‍👩‍👧…");
    assert.equal(snippet(`needle${" ".repeat(473)}\r\n`, "needle"), "needle");
    // Nor before a mark or skin tone that would lose the character it belongs to.
    const thai = "ภาษาไทยเขียนต่อกันไม่เว้นวรรคระหว่างคำนะค้นหาคำนี้";
    assert.equal(snippet(thai, "ค้นหา"), "…นไม่เว้นวรรคระหว่างคำนะค้นหาคำนี้");
    assert.equal(snippet(`${"👍🏽".repeat(10)}OKneedle`, "needle"), `…${"👍🏽".repeat(5)}OKneedle`);
    assert.equal(snippet(`x${"👩‍💻".repeat(6)}--needle`, "needle"), `…${"👩‍💻".repeat(4)}--needle`);
    assert.equal(snippet(`start${"🇨🇦".repeat(8)}--needle`, "needle"), `…${"🇨🇦".repeat(5)}--needle`);
    assert.match(snippet(`${"\u0600".repeat(300)}needle`, "needle"), /needle/);
    // Nor after half a flag or a joined emoji, which would draw as a different character.
    const flagCut = snippet(`needle${"a".repeat(230)}🇧🇩 tail`, "needle");
    assert.equal(flagCut, `needle${"a".repeat(230)}…`);
    const familyCut = snippet(`needle${"a".repeat(228)}👨\u200d👩\u200d👧 tail`, "needle");
    assert.equal(familyCut, `needle${"a".repeat(228)}…`);
    // Emphasis and code marks go, as the thread shows the text.
    assert.equal(
      ThreadSearch.buildSearchSnippet("Use **bold** and `code` here", 0),
      "Use bold and code here",
    );
    assert.equal(ThreadSearch.buildSearchSnippet("Call __init__ first", 0), "Call __init__ first");
    // Stars that are not a bold pair stay: in code, around spaces, or alone in a glob.
    assert.equal(
      ThreadSearch.buildSearchSnippet("Lint `src/**/*.ts` and **/*.tsx files", 0),
      "Lint src/**/*.ts and **/*.tsx files",
    );
    assert.equal(
      ThreadSearch.buildSearchSnippet("Is `2**10` or 2 ** 10 slow, **really**?", 0),
      "Is 2**10 or 2 ** 10 slow, really?",
    );
    assert.equal(
      ThreadSearch.buildSearchSnippet("```py\nf(**kwargs)\n```\n\n**/a and **b**", 0),
      "py f(**kwargs) **/a and b",
    );
    // An unpaired backtick is literal text; an unclosed fence opening a line still goes.
    assert.equal(
      ThreadSearch.buildSearchSnippet("Press ` then ``` to open the console", 0),
      "Press ` then ``` to open the console",
    );
    assert.equal(ThreadSearch.buildSearchSnippet("Run:\n   ```sh\nls -la", 0), "Run: sh ls -la");
    // A bold span reaching past either end of the excerpt still loses its marks.
    const longBold = `**needle ${"important text ".repeat(40)}end**`;
    assert.match(snippet(longBold, "needle"), /^needle important text /);
    assert.equal(
      snippet(`Remember: **always run the formatter before the needle change** ok`, "needle"),
      "…formatter before the needle change ok",
    );
    assert.equal(
      snippet(`\`f(**a, ${"x".repeat(40)} needle **b)\` ok`, "needle"),
      "…needle **b) ok",
    );
    // Short text still moves a late match into view.
    assert.equal(snippet(`${"word ".repeat(20)}needle`, "needle"), "…word word word word needle");
  }),
);

it.effect("searches on the reader worker while the writer is busy", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-search-" });
    const layerFile = Layer.mergeAll(
      ThreadSearch.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
      ProjectStore.layer,
    ).pipe(
      Layer.provideMerge(SqlitePersistence.layerFromPath(path.join(directory, "state.sqlite"))),
      Layer.provide(NodeServices.layer),
    );

    yield* Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:search-reader");
      const threadId = ThreadId.make("thread:reader");
      yield* createProject(project);
      yield* Effect.forEach(
        [thread(threadId, project), message(threadId, "reader", "user", "needle on the reader")],
        projections.apply,
        { discard: true },
      );

      const writerHeld = yield* Deferred.make<void>();
      const releaseWriter = yield* Deferred.make<void>();
      const writer = yield* Effect.forkChild(
        sql.withTransaction(
          Deferred.succeed(writerHeld, undefined).pipe(
            Effect.andThen(Deferred.await(releaseWriter)),
          ),
        ),
      );
      yield* Deferred.await(writerHeld);
      const result = yield* search.search({ query: "needle" });
      yield* Deferred.succeed(releaseWriter, undefined);
      yield* Fiber.join(writer);

      assert.deepEqual(
        result.matches.map((match) => match.threadId),
        [threadId],
      );
    }).pipe(Effect.provide(layerFile));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "resolveSearchThreadInput picks worktree, project-root, or override skills and preserves explicit skills",
  () =>
    Effect.gen(function* () {
      const defaultProviderId = ProviderInstanceId.make("claudeAgent");
      const overrideProviderId = ProviderInstanceId.make("codex");
      const projectId = ProjectId.make("project:search-skills");
      const worktreeThreadId = ThreadId.make("thread:search-skills-worktree");
      const rootThreadId = ThreadId.make("thread:search-skills-root");
      const providers: ReadonlyArray<ServerProvider> = [
        {
          instanceId: defaultProviderId,
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-11-05T00:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [
            {
              name: "machine-skill",
              displayName: "Machine Skill",
              path: "/skills/machine/SKILL.md",
              enabled: true,
            },
          ],
          workspaceSnapshots: [
            {
              cwd: "/workspace/worktree-a",
              checkedAt: "2026-11-05T00:00:00.000Z",
              slashCommands: [],
              skills: [
                {
                  name: "worktree-skill",
                  displayName: "Worktree Skill",
                  path: "/workspace/worktree-a/.agents/skills/worktree-skill/SKILL.md",
                  enabled: true,
                },
              ],
            },
            {
              cwd: `/work/${projectId}`,
              checkedAt: "2026-11-05T00:00:00.000Z",
              slashCommands: [],
              skills: [
                {
                  name: "project-skill",
                  displayName: "Project Skill",
                  path: `/work/${projectId}/.agents/skills/project-skill/SKILL.md`,
                  enabled: true,
                },
              ],
            },
          ],
        },
        {
          instanceId: overrideProviderId,
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-11-05T00:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [
            {
              name: "codex-skill",
              displayName: "Codex Skill",
              path: "/skills/codex/SKILL.md",
              enabled: true,
            },
          ],
        },
      ];
      const testLayer = Layer.effect(
        ProviderRegistry.ProviderRegistry,
        Effect.map(ProviderRegistry.ProviderRegistry, (base) =>
          ProviderRegistry.ProviderRegistry.of({
            ...base,
            getProviders: Effect.succeed(providers),
          }),
        ),
      ).pipe(Layer.provideMerge(makeMcpTestBaseLayer({ prefix: "t3-search-skills-" })));

      yield* Effect.gen(function* () {
        yield* createProject(projectId);
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const makeThreadEvent = (id: ThreadId, worktreePath: string | null) => {
          const base = thread(id, projectId);
          if (base.type !== "thread.created") return base;
          return {
            ...base,
            providerInstanceId: defaultProviderId,
            payload: {
              ...base.payload,
              providerInstanceId: defaultProviderId,
              modelSelection: { instanceId: defaultProviderId, model: "claude-sonnet-4-5" },
              worktreePath,
            },
          };
        };
        yield* projections.apply(makeThreadEvent(worktreeThreadId, "/workspace/worktree-a"));
        yield* projections.apply(makeThreadEvent(rootThreadId, null));

        const fromWorktree = yield* resolveSearchThreadInput({
          threadId: worktreeThreadId,
          query: "Worktree Skill",
        });
        assert.deepEqual(fromWorktree.skills, [
          { name: "worktree-skill", displayName: "Worktree Skill" },
        ]);

        const fromProjectRoot = yield* resolveSearchThreadInput({
          threadId: rootThreadId,
          query: "Project Skill",
        });
        assert.deepEqual(fromProjectRoot.skills, [
          { name: "project-skill", displayName: "Project Skill" },
        ]);

        const fromOverrideProvider = yield* resolveSearchThreadInput({
          threadId: rootThreadId,
          providerInstanceId: overrideProviderId,
          query: "Codex Skill",
        });
        assert.deepEqual(fromOverrideProvider.skills, [
          { name: "codex-skill", displayName: "Codex Skill" },
        ]);

        const explicit = yield* resolveSearchThreadInput({
          threadId: rootThreadId,
          query: "Legacy",
          skills: [{ name: "legacy-skill", displayName: "Legacy Skill" }],
        });
        assert.deepEqual(explicit.skills, [{ name: "legacy-skill", displayName: "Legacy Skill" }]);
      }).pipe(Effect.provide(testLayer));
    }).pipe(Effect.scoped),
);

it("keeps bracketed source text intact and still resolves a trailing inline link", () => {
  const code = "const rows = [a[0], b[1]]; // [docs] [ref]";
  assert.equal(plainSearchText(code), code);
  assert.isNull(readableSearchText(code));
  assert.equal(plainSearchText(code + " [docs](./guide.md)"), code + " docs");
});

it.layer(layerTest)("ThreadSearch web URL and Markdown link destinations", (it) => {
  it.effect(
    "finds bare and Markdown HTTP(S) link URLs across archived, search_text, subagent, and words-apart searches",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const search = yield* ThreadSearch.ThreadSearch;
        const sql = yield* SqlClient.SqlClient;
        const project = ProjectId.make("project:urls");
        const bareArchived = ThreadId.make("thread:url-bare-archived");
        const mdArchived = ThreadId.make("thread:url-md-archived");
        const searchTextThread = ThreadId.make("thread:url-search-text");
        const subagentParent = ThreadId.make("thread:url-subagent-parent");
        const subagentChild = ThreadId.make("thread:url-subagent-child");
        const wordsApartThread = ThreadId.make("thread:url-words-apart");
        const webhookThread = ThreadId.make("thread:url-webhook");
        const formattedThread = ThreadId.make("thread:url-formatted");
        const spacePaddedThread = ThreadId.make("thread:url-space-padded");
        const accentedApartThread = ThreadId.make("thread:url-accented-apart");
        const targetUrl = "https://somemcena.mvneves.dev/agacezao";
        const secretUrl =
          "https://relay.test/v1/hooks/0123456789abcdef/scheduled-task:7f3a9c1e/whk_secretvalue";
        const upperSecretUrl =
          "https://relay.test/V1/HOOKS/0123456789abcdef/scheduled-task:7f3a9c1e/whk_uppersecret";

        yield* createProject(project);
        yield* Effect.forEach(
          [
            thread(bareArchived, project, { title: "Clipe de Agácezão", archivedAt: at(10) }),
            message(
              bareArchived,
              "url-bare-1",
              "assistant",
              "Disponibilizar `somemcena.mvneves.dev/agacezao` hoje.",
            ),
            thread(mdArchived, project, { title: "Eletric Tangerine", archivedAt: at(11) }),
            message(
              mdArchived,
              "url-md-1",
              "assistant",
              `Os endereços [Agácezão](${targetUrl}) foram verificados.`,
            ),
            thread(searchTextThread, project, { title: "Escaped link and URL" }),
            message(
              searchTextThread,
              "url-st-1",
              "assistant",
              String.raw`Deploy atualizou [\_\_init\_\_.py](pkg/__init__.py) e [Agácezão](${targetUrl}).`,
            ),
            thread(subagentParent, project, { title: "Parent thread" }),
            thread(subagentChild, project, { subagentOf: subagentParent }),
            message(
              subagentChild,
              "url-sub-1",
              "assistant",
              `Subagente conferiu [Agácezão](${targetUrl}).`,
            ),
            thread(wordsApartThread, project, { title: "Words apart URL" }),
            message(wordsApartThread, "url-wa-1", "assistant", "deploy concluído"),
            message(
              wordsApartThread,
              "url-wa-2",
              "assistant",
              "Confira em [Site](https://site.mvneves.dev/launch)",
            ),
            thread(webhookThread, project, { title: "Webhook link" }),
            message(webhookThread, "url-wh-1", "assistant", `Use [Hook](${secretUrl}) agora.`),
            message(
              webhookThread,
              "url-wh-2",
              "assistant",
              `Upper [${upperSecretUrl}](${upperSecretUrl}) agora.`,
            ),
            thread(formattedThread, project, { title: "Formatted link labels" }),
            message(
              formattedThread,
              "url-fmt-1",
              "assistant",
              "Veja [*Agácezão*](https://fmt.mvneves.dev/one) e [2**10](https://fmt.mvneves.dev/two) e [foo_bar_baz](https://fmt.mvneves.dev/three).",
            ),
            thread(spacePaddedThread, project, { title: "Space-padded link" }),
            message(
              spacePaddedThread,
              "url-sp-1",
              "assistant",
              String.raw`Escaped [\_\_space\_\_]( https://space-padded.mvneves.dev/page).`,
            ),
            thread(accentedApartThread, project, { title: "Accented URL apart" }),
            message(accentedApartThread, "url-acc-1", "assistant", "deploy pronto"),
            message(
              accentedApartThread,
              "url-acc-2",
              "assistant",
              "Confira [Ação](https://ação.mvneves.dev/lançamento)",
            ),
          ],
          projections.apply,
          { discard: true },
        );

        // Confirm search_text IS NOT NULL on the escaped-link message so the partial index path runs.
        const [stRow] = yield* sql<{ readonly search_text: string | null }>`
          SELECT search_text FROM orchestration_v2_projection_messages WHERE message_id = 'url-st-1'
        `;
        assert.isNotNull(stRow?.search_text);

        const plan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN ${ThreadSearch.searchTextHttpLinkRowsQuery(sql, {
            substrings: JSON.stringify([
              {
                token: "somemcena.mvneves.dev/agacezao",
                accentInsensitive: "*somemcena.mvneves.dev/agacezao*",
                needsGlob: false,
              },
            ]),
            shortSpellings: "[]",
            hitLimit: 2000,
            projectIds: null,
            excludedThreadIds: "[]",
          })}
        `;
        assert.isTrue(
          plan.some((row) => row.detail.includes("mncode_projection_messages_search_text_idx")),
          plan.map((row) => row.detail).join("\n"),
        );

        for (const query of [
          targetUrl,
          `"${targetUrl}"`,
          `${targetUrl}/`,
          "somemcena.mvneves.dev/agacezao",
        ]) {
          const archivedHits = yield* search.search({ query, archived: true });
          const byId = new Map(archivedHits.matches.map((match) => [match.threadId, match]));
          assert.deepEqual([...byId.keys()].sort(), [bareArchived, mdArchived].sort(), query);
          assert.isUndefined(byId.get(bareArchived)?.findQuery, query);
          assert.include(byId.get(mdArchived)?.snippet ?? "", `Agácezão (${targetUrl})`, query);
          assert.equal(byId.get(mdArchived)?.findQuery, "Agácezão", query);
        }

        const activeHits = yield* search.search({ query: targetUrl, includeSubagents: true });
        const activeById = new Map(activeHits.matches.map((match) => [match.threadId, match]));
        assert.equal(activeById.get(searchTextThread)?.findQuery, "Agácezão");
        assert.equal(activeById.get(subagentParent)?.subagentThreadId, subagentChild);
        assert.equal(activeById.get(subagentParent)?.findQuery, "Agácezão");

        const apart = yield* search.search({ query: "deploy https://site.mvneves.dev/launch" });
        const apartHit = apart.matches.find((match) => match.threadId === wordsApartThread);
        assert.isDefined(apartHit);
        assert.equal(apartHit?.findQuery, "Site");

        // Webhook secrets inside Markdown link destinations or uppercase /V1/HOOKS/ labels never match or leak.
        assert.deepEqual((yield* search.search({ query: secretUrl })).matches, []);
        assert.deepEqual((yield* search.search({ query: upperSecretUrl })).matches, []);
        const hookPrefixHits = yield* search.search({
          query: "https://relay.test/v1/hooks/0123456789abcdef/scheduled-task:7f3a9c1e",
        });
        assert.lengthOf(hookPrefixHits.matches, 1);
        assert.notInclude(hookPrefixHits.matches[0]?.snippet ?? "", "whk_secretvalue");
        assert.notInclude(hookPrefixHits.matches[0]?.snippet ?? "", "whk_uppersecret");
        assert.notInclude(hookPrefixHits.matches[0]?.findQuery ?? "", "whk_uppersecret");
        assert.include(hookPrefixHits.matches[0]?.snippet ?? "", "[withheld]");

        // Multi-token search combines decoded search_text text with a Markdown link destination.
        const decodedCombo = yield* search.search({
          query: `__init__.py ${targetUrl}`,
        });
        assert.deepEqual(
          decodedCombo.matches.map((match) => match.threadId),
          [searchTextThread],
        );

        // Space-padded Markdown link destinations with search_text IS NOT NULL still match.
        const spacePadded = yield* search.search({
          query: "https://space-padded.mvneves.dev/page",
        });
        assert.deepEqual(
          spacePadded.matches.map((match) => [match.threadId, match.findQuery]),
          [[spacePaddedThread, "__space__"]],
        );

        // Inline Markdown formatting strips paired marks while keeping 2**10 and foo_bar_baz intact.
        for (const [url, expectedLabel] of [
          ["https://fmt.mvneves.dev/one", "Agácezão"],
          ["https://fmt.mvneves.dev/two", "2**10"],
          ["https://fmt.mvneves.dev/three", "foo_bar_baz"],
        ] as const) {
          const hit = (yield* search.search({ query: url })).matches.find(
            (match) => match.threadId === formattedThread,
          );
          assert.equal(hit?.findQuery, expectedLabel, url);
        }

        // Words-apart search matches accented URLs without accents.
        const accentedApart = yield* search.search({
          query: "deploy https://acao.mvneves.dev/lancamento",
        });
        assert.equal(
          accentedApart.matches.find((match) => match.threadId === accentedApartThread)?.findQuery,
          "Ação",
        );

        // searchThreads (MCP path) finds both archived threads and omits findQuery.
        const mcpHits = yield* search.searchThreads({
          query: targetUrl,
          allProjects: true,
          includeArchived: true,
        });
        const archivedMcpIds = mcpHits.matches
          .filter((match) => match.archived === true)
          .map((match) => match.threadId);
        assert.deepEqual(archivedMcpIds.sort(), [bareArchived, mdArchived].sort());
        for (const match of mcpHits.matches) {
          assert.notProperty(match, "findQuery");
        }
      }),
  );
});
