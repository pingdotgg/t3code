// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { makeWorkBuddyAdapterV2 } from "./adapter.ts";

const adapterTestLayer = Layer.mergeAll(
  NodeServices.layer,
  SecureRandom.layerWebCrypto,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);

const makeFakeCliScript = () =>
  [
    'import readline from "node:readline";',
    'import fs from "node:fs";',
    'import path from "node:path";',
    "const logPath = process.env.WB_TEST_LOG;",
    "const wbHome = process.env.CODEBUDDY_CONFIG_DIR;",
    "const argv = process.argv.slice(2);",
    'const sidIdx = argv.indexOf("--session-id");',
    "const sessionId = sidIdx >= 0 ? argv[sidIdx + 1] : undefined;",
    'if (logPath) fs.writeFileSync(logPath, JSON.stringify({ argv }) + "\\n");',
    "if (wbHome && sessionId) {",
    '  const projDir = path.join(wbHome, "projects", "test");',
    "  fs.mkdirSync(projDir, { recursive: true });",
    "  fs.writeFileSync(",
    "    path.join(projDir, `${sessionId}.jsonl`),",
    "    [",
    '      JSON.stringify({ type: "user", uuid: "u1", sessionId, cwd: process.cwd(), message: { role: "user", content: "Check the workspace" } }),',
    '      JSON.stringify({ type: "assistant", uuid: "a1", sessionId, message: { role: "assistant", model: "deepseek-v4.1", content: [{ type: "text", text: "Workspace ready." }] } }),',
    '    ].join("\\n") + "\\n",',
    "  );",
    "}",
    "const rl = readline.createInterface({ input: process.stdin });",
    'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
    'rl.on("line", (line) => {',
    "  if (!line.trim()) return;",
    "  const msg = JSON.parse(line);",
    '  if (msg.type === "control_request") {',
    "    const subtype = msg.request?.subtype;",
    '    if (logPath) fs.appendFileSync(logPath, JSON.stringify({ control: subtype, request: msg.request }) + "\\n");',
    '    send({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: { ok: true } } });',
    "    return;",
    "  }",
    '  if (msg.type === "user") {',
    '    if (logPath) fs.appendFileSync(logPath, JSON.stringify({ userContent: msg.message?.content }) + "\\n");',
    '    send({ type: "system", subtype: "init", session_id: "native-wb-1", model: "deepseek-v4.1" });',
    '    send({ type: "stream_event", event: { type: "message_start", message: { id: "msg-1", model: "deepseek-v4.1", usage: { input_tokens: 120, output_tokens: 0 } } } });',
    '    send({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } });',
    '    send({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Checking files" } } });',
    '    send({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });',
    '    send({ type: "stream_event", event: { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tool-1", name: "Bash", input: {} } } });',
    '    send({ type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\\"command\\":\\"pwd\\"}" } } });',
    '    send({ type: "stream_event", event: { type: "content_block_stop", index: 1 } });',
    '    send({ type: "control_request", request_id: "perm-1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "pwd" }, display_name: "Run pwd" } });',
    "    return;",
    "  }",
    '  if (msg.type === "control_response" && msg.response?.request_id === "perm-1") {',
    '    send({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-1", content: "/workspace", is_error: false }] } });',
    '    send({ type: "stream_event", event: { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } } });',
    '    send({ type: "stream_event", event: { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "Workspace ready." } } });',
    '    send({ type: "stream_event", event: { type: "content_block_stop", index: 2 } });',
    '    send({ type: "result", subtype: "success", result: "Workspace ready.", usage: { input_tokens: 120, output_tokens: 15 }, modelUsage: { "deepseek-v4.1": { contextWindow: 128000 } } });',
    "  }",
    "});",
  ].join("\n");

const makeAppThread = (
  threadId: ThreadId,
  instanceId: ProviderInstanceId,
  workspaceRoot: string,
  now: DateTime.Utc,
): OrchestrationV2AppThread => ({
  id: threadId,
  projectId: ProjectId.make("project-1"),
  createdBy: "user",
  creationSource: "web",
  providerInstanceId: instanceId,
  title: "WorkBuddy test thread",
  modelSelection: {
    instanceId,
    model: "deepseek-v4.1",
  },
  runtimeMode: "approval-required",
  interactionMode: "default",
  branch: null,
  worktreePath: workspaceRoot,
  linkedPullRequest: null,
  branchPullRequest: null,
  activeProviderThreadId: null,
  historyOrigin: "native",
  lineage: {
    parentThreadId: null,
    relationshipToParent: null,
    rootThreadId: threadId,
  },
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  unsettledAt: null,
  snoozedUntil: null,
  snoozedAt: null,
  pinnedAt: null,
  pinOrderKey: null,
  activeOrderKey: null,
  lastVisitedAt: null,
  deletedAt: null,
});

describe("WorkBuddy adapter", () => {
  it.live("streams thinking, approvals, tools, switches models, and forks threads", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-wb-adapter-"));
      try {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const homeDir = NodePath.join(tempDir, "wb-home");
            const cliPath = NodePath.join(tempDir, "fake-wb-cli.mjs");
            const logPath = NodePath.join(tempDir, "cli-log.jsonl");
            NodeFS.mkdirSync(homeDir, { recursive: true });
            NodeFS.writeFileSync(NodePath.join(homeDir, "MEMORY.md"), "Remember T3 conventions");
            NodeFS.writeFileSync(cliPath, makeFakeCliScript());

            const instanceId = ProviderInstanceId.make("workbuddy");
            const threadId = ThreadId.make("thread-wb-1");
            const now = yield* DateTime.now;
            const adapter = yield* makeWorkBuddyAdapterV2({
              instanceId,
              settings: {
                enabled: true,
                binaryPath: process.execPath,
                cliEntryPath: cliPath,
                homePath: homeDir,
                launchArgs: "",
                customModels: [],
              },
              environment: {
                ...process.env,
                WB_TEST_LOG: logPath,
              },
            });

            const modelSelection = {
              instanceId,
              model: "deepseek-v4.1",
              options: [{ id: "reasoningEffort", value: "max" }],
            } as const;
            const runtimePolicy = {
              cwd: tempDir,
              runtimeMode: "approval-required" as const,
              interactionMode: "default" as const,
            };

            const sessionRuntime = yield* adapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make("ps-wb-1"),
              modelSelection,
              runtimePolicy,
            });

            const turnDone = yield* Deferred.make<void>();
            const seenTypes: Array<string> = [];
            let respondedRequest = false;

            const consumer = yield* Stream.runForEach(sessionRuntime.events, (event) =>
              Effect.gen(function* () {
                seenTypes.push(event.type);
                if (
                  event.type === "runtime_request.updated" &&
                  event.runtimeRequest.status === "pending" &&
                  !respondedRequest
                ) {
                  respondedRequest = true;
                  yield* sessionRuntime.respondToRuntimeRequest({
                    requestId: event.runtimeRequest.id,
                    decision: "accept",
                  });
                }
                if (
                  event.type === "provider_turn.updated" &&
                  event.providerTurn.status === "completed"
                ) {
                  yield* Deferred.succeed(turnDone, undefined);
                }
              }),
            ).pipe(Effect.forkChild);

            const providerThread = yield* sessionRuntime.ensureThread({
              threadId,
              modelSelection,
              runtimePolicy,
            });

            yield* sessionRuntime.startTurn({
              appThread: makeAppThread(threadId, instanceId, tempDir, now),
              threadId,
              runId: RunId.make("run-1"),
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: RunAttemptId.make("attempt-1"),
              rootNodeId: NodeId.make("node-1"),
              providerThread,
              message: {
                messageId: MessageId.make("msg-user-1"),
                createdBy: "user",
                creationSource: "web",
                text: "Check the workspace",
                attachments: [],
              },
              modelSelection,
              runtimePolicy,
            });

            yield* Deferred.await(turnDone);

            yield* (
              sessionRuntime.applyModelSelection?.({
                providerThread,
                modelSelection: {
                  instanceId,
                  model: "glm-5",
                },
              }) ?? Effect.void
            );

            const forked = yield* sessionRuntime.forkThread({
              sourceProviderThread: providerThread,
              targetThreadId: ThreadId.make("thread-wb-fork"),
            });
            expect(forked.forkedFrom?.providerThreadId).toBe(providerThread.id);
            expect(forked.nativeMetadata?.forkHeadMessageId).toContain("wbseed:");

            yield* Fiber.interrupt(consumer).pipe(Effect.ignore);

            expect(seenTypes).toContain("provider_turn.updated");
            expect(seenTypes).toContain("message.updated");
            expect(seenTypes).toContain("turn_item.updated");
            expect(seenTypes).toContain("runtime_request.updated");

            const logLines = NodeFS.readFileSync(logPath, "utf8")
              .trim()
              .split(/\r?\n/u)
              .map(
                (line) =>
                  JSON.parse(line) as {
                    argv?: string[];
                    control?: string;
                    request?: { model?: string; config?: { reasoningEffort?: string } };
                  },
              );
            const argv = logLines[0]?.argv ?? [];
            const promptIdx = argv.indexOf("--append-system-prompt");
            expect(promptIdx).toBeGreaterThan(-1);
            expect(argv[promptIdx + 1]).toContain("Remember T3 conventions");
            expect(
              logLines.some(
                (entry) => entry.control === "set_model" && entry.request?.model === "glm-5",
              ),
            ).toBe(true);
            expect(
              logLines.some(
                (entry) =>
                  entry.control === "set_config" &&
                  entry.request?.config?.reasoningEffort === "max",
              ),
            ).toBe(true);
          }),
        );
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(adapterTestLayer)),
  );

  it.live(
    "delivers inline context handoff and deduplicates incremental appContext across turns",
    () =>
      Effect.gen(function* () {
        const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "wb-adapter-handoff-"));
        try {
          const scriptPath = NodePath.join(tempDir, "fake-cli.mjs");
          const logPath = NodePath.join(tempDir, "events.log");
          const homeDir = NodePath.join(tempDir, "wb-home");
          NodeFS.mkdirSync(homeDir, { recursive: true });
          NodeFS.writeFileSync(scriptPath, makeFakeCliScript(), "utf8");

          const adapter = yield* makeWorkBuddyAdapterV2({
            instanceId: ProviderInstanceId.make("workbuddy"),
            settings: {
              enabled: true,
              binaryPath: process.execPath,
              cliEntryPath: scriptPath,
              homePath: homeDir,
              launchArgs: "",
              customModels: [],
            },
            environment: {
              ...process.env,
              WB_TEST_LOG: logPath,
            },
          });

          yield* Effect.scoped(
            Effect.gen(function* () {
              const now = yield* DateTime.now;
              const threadId = ThreadId.make("thread-wb-handoff");
              const instanceId = ProviderInstanceId.make("workbuddy");
              const modelSelection = {
                instanceId,
                model: "deepseek-v4.1",
              } as const;
              const runtimePolicy = {
                cwd: tempDir,
                runtimeMode: "approval-required" as const,
                interactionMode: "default" as const,
              };

              const sessionRuntime = yield* adapter.openSession({
                threadId,
                providerSessionId: ProviderSessionId.make("ps-wb-handoff"),
                modelSelection,
                runtimePolicy,
              });

              let completedTurns = 0;
              let turn1Done = yield* Deferred.make<void>();
              let turn2Done = yield* Deferred.make<void>();
              const respondedRequestIds = new Set<string>();

              const consumer = yield* Stream.runForEach(sessionRuntime.events, (event) =>
                Effect.gen(function* () {
                  if (
                    event.type === "runtime_request.updated" &&
                    event.runtimeRequest.status === "pending" &&
                    !respondedRequestIds.has(event.runtimeRequest.id)
                  ) {
                    respondedRequestIds.add(event.runtimeRequest.id);
                    yield* sessionRuntime.respondToRuntimeRequest({
                      requestId: event.runtimeRequest.id,
                      decision: "accept",
                    });
                  }
                  if (
                    event.type === "provider_turn.updated" &&
                    event.providerTurn.status === "completed"
                  ) {
                    completedTurns++;
                    if (completedTurns === 1) yield* Deferred.succeed(turn1Done, undefined);
                    if (completedTurns === 2) yield* Deferred.succeed(turn2Done, undefined);
                  }
                }),
              ).pipe(Effect.forkChild);

              const providerThread = yield* sessionRuntime.ensureThread({
                threadId,
                modelSelection,
                runtimePolicy,
              });

              const handoffText =
                "Context handoff (Claude -> WorkBuddy):\nPrevious summary\n\nContinue the fix";
              yield* sessionRuntime.startTurn({
                appThread: makeAppThread(threadId, instanceId, tempDir, now),
                threadId,
                runId: RunId.make("run-handoff-1"),
                runOrdinal: 1,
                providerTurnOrdinal: 1,
                attemptId: RunAttemptId.make("attempt-handoff-1"),
                rootNodeId: NodeId.make("node-1"),
                providerThread,
                message: {
                  messageId: MessageId.make("msg-handoff-1"),
                  createdBy: "user",
                  creationSource: "web",
                  text: handoffText,
                  attachments: [],
                },
                inlineContextLength: "Context handoff (Claude -> WorkBuddy):\nPrevious summary\n\n"
                  .length,
                appContext: [
                  {
                    key: "workspace_note",
                    text: "Branch feat/v2",
                    updatedAt: "2026-12-02T00:00:00Z",
                  },
                ],
                modelSelection,
                runtimePolicy,
              });

              yield* Deferred.await(turn1Done);

              yield* sessionRuntime.startTurn({
                appThread: makeAppThread(threadId, instanceId, tempDir, now),
                threadId,
                runId: RunId.make("run-handoff-2"),
                runOrdinal: 2,
                providerTurnOrdinal: 2,
                attemptId: RunAttemptId.make("attempt-handoff-2"),
                rootNodeId: NodeId.make("node-1"),
                providerThread,
                message: {
                  messageId: MessageId.make("msg-handoff-2"),
                  createdBy: "user",
                  creationSource: "web",
                  text: "Verify the next step",
                  attachments: [],
                },
                appContext: [
                  {
                    key: "workspace_note",
                    text: "Branch feat/v2",
                    updatedAt: "2026-12-02T00:00:00Z",
                  },
                  {
                    key: "git_diff",
                    text: "2 files changed",
                  },
                ],
                modelSelection,
                runtimePolicy,
              });

              yield* Deferred.await(turn2Done);
              yield* Fiber.interrupt(consumer).pipe(Effect.ignore);

              const sentUserContents = NodeFS.readFileSync(logPath, "utf8")
                .trim()
                .split(/\r?\n/u)
                .map((line) => JSON.parse(line) as { userContent?: unknown })
                .flatMap((entry) =>
                  typeof entry.userContent === "string" ? [entry.userContent] : [],
                );

              expect(sentUserContents).toHaveLength(2);
              expect(sentUserContents[0]).toContain(
                '<external_workspace_note updated_at="2026-12-02T00:00:00Z">Branch feat/v2</external_workspace_note>',
              );
              expect(sentUserContents[0]).toContain("Context handoff (Claude -> WorkBuddy):");
              expect(sentUserContents[0]).toContain("Continue the fix");
              expect(sentUserContents[1]).not.toContain("<external_workspace_note");
              expect(sentUserContents[1]).toContain(
                "<external_git_diff>2 files changed</external_git_diff>",
              );
              expect(sentUserContents[1]).toContain("Verify the next step");
            }),
          );
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(adapterTestLayer)),
  );
});
