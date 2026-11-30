import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as RelayDb from "../db.ts";
import * as HeldHooks from "../hooks/HeldHooks.ts";
import * as HookInbox from "../hooks/HookInbox.ts";
import * as EnvironmentCredentials from "./EnvironmentCredentials.ts";
import * as EnvironmentLinks from "./EnvironmentLinks.ts";
import * as ManagedEndpointProvider from "./ManagedEndpointProvider.ts";

export class EnvironmentCleanupConflict extends Schema.TaggedError<EnvironmentCleanupConflict>()(
  "EnvironmentCleanupConflict",
  {},
) {}

export const unlinkEnvironmentRecord = Effect.fn("relay.api.client.unlinkEnvironmentRecord")(
  function* (input: {
    readonly userId: string;
    readonly environmentId: string;
    readonly managedEndpointNamespace?: string | undefined;
    readonly forceDisconnect?: boolean;
    readonly cleanupOnly?: boolean | undefined;
  }) {
    const links = yield* EnvironmentLinks.EnvironmentLinks;
    const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
    const transactions = yield* RelayDb.RelayTransactions;
    const key = { userId: input.userId, environmentId: input.environmentId };

    return yield* transactions.withEnvironmentLinkLock(
      key,
      Effect.gen(function* () {
        const target = yield* provider.prepareDeprovision(key);
        const link = yield* links.getForUser(key);
        if (input.cleanupOnly && link !== null) {
          return yield* new EnvironmentCleanupConflict();
        }

        let unlinked = false;
        if (link !== null) {
          const credentials = yield* EnvironmentCredentials.EnvironmentCredentials;
          unlinked = yield* transactions.withTransaction(
            Effect.gen(function* () {
              const revoked = yield* links.revokeForUser(key);
              if (revoked) {
                yield* credentials.revokeForEnvironmentPublicKey({
                  environmentId: link.environmentId,
                  environmentPublicKey: link.environmentPublicKey,
                });
              }
              return revoked;
            }),
          );
        }

        // Clear before teardown can fail: a later link under another key shares this inbox.
        const endpointKey =
          !input.cleanupOnly && target && input.managedEndpointNamespace
            ? HeldHooks.endpointKeyForTunnelName(input.managedEndpointNamespace, target.tunnelName)
            : null;
        if (endpointKey !== null) {
          const inbox = yield* HookInbox.HookInbox;
          yield* inbox.clear({ endpointKey }).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Could not clear held webhook requests", {
                environmentId: input.environmentId,
                errorTag: error._tag,
              }),
            ),
          );
        }

        // A revoked host can still be connected, which prevents Cloudflare from deleting its tunnel.
        const forceDisconnect = input.forceDisconnect === true || input.cleanupOnly === true;
        if (yield* provider.deprovision({ ...key, target, forceDisconnect })) return unlinked;

        const retryTarget = yield* provider.prepareDeprovision(key);
        if ((yield* links.getForUser(key)) !== null) {
          if (input.cleanupOnly) return yield* new EnvironmentCleanupConflict();
          return unlinked;
        }
        if (
          retryTarget !== null &&
          !(yield* provider.deprovision({ ...key, target: retryTarget, forceDisconnect }))
        ) {
          return yield* new ManagedEndpointProvider.ManagedEndpointDeprovisioningFailed({
            ...key,
            stage: "claim-deprovision",
            cause: "Cleanup claim was superseded",
          });
        }
        return unlinked;
      }),
    );
  },
);
