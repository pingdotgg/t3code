import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2ServerCommand,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpThreadReadPage } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  SECRET_FILE_NOTE,
  SECRET_REQUEST_UNSAVED_NOTE,
  SECRET_REQUEST_WAITING_NOTE,
} from "@t3tools/contracts/secretRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import {
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import { AntigravityProviderCapabilities } from "../provider/acp/AntigravityConfig.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

type SecretRequestRecord = Extract<
  OrchestrationV2ServerCommand,
  { readonly type: "secret_request.record" }
>;

const encodeThreadRead = Schema.encodeEffect(OrchestratorMcpThreadReadPage);
const environmentId = EnvironmentId.make("environment-mcp-orchestrator-detail");
const environmentDescriptor = descriptorOf(environmentId, "MCP activity test");
const projectId = ProjectId.make("project-mcp-orchestrator-detail");
const parentThreadId = ThreadId.make("thread-mcp-orchestrator-parent");
const childThreadId = ThreadId.make("thread-mcp-orchestrator-child");
const activeRunId = RunId.make("run-mcp-active");
const cancelledRunId = RunId.make("run-mcp-cancelled");
const taskId = NodeId.make("node-mcp-task-1");
const now = DateTime.makeUnsafe("2026-08-04T12:00:00.000Z");

const customCodexInstanceId = ProviderInstanceId.make("codex-custom-workspace");
const parentInstanceId = ProviderInstanceId.make("codex");

const makeScope = (): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: "provider-session-mcp-orchestrator-detail",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session-mcp-orchestrator-detail",
    providerInstanceId: parentInstanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

const emptyDispatchResult: Orchestrator.OrchestratorV2DispatchResult = {
  sequence: 1,
  storedEvents: [],
};

const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
  prefix: "t3-mcp-activity-test-",
  name: "mcp-activity-test",
  environmentDescriptor,
});

const layerService = (
  threads: Partial<ThreadManagementService.ThreadManagementService["Service"]>,
) =>
  OrchestratorMcpService.layer.pipe(
    Layer.provide(
      Layer.effect(
        ThreadManagementService.ThreadManagementService,
        Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            ...threads,
          }),
        ),
      ),
    ),
  );

function makeShell(input: {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly projectId?: ProjectId;
  readonly creationSource?: OrchestrationV2ThreadShell["creationSource"];
  readonly lineage?: OrchestrationV2ThreadShell["lineage"];
  readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink>;
  readonly status?: OrchestrationV2ThreadShell["status"];
  readonly activeRunId?: RunId | null;
}): OrchestrationV2ThreadShell {
  return {
    ...liveThreadShell(input.threadId, {
      activeRunId: input.activeRunId ?? null,
    }),
    projectId: input.projectId ?? projectId,
    title: input.title,
    createdBy: "user",
    creationSource: input.creationSource ?? "mcp",
    providerInstanceId: parentInstanceId,
    modelSelection: {
      instanceId: parentInstanceId,
      model: "gpt-5.4",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    lineage: input.lineage ?? {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: input.threadId,
    },
    status: input.status ?? "running",
    latestRunId: null,
    ...(input.pullRequests === undefined ? {} : { pullRequests: input.pullRequests }),
    archivedAt: null,
    deletedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

function makeProjection(
  shell: OrchestrationV2ThreadShell,
  overrides: Partial<OrchestrationV2ThreadProjection> = {},
): OrchestrationV2ThreadProjection {
  return {
    ...idleThreadProjection(shell),
    ...overrides,
    updatedAt: overrides.updatedAt ?? now,
  };
}

function makeRun(input: {
  readonly id: RunId;
  readonly ordinal: number;
  readonly status: OrchestrationV2Run["status"];
  readonly threadId?: ThreadId;
  readonly rootNodeId?: NodeId | null;
  readonly activeAttemptId?: RunAttemptId | null;
}): OrchestrationV2Run {
  return {
    id: input.id,
    threadId: input.threadId ?? parentThreadId,
    ordinal: input.ordinal,
    status: input.status,
    modelSelection: {
      instanceId: parentInstanceId,
      model: "gpt-5.4",
    },
    providerInstanceId: parentInstanceId,
    providerThreadId: null,
    userMessageId: MessageId.make(`msg:${input.id}`),
    rootNodeId: input.rootNodeId ?? null,
    activeAttemptId: input.activeAttemptId ?? null,
    requestedAt: now,
    startedAt: input.status === "cancelled" || input.status === "queued" ? null : now,
    completedAt: input.status === "cancelled" || input.status === "completed" ? now : null,
    checkpointId: null,
    contextHandoffId: null,
  };
}

function makeTimelineRow(input: {
  readonly position: number;
  readonly visibility: "local" | "inherited";
  readonly sourceThreadId: ThreadId;
  readonly sourceItemId: TurnItemId;
  readonly runId: RunId;
  readonly title: string | null;
  readonly content:
    | string
    | { readonly input: string; readonly output: string }
    | { readonly messageId: MessageId; readonly text: string };
}): OrchestrationV2ThreadProjection["visibleTurnItems"][number] {
  return {
    position: input.position,
    visibility: input.visibility,
    sourceThreadId: input.sourceThreadId,
    sourceItemId: input.sourceItemId,
    item: {
      id: input.sourceItemId,
      threadId: input.sourceThreadId,
      runId: input.runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: input.position,
      ...(typeof input.content === "string"
        ? { type: "reasoning" as const, text: input.content, streaming: false }
        : "input" in input.content
          ? { type: "command_execution" as const, ...input.content }
          : {
              type: "user_message" as const,
              createdBy: "user" as const,
              creationSource: "web" as const,
              inputIntent: "turn_start" as const,
              attachments: [],
              ...input.content,
            }),
      status: "completed",
      title: input.title,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    },
  };
}

function makeDynamicToolTimelineRow(input: {
  readonly position: number;
  readonly sourceThreadId: ThreadId;
  readonly sourceItemId: TurnItemId;
  readonly runId: RunId;
  readonly toolName: string;
  readonly toolInput: unknown;
  readonly toolOutput: unknown;
}): OrchestrationV2ThreadProjection["visibleTurnItems"][number] {
  return {
    position: input.position,
    visibility: "local",
    sourceThreadId: input.sourceThreadId,
    sourceItemId: input.sourceItemId,
    item: {
      id: input.sourceItemId,
      threadId: input.sourceThreadId,
      runId: input.runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: input.position,
      type: "dynamic_tool",
      status: "completed",
      title: null,
      toolName: input.toolName,
      input: input.toolInput,
      output: input.toolOutput,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    },
  };
}

function makeAssistantMessageTimelineRow(input: {
  readonly position: number;
  readonly sourceThreadId: ThreadId;
  readonly sourceItemId: TurnItemId;
  readonly messageId: MessageId;
  readonly text: string;
}): OrchestrationV2ThreadProjection["visibleTurnItems"][number] {
  return {
    position: input.position,
    visibility: "inherited",
    sourceThreadId: input.sourceThreadId,
    sourceItemId: input.sourceItemId,
    item: {
      id: input.sourceItemId,
      threadId: input.sourceThreadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: input.position,
      type: "assistant_message",
      messageId: input.messageId,
      status: "completed",
      title: null,
      text: input.text,
      streaming: false,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    },
  };
}

function makeSecretRequestItem(input: {
  readonly id: TurnItemId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly secretStatus: "pending" | "saved" | "declined" | "cancelled";
}): OrchestrationV2TurnItem {
  return {
    id: input.id,
    threadId: input.threadId,
    runId: input.runId,
    nodeId: taskId,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    type: "secret_request",
    status: input.secretStatus === "pending" ? "pending" : "completed",
    title: null,
    label: "Secret",
    reason: "Test",
    secretStatus: input.secretStatus,
    startedAt: now,
    completedAt: input.secretStatus === "pending" ? null : now,
    updatedAt: now,
  };
}

function makeSendResult(
  input: ThreadManagementService.ThreadManagementSendInput,
  runId: RunId,
): ThreadManagementService.ThreadManagementSendResult {
  return {
    dispatch: emptyDispatchResult,
    message: {
      id: input.messageId,
      threadId: input.threadId,
      runId,
      nodeId: null,
      createdBy: "agent",
      creationSource: "mcp",
      role: "user",
      text: input.text,
      attachments: [],
      streaming: false,
      createdAt: now,
      updatedAt: now,
    },
    run: makeRun({ id: runId, threadId: input.threadId, ordinal: 1, status: "queued" }),
    turnItem: null,
    delivery: "started",
  };
}

function makeShellSnapshot(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
): OrchestrationV2ShellSnapshot {
  return {
    schemaVersion: 1,
    snapshotSequence: 1,
    threads,
    archivedThreads: [],
    projects: [],
  };
}

it.layer(layerBase)("OrchestratorMcpService activity", (it) => {
  it.effect(
    "readThread preserves caller access errors and matches shell status and latestRunId",
    () =>
      Effect.gen(function* () {
        let callerUnavailable = false;
        let shellState: Pick<
          OrchestrationV2ThreadShell,
          | "status"
          | "latestRunId"
          | "activeRunId"
          | "activityRunStatus"
          | "lastErrorClass"
          | "lastErrorCode"
          | "usageLimitResetAt"
        > = {
          status: "running",
          latestRunId: activeRunId,
          activeRunId,
          activityRunStatus: "running",
        };
        const earlierRunId = RunId.make("run-mcp-earlier");
        let pendingBackgroundTasks: OrchestrationV2ThreadShell["pendingBackgroundTasks"] = [
          {
            taskId: "task-subagent",
            runId: earlierRunId,
            kind: "subagent",
            parentTaskId: "task-parent",
            providerInstanceId: parentInstanceId,
            childThreadId,
          },
          { taskId: "legacy", kind: "command", description: "x\u007fy" },
          { taskId: "login", kind: "command", awaited: true, needsUserAction: true },
        ];
        const pullRequestLink = (
          number: number,
          state: "open" | "merged",
          watched: boolean,
        ): ThreadPullRequestLink => ({
          host: "github.com",
          repository: "acme/web",
          number,
          url: `https://github.com/acme/web/pull/${number}`,
          source: "agent",
          linkedAt: `2026-08-04T11:0${number}:00.000Z`,
          snapshot: {
            state,
            title: `PR #${number}`,
            headBranch: `feat/pr-${number}`,
            baseBranch: "main",
            isDraft: false,
            updatedAt: `2026-08-04T11:0${number}:00.000Z`,
            syncedAt: `2026-08-04T11:0${number}:00.000Z`,
          },
          stack: null,
          ...(watched
            ? {
                watch: {
                  startedAt: "2026-08-04T11:30:00.000Z",
                  headSha: null,
                  failedChecks: [],
                  passed: false,
                  passedChecks: [],
                  remarksThrough: "2026-08-04T11:30:00.000Z",
                  remarkIds: [],
                  conflicting: false,
                  wakes: 0,
                },
              }
            : {}),
        });
        const baseParentShell = makeShell({
          threadId: parentThreadId,
          title: "Parent",
          pullRequests: [
            pullRequestLink(1, "merged", false),
            pullRequestLink(2, "open", true),
            ...[3, 4, 5, 6, 7, 8].map((number) => pullRequestLink(number, "open", false)),
          ],
        });
        let currentRuns: ReadonlyArray<OrchestrationV2Run> = [
          makeRun({ id: activeRunId, ordinal: 1, status: "running" }),
          makeRun({ id: cancelledRunId, ordinal: 2, status: "cancelled" }),
        ];
        const currentProjection = () => makeProjection(baseParentShell, { runs: currentRuns });

        const layer = layerService({
          getTimelinePage: () =>
            Effect.succeed({ items: [], totalItems: 0, hasMore: false, hasEarlier: false }),
          getThreadRecords: (threadId) =>
            callerUnavailable
              ? Effect.fail(
                  new Orchestrator.OrchestratorProjectionError({
                    threadId,
                    cause: "Caller unavailable",
                  }),
                )
              : threadId === parentThreadId
                ? Effect.sync(currentProjection)
                : Effect.die(`unexpected thread ${threadId}`),
          getThreadShell: (threadId) =>
            callerUnavailable
              ? Effect.die("A failed caller read must not reach the target")
              : Effect.succeed(
                  threadId === parentThreadId
                    ? {
                        ...baseParentShell,
                        ...shellState,
                        pinnedAt: now,
                        blockedOnThreadWait: true,
                        pendingBackgroundTasks,
                      }
                    : null,
                ),
          getProjectThreadRecords: (input) =>
            input.threadId === parentThreadId
              ? Effect.sync(currentProjection)
              : Effect.die(`unexpected thread ${input.threadId}`),
          getRunCount: () => Effect.sync(() => currentRuns.length),
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.readThread(makeScope(), { threadId: parentThreadId });
          expect(result.thread.status).toBe("running");
          expect(result.thread.latestRunId).toBe(activeRunId);
          expect(result.thread.activeRunId).toBe(activeRunId);
          expect(result.recentRuns.map((run) => run.ordinal)).toEqual([2]);
          expect(result.thread.pinned).toBe(true);
          expect(result.thread.blockedOnThreadWait).toBe(true);
          const encoded = yield* encodeThreadRead(result);
          expect(encoded.thread.pendingBackgroundTasks).toEqual([
            { taskId: "task-subagent", runId: earlierRunId, kind: "subagent", childThreadId },
            { taskId: "legacy", kind: "command", description: "x␡y" },
            { taskId: "login", kind: "command", awaited: true, needsUserAction: true },
          ]);
          // Every page read must not repeat each linked PR, and an open PR shows whether it is watched.
          // A thread with many open PRs previews a few, watched first, then newest.
          const listed = result.thread.pullRequests ?? [];
          expect(listed.map((link) => link.number)).toEqual([2, 8, 7, 6, 5]);
          expect(result.thread.openPullRequestCount).toBe(7);
          expect(listed.find((link) => link.number === 2)).toMatchObject({
            watching: true,
            watchStartedAt: "2026-08-04T11:30:00.000Z",
          });
          const laterPage = yield* service.readThread(makeScope(), {
            threadId: parentThreadId,
            afterPosition: 0,
          });
          expect(laterPage.thread.pullRequests).toBeUndefined();
          expect(laterPage.thread.pullRequestCount).toBe(8);
          // A read from past the tail is the newest page, which a linked environment asks for.
          const newestPage = yield* service.readThread(makeScope(), {
            threadId: parentThreadId,
            beforePosition: Number.MAX_SAFE_INTEGER,
          });
          expect(newestPage.thread.pullRequests?.map((link) => link.number)).toEqual([
            2, 8, 7, 6, 5,
          ]);

          currentRuns = [
            makeRun({ id: activeRunId, ordinal: 1, status: "waiting" }),
            makeRun({ id: cancelledRunId, ordinal: 2, status: "cancelled" }),
          ];
          shellState = {
            status: "waiting",
            latestRunId: activeRunId,
            activeRunId: null,
            activityRunStatus: "waiting",
          };
          const waitingRun = yield* service.readThread(makeScope(), { threadId: parentThreadId });
          expect(waitingRun.thread.status).toBe("waiting");
          expect(waitingRun.thread.latestRunId).toBe(activeRunId);
          expect(waitingRun.thread.activeRunId).toBe(activeRunId);

          currentRuns = [
            makeRun({ id: activeRunId, ordinal: 1, status: "completed" }),
            makeRun({ id: cancelledRunId, ordinal: 2, status: "cancelled" }),
          ];
          shellState = {
            status: "completed",
            latestRunId: activeRunId,
            activeRunId: null,
            activityRunStatus: null,
          };
          const awaiting = yield* service.readThread(makeScope(), { threadId: parentThreadId });
          expect(awaiting.thread.status).toBe("waiting");
          expect(awaiting.thread.latestRunId).toBe(activeRunId);

          currentRuns = [makeRun({ id: activeRunId, ordinal: 1, status: "failed" })];
          shellState = {
            status: "failed",
            lastErrorClass: "usage_limit",
            lastErrorCode: "refusal",
            usageLimitResetAt: "2099-01-01T00:00:00.000Z",
            latestRunId: activeRunId,
            activeRunId: null,
            activityRunStatus: null,
          };
          const failed = yield* service.readThread(makeScope(), { threadId: parentThreadId });
          expect(failed.thread).toMatchObject({
            status: "failed",
            lastErrorClass: "usage_limit",
            usageLimitResetAt: "2099-01-01T00:00:00.000Z",
          });
          // A linked environment's workflow step decides by the code whether to try again.
          expect(failed.thread.lastErrorCode).toBeUndefined();
          const linked = yield* service.readThread(
            { ...makeScope(), thread: undefined },
            { threadId: parentThreadId },
          );
          expect((yield* encodeThreadRead(linked)).thread.lastErrorCode).toBe("refusal");

          currentRuns = [makeRun({ id: cancelledRunId, ordinal: 2, status: "cancelled" })];
          shellState = {
            status: "completed",
            latestRunId: activeRunId,
            activeRunId: null,
            activityRunStatus: null,
          };
          // An unawaited command (a dev server) does not hold the thread once its turn ends.
          pendingBackgroundTasks = [{ taskId: "dev-server", kind: "command" }];
          const released = yield* service.readThread(makeScope(), {
            threadId: parentThreadId,
            runLimit: 1,
          });
          expect(released.thread.status).toBe("completed");
          expect(released.thread.latestRunId).toBe(activeRunId);

          callerUnavailable = true;
          const denied = yield* service
            .readThread({ ...makeScope(), capabilities: new Set() }, { threadId: parentThreadId })
            .pipe(Effect.flip);
          expect(denied.code).toBe("capability_denied");
          const missingCaller = yield* service
            .readThread(makeScope(), { threadId: parentThreadId })
            .pipe(Effect.flip);
          expect(missingCaller.code).toBe("orchestration_error");
          expect(missingCaller.message).toContain(`Unable to read thread ${parentThreadId}:`);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("readThread preserves emoji and pages the user reply before quoted excerpts", () =>
    Effect.gen(function* () {
      const replyId = TurnItemId.make("reply");
      const quotes = ["春", "夏", "秋"].map((season) => {
        const text = season.repeat(200);
        return serializeAssistantCitation({
          version: 1,
          environmentId,
          threadId: parentThreadId,
          messageId: MessageId.make(`answer-${season}`),
          text,
          start: 0,
          end: text.length,
          prefix: "",
          suffix: "",
        });
      });
      const reply = `読む順番は${quotes.join("、")}です。冬も追加してください。`;
      const text = "a😀bc";
      const itemId = TurnItemId.make("turn-item-mcp-reasoning");
      const webhookToolItemId = TurnItemId.make("turn-item-mcp-webhook-tool");
      const webhookToken = "wJalrXUtnFEMI_K7MDENG-bPxRfiCYEXAMPLEKEY1234";
      const shell = makeShell({ threadId: parentThreadId, title: "Parent" });
      const projection = makeProjection(shell, {
        runs: [
          ...Array.from({ length: 5 }, (_, index) =>
            makeRun({
              id: RunId.make(`run-mcp-compact-${index + 1}`),
              ordinal: index + 1,
              status: "completed",
            }),
          ),
          makeRun({ id: activeRunId, ordinal: 6, status: "running" }),
        ],
      });
      const rows: ReadonlyArray<OrchestrationV2ThreadProjection["visibleTurnItems"][number]> = [
        makeTimelineRow({
          position: 0,
          visibility: "local",
          sourceThreadId: parentThreadId,
          sourceItemId: itemId,
          runId: activeRunId,
          title: null,
          content: text,
        }),
        ...Array.from({ length: 11 }, (_, index) =>
          makeTimelineRow({
            position: index + 1,
            visibility: "local",
            sourceThreadId: parentThreadId,
            sourceItemId: TurnItemId.make(`turn-item-mcp-${index}`),
            runId: activeRunId,
            title: null,
            content: "x".repeat(600),
          }),
        ),
        makeDynamicToolTimelineRow({
          position: 12,
          sourceThreadId: parentThreadId,
          sourceItemId: webhookToolItemId,
          runId: activeRunId,
          toolName: "schedule_task",
          toolInput: {
            prompt: "Triage {{body.action}}",
            schedule: {
              type: "webhook",
              signature: {
                header: "x-hub-signature-256",
                encoding: "hex",
                prefix: "",
                secret: "s3",
              },
            },
          },
          toolOutput: {
            webhookUrl: `https://relay.test/v1/hooks/0123456789abcdef/task-1/${webhookToken}`,
            path: `/api/hooks/task-1/${webhookToken}`,
            escaped: "/api/hooks/task-2/example".replaceAll("/", "\\/"),
            encoded: "/api/hooks/task-3/%41bc%44?test=1",
          },
        }),
        makeTimelineRow({
          position: 13,
          visibility: "local",
          sourceThreadId: parentThreadId,
          sourceItemId: replyId,
          runId: activeRunId,
          title: null,
          content: { messageId: MessageId.make("reply"), text: reply },
        }),
      ];

      const layer = layerService({
        getTimelinePage: (_threadId, options) => {
          const remaining = rows.filter(
            (candidate) =>
              candidate.position > (options.afterPosition ?? -1) &&
              candidate.position < (options.beforePosition ?? Infinity) &&
              (options.itemId === undefined || candidate.sourceItemId === options.itemId),
          );
          return Effect.succeed({
            items: remaining.slice(0, options.limit),
            totalItems: rows.length,
            hasMore: remaining.length > options.limit,
            hasEarlier: false,
          });
        },
        getThreadRecords: () => Effect.succeed(projection),
        getProjectThreadRecords: () => Effect.succeed(projection),
        getRunCount: () => Effect.succeed(projection.runs.length),
        getThreadShell: () => Effect.succeed(shell),
      });

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        for (const [maxCharsPerItem, expected] of [
          [2, ["a", "😀", "bc"]],
          [1, ["a", "😀", "b", "c"]],
        ] as const) {
          let textOffset = 0;
          for (const [index, text] of expected.entries()) {
            const result = yield* service.readThread(makeScope(), {
              threadId: parentThreadId,
              view: "activity",
              itemId,
              textOffset,
              maxCharsPerItem,
            });
            textOffset += text.length;
            expect(result.items[0]?.text).toBe(text);
            expect(result.items[0]?.textTruncated ?? false).toBe(index < expected.length - 1);
            expect(result.items[0]?.nextTextOffset).toBe(
              index < expected.length - 1 ? textOffset : undefined,
            );
          }
        }
        for (const [maxCharsPerItem, expected] of [
          [1, { text: "😀", textTruncated: true, nextTextOffset: 3 }],
          [5, { text: "😀bc", textTruncated: undefined }],
        ] as const) {
          const midPair = yield* service.readThread(makeScope(), {
            threadId: parentThreadId,
            view: "activity",
            itemId,
            textOffset: 2,
            maxCharsPerItem,
          });
          expect(midPair.items[0]?.text).toBe(expected.text);
          expect(midPair.items[0]?.textTruncated).toBe(expected.textTruncated);
          if (!expected.textTruncated) {
            expect(midPair.items[0]?.nextTextOffset).toBeUndefined();
          }
        }
        const first = yield* service.readThread(makeScope(), {
          threadId: parentThreadId,
          view: "activity",
        });
        expect(first.items[1]).toMatchObject({
          text: "x".repeat(500),
          textTruncated: true,
          nextTextOffset: 500,
        });
        expect(first.items).toHaveLength(10);
        expect(first).toMatchObject({ nextPosition: 9, hasMore: true });
        const { items: _firstItems, ...firstEnvelope } = first;
        const firstHint = JSON.stringify(firstEnvelope);
        expect(firstHint).toContain("maxCharsPerItem");
        expect(firstHint).toContain("textOffset");

        expect(first.recentRuns.map((run) => run.ordinal)).toEqual([6]);
        expect("executedModel" in first.recentRuns[0]!).toBe(false);
        expect("pullRequests" in first.thread).toBe(false);
        expect("pullRequestCount" in first.thread).toBe(false);
        expect("openPullRequestCount" in first.thread).toBe(false);
        expect("lastTitleRegeneration" in first.thread).toBe(false);
        expect("pinned" in first.thread).toBe(false);
        expect("blockedOnThreadWait" in first.thread).toBe(false);
        expect("pendingBackgroundTasks" in first.thread).toBe(false);
        expect("earlierPosition" in first).toBe(false);
        expect("nextTextOffset" in first.items[0]!).toBe(false);

        const paged = yield* service.readThread(makeScope(), {
          threadId: parentThreadId,
          view: "activity",
          beforePosition: 1,
        });
        expect(paged.recentRuns).toEqual([]);

        const explicit = yield* service.readThread(makeScope(), {
          threadId: parentThreadId,
          view: "activity",
          runLimit: 4,
        });
        expect(explicit.recentRuns.map((run) => run.ordinal)).toEqual([6, 5, 4, 3]);

        const read = { threadId: parentThreadId, itemId: replyId, maxCharsPerItem: 1_500 };
        const page = (yield* service.readThread(makeScope(), read)).items[0]!;
        expect(page.text).toContain("冬も追加してください。\n\n<assistant_citations>");
        expect(page.text).not.toContain("t3-citation://");
        expect(page.textTruncated).toBe(true);
        const rest = yield* service.readThread(makeScope(), {
          ...read,
          textOffset: page.nextTextOffset!,
        });
        expect(rest.items[0]?.textTruncated).toBeUndefined();
        expect([page.text, rest.items[0]?.text].join("")).toBe(
          expandAssistantCitationsForProvider(reply),
        );

        const webhookTool = yield* service.readThread(makeScope(), {
          threadId: parentThreadId,
          view: "activity",
          itemId: webhookToolItemId,
          maxCharsPerItem: 2_000,
        });
        const webhookToolText = webhookTool.items[0]?.text ?? "";
        expect(webhookToolText).toContain("/v1/hooks/0123456789abcdef/task-1/[withheld]");
        expect(webhookToolText).toContain("/api/hooks/task-1/[withheld]");
        expect(webhookToolText).toContain("task-2\\\\/[withheld]");
        expect(webhookToolText).toContain("/api/hooks/task-3/[withheld]?test=1");
        expect(webhookToolText).not.toContain(webhookToken);
        expect(webhookToolText).not.toContain('"s3"');
        expect(webhookToolText).not.toContain('\n  "');
        expect(webhookTool.recentRuns).toEqual([]);
        expect(webhookTool.earlierPosition).toBeUndefined();
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("readThread returns the newest items that fit the response budget", () =>
    Effect.gen(function* () {
      const shell = makeShell({ threadId: parentThreadId, title: "Parent" });
      const projection = makeProjection(shell, {
        runs: [makeRun({ id: activeRunId, ordinal: 1, status: "running" })],
      });
      // A long thread's newest 100 activity items, the read agents make most.
      const rows = Array.from({ length: 100 }, (_, position) =>
        makeTimelineRow({
          position,
          visibility: "local",
          sourceThreadId: parentThreadId,
          sourceItemId: TurnItemId.make(`turn-item-mcp-long-${position}`),
          runId: activeRunId,
          title: null,
          content: { input: "ls", output: "x".repeat(1_400) },
        }),
      );
      const pageOptions: Array<unknown> = [];
      let pageRows = rows;

      const layer = layerService({
        getTimelinePage: (_threadId, options) => {
          pageOptions.push(options);
          return Effect.succeed({
            items: pageRows,
            totalItems: 3_000,
            hasMore: false,
            hasEarlier: true,
          });
        },
        getThreadRecords: () => Effect.succeed(projection),
        getProjectThreadRecords: () => Effect.succeed(projection),
        getRunCount: () => Effect.succeed(projection.runs.length),
        getThreadShell: () => Effect.succeed(shell),
      });

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const read = {
          threadId: parentThreadId,
          view: "activity" as const,
          limit: 100,
          maxCharsPerItem: 1_500,
        };
        const result = yield* service.readThread(makeScope(), read);
        // An outside MCP client, such as claude.ai, reads without a thread or a link.
        const outside = yield* service.readThread(
          {
            ...makeScope(),
            thread: undefined,
            client: { sessionId: "session-1", label: "claude.ai", access: "read-only" },
          },
          read,
        );
        const fromStart = yield* service.readThread(makeScope(), { ...read, afterPosition: -1 });
        const linked = yield* service.readThread(
          {
            ...makeScope(),
            thread: undefined,
            client: {
              sessionId: "laptop",
              label: "T3 Code · laptop",
              access: "auto",
              linked: true,
            },
          },
          read,
        );

        expect(pageOptions).toEqual([
          { beforePosition: Number.POSITIVE_INFINITY, limit: 100, view: "activity" },
          { beforePosition: Number.POSITIVE_INFINITY, limit: 100, view: "activity" },
          { afterPosition: -1, limit: 100, view: "activity" },
          { beforePosition: Number.POSITIVE_INFINITY, limit: 100, view: "activity" },
        ]);
        // Claude Code saves results over ~50k chars of this JSON to a file instead of showing them.
        expect(JSON.stringify(result).length).toBeLessThan(31_000);
        expect(result.items.length).toBeLessThan(100);
        expect(result.items.at(-1)?.position).toBe(99);
        expect(result.earlierPosition).toBe(result.items[0]?.position);
        expect(result.hasMore).toBe(false);
        expect(outside.items.at(-1)?.position).toBe(99);
        expect(outside.earlierPosition).toBe(outside.items[0]?.position);
        expect(outside.hasMore).toBe(false);
        // The t3 thread CLI pages forward from here, following only hasMore.
        expect(fromStart.items[0]?.position).toBe(0);
        expect(fromStart.hasMore).toBe(true);
        expect(fromStart.nextPosition).toBe(fromStart.items.at(-1)?.position);
        expect(linked.items.at(-1)?.position).toBe(99);
        expect(linked.earlierPosition).toBe(linked.items[0]?.position);
        expect(linked.hasMore).toBe(false);

        // An agent's items carry each command once, and the page holds more of them for it.
        const newest = rows[99]!;
        expect(result.items.length).toBeGreaterThan(outside.items.length * 1.5);
        expect(result.items.at(-1)).toEqual({
          position: 99,
          itemId: newest.sourceItemId,
          runId: activeRunId,
          type: "command_execution",
          commandInput: "ls",
          commandOutput: "x".repeat(1_400),
          updatedAt: DateTime.formatIso(newest.item.updatedAt),
        });
        for (const full of [outside, linked]) {
          expect(full.items.at(-1)).toMatchObject({
            visibility: "local",
            sourceThreadId: parentThreadId,
            messageId: null,
            createdBy: null,
            creationSource: null,
            status: "completed",
            title: null,
            text: `$ ls\n${"x".repeat(1_400)}`,
            textTruncated: false,
          });
        }

        const identity = {
          threadId: parentThreadId,
          title: "Parent",
          link: result.thread.link,
        };
        expect(result.thread.status).toBe("running");
        expect(fromStart.thread.status).toBe("running");
        for (const later of [
          { beforePosition: 90 },
          { afterPosition: 5 },
          { itemId: newest.sourceItemId },
        ]) {
          const page = yield* service.readThread(makeScope(), { ...read, ...later });
          expect(page.thread).toEqual(identity);
        }
        // Agents catch up on a running thread by reading forward to its end.
        pageRows = rows.slice(-2);
        const caughtUp = yield* service.readThread(makeScope(), { ...read, afterPosition: 97 });
        expect(caughtUp.thread.status).toBe("running");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "readThread keeps an activity page within an MCP client's output limit and pages the rest",
    () =>
      Effect.gen(function* () {
        let threadTitle = "Parent";
        const currentShell = () => makeShell({ threadId: parentThreadId, title: threadTitle });
        const currentProjection = () =>
          makeProjection(currentShell(), {
            runs: [makeRun({ id: activeRunId, ordinal: 1, status: "running" })],
          });
        const input = "echo /api/hooks/task/token\nprintf '😀'";
        // regression: #43474 a raw DEL broke the Claude thread that read it.
        const output = `\u007f${"😀a".repeat(30_000)}`;
        const rows = Array.from({ length: 60 }, (_, position) =>
          makeTimelineRow({
            position,
            visibility: "local",
            sourceThreadId: parentThreadId,
            sourceItemId: TurnItemId.make(`turn-item-mcp-reasoning-${position}`),
            runId: activeRunId,
            // Command titles can carry a whole command.
            title: position === 1 ? "標".repeat(60_000) : null,
            content: position === 0 ? { input, output } : `${position} `.padEnd(3_000, "x"),
          }),
        );

        const layer = layerService({
          getTimelinePage: (_threadId, options) => {
            const after =
              options.itemId === undefined
                ? rows.filter((row) => row.position > (options.afterPosition ?? -1))
                : rows.filter((row) => row.sourceItemId === options.itemId);
            return Effect.succeed({
              items: after.slice(0, options.limit),
              totalItems: rows.length,
              hasMore: after.length > options.limit,
              hasEarlier: false,
            });
          },
          getThreadRecords: () => Effect.sync(currentProjection),
          getProjectThreadRecords: () => Effect.sync(currentProjection),
          getRunCount: () => Effect.succeed(1),
          getThreadShell: () => Effect.sync(currentShell),
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const positions: Array<number> = [];
          let afterPosition: number | undefined;
          for (let page = 0; page < rows.length; page++) {
            const result = yield* service.readThread(makeScope(), {
              threadId: parentThreadId,
              view: "activity",
              limit: 100,
              maxCharsPerItem: 1_500,
              afterPosition: afterPosition ?? -1,
            });
            // Claude Code rejects MCP results over 25k tokens; CJK text is about a token per char.
            expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(50_000);
            if (page === 0) expect(result.hasMore).toBe(true);
            positions.push(...result.items.map((item) => item.position));
            if (!result.hasMore) break;
            afterPosition = result.nextPosition ?? undefined;
          }
          expect(positions).toEqual(rows.map((row) => row.position));

          const redacted = input.replace("token", "[withheld]");
          const shownOutput = output.replace("\u007f", "␡");
          const outsideScope = {
            ...makeScope(),
            thread: undefined,
            client: { sessionId: "session-1", label: "claude.ai", access: "read-only" as const },
          };
          for (const scope of [outsideScope, makeScope()]) {
            const texts: Array<string | null | undefined> = [];
            const inputs: string[] = [];
            const outputs: string[] = [];
            let textOffset: number | null = 0;
            while (textOffset !== null) {
              const result: OrchestratorMcpThreadReadPage = yield* service.readThread(scope, {
                threadId: parentThreadId,
                view: "activity",
                itemId: rows[0]!.sourceItemId,
                textOffset,
                maxCharsPerItem: 50_000,
              });
              expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(50_000);
              const [item] = result.items;
              expect(item?.commandOutput?.isWellFormed()).toBe(true);
              texts.push(item!.text);
              inputs.push(item!.commandInput!);
              outputs.push(item!.commandOutput ?? "");
              textOffset = item!.nextTextOffset ?? null;
            }
            expect(outputs.length).toBeGreaterThan(1);
            expect(inputs.join("")).toBe(redacted);
            expect(outputs.join("")).toBe(shownOutput);
            if (scope === outsideScope)
              expect(texts.join("")).toBe(`$ ${redacted}\n${shownOutput}`);
            else expect(texts.every((text) => text === undefined)).toBe(true);
          }

          threadTitle = "標".repeat(30_000);
          const underHugeTitle = yield* service.readThread(makeScope(), {
            threadId: parentThreadId,
            view: "activity",
            itemId: rows[0]!.sourceItemId,
            maxCharsPerItem: 50_000,
          });
          expect(underHugeTitle.items[0]?.commandOutput?.length).toBeGreaterThan(1_000);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("readThread names where a moved thread continues", () => {
    const movedTo = {
      environmentId: EnvironmentId.make("environment-destination"),
      label: "Destination",
      threadId: ThreadId.make("thread:import:moved"),
    };
    const shell: OrchestrationV2ThreadShell = {
      ...makeShell({ threadId: childThreadId, title: "Moved", status: "completed" }),
      handoff: { state: "departed", handoffId: "handoff:moved", ...movedTo },
    };
    const projection = makeProjection(shell);
    const moved = { ...projection, thread: { ...projection.thread, handoff: shell.handoff } };
    return Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const read = yield* service.readThread(
        { ...makeScope(), thread: undefined },
        { threadId: childThreadId },
      );
      const encoded = yield* encodeThreadRead(read);
      expect(encoded.thread.movedTo).toEqual(movedTo);
    }).pipe(
      Effect.provide(
        layerService({
          getThreadRecords: () => Effect.succeed(moved),
          getProjectThreadRecords: () => Effect.succeed(moved),
          getThreadShell: () => Effect.succeed(shell),
          getTimelinePage: () =>
            Effect.succeed({ items: [], totalItems: 0, hasMore: false, hasEarlier: false }),
          getRunCount: () => Effect.succeed(0),
        }),
      ),
    );
  });

  it.effect("readThread and sendToThread reach threads in other projects", () =>
    Effect.gen(function* () {
      let parentShell: OrchestrationV2ThreadShell | null = null;
      let parentRuns: ReadonlyArray<OrchestrationV2Run> = [
        makeRun({ id: RunId.make("run-parent-live"), ordinal: 1, status: "running" }),
      ];
      const foreignProjectId = ProjectId.make("project-mcp-orchestrator-foreign");
      const foreignThreadId = ThreadId.make("thread-mcp-orchestrator-foreign");
      const parentBaseShell = makeShell({ threadId: parentThreadId, title: "Parent" });
      const foreignShell = (threadId: ThreadId) =>
        makeShell({ threadId, projectId: foreignProjectId, title: "Foreign" });
      const foreignProjection = (threadId: ThreadId) =>
        makeProjection(foreignShell(threadId), {
          runs: [],
          visibleTurnItems: [
            makeAssistantMessageTimelineRow({
              position: 0,
              sourceThreadId: threadId,
              sourceItemId: TurnItemId.make("item-1"),
              messageId: MessageId.make("assistant-1"),
              text: "Foreign thread said hello",
            }),
          ],
        });

      const layer = layerService({
        getThreadRecords: (threadId) => {
          if (threadId === parentThreadId) {
            return Effect.sync(() => makeProjection(parentBaseShell, { runs: parentRuns }));
          }
          if (threadId === foreignThreadId) return Effect.succeed(foreignProjection(threadId));
          return Effect.die(`unexpected thread ${threadId}`);
        },
        getThreadShell: (threadId) =>
          Effect.succeed(
            threadId === foreignThreadId
              ? foreignShell(threadId)
              : threadId === parentThreadId
                ? parentShell
                : null,
          ),
        getTimelinePage: (threadId) =>
          Effect.succeed({
            items: foreignProjection(threadId).visibleTurnItems,
            totalItems: 1,
            hasMore: false,
            hasEarlier: false,
          }),
        getRunCount: (threadId) => Effect.succeed(foreignProjection(threadId).runs.length),
        getProjectThreadRecords: (input) =>
          input.threadId === foreignThreadId && input.projectId === foreignProjectId
            ? Effect.succeed(foreignProjection(input.threadId))
            : Effect.fail(
                new ThreadManagementService.ThreadManagementThreadNotFoundError({
                  projectId: input.projectId,
                  threadId: input.threadId,
                }),
              ),
        sendToThread: (input) => Effect.succeed(makeSendResult(input, RunId.make("run-foreign"))),
      });

      yield* Effect.gen(function* () {
        const schedules = yield* ScheduledTaskService.ScheduledTaskService;
        const { task: foreignTask } = yield* schedules.upsert({
          title: "Foreign schedule",
          prompt: "Check foreign project",
          projectId: foreignProjectId,
          schedule: { type: "interval", everyMs: 3_600_000 },
          enabled: true,
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: parentInstanceId, model: "gpt-5.4" },
          runtimeMode: "approval-required",
          interactionMode: "default",
        });

        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const foreign = yield* service.readThread(makeScope(), { threadId: foreignThreadId });
        expect(foreign.thread.threadId).toBe(foreignThreadId);
        expect(foreign.thread.projectId).toBe(foreignProjectId);
        expect(foreign.items.map((item) => item.text)).toEqual(["Foreign thread said hello"]);

        const sent = yield* service.sendToThread(makeScope(), {
          threadId: foreignThreadId,
          message: "hi",
        });
        expect(sent.threadId).toBe(foreignThreadId);

        parentRuns = [];
        yield* service.readThread(makeScope(), { threadId: foreignThreadId });
        const stale = yield* service
          .sendToThread(makeScope(), { threadId: foreignThreadId, message: "hi again" })
          .pipe(Effect.flip);
        expect(stale.code).toBe("parent_not_active");
        const staleInterrupt = yield* service
          .interruptThread(makeScope(), { threadId: foreignThreadId })
          .pipe(Effect.flip);
        expect(staleInterrupt.code).toBe("parent_not_active");

        const staleSchedule = yield* service
          .scheduleTask(makeScope(), {
            projectId: foreignProjectId,
            prompt: "check in later",
            schedule: { type: "interval", everyMs: 3_600_000 },
          })
          .pipe(Effect.flip);
        expect(staleSchedule.code).toBe("parent_not_active");
        const staleUpdate = yield* service
          .updateScheduledTask(makeScope(), {
            scheduledTaskId: foreignTask.id,
            enabled: false,
          })
          .pipe(Effect.flip);
        expect(staleUpdate.code).toBe("parent_not_active");
        const staleDelete = yield* service
          .deleteScheduledTask(makeScope(), { scheduledTaskId: foreignTask.id })
          .pipe(Effect.flip);
        expect(staleDelete.code).toBe("parent_not_active");

        const backgroundTasks = [
          {
            taskId: "background-subagent",
            kind: "subagent" as const,
            providerInstanceId: parentInstanceId,
          },
        ];
        parentShell = {
          ...liveThreadShell(parentThreadId, { activeRunId: null }),
          pendingBackgroundTasks: backgroundTasks,
        };
        const backgroundSent = yield* service.sendToThread(makeScope(), {
          threadId: foreignThreadId,
          message: "background",
        });
        expect(backgroundSent.threadId).toBe(foreignThreadId);
        const delegate = yield* service
          .delegateTask(makeScope(), { task: "requires a run" })
          .pipe(Effect.flip);
        expect(delegate.code).toBe("parent_not_active");
        const create = yield* service
          .createThreads(makeScope(), { threads: [{ prompt: "requires a run" }] })
          .pipe(Effect.flip);
        expect(create.code).toBe("parent_not_active");
        const secret = yield* service
          .requestSecret(makeScope(), { label: "Secret", reason: "requires a run" })
          .pipe(Effect.flip);
        expect(secret.code).toBe("parent_not_active");

        parentShell = { ...parentShell, providerInstanceId: customCodexInstanceId };
        const switchedScope = {
          ...makeScope(),
          thread: { ...makeScope().thread!, providerInstanceId: customCodexInstanceId },
        };
        const switched = yield* service
          .sendToThread(switchedScope, { threadId: foreignThreadId, message: "wrong owner" })
          .pipe(Effect.flip);
        expect(switched.code).toBe("parent_not_active");
        const mismatched = yield* service
          .sendToThread(makeScope(), { threadId: foreignThreadId, message: "stale provider" })
          .pipe(Effect.flip);
        expect(mismatched.code).toBe("parent_not_active");

        parentShell = liveThreadShell(parentThreadId);
        const restarted = yield* service.sendToThread(makeScope(), {
          threadId: foreignThreadId,
          message: "new run",
        });
        expect(restarted.threadId).toBe(foreignThreadId);

        parentShell = {
          ...parentShell,
          activeRunId: null,
          pendingBackgroundTasks: backgroundTasks,
          archivedAt: now,
        };
        const archived = yield* service
          .sendToThread(makeScope(), { threadId: foreignThreadId, message: "archived" })
          .pipe(Effect.flip);
        expect(archived.code).toBe("parent_not_active");

        parentShell = { ...parentShell, archivedAt: null, pendingBackgroundTasks: [] };
        const stopped = yield* service
          .sendToThread(makeScope(), { threadId: foreignThreadId, message: "after stop" })
          .pipe(Effect.flip);
        expect(stopped.code).toBe("parent_not_active");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "requestSecret writes pasted values to real files and enforces fields card delivery policy",
    () =>
      Effect.gen(function* () {
        const dispatched: Array<OrchestrationV2ServerCommand> = [];
        const shell = makeShell({ threadId: parentThreadId, title: "Parent" });
        const projection = () => {
          const card = dispatched.find((command) => command.type === "secret_request.record");
          return makeProjection(shell, {
            runs: [makeRun({ id: activeRunId, ordinal: 1, status: "running", rootNodeId: taskId })],
            turnItems:
              card === undefined
                ? []
                : [
                    makeSecretRequestItem({
                      id: card.turnItemId,
                      threadId: parentThreadId,
                      runId: activeRunId,
                      secretStatus: "declined",
                    }),
                  ],
          });
        };
        const layer = layerService({
          getThreadRecords: (threadId) =>
            threadId === parentThreadId
              ? Effect.sync(projection)
              : Effect.die(`unexpected thread ${threadId}`),
          getThreadShell: (threadId) => Effect.succeed(threadId === parentThreadId ? shell : null),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
              return emptyDispatchResult;
            }),
        });
        const fields = [
          { name: "email", label: "Email", secret: false },
          { name: "password", label: "Password" },
        ];

        yield* Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const pasted = yield* service.requestSecret(makeScope(), {
            label: "Pixel PIN",
            reason: "Unlocks the test phone.",
            value: "482916",
            clientRequestId: "pin-1",
          });
          expect(pasted).toMatchObject({ status: "saved", note: SECRET_FILE_NOTE });
          expect("file" in pasted && typeof pasted.file === "string").toBe(true);
          expect(JSON.stringify(pasted)).not.toContain("482916");
          if ("file" in pasted && pasted.file !== undefined) {
            expect(yield* fileSystem.readFileString(pasted.file)).toBe("482916");
          }
          expect(dispatched).toEqual([]);

          const asRef = yield* service
            .requestSecret(makeScope(), {
              label: "Pixel PIN",
              reason: "Unlocks the test phone.",
              value: "482916",
              delivery: "secretRef",
            })
            .pipe(Effect.flip);
          expect(asRef.code).toBe("invalid_request");
          expect(asRef.message).not.toContain("482916");

          for (const conflicting of [{ delivery: "secretRef" as const }, { value: "pw" }]) {
            const refused = yield* service
              .requestSecret(makeScope(), {
                label: "Staging login",
                reason: "Signs in the QA account.",
                fields,
                ...conflicting,
              })
              .pipe(Effect.flip);
            expect(refused.code).toBe("invalid_request");
          }
          expect(dispatched).toEqual([]);

          yield* service.requestSecret(makeScope(), {
            label: "Staging login",
            reason: "Signs in the QA account.",
            fields,
          });
          expect(dispatched[0]).toMatchObject({
            type: "secret_request.record",
            secretStatus: "pending",
            delivery: "file",
            fields,
          });
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "requestSecret returns the unsaved note for a declined, cancelled or timed-out card",
    () =>
      Effect.gen(function* () {
        const outcomes = ["declined", "cancelled", "pending", "declined, then steered"] as const;
        const results = yield* Effect.forEach(outcomes, (outcome) => {
          const dispatched: Array<OrchestrationV2ServerCommand> = [];
          const shell = makeShell({ threadId: parentThreadId, title: "Parent" });
          const thenSteered = outcome === "declined, then steered";
          let answered = !thenSteered;
          const projection = () => {
            const card = dispatched.find((command) => command.type === "secret_request.record");
            return makeProjection(shell, {
              runs: [
                makeRun({ id: activeRunId, ordinal: 1, status: "running", rootNodeId: taskId }),
              ],
              turnItems:
                card === undefined
                  ? []
                  : [
                      makeSecretRequestItem({
                        id: card.turnItemId,
                        threadId: parentThreadId,
                        runId: activeRunId,
                        secretStatus: !answered ? "pending" : thenSteered ? "declined" : outcome,
                      }),
                    ],
            });
          };
          let steerWaits = 0;
          const layer = layerService({
            getThreadRecords: () => Effect.sync(projection),
            getThreadShell: () => Effect.succeed(shell),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                return emptyDispatchResult;
              }),
            // The user answers the card, then sends a message before its next read.
            awaitUserSteer: () =>
              thenSteered
                ? Effect.sleep("100 millis").pipe(
                    Effect.tap(() => Effect.sync(() => (answered = true))),
                  )
                : Effect.never,
            awaitActiveSteerDelivery: () =>
              Effect.sync(() => {
                steerWaits += 1;
              }).pipe(Effect.andThen(Effect.never)),
          });
          return Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const request = yield* service
              .requestSecret(makeScope(), {
                label: "Staging password",
                reason: "Signs in the QA account.",
                delivery: "file",
                timeoutMs: 1_000,
              })
              .pipe(Effect.forkChild({ startImmediately: true }));
            yield* TestClock.adjust("2 seconds");
            const result = yield* Fiber.join(request);
            return {
              result,
              recorded: dispatched
                .filter((command) => command.type === "secret_request.record")
                .map((command) => command.secretStatus),
              steerWaits,
            };
          }).pipe(Effect.provide(layer));
        });

        expect(results).toEqual([
          {
            result: { status: "declined", note: SECRET_REQUEST_UNSAVED_NOTE.declined },
            recorded: ["pending"],
            steerWaits: 0,
          },
          {
            result: { status: "cancelled", note: SECRET_REQUEST_UNSAVED_NOTE.cancelled },
            recorded: ["pending"],
            steerWaits: 1,
          },
          {
            result: { status: "timed_out", note: SECRET_REQUEST_UNSAVED_NOTE.timed_out },
            recorded: ["pending", "cancelled"],
            steerWaits: 0,
          },
          // The steer tries to close the card, which keeps the answer it already has.
          {
            result: { status: "declined", note: SECRET_REQUEST_UNSAVED_NOTE.declined },
            recorded: ["pending", "cancelled"],
            steerWaits: 0,
          },
        ]);
      }),
  );

  it.effect("requestSecret cancels its card when a steering restart supersedes the request", () =>
    Effect.gen(function* () {
      const originalRoot = NodeId.make("node-mcp-secret-root-original");
      const steeredRoot = NodeId.make("node-mcp-secret-root-steered");
      const dispatched: Array<OrchestrationV2ServerCommand> = [];
      let steered = false;
      const shell = makeShell({ threadId: parentThreadId, title: "Parent" });
      const projection = () => {
        const card = dispatched.find(
          (
            command,
          ): command is Extract<
            OrchestrationV2ServerCommand,
            { readonly type: "secret_request.record" }
          > => command.type === "secret_request.record" && command.secretStatus === "pending",
        );
        return makeProjection(shell, {
          runs: [
            makeRun({
              id: activeRunId,
              ordinal: 1,
              status: "running",
              rootNodeId: steered ? steeredRoot : originalRoot,
              activeAttemptId: RunAttemptId.make("attempt-mcp-secret-original"),
            }),
          ],
          turnItems:
            card === undefined
              ? []
              : [
                  makeSecretRequestItem({
                    id: card.turnItemId,
                    threadId: parentThreadId,
                    runId: activeRunId,
                    secretStatus: "pending",
                  }),
                ],
        });
      };
      const layer = layerService({
        getThreadRecords: () => Effect.sync(projection),
        getThreadShell: () => Effect.succeed(shell),
        dispatch: (command) =>
          Effect.sync(() => {
            dispatched.push(command);
            // The user steers right after the card opens, replacing the run's root.
            if (command.type === "secret_request.record" && command.secretStatus === "pending") {
              steered = true;
            }
            return emptyDispatchResult;
          }),
      });

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.requestSecret(makeScope(), {
          label: "Booking details",
          reason: "To check the passenger in.",
          timeoutMs: 60_000,
        });
        // The wait ended the moment its attempt was superseded instead of blocking
        // the agent's turn until the timeout, and the card closed with it.
        expect(result).toEqual({
          status: "cancelled",
          note: SECRET_REQUEST_UNSAVED_NOTE.cancelled,
        });
        const records = dispatched.filter((command) => command.type === "secret_request.record");
        expect(records.map((command) => command.secretStatus)).toEqual(["pending", "cancelled"]);
        expect(records.every((command) => command.nodeId === originalRoot)).toBe(true);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("requestSecret waits for its card without reading the thread's finished runs", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-mcp-secret-wait");
      const scope = { ...makeScope(), thread: { ...makeScope().thread!, threadId } };
      const run = {
        ...makeRun({ id: RunId.make("run-mcp-secret-wait"), ordinal: 1, status: "running" }),
        threadId,
        rootNodeId: taskId,
      };
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      yield* store.apply({
        id: EventId.make("event-mcp-secret-wait-thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: idleThreadProjection(makeShell({ threadId, title: "Parent" })).thread,
      });
      yield* store.apply({
        id: EventId.make("event-mcp-secret-wait-run"),
        type: "run.created",
        threadId,
        occurredAt: now,
        payload: run,
      });
      // A finished run that can't be decoded, so reading it fails the wait.
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('run-mcp-secret-old', ${threadId}, 0, 'codex', 'completed', '1969-01-01', '{}')`;

      const threads = yield* ThreadManagementService.ThreadManagementService;
      const cards = yield* Queue.unbounded<SecretRequestRecord>();
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const ask = (clientRequestId: string) =>
          service
            .requestSecret(scope, { label: "Secret", reason: "Test", clientRequestId })
            .pipe(Effect.forkChild({ startImmediately: true }));

        const answered = yield* ask("answered");
        const card = yield* Queue.take(cards);
        yield* threads.dispatch({
          ...card,
          commandId: CommandId.make("command-mcp-secret-wait-decline"),
          secretStatus: "declined",
        });
        yield* TestClock.adjust("500 millis");
        expect(yield* Fiber.join(answered)).toMatchObject({ status: "declined" });

        const stopped = yield* ask("stopped");
        yield* Queue.take(cards);
        yield* store.apply({
          id: EventId.make("event-mcp-secret-wait-run-done"),
          type: "run.updated",
          threadId,
          occurredAt: now,
          payload: { ...run, status: "completed", completedAt: now },
        });
        yield* TestClock.adjust("500 millis");
        expect(yield* Fiber.join(stopped)).toMatchObject({ status: "cancelled" });
      }).pipe(
        Effect.provide(
          layerService({
            dispatch: (command) =>
              threads
                .dispatch(command)
                .pipe(
                  Effect.tap(() =>
                    command.type === "secret_request.record" && command.secretStatus === "pending"
                      ? Queue.offer(cards, command)
                      : Effect.void,
                  ),
                ),
          }),
        ),
      );
    }),
  );

  // regression: #41797 Antigravity's MCP client abandons any tool call after 180 s
  it.effect(
    "requestSecret keeps its card open across calls the agent's MCP client cuts short",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-mcp-secret-rejoin");
        const scope = { ...makeScope(), thread: { ...makeScope().thread!, threadId } };
        const run = {
          ...makeRun({ id: RunId.make("run-mcp-secret-rejoin"), ordinal: 1, status: "running" }),
          threadId,
          rootNodeId: taskId,
        };
        const store = yield* ProjectionStore.ProjectionStoreV2;
        yield* store.apply({
          id: EventId.make("event-mcp-secret-rejoin-thread"),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: idleThreadProjection(makeShell({ threadId, title: "Parent" })).thread,
        });
        yield* store.apply({
          id: EventId.make("event-mcp-secret-rejoin-run"),
          type: "run.created",
          threadId,
          occurredAt: now,
          payload: run,
        });
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const secrets = yield* SecretRequests.SecretRequests;
        const fileSystem = yield* FileSystem.FileSystem;
        const cards = yield* Queue.unbounded<SecretRequestRecord>();
        const cardStatus = (turnItemId: TurnItemId) =>
          threads
            .getThreadRecords(threadId, ["turnItems"], {
              turnItemTypes: ["secret_request"],
              messageRoles: [],
            })
            .pipe(
              Effect.map((records) => {
                const item = records.turnItems.find((candidate) => candidate.id === turnItemId);
                return item?.type === "secret_request" ? item.secretStatus : undefined;
              }),
            );
        const layer = layerService({
          dispatch: (command) =>
            threads
              .dispatch(command)
              .pipe(
                Effect.tap(() =>
                  command.type === "secret_request.record" && command.secretStatus === "pending"
                    ? Queue.offer(cards, command)
                    : Effect.void,
                ),
              ),
        }).pipe(
          Layer.provide(
            ProviderAdapterRegistry.layerSingle({
              instanceId: parentInstanceId,
              driver: ProviderDriverKind.make("antigravity"),
              getCapabilities: () => Effect.succeed(AntigravityProviderCapabilities),
              planSelectionTransition: () =>
                Effect.succeed({ type: "apply_on_next_turn" as const }),
              openSession: () => Effect.die("No provider process needed in this test."),
            }),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const ask = (
            clientRequestId: string,
            options: { readonly delivery?: "file"; readonly timeoutMs?: number } = {},
          ) =>
            service
              .requestSecret(scope, {
                label: "Secret",
                reason: "Test",
                clientRequestId,
                ...options,
              })
              .pipe(Effect.forkChild({ startImmediately: true }));
          const askUntilCutShort = Effect.fn(function* (
            clientRequestId: string,
            options?: { readonly delivery?: "file"; readonly timeoutMs?: number },
          ) {
            const call = yield* ask(clientRequestId, options);
            const card = yield* Queue.take(cards);
            yield* TestClock.adjust("150 seconds");
            expect(yield* Fiber.join(call)).toEqual({
              status: "waiting",
              clientRequestId,
              note: SECRET_REQUEST_WAITING_NOTE,
            });
            expect(yield* cardStatus(card.turnItemId)).toBe("pending");
            return card.turnItemId;
          });

          // Answered after 180 s: the joined call keeps the card's file delivery without repeating it.
          const saved = yield* askUntilCutShort("saved", { delivery: "file" });
          const rejoined = yield* ask("saved");
          yield* TestClock.adjust("45 seconds");
          yield* secrets.answer({
            threadId,
            turnItemId: saved,
            answer: { type: "save", secret: "throwaway-value" },
          });
          yield* TestClock.adjust("500 millis");
          const result = yield* Fiber.join(rejoined);
          expect(result.status).toBe("saved");
          expect(
            "file" in result && result.file !== undefined
              ? yield* fileSystem.readFileString(result.file)
              : undefined,
          ).toBe("throwaway-value");

          // The first call's deadline holds, also when it passes between two calls.
          const expired = yield* askUntilCutShort("expired", { timeoutMs: 152_000 });
          yield* TestClock.adjust("2 seconds");
          expect(yield* cardStatus(expired)).toBe("cancelled");
          const late = yield* ask("expired", { timeoutMs: 600_000 });
          yield* Queue.take(cards); // It records its pending card again, which changes nothing.
          yield* TestClock.adjust("500 millis");
          expect(yield* Fiber.join(late)).toMatchObject({ status: "timed_out" });

          // An aborted call closes the card, even one another call opened.
          const aborted = yield* askUntilCutShort("aborted");
          yield* Fiber.interrupt(yield* ask("aborted"));
          expect(yield* cardStatus(aborted)).toBe("cancelled");

          // So does the run ending while no call waits.
          const abandoned = yield* askUntilCutShort("abandoned");
          yield* store.apply({
            id: EventId.make("event-mcp-secret-rejoin-run-done"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: { ...run, status: "completed", completedAt: now },
          });
          yield* TestClock.adjust("500 millis");
          expect(yield* cardStatus(abandoned)).toBe("cancelled");
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("provider-run subagents are read-only to sends; delegate_task children are not", () =>
    Effect.gen(function* () {
      const otherParentId = ThreadId.make("thread-mcp-other-parent");
      const ownNativeId = ThreadId.make("thread-mcp-own-native");
      const otherNativeId = ThreadId.make("thread-mcp-other-native");
      const delegatedChildId = ThreadId.make("thread-mcp-delegated-child");
      const makeEntry = (
        threadId: ThreadId,
        parent?: ThreadId,
        creationSource: OrchestrationV2ThreadShell["creationSource"] = "web",
      ): OrchestrationV2ThreadShell =>
        makeShell({
          threadId,
          title: threadId,
          creationSource,
          status: "completed",
          activeRunId: null,
          lineage: {
            parentThreadId: parent ?? null,
            relationshipToParent: parent === undefined ? null : "subagent",
            rootThreadId: parent ?? threadId,
          },
        });
      const threads = new Map<ThreadId, OrchestrationV2ThreadShell>(
        [
          makeEntry(parentThreadId),
          makeEntry(otherParentId),
          makeEntry(ownNativeId, parentThreadId, "provider"),
          makeEntry(otherNativeId, otherParentId, "provider"),
          makeEntry(delegatedChildId, parentThreadId, "mcp"),
        ].map((entry) => [entry.id, entry]),
      );
      const projection = (threadId: ThreadId) =>
        makeProjection(threads.get(threadId)!, {
          runs: [
            makeRun({
              id: activeRunId,
              threadId,
              ordinal: 1,
              status: threadId === parentThreadId ? "running" : "completed",
            }),
          ],
        });
      const sends: Array<ThreadId> = [];

      const layer = layerService({
        getThreadRecords: (threadId) => Effect.succeed(projection(threadId)),
        getProjectThreadRecords: (input) => Effect.succeed(projection(input.threadId)),
        getThreadShell: (threadId) => Effect.succeed(threads.get(threadId) ?? null),
        getTimelinePage: () =>
          Effect.succeed({ items: [], totalItems: 0, hasMore: false, hasEarlier: false }),
        getRunCount: () => Effect.succeed(1),
        listActiveThreadPage: () =>
          Effect.succeed({ threads: [...threads.values()], total: threads.size }),
        readShellSnapshot: () =>
          Effect.succeed(Effect.succeed(makeShellSnapshot([...threads.values()]))),
        sendToThread: (input) => {
          sends.push(input.threadId);
          return Effect.succeed(makeSendResult(input, RunId.make("run-follow-up")));
        },
      });

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const listed = yield* service.listThreads(makeScope(), {});
        expect(listed.threads.map((item) => [item.threadId, item.readOnly])).toEqual([
          [parentThreadId, undefined],
          [otherParentId, undefined],
          [ownNativeId, true],
          [otherNativeId, true],
          [delegatedChildId, undefined],
        ]);
        expect(
          (yield* service.readThread(makeScope(), { threadId: otherNativeId })).thread.readOnly,
        ).toBe(true);
        expect(
          (yield* service.readThread(makeScope(), { threadId: delegatedChildId })).thread.readOnly,
        ).toBeUndefined();

        const own = yield* service
          .sendToThread(makeScope(), { threadId: ownNativeId, message: "also check X" })
          .pipe(Effect.flip);
        expect(own.code).toBe("thread_not_sendable");
        expect(own.message).toContain("your own subagent");
        const other = yield* service
          .sendToThread(makeScope(), { threadId: otherNativeId, message: "also check X" })
          .pipe(Effect.flip);
        expect(other.code).toBe("thread_not_sendable");
        expect(other.message).toContain(`message its parent thread ${otherParentId}`);

        yield* service.sendToThread(makeScope(), {
          threadId: delegatedChildId,
          message: "follow-up",
        });
        expect(sends).toEqual([delegatedChildId]);
      }).pipe(Effect.provide(layer));
    }),
  );
});
