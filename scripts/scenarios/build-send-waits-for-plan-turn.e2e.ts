import { CommandId, MessageId, ThreadId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "A message sent in Build mode waits for the running Plan turn",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo");
    // Replay advertises only its default until discovery publishes the named recordings.
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        yield* client.subscribeServerConfig({}).pipe(
          Stream.filter((event) => {
            const providers =
              event.type === "snapshot"
                ? event.config.providers
                : event.type === "providerStatuses"
                  ? event.payload.providers
                  : [];
            return providers.some(
              (provider) =>
                provider.instanceId === "devReplay" &&
                provider.models.some((model) => model.slug === "showcase"),
            );
          }),
          Stream.runHead,
        );
      }).pipe(Effect.scoped, Effect.timeout("30 seconds")),
    );
    // The showcase recording streams for several seconds, long enough to send into its turn.
    const thread = await t3.thread({
      project,
      title: "Plan first",
      messages: ["Show me around"],
      model: "showcase",
    });
    const threadId = ThreadId.make(thread.threadId);
    await t3.open(thread);
    const composer = screen.getByRole("textbox");
    await composer.tap();
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        yield* client["orchestration.dispatchCommand"]({
          type: "thread.interaction-mode.set",
          commandId: CommandId.make("scenario:plan-turn-mode"),
          threadId,
          interactionMode: "plan",
        });
        yield* client["orchestration.dispatchCommand"]({
          type: "message.dispatch",
          commandId: CommandId.make("scenario:plan-turn-start"),
          threadId,
          messageId: MessageId.make("scenario:plan-turn-start"),
          createdBy: "user",
          creationSource: "web",
          text: "Show me again",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
      }).pipe(Effect.scoped),
    );
    // A send into a turn that has not started at the provider queues on any code. The seeded turn
    // replays the same recording, so the server says when this turn runs in Plan.
    await expect
      .poll(() =>
        runPromise(
          Effect.gen(function* () {
            const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
            const projection = yield* client["orchestration.getThreadProjection"]({ threadId });
            return projection.providerTurns.some(
              (turn) =>
                turn.status === "running" &&
                projection.attempts.some(
                  (attempt) =>
                    attempt.id === turn.runAttemptId &&
                    attempt.startedModes?.interactionMode === "plan",
                ),
            );
          }).pipe(Effect.scoped),
        ),
      )
      .toBe(true);

    // The composer saves Build mode with its send.
    await composer.pressSequentially("Build it");
    await composer.press("Enter");
    await app.screenshot("build-send");
    await expect(screen.getByRole("button", "Edit queued message")).toBeVisible();
  },
);
