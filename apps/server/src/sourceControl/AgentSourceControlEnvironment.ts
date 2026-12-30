import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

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
    // Whose variables a checkout last got, by label and without the values.
    const lastAccounts = new Map<string, Readonly<Record<string, Redacted.Redacted<string>>>>();
    const remember = (
      cwd: string,
      environment: Readonly<Record<string, Redacted.Redacted<string>>>,
    ) => {
      const accounts = Object.entries(environment).flatMap(([name, { label }]) =>
        label === undefined ? [] : [[name, Redacted.make("", { label })] as const],
      );
      lastAccounts.delete(cwd);
      if (accounts.length > 0) lastAccounts.set(cwd, Object.fromEntries(accounts));
      if (lastAccounts.size > REMEMBERED_CHECKOUTS) {
        lastAccounts.delete(lastAccounts.keys().next().value!);
      }
      return environment;
    };
    return AgentSourceControlEnvironment.of({
      forCheckout: Effect.fn("AgentSourceControlEnvironment.forCheckout")(function* (cwd) {
        // Git not answering says nothing about the account, so agents running as it are kept.
        const identity = yield* identities.value.resolve(cwd).pipe(Effect.option);
        if (Option.isNone(identity)) return lastAccounts.get(cwd) ?? NONE;
        // A checkout without a forge gets nothing from one.
        if (identity.value?.provider === undefined) return remember(cwd, NONE);
        const driver = yield* drivers.value.get(identity.value.provider);
        if (driver?.agentEnvironment === undefined) return remember(cwd, NONE);
        return remember(cwd, yield* driver.agentEnvironment(cwd));
      }),
    });
  }),
);

/** For runtimes without source control, such as tests and the CLI. */
export const layerNone = Layer.succeed(AgentSourceControlEnvironment, none);
