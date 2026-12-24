/**
 * Linked environments tell each other which accounts are out of usage, so a server does not start
 * work on an account another one already found spent. Every server keeps its own profiles and
 * scheduler; only cooldowns travel, over the link's session (`/api/peer-link/placement-cooldowns`).
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import type { PlacementCooldownExchange } from "@t3tools/contracts/placement";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  forgetUnlinkedPeerCooldowns,
  type PlacementBook,
  PlacementBookRef,
  recordPeerCooldowns,
  shareablePlacementCooldowns,
} from "./PlacementBook.ts";

/** Linked environments hear of a new cooldown at once, and of the rest this often. */
const COOLDOWN_EXCHANGE_EVERY_MS = 2 * 60_000;

const CooldownApi = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentHttpApi.groups.peerLink)
  .annotateMerge(EnvironmentHttpApi.annotations);

/**
 * The linked side's answer to a link: what this server found itself. Only a full-access link may
 * add to what it knows, since a cooldown keeps this server's own threads off an account.
 */
export function answerPeerCooldowns(input: {
  readonly book: PlacementBook;
  readonly caller: Pick<EnvironmentAuth.McpClientSession, "access" | "sessionId">;
  readonly exchange: PlacementCooldownExchange;
  readonly now: number;
}): PlacementCooldownExchange {
  if (input.caller.access === "full-access") {
    recordPeerCooldowns(
      input.book,
      { linkSessionId: input.caller.sessionId },
      input.exchange.cooldowns,
      input.now,
    );
  }
  return { cooldowns: shareablePlacementCooldowns(input.book, input.now) };
}

/** Sends this server's cooldowns to one linked environment; its answer, or null when it cannot. */
export type SendPeerCooldowns = (
  environmentId: EnvironmentId,
  exchange: PlacementCooldownExchange,
) => Effect.Effect<PlacementCooldownExchange | null>;

/** One round with every linked environment; each answer replaces what that peer said before. */
export const exchangePeerCooldowns = Effect.fn("placement.exchangePeerCooldowns")(
  function* (input: {
    readonly book: PlacementBook;
    readonly peers: ReadonlyArray<EnvironmentId>;
    readonly send: SendPeerCooldowns;
    readonly now: () => number;
  }) {
    const cooldowns = shareablePlacementCooldowns(input.book, input.now());
    yield* Effect.forEach(
      input.peers,
      (environmentId) =>
        input
          .send(environmentId, { cooldowns })
          .pipe(
            Effect.tap((answer) =>
              answer === null
                ? Effect.void
                : Effect.sync(() =>
                    recordPeerCooldowns(
                      input.book,
                      { environmentId },
                      answer.cooldowns,
                      input.now(),
                    ),
                  ),
            ),
          ),
      { concurrency: 4, discard: true },
    );
  },
);

/**
 * What this server has seen spent itself: a new entry here is worth telling the peers now. Ends
 * count to the minute, so a reading's reset that drifts by milliseconds is no news.
 */
export function localCooldownFingerprint(book: PlacementBook, now: number) {
  const parts: string[] = [];
  for (const source of [book.limitedUntilByAccount, book.spentUntilByAccount]) {
    for (const [key, until] of source) {
      if (until > now) parts.push(`${key}@${Math.round(until / 60_000)}`);
    }
  }
  return parts.toSorted().join("|");
}

const sendOverLink = Effect.fnUntraced(function* (
  links: PeerLinks.PeerLinks["Service"],
  httpClient: HttpClient.HttpClient,
  environmentId: EnvironmentId,
  exchange: PlacementCooldownExchange,
) {
  const peer = yield* links.resolve(environmentId);
  // A peer from before this would answer 404; it has nothing to share.
  if (peer.capabilities.placementCooldowns !== true) return null;
  const api = yield* HttpApiClient.make(CooldownApi, { baseUrl: peer.url }).pipe(
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );
  return yield* api.peerLink
    .placementCooldowns({ headers: { authorization: `Bearer ${peer.token}` }, payload: exchange })
    .pipe(Effect.timeout(PeerLinks.probeTimeout(peer.url)));
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const links = yield* PeerLinks.PeerLinks;
    const httpClient = yield* HttpClient.HttpClient;
    const settingsService = yield* ServerSettings.ServerSettingsService;
    const scheduler = yield* Scheduler.Scheduler;
    const book = yield* PlacementBookRef;
    let lastExchangeMs = 0;
    let lastFingerprint = "";
    const send: SendPeerCooldowns = (environmentId, exchange) =>
      sendOverLink(links, httpClient, environmentId, exchange).pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug("placement.peer-cooldowns-failed", { environmentId, cause }).pipe(
            Effect.as(null),
          ),
        ),
      );
    yield* scheduler.register(
      "placement-peer-cooldowns",
      Effect.gen(function* () {
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        const fingerprint = localCooldownFingerprint(book, now);
        if (fingerprint === lastFingerprint && now - lastExchangeMs < COOLDOWN_EXCHANGE_EVERY_MS) {
          return;
        }
        const settings = yield* settingsService.getSettings;
        // Neither needs nor has anything to share, and the peers already heard it cleared.
        if (
          Object.keys(settings.placementProfiles).length === 0 &&
          fingerprint === "" &&
          lastFingerprint === ""
        ) {
          return;
        }
        const peers = (yield* links.names).map((name) => name.environmentId);
        lastExchangeMs = now;
        lastFingerprint = fingerprint;
        forgetUnlinkedPeerCooldowns(book, peers);
        if (peers.length === 0) return;
        yield* exchangePeerCooldowns({ book, peers, send, now: () => now });
      }),
    );
  }),
);
