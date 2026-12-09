import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Binding from "alchemy/Binding";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";

export interface AnalyticsToken {
  readonly accountId: Effect.Effect<string>;
  readonly value: Effect.Effect<Redacted.Redacted<string>>;
}

export interface AnalyticsTokenService extends Binding.Service<
  AnalyticsTokenService,
  "T3CodeRelay.AnalyticsToken",
  () => Effect.Effect<AnalyticsToken, never, Cloudflare.Worker | Cloudflare.CloudflareEnvironment>
> {}

/** Read access to the account's GraphQL Analytics, for Hyperdrive pool sizes. */
export const AnalyticsToken = Binding.Service<AnalyticsTokenService>("T3CodeRelay.AnalyticsToken");

// Adds a policy to the Worker's scoped token, the same token the tunnel binding uses.
export const AnalyticsTokenBinding = Layer.effect(
  AnalyticsToken,
  Effect.gen(function* () {
    const Token = yield* Cloudflare.ApiToken.AccountApiToken;
    const env = yield* Cloudflare.CloudflareEnvironment;
    return Effect.fn(function* () {
      const ctx = yield* Cloudflare.Worker;
      const token = yield* Token(`${ctx.LogicalId}Token`);
      if (!globalThis.__ALCHEMY_RUNTIME__) {
        const { accountId } = yield* env;
        yield* token.bind("T3CodeRelay.AnalyticsToken", {
          policies: [
            {
              effect: "allow",
              permissionGroups: ["Account Analytics Read"],
              resources: { [`com.cloudflare.api.account.${accountId}`]: "*" },
            },
          ],
        });
      }
      return { accountId: yield* token.accountId, value: yield* token.value };
    });
  }),
);
