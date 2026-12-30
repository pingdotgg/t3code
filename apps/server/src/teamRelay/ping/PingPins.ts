/**
 * Ping channel pins service (kind 39010), gated on `pingFeatures.files`.
 * DMs and channels are supported; confidential DMs and shared T3 threads are refused.
 */
import type {
  PingPinsListInput,
  PingPinsListResult,
  PingPinsSetInput,
  PingPinsSetResult,
} from "@t3tools/contracts/pingFiles";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSettings from "../../serverSettings.ts";
import { makeChatMessages } from "../chatMessages.ts";
import { KIND, tagValue, tagValues } from "../nostr.ts";
import * as TeamRelayChat from "../TeamRelayChat.ts";
import { isBookmarkEvent } from "./PingFilesBookmarks.ts";
import { newestPinEvent, pinIdsFromEvent, publishChannelPin } from "./PingPinsLogic.ts";

export class PingPins extends Context.Service<
  PingPins,
  {
    readonly list: (input: PingPinsListInput) => Effect.Effect<PingPinsListResult, TeamRelayError>;
    readonly set: (input: PingPinsSetInput) => Effect.Effect<PingPinsSetResult, TeamRelayError>;
  }
>()("t3/teamRelay/ping/PingPins") {}

const turnedOff = new TeamRelayError({
  reason: "disabled",
  detail: "Turn Ping files on in Settings → Labs first.",
});
const refused = (detail: string) => new TeamRelayError({ reason: "refused", detail });

const make = Effect.gen(function* () {
  const chat = yield* TeamRelayChat.TeamRelayChat;
  const settings = yield* ServerSettings.ServerSettingsService;
  const nowSeconds = Clock.currentTimeMillis.pipe(Effect.map((ms) => Math.floor(ms / 1000)));

  const requireEnabled = Effect.gen(function* () {
    const current = yield* settings.getSettings.pipe(
      Effect.tapError((cause) => Effect.logDebug("PingPins failed to read settings.", { cause })),
      Effect.mapError(
        () =>
          new TeamRelayError({
            reason: "failed",
            detail: "Could not read this computer's settings.",
          }),
      ),
    );
    if (!current.pingFeatures.files) return yield* turnedOff;
  });

  const list = Effect.fn("PingPins.list")(function* (input: PingPinsListInput) {
    yield* requireEnabled;
    const [overview, person] = yield* Effect.all([chat.overview, chat.personSession], {
      concurrency: "unbounded",
    });
    const channel = overview.channels.find((candidate) => candidate.groupId === input.groupId);
    if (!channel || (!channel.member && channel.kind !== "public")) {
      return yield* refused("You can't read pins in that conversation.");
    }
    if (channel.kind === "t3_thread") {
      return yield* refused("Shared threads don't support pinned messages.");
    }

    const pinEvents = yield* person.connection.query([
      { kinds: [KIND.groupPins], "#h": [input.groupId], "#d": [input.groupId] },
    ]);
    const live = newestPinEvent(pinEvents, input.groupId);
    const pinIds = pinIdsFromEvent(live);
    if (pinIds.length === 0) {
      return { groupId: input.groupId, pins: [], messages: [] } satisfies PingPinsListResult;
    }

    const [rawMessages, deletions] = yield* Effect.all(
      [
        person.connection.query([
          { kinds: [KIND.chat], "#h": [input.groupId], ids: pinIds, limit: pinIds.length },
        ]),
        person.connection.query([
          { kinds: [KIND.deletion], "#h": [input.groupId], "#e": pinIds, limit: pinIds.length * 2 },
        ]),
      ],
      { concurrency: "unbounded" },
    );

    const deletedByAuthor = new Map<string, Set<string>>();
    for (const del of deletions) {
      if (tagValue(del, "h") !== input.groupId) continue;
      for (const id of tagValues(del, "e")) {
        const set = deletedByAuthor.get(id) ?? new Set<string>();
        set.add(del.pubkey);
        deletedByAuthor.set(id, set);
      }
    }

    const visibleEvents = rawMessages.filter(
      (event) =>
        event.kind === KIND.chat &&
        tagValue(event, "h") === input.groupId &&
        !isBookmarkEvent(event) &&
        !deletedByAuthor.get(event.id)?.has(event.pubkey),
    );
    const projector = makeChatMessages(person.connection, person.secretKey);
    const projected = yield* projector.project(visibleEvents, false);
    const byId = new Map(projected.map((message) => [message.id, { ...message, pinned: true }]));

    // Preserve pin order (newest pin first) and hide ids that retention purged or that were deleted.
    const messages = [];
    const loadedPins: Array<string> = [];
    for (const id of pinIds) {
      const message = byId.get(id);
      if (!message) continue;
      loadedPins.push(id);
      messages.push(message);
    }
    return {
      groupId: input.groupId,
      pins: loadedPins,
      messages,
    } satisfies PingPinsListResult;
  });

  const set = Effect.fn("PingPins.set")(function* (input: PingPinsSetInput) {
    yield* requireEnabled;
    const [overview, person] = yield* Effect.all([chat.overview, chat.personSession], {
      concurrency: "unbounded",
    });
    const channel = overview.channels.find((candidate) => candidate.groupId === input.groupId);
    if (!channel || !channel.member || channel.archived === true) {
      return yield* refused("You can't pin messages in that conversation.");
    }
    if (channel.kind === "t3_thread") {
      return yield* refused("Shared threads don't support pinned messages.");
    }
    const published = yield* publishChannelPin({
      connection: person.connection,
      secretKey: person.secretKey,
      groupId: input.groupId,
      eventId: input.eventId,
      pinned: input.pinned,
      nowSeconds,
    });
    return { groupId: input.groupId, pins: published.pins } satisfies PingPinsSetResult;
  });

  return PingPins.of({ list, set });
});

export const layer = Layer.effect(PingPins, make);
