import { SecretProviderId, type SecretReference } from "@t3tools/contracts/secretReference";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Settings from "../serverSettings.ts";
import * as ThreadPageToken from "./ThreadPageToken.ts";

export const TOKEN_REFERENCE: SecretReference = {
  provider: SecretProviderId.make("vault"),
  reference: "op://Agents/ThreadPage/credential",
};

/**
 * A secret provider holding `vault.token`, cached like the real resolver: a read reaches the
 * vault (and counts) only after `invalidate`, or on the first read. While `vault.gate` is set,
 * a read that reaches the vault waits for it.
 */
export function fakeVault(token: string | undefined) {
  const vault: {
    token: string | undefined;
    reads: number;
    gate: Deferred.Deferred<void> | undefined;
  } = {
    token,
    reads: 0,
    gate: undefined,
  };
  const cache = new Map<string, string | undefined>();
  const resolver = SecretResolver.SecretResolver.of({
    label: (provider) => Effect.succeed(provider),
    read: (references) =>
      Effect.forEach(references, ({ reference }) =>
        Effect.gen(function* () {
          if (!cache.has(reference)) {
            vault.reads += 1;
            if (vault.gate !== undefined) yield* Deferred.await(vault.gate);
            cache.set(reference, reference === TOKEN_REFERENCE.reference ? vault.token : undefined);
          }
          return cache.get(reference);
        }),
      ),
    invalidate: (references) =>
      Effect.sync(() => {
        if (references === undefined) cache.clear();
        else for (const { reference } of references) cache.delete(reference);
      }),
    readFailureHint: () => Effect.undefined,
    refreshUnattended: () => Effect.succeedNone,
  });
  return { vault, resolver };
}

/** The token service over test settings saving `apiToken`, reading references from `resolver`. */
export const tokenLayer = (
  apiToken: string | SecretReference,
  resolver: SecretResolver.SecretResolver["Service"] = fakeVault(undefined).resolver,
) =>
  ThreadPageToken.layer.pipe(
    Layer.provideMerge(Settings.ServerSettingsService.layerTest({ threadPage: { apiToken } })),
    Layer.provide(Layer.succeed(SecretResolver.SecretResolver, resolver)),
  );
