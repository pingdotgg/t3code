import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "../Story.ts";
import { projectionOf } from "../ThreadCommands.ts";

describe("Regressions: runtime response provenance", () => {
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
