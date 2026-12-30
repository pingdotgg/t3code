import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";

import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { SourceControlDrivers } from "./builtInDrivers.ts";

/** What the forge of a checkout adds to the environment of the agents working in it. */
export class AgentSourceControlEnvironment extends Context.Service<
  AgentSourceControlEnvironment,
  {
    readonly forCheckout: (
      cwd: string,
    ) => Effect.Effect<Readonly<Record<string, Redacted.Redacted<string>>>>;
  }
>()("t3/sourceControl/AgentSourceControlEnvironment") {}

const NONE: Readonly<Record<string, Redacted.Redacted<string>>> = {};
const none = AgentSourceControlEnvironment.of({
  forCheckout: Effect.fn("AgentSourceControlEnvironment.none")(function* () {
    return yield* Effect.succeed(NONE);
  }),
});

// Runtimes without source control, such as the CLI's, build the orchestration runtime too, so
// both services are optional here rather than requirements every such runtime must satisfy.
export const layer = Layer.effect(
  AgentSourceControlEnvironment,
  Effect.gen(function* () {
    const identities = yield* Effect.serviceOption(
      RepositoryIdentityResolver.RepositoryIdentityResolver,
    );
    const drivers = yield* Effect.serviceOption(SourceControlDrivers);
    if (Option.isNone(identities) || Option.isNone(drivers)) {
      return none;
    }
    const lastProvider = yield* Cache.make({
      capacity: 512,
      lookup: (_cwd: string) => Effect.succeed<SourceControlProviderKind | undefined>(undefined),
    });
    return AgentSourceControlEnvironment.of({
      forCheckout: Effect.fn("AgentSourceControlEnvironment.forCheckout")(function* (cwd) {
        // Git not answering is no sign that the checkout moved to another forge.
        const provider = yield* identities.value.resolve(cwd).pipe(
          Effect.map((identity) => identity?.provider),
          Effect.tap((kind) => Cache.set(lastProvider, cwd, kind)),
          Effect.catchTags({
            RepositoryIdentityUnavailableError: () => Cache.get(lastProvider, cwd),
          }),
        );
        if (provider === undefined) return NONE;
        const driver = yield* drivers.value.get(provider);
        if (driver?.agentEnvironment === undefined) return NONE;
        return yield* driver.agentEnvironment(cwd);
      }),
    });
  }),
);

/** For runtimes without source control, such as tests and the CLI. */
export const layerNone = Layer.succeed(AgentSourceControlEnvironment, none);
