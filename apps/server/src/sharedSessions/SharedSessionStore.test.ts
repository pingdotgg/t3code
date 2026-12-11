import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnId,
  TurnItemId,
  type ExecutionEnvironmentDescriptor,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { THREAD_READ_TRUNCATED_NOTE } from "../mcp/threadMcpProjection.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { SharedSessionStore, layer as sharedSessionStoreLayer } from "./SharedSessionStore.ts";

const at = (ms: number) => DateTime.makeUnsafe(ms);

interface SeededThread {
  readonly shell: OrchestrationV2ThreadShell;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly timeline: OrchestrationV2ThreadProjection["visibleTurnItems"];
}

function makeShell(
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  return {
    id: ThreadId.make(id),
    projectId: ProjectId.make("project-1"),
    title: `Thread ${id}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: ThreadId.make(id),
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 1,
    visibleItemCount: 1,
    branch: null,
    status: "completed",
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestUserMessageAt: null,
    createdAt: at(1_000),
    updatedAt: at(2_000),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeLayer(input: {
  readonly sharedSessionsDir: string;
  readonly baseDir: string;
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly threads: ReadonlyArray<SeededThread>;
}) {
  const byId = new Map(input.threads.map((thread) => [thread.shell.id, thread] as const));

  const configLayer = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.map(ServerConfig.ServerConfig, (base) => ({
      ...base,
      sharedSessionsDir: input.sharedSessionsDir,
    })),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(input.baseDir, input.baseDir)),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  const descriptor: ExecutionEnvironmentDescriptor = {
    environmentId: input.environmentId,
    label: input.label as ExecutionEnvironmentDescriptor["label"],
    platform: { os: "linux", arch: "x64" },
    serverVersion: "0.0.1-test" as ExecutionEnvironmentDescriptor["serverVersion"],
    capabilities: {
      agentActivityPublishing: false,
      terminal: true,
      git: true,
    } as unknown as ExecutionEnvironmentDescriptor["capabilities"],
  };

  const mockEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(input.environmentId),
    getDescriptor: Effect.succeed(descriptor),
  });

  const mockThreadMgmt = Layer.mock(ThreadManagementService.ThreadManagementService)({
    streamDomainEvents: Stream.empty,
    listProjectThreads: ({ includeSubagents }) =>
      Effect.succeed(
        input.threads
          .filter((t) => includeSubagents || t.shell.lineage.relationshipToParent !== "subagent")
          .map((t) => ({
            id: t.shell.id,
            projectId: t.shell.projectId,
            title: t.shell.title,
            settledOverride: t.shell.settledOverride,
            settledAt: t.shell.settledAt,
            snoozedUntil: t.shell.snoozedUntil,
            updatedAt: t.shell.updatedAt,
          })),
      ) as never,
    getShellSnapshot: ((options?: { readonly threadIds?: ReadonlyArray<ThreadId> }) => {
      const wanted = options?.threadIds === undefined ? null : new Set(options.threadIds);
      return Effect.succeed({
        snapshotSequence: 1,
        threads: input.threads
          .map((t) => t.shell)
          .filter((shell) => wanted === null || wanted.has(shell.id)),
      });
    }) as never,
    getProjectThreadRecords: ((
      req: { readonly threadId: ThreadId },
      fields: ReadonlyArray<string>,
    ) => {
      const entry = byId.get(req.threadId);
      if (!entry) {
        return Effect.die(`missing thread ${req.threadId}`);
      }
      const record: Record<string, unknown> = {
        thread: {
          ...entry.shell,
          pullRequests: [],
          linkedPullRequest: null,
          titleRegeneration: null,
          lastTitleRegeneration: null,
          delegatedFrom: null,
        },
      };
      if (fields.includes("runs")) record.runs = entry.runs;
      if (fields.includes("runtimeRequests")) record.runtimeRequests = [];
      if (fields.includes("providerTurns")) record.providerTurns = [];
      if (fields.includes("contextTransfers")) record.contextTransfers = [];
      return Effect.succeed(record);
    }) as never,
    getRunCount: (threadId) => Effect.succeed(byId.get(threadId)?.runs.length ?? 0),
    getTimelinePage: (threadId, options) => {
      const entry = byId.get(threadId);
      if (!entry)
        return Effect.succeed({
          items: [],
          totalItems: 0,
          hasMore: false,
          hasEarlier: false,
        }) as never;
      const inView = entry.timeline
        .map((row, position) => ({ ...row, position }))
        .filter((row) =>
          options.itemId === undefined
            ? options.view === "activity" ||
              ["user_message", "assistant_message", "proposed_plan"].includes(row.item.type)
            : row.sourceItemId === options.itemId,
        );
      return Effect.succeed({
        items: inView,
        totalItems: entry.timeline.length,
        hasMore: false,
        hasEarlier: false,
      }) as never;
    },
    getThreadRecords: ((threadId: ThreadId, fields: ReadonlyArray<string>) => {
      const entry = byId.get(threadId);
      const result: Record<string, unknown> = {};
      if (fields.includes("messages")) {
        result.messages = entry?.messages ?? [];
      }
      return Effect.succeed(result);
    }) as never,
  });

  return sharedSessionStoreLayer.pipe(
    Layer.provide(configLayer),
    Layer.provide(mockEnv),
    Layer.provide(mockThreadMgmt),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
}

function scopeFor(environmentId: EnvironmentId): McpInvocationScope {
  return {
    environmentId,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1_000,
    requestNamespace: "test",
    thread: undefined,
    client: undefined,
    linkedEnvironments: false,
  };
}

it.effect(
  "exports local sessions safely (including colon threadIds) and serves peers across views, pagination, slices, and corrupt files",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "shared-sessions-test-" });
        const sharedDir = path.join(tmpRoot, "shared");
        const envABase = path.join(tmpRoot, "env-a-base");
        const envBBase = path.join(tmpRoot, "env-b-base");
        yield* fs.makeDirectory(sharedDir, { recursive: true });
        const envAId = EnvironmentId.make("env-a");
        const envBId = EnvironmentId.make("env-b");
        const colonThreadId = ThreadId.make("mcp:launch:123");
        const otherThreadId = ThreadId.make("thread-plain");
        const subagentThreadId = ThreadId.make("thread-subagent");

        const msg1Id = MessageId.make("msg-1");
        const msg2Id = MessageId.make("msg-2");
        const longText = `START:${"A".repeat(650)}:END`;
        const item0Id = TurnItemId.make("item-0");
        const item1Id = TurnItemId.make("item-1");
        const item2Id = TurnItemId.make("item-2");
        const run1Id = RunId.make("run-1");

        const seededEnvAThreads: ReadonlyArray<SeededThread> = [
          {
            shell: makeShell(colonThreadId, {
              title: "Launch colon session",
              updatedAt: at(5_000),
              itemCount: 3,
              visibleItemCount: 3,
            }),
            runs: [
              {
                id: run1Id,
                threadId: colonThreadId,
                ordinal: 1,
                status: "completed",
                modelSelection: {
                  instanceId: ProviderInstanceId.make("codex"),
                  model: "gpt-5.4",
                },
                activeAttemptId: null,
                requestedAt: at(2_000),
                startedAt: at(2_100),
                completedAt: at(4_900),
              } as unknown as OrchestrationV2Run,
            ],
            messages: [
              {
                id: msg1Id,
                role: "user",
                text: longText,
                createdBy: "user",
                creationSource: "web",
                createdAt: at(2_000),
                updatedAt: at(2_000),
                turnId: TurnId.make("turn-1"),
                attachments: [],
              } as unknown as OrchestrationV2ConversationMessage,
              {
                id: msg2Id,
                role: "assistant",
                text: "Done investigating.",
                createdBy: "assistant",
                creationSource: "web",
                createdAt: at(4_900),
                updatedAt: at(4_900),
                turnId: TurnId.make("turn-1"),
                attachments: [],
              } as unknown as OrchestrationV2ConversationMessage,
            ],
            timeline: [
              {
                position: 0,
                visibility: "local",
                sourceThreadId: colonThreadId,
                sourceItemId: item0Id,
                item: {
                  id: item0Id,
                  runId: run1Id,
                  type: "user_message",
                  status: "completed",
                  title: null,
                  messageId: msg1Id,
                  text: longText,
                  updatedAt: at(2_000),
                },
              },
              {
                position: 1,
                visibility: "local",
                sourceThreadId: colonThreadId,
                sourceItemId: item1Id,
                item: {
                  id: item1Id,
                  runId: run1Id,
                  type: "command_execution",
                  status: "completed",
                  title: "List files",
                  input: "ls -la",
                  output: "src/index.ts",
                  updatedAt: at(3_000),
                },
              },
              {
                position: 2,
                visibility: "local",
                sourceThreadId: colonThreadId,
                sourceItemId: item2Id,
                item: {
                  id: item2Id,
                  runId: run1Id,
                  type: "assistant_message",
                  status: "completed",
                  title: null,
                  messageId: msg2Id,
                  text: "Done investigating.",
                  updatedAt: at(4_900),
                },
              },
            ] as unknown as OrchestrationV2ThreadProjection["visibleTurnItems"],
          },
          {
            shell: makeShell(otherThreadId, {
              title: "Plain settled thread",
              settledOverride: "settled",
              settledAt: at(3_000),
              updatedAt: at(3_000),
            }),
            runs: [],
            messages: [],
            timeline: [],
          },
          {
            shell: makeShell(subagentThreadId, {
              title: "Worker subagent",
              updatedAt: at(4_000),
              lineage: {
                rootThreadId: colonThreadId,
                parentThreadId: colonThreadId,
                relationshipToParent: "subagent",
              },
            }),
            runs: [],
            messages: [],
            timeline: [],
          },
        ];

        // Env A exports to sharedDir
        yield* Effect.gen(function* () {
          const storeA = yield* SharedSessionStore;
          yield* storeA.exportLocalNow();
        }).pipe(
          Effect.provide(
            makeLayer({
              sharedSessionsDir: sharedDir,
              baseDir: envABase,
              environmentId: envAId,
              label: "Sandbox A",
              threads: seededEnvAThreads,
            }),
          ),
        );

        // Verify manifest & safe filenames (no colon in thread filenames on disk)
        const envAThreadsDir = path.join(sharedDir, envAId, "threads");
        const files = yield* fs.readDirectory(envAThreadsDir);
        assert.isTrue(files.every((file) => !file.includes(":") && file.endsWith(".json")));
        assert.equal(files.length, 3);

        // Write a corrupt peer folder and corrupt non-json file to verify resilience
        const corruptEnvDir = path.join(sharedDir, "corrupt-env");
        yield* fs.makeDirectory(corruptEnvDir, { recursive: true });
        yield* fs.writeFileString(path.join(corruptEnvDir, "manifest.json"), "{not-json");

        // Env B reads from sharedDir
        yield* Effect.gen(function* () {
          const storeB = yield* SharedSessionStore;
          const scopeB = scopeFor(envBId);

          const status = yield* storeB.getStatus();
          assert.isTrue(status.enabled);
          assert.isUndefined(status.backend);
          assert.deepEqual(status.environments, [{ environmentId: envAId, label: "Sandbox A" }]);

          // List with titleContains
          const listedFiltered = yield* storeB.listThreads(scopeB, envAId, {
            environmentId: envAId,
            allProjects: true,
            titleContains: "launch",
          });
          assert.isTrue(Option.isSome(listedFiltered));
          if (Option.isSome(listedFiltered)) {
            assert.equal(listedFiltered.value.total, 1);
            assert.equal(listedFiltered.value.threads[0]?.threadId, colonThreadId);
            assert.include(listedFiltered.value.threads[0]?.link ?? "", envAId);
          }

          // List excluding subagents + pagination
          const listedNoSubs = yield* storeB.listThreads(scopeB, envAId, {
            environmentId: envAId,
            allProjects: true,
            includeSubagents: false,
            cursor: 1,
            limit: 1,
          });
          assert.isTrue(Option.isSome(listedNoSubs));
          if (Option.isSome(listedNoSubs)) {
            assert.equal(listedNoSubs.value.total, 2);
            assert.equal(listedNoSubs.value.threads.length, 1);
            assert.equal(listedNoSubs.value.threads[0]?.threadId, otherThreadId);
            assert.isNull(listedNoSubs.value.nextCursor);
          }

          // Default messages view truncates >500 char message and omits tool_call
          const readMessages = yield* storeB.readThread(scopeB, envAId, {
            environmentId: envAId,
            threadId: colonThreadId,
            maxCharsPerItem: 500,
          });
          assert.isTrue(Option.isSome(readMessages));
          if (Option.isSome(readMessages)) {
            assert.equal(readMessages.value.items.length, 2);
            assert.equal(readMessages.value.items[0]?.itemId, item0Id);
            assert.isTrue(readMessages.value.items[0]?.textTruncated);
            assert.equal(readMessages.value.items[0]?.nextTextOffset, 500);
            assert.equal(readMessages.value.note, THREAD_READ_TRUNCATED_NOTE);
            assert.equal(readMessages.value.items[1]?.itemId, item2Id);
          }

          // Read remainder of truncated item via itemId + textOffset
          const readSlice = yield* storeB.readThread(scopeB, envAId, {
            environmentId: envAId,
            threadId: colonThreadId,
            itemId: item0Id,
            textOffset: 500,
            maxCharsPerItem: 500,
          });
          assert.isTrue(Option.isSome(readSlice));
          if (Option.isSome(readSlice)) {
            assert.equal(readSlice.value.items.length, 1);
            assert.isFalse(readSlice.value.items[0]?.textTruncated);
            assert.isTrue(readSlice.value.items[0]?.text?.endsWith(":END"));
          }

          // Activity view includes command_execution + afterPosition forward paging
          const readActivity = yield* storeB.readThread(scopeB, envAId, {
            environmentId: envAId,
            threadId: colonThreadId,
            view: "activity",
            afterPosition: 0,
            limit: 1,
          });
          assert.isTrue(Option.isSome(readActivity));
          if (Option.isSome(readActivity)) {
            assert.equal(readActivity.value.items.length, 1);
            assert.equal(readActivity.value.items[0]?.itemId, item1Id);
            assert.equal(readActivity.value.items[0]?.type, "command_execution");
            assert.isTrue(readActivity.value.hasMore);
          }

          // findThread locates peer thread without specifying environmentId
          const found = yield* storeB.findThread(scopeB, {
            threadId: colonThreadId,
          });
          assert.isTrue(Option.isSome(found));
          if (Option.isSome(found)) {
            assert.equal(found.value.thread.threadId, colonThreadId);
            assert.include(found.value.thread.link ?? "", envAId);
          }
        }).pipe(
          Effect.provide(
            makeLayer({
              sharedSessionsDir: sharedDir,
              baseDir: envBBase,
              environmentId: envBId,
              label: "Mac B",
              threads: [],
            }),
          ),
        );
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("reads, searches, and shows sessions from sbxctl knowledge-dir (SBX_SESSIONS_DIR)", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sbx-knowledge-" });
      const knowledgeDir = path.join(root, "knowledge-sessions");
      const baseDir = path.join(root, "base");
      const transcriptRel = "alice/sbx-gpu/claude/sess-123.md";
      const transcriptAbs = path.join(knowledgeDir, transcriptRel);
      yield* fs.makeDirectory(path.dirname(transcriptAbs), { recursive: true });
      yield* fs.writeFileString(
        transcriptAbs,
        "# User\nOptimize flash attention kernel\n\n# Assistant\nReduced register pressure by 20%.",
      );
      yield* fs.writeFileString(
        path.join(knowledgeDir, "index.jsonl"),
        `${JSON.stringify({
          id: "sess-123",
          title: "Flash attention kernel tuning",
          harness: "claude",
          sandbox: "sbx-gpu",
          person: "alice",
          updatedAt: "2026-12-01T12:00:00.000Z",
          file: transcriptRel,
        })}\n${JSON.stringify({
          id: "sess-escape",
          title: "Traversal attempt",
          harness: "t3",
          sandbox: "sbx-gpu",
          person: "alice",
          updatedAt: "2026-12-01T11:00:00.000Z",
          file: "../../etc/passwd",
        })}\n`,
      );

      const envId = EnvironmentId.make("env-sandbox-knowledge");
      const configProviderLayer = ConfigProvider.layer(
        ConfigProvider.fromUnknown({ SBX_SESSIONS_DIR: knowledgeDir }),
      );
      yield* Effect.gen(function* () {
        const store = yield* SharedSessionStore;
        const status = yield* store.getStatus();
        assert.isTrue(status.enabled);
        assert.equal(status.backend, "sbx-sessions");
        assert.deepEqual(
          status.environments.map((e) => e.label),
          ["sbx-gpu"],
        );

        const searched = yield* store.searchSessions({ query: "register pressure" });
        assert.isTrue(searched.enabled);
        assert.equal(searched.sessions.length, 1);
        assert.equal(searched.sessions[0]?.id, "sess-123");
        assert.include(searched.sessions[0]?.snippet ?? "", "register pressure");

        const shown = yield* store.showSession({ id: "sess-123" });
        assert.isTrue(shown.found);
        assert.include(shown.transcript ?? "", "Optimize flash attention kernel");

        // Path traversal is rejected (empty body)
        const escaped = yield* store.showSession({ id: "sess-escape" });
        assert.isTrue(escaped.found);
        assert.equal(escaped.transcript, "");

        // findThread resolves knowledge-dir sessions for t3_thread_read fallback
        const found = yield* store.findThread(scopeFor(envId), {
          threadId: ThreadId.make("sess-123"),
        });
        assert.isTrue(Option.isSome(found));
        if (Option.isSome(found)) {
          assert.equal(found.value.thread.title, "Flash attention kernel tuning");
          assert.include(found.value.items[0]?.text ?? "", "Reduced register pressure");
        }
      }).pipe(
        Effect.provide(
          makeLayer({
            sharedSessionsDir: "",
            baseDir,
            environmentId: envId,
            label: "Sandbox",
            threads: [],
          }).pipe(Layer.provideMerge(configProviderLayer)),
        ),
      );
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("getCachedStatus returns None until resolveMode warms the cache, then returns Some", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "shared-sessions-cache-" });
      const knowledgeDir = `${baseDir}/missing-knowledge`;
      const envId = EnvironmentId.make("env-sandbox-cache");
      const configProviderLayer = ConfigProvider.layer(
        ConfigProvider.fromUnknown({ SBX_SESSIONS_DIR: knowledgeDir }),
      );

      yield* Effect.gen(function* () {
        const store = yield* SharedSessionStore;
        const initialCached = yield* store.getCachedStatus();
        assert.isTrue(Option.isNone(initialCached));

        const resolved = yield* store.getStatus();
        const warmedCached = yield* store.getCachedStatus();
        assert.isTrue(Option.isSome(warmedCached));
        if (Option.isSome(warmedCached)) {
          assert.deepEqual(warmedCached.value, resolved);
        }
      }).pipe(
        Effect.provide(
          makeLayer({
            sharedSessionsDir: "",
            baseDir,
            environmentId: envId,
            label: "Sandbox",
            threads: [],
          }).pipe(Layer.provideMerge(configProviderLayer)),
        ),
      );
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
