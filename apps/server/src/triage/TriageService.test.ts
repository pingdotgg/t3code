import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EventId,
  GitCommandError,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  PositiveInt,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { makeTestContextAgentApp } from "@t3tools/provider-context-agent/testing";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as ProjectionStoreV2 from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TriageService from "./TriageService.ts";
import { pickSourceRef } from "./TriageService.ts";

const MAIN = "a1dc856ee61278d0199c36d4bcdef5fdea4d21fe\trefs/heads/main";

it("clones the server's release tag, peeling annotated tags to their commit", () => {
  assert.deepEqual(pickSourceRef(`${MAIN}\n7027b1f\trefs/tags/v0.1.1\n`, "0.1.1"), {
    ref: "v0.1.1",
    commit: "7027b1f",
  });
  assert.deepEqual(
    pickSourceRef(`${MAIN}\n1111111\trefs/tags/v0.1.1\n2222222\trefs/tags/v0.1.1^{}\n`, "0.1.1"),
    { ref: "v0.1.1", commit: "2222222" },
  );
});

const TestLayer = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-triage-service-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const RELEASE_COMMIT = "7027b1f";

/** The service over a stub git that answers each command with `answer`. */
const makeTriage = (
  answer: (command: string) => Effect.Effect<string, GitCommandError> = (command) =>
    Effect.succeed(
      command === "ls-remote"
        ? `${RELEASE_COMMIT}\trefs/tags/v${packageJson.version}\n`
        : command === "rev-parse"
          ? `${RELEASE_COMMIT}\n`
          : "",
    ),
) =>
  Effect.gen(function* () {
    const git = yield* GitVcsDriver.GitVcsDriver;
    const commands: string[] = [];
    const triage = yield* Layer.build(TriageService.layer).pipe(
      Effect.map(Context.get(TriageService.TriageService)),
      Effect.provideService(GitVcsDriver.GitVcsDriver, {
        ...git,
        execute: (input) => {
          const command = input.args[0] ?? "";
          commands.push(command);
          return answer(command).pipe(
            Effect.map((stdout) => ({
              exitCode: ChildProcessSpawner.ExitCode(0),
              stdout,
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            })),
          );
        },
      }),
    );
    return { triage, commands };
  });

const readSessionFiles = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const config = yield* ServerConfig.ServerConfig;
  const sessions = `${config.stateDir}/triage`;
  const [session] = yield* fs.readDirectory(sessions);
  const dir = `${sessions}/${session}`;
  return {
    dir,
    context: yield* fs.readFileString(`${dir}/context.md`),
  };
});

const readContext = Effect.map(readSessionFiles, ({ context }) => context);

it.effect("reuses a finished clone without fetching", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    yield* fs.makeDirectory(`${config.baseDir}/source/${RELEASE_COMMIT}/.git`, {
      recursive: true,
    });
    const { triage, commands } = yield* makeTriage();

    yield* triage.prepare({ client: {} });

    assert.deepEqual(commands, ["ls-remote", "rev-parse"]);
    assert.include(yield* readContext, "The server cloned the source for its own version");
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("still starts triage when the source lookup fails", () =>
  Effect.gen(function* () {
    const { triage } = yield* makeTriage(() =>
      Effect.fail(
        new GitCommandError({
          operation: "TriageService.resolveSourceRef",
          command: "git ls-remote",
          cwd: "/",
          detail: "Could not resolve host: github.com",
        }),
      ),
    );

    const { prompt } = yield* triage.prepare({ client: {} });

    assert.include(prompt, "triage-playbook.md");
    assert.include(yield* readContext, "Could not resolve host: github.com");
  }).pipe(Effect.provide(TestLayer)),
);

it.effect(
  "includes target thread details, context-agent evidence bundle, and developer webhook when triaging a context-agent thread",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig.ServerConfig;
      yield* fs.makeDirectory(`${config.baseDir}/source/${RELEASE_COMMIT}/.git`, {
        recursive: true,
      });

      const threadId = ThreadId.make("thread-1");
      const projectId = ProjectId.make("project-1");
      const providerInstanceId = ProviderInstanceId.make("contextAgent");
      const driver = ProviderDriverKind.make("contextAgent");
      const runId = RunId.make("run-1");
      const rootNodeId = NodeId.make("node-root");
      const at = DateTime.makeUnsafe("2026-12-14T00:00:00.000Z");

      const thread: OrchestrationV2AppThread = {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId,
        title: "Board card stalled",
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "default" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "feature/board-fix",
        worktreePath: "/repo/worktrees/board-fix",
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: threadId,
        },
        forkedFrom: null,
        createdAt: at,
        updatedAt: at,
        archivedAt: null,
        deletedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
      };
      const providerThread: OrchestrationV2ProviderThread = {
        id: ProviderThreadId.make("pt-1"),
        driver,
        providerInstanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: { driver, nativeId: "ca-session-42", strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: PositiveInt.make(1),
        lastRunOrdinal: PositiveInt.make(1),
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        contextUsage: null,
        nativeMetadata: null,
        goal: null,
        createdAt: at,
        updatedAt: at,
      };
      const run: OrchestrationV2Run = {
        id: runId,
        threadId,
        ordinal: PositiveInt.make(1),
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "default" },
        providerThreadId: providerThread.id,
        userMessageId: MessageId.make("msg-1"),
        rootNodeId,
        activeAttemptId: null,
        status: "failed",
        requestedAt: at,
        startedAt: at,
        completedAt: at,
        checkpointId: null,
        contextHandoffId: null,
      };
      const errorItem: OrchestrationV2TurnItem = {
        id: TurnItemId.make("item-err"),
        type: "error",
        threadId,
        runId,
        nodeId: rootNodeId,
        providerThreadId: providerThread.id,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        title: null,
        ordinal: PositiveInt.make(1),
        status: "failed",
        startedAt: at,
        completedAt: at,
        updatedAt: at,
        failure: {
          class: "provider_error",
          code: "engine_failed",
          message: "Kanban loop halted",
          retryable: false,
        },
      };

      const evidenceBundle = {
        version: 3,
        collectedAt: "2026-12-14T02:00:00.000Z",
        limits: { runs: 10, eventsPerRun: 50, textChars: 2000, failureChars: 2000 },
        environment: {
          release: "0.4.1",
          platform: "darwin",
          runtime: "node 22.12.0",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          kanbanConcurrency: 2,
        },
        session: {
          ref: "sesshash",
          title: { text: "Board card stalled", cut: false },
          runCount: 1,
        },
        integrations: {
          status: "available",
          items: [{ kind: "mcp", name: "t3-code", scope: "user", status: "failed", code: "503" }],
          truncated: false,
        },
        loops: {
          status: "available",
          items: [{ loop: "imports.watch", health: "Healthy" }],
          truncated: false,
        },
        boards: {
          status: "available",
          items: [
            {
              ref: "goal-ref",
              status: "failed",
              health: "Defected(LoopError)",
              cards: [
                { card: "card-7", failureStreak: 3, replans: 1, reason: "Verifier timed out" },
              ],
            },
          ],
          truncated: false,
        },
        defects: {
          status: "available",
          items: [
            {
              tag: "KanbanDefect",
              location: "kanban.ts:88",
              count: 3,
              lastAt: "2026-12-14T01:59:00.000Z",
            },
          ],
          truncated: false,
        },
        timeline: {
          status: "available",
          items: [
            {
              seq: 1,
              ref: "run-1",
              status: "failed",
              startedAt: "2026-12-14T01:58:00.000Z",
              finishedAt: "2026-12-14T01:59:00.000Z",
              error: { code: "engine_failed", detail: { text: "Kanban loop halted", cut: false } },
              events: [],
              eventsCut: false,
              failedSpans: [
                {
                  path: ["Board.tick", "Verifier.check"],
                  failure: "TimeoutError",
                  endedAt: "2026-12-14T01:59:00.000Z",
                  durationMs: 12000,
                },
              ],
              spanTotals: [
                {
                  path: ["Board.tick"],
                  count: 2,
                  failed: 1,
                  totalMs: 14000,
                  maxMs: 12000,
                  firstStartedAt: "2026-12-14T01:58:00.000Z",
                },
              ],
              spanTotalsCut: false,
            },
          ],
          truncated: false,
        },
        unlinked: { status: "empty", items: [], truncated: false },
      };

      const app = yield* makeTestContextAgentApp({ [providerInstanceId]: "http://127.0.0.1:4321" });
      const stubHttpClient = HttpClient.make((request) =>
        Effect.sync(() => {
          const url = new URL(request.url);
          if (url.pathname === "/api/projects") {
            return HttpClientResponse.fromWeb(request, Response.json([{ id: "ca-proj-1" }]));
          }
          if (url.pathname === "/api/reports/delivery") {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({ configured: true, webhookIdSuffix: "5544", defectReports: true }),
            );
          }
          if (
            url.pathname === "/api/reports/evidence" &&
            url.searchParams.get("project") === "ca-proj-1" &&
            url.searchParams.get("session") === "ca-session-42"
          ) {
            return HttpClientResponse.fromWeb(request, Response.json(evidenceBundle));
          }
          return HttpClientResponse.fromWeb(request, Response.json({}, { status: 404 }));
        }),
      );

      const git = yield* GitVcsDriver.GitVcsDriver;
      const projectionLayer = ProjectionStoreV2.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(SqlitePersistence.layerMemory),
      );
      const testServicesLayer = Layer.mergeAll(
        Layer.succeed(GitVcsDriver.GitVcsDriver, {
          ...git,
          execute: (input) =>
            Effect.succeed({
              exitCode: ChildProcessSpawner.ExitCode(0),
              stdout:
                input.args[0] === "ls-remote"
                  ? `${RELEASE_COMMIT}\trefs/tags/v${packageJson.version}\n`
                  : `${RELEASE_COMMIT}\n`,
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            }),
        }),
        app.layer,
        Layer.succeed(HttpClient.HttpClient, stubHttpClient),
        projectionLayer,
      );
      const ctx = yield* Layer.build(
        TriageService.layer.pipe(Layer.provideMerge(testServicesLayer)),
      );
      const projectionStore = Context.get(ctx, ProjectionStoreV2.ProjectionStoreV2);
      yield* projectionStore.apply({
        id: EventId.make("evt-thread-created"),
        threadId,
        occurredAt: at,
        type: "thread.created",
        payload: thread,
      });
      yield* projectionStore.apply({
        id: EventId.make("evt-provider-thread-updated"),
        threadId,
        driver,
        providerInstanceId,
        occurredAt: at,
        type: "provider-thread.updated",
        payload: providerThread,
      });
      yield* projectionStore.apply({
        id: EventId.make("evt-run-created"),
        threadId,
        runId,
        providerInstanceId,
        occurredAt: at,
        type: "run.created",
        payload: run,
      });
      yield* projectionStore.apply({
        id: EventId.make("evt-turn-item-updated"),
        threadId,
        runId,
        nodeId: rootNodeId,
        occurredAt: at,
        type: "turn-item.updated",
        payload: errorItem,
      });
      const triage = Context.get(ctx, TriageService.TriageService);

      yield* triage.prepare({ client: {}, threadId });

      const { dir, context } = yield* readSessionFiles;
      assert.include(context, "## Target thread");
      assert.include(context, "Board card stalled");
      assert.include(context, "ca-session-42");
      assert.include(context, "Kanban loop halted");
      assert.include(context, "## Context-agent evidence bundle");
      assert.include(context, "KanbanDefect");
      assert.include(context, "Board.tick > Verifier.check");
      assert.include(context, "Verifier timed out");
      assert.include(context, "## Developer report webhook");
      assert.include(context, "POST http://127.0.0.1:4321/api/reports/delivery");
      assert.include(context, "5544");

      const savedEvidence = yield* fs.readFileString(`${dir}/context-agent-evidence.json`);
      assert.deepEqual(JSON.parse(savedEvidence), evidenceBundle);
    }).pipe(Effect.provide(TestLayer)),
);
