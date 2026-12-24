import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

/**
 * Prompts this client sent, by environment. Its own service so ComposerApi can report sends
 * without importing the star prompt, which imports the environment services ComposerApi is in.
 */
export class PromptsSent extends Context.Service<
  PromptsSent,
  {
    readonly record: (environmentId: EnvironmentId) => Effect.Effect<void>;
    readonly changes: Stream.Stream<EnvironmentId>;
  }
>()("@t3tools/web-effect/services/PromptsSent") {}

export const layer = Layer.effect(
  PromptsSent,
  Effect.gen(function* () {
    const sent = yield* PubSub.unbounded<EnvironmentId>();
    return {
      record: Effect.fn("PromptsSent.record")(function* (environmentId) {
        yield* PubSub.publish(sent, environmentId);
      }),
      changes: Stream.fromPubSub(sent),
    };
  }),
);
