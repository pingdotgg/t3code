import { assert, it } from "@effect/vitest";
import { BotId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ThreadTitleGenerationInput } from "@t3tools/provider-core/server/textGeneration";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as BotActivity from "./BotActivity.ts";
import * as BotThreads from "./BotThreads.ts";

const projectId = ProjectId.make("project-1");
const botThread = ThreadId.make("thread:bot:1");
const plainThread = ThreadId.make("thread-plain");
const at = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");

const runEvent = (
  threadId: ThreadId,
  run: { readonly id: string; readonly ordinal: number; readonly status: string },
) =>
  ({
    type: "run.updated",
    threadId,
    payload: {
      id: RunId.make(run.id),
      ordinal: run.ordinal,
      status: run.status,
      userMessageId: MessageId.make(`user:${run.id}`),
    },
  }) as unknown as OrchestrationV2DomainEvent;

const message = (role: "user" | "assistant", id: string, runId: string, text: string) => ({
  id: MessageId.make(id),
  role,
  runId: RunId.make(runId),
  text,
  streaming: false,
  createdAt: at,
});

interface World {
  readonly commands: Ref.Ref<Array<OrchestrationV2ServerCommand>>;
  readonly prompts: Ref.Ref<Array<ThreadTitleGenerationInput>>;
  readonly title: Ref.Ref<string>;
}

const setup = (
  generate: (
    input: ThreadTitleGenerationInput,
    world: World,
  ) => Effect.Effect<string, TextGenerationError>,
  options?: { readonly ownerChat?: boolean },
) =>
  Effect.gen(function* () {
    const world: World = {
      commands: yield* Ref.make<Array<OrchestrationV2ServerCommand>>([]),
      prompts: yield* Ref.make<Array<ThreadTitleGenerationInput>>([]),
      title: yield* Ref.make("Helper"),
    };
    const messages = [
      message("user", "user:run-1", "run-1", "check my inbox"),
      message("assistant", "reply-1", "run-1", "You have 2 urgent client emails from Acme."),
      message("user", "user:run-2", "run-2", "draft a reply to Acme"),
    ];
    const layer = BotActivity.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSettings.layerTest({}),
          Layer.mock(TextGeneration.TextGeneration)({
            generateThreadTitle: (input) =>
              Ref.update(world.prompts, (all) => [...all, input]).pipe(
                Effect.andThen(generate(input, world)),
                Effect.map((title) => ({ title })),
              ),
          }),
          Layer.mock(BotThreads.BotThreads)({
            forThread: (threadId) =>
              Effect.succeed(
                threadId === botThread
                  ? ({
                      botId: BotId.make("bot-1"),
                      name: "Helper",
                      ...(options?.ownerChat === undefined ? {} : { ownerChat: options.ownerChat }),
                    } as never)
                  : undefined,
              ),
          }),
          Layer.mock(ProjectStore.ProjectStoreV2)({
            get: () => Effect.succeedSome({ workspaceRoot: "/repo" } as never),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            findThread: (threadId) =>
              Ref.get(world.title).pipe(Effect.map((title) => ({ id: threadId, title }) as never)),
            getThreadRecords: ((
              _threadId: ThreadId,
              _fields: ReadonlyArray<string>,
              filter?: ProjectionStore.ProjectionRecordFilter,
            ) =>
              Effect.succeed({
                thread: { projectId, worktreePath: "/brain" },
                messages: messages.filter(
                  (candidate) =>
                    (filter?.messageIds === undefined ||
                      filter.messageIds.includes(candidate.id)) &&
                    (filter?.messageRunIds === undefined ||
                      filter.messageRunIds.includes(candidate.runId)) &&
                    (filter?.messageRoles === undefined ||
                      filter.messageRoles.includes(candidate.role)),
                ),
              })) as never,
          }),
          Layer.mock(Orchestrator.OrchestratorV2)({
            dispatch: (command) =>
              Ref.update(world.commands, (all) => [...all, command]).pipe(
                Effect.andThen(
                  command.type === "thread.metadata.update" && command.title !== undefined
                    ? Ref.set(world.title, command.title)
                    : Effect.void,
                ),
                Effect.as({ sequence: 1 } as never),
              ),
            streamDomainEvents: Stream.empty,
          }),
        ),
      ),
    );
    const activity = yield* BotActivity.BotActivity.pipe(Effect.provide(layer));
    const titles = Ref.get(world.commands).pipe(
      Effect.map((all) =>
        all.flatMap((command) =>
          command.type === "thread.metadata.update" && command.title !== undefined
            ? [command.title]
            : [],
        ),
      ),
    );
    return { activity, world, titles };
  });

it.effect("a bot turn's start and finish each set its thread's title, once per status", () =>
  Effect.gen(function* () {
    const { activity, world, titles } = yield* setup((input) =>
      Effect.succeed(
        input.message.includes("reply (excerpt)")
          ? "Found 2 urgent client emails."
          : '"Checking your inbox"',
      ),
    );
    yield* activity.observe(runEvent(botThread, { id: "run-1", ordinal: 1, status: "starting" }));
    yield* activity.observe(runEvent(botThread, { id: "run-1", ordinal: 1, status: "running" }));
    yield* activity.observe(runEvent(botThread, { id: "run-1", ordinal: 1, status: "completed" }));
    yield* activity.observe(runEvent(botThread, { id: "run-1", ordinal: 1, status: "completed" }));

    assert.deepStrictEqual(yield* titles, ["Checking your inbox", "Found 2 urgent client emails"]);
    const prompts = yield* Ref.get(world.prompts);
    assert.strictEqual(prompts.length, 2);
    assert.strictEqual(prompts[0]!.message, "check my inbox");
    assert.strictEqual(prompts[0]!.cwd, "/brain");
    assert.include(prompts[0]!.instructions ?? "", "-ing verb");
    assert.include(prompts[1]!.message, "2 urgent client emails from Acme");
  }),
);

it.effect("a follow-up typed into the bot thread gets its own status", () =>
  Effect.gen(function* () {
    const { activity, titles } = yield* setup((input) =>
      Effect.succeed(
        input.message.startsWith("draft") ? "Drafting Acme reply" : "Checking your inbox",
      ),
    );
    yield* activity.observe(runEvent(botThread, { id: "run-1", ordinal: 1, status: "running" }));
    yield* activity.observe(runEvent(botThread, { id: "run-2", ordinal: 2, status: "running" }));
    // A late update from the earlier turn does not take the line back.
    yield* activity.observe(runEvent(botThread, { id: "run-1", ordinal: 1, status: "running" }));

    assert.deepStrictEqual(yield* titles, ["Checking your inbox", "Drafting Acme reply"]);
  }),
);

it.effect("a turn's start status that answers after its finish is dropped", () =>
  Effect.gen(function* () {
    const asked = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const { activity, titles } = yield* setup((input) =>
      input.message.includes("reply (excerpt)")
        ? Effect.succeed("Found 2 urgent client emails")
        : Deferred.succeed(asked, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as("Checking your inbox"),
          ),
    );
    const start = yield* Effect.forkChild(
      activity.observe(runEvent(botThread, { id: "run-1", ordinal: 1, status: "running" })),
    );
    yield* Deferred.await(asked);
    yield* activity.observe(runEvent(botThread, { id: "run-1", ordinal: 1, status: "completed" }));
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(start);

    assert.deepStrictEqual(yield* titles, ["Found 2 urgent client emails"]);
  }),
);

it.effect("other threads and a failing text generation model change nothing", () =>
  Effect.gen(function* () {
    const { activity, world, titles } = yield* setup(() =>
      Effect.fail(
        new TextGenerationError({ operation: "generateThreadTitle", detail: "No model." }),
      ),
    );
    yield* activity.observe(runEvent(plainThread, { id: "run-1", ordinal: 1, status: "running" }));
    assert.strictEqual((yield* Ref.get(world.prompts)).length, 0);

    yield* activity.observe(runEvent(botThread, { id: "run-1", ordinal: 1, status: "running" }));
    assert.strictEqual((yield* Ref.get(world.prompts)).length, 1);
    assert.deepStrictEqual(yield* titles, []);
  }),
);

it.effect("never sends internal assistant notes to title generation on tool-only owner chats", () =>
  Effect.gen(function* () {
    const { activity, world, titles } = yield* setup(() => Effect.succeed("Should not happen"), {
      ownerChat: true,
    });
    yield* activity.observe(runEvent(botThread, { id: "run-1", ordinal: 1, status: "completed" }));
    assert.strictEqual((yield* Ref.get(world.prompts)).length, 0);
    assert.deepStrictEqual(yield* titles, []);
  }),
);
