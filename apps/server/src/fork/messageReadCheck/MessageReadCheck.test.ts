// @effect-diagnostics nodeBuiltinImport:off -- Tests create real temp directories, symlinks, and read-only SQLite fixtures on disk.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationReadScope,
  DEFAULT_SERVER_SETTINGS,
  MESSAGE_READ_CHECK_WS_METHODS,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  WsRpcGroup,
  type AuthEnvironmentScope,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2TurnItem,
  type ServerSettings,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Headers from "effect/http/Headers";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Rpc from "effect/rpc/Rpc";
import { RequestId } from "effect/rpc/RpcMessage";
import * as RpcTest from "effect/rpc/RpcTest";
import * as TestClock from "effect/testing/TestClock";
import type * as Tracer from "effect/Tracer";

import * as RpcAuthorization from "../../auth/RpcAuthorization.ts";
import * as ServerConfig from "../../config.ts";
import {
  RpcInstrumentation,
  rpcInstrumentationLayer,
} from "../../observability/RpcInstrumentation.ts";
import { ProjectionStoreThreadNotFoundError } from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as AntigravityInstallation from "../../provider/AntigravityInstallation.ts";
import { resolveAntigravityInstanceDirectories } from "../../provider/antigravityAuthSupport.ts";
import * as ServerSettingsModule from "../../serverSettings.ts";
import {
  readAndEvaluateTranscriptFile,
  resolveAntigravityTranscriptPath,
  resolveClaudeTranscriptPath,
  resolveCodexTranscriptPath,
} from "./messageReadCheck.fs.ts";
import {
  countExpectedOccurrence,
  evaluateTranscriptLines,
  sanitizeClaudeProjectDir,
  type MessageReadTarget,
} from "./messageReadCheck.logic.ts";
import * as MessageReadCheck from "./MessageReadCheck.ts";

const THREAD_ID = ThreadId.make("thread:read-check");
const PROJECT_ID = ProjectId.make("project:read-check");

const ts = (iso: string) => DateTime.makeUnsafe(iso);
const ms = (iso: string) => Date.parse(iso);

async function withTempDir<A>(fn: (dir: string) => Promise<A>): Promise<A> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-read-check-"));
  try {
    return await fn(dir);
  } finally {
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
}

function withTempDirEffect<A, E, R>(
  fn: (dir: string) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.scoped(
    Effect.acquireRelease(
      Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-read-check-"))),
      (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
    ).pipe(Effect.flatMap(fn)),
  );
}

function makeMessage(
  id: string,
  text: string,
  createdAtIso: string,
  overrides: Partial<OrchestrationV2ConversationMessage> = {},
): OrchestrationV2ConversationMessage {
  const time = ts(createdAtIso);
  return {
    id: MessageId.make(id),
    threadId: THREAD_ID,
    runId: RunId.make("run:1"),
    nodeId: NodeId.make("node:1"),
    role: "user",
    text,
    attachments: [],
    streaming: false,
    createdAt: time,
    updatedAt: time,
    createdBy: "user",
    creationSource: "web",
    ...overrides,
  };
}

function makeRun(
  id: string,
  ordinal: number,
  status: OrchestrationV2Run["status"],
  userMessageId: string,
  overrides: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run {
  const time = ts("2026-12-03T02:58:50.000Z");
  return {
    id: RunId.make(id),
    threadId: THREAD_ID,
    ordinal,
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-sonnet-4-5",
    },
    providerThreadId: ProviderThreadId.make("pt:1"),
    userMessageId: MessageId.make(userMessageId),
    rootNodeId: NodeId.make("node:1"),
    activeAttemptId: RunAttemptId.make("att:1"),
    status,
    requestedAt: time,
    startedAt: time,
    completedAt: status === "completed" ? time : null,
    checkpointId: null,
    contextHandoffId: null,
    ...overrides,
  };
}

function makeProviderThread(
  id: string,
  driver: string,
  providerInstanceId: string,
  nativeId: string | null,
): OrchestrationV2ProviderThread {
  const time = ts("2026-12-03T02:58:50.000Z");
  return {
    id: ProviderThreadId.make(id),
    driver: ProviderDriverKind.make(driver),
    providerInstanceId: ProviderInstanceId.make(providerInstanceId),
    providerSessionId: null,
    appThreadId: THREAD_ID,
    ownerNodeId: null,
    nativeThreadRef:
      nativeId === null
        ? null
        : {
            driver: ProviderDriverKind.make(driver),
            nativeId,
            strength: "strong",
          },
    nativeConversationHeadRef: null,
    status: "active",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [],
    contextUsage: null,
    nativeMetadata: null,
    goal: null,
    createdAt: time,
    updatedAt: time,
  };
}

function makeAttempt(
  id: string,
  runId: string,
  providerThreadId: string,
  providerInstanceId: string,
  nativeThreadId?: string,
): OrchestrationV2RunAttempt {
  const time = ts("2026-12-03T02:58:50.000Z");
  return {
    id: RunAttemptId.make(id),
    ...(nativeThreadId === undefined ? {} : { nativeThreadId }),
    runId: RunId.make(runId),
    attemptOrdinal: 1,
    rootNodeId: NodeId.make("node:1"),
    providerInstanceId: ProviderInstanceId.make(providerInstanceId),
    providerThreadId: ProviderThreadId.make(providerThreadId),
    providerTurnId: null,
    reason: "initial",
    status: "running",
    startedAt: time,
    completedAt: null,
  };
}

function makeSteerItem(
  messageId: string,
  runId: string,
  status: "pending" | "completed" | "cancelled",
  inputIntent: "steer" | "promoted_queued_to_steer" = "steer",
): OrchestrationV2TurnItem {
  const time = ts("2026-12-03T02:58:54.900Z");
  return {
    id: TurnItemId.make(`item:${messageId}`),
    threadId: THREAD_ID,
    runId: RunId.make(runId),
    nodeId: NodeId.make("node:1"),
    providerThreadId: ProviderThreadId.make("pt:1"),
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 2,
    status,
    title: null,
    startedAt: time,
    completedAt: status === "pending" ? null : time,
    updatedAt: time,
    type: "user_message",
    messageId: MessageId.make(messageId),
    inputIntent,
    text: "",
    attachments: [],
    createdBy: "user",
    creationSource: "web",
  };
}

function makeThread(overrides: Partial<OrchestrationV2AppThread> = {}): OrchestrationV2AppThread {
  const time = ts("2026-12-03T02:58:50.000Z");
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Read check test",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-sonnet-4-5",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: ProviderThreadId.make("pt:1"),
    lineage: {
      rootThreadId: THREAD_ID,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdAt: time,
    updatedAt: time,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    createdBy: "user",
    creationSource: "web",
    ...overrides,
  } as OrchestrationV2AppThread;
}

describe("messageReadCheck pure transcript parsers (probe shapes)", () => {
  it("antigravity: unread during step1_after_steer and read at step2_t0", () => {
    const steerId = MessageId.make("msg:agy-steer");
    const target: MessageReadTarget = {
      messageId: steerId,
      text: "STEER_PROBE_AGY: Run step2 now, then say DONE.",
      createdAtMs: ms("2026-12-03T02:59:16.640Z"),
      expectedOccurrence: 1,
    };

    const step1Lines = [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-03T02:59:02Z",
        content: "<USER_REQUEST>\nRun step1 now.\n</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 1,
        source: "SYSTEM_SDK",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-03T02:59:03Z",
        content: "System context",
      }),
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-03T02:59:03Z",
        tool_calls: [{ name: "run_command", args: { CommandLine: "step1.sh" } }],
      }),
    ];

    const step1Eval = evaluateTranscriptLines("antigravity", step1Lines, [target]);
    assert.strictEqual(step1Eval.results.get(steerId), "unread");
    assert.isFalse(step1Eval.hasMatchedUserWithoutToolCall);

    const userInputWithoutToolCall = [
      ...step1Lines,
      JSON.stringify({
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-03T02:59:11Z",
        content: "STEP1_DONE",
      }),
      JSON.stringify({
        step_index: 4,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-03T02:59:16Z",
        content:
          "<USER_REQUEST>\nSTEER_PROBE_AGY: Run step2 now, then say DONE.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>",
      }),
      JSON.stringify({
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-03T02:59:17Z",
        tool_calls: [],
      }),
    ];
    const noToolEval = evaluateTranscriptLines("antigravity", userInputWithoutToolCall, [target]);
    assert.strictEqual(noToolEval.results.get(steerId), "unread");
    assert.isTrue(noToolEval.hasMatchedUserWithoutToolCall);

    const step2Lines = [
      ...userInputWithoutToolCall,
      JSON.stringify({
        step_index: 6,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-03T02:59:18Z",
        tool_calls: [{ name: "run_command", args: { CommandLine: "step2.sh" } }],
      }),
    ];
    const step2Eval = evaluateTranscriptLines("antigravity", step2Lines, [target]);
    assert.strictEqual(step2Eval.results.get(steerId), "read");
    assert.isFalse(step2Eval.hasMatchedUserWithoutToolCall);
  });

  it("claude: ignores queue-operation and tool_result-only users; handles queued_command and flush lag", () => {
    const steerId = MessageId.make("msg:claude-steer");
    const target: MessageReadTarget = {
      messageId: steerId,
      text: "STEER_PROBE_CLAUDE: Run step2 now.",
      createdAtMs: ms("2026-12-03T02:58:54.900Z"),
      expectedOccurrence: 1,
    };

    const step1Lines = [
      JSON.stringify({
        type: "user",
        uuid: "u-1",
        timestamp: "2026-12-03T02:58:51.685Z",
        message: { role: "user", content: "Run step1 now." },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a-1",
        timestamp: "2026-12-03T02:58:53.857Z",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "Bash", input: { command: "step1.sh" } }],
        },
      }),
      JSON.stringify({
        type: "queue-operation",
        operation: "enqueue",
        timestamp: "2026-12-03T02:58:54.916Z",
        content: "STEER_PROBE_CLAUDE: Run step2 now.",
      }),
      JSON.stringify({
        type: "user",
        uuid: "u-tool-result",
        timestamp: "2026-12-03T02:58:55.645Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", content: "STEER_PROBE_CLAUDE: Run step2 now." }],
        },
      }),
      JSON.stringify({
        type: "user",
        isMeta: true,
        uuid: "u-meta",
        timestamp: "2026-12-03T02:58:55.650Z",
        message: { role: "user", content: "STEER_PROBE_CLAUDE: Run step2 now." },
      }),
      JSON.stringify({
        type: "attachment",
        uuid: "att-nonprompt",
        timestamp: "2026-12-03T02:58:55.655Z",
        attachment: {
          type: "queued_command",
          prompt: "STEER_PROBE_CLAUDE: Run step2 now.",
          commandMode: "slash",
        },
      }),
    ];

    const step1Eval = evaluateTranscriptLines("claudeAgent", step1Lines, [target]);
    assert.strictEqual(step1Eval.results.get(steerId), "unread");
    assert.isFalse(step1Eval.hasMatchedUserWithoutToolCall);

    const noHookT0Lines = [
      ...step1Lines,
      JSON.stringify({
        type: "attachment",
        uuid: "att-steer",
        timestamp: "2026-12-03T02:58:54.908Z",
        attachment: {
          type: "queued_command",
          prompt: "Ultrathink: STEER_PROBE_CLAUDE: Run step2 now.",
          source_uuid: "src-1",
          commandMode: "prompt",
        },
      }),
      JSON.stringify({
        type: "api-request",
        timestamp: "2026-12-03T02:58:56.118Z",
      }),
    ];
    const noHookT0Eval = evaluateTranscriptLines("claudeAgent", noHookT0Lines, [target]);
    assert.strictEqual(noHookT0Eval.results.get(steerId), "unread");
    assert.isTrue(noHookT0Eval.hasMatchedUserWithoutToolCall);

    const noHookT150Lines = [
      ...noHookT0Lines,
      JSON.stringify({
        type: "assistant",
        uuid: "a-2",
        timestamp: "2026-12-03T02:58:57.638Z",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "Bash", input: { command: "step2.sh" } }],
        },
      }),
    ];
    const noHookT150Eval = evaluateTranscriptLines("claudeAgent", noHookT150Lines, [target]);
    assert.strictEqual(noHookT150Eval.results.get(steerId), "read");
    assert.isFalse(noHookT150Eval.hasMatchedUserWithoutToolCall);
  });

  it("codex: requires subsequent custom_tool_call or function_call, strips bootstrap preamble, and normalizes skill mentions", () => {
    const steerId = MessageId.make("msg:codex-steer");
    const preambleWordId = MessageId.make("msg:codex-word");
    const skillId = MessageId.make("msg:codex-skill");

    const step1Lines = [
      JSON.stringify({
        timestamp: "2026-12-03T03:01:59.000Z",
        ordinal: 7,
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            {
              type: "input_text",
              text: "# AGENTS.md instructions\n\n<INSTRUCTIONS>\nFollow repository rules.\n</INSTRUCTIONS>",
            },
            {
              type: "input_text",
              text: "<environment_context>\n  <cwd>/workspace</cwd>\n  <shell>bash</shell>\n</environment_context>",
            },
          ],
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-03T03:01:59.200Z",
        ordinal: 12,
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Run step1 now." }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-03T03:02:00.162Z",
        ordinal: 16,
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "exec",
          call_id: "call-1",
          input: "step1.sh",
        },
      }),
      // Codex writes the steered response_item(role=user) BEFORE step1 exits.
      JSON.stringify({
        timestamp: "2026-12-03T03:02:01.067Z",
        ordinal: 20,
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "STEER_BLOCK: Run step2 now." }],
        },
      }),
    ];

    const step1Targets: ReadonlyArray<MessageReadTarget> = [
      {
        messageId: steerId,
        text: "STEER_BLOCK: Run step2 now.",
        createdAtMs: ms("2026-12-03T03:02:01.000Z"),
        expectedOccurrence: 1,
      },
      {
        messageId: preambleWordId,
        text: "Follow repository rules.",
        createdAtMs: ms("2026-12-03T03:02:00.500Z"),
        expectedOccurrence: 1,
      },
    ];
    const step1Eval = evaluateTranscriptLines("codex", step1Lines, step1Targets);
    assert.strictEqual(step1Eval.results.get(steerId), "unread");
    assert.strictEqual(step1Eval.results.get(preambleWordId), "unread");

    const step2CustomToolLines = [
      ...step1Lines,
      JSON.stringify({
        timestamp: "2026-12-03T03:02:06.252Z",
        ordinal: 23,
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "exec",
          call_id: "call-2",
          input: "step2.sh",
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-03T03:02:07.000Z",
        ordinal: 25,
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "$review check the patch" }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-03T03:02:08.000Z",
        ordinal: 26,
        type: "response_item",
        payload: {
          type: "function_call",
          name: "shell",
          arguments: "{}",
        },
      }),
    ];

    const step2Eval = evaluateTranscriptLines("codex", step2CustomToolLines, [
      ...step1Targets,
      {
        messageId: skillId,
        text: "€review check the patch",
        createdAtMs: ms("2026-12-03T03:02:06.900Z"),
        expectedOccurrence: 1,
      },
    ]);
    assert.strictEqual(step2Eval.results.get(steerId), "read");
    assert.strictEqual(step2Eval.results.get(preambleWordId), "unread");
    assert.strictEqual(step2Eval.results.get(skillId), "read");
  });

  it("handles duplicate identical texts within the 2s window using occurrence counting and CRLF normalization", () => {
    const m0 = MessageId.make("msg:0-old");
    const m1 = MessageId.make("msg:1");
    const mCancelled = MessageId.make("msg:1b-cancelled");
    const m2 = MessageId.make("msg:2");

    const history = [
      { id: m0, text: "ok", createdAtMs: ms("2026-12-03T03:00:00.000Z") },
      { id: m1, text: "ok\r\n", createdAtMs: ms("2026-12-03T03:00:10.000Z") },
      {
        id: mCancelled,
        text: "ok",
        createdAtMs: ms("2026-12-03T03:00:10.200Z"),
        excluded: true,
      },
      { id: m2, text: "ok", createdAtMs: ms("2026-12-03T03:00:10.500Z") },
    ];

    const occ1 = countExpectedOccurrence(history[1]!, history);
    const occ2 = countExpectedOccurrence(history[3]!, history);
    assert.strictEqual(occ1, 1);
    assert.strictEqual(occ2, 2);

    const targets: ReadonlyArray<MessageReadTarget> = [
      {
        messageId: m1,
        text: "ok\r\n",
        createdAtMs: history[1]!.createdAtMs,
        expectedOccurrence: occ1,
      },
      {
        messageId: m2,
        text: "ok",
        createdAtMs: history[3]!.createdAtMs,
        expectedOccurrence: occ2,
      },
    ];

    const afterFirstOnly = [
      JSON.stringify({
        type: "user",
        timestamp: "2026-12-03T03:00:00.100Z",
        message: { role: "user", content: "ok" },
      }),
      JSON.stringify({
        type: "user",
        timestamp: "2026-12-03T03:00:10.050Z",
        message: { role: "user", content: "ok" },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-03T03:00:10.300Z",
        message: { role: "assistant", content: [{ type: "tool_use", name: "Bash" }] },
      }),
    ];
    const eval1 = evaluateTranscriptLines("claudeAgent", afterFirstOnly, targets);
    assert.strictEqual(eval1.results.get(m1), "read");
    assert.strictEqual(eval1.results.get(m2), "unread");
    assert.isFalse(eval1.hasMatchedUserWithoutToolCall);

    const afterSecondNoTool = [
      ...afterFirstOnly,
      JSON.stringify({
        type: "attachment",
        timestamp: "2026-12-03T03:00:10.600Z",
        attachment: { type: "queued_command", commandMode: "prompt", prompt: "ok" },
      }),
    ];
    const eval2 = evaluateTranscriptLines("claudeAgent", afterSecondNoTool, targets);
    assert.strictEqual(eval2.results.get(m1), "read");
    assert.strictEqual(eval2.results.get(m2), "unread");
    assert.isTrue(eval2.hasMatchedUserWithoutToolCall);

    const afterSecondTool = [
      ...afterSecondNoTool,
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-03T03:00:11.000Z",
        message: { role: "assistant", content: [{ type: "tool_use", name: "Bash" }] },
      }),
    ];
    const eval3 = evaluateTranscriptLines("claudeAgent", afterSecondTool, targets);
    assert.strictEqual(eval3.results.get(m1), "read");
    assert.strictEqual(eval3.results.get(m2), "read");
  });
});

describe("messageReadCheck filesystem resolvers & progressive tail reader", () => {
  it("antigravity: prefers transcript_full.jsonl, falls back to transcript.jsonl, rejects symlinks", async () => {
    await withTempDir(async (dir) => {
      const root = NodePath.join(dir, ".gemini");
      const nativeId = "11111111-1111-4111-8111-111111111111";
      const logsDir = NodePath.join(
        root,
        "antigravity-cli",
        "brain",
        nativeId,
        ".system_generated",
        "logs",
      );
      await NodeFSP.mkdir(logsDir, { recursive: true });
      const runtimeState = {
        runtime: "cli" as const,
        root,
        appFolder: "antigravity-cli",
        tokenFile: "antigravity-oauth-token",
      };

      const missingSession = await resolveAntigravityTranscriptPath(
        runtimeState,
        "22222222-2222-4222-8222-222222222222",
      );
      assert.deepStrictEqual(missingSession, { kind: "notYetCreated" });

      const compactPath = NodePath.join(logsDir, "transcript.jsonl");
      await NodeFSP.writeFile(compactPath, "{}\n", "utf8");
      const fallback = await resolveAntigravityTranscriptPath(runtimeState, nativeId);
      assert.strictEqual(fallback.kind, "found");
      if (fallback.kind === "found")
        assert.strictEqual(NodePath.basename(fallback.filePath), "transcript.jsonl");

      const fullPath = NodePath.join(logsDir, "transcript_full.jsonl");
      await NodeFSP.writeFile(fullPath, "{}\n", "utf8");
      const preferred = await resolveAntigravityTranscriptPath(runtimeState, nativeId);
      assert.strictEqual(preferred.kind, "found");
      if (preferred.kind === "found") {
        assert.strictEqual(NodePath.basename(preferred.filePath), "transcript_full.jsonl");
      }

      // Symlinked transcript_full.jsonl must be rejected as unreadable, never followed.
      await NodeFSP.rm(fullPath);
      await NodeFSP.symlink(compactPath, fullPath);
      const symlinkResult = await resolveAntigravityTranscriptPath(runtimeState, nativeId);
      assert.deepStrictEqual(symlinkResult, { kind: "unreadable" });

      const missingProfile = await resolveAntigravityTranscriptPath(
        { ...runtimeState, root: NodePath.join(dir, "missing-root") },
        nativeId,
      );
      assert.deepStrictEqual(missingProfile, { kind: "unreadable" });
    });
  });

  it("claude: resolves sanitized cwd direct path, falls back to projects/* scan, and rejects symlinks", async () => {
    await withTempDir(async (dir) => {
      const claudeHome = NodePath.join(dir, ".claude");
      const cwd = NodePath.join(dir, "repo_one.work");
      await NodeFSP.mkdir(cwd, { recursive: true });
      const directDir = NodePath.join(claudeHome, "projects", sanitizeClaudeProjectDir(cwd));
      const otherDir = NodePath.join(claudeHome, "projects", "-some-other-cwd");
      await NodeFSP.mkdir(directDir, { recursive: true });
      await NodeFSP.mkdir(otherDir, { recursive: true });

      const directId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const fallbackId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      const symlinkId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
      await NodeFSP.writeFile(NodePath.join(directDir, `${directId}.jsonl`), "{}\n", "utf8");
      await NodeFSP.writeFile(NodePath.join(otherDir, `${fallbackId}.jsonl`), "{}\n", "utf8");
      const outside = NodePath.join(dir, "outside.jsonl");
      await NodeFSP.writeFile(outside, "{}\n", "utf8");
      await NodeFSP.symlink(outside, NodePath.join(directDir, `${symlinkId}.jsonl`));

      const direct = await resolveClaudeTranscriptPath(claudeHome, directId, cwd);
      assert.strictEqual(direct.kind, "found");
      if (direct.kind === "found") assert.isTrue(direct.filePath.endsWith(`${directId}.jsonl`));

      const fallback = await resolveClaudeTranscriptPath(claudeHome, fallbackId, cwd);
      assert.strictEqual(fallback.kind, "found");
      if (fallback.kind === "found")
        assert.isTrue(fallback.filePath.endsWith(`${fallbackId}.jsonl`));

      const symlink = await resolveClaudeTranscriptPath(claudeHome, symlinkId, cwd);
      assert.deepStrictEqual(symlink, { kind: "unreadable" });

      const absent = await resolveClaudeTranscriptPath(
        claudeHome,
        "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        cwd,
      );
      assert.deepStrictEqual(absent, { kind: "notYetCreated" });
    });
  });

  it("codex: resolves state_5.sqlite rollout_path, rejects outside paths, and falls back to sessions/", async () => {
    await withTempDir(async (dir) => {
      const codexHome = NodePath.join(dir, ".codex");
      const dayDir = NodePath.join(codexHome, "sessions", "2026", "12", "03");
      await NodeFSP.mkdir(dayDir, { recursive: true });

      const sqliteId = "019e9036-26d9-7663-8d9a-2ac5d47c0b92";
      const fallbackId = "019e9036-26d9-7663-8d9a-2ac5d47c0b93";
      const escapeId = "019e9036-26d9-7663-8d9a-2ac5d47c0b94";

      const sqliteRollout = NodePath.join(dayDir, `rollout-2026-12-03T03-00-00-${sqliteId}.jsonl`);
      const fallbackRollout = NodePath.join(
        dayDir,
        `rollout-2026-12-03T03-01-00-${fallbackId}.jsonl`,
      );
      const outsideFile = NodePath.join(dir, "outside-codex.jsonl");
      await NodeFSP.writeFile(sqliteRollout, "{}\n", "utf8");
      await NodeFSP.writeFile(fallbackRollout, "{}\n", "utf8");
      await NodeFSP.writeFile(outsideFile, "{}\n", "utf8");

      const db = new NodeSqlite.DatabaseSync(NodePath.join(codexHome, "state_5.sqlite"));
      try {
        db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)");
        db.prepare("INSERT INTO threads (id, rollout_path) VALUES (?, ?)").run(
          sqliteId,
          sqliteRollout,
        );
        db.prepare("INSERT INTO threads (id, rollout_path) VALUES (?, ?)").run(
          escapeId,
          outsideFile,
        );
      } finally {
        db.close();
      }

      const viaSqlite = await resolveCodexTranscriptPath(codexHome, sqliteId);
      assert.strictEqual(viaSqlite.kind, "found");
      if (viaSqlite.kind === "found") assert.strictEqual(viaSqlite.filePath, sqliteRollout);

      const viaFallback = await resolveCodexTranscriptPath(codexHome, fallbackId);
      assert.strictEqual(viaFallback.kind, "found");
      if (viaFallback.kind === "found") assert.strictEqual(viaFallback.filePath, fallbackRollout);

      const escaped = await resolveCodexTranscriptPath(codexHome, escapeId);
      assert.deepStrictEqual(escaped, { kind: "unreadable" });
    });
  });

  it("progressive tail reader expands past small tail windows and streams chunked backward scans", async () => {
    await withTempDir(async (dir) => {
      const transcriptPath = NodePath.join(dir, "large.jsonl");
      const targetId = MessageId.make("msg:large");
      const lines = [
        JSON.stringify({
          type: "user",
          timestamp: "2026-12-03T03:00:00.000Z",
          message: { role: "user", content: "old message" },
        }),
        JSON.stringify({
          type: "user",
          timestamp: "2026-12-03T03:00:10.000Z",
          message: { role: "user", content: "NEEDLE_LARGE_UTF8_测试" },
        }),
        ...Array.from({ length: 20 }, (_, index) =>
          JSON.stringify({
            type: "attachment",
            timestamp: `2026-12-03T03:00:${String(11 + Math.floor(index / 2)).padStart(2, "0")}.000Z`,
            attachment: { type: "noise", padding: "你好".repeat(40) },
          }),
        ),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-03T03:00:25.000Z",
          message: { role: "assistant", content: [{ type: "tool_use", name: "Bash" }] },
        }),
      ];
      await NodeFSP.writeFile(transcriptPath, `${lines.join("\n")}\n`, "utf8");

      const result = await readAndEvaluateTranscriptFile(
        "claudeAgent",
        transcriptPath,
        [
          {
            messageId: targetId,
            text: "NEEDLE_LARGE_UTF8_测试",
            createdAtMs: ms("2026-12-03T03:00:10.000Z"),
            expectedOccurrence: 1,
          },
        ],
        {
          tailWindowsBytes: [256, 512],
          chunkSizeBytes: 384,
          maxScanBytes: 64 * 1024,
        },
      );
      assert.strictEqual(result.kind, "evaluated");
      if (result.kind === "evaluated") {
        assert.strictEqual(result.evaluation.results.get(targetId), "read");
      }
    });
  });
});

describe("MessageReadCheck service & WS RPC wiring", () => {
  const buildServiceLayer = (options: {
    readonly stateDir: string | { readonly prefix: string };
    readonly workspaceRoot: string;
    readonly settings?: Partial<ServerSettings>;
    readonly managedAgy?: boolean;
    readonly readTranscriptFile?: MessageReadCheck.MessageReadCheckLayerOptions["readTranscriptFile"];
    readonly records: {
      readonly thread: OrchestrationV2AppThread;
      readonly runs: ReadonlyArray<OrchestrationV2Run>;
      readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
      readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
      readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
      readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
    } | null;
  }) => {
    const threadMgmt = Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadRecords: ((threadId, fields, filter) => {
        if (options.records === null || threadId !== options.records.thread.id) {
          return Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId }));
        }
        const rec = options.records;
        let filteredMessages = rec.messages;
        if (filter?.messageIds !== undefined) {
          const allowed = new Set(filter.messageIds);
          filteredMessages = filteredMessages.filter((message) => allowed.has(message.id));
        }
        if (filter?.messageRoles !== undefined) {
          const roles = new Set(filter.messageRoles);
          filteredMessages = filteredMessages.filter((message) => roles.has(message.role));
        }
        if (filter?.recentMessageLimit !== undefined) {
          filteredMessages = filteredMessages.slice(-filter.recentMessageLimit);
        }
        let filteredTurnItems = rec.turnItems;
        if (filter?.turnItemTypes !== undefined) {
          const types = new Set(filter.turnItemTypes);
          filteredTurnItems = filteredTurnItems.filter((item) => types.has(item.type));
        }
        if (filter?.turnItemRunIds !== undefined) {
          const runIds = new Set(filter.turnItemRunIds);
          filteredTurnItems = filteredTurnItems.filter(
            (item) => item.runId !== null && runIds.has(item.runId),
          );
        }
        let filteredAttempts = rec.attempts;
        if (filter?.attemptIds !== undefined) {
          const attemptIds = new Set(filter.attemptIds);
          filteredAttempts = filteredAttempts.filter((attempt) => attemptIds.has(attempt.id));
        }
        const result: Record<string, unknown> = { thread: rec.thread };
        for (const field of fields) {
          if (field === "runs") result.runs = rec.runs;
          else if (field === "providerThreads") result.providerThreads = rec.providerThreads;
          else if (field === "messages") result.messages = filteredMessages;
          else if (field === "turnItems") result.turnItems = filteredTurnItems;
          else if (field === "attempts") result.attempts = filteredAttempts;
        }
        return Effect.succeed(result);
      }) as ThreadManagement.ThreadManagementService["Service"]["getThreadRecords"],
    });

    const projectSvc = Layer.mock(ProjectService.ProjectService)({
      getById: (id) =>
        Effect.succeed(
          id === PROJECT_ID
            ? Option.some({
                id: PROJECT_ID,
                title: "Test Project",
                workspaceRoot: options.workspaceRoot,
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-12-03T00:00:00.000Z",
                updatedAt: "2026-12-03T00:00:00.000Z",
                deletedAt: null,
              })
            : Option.none(),
        ),
    });

    const settingsSvc = Layer.mock(ServerSettingsModule.ServerSettingsService)({
      getSettings: Effect.succeed({
        ...DEFAULT_SERVER_SETTINGS,
        ...options.settings,
      }),
    });

    const agyInstall = Layer.mock(AntigravityInstallation.AntigravityInstallation)({
      managedDirectory:
        typeof options.stateDir === "string"
          ? NodePath.join(options.stateDir, "antigravity-managed")
          : "/tmp/antigravity-managed",
      resolve: () =>
        Effect.succeed({
          executablePath: "/usr/bin/agy",
          source: options.managedAgy ? "managed" : "path",
          version: "1.5.22",
          managedVersionDirectory: options.managedAgy ? "/managed/v1" : null,
        }),
    });

    const serverConfig = ServerConfig.layerTest(options.workspaceRoot, options.stateDir).pipe(
      Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
    );

    const checkLayer =
      options.readTranscriptFile === undefined
        ? MessageReadCheck.layer
        : MessageReadCheck.makeLayer({ readTranscriptFile: options.readTranscriptFile });

    return checkLayer.pipe(
      Layer.provideMerge(serverConfig),
      Layer.provide(
        Layer.mergeAll(
          threadMgmt,
          projectSvc,
          settingsSvc,
          agyInstall,
          NodeCrypto.layer,
          NodeServices.layer,
        ),
      ),
    );
  };

  it.effect(
    "handles SQLite fast paths (queued, completed, pending steer, missing, unsupported, booting)",
    () =>
      Effect.gen(function* () {
        const mQueued = makeMessage("msg:queued", "queued text", "2026-12-03T03:00:01.000Z", {
          runId: RunId.make("run:queued"),
        });
        const mDone = makeMessage("msg:done", "done text", "2026-12-03T03:00:00.000Z", {
          runId: RunId.make("run:done"),
        });
        const mPendingSteer = makeMessage(
          "msg:pending-steer",
          "unread steer",
          "2026-12-03T03:00:00.500Z",
          { runId: RunId.make("run:done") },
        );
        const mUnsupported = makeMessage(
          "msg:unsupported",
          "opencode text",
          "2026-12-03T03:00:02.000Z",
          { runId: RunId.make("run:opencode") },
        );
        const mBooting = makeMessage("msg:booting", "booting text", "2026-12-03T03:00:03.000Z", {
          runId: RunId.make("run:booting"),
        });

        const layer = buildServiceLayer({
          stateDir: { prefix: "read-check-fast-" },
          workspaceRoot: "/nonexistent-workspace",
          records: {
            thread: makeThread(),
            runs: [
              makeRun("run:done", 1, "completed", "msg:done", {
                providerThreadId: ProviderThreadId.make("pt:done"),
              }),
              makeRun("run:queued", 2, "queued", "msg:queued", {
                providerThreadId: null,
                activeAttemptId: null,
              }),
              makeRun("run:opencode", 3, "running", "msg:unsupported", {
                providerInstanceId: ProviderInstanceId.make("opencode"),
                providerThreadId: ProviderThreadId.make("pt:opencode"),
                activeAttemptId: null,
              }),
              makeRun("run:booting", 4, "starting", "msg:booting", {
                providerInstanceId: ProviderInstanceId.make("codex"),
                providerThreadId: ProviderThreadId.make("pt:booting"),
                activeAttemptId: null,
              }),
            ],
            attempts: [],
            providerThreads: [
              makeProviderThread("pt:done", "claudeAgent", "claudeAgent", "native-done"),
              makeProviderThread("pt:opencode", "opencode", "opencode", "native-oc"),
              makeProviderThread("pt:booting", "codex", "codex", null),
            ],
            messages: [mQueued, mDone, mPendingSteer, mUnsupported, mBooting],
            turnItems: [makeSteerItem("msg:pending-steer", "run:done", "pending", "steer")],
          },
        });

        const idQueued = MessageId.make("msg:queued");
        const idDone = MessageId.make("msg:done");
        const idPendingSteer = MessageId.make("msg:pending-steer");
        const idUnsupported = MessageId.make("msg:unsupported");
        const idBooting = MessageId.make("msg:booting");
        const idMissing = MessageId.make("msg:missing");

        const service = yield* MessageReadCheck.MessageReadCheck.pipe(Effect.provide(layer));
        const result = yield* service.check({
          threadId: THREAD_ID,
          messageIds: [idQueued, idDone, idPendingSteer, idUnsupported, idBooting, idMissing],
        });

        assert.deepStrictEqual(result.statuses, {
          [idQueued]: "unread",
          [idDone]: "read",
          [idPendingSteer]: "unread",
          [idUnsupported]: "unknown",
          [idBooting]: "unread",
          [idMissing]: "unknown",
        });

        const missingThread = yield* service.check({
          threadId: ThreadId.make("thread:missing"),
          messageIds: [idDone],
        });
        assert.deepStrictEqual(missingThread.statuses, { [idDone]: "unknown" });
      }),
  );

  it.effect(
    "retries Claude transcript tail up to 3x75ms when U is present without T yet, and returns immediately when U is absent",
    () =>
      withTempDirEffect((dir) =>
        Effect.gen(function* () {
          const claudeHome = NodePath.join(dir, ".claude");
          const workspace = NodePath.join(dir, "workspace");
          const nativeId = "96f63957-6575-4d67-9dda-50507d54c65a";
          const projectDir = NodePath.join(
            claudeHome,
            "projects",
            sanitizeClaudeProjectDir(workspace),
          );
          yield* Effect.promise(() => NodeFSP.mkdir(projectDir, { recursive: true }));
          yield* Effect.promise(() => NodeFSP.mkdir(workspace, { recursive: true }));
          const transcriptFile = NodePath.join(projectDir, `${nativeId}.jsonl`);

          const steerId = MessageId.make("msg:steer");
          const baseLines = [
            JSON.stringify({
              type: "user",
              timestamp: "2026-12-03T03:02:28.000Z",
              message: { role: "user", content: "Run step1" },
            }),
            JSON.stringify({
              type: "assistant",
              timestamp: "2026-12-03T03:02:29.217Z",
              message: { role: "assistant", content: [{ type: "tool_use", name: "Bash" }] },
            }),
            JSON.stringify({
              type: "queue-operation",
              operation: "enqueue",
              timestamp: "2026-12-03T03:02:29.362Z",
              content: "STEER_NOHOOK: Run step2 now.",
            }),
          ];
          yield* Effect.promise(() =>
            NodeFSP.writeFile(transcriptFile, `${baseLines.join("\n")}\n`, "utf8"),
          );

          const reads = yield* Queue.unbounded<number>();
          let readCount = 0;
          const layer = buildServiceLayer({
            stateDir: NodePath.join(dir, "state"),
            workspaceRoot: workspace,
            readTranscriptFile: (driver, filePath, targets) =>
              Effect.promise(() => readAndEvaluateTranscriptFile(driver, filePath, targets)).pipe(
                Effect.tap(() => Queue.offer(reads, ++readCount)),
              ),
            settings: {
              providerInstances: {
                [ProviderInstanceId.make("claudeAgent")]: {
                  driver: ProviderDriverKind.make("claudeAgent"),
                  config: { homePath: claudeHome },
                },
              },
            },
            records: {
              thread: makeThread(),
              runs: [
                makeRun("run:active", 1, "running", "msg:start", {
                  providerThreadId: ProviderThreadId.make("pt:claude"),
                  activeAttemptId: RunAttemptId.make("att:claude"),
                }),
                // Promoted queued run is cancelled while active run carries the steer turnItem.
                makeRun("run:promoted-cancelled", 2, "cancelled", "msg:steer", {
                  providerThreadId: null,
                  activeAttemptId: null,
                }),
              ],
              attempts: [
                makeAttempt("att:claude", "run:active", "pt:claude", "claudeAgent", nativeId),
              ],
              providerThreads: [
                makeProviderThread("pt:claude", "claudeAgent", "claudeAgent", nativeId),
              ],
              messages: [
                makeMessage("msg:start", "Run step1", "2026-12-03T03:02:28.000Z", {
                  runId: RunId.make("run:active"),
                }),
                makeMessage(
                  "msg:steer",
                  "STEER_NOHOOK: Run step2 now.",
                  "2026-12-03T03:02:29.350Z",
                  { runId: RunId.make("run:active") },
                ),
              ],
              turnItems: [
                makeSteerItem("msg:steer", "run:active", "completed", "promoted_queued_to_steer"),
              ],
            },
          });

          const service = yield* MessageReadCheck.MessageReadCheck.pipe(Effect.provide(layer));

          // Case 1: U absent (queue-operation only) -> returns unread immediately without retrying.
          const immediate = yield* service.check({ threadId: THREAD_ID, messageIds: [steerId] });
          assert.deepStrictEqual(immediate.statuses, { [steerId]: "unread" });
          assert.strictEqual((yield* Queue.clear(reads)).length, 1);

          // Case 2: U present without T -> retry catches T appended before the first 75ms wake.
          yield* Effect.promise(() =>
            NodeFSP.appendFile(
              transcriptFile,
              `${JSON.stringify({
                type: "attachment",
                timestamp: "2026-12-03T03:02:29.360Z",
                attachment: {
                  type: "queued_command",
                  commandMode: "prompt",
                  prompt: "STEER_NOHOOK: Run step2 now.",
                },
              })}\n${JSON.stringify({
                type: "api-request",
                timestamp: "2026-12-03T03:02:29.828Z",
              })}\n`,
              "utf8",
            ),
          );
          const fiberHit = yield* Effect.forkChild(
            service.check({ threadId: THREAD_ID, messageIds: [steerId] }),
          );
          yield* Queue.take(reads);
          yield* Effect.promise(() =>
            NodeFSP.appendFile(
              transcriptFile,
              `${JSON.stringify({
                type: "assistant",
                timestamp: "2026-12-03T03:02:30.680Z",
                message: { role: "assistant", content: [{ type: "tool_use", name: "Bash" }] },
              })}\n`,
              "utf8",
            ),
          );
          yield* TestClock.adjust("75 millis");
          yield* Queue.take(reads);
          const retriedRead = yield* Fiber.join(fiberHit);
          assert.deepStrictEqual(retriedRead.statuses, { [steerId]: "read" });

          // Case 3: U present and T never arrives -> runs initial read + 3 retries spaced by 75ms.
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              transcriptFile,
              `${[
                ...baseLines,
                JSON.stringify({
                  type: "attachment",
                  timestamp: "2026-12-03T03:02:29.360Z",
                  attachment: {
                    type: "queued_command",
                    commandMode: "prompt",
                    prompt: "STEER_NOHOOK: Run step2 now.",
                  },
                }),
              ].join("\n")}\n`,
              "utf8",
            ),
          );
          const fiberMiss = yield* Effect.forkChild(
            service.check({ threadId: THREAD_ID, messageIds: [steerId] }),
          );
          for (let attempt = 0; attempt < 3; attempt += 1) {
            yield* Queue.take(reads);
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
            yield* TestClock.adjust("75 millis");
          }
          yield* Queue.take(reads);
          const retriedUnread = yield* Fiber.join(fiberMiss);
          assert.deepStrictEqual(retriedUnread.statuses, { [steerId]: "unread" });
        }),
      ),
  );

  it.effect(
    "reads active Antigravity cli and managed profiles, and returns unknown for unreadable profiles",
    () =>
      withTempDirEffect((dir) =>
        Effect.gen(function* () {
          const baseDir = NodePath.join(dir, "state");
          const instanceId = ProviderInstanceId.make("antigravity");
          const nativeId = "71675ca7-d71a-419e-9b3e-b3459a626421";
          const resolvedStateDir = yield* Effect.gen(function* () {
            return (yield* ServerConfig.ServerConfig).stateDir;
          }).pipe(
            Effect.provide(
              ServerConfig.layerTest(dir, baseDir).pipe(
                Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
              ),
            ),
          );
          const dirs = yield* resolveAntigravityInstanceDirectories(
            resolvedStateDir,
            instanceId,
          ).pipe(Effect.provide(Layer.merge(NodeCrypto.layer, NodeServices.layer)));
          const managedLogsDir = NodePath.join(
            dirs.profile,
            "antigravity-acp",
            "brain",
            nativeId,
            ".system_generated",
            "logs",
          );
          const cliLogsDir = NodePath.join(
            dir,
            ".gemini",
            "antigravity-cli",
            "brain",
            nativeId,
            ".system_generated",
            "logs",
          );
          yield* Effect.promise(() => NodeFSP.mkdir(managedLogsDir, { recursive: true }));
          yield* Effect.promise(() => NodeFSP.mkdir(cliLogsDir, { recursive: true }));
          const transcriptBody = `${[
            JSON.stringify({
              step_index: 4,
              source: "USER_EXPLICIT",
              type: "USER_INPUT",
              status: "DONE",
              created_at: "2026-12-03T02:59:16Z",
              content: "<USER_REQUEST>\nAGY_STEER_TEXT\n</USER_REQUEST>",
            }),
            JSON.stringify({
              step_index: 5,
              source: "MODEL",
              type: "PLANNER_RESPONSE",
              status: "DONE",
              created_at: "2026-12-03T02:59:17Z",
              tool_calls: [{ name: "run_command" }],
            }),
          ].join("\n")}\n`;
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(managedLogsDir, "transcript_full.jsonl"),
              transcriptBody,
              "utf8",
            ),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(cliLogsDir, "transcript_full.jsonl"),
              transcriptBody,
              "utf8",
            ),
          );

          const steerId = MessageId.make("msg:agy");
          const records = {
            thread: makeThread({ providerInstanceId: instanceId }),
            runs: [
              makeRun("run:agy", 1, "running", "msg:init", {
                providerInstanceId: instanceId,
                providerThreadId: ProviderThreadId.make("pt:agy"),
                activeAttemptId: RunAttemptId.make("att:agy"),
              }),
            ],
            attempts: [makeAttempt("att:agy", "run:agy", "pt:agy", "antigravity", nativeId)],
            providerThreads: [makeProviderThread("pt:agy", "antigravity", "antigravity", nativeId)],
            messages: [
              makeMessage("msg:agy", "AGY_STEER_TEXT", "2026-12-03T02:59:16.500Z", {
                runId: RunId.make("run:agy"),
              }),
            ],
            turnItems: [makeSteerItem("msg:agy", "run:agy", "completed", "steer")],
          };

          for (const managedAgy of [true, false]) {
            const layer = buildServiceLayer({
              stateDir: baseDir,
              workspaceRoot: dir,
              managedAgy,
              records,
            });
            const result = yield* Effect.gen(function* () {
              const service = yield* MessageReadCheck.MessageReadCheck;
              return yield* service.check({ threadId: THREAD_ID, messageIds: [steerId] });
            }).pipe(
              Effect.provide(layer),
              Effect.provideService(HostProcess.HomeDirectory, dir),
              Effect.provideService(HostProcess.Environment, { HOME: dir }),
            );
            assert.deepStrictEqual(result.statuses, { [steerId]: "read" });
          }

          // Unreadable profile root (missing home/.gemini) returns unknown without throwing.
          const missingHome = NodePath.join(dir, "no-such-home");
          const unreadableLayer = buildServiceLayer({
            stateDir: baseDir,
            workspaceRoot: dir,
            managedAgy: false,
            records,
          });
          const unreadable = yield* Effect.gen(function* () {
            const service = yield* MessageReadCheck.MessageReadCheck;
            return yield* service.check({ threadId: THREAD_ID, messageIds: [steerId] });
          }).pipe(
            Effect.provide(unreadableLayer),
            Effect.provideService(HostProcess.HomeDirectory, missingHome),
            Effect.provideService(HostProcess.Environment, { HOME: missingHome }),
          );
          assert.deepStrictEqual(unreadable.statuses, { [steerId]: "unknown" });
        }),
      ),
  );

  it.effect(
    "reads active Codex rollout via state_5.sqlite and applies projection duplicate occurrence counting",
    () =>
      withTempDirEffect((dir) =>
        Effect.gen(function* () {
          const codexHome = NodePath.join(dir, ".codex");
          const dayDir = NodePath.join(codexHome, "sessions", "2026", "12", "03");
          yield* Effect.promise(() => NodeFSP.mkdir(dayDir, { recursive: true }));

          const nativeId = "01a239d9-f14f-7813-ba86-827b24930148";
          const rolloutPath = NodePath.join(
            dayDir,
            `rollout-2026-12-03T03-01-59-${nativeId}.jsonl`,
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              rolloutPath,
              `${[
                JSON.stringify({
                  timestamp: "2026-12-03T03:02:00.050Z",
                  type: "response_item",
                  payload: {
                    type: "message",
                    role: "user",
                    content: [{ type: "input_text", text: "ok" }],
                  },
                }),
                JSON.stringify({
                  timestamp: "2026-12-03T03:02:00.200Z",
                  type: "response_item",
                  payload: {
                    type: "custom_tool_call",
                    name: "exec",
                    call_id: "call-1",
                    input: "step1.sh",
                  },
                }),
                JSON.stringify({
                  timestamp: "2026-12-03T03:02:00.700Z",
                  type: "response_item",
                  payload: {
                    type: "message",
                    role: "user",
                    content: [{ type: "input_text", text: "ok" }],
                  },
                }),
              ].join("\n")}\n`,
              "utf8",
            ),
          );

          yield* Effect.sync(() => {
            const db = new NodeSqlite.DatabaseSync(NodePath.join(codexHome, "state_5.sqlite"));
            try {
              db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)");
              db.prepare("INSERT INTO threads (id, rollout_path) VALUES (?, ?)").run(
                nativeId,
                rolloutPath,
              );
            } finally {
              db.close();
            }
          });

          const m1 = MessageId.make("msg:dup-1");
          const m2 = MessageId.make("msg:dup-2");
          const codexInstanceId = ProviderInstanceId.make("codex");
          const layer = buildServiceLayer({
            stateDir: NodePath.join(dir, "state"),
            workspaceRoot: dir,
            settings: {
              providerInstances: {
                [codexInstanceId]: {
                  driver: ProviderDriverKind.make("codex"),
                  config: { homePath: codexHome },
                },
              },
            },
            records: {
              thread: makeThread({ providerInstanceId: codexInstanceId }),
              runs: [
                makeRun("run:codex", 1, "running", "msg:dup-1", {
                  providerInstanceId: codexInstanceId,
                  providerThreadId: ProviderThreadId.make("pt:codex"),
                  activeAttemptId: RunAttemptId.make("att:codex"),
                }),
              ],
              attempts: [makeAttempt("att:codex", "run:codex", "pt:codex", "codex", nativeId)],
              providerThreads: [makeProviderThread("pt:codex", "codex", "codex", nativeId)],
              messages: [
                makeMessage("msg:dup-1", "ok", "2026-12-03T03:02:00.000Z", {
                  runId: RunId.make("run:codex"),
                }),
                makeMessage("msg:dup-2", "ok", "2026-12-03T03:02:00.600Z", {
                  runId: RunId.make("run:codex"),
                }),
              ],
              turnItems: [makeSteerItem("msg:dup-2", "run:codex", "completed", "steer")],
            },
          });

          const service = yield* MessageReadCheck.MessageReadCheck.pipe(Effect.provide(layer));
          const beforeSecondTool = yield* service.check({
            threadId: THREAD_ID,
            messageIds: [m1, m2],
          });
          assert.deepStrictEqual(beforeSecondTool.statuses, { [m1]: "read", [m2]: "unread" });

          yield* Effect.promise(() =>
            NodeFSP.appendFile(
              rolloutPath,
              `${JSON.stringify({
                timestamp: "2026-12-03T03:02:01.200Z",
                type: "response_item",
                payload: {
                  type: "custom_tool_call",
                  name: "exec",
                  call_id: "call-2",
                  input: "step2.sh",
                },
              })}\n`,
              "utf8",
            ),
          );

          const afterSecondTool = yield* service.check({
            threadId: THREAD_ID,
            messageIds: [m1, m2],
          });
          assert.deepStrictEqual(afterSecondTool.statuses, { [m1]: "read", [m2]: "read" });
        }),
      ),
  );

  it.effect(
    "enforces AuthOrchestrationReadScope and orchestration instrumentation over WsRpcGroup",
    () =>
      Effect.gen(function* () {
        assert.strictEqual(
          RpcAuthorization.requiredScopeForRpcMethod(MESSAGE_READ_CHECK_WS_METHODS.check),
          AuthOrchestrationReadScope,
        );

        const group = WsRpcGroup.omit(
          ...[...WsRpcGroup.requests.keys()].filter(
            (
              tag,
            ): tag is Exclude<
              keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
              typeof MESSAGE_READ_CHECK_WS_METHODS.check
            > => tag !== MESSAGE_READ_CHECK_WS_METHODS.check,
          ),
        );

        const client = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
          RpcTest.makeClient(group).pipe(
            Effect.provide(
              Layer.mergeAll(
                group.toLayerHandler(MESSAGE_READ_CHECK_WS_METHODS.check, (input) =>
                  Effect.gen(function* () {
                    const service = yield* MessageReadCheck.MessageReadCheck;
                    return yield* service.check(input);
                  }),
                ),
                RpcAuthorization.layer(scopes),
              ),
            ),
          );

        const rpcMsgId = MessageId.make("msg:rpc-1");
        const payload = {
          threadId: THREAD_ID,
          messageIds: [rpcMsgId] as const,
        };

        const unauthorized = yield* client([AuthEnvironmentMaintainScope]);
        expect(
          yield* unauthorized[MESSAGE_READ_CHECK_WS_METHODS.check](payload).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthOrchestrationReadScope });

        // Without MessageReadCheck.layer provided, the default reference answers unknown.
        const reader = yield* client([AuthOrchestrationReadScope]);
        const fallbackResult = yield* reader[MESSAGE_READ_CHECK_WS_METHODS.check](payload);
        assert.deepStrictEqual(fallbackResult.statuses, { [rpcMsgId]: "unknown" });

        // Verify instrumentation maps fork.messageReadCheck.check to aggregate "orchestration".
        let spanName: string | undefined;
        let aggregate: unknown;
        yield* Effect.gen(function* () {
          const middleware = yield* RpcInstrumentation;
          const handler = Effect.gen(function* () {
            const span: Tracer.Span = yield* Effect.currentSpan;
            spanName = span.name;
            aggregate = span.attributes.get("rpc.aggregate");
          }).pipe(Effect.orDie, Effect.asVoid);

          yield* middleware(handler as never, {
            client: new Rpc.ServerClient(0),
            requestId: RequestId(1),
            remoteParentSpan: undefined,
            rpc: Rpc.make(MESSAGE_READ_CHECK_WS_METHODS.check),
            payload,
            headers: Headers.empty,
          });
        }).pipe(Effect.provide(rpcInstrumentationLayer));

        assert.strictEqual(spanName, "ws.rpc.fork.messageReadCheck.check");
        assert.strictEqual(aggregate, "orchestration");
      }),
  );
});
