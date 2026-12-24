/**
 * Unlinks sandbox links nobody has used for the retention period, so sandboxes that were linked
 * once (often since deleted) stop holding their account's tunnel slots. Only links an sbxctl
 * control plane made are sandbox links; links people made are never touched. An unlinked sandbox
 * pairs again the next time sbxctl links it.
 */
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { DEFAULT_SANDBOX_CONNECTION_RETENTION_DAYS } from "@t3tools/contracts/sandbox";

import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import { unlinkEnvironmentRecord } from "../http/Api.ts";
import * as EnvironmentCredentials from "./EnvironmentCredentials.ts";
import * as EnvironmentLinks from "./EnvironmentLinks.ts";

// The sweep runs every five minutes beside the other prune jobs. Each unlink is a few Cloudflare
// calls done one at a time, so a batch stays well inside its timeout and the Worker's six
// connections; 120 an hour clears an account's backlog within the hour.
export const STALE_SANDBOX_LINK_SWEEP_BATCH_SIZE = 10;

export interface StaleSandboxLinkSweepResult {
  readonly mode: RelayConfiguration.ManagedEndpointCleanupMode;
  readonly retentionDays: number;
  /** Active sandbox links unused for the retention period, before this sweep. */
  readonly stale: number;
  readonly unlinked: number;
  /** Used or linked again between listing and unlinking. */
  readonly kept: number;
  readonly failed: number;
}

export class StaleSandboxLinks extends Context.Service<
  StaleSandboxLinks,
  {
    readonly sweep: Effect.Effect<
      StaleSandboxLinkSweepResult,
      EnvironmentLinks.EnvironmentLinkUsagePersistenceError
    >;
  }
>()("t3code-relay/environments/StaleSandboxLinks") {}

const make = Effect.gen(function* () {
  const config = yield* RelayConfiguration.RelayConfiguration;
  const links = yield* EnvironmentLinks.EnvironmentLinks;
  const credentials = yield* EnvironmentCredentials.EnvironmentCredentials;
  const transactions = yield* RelayDb.RelayTransactions;
  // unlinkEnvironmentRecord reads these from context; capture them once for the service.
  const unlinkContext =
    yield* Effect.context<Effect.Services<ReturnType<typeof unlinkEnvironmentRecord>>>();

  // The revoke is the user unlink's, made conditional on the link still being unused; the rest
  // is the user unlink itself, which finishes the teardown of a link that is already revoked.
  const unlinkStale = Effect.fn("relay.stale_sandbox_links.unlink")(function* (
    link: EnvironmentLinks.StaleSandboxLink,
    before: string,
  ) {
    yield* Effect.annotateCurrentSpan({ "relay.environment_id": link.environmentId });
    const revoked = yield* transactions.withTransaction(
      Effect.gen(function* () {
        const revoked = yield* links.revokeStaleSandbox({ ...link, before });
        if (revoked !== null) {
          yield* credentials.revokeForEnvironmentPublicKey({
            environmentId: link.environmentId,
            environmentPublicKey: revoked.environmentPublicKey,
          });
        }
        return revoked;
      }),
    );
    if (revoked === null) return false;
    yield* unlinkEnvironmentRecord({
      userId: link.userId,
      environmentId: link.environmentId,
      managedEndpointNamespace: config.managedEndpointNamespace,
    }).pipe(Effect.provideContext(unlinkContext));
    return true;
  });

  const sweep = Effect.gen(function* () {
    const mode = config.sandboxLinkCleanupMode ?? "off";
    const retentionDays =
      config.sandboxLinkRetentionDays ?? DEFAULT_SANDBOX_CONNECTION_RETENTION_DAYS;
    const result = { mode, retentionDays, stale: 0, unlinked: 0, kept: 0, failed: 0 };
    if (mode === "off") return result;
    const before = DateTime.formatIso(
      DateTime.subtract(yield* DateTime.now, { days: retentionDays }),
    );
    result.stale = yield* links.countStaleSandbox({ before });
    if (mode === "dry-run" || result.stale === 0) return result;

    const candidates = yield* links.listStaleSandbox({
      before,
      limit: STALE_SANDBOX_LINK_SWEEP_BATCH_SIZE,
    });
    for (const link of candidates) {
      const exit = yield* Effect.exit(unlinkStale(link, before));
      if (exit._tag === "Failure") {
        result.failed += 1;
        // A failed revoke is listed again next sweep. A failed teardown after it is finished like
        // a failed user unlink's: by the next link of that environment, or the tunnel reaper.
        yield* Effect.logWarning("Could not unlink an unused sandbox link", {
          "relay.user_id": link.userId,
          "relay.environment_id": link.environmentId,
          cause: exit.cause,
        });
      } else if (exit.value) {
        result.unlinked += 1;
        yield* Effect.logInfo("Unlinked an unused sandbox link", {
          "relay.user_id": link.userId,
          "relay.environment_id": link.environmentId,
          lastUsedAt: link.lastUsedAt,
        });
      } else {
        result.kept += 1;
      }
    }
    return result;
  }).pipe(
    Effect.tap((result) =>
      Effect.annotateCurrentSpan(
        Object.fromEntries(
          Object.entries(result).map(([key, value]) => [`relay.stale_sandbox_links.${key}`, value]),
        ),
      ),
    ),
    Effect.withSpan("relay.stale_sandbox_links.sweep"),
  );

  return StaleSandboxLinks.of({ sweep });
});

export const layer = Layer.effect(StaleSandboxLinks, make);
