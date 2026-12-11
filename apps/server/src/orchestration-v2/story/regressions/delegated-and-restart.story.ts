import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "../Story.ts";
import { projectionOf } from "../ThreadCommands.ts";

/**
 * High-consequence regression guards migrated from DelegatedCompletionDelivery & RestartContinuation.
 */
describe("Regressions: Delegated Completion & Restart Recovery", () => {
  const autoContinueStory = Story.make({
    name: "delegated-restart-regressions-on",
    continueThreadsAfterServerUpdate: true,
  });

  const noContinueStory = Story.make({
    name: "delegated-restart-regressions-off",
    continueThreadsAfterServerUpdate: false,
  });

  it.effect(
    "[PR #15323] holds a restart-cancelled child for its continuation's result before waking the parent",
    () => {
      const parent = Thread.ref("hold-child-parent");
      const child = Thread.ref("hold-child-worker");
      return autoContinueStory(
        Story.runningTurn(parent, "delegate resilient worker"),
        Story.when(Thread.delegate(parent, "deep audit", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /deep audit/),
        Story.emit(Provider.turnCompleted(parent)),

        // Server restarts while child is running -> child continues; parent does NOT prematurely settle it.
        Story.reconcile("startup"),
        Story.turnStarts(child),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.status, "running");
          assert.equal(p.runs.length, 1);
        }),

        // Continuation finishes -> parent wakes with the continuation's result.
        Story.emit(Provider.assistantMessage(child, "RESUMED_AUDIT_RESULT")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /RESUMED_AUDIT_RESULT/),
        Story.emit(Provider.turnCompleted(parent)),
      );
    },
  );

  it.effect("[PR #15323] settles a restart-cancelled child when continuation is disabled", () => {
    const parent = Thread.ref("no-cont-child-parent");
    const child = Thread.ref("no-cont-child-worker");
    return noContinueStory(
      Story.runningTurn(parent, "delegate worker"),
      Story.when(Thread.delegate(parent, "work", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /work/),
      Story.emit(Provider.turnCompleted(parent)),

      // Restart with continuation disabled cancels child -> child settles and wakes parent.
      Story.reconcile("startup"),
      Story.turnStarts(parent),
      Story.emit(Provider.turnCompleted(parent)),
      Story.projection(parent, (p) => {
        assert.notEqual(p.subagents[0]?.status, "running");
      }),
    );
  });

  it.effect(
    "[PR #27222] chains continuation across repeated restarts and never duplicates or cancels a completed run",
    () => {
      const t1 = Thread.ref("chained-restart-cont");
      return autoContinueStory(
        Story.runningTurn(t1, "long analysis"),

        // First restart -> continuation #1 starts and is running when a second restart hits.
        Story.reconcile("startup"),
        Story.turnStarts(t1),

        // Second restart -> server chains continuation #2 cleanly and completes.
        Story.advance("1 second"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(Provider.turnCompleted(t1)),

        // Shutdown/startup after completion never cancels or duplicates the completed run.
        Story.advance("1 second"),
        Story.reconcile("shutdown"),
        Story.advance("1 second"),
        Story.reconcile("startup"),
        Story.runs(t1, ["cancelled", "cancelled", "completed"]),
      );
    },
  );

  const story = Story.make({
    name: "response-provenance",
    continueThreadsAfterServerUpdate: false,
  });

  for (const origin of [undefined, { createdBy: "agent", creationSource: "mcp" }] as const) {
    it.effect(`tracks a recovered child answer from ${origin?.createdBy ?? "unknown"}`, () => {
      const parent = Thread.ref("parent");
      const child = Thread.ref("child");
      return story(
        Story.runningTurn(parent, "delegate question"),
        Story.when(Thread.delegate(parent, "ask color", { as: child, completionWake: "always" })),
        Story.turnStarts(child),
        Story.emit(Provider.turnCompleted(parent)),
        Story.reconcile("startup"),
        Story.turnStarts(parent),
        Story.emit(Provider.turnCompleted(parent)),
        Story.emit({
          ...Provider.userInputRequest(child, { id: "color", responseMode: "message" }),
          build: (turn, ctx) =>
            Provider.userInputRequest(child, { id: "color", responseMode: "message" })
              .build(turn, ctx)
              .pipe(
                Effect.map((built) => ({
                  ...built,
                  events: built.events.map((event) =>
                    event.type === "turn_item.updated" &&
                    event.turnItem.type === "user_input_request"
                      ? {
                          ...event,
                          turnItem: {
                            ...event.turnItem,
                            questions: [
                              {
                                id: "color",
                                header: "Color",
                                question: "Which color?",
                                options: [],
                              },
                            ],
                          },
                        }
                      : event,
                  ),
                })),
              ),
        }),
        Story.when(Thread.respond(child, "color", { answers: { color: "Blue" }, ...origin })),
        Story.turnStarts(child, /Blue/),
        Story.projection(child, (p) => {
          const request = p.runtimeRequests.find((r) => r.id === "color");
          assert.equal(request?.status, "resolved");
          assert.deepEqual(request?.responseProvenance, origin);
          const message = p.messages.find((m) => m.id === "async-answer:color");
          assert.equal(message?.createdBy, origin?.createdBy ?? "system");
          assert.equal(message?.creationSource, origin?.creationSource ?? "server");
          assert.isDefined(p.runs.find((r) => r.userMessageId === message?.id)?.delegatedTaskId);
        }),
        Story.projection(parent, (p) => {
          assert.isTrue(p.subagents.some((t) => t.result === null));
        }),
        Story.emit({
          _tag: "ProviderEventBuilder",
          label: "provider callback without responder metadata",
          threadId: child,
          build: Effect.fn("Story.responseCallback")(function* (turn, ctx) {
            const p = yield* projectionOf(ctx.orchestrator, turn.threadId);
            const request = p.runtimeRequests.find((r) => r.id === "color")!;
            const { responseProvenance: _, ...runtimeRequest } = request;
            return {
              events: [
                { type: "runtime_request.updated" as const, driver: turn.driver, runtimeRequest },
              ],
              ingested: (event) =>
                event.type === "runtime-request.updated" && event.payload.id === "color",
            };
          }),
        }),
        Story.projection(child, (p) => {
          assert.deepEqual(
            p.runtimeRequests.find((r) => r.id === "color")?.responseProvenance,
            origin,
          );
        }),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent),
        Story.emit(Provider.turnCompleted(parent)),
      );
    });
  }
});
