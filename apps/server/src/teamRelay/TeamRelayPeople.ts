/**
 * People cards from TruSphere (flag `trucode.people.cards`), signed with this server's TruSphere
 * binding. Cards are cached about an hour and served stale while a refresh runs; custom statuses
 * change live through the relay instead. When TruSphere is not connected, the flag is off or
 * nothing is cached, answers say `relay-only` and clients show what the relay knows.
 */
import { SignedHttpError } from "@t3tools/extension-api";
import {
  TEAM_RELAY_PEOPLE_CARDS_BATCH,
  liveTeamRelayStatus,
  type TeamRelayMyProfile,
  type TeamRelayMyProfilePatch,
  type TeamRelayMyProfileResult,
  type TeamRelayPersonCard,
  type TeamRelayPersonCards,
  type TeamRelayPersonProfile,
  type TeamRelayPersonProfileResult,
  type TeamRelayPersonStatus,
} from "@t3tools/contracts/teamRelayPeople";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as KevBinding from "../bots/KevBinding.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SignedHttpClient from "../signedHttp/SignedHttpClient.ts";
import * as TeamRelayChat from "./TeamRelayChat.ts";

const BASE_PATH = "/api/v1/trucode/people";
/** Signed into each request's label header, so TruSphere can tell these calls apart. */
const LABEL = "people-cards";
const CARD_TTL_MS = 60 * 60_000;
/** Refresh a little before a card's signed photo link lapses. */
const AVATAR_MARGIN_MS = 60_000;
/** After TruSphere says the feature is off or unreachable for this person, ask again after this. */
const UNAVAILABLE_RETRY_MS = 5 * 60_000;

export class TeamRelayPeople extends Context.Service<
  TeamRelayPeople,
  {
    readonly cards: (pubkeys: ReadonlyArray<string>) => Effect.Effect<TeamRelayPersonCards>;
    readonly profile: (pubkey: string) => Effect.Effect<TeamRelayPersonProfileResult>;
    readonly myProfile: Effect.Effect<TeamRelayMyProfileResult>;
    readonly updateMyProfile: (
      patch: TeamRelayMyProfilePatch,
    ) => Effect.Effect<TeamRelayMyProfile, TeamRelayError>;
  }
>()("t3/teamRelay/TeamRelayPeople") {}

const Nullable = <S extends Schema.Top>(schema: S) => Schema.optionalKey(Schema.NullOr(schema));
const WireRef = Schema.Struct({
  name: Schema.String,
  title: Nullable(Schema.String),
  pubkey: Nullable(Schema.String),
});
const WireStatus = Schema.Struct({
  emoji: Nullable(Schema.String),
  text: Nullable(Schema.String),
  expiresAt: Nullable(Schema.String),
  dnd: Nullable(Schema.Boolean),
});
const WireLink = Schema.Struct({ label: Schema.String, url: Schema.String });
const WireName = Schema.Struct({ name: Schema.String });
/**
 * TruSphere's card, read leniently: fields TruSphere hasn't shipped yet (pre-#1561 extension)
 * read as empty rather than failing the whole batch.
 */
const WireCard = Schema.Struct({
  pubkey: Schema.String,
  name: Schema.String,
  preferredName: Nullable(Schema.String),
  pronouns: Nullable(Schema.String),
  pronunciation: Nullable(Schema.String),
  title: Nullable(Schema.String),
  department: Nullable(WireName),
  manager: Nullable(WireRef),
  timeZone: Nullable(Schema.String),
  avatarUrl: Nullable(Schema.String),
  email: Nullable(Schema.String),
  workPhone: Nullable(Schema.String),
  mobilePhone: Nullable(Schema.String),
  hireDate: Nullable(Schema.String),
  location: Nullable(Schema.String),
  aboutMe: Nullable(Schema.String),
  links: Nullable(Schema.Array(WireLink)),
  directReportsCount: Nullable(Schema.Number),
  status: Nullable(WireStatus),
});
const WireProfile = Schema.Struct({
  ...WireCard.fields,
  managerChain: Nullable(Schema.Array(WireRef)),
  directReports: Nullable(Schema.Array(WireRef)),
  departments: Nullable(Schema.Array(WireName)),
  work: Nullable(
    Schema.Struct({ assignedAssets: Schema.Number, openRequestedTickets: Schema.Number }),
  ),
});
const WireMyProfile = Schema.Struct({
  pronouns: Nullable(Schema.String),
  pronunciation: Nullable(Schema.String),
  aboutMe: Nullable(Schema.String),
  links: Nullable(Schema.Array(WireLink)),
  timeZone: Nullable(Schema.String),
  showMobile: Nullable(Schema.Boolean),
  status: Nullable(WireStatus),
});
const CardsReply = Schema.Struct({
  data: Schema.Struct({ cards: Schema.Array(WireCard) }),
});
const ProfileReply = Schema.Struct({ data: Schema.Struct({ profile: WireProfile }) });
/**
 * `/me/profile` answers `{ profile, settings }`: the card coworkers see, plus the editable
 * settings. Only `settings` carries `showMobile`, so read it, and the card only as a fallback.
 */
const MyProfileReply = Schema.Struct({
  data: Schema.Struct({
    profile: Schema.optionalKey(WireMyProfile),
    settings: Schema.optionalKey(WireMyProfile),
  }),
});
const mySettings = (data: typeof MyProfileReply.Type.data) => data.settings ?? data.profile ?? {};

const HEX64 = /^[0-9a-f]{64}$/;
const httpsUrl = (url: string) => {
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
};

const toRef = (ref: typeof WireRef.Type) => ({
  name: ref.name,
  title: ref.title ?? null,
  pubkey: ref.pubkey && HEX64.test(ref.pubkey) ? ref.pubkey : null,
});

const toStatus = (status: typeof WireStatus.Type | null | undefined, now: number) =>
  liveTeamRelayStatus(
    status && (status.text || status.emoji)
      ? {
          emoji: status.emoji ?? null,
          text: (status.text ?? "").slice(0, 100),
          expiresAt: status.expiresAt ?? null,
          dnd: status.dnd ?? false,
        }
      : null,
    now,
  );

const toLinks = (links: ReadonlyArray<typeof WireLink.Type> | null | undefined) =>
  (links ?? []).filter((link) => httpsUrl(link.url)).slice(0, 5);

const toCard = (card: typeof WireCard.Type, now: number): TeamRelayPersonCard => ({
  pubkey: card.pubkey,
  name: card.name,
  preferredName: card.preferredName ?? null,
  pronouns: card.pronouns ?? null,
  pronunciation: card.pronunciation ?? null,
  title: card.title ?? null,
  department: card.department ?? null,
  manager: card.manager ? toRef(card.manager) : null,
  timeZone: card.timeZone ?? null,
  avatarUrl: card.avatarUrl && /^https?:\/\//.test(card.avatarUrl) ? card.avatarUrl : null,
  email: card.email ?? null,
  workPhone: card.workPhone ?? null,
  mobilePhone: card.mobilePhone ?? null,
  hireDate: card.hireDate ?? null,
  location: card.location ?? null,
  aboutMe: card.aboutMe ?? null,
  links: toLinks(card.links),
  directReportsCount: card.directReportsCount ?? 0,
  status: toStatus(card.status, now),
});

const toProfile = (profile: typeof WireProfile.Type, now: number): TeamRelayPersonProfile => ({
  ...toCard(profile, now),
  managerChain: (profile.managerChain ?? []).slice(0, 3).map(toRef),
  directReports: (profile.directReports ?? []).map(toRef),
  departments: profile.departments ?? (profile.department ? [profile.department] : []),
  ...(profile.work ? { work: profile.work } : {}),
});

const toMyProfile = (profile: typeof WireMyProfile.Type, now: number): TeamRelayMyProfile => ({
  pronouns: profile.pronouns ?? null,
  pronunciation: profile.pronunciation ?? null,
  aboutMe: profile.aboutMe ?? null,
  links: toLinks(profile.links),
  timeZone: profile.timeZone ?? null,
  showMobile: profile.showMobile ?? false,
  status: toStatus(profile.status, now),
});

/** When the card's signed photo link lapses, from its `exp` query parameter (unix seconds). */
const avatarExpiry = (url: string | null) => {
  if (url === null) return Number.POSITIVE_INFINITY;
  try {
    const exp = Number(new URL(url).searchParams.get("exp"));
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : Number.POSITIVE_INFINITY;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

/** TruSphere answers 404 while the flag is off for this person. */
const meansUnavailable = (error: SignedHttpError) =>
  error.reason === "not-configured" ||
  error.reason === "sign-in-required" ||
  (error.reason === "refused" && (error.status === 404 || error.status === 503));

interface Cached {
  readonly card: TeamRelayPersonCard;
  readonly freshUntil: number;
}

const make = Effect.gen(function* () {
  const client = yield* SignedHttpClient.SignedHttpClient;
  const chat = yield* TeamRelayChat.TeamRelayChat;
  const settings = yield* ServerSettings.ServerSettingsService;
  const layerScope = yield* Effect.scope;
  const cache = new Map<string, Cached>();
  const refreshing = new Set<string>();
  const lock = yield* Semaphore.make(1);
  let unavailableUntil = 0;

  const store = (cards: ReadonlyArray<TeamRelayPersonCard>, now: number) => {
    for (const card of cards)
      cache.set(card.pubkey, {
        card,
        freshUntil: Math.min(now + CARD_TTL_MS, avatarExpiry(card.avatarUrl) - AVATAR_MARGIN_MS),
      });
  };

  /** Fetches `pubkeys` in batches; false when TruSphere had nothing to say. */
  const fetchCards = Effect.fn("TeamRelayPeople.fetchCards")(function* (
    pubkeys: ReadonlyArray<string>,
  ) {
    let ok = true;
    for (let start = 0; start < pubkeys.length; start += TEAM_RELAY_PEOPLE_CARDS_BATCH) {
      const batch = pubkeys.slice(start, start + TEAM_RELAY_PEOPLE_CARDS_BATCH);
      const reply = yield* client
        .json(
          { method: "POST", path: `${BASE_PATH}/cards`, json: { pubkeys: batch }, label: LABEL },
          CardsReply,
        )
        .pipe(Effect.result);
      const now = yield* Clock.currentTimeMillis;
      if (reply._tag === "Failure") {
        if (meansUnavailable(reply.failure)) {
          unavailableUntil = now + UNAVAILABLE_RETRY_MS;
          cache.clear();
        }
        yield* Effect.logWarning("TruSphere people cards failed", {
          reason: reply.failure.reason,
          status: reply.failure.status,
          code: reply.failure.code,
        });
        ok = false;
        continue;
      }
      const known = new Set(batch);
      store(
        reply.success.data.cards
          .filter((card) => known.has(card.pubkey))
          .map((card) => toCard(card, now)),
        now,
      );
    }
    return ok;
  });

  const cards: TeamRelayPeople["Service"]["cards"] = Effect.fn("TeamRelayPeople.cards")(
    function* (requested) {
      const pubkeys = [...new Set(requested)].filter((key) => HEX64.test(key));
      const now = yield* Clock.currentTimeMillis;
      if (now < unavailableUntil) return { source: "relay-only", cards: [] };
      const missing = pubkeys.filter((key) => !cache.has(key));
      const stale = pubkeys.filter((key) => {
        const held = cache.get(key);
        return held !== undefined && held.freshUntil <= now && !refreshing.has(key);
      });
      if (stale.length > 0) {
        for (const key of stale) refreshing.add(key);
        yield* fetchCards(stale).pipe(
          Effect.ensuring(Effect.sync(() => stale.forEach((key) => refreshing.delete(key)))),
          Effect.forkIn(layerScope),
        );
      }
      // One cold fetch at a time, so a burst of popovers asks TruSphere once.
      const fetched =
        missing.length === 0
          ? true
          : yield* lock.withPermits(1)(
              Effect.suspend(() => {
                const still = missing.filter((key) => !cache.has(key));
                return still.length === 0 ? Effect.succeed(true) : fetchCards(still);
              }),
            );
      const cardsNow = pubkeys.flatMap((key) => cache.get(key)?.card ?? []);
      const at = yield* Clock.currentTimeMillis;
      return {
        source: fetched || cardsNow.length > 0 ? "trusphere" : "relay-only",
        cards: cardsNow.map((card) => ({ ...card, status: liveTeamRelayStatus(card.status, at) })),
      };
    },
  );

  const profile: TeamRelayPeople["Service"]["profile"] = Effect.fn("TeamRelayPeople.profile")(
    function* (pubkey) {
      const now = yield* Clock.currentTimeMillis;
      if (now < unavailableUntil || !HEX64.test(pubkey))
        return { source: "relay-only", profile: null };
      const reply = yield* client
        .json({ method: "GET", path: `${BASE_PATH}/${pubkey}/profile`, label: LABEL }, ProfileReply)
        .pipe(Effect.result);
      if (reply._tag === "Failure") return { source: "relay-only", profile: null };
      const full = toProfile(reply.success.data.profile, now);
      store([full], now);
      return { source: "trusphere", profile: full };
    },
  );

  const myProfile: TeamRelayPeople["Service"]["myProfile"] = Effect.gen(function* () {
    const reply = yield* client
      .json({ method: "GET", path: `${BASE_PATH}/me/profile`, label: LABEL }, MyProfileReply)
      .pipe(Effect.result);
    const now = yield* Clock.currentTimeMillis;
    return reply._tag === "Failure"
      ? { source: "relay-only" as const, profile: null }
      : { source: "trusphere" as const, profile: toMyProfile(mySettings(reply.success.data), now) };
  }).pipe(Effect.withSpan("TeamRelayPeople.myProfile"));

  const dndLock = yield* Semaphore.make(1);
  let dndExpiry: Fiber.Fiber<void> | null = null;

  const releaseStatusDnd = settings
    .updateSettings({ messagingDoNotDisturb: false, messagingDoNotDisturbFromStatus: null })
    .pipe(Effect.asVoid);

  /** Turns status Do Not Disturb off when `until` passes, if that status still holds it. */
  const armDndExpiry = Effect.fn("TeamRelayPeople.armDndExpiry")(function* (until: string | null) {
    if (dndExpiry !== null) yield* Fiber.interrupt(dndExpiry);
    dndExpiry = null;
    const at = until === null ? Number.NaN : Date.parse(until);
    if (!Number.isFinite(at)) return;
    const now = yield* Clock.currentTimeMillis;
    dndExpiry = yield* Effect.sleep(Math.max(0, at - now)).pipe(
      Effect.andThen(
        dndLock.withPermits(1)(
          Effect.gen(function* () {
            const current = yield* settings.getSettings;
            if (current.messagingDoNotDisturbFromStatus?.until === until) yield* releaseStatusDnd;
          }),
        ),
      ),
      Effect.catch((error) =>
        Effect.logWarning("Couldn't end Do Not Disturb when the status lapsed", { error }),
      ),
      Effect.forkIn(layerScope),
    );
  });

  /**
   * A status with Do Not Disturb turns it on, and clearing the status turns it back off; a Do Not
   * Disturb the person turned on themselves is never touched.
   */
  const followStatus = Effect.fn("TeamRelayPeople.followStatus")(
    function* (status: TeamRelayPersonStatus | null) {
      const live = liveTeamRelayStatus(status, yield* Clock.currentTimeMillis);
      const current = yield* settings.getSettings;
      const fromStatus = current.messagingDoNotDisturbFromStatus;
      if (live?.dnd) {
        if (current.messagingDoNotDisturb && (fromStatus === null || fromStatus.timed)) return;
        yield* settings.updateSettings({
          messagingDoNotDisturb: true,
          messagingDoNotDisturbFromStatus: { until: live.expiresAt },
        });
        yield* armDndExpiry(live.expiresAt);
      } else if (fromStatus !== null && !fromStatus.timed) {
        yield* releaseStatusDnd;
        yield* armDndExpiry(null);
      }
    },
    dndLock.withPermits(1),
    Effect.catch((error) =>
      Effect.logWarning("Couldn't match Do Not Disturb to the status", { error }),
    ),
  );

  // `/dnd` saves its end with the setting; this is what ends it.
  yield* settings.streamChanges.pipe(
    Stream.map(({ messagingDoNotDisturbFromStatus: held }) => (held?.timed ? held.until : null)),
    Stream.changes,
    Stream.filter((until) => until !== null),
    Stream.runForEach((until) => dndLock.withPermits(1)(armDndExpiry(until))),
    Effect.forkIn(layerScope),
  );

  // A status Do Not Disturb set before a restart still ends on time.
  yield* settings.ready.pipe(
    Effect.andThen(settings.getSettings),
    Effect.flatMap((current) =>
      current.messagingDoNotDisturbFromStatus === null
        ? Effect.void
        : dndLock.withPermits(1)(armDndExpiry(current.messagingDoNotDisturbFromStatus.until)),
    ),
    Effect.catch((error) =>
      Effect.logWarning("Couldn't schedule the end of status Do Not Disturb", { error }),
    ),
    Effect.forkIn(layerScope),
  );

  const updateMyProfile: TeamRelayPeople["Service"]["updateMyProfile"] = Effect.fn(
    "TeamRelayPeople.updateMyProfile",
  )(function* (patch) {
    const reply = yield* client
      .json(
        { method: "PATCH", path: `${BASE_PATH}/me/profile`, json: patch, label: LABEL },
        MyProfileReply,
      )
      .pipe(
        Effect.mapError(
          (error) =>
            new TeamRelayError({
              reason:
                error.reason === "unreachable"
                  ? "unreachable"
                  : error.reason === "not-configured" || error.reason === "sign-in-required"
                    ? "not-configured"
                    : "refused",
              detail:
                error.reason === "refused" && error.code === "VALIDATION_ERROR"
                  ? "TruSphere didn't accept those details. Check the links are https and the status emoji is a single emoji."
                  : error.reason === "not-configured" || error.reason === "sign-in-required"
                    ? "The Hub isn't connected to TruSphere. Connect it in Settings → Ping."
                    : `TruSphere couldn't save your profile${error.code ? ` (${error.code})` : ""}.`,
              ...(error.status === undefined ? {} : { status: error.status }),
            }),
        ),
      );
    const now = yield* Clock.currentTimeMillis;
    // Someone's own card changed; which key is theirs is the relay's to say, so start over.
    cache.clear();
    if ("status" in patch) {
      yield* chat.publishStatus(patch.status ?? null);
      yield* followStatus(patch.status ?? null);
    }
    return toMyProfile(mySettings(reply.data), now);
  });

  return TeamRelayPeople.of({ cards, profile, myProfile, updateMyProfile });
});

export const layer = Layer.effect(TeamRelayPeople, make);

/** Signed with the server's TruSphere binding, the same one the extension slot uses. */
export const layerLive = layer.pipe(
  Layer.provide(
    SignedHttpClient.layerLive.pipe(
      Layer.provide(KevBinding.layerSignedHttpCredential.pipe(Layer.provide(KevBinding.layerLive))),
    ),
  ),
);
