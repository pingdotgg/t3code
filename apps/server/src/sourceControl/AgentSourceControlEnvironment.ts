import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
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
const REMEMBERED_CHECKOUTS = 512;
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
    // The forge each checkout was last read as. Bounded: the oldest checkout is dropped.
    const lastProviders = new Map<string, SourceControlProviderKind>();
    return AgentSourceControlEnvironment.of({
      forCheckout: Effect.fn("AgentSourceControlEnvironment.forCheckout")(function* (cwd) {
        const identity = yield* identities.value.resolve(cwd).pipe(Effect.option);
        const provider = Option.isNone(identity)
          ? lastProviders.get(cwd)
          : identity.value?.provider;
        if (Option.isSome(identity)) {
          lastProviders.delete(cwd);
          if (provider !== undefined) lastProviders.set(cwd, provider);
          if (lastProviders.size > REMEMBERED_CHECKOUTS) {
            lastProviders.delete(lastProviders.keys().next().value!);
          }
        }
        // A checkout without a forge gets nothing from one.
        if (provider === undefined) return NONE;
        const driver = yield* drivers.value.get(provider);
        if (driver?.agentEnvironment === undefined) return NONE;
        // Git not answering says nothing about the account: the driver names its last one, read
        // against Settings and without a Git read of its own, so agents running as it are kept.
        return yield* driver.agentEnvironment(cwd, { repositoryUnread: Option.isNone(identity) });
      }),
    });
  }),
);

/** For runtimes without source control, such as tests and the CLI. */
export const layerNone = Layer.succeed(AgentSourceControlEnvironment, none);
