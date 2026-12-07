import { PluginCardError, type ThreadId } from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { ServerSettingsService } from "../../../serverSettings.ts";
import type { PluginCardSource, PluginCardSourceFactory } from "../../core/PluginCardSource.ts";
import { commandSegments, invokes, positionals } from "../shared/commandText.ts";
import { readQueueMine } from "./queueMine.ts";

const KIND = "reviewdesk.queue";
const KEY = "mine";
const REFRESH = { id: "refresh", label: "Refresh", type: "command" } as const;
const NO_FLAGS_WITH_VALUES = new Set<string>();
const STALE_AFTER = Duration.seconds(30);

export const reviewdeskSource: PluginCardSourceFactory = Effect.gen(function* () {
  const settingsOption = yield* Effect.serviceOption(ServerSettingsService);
  if (Option.isNone(settingsOption)) {
    return {
      id: "reviewdesk",
      recognize: () => [],
      resolve: () => Effect.succeed(null),
    } satisfies PluginCardSource;
  }
  const settings = settingsOption.value;
  const enabled = settings.getSettings.pipe(
    Effect.map((value) => value.reviewdeskQueueCardEnabled),
    Effect.orElseSucceed(() => false),
  );
  // A shown card's read must not expire: runAction resolves the card first, which would run the CLI.
  const cache = yield* Cache.makeWith((_key: typeof KEY) => readQueueMine, {
    capacity: 1,
    timeToLive: (exit) =>
      Exit.isSuccess(exit) && exit.value._tag !== "absent" ? Duration.infinity : STALE_AFTER,
  });
  const threadsWithCard = new Set<ThreadId>();
  const refreshes = yield* PubSub.unbounded<void>();
  const refreshSubscription = yield* PubSub.subscribe(refreshes);
  // The settings stream starts with future updates, so register before reading the baseline.
  const flagUpdates = yield* Queue.unbounded<boolean>();
  yield* settings.streamChanges.pipe(
    Stream.runForEach((next) => Queue.offer(flagUpdates, next.reviewdeskQueueCardEnabled)),
    Effect.forkScoped({ startImmediately: true }),
  );
  const initialEnabled = yield* enabled;

  const recognize: PluginCardSource["recognize"] = ({ command, cwd }) =>
    commandSegments(command, cwd).some(
      ({ words }) =>
        invokes(words, "reviewdesk") &&
        positionals(words, NO_FLAGS_WITH_VALUES)[0] === "queue" &&
        words.includes("--mine"),
    )
      ? [{ kind: KIND, key: KEY }]
      : [];

  const resolve: PluginCardSource["resolve"] = Effect.fn("PluginCards.reviewdesk.resolve")(
    function* (ref, threadId) {
      if (ref.kind !== KIND || !(yield* enabled)) return null;
      if (!threadsWithCard.has(threadId)) {
        const now = yield* Clock.currentTimeMillis;
        const dropped = yield* Cache.invalidateWhen(
          cache,
          KEY,
          (cached) =>
            cached._tag !== "absent" &&
            now - Date.parse(cached.readAt) >= Duration.toMillis(STALE_AFTER),
        );
        // Open cards must follow the new read, or their Refresh would look up a different one.
        if (dropped) yield* PubSub.publish(refreshes, undefined);
      }
      const read = yield* Cache.get(cache, KEY);
      if (read._tag === "absent" || !(yield* enabled)) return null;
      threadsWithCard.add(threadId);

      const content =
        read._tag === "ok"
          ? { status: "ok" as const, rows: read.rows.slice(0, 50), total: read.rows.length }
          : { status: "failed" as const, rows: [], total: 0 };
      return {
        kind: KIND,
        updatedAt: read.readAt,
        data: { ...content, readAt: read.readAt },
        actions: [REFRESH],
      };
    },
  );

  const changes = Stream.merge(
    Stream.fromSubscription(refreshSubscription),
    Stream.fromQueue(flagUpdates).pipe(
      Stream.prepend([initialEnabled]),
      Stream.changes,
      Stream.drop(1),
      Stream.tap(() => Cache.invalidate(cache, KEY)),
      Stream.as(undefined),
    ),
  );

  const runAction: NonNullable<PluginCardSource["runAction"]> = Effect.fn(
    "PluginCards.reviewdesk.runAction",
  )(function* (card, actionId) {
    if (card.kind !== KIND || actionId !== REFRESH.id) {
      return yield* new PluginCardError({ reason: "unknown-action" });
    }
    yield* Cache.invalidate(cache, KEY);
    yield* PubSub.publish(refreshes, undefined);
  });

  return { id: "reviewdesk", recognize, resolve, changes, runAction } satisfies PluginCardSource;
});
