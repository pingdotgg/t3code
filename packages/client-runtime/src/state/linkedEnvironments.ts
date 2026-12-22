import { type EnvironmentId, type PeerLinkSummary, WS_METHODS } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ConnectionOnboarding from "../connection/onboarding.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as Persistence from "../platform/persistence.ts";
import * as EnvironmentSessions from "./environmentSessions.ts";
import { runEnvironmentRpcCommand } from "./runtime.ts";

/** Late enough to leave a fresh connection, or a local server still starting, alone. */
const CHECK_INTERVAL = "1 minute";
/** Links made elsewhere are not pushed, so a connection that stays up is asked again. */
const RECHECK_AFTER_MS = 15 * 60_000;

/**
 * Saves every environment a connected one links to with full access, so a client paired with one
 * machine connects to all of them. The linking environment gets the pairing over its link, never
 * with more than this client holds there. One saved or removed on this device is left alone.
 */
const adoptLinkedEnvironments = Effect.fn("LinkedEnvironments.adopt")(function* () {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const onboarding = yield* ConnectionOnboarding.ConnectionOnboarding;
  const sessions = yield* EnvironmentSessions.EnvironmentSessions;
  const storage = yield* Persistence.ConnectionTargetStore;

  const unknownHere = Effect.fnUntraced(function* <
    Link extends { readonly environmentId: EnvironmentId },
  >(links: ReadonlyArray<Link>) {
    const saved = yield* SubscriptionRef.get(registry.entries);
    const removed = new Set(yield* storage.listRemoved);
    return links.filter(
      ({ environmentId }) => !saved.has(environmentId) && !removed.has(environmentId),
    );
  });

  const pair = Effect.fn("LinkedEnvironments.pair")(function* (
    via: EnvironmentId,
    { environmentId, urls }: PeerLinkSummary,
  ) {
    const reached = yield* Effect.forEach(
      urls,
      (host) => onboarding.reaches({ host, environmentId }),
      { concurrency: "unbounded" },
    );
    const host = urls[reached.indexOf(true)];
    if (host === undefined) return;
    const pairing = yield* runEnvironmentRpcCommand(via, WS_METHODS.peerLinksPairClient, {
      environmentId,
    });
    if (pairing.type !== "credential") return;
    yield* onboarding.registerPairing({
      host,
      pairingCode: pairing.credential,
      expectedEnvironmentId: environmentId,
      adopt: true,
    });
  });

  const check = Effect.fn("LinkedEnvironments.check")(function* (via: EnvironmentId) {
    // The names probe nothing; the full list asks every linked environment whether it answers.
    const names = yield* runEnvironmentRpcCommand(via, WS_METHODS.peerLinksNames, {});
    if ((yield* unknownHere(names.links)).length === 0) return;
    yield* sessions.authorize(via, WS_METHODS.peerLinksPairClient);
    const { links } = yield* runEnvironmentRpcCommand(via, WS_METHODS.peerLinksList, {});
    for (const link of yield* unknownHere(links)) {
      if (link.access !== "full-access" || link.status !== "reachable") continue;
      yield* pair(via, link).pipe(
        Effect.catch((error) =>
          Effect.logDebug("Could not save a linked environment.", {
            environmentId: link.environmentId,
            error,
          }),
        ),
      );
    }
  });

  const checked = new Map<EnvironmentId, { readonly generation: number; readonly at: number }>();
  return yield* Effect.gen(function* () {
    yield* SubscriptionRef.changes(registry.entries).pipe(
      Stream.filter((entries) => entries.size > 0),
      Stream.runHead,
    );
    yield* Effect.sleep(CHECK_INTERVAL);
    for (const environmentId of (yield* SubscriptionRef.get(registry.entries)).keys()) {
      const { phase, generation } = yield* registry.state(environmentId);
      const now = yield* Clock.currentTimeMillis;
      const last = checked.get(environmentId);
      if (
        phase !== "connected" ||
        (last?.generation === generation && now - last.at < RECHECK_AFTER_MS)
      ) {
        continue;
      }
      checked.set(environmentId, { generation, at: now });
      // An older server, or a client that may not manage access there, has none to offer.
      yield* check(environmentId).pipe(Effect.timeout("30 seconds"), Effect.ignore);
    }
  }).pipe(
    // Removed while the loop ran.
    Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void }),
    Effect.forever,
  );
});

export const layer = Layer.effectDiscard(adoptLinkedEnvironments().pipe(Effect.forkScoped));
