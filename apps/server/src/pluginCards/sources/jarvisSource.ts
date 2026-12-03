import {
  type JarvisCard,
  type JarvisProposalCard,
  type PluginCard,
  PluginCardError,
  type PluginCardErrorReason,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as JarvisCli from "../../jarvis/JarvisCli.ts";
import * as JarvisToday from "../../jarvis/JarvisToday.ts";
import type { PluginCardSource, PluginCardSourceFactory } from "../core/PluginCardSource.ts";
import { makeDirectoryWatcher } from "./shared/directoryWatcher.ts";
import { makeUpdatedAtStamper } from "./shared/updatedAtStamper.ts";

const KIND = "jarvis.proposal";
const FEED_SEQUENCE_FILE = "seq";
const CHANGE_DEBOUNCE = Duration.millis(250);
const CARDS_TTL = Duration.millis(750);
const MAX_CACHED_THREADS = 32;

/** A code that is not listed may have run the effect, so it reads as unknown, not as nothing ran. */
const REASON_BY_CODE: Readonly<Record<string, PluginCardErrorReason>> = {
  "jarvis-down": "jarvis-unavailable",
  "jarvis-mismatch": "jarvis-unavailable",
  usage: "jarvis-unavailable",
  disabled: "jarvis-unavailable",
  "not-installed": "jarvis-unavailable",
  "needs-update": "jarvis-unavailable",
  "spawn-failed": "jarvis-unavailable",
  "unknown-card": "jarvis-card-changed",
  "hash-mismatch": "jarvis-card-changed",
  "already-decided": "jarvis-card-changed",
  expired: "jarvis-card-changed",
  "choice-required": "jarvis-card-changed",
  "execution-failed": "jarvis-action-failed",
  refused: "jarvis-refused",
};

const parseAction = (actionId: string) => {
  for (const choice of ["confirm", "cancel"] as const) {
    const prefix = `${choice}:`;
    if (actionId.startsWith(prefix)) return { choice, hash: actionId.slice(prefix.length) };
  }
  return null;
};

export const jarvisSource: PluginCardSourceFactory = Effect.gen(function* () {
  const cliOption = yield* Effect.serviceOption(JarvisCli.JarvisCli);
  const todayOption = yield* Effect.serviceOption(JarvisToday.JarvisToday);

  const inert = {
    id: "jarvis",
    recognize: () => [],
    resolve: () => Effect.succeed(null),
    cardsForThread: () => Effect.succeed([]),
  } satisfies PluginCardSource;
  if (Option.isNone(cliOption) || Option.isNone(todayOption)) return inert;
  const cli = cliOption.value;
  const today = todayOption.value;

  const watcher = yield* makeDirectoryWatcher({
    debounce: CHANGE_DEBOUNCE,
    accept: (_dir, fileName) => fileName === FEED_SEQUENCE_FILE,
  });
  const stamp = yield* makeUpdatedAtStamper;

  const cardsByThread = yield* Cache.make({
    capacity: MAX_CACHED_THREADS,
    timeToLive: CARDS_TTL,
    lookup: (threadId: ThreadId) =>
      cli.cards(threadId).pipe(
        Effect.catch((failure) =>
          Effect.logWarning("jarvis cards could not be read", {
            threadId,
            code: failure.code,
          }).pipe(Effect.as<ReadonlyArray<JarvisCard>>([])),
        ),
      ),
  });

  const toPluginCard = Effect.fnUntraced(function* (threadId: ThreadId, card: JarvisCard) {
    const id = `${KIND}:${card.id}`;
    return {
      id,
      kind: KIND,
      threadId,
      placement: { type: "time", at: card.proposedAt },
      updatedAt: yield* stamp(id, card),
      data: { card },
      actions:
        card.state === "proposed"
          ? [
              { id: `confirm:${card.effectHash}`, label: "Confirm", type: "command" },
              { id: `cancel:${card.effectHash}`, label: "Cancel", type: "command" },
            ]
          : [],
    } satisfies JarvisProposalCard;
  });

  const cardsForThread = Effect.fn("PluginCards.jarvis.cardsForThread")(function* (
    threadId: ThreadId,
  ): Effect.fn.Return<ReadonlyArray<PluginCard>> {
    if (!(yield* today.isJarvisThreadId(threadId))) return [];
    const discovery = yield* cli.info;
    if (!("info" in discovery)) return [];
    yield* watcher.watch(discovery.info.paths.feedDir);
    const cards = yield* Cache.get(cardsByThread, threadId);
    return yield* Effect.forEach(cards, (card) => toPluginCard(threadId, card));
  });

  const runAction = Effect.fn("PluginCards.jarvis.runAction")(function* (
    card: PluginCard,
    actionId: string,
  ) {
    const decision = parseAction(actionId);
    if (card.kind !== KIND || decision === null || decision.hash !== card.data.card.effectHash) {
      return yield* new PluginCardError({ reason: "unknown-action" });
    }
    yield* cli
      .decide({
        cardId: card.data.card.id,
        effectHash: decision.hash,
        choice: decision.choice,
      })
      .pipe(
        Effect.mapError(
          (failure) =>
            new PluginCardError({
              reason: REASON_BY_CODE[failure.code] ?? "jarvis-outcome-unknown",
              detail: failure.detail,
            }),
        ),
        Effect.ensuring(Cache.invalidateAll(cardsByThread)),
      );
  });

  return {
    id: "jarvis",
    recognize: () => [],
    resolve: () => Effect.succeed(null),
    cardsForThread,
    changes: watcher.changes.pipe(Stream.tap(() => Cache.invalidateAll(cardsByThread))),
    runAction,
  } satisfies PluginCardSource;
});
