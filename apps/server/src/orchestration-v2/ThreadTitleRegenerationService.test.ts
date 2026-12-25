import { assert, describe, it, vi } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  type ChatAttachment,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  TextGenerationError,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadTitleRegeneration from "./ThreadTitleRegenerationService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  makeMessage,
  makeProviderThread,
  makeRun,
  messageUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { placeholderThreadTitle } from "./placeholderThreadTitle.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";

const projectId = ProjectId.make("project:title-regeneration");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const adapter = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("provider execution is disabled in title regeneration tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

function makeHarness(
  options: {
    readonly generateTitle?: TextGeneration.TextGeneration["Service"]["generateThreadTitle"];
  } = {},
) {
  const layerDatabase = SqlitePersistence.layerMemory;
  const generateThreadTitle = vi.fn(
    options.generateTitle ?? (() => Effect.succeed({ title: "Generated title" })),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-title-regeneration" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      textGeneration: { generateThreadTitle },
    },
  );
  const createdAt = "2026-06-20T00:00:00.000Z";
  const layerProject = Layer.effectDiscard(
    Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
      projects.apply({
        sequence: 0,
        eventId: EventId.make(`created:${projectId}`),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: createdAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "Project",
          workspaceRoot: "/repo",
          defaultModelSelection: modelSelection,
          scripts: [],
          createdAt,
          updatedAt: createdAt,
        },
      }),
    ).pipe(Effect.orDie),
  ).pipe(Layer.provide(ProjectStore.layer.pipe(Layer.provide(layerDatabase))));
  return {
    layer: Layer.mergeAll(
      layerOrchestrator,
      layerProject,
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      layerDatabase,
    ),
    generateThreadTitle,
  };
}

function createThread(input: {
  readonly command: string;
  readonly thread: string;
  readonly worktreePath?: string;
}) {
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const threadId = ThreadId.make(input.thread);
    yield* threads.dispatch({
      type: "thread.create",
      commandId: CommandId.make(input.command),
      threadId,
      projectId,
      title: "Seed title",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: input.worktreePath ?? null,
      createdBy: "user",
      creationSource: "web",
    });
    return threadId;
  });
}

function dispatchUserMessage(input: {
  readonly command: string;
  readonly threadId: ThreadId;
  readonly text: string;
  readonly attachments?: ReadonlyArray<ChatAttachment>;
}) {
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(input.command),
      threadId: input.threadId,
      messageId: MessageId.make(`${input.command}:message`),
      text: input.text,
      attachments: input.attachments ?? [],
      modelSelection,
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
  });
}

/** Records a settled source run with one exchange, as a provider turn would. */
function recordRun(input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly ordinal: number;
  readonly user: string;
  readonly assistant: string;
  readonly status?: "completed" | "rolled_back";
}) {
  return Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const providerThreadId = ProviderThreadId.make(`${input.threadId}:provider`);
    const message = (role: "user" | "assistant", text: string) =>
      messageUpdatedEvent(
        `${input.runId}:${role}`,
        makeMessage(input.threadId, MessageId.make(`${input.runId}:${role}`), now, {
          runId: input.runId,
          role,
          text,
          createdBy: "user",
          creationSource: "web",
        }),
      );
    yield* eventSink.write({
      events: [
        runEvent(
          `${input.runId}:created`,
          "run.created",
          makeRun(input.threadId, input.runId, now, {
            ordinal: input.ordinal,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make(`${input.runId}:user`),
            status: input.status ?? "completed",
            completedAt: now,
          }),
        ),
        providerThreadUpdatedEvent(
          `${input.runId}:provider-thread`,
          makeProviderThread(input.threadId, providerThreadId, now, {
            driver: adapter.driver,
            nativeThreadRef: { driver: adapter.driver, nativeId: "native", strength: "strong" },
            lastRunOrdinal: input.ordinal,
          }),
        ),
        message("user", input.user),
        message("assistant", input.assistant),
      ],
    });
  });
}

function armRegeneration(input: { readonly command: string; readonly threadId: ThreadId }) {
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const requestId = CommandId.make(input.command);
    yield* threads.dispatch({
      type: "thread.metadata.update",
      commandId: requestId,
      threadId: input.threadId,
      regenerateTitle: true,
    });
    return requestId;
  });
}

/** Forks a source thread at its middle run, between a rolled-back run and later work. */
function forkSeededSource(prefix: string, sideChat = false, rollbackPriorRun = true) {
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const sourceThreadId = yield* createThread({
      command: `${prefix}:create`,
      thread: `${prefix}:source`,
    });
    yield* recordRun({
      threadId: sourceThreadId,
      runId: RunId.make(`${prefix}:run:0`),
      ordinal: 1,
      user: "Rolled back attempt",
      assistant: "Discarded.",
      status: rollbackPriorRun ? "rolled_back" : "completed",
    });
    yield* TestClock.adjust(1);
    const forkRunId = RunId.make(`${prefix}:run:1`);
    yield* recordRun({
      threadId: sourceThreadId,
      runId: forkRunId,
      ordinal: 2,
      user: "Move session storage from Redis to Postgres",
      assistant: "Sessions now persist in the Postgres sessions table.",
    });
    yield* recordRun({
      threadId: sourceThreadId,
      runId: RunId.make(`${prefix}:run:2`),
      ordinal: 3,
      user: "Later work the fork never saw",
      assistant: "Done.",
    });
    const forkThreadId = ThreadId.make(`${prefix}:target`);
    yield* threads.dispatch({
      type: "thread.fork",
      commandId: CommandId.make(`${prefix}:fork`),
      sourceThreadId,
      targetThreadId: forkThreadId,
      sourcePoint: { type: "run", runId: forkRunId },
      sideChat,
      createdBy: "user",
      creationSource: "web",
    });
    return { sourceThreadId, forkRunId, forkThreadId };
  });
}

describe("ThreadTitleRegenerationService", () => {
  it.effect("keeps a title set before the first message unless it is a placeholder", () =>
    Effect.gen(function* () {
      const seed = "work on this and pr to dev";
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        // An MCP launch names the thread, or leaves a placeholder, and sends no message.
        for (const [key, title, titleRenamed, compactFirst, expectedTitle, generates] of [
          [
            "preset",
            "[API] #4821 - retry webhook deliveries after a timeout",
            false,
            false,
            undefined,
            false,
          ],
          ["placeholder", placeholderThreadTitle("Parent", 0), false, false, seed, true],
          ["named like a placeholder", "Release thread 2", true, false, undefined, false],
          ["named, then compacted", "Release notes", true, true, undefined, false],
          ["draft titled by its /compact", "/compact", false, true, seed, true],
          ["launch named /compact", "/compact", true, true, undefined, false],
        ] as const) {
          const threadId = ThreadId.make(`thread:title:${key}`);
          yield* threads.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`command:title:${key}:create`),
            threadId,
            projectId,
            title,
            ...(titleRenamed ? { titleRenamed } : {}),
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "agent",
            creationSource: "mcp",
          });
          if (compactFirst) {
            yield* threads.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`command:title:${key}:compact`),
              threadId,
              messageId: MessageId.make(`command:title:${key}:compact:message`),
              text: "/compact",
              titleSeed: "/compact",
              attachments: [],
              modelSelection,
              dispatchMode: { type: "defer_start" },
              createdBy: "user",
              creationSource: "web",
            });
          }
          const requestId = CommandId.make(`command:title:${key}:message`);
          yield* threads.dispatch({
            type: "message.dispatch",
            commandId: requestId,
            threadId,
            messageId: MessageId.make(`command:title:${key}:message:message`),
            text: seed,
            titleSeed: seed,
            attachments: [],
            modelSelection,
            dispatchMode: { type: "defer_start" },
            createdBy: "user",
            creationSource: "web",
          });

          const settled = yield* threads.getThreadProjection(threadId);
          assert.equal(settled.thread.title, expectedTitle ?? title, key);
          assert.equal(
            (yield* outbox.listByCommandId(requestId)).some(
              (effect) => effect.request.type === "thread-title.generate",
            ),
            generates,
            key,
          );
        }
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("arms and clears the regeneration marker through metadata commands", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const threadId = yield* createThread({
          command: "command:title:arm:create",
          thread: "thread:title:arm",
        });

        const firstRequest = yield* armRegeneration({ command: "command:title:arm:1", threadId });
        const armed = yield* threads.getThreadProjection(threadId);
        assert.equal(armed.thread.titleRegeneration?.requestId, firstRequest);
        assert.deepEqual(
          (yield* outbox.listByCommandId(firstRequest)).map((effect) => effect.request),
          [{ type: "thread-title.generate", kind: { type: "regenerate" } }],
        );

        yield* threads.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:title:arm:abandon"),
          threadId,
          regenerateTitle: false,
        });
        const abandoned = yield* threads.getThreadProjection(threadId);
        assert.isNotOk(abandoned.thread.titleRegeneration);

        const vagueRequest = yield* armRegeneration({ command: "command:title:arm:2", threadId });
        yield* threads.dispatch({
          type: "thread.title.regeneration.complete",
          commandId: CommandId.make("command:title:arm:vague"),
          threadId,
          requestId: vagueRequest,
          needsRefinement: true,
        });
        const vague = yield* threads.getThreadProjection(threadId);
        assert.isTrue(vague.thread.titleNeedsRefinement);
        yield* threads.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:title:arm:rename"),
          threadId,
          title: "Manual title",
        });
        const renamed = yield* threads.getThreadProjection(threadId);
        assert.equal(renamed.thread.title, "Manual title");
        assert.isNotOk(renamed.thread.titleRegeneration);
        assert.isNotOk(renamed.thread.titleNeedsRefinement);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("lands the regenerated title from the conversation digest", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        generateTitle: () => Effect.succeed({ title: "Fresh title" }),
      });
      const fs = yield* FileSystem.FileSystem;
      const existingWorktree = yield* fs.makeTempDirectoryScoped({ prefix: "title-worktree-" });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const cases = [
          { name: "removed", worktreePath: "/repo-worktrees/removed-by-cleanup", cwd: "/repo" },
          { name: "existing", worktreePath: existingWorktree, cwd: existingWorktree },
        ];
        for (const [index, testCase] of cases.entries()) {
          const threadId = yield* createThread({
            command: `command:title:landing:${testCase.name}:create`,
            thread: `thread:title:landing:${testCase.name}`,
            worktreePath: testCase.worktreePath,
          });
          yield* dispatchUserMessage({
            command: `command:title:landing:${testCase.name}:message`,
            threadId,
            text: "Investigate the flaky login test",
          });
          const requestId = yield* armRegeneration({
            command: `command:title:landing:${testCase.name}:1`,
            threadId,
          });

          yield* titleRegeneration.execute({ threadId, requestId, kind: { type: "regenerate" } });

          const call = harness.generateThreadTitle.mock.calls[index]?.[0];
          assert.equal(call?.previousTitle, "Seed title");
          assert.equal(call?.cwd, testCase.cwd);
          assert.include(call?.message, "USER:\nInvestigate the flaky login test");
          const projection = yield* threads.getThreadProjection(threadId);
          assert.equal(projection.thread.title, "Fresh title");
          assert.isNotOk(projection.thread.titleRegeneration);
          assert.deepInclude(projection.thread.lastTitleRegeneration, {
            requestId,
            status: "renamed",
          });
        }
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([{ name: "its first message", followUp: true }])(
    "titles a fork with $name from the source history up to the fork point",
    ({ followUp }) =>
      Effect.gen(function* () {
        const harness = makeHarness();
        yield* Effect.gen(function* () {
          const threads = yield* ThreadManagement.ThreadManagementService;
          const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
          const { forkThreadId } = yield* forkSeededSource("thread:title:fork");
          const requestId = CommandId.make("command:title:fork:request");
          const messageId = MessageId.make("command:title:fork:request:message");
          if (followUp) {
            yield* threads.dispatch({
              type: "message.dispatch",
              commandId: requestId,
              threadId: forkThreadId,
              messageId,
              text: "Try SQLite instead",
              titleSeed: "Try SQLite instead",
              attachments: [],
              modelSelection,
              dispatchMode: { type: "defer_start" },
              createdBy: "user",
              creationSource: "web",
            });
          } else {
            yield* armRegeneration({ command: requestId, threadId: forkThreadId });
          }

          yield* titleRegeneration.execute({
            threadId: forkThreadId,
            requestId,
            kind: followUp ? { type: "initial", messageId } : { type: "regenerate" },
          });

          const call = harness.generateThreadTitle.mock.calls[0]?.[0];
          assert.equal(call?.message, followUp ? "Try SQLite instead" : "");
          assert.equal(call?.forkSource?.title, "Seed title");
          assert.include(call?.forkSource?.history, "Move session storage from Redis to Postgres");
          assert.include(call?.forkSource?.history, "Sessions now persist in the Postgres");
          assert.notInclude(call?.forkSource?.history, "Later work the fork never saw");
          assert.notInclude(call?.forkSource?.history, "Rolled back attempt");
          const fork = yield* threads.getThreadRecords(forkThreadId, []);
          assert.equal(fork.thread.title, "Generated title");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("clears the marker, keeps the title, and queues a retry when generation fails", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        generateTitle: () =>
          Effect.fail(
            new TextGenerationError({
              operation: "generateThreadTitle",
              detail:
                "Codex CLI command failed: OpenAI Codex\nuser\nConversation text\nmodel unavailable\n",
            }),
          ),
      });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:failure:create",
          thread: "thread:title:failure",
        });
        yield* dispatchUserMessage({
          command: "command:title:failure:message",
          threadId,
          text: "Some conversation",
        });
        const requestId = yield* armRegeneration({ command: "command:title:failure:1", threadId });

        yield* titleRegeneration.execute({ threadId, requestId, kind: { type: "regenerate" } });

        assert.equal(harness.generateThreadTitle.mock.calls.length, 1);
        const projection = yield* threads.getThreadProjection(threadId);
        assert.equal(projection.thread.title, "Seed title");
        assert.isNotOk(projection.thread.titleRegeneration);
        assert.deepInclude(projection.thread.lastTitleRegeneration, {
          requestId,
          status: "failed",
          message: "model unavailable",
        });
        // A retryable failure marks the thread so the next completed run regenerates the title
        // instead of keeping the seed forever.
        assert.equal(projection.thread.titleNeedsRefinement, true);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("retries an initial title after a transient failure", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        generateTitle: () =>
          Effect.fail(
            new TextGenerationError({
              operation: "generateThreadTitle",
              detail: "Codex CLI request timed out.",
            }),
          ),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:timeout:create",
          thread: "thread:title:timeout",
        });
        yield* dispatchUserMessage({
          command: "command:title:timeout:message",
          threadId,
          text: "Fix the flaky login test",
        });
        const requestId = yield* armRegeneration({ command: "command:title:timeout", threadId });
        const messageId = MessageId.make("command:title:timeout:message:message");

        const fiber = yield* Effect.forkChild(
          service.execute({ threadId, requestId, kind: { type: "initial", messageId } }),
        );
        yield* TestClock.adjust("1 minute");
        yield* Fiber.join(fiber);

        assert.equal(harness.generateThreadTitle.mock.calls.length, 3);
        // Exhausting the initial retries records the failure and marks the thread for a
        // regenerate at the next completed run instead of leaving the seed in place.
        const threads = yield* ThreadManagement.ThreadManagementService;
        const projection = yield* threads.getThreadProjection(threadId);
        assert.equal(projection.thread.titleNeedsRefinement, true);
        assert.deepInclude(projection.thread.lastTitleRegeneration, {
          requestId,
          status: "failed",
        });
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("clears the initial title marker within a minute when the provider hangs", () =>
    Effect.gen(function* () {
      // Text generation runners give up on their own only after 180 seconds.
      const harness = makeHarness({
        generateTitle: () =>
          Effect.sleep("180 seconds").pipe(
            Effect.andThen(
              Effect.fail(
                new TextGenerationError({
                  operation: "generateThreadTitle",
                  detail: "Codex CLI request timed out.",
                }),
              ),
            ),
          ),
      });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:hang:create",
          thread: "thread:title:hang",
        });
        yield* dispatchUserMessage({
          command: "command:title:hang:message",
          threadId,
          text: "Fix the flaky login test",
        });
        const requestId = yield* armRegeneration({ command: "command:title:hang", threadId });
        const messageId = MessageId.make("command:title:hang:message:message");

        const fiber = yield* Effect.forkChild(
          service.execute({ threadId, requestId, kind: { type: "initial", messageId } }),
        );
        yield* TestClock.adjust("1 minute");
        const projection = yield* threads.getThreadProjection(threadId);
        yield* Fiber.interrupt(fiber);

        assert.isNotOk(projection.thread.titleRegeneration);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect.each(["lands first", "lands after the run completes"] as const)(
    "keeps the seed title for a vague first message, then titles the conversation when the title $0",
    (order) =>
      Effect.gen(function* () {
        const harness = makeHarness({
          generateTitle: (input) =>
            Effect.succeed(
              input.previousTitle === undefined
                ? { title: "Unexplained screenshot question", needsRefinement: true }
                : { title: "Fix the login redirect" },
            ),
        });
        yield* Effect.gen(function* () {
          const threads = yield* ThreadManagement.ThreadManagementService;
          const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
          const eventSink = yield* EventSink.EventSinkV2;
          const threadId = yield* createThread({
            command: "command:title:refine:create",
            thread: "thread:title:refine",
          });
          yield* dispatchUserMessage({
            command: "command:title:refine:message",
            threadId,
            text: "fix this",
          });
          const initialRequestId = yield* armRegeneration({
            command: "command:title:refine",
            threadId,
          });
          const landInitialTitle = service.execute({
            threadId,
            requestId: initialRequestId,
            kind: {
              type: "initial",
              messageId: MessageId.make("command:title:refine:message:message"),
            },
          });
          const run = (yield* threads.getThreadProjection(threadId)).runs[0]!;
          const now = yield* DateTime.now;
          const completeRun = eventSink.write({
            events: [
              messageUpdatedEvent(
                "title:refine:reply",
                makeMessage(threadId, MessageId.make("title:refine:reply"), now, {
                  runId: run.id,
                  role: "assistant",
                  text: "The login redirect drops the return path.",
                  createdBy: "agent",
                  creationSource: "provider",
                }),
              ),
              runEvent("title:refine:completed", "run.updated", {
                ...run,
                status: "completed",
                startedAt: now,
                completedAt: now,
              }),
            ],
          });

          if (order === "lands first") {
            yield* landInitialTitle;
            const { thread } = yield* threads.getThreadProjection(threadId);
            assert.equal(thread.title, "Seed title");
            assert.isNotOk(thread.titleRegeneration);
            yield* completeRun;
          } else {
            yield* completeRun;
            yield* landInitialTitle;
          }

          const armed = yield* threads
            .streamStoredEventsFrom({
              threadId,
              afterSequence: 0,
              eventType: "thread.metadata-updated",
            })
            .pipe(
              Stream.filterMap(({ event }) =>
                event.type === "thread.metadata-updated" &&
                event.payload.titleRegeneration != null &&
                event.payload.titleRegeneration.requestId !== initialRequestId
                  ? Result.succeed(event.payload.titleRegeneration.requestId)
                  : Result.failVoid,
              ),
              Stream.runHead,
            );
          const requestId = Option.getOrThrow(armed);
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          assert.deepEqual(
            (yield* outbox.listByCommandId(requestId)).map((effect) => effect.request),
            [{ type: "thread-title.generate", kind: { type: "regenerate" } }],
          );
          yield* service.execute({ threadId, requestId, kind: { type: "regenerate" } });

          const { thread } = yield* threads.getThreadProjection(threadId);
          assert.equal(thread.title, "Fix the login redirect");
          assert.include(
            harness.generateThreadTitle.mock.calls[1]?.[0]?.message,
            "The login redirect drops the return path.",
          );
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("does not queue a retry when the provider refuses generation", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        generateTitle: () =>
          Effect.fail(
            new TextGenerationError({
              operation: "generateThreadTitle",
              detail: "Codex CLI request failed: 401 Unauthorized",
            }),
          ),
      });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:refusal:create",
          thread: "thread:title:refusal",
        });
        yield* dispatchUserMessage({
          command: "command:title:refusal:message",
          threadId,
          text: "Some conversation",
        });
        const requestId = yield* armRegeneration({
          command: "command:title:refusal:1",
          threadId,
        });

        yield* service.execute({ threadId, requestId, kind: { type: "regenerate" } });

        assert.equal(harness.generateThreadTitle.mock.calls.length, 1);
        const { thread } = yield* threads.getThreadProjection(threadId);
        assert.equal(thread.title, "Seed title");
        assert.isTrue(thread.titleNeedsRefinement !== true);
        assert.deepInclude(thread.lastTitleRegeneration, {
          requestId,
          status: "failed",
        });
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("keeps a fit title verbatim and renames only on an unfit verdict", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        generateTitle: (input) =>
          Effect.succeed(
            input.previousTitle === "Session connectivity test"
              ? { title: "Monitor and robot vacuum shopping", verdict: "unfit" as const }
              : input.previousTitle === "Ultra-fast Android UI interaction"
                ? { title: "Fast Android interactions", verdict: "fit" as const }
                : { title: "Fleet orchestration", verdict: "fit" as const },
          ),
      });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const regenerate = Effect.fn("test.regenerate")(function* (input: {
          readonly key: string;
          readonly previousTitle: string;
          readonly text: string;
        }) {
          const threadId = yield* createThread({
            command: `command:title:verdict:${input.key}:create`,
            thread: `thread:title:verdict:${input.key}`,
          });
          yield* threads.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make(`command:title:verdict:${input.key}:rename`),
            threadId,
            title: input.previousTitle,
          });
          yield* dispatchUserMessage({
            command: `command:title:verdict:${input.key}:message`,
            threadId,
            text: input.text,
          });
          const requestId = yield* armRegeneration({
            command: `command:title:verdict:${input.key}:1`,
            threadId,
          });

          yield* service.execute({ threadId, requestId, kind: { type: "regenerate" } });
          return yield* threads.getThreadProjection(threadId);
        });

        // The live fixtures behind the verdict gate: rewording a fit title is the bug.
        const orchestrator = yield* regenerate({
          key: "orchestrator",
          previousTitle: "Orchestrator",
          text: "Keep coordinating the fleet rollout",
        });
        assert.equal(orchestrator.thread.title, "Orchestrator");
        assert.deepInclude(orchestrator.thread.lastTitleRegeneration, { status: "unchanged" });

        const launch = yield* regenerate({
          key: "launch",
          previousTitle: "Ultra-fast Android UI interaction",
          text: "Make the same speed work on all platforms",
        });
        assert.equal(launch.thread.title, "Ultra-fast Android UI interaction");
        assert.deepInclude(launch.thread.lastTitleRegeneration, { status: "unchanged" });

        const drifted = yield* regenerate({
          key: "drifted",
          previousTitle: "Session connectivity test",
          text: "Price robot vacuum docks and monitor mounts",
        });
        assert.equal(drifted.thread.title, "Monitor and robot vacuum shopping");
        assert.deepInclude(drifted.thread.lastTitleRegeneration, { status: "renamed" });
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});
