/**
 * Linked environments tell each other which accounts are out of usage, so a server does not start
 * work on an account another one already found spent, and which session windows they start, so one
 * request starts each. Every server keeps its own profiles and scheduler; only these facts travel,
 * over the link's session (`/api/peer-link/placement-cooldowns`).
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import type { PlacementCooldownExchange } from "@t3tools/contracts/placement";
import { PLACEMENT_SESSION_MS } from "@t3tools/shared/placement";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  forgetUnlinkedPeerCooldowns,
  peerWindowStarts,
  type PlacementBook,
  PlacementBookRef,
  type PlacementWindow,
  recordPeerCooldowns,
  recordWindowStart,
  shareablePlacementCooldowns,
  shareableWindowStarts,
  startsWindow,
} from "./PlacementBook.ts";

/** Linked environments hear of a new cooldown at once, and of the rest this often. */
const COOLDOWN_EXCHANGE_EVERY_MS = 2 * 60_000;

const CooldownApi = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentHttpApi.groups.peerLink)
  .annotateMerge(EnvironmentHttpApi.annotations);

const ownReport = (book: PlacementBook, now: number): PlacementCooldownExchange => ({
  cooldowns: shareablePlacementCooldowns(book, now),
  windowStarts: shareableWindowStarts(book, now),
});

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
      input.exchange.windowStarts,
    );
  }
  return ownReport(input.book, input.now);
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
    const report = ownReport(input.book, input.now());
    yield* Effect.forEach(
      input.peers,
      (environmentId) =>
        input
          .send(environmentId, report)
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
                      answer.windowStarts,
                    ),
                  ),
            ),
          ),
      { concurrency: 4, discard: true },
    );
  },
);

/**
 * Whether this server is the one to start a session window. It tells the linked environments
 * before it decides, so of two that ask at the same time both see the other's claim, and the
 * lowest id goes ahead. One that already decided keeps the window. A peer that does not answer
 * has no say.
 */
export const claimWindowStart = Effect.fnUntraced(function* (input: {
  readonly book: PlacementBook;
  readonly window: PlacementWindow;
  readonly environmentId: EnvironmentId;
  readonly exchange: Effect.Effect<void>;
  readonly now: () => number;
}) {
  const { book, window, environmentId } = input;
  if (
    startsWindow(book, window, input.now()) ||
    peerWindowStarts(book, window, input.now()).length > 0
  ) {
    return false;
  }
  const until = input.now() + PLACEMENT_SESSION_MS;
  recordWindowStart(book, window, { until, claimedBy: environmentId });
  yield* input.exchange;
  const yields = peerWindowStarts(book, window, input.now()).some(
    ({ claimedBy }) => claimedBy === undefined || claimedBy < environmentId,
  );
  recordWindowStart(book, window, yields ? null : { until });
  return !yields;
});

/** What the placement worker asks the linked environments. */
export class PlacementPeers extends Context.Service<
  PlacementPeers,
  {
    /** True when this server is the one to start the window; its entry in the book then says so. */
    readonly claimWindowStart: (window: PlacementWindow) => Effect.Effect<boolean>;
  }
>()("t3/placement/PlacementPeerCooldowns/PlacementPeers") {}

/**
 * What this server has seen spent itself, and the windows it starts: a change here is worth telling
 * the peers now. Ends count to the minute, so a reading's reset that drifts by milliseconds is no
 * news.
 */
export function localCooldownFingerprint(book: PlacementBook, now: number) {
  const parts: string[] = [];
  for (const source of [book.limitedUntilByAccount, book.spentUntilByAccount]) {
    for (const [key, until] of source) {
      if (until > now) parts.push(`${key}@${Math.round(until / 60_000)}`);
    }
  }
  for (const { key, until, claimedBy } of book.windowStarts) {
    if (until > now) parts.push(`${key}@${claimedBy ?? "started"}`);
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

export const layer = Layer.effect(
  PlacementPeers,
  Effect.gen(function* () {
    const links = yield* PeerLinks.PeerLinks;
    const httpClient = yield* HttpClient.HttpClient;
    const settingsService = yield* ServerSettings.ServerSettingsService;
    const scheduler = yield* Scheduler.Scheduler;
    const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
    const book = yield* PlacementBookRef;
    const clock = yield* Clock.Clock;
    const now = () => clock.currentTimeMillisUnsafe();
    // One report at a time: an older one that arrives last would undo a claim.
    const lock = yield* Semaphore.make(1);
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
    const exchange = Effect.gen(function* () {
      const peers = (yield* links.names).map((name) => name.environmentId);
      lastExchangeMs = now();
      lastFingerprint = localCooldownFingerprint(book, lastExchangeMs);
      forgetUnlinkedPeerCooldowns(book, peers);
      if (peers.length > 0) yield* exchangePeerCooldowns({ book, peers, send, now });
    }).pipe(lock.withPermits(1));
    yield* scheduler.register(
      "placement-peer-cooldowns",
      Effect.gen(function* () {
        const fingerprint = localCooldownFingerprint(book, now());
        if (
          fingerprint === lastFingerprint &&
          now() - lastExchangeMs < COOLDOWN_EXCHANGE_EVERY_MS
        ) {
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
        yield* exchange;
      }),
    );
    const announce = exchange.pipe(
      Effect.catchCause((cause) => Effect.logDebug("placement.peer-cooldowns-failed", { cause })),
    );
    return PlacementPeers.of({
      claimWindowStart: Effect.fn("PlacementPeers.claimWindowStart")((window) =>
        claimWindowStart({ book, window, environmentId, exchange: announce, now }),
      ),
    });
  }),
);
