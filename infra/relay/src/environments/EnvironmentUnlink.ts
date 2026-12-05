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

export const finishRevokedInboxCleanup = Effect.fn("relay.environment_link.finish_inbox_cleanup")(
  function* (
    key: { readonly userId: string; readonly environmentId: string },
    cleanup: EnvironmentLinks.RevokedEnvironmentCleanup | null,
  ) {
    if (!cleanup?.inboxKey) return;
    const inbox = yield* HookInbox.HookInbox;
    yield* inbox.clear({ endpointKey: cleanup.inboxKey, receivedThrough: cleanup.revokedAt });
    const links = yield* EnvironmentLinks.EnvironmentLinks;
    yield* links.completeInboxCleanup({ ...key, revokedAt: cleanup.revokedAt });
  },
);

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
        const link = yield* links.getForUser(key);
        if (input.cleanupOnly && link !== null) {
          return yield* new EnvironmentCleanupConflict();
        }

        const target =
          link !== null || input.forceDisconnect ? yield* provider.prepareDeprovision(key) : null;
        let unlinked = false;
        if (link !== null) {
          const inboxKey =
            target && input.managedEndpointNamespace
              ? HeldHooks.endpointKeyForTunnelName(
                  input.managedEndpointNamespace,
                  target.tunnelName,
                )
              : null;
          const credentials = yield* EnvironmentCredentials.EnvironmentCredentials;
          unlinked = yield* transactions.withTransaction(
            Effect.gen(function* () {
              const revoked = yield* links.revokeForUser({
                ...key,
                linkRevision: link.linkRevision,
                allocationId: target?.allocationId ?? null,
                inboxKey,
              });
              if (revoked) {
                yield* credentials.revokeForEnvironmentPublicKey({
                  environmentId: link.environmentId,
                  environmentPublicKey: link.environmentPublicKey,
                });
              }
              return revoked;
            }),
          );
          if (!unlinked) return false;
        }

        const cleanup = yield* links.getRevokedCleanup(key);
        yield* finishRevokedInboxCleanup(key, cleanup);
        // Only account deletion may remove an allocation that has no recorded revocation.
        const legacyTarget =
          cleanup?.legacy && !input.forceDisconnect
            ? yield* provider.prepareDeprovision({
                ...key,
                provisionedBeforeRevocation: cleanup.revokedAt,
              })
            : null;
        const allocationId = input.forceDisconnect
          ? target?.allocationId
          : (cleanup?.allocationId ?? legacyTarget?.allocationId);
        if (allocationId == null) return unlinked;
        const cleanupTarget =
          link !== null || input.forceDisconnect
            ? target
            : (legacyTarget ?? (yield* provider.prepareDeprovision(key)));
        if (cleanupTarget?.allocationId !== allocationId) return unlinked;

        // A revoked host can still be connected, which prevents Cloudflare from deleting its tunnel.
        const forceDisconnect = input.forceDisconnect === true || input.cleanupOnly === true;
        const teardown = { ...key, forceDisconnect, requireNoActiveLink: true };
        if (yield* provider.deprovision({ ...teardown, target: cleanupTarget })) return unlinked;

        const retryTarget = yield* provider.prepareDeprovision(
          legacyTarget && cleanup
            ? { ...key, provisionedBeforeRevocation: cleanup.revokedAt }
            : key,
        );
        if ((yield* links.getForUser(key)) !== null) {
          if (input.cleanupOnly) return yield* new EnvironmentCleanupConflict();
          return unlinked;
        }
        if (
          retryTarget?.allocationId === allocationId &&
          !(yield* provider.deprovision({ ...teardown, target: retryTarget }))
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
