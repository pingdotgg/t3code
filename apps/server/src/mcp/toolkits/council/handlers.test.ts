import { expect, it } from "@effect/vitest";
import {
  CouncilMessageId,
  CouncilParticipantId,
  CouncilSessionId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type CouncilAskInput,
  type CouncilBackforthInput,
  type CouncilHandoffInput,
  type CouncilLoopStartInput,
  type CouncilParticipant,
  type CouncilSession,
  type CouncilSessionSnapshot,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as CouncilAskService from "../../../council/CouncilAskService.ts";
import * as CouncilBackforthService from "../../../council/CouncilBackforthService.ts";
import * as CouncilHandoffService from "../../../council/CouncilHandoffService.ts";
import * as CouncilLoopService from "../../../council/CouncilLoopService.ts";
import * as CouncilStore from "../../../council/CouncilStore.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";

const environmentId = EnvironmentId.make("mcp-council-env");
const projectId = ProjectId.make("mcp-council-project");
const otherProjectId = ProjectId.make("mcp-council-other-project");
const threadId = ThreadId.make("mcp-council-thread");
const planThreadId = ThreadId.make("mcp-council-plan-thread");
const runId = RunId.make("mcp-council-run");
const planRunId = RunId.make("mcp-council-plan-run");
const now = "2026-12-19T00:00:00.000Z";

const fakeSession = (mode: "ask" | "backforth" | "handoff" | "loop"): CouncilSession => ({
  sessionId: CouncilSessionId.make(`csess-${mode}`),
  projectId,
  hostThreadId: threadId,
  mode,
  status: mode === "handoff" || mode === "loop" ? "waiting_approval" : "completed",
  title: `${mode} session`,
  revision: 3,
  idempotencyKey: null,
  failureReason: null,
  createdAt: now,
  updatedAt: now,
});

const fakeParticipant = (
  sessionId: CouncilSessionId,
  role: "host" | "reviewer",
  modelId: string | null,
): CouncilParticipant => ({
  participantId: CouncilParticipantId.make(`${sessionId}:${role}`),
  sessionId,
  role,
  providerInstanceId: modelId === null ? null : ProviderInstanceId.make("claudeAgent"),
  modelId,
  threadId: role === "host" ? threadId : ThreadId.make(`council-${role}-thread`),
  status: role === "host" ? "ready" : "completed",
  createdAt: now,
  updatedAt: now,
});

const fakeSnapshot = (mode: "ask" | "backforth" | "handoff" | "loop"): CouncilSessionSnapshot => {
  const session = fakeSession(mode);
  const host = fakeParticipant(session.sessionId, "host", null);
  const reviewer = fakeParticipant(session.sessionId, "reviewer", "claude-haiku-4-5");
  return {
    session,
    participants: [host, reviewer],
    messages: [
      {
        messageId: CouncilMessageId.make(`${session.sessionId}:msg:0`),
        sessionId: session.sessionId,
        participantId: host.participantId,
        round: 0,
        content: "question",
        metadata: null,
        createdAt: now,
      },
      {
        messageId: CouncilMessageId.make(`${session.sessionId}:msg:1`),
        sessionId: session.sessionId,
        participantId: reviewer.participantId,
        round: 1,
        content: "answer",
        metadata: null,
        createdAt: now,
      },
    ],
    findings: [],
    latestEventSequence: 4,
  };
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-council-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-council-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const threadScope = (
  targetThreadId: ThreadId = threadId,
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability> = ["orchestration"],
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: `ns:${targetThreadId}`,
  thread: {
    threadId: targetThreadId,
    providerSessionId: `session:${targetThreadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(capabilities),
});

const clientScope = (
  access: McpInvocationContext.McpClientCaller["access"],
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: "client:council",
  thread: undefined,
  client: { sessionId: "client-1", label: "External", access },
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
});

const declaredFailure = (result: McpSchema.CallToolResult) => {
  const first = result.content[0];
  return result.isError === true && first?.type === "text" ? JSON.parse(first.text) : undefined;
};

const makeServerLayer = (capture: {
  readonly askInputs: Array<CouncilAskInput>;
  readonly backforthInputs: Array<CouncilBackforthInput>;
  readonly handoffInputs: Array<CouncilHandoffInput>;
  readonly loopInputs: Array<CouncilLoopStartInput>;
}) => {
  const base = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-mcp-council-",
    name: "mcp-council",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
  });
  const seed = Layer.effectDiscard(
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const shells: ReadonlyArray<readonly [OrchestrationV2ThreadShell, RunId]> = [
        [
          {
            ...McpToolAccessTestkit.liveThreadShell(threadId, {
              runtimeMode: "approval-required",
              interactionMode: "default",
              activeRunId: runId,
            }),
            projectId,
          },
          runId,
        ],
        [
          {
            ...McpToolAccessTestkit.liveThreadShell(planThreadId, {
              runtimeMode: "approval-required",
              interactionMode: "plan",
              activeRunId: planRunId,
            }),
            projectId,
          },
          planRunId,
        ],
      ];
      const events: Array<OrchestrationV2DomainEvent> = shells.flatMap(
        ([shell, activeRun], idx) => [
          {
            id: EventId.make(`seed:council:thread:${idx}`),
            type: "thread.created" as const,
            threadId: shell.id,
            occurredAt: DateTime.makeUnsafe(0),
            payload: McpToolAccessTestkit.idleThreadProjection(shell).thread,
          },
          {
            id: EventId.make(`seed:council:run:${idx}`),
            type: "run.created" as const,
            threadId: shell.id,
            runId: activeRun,
            occurredAt: DateTime.makeUnsafe(0),
            payload: {
              id: activeRun,
              threadId: shell.id,
              ordinal: 1,
              providerInstanceId: shell.providerInstanceId,
              modelSelection: shell.modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make(`msg:council:${idx}`),
              rootNodeId: null,
              activeAttemptId: null,
              status: "running" as const,
              requestedAt: DateTime.makeUnsafe(0),
              startedAt: null,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ],
      );
      yield* eventSink.write({ events });
    }),
  ).pipe(Layer.provideMerge(base));

  const layerStore = CouncilStore.layer.pipe(Layer.provideMerge(seed));

  const layerCouncilServices = Layer.mergeAll(
    layerStore,
    Layer.succeed(
      CouncilAskService.CouncilAskService,
      CouncilAskService.CouncilAskService.of({
        ask: (input) =>
          Effect.sync(() => {
            capture.askInputs.push(input);
            const snapshot = fakeSnapshot("ask");
            return {
              session: snapshot.session,
              reviewer: snapshot.participants[1]!,
              reply: "independent review reply",
              snapshot,
            };
          }),
      }),
    ),
    Layer.succeed(
      CouncilBackforthService.CouncilBackforthService,
      CouncilBackforthService.CouncilBackforthService.of({
        run: (input) =>
          Effect.sync(() => {
            capture.backforthInputs.push(input);
            const snapshot = fakeSnapshot("backforth");
            return {
              session: snapshot.session,
              participants: snapshot.participants,
              roundsCompleted: 2,
              snapshot,
            };
          }),
      }),
    ),
    Layer.succeed(
      CouncilHandoffService.CouncilHandoffService,
      CouncilHandoffService.CouncilHandoffService.of({
        run: (input) =>
          Effect.sync(() => {
            capture.handoffInputs.push(input);
            const snapshot = fakeSnapshot("handoff");
            return {
              session: snapshot.session,
              builder: snapshot.participants[1]!,
              worktreePath: "/tmp/wt",
              branch: "feat/ho",
              baseRef: input.baseRef,
              builderReply: "implemented",
              reviewSummary: "ready for review",
              diffSummary: null,
              snapshot,
            };
          }),
        resolve: (input) =>
          Effect.fail(
            new CouncilHandoffService.CouncilHandoffError({
              sessionId: input.sessionId,
              reason: "not_waiting_approval",
            }),
          ),
      }),
    ),
    Layer.succeed(
      CouncilLoopService.CouncilLoopService,
      CouncilLoopService.CouncilLoopService.of({
        start: (input) =>
          Effect.sync(() => {
            capture.loopInputs.push(input);
            const snapshot = fakeSnapshot("loop");
            return {
              session: snapshot.session,
              reviewer: snapshot.participants[1]!,
              plan: "1. Edit file",
              planSha256: "abc123",
              planReview: "Looks solid",
              snapshot,
            };
          }),
        approvePlan: (input) =>
          Effect.fail(
            new CouncilLoopService.CouncilLoopError({
              sessionId: input.sessionId,
              reason: "not_waiting_approval",
            }),
          ),
        resolve: (input) =>
          Effect.fail(
            new CouncilLoopService.CouncilLoopError({
              sessionId: input.sessionId,
              reason: "not_waiting_approval",
            }),
          ),
      }),
    ),
  );

  return McpHttpServer.layerCouncilToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(layerCouncilServices),
  );
};

it.effect(
  "council_ask defaults host context, clamps modes, and rejects unauthorized callers",
  () => {
    const capture: {
      askInputs: Array<CouncilAskInput>;
      backforthInputs: Array<CouncilBackforthInput>;
      handoffInputs: Array<CouncilHandoffInput>;
      loopInputs: Array<CouncilLoopStartInput>;
    } = { askInputs: [], backforthInputs: [], handoffInputs: [], loopInputs: [] };
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const store = yield* CouncilStore.CouncilStore;
      const call = (
        name: string,
        args: Record<string, unknown>,
        scope: McpInvocationContext.McpInvocationScope,
      ) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          );

      const ok = yield* call(
        "council_ask",
        {
          title: "Second opinion",
          question: "Check edge cases",
          reviewerModel: { instanceId: "claudeAgent", model: "claude-haiku-4-5" },
        },
        threadScope(),
      );
      expect(ok.isError).toBe(false);
      expect(ok.structuredContent).toMatchObject({ reply: "independent review reply" });
      expect(capture.askInputs[0]).toMatchObject({
        projectId,
        hostThreadId: threadId,
        runtimeMode: "approval-required",
        interactionMode: "default",
        reviewerModelSelection: { instanceId: "claudeAgent", model: "claude-haiku-4-5" },
      });

      const fromPlan = yield* call(
        "council_ask",
        {
          title: "Plan check",
          question: "Review plan",
          reviewerModel: { instanceId: "claudeAgent", model: "claude-haiku-4-5" },
        },
        threadScope(planThreadId),
      );
      expect(fromPlan.isError).toBe(false);
      expect(capture.askInputs[1]).toMatchObject({
        hostThreadId: planThreadId,
        runtimeMode: "approval-required",
        interactionMode: "plan",
      });

      const escalated = yield* call(
        "council_ask",
        {
          title: "Escalate",
          question: "Try full access",
          reviewerModel: { instanceId: "claudeAgent", model: "claude-haiku-4-5" },
          runtimeMode: "full-access",
        },
        threadScope(),
      );
      expect(declaredFailure(escalated)).toMatchObject({ code: "runtime_mode_escalation_denied" });

      const mismatched = yield* call(
        "council_ask",
        {
          title: "Mismatch",
          question: "Wrong project",
          projectId: otherProjectId,
          reviewerModel: { instanceId: "claudeAgent", model: "claude-haiku-4-5" },
        },
        threadScope(),
      );
      expect(declaredFailure(mismatched)).toMatchObject({ code: "invalid_request" });

      const readOnly = yield* call(
        "council_ask",
        {
          title: "Blocked",
          question: "Should fail",
          hostThreadId: threadId,
          reviewerModel: { instanceId: "claudeAgent", model: "claude-haiku-4-5" },
        },
        clientScope("read-only"),
      );
      expect(declaredFailure(readOnly)).toMatchObject({ code: "capability_denied" });

      const noCap = yield* call(
        "council_ask",
        {
          title: "No cap",
          question: "Should fail",
          reviewerModel: { instanceId: "claudeAgent", model: "claude-haiku-4-5" },
        },
        threadScope(threadId, []),
      );
      expect(declaredFailure(noCap)).toMatchObject({ code: "capability_denied" });

      const debate = yield* call(
        "council_backforth",
        {
          title: "Debate",
          question: "Compare options",
          maxRounds: 2,
          participants: [
            { instanceId: "codex", model: "gpt-6-luna" },
            { instanceId: "claudeAgent", model: "claude-haiku-4-5" },
          ],
        },
        threadScope(),
      );
      expect(debate.isError).toBe(false);
      expect(debate.structuredContent).toMatchObject({ roundsCompleted: 2 });
      expect(capture.backforthInputs[0]?.participants).toHaveLength(2);

      const handoff = yield* call(
        "council_handoff",
        {
          title: "Build fix",
          task: "Add retry guard",
          baseRef: "main",
          builderModel: { instanceId: "codex", model: "gpt-6-luna" },
          hostModel: { instanceId: "claudeAgent", model: "claude-haiku-4-5" },
        },
        threadScope(),
      );
      expect(handoff.isError).toBe(false);
      expect(handoff.structuredContent).toMatchObject({
        session: { status: "waiting_approval", mode: "handoff" },
        baseRef: "main",
      });
      expect(capture.handoffInputs[0]).toMatchObject({
        projectId,
        hostThreadId: threadId,
        runtimeMode: "approval-required",
        interactionMode: "default",
      });

      const handoffEscalated = yield* call(
        "council_handoff",
        {
          title: "Escalate handoff",
          task: "Try full access",
          baseRef: "main",
          builderModel: { instanceId: "codex", model: "gpt-6-luna" },
          runtimeMode: "full-access",
        },
        threadScope(),
      );
      expect(declaredFailure(handoffEscalated)).toMatchObject({
        code: "runtime_mode_escalation_denied",
      });

      const loop = yield* call(
        "council_loop",
        {
          title: "Plan refactor",
          task: "Simplify parser",
          plannerModel: { instanceId: "claudeAgent", model: "claude-haiku-4-5" },
          reviewerModel: { instanceId: "codex", model: "gpt-6-luna" },
        },
        threadScope(planThreadId),
      );
      expect(loop.isError).toBe(false);
      expect(loop.structuredContent).toMatchObject({
        session: { status: "waiting_approval", mode: "loop" },
        planSha256: "abc123",
      });
      expect(capture.loopInputs[0]).toMatchObject({
        projectId,
        hostThreadId: planThreadId,
        runtimeMode: "approval-required",
        interactionMode: "plan",
      });

      const loopReadOnly = yield* call(
        "council_loop",
        {
          title: "Blocked loop",
          task: "Should fail",
          hostThreadId: threadId,
          plannerModel: { instanceId: "claudeAgent", model: "claude-haiku-4-5" },
          reviewerModel: { instanceId: "codex", model: "gpt-6-luna" },
        },
        clientScope("read-only"),
      );
      expect(declaredFailure(loopReadOnly)).toMatchObject({ code: "capability_denied" });

      const storedAsk = yield* store.createSession({
        sessionId: CouncilSessionId.make("csess-real-ask"),
        projectId,
        hostThreadId: threadId,
        mode: "ask",
        title: "Stored ask",
        initialHost: {
          participantId: CouncilParticipantId.make("csess-real-ask:host"),
          threadId,
          status: "ready",
        },
      });
      yield* store.createSession({
        sessionId: CouncilSessionId.make("csess-real-bf"),
        projectId,
        hostThreadId: threadId,
        mode: "backforth",
        title: "Stored debate",
        initialHost: {
          participantId: CouncilParticipantId.make("csess-real-bf:host"),
          threadId,
          status: "ready",
        },
      });

      const fetched = yield* call(
        "council_get_session",
        { sessionId: storedAsk.sessionId },
        threadScope(),
      );
      expect(fetched.isError).toBe(false);
      expect(fetched.structuredContent).toMatchObject({
        session: { sessionId: storedAsk.sessionId },
        latestEventSequence: 2,
      });

      const listed = yield* call("council_list_sessions", { mode: "ask" }, threadScope());
      expect(listed.isError).toBe(false);
      expect(listed.structuredContent).toMatchObject({
        sessions: [{ sessionId: storedAsk.sessionId, mode: "ask" }],
      });

      const externalNoProject = yield* call(
        "council_list_sessions",
        {},
        clientScope("approval-required"),
      );
      expect(declaredFailure(externalNoProject)).toMatchObject({ code: "target_required" });
    }).pipe(Effect.provide(makeServerLayer(capture)));
  },
);
