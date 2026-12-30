/**
 * Who is in a huddle, how clients connect, and the huddle's message. Media never comes here. Nothing
 * is kept on disk: after a restart clients come back with the huddle they were in.
 */
import {
  PING_HUDDLE_HEARTBEAT_MS,
  PING_HUDDLE_MAX_PEOPLE,
  PING_HUDDLE_RING_MS,
  type PingHuddleAction,
  type PingHuddleEvent,
  type PingHuddleJoinInput,
  type PingHuddleMedia,
  type PingHuddleParticipant,
  type PingHuddleRef,
  type PingHuddleRing,
  type PingHuddlesState,
} from "@t3tools/contracts/pingHuddle";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerSettings from "../../serverSettings.ts";
import { hasValidSignature, KIND, tagValue, tagValues, type NostrEvent } from "../nostr.ts";
import * as TeamRelay from "../TeamRelay.ts";
import * as TeamRelayChat from "../TeamRelayChat.ts";
import {
  buildNotice,
  buildSignals,
  comesFirst,
  huddleSummary,
  makeHuddleRegistry,
  readSignal,
  type EndedHuddle,
  type HeardSignal,
  type HuddleNoticeType,
} from "./PingHuddleSignals.ts";

export class PingHuddle extends Context.Service<
  PingHuddle,
  {
    /** Every huddle and ring this person can see, whole again on each change. */
    readonly huddles: Stream.Stream<PingHuddlesState, TeamRelayError>;
    /** The client is in the huddle until this stream ends. */
    readonly join: (input: PingHuddleJoinInput) => Stream.Stream<PingHuddleEvent, TeamRelayError>;
    readonly act: (action: PingHuddleAction) => Effect.Effect<void, TeamRelayError>;
  }
>()("t3/teamRelay/ping/PingHuddle") {}

const refused = (detail: string) => new TeamRelayError({ reason: "refused", detail });
const turnedOff = new TeamRelayError({
  reason: "disabled",
  detail: "Turn this Ping feature on in Settings → Labs first.",
});
const unsupported = refused("Huddles aren't available on this relay yet.");
const full = refused(
  `This huddle is full. Everyone sends to everyone, so it holds ${PING_HUDDLE_MAX_PEOPLE} people; more needs a media server, which Ping doesn't have.`,
);

const signedOut = refused("This computer is signed out of Ping.");
const otherAccount = refused("This computer now uses another Ping account or relay.");
const notMember = refused("You aren't in this conversation any more.");

/**
 * No relay is set, or the relay doesn't know this key any more. An outage is `unreachable`, and a
 * huddle goes on through it: its media doesn't pass the relay.
 */
const endsAccount = ({ reason }: TeamRelayError) =>
  reason === "not-configured" || reason === "refused";

/** The relay's words for a kind it doesn't take. */
const isUnsupported = (error: TeamRelayError) =>
  error.reason === "refused" && /^kind \d+ is not accepted/.test(error.detail);

const RETRY_CAP_MS = 60_000;
/** A client whose connection dropped may come back this long without anyone noticing. */
const RETURN_WITHIN_MS = 15_000;
/** Whoever is in the conversation's huddle already answers a `join` well within this. */
const ANNOUNCE_AFTER = "1 second";

/** The order in which NIP-01 picks one of a replaceable event's versions. */
const byNewest = (a: NostrEvent, b: NostrEvent) =>
  b.created_at - a.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

interface Session {
  readonly id: string;
  readonly groupId: string;
  /** Held while it says something to everyone. */
  readonly turn: Semaphore.Semaphore;
  huddle: PingHuddleRef;
  readonly joinedAt: number;
  media: PingHuddleMedia;
  events: Queue.Queue<PingHuddleEvent, TeamRelayError | Cause.Done>;
  /** Since when no client has the stream open. */
  detachedAt: number | null;
  /** What to send at `dueAt`: `join` makes everyone else say they are there. */
  due: "join" | "heartbeat";
  dueAt: number;
  /** Heartbeats in a row the relay refused. */
  refusals: number;
  /** The participants the client has. */
  told: ReadonlyArray<PingHuddleParticipant>;
}

interface Link {
  readonly person: TeamRelayChat.PersonSession;
  /** This person's computers. */
  readonly keys: ReadonlyArray<string>;
  readonly scope: Scope.Closeable;
  lost: boolean;
}

const make = Effect.gen(function* () {
  const chat = yield* TeamRelayChat.TeamRelayChat;
  const relay = yield* TeamRelay.TeamRelay;
  const settings = yield* ServerSettings.ServerSettingsService;
  const layerScope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);
  const wakes = yield* Queue.sliding<void>(1);
  const wake = Queue.offer(wakes, undefined).pipe(Effect.asVoid);

  const registry = makeHuddleRegistry();
  const sessions = new Map<string, Session>();
  const rings = new Map<string, PingHuddleRing>();
  /** The newest member list heard on this connection, by conversation. */
  const memberLists = new Map<string, NostrEvent>();
  let link: Link | null = null;
  /** The last connection's key. */
  let me: string | null = null;
  /** The relay and key the huddles here are on. */
  let account: string | null = null;
  /** Sessions that ended with their account. Their clients may not come back on another one. */
  const over = new Set<string>();
  let relayRefuses = false;
  let listenedOn: TeamRelayChat.PersonSession["connection"] | null = null;
  let watchers = 0;
  let failures = 0;
  let retryAt = 0;
  let lostAt = Number.NEGATIVE_INFINITY;

  const state = yield* SubscriptionRef.make<PingHuddlesState>({
    me,
    isUnsupported: false,
    huddles: [],
    rings: [],
  });
  const isInHuddle = (groupId: string, pubkey: string) =>
    registry
      .list()
      .some(
        (one) => one.groupId === groupId && one.participants.some((it) => it.pubkey === pubkey),
      );
  /** Tells clients what changed; most heartbeats change nothing. */
  const publishState = Effect.suspend(() => {
    // It stops when whoever rings isn't in it any more, and when this person is, on any computer.
    for (const [key, { groupId, from }] of rings)
      if (!isInHuddle(groupId, from) || link?.keys.some((own) => isInHuddle(groupId, own)))
        rings.delete(key);
    const next = {
      me,
      isUnsupported: relayRefuses,
      huddles: registry.list(),
      rings: [...rings.values()],
    };
    return SubscriptionRef.get(state).pipe(
      Effect.flatMap((held) =>
        Equal.equals(held, next) ? Effect.void : SubscriptionRef.set(state, next),
      ),
    );
  });

  const isOn = settings.getSettings.pipe(
    Effect.map((value) => value.pingFeatures.huddles),
    Effect.orElseSucceed(() => false),
  );
  const requireOn = isOn.pipe(Effect.flatMap((on) => (on ? Effect.void : Effect.fail(turnedOff))));
  const inBackground = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(Effect.ignore, Effect.forkIn(layerScope), Effect.asVoid);

  const closeLink = Effect.suspend(() => {
    const closing = link;
    link = null;
    return closing ? Scope.close(closing.scope, Exit.void) : Effect.void;
  }).pipe(Effect.uninterruptible);

  const backOff = Clock.currentTimeMillis.pipe(
    Effect.map((now) => {
      if (now >= retryAt) retryAt = now + Math.min(1_000 * 2 ** failures++, RETRY_CAP_MS);
    }),
  );

  // The huddle's message

  const namesOf = (people: ReadonlyArray<string>) =>
    chat.overview.pipe(
      Effect.map((overview) => {
        const known = new Map(overview.people.map((person) => [person.pubkey, person]));
        const ids = new Set(people.map((key) => known.get(key)?.sameAs ?? key));
        return [...ids].map((key) => known.get(key)?.displayName ?? "Someone");
      }),
    );

  /** Says in the conversation that it is over: in its message, or under it when that isn't ours. */
  const summarize = Effect.fn("PingHuddle.summarize")(function* ({
    groupId,
    huddle,
    people,
  }: EndedHuddle) {
    const { rootId, startedAt, startedBy } = huddle;
    if (!rootId) return;
    const now = yield* Clock.currentTimeMillis;
    const summary = huddleSummary(now - startedAt, yield* namesOf(people));
    if (startedBy !== me) {
      yield* chat.act({ _tag: "post", groupId, rootId, content: summary });
      return;
    }
    const [starter] = yield* namesOf([startedBy]);
    yield* chat.act({
      _tag: "edit",
      groupId,
      eventId: rootId,
      content: `${starter} started a huddle. ${summary}`,
    });
  });

  /** Unless whoever left last did: they all vanished, or the last two left at the same moment. */
  const onEnded = (ended: EndedHuddle) =>
    !ended.isSummarized && ended.huddle.startedBy === me
      ? inBackground(summarize(ended))
      : Effect.void;

  // Sending

  const address = (person: TeamRelayChat.PersonSession, groupId: string, huddleId: string) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((nowMs) => ({ secretKey: person.secretKey, groupId, huddleId, nowMs })),
    );

  const noticeOf = (session: Session, isLast?: boolean) => ({
    huddle: session.huddle,
    session: session.id,
    joinedAt: session.joinedAt,
    media: session.media,
    people: [...(registry.find(session.groupId, session.huddle.huddleId)?.people ?? [])],
    ...(isLast ? { isLast } : {}),
  });

  const sendNotice = Effect.fnUntraced(function* (
    { person }: Link,
    session: Session,
    type: HuddleNoticeType,
    options: { readonly to?: string; readonly isLast?: boolean } = {},
  ) {
    const event = buildNotice(
      yield* address(person, session.groupId, session.huddle.huddleId),
      type,
      noticeOf(session, options.isLast),
      options.to ?? null,
    );
    yield* person.connection.publish(event).pipe(
      Effect.catchTags({
        TeamRelayError: (error) => {
          if (!isUnsupported(error)) return Effect.fail(error);
          relayRefuses = true;
          return publishState.pipe(Effect.andThen(Effect.fail(unsupported)));
        },
      }),
    );
  });

  /** Takes the session out here. `leave` tells the others. */
  const remove = Effect.fn("PingHuddle.remove")(function* (
    session: Session,
    exit: Exit.Exit<void, TeamRelayError>,
  ) {
    if (!sessions.delete(session.id)) return null;
    const now = yield* Clock.currentTimeMillis;
    const notice = { v: 1 as const, ...noticeOf(session, true) };
    const ended = registry.hear(
      { _tag: "notice", type: "leave", groupId: session.groupId, from: me ?? "", notice },
      now,
    );
    yield* Exit.isSuccess(exit)
      ? Queue.end(session.events)
      : Queue.failCause(session.events, exit.cause);
    yield* publishState;
    return ended;
  });

  const leave = Effect.fn("PingHuddle.leave")(function* (
    session: Session,
    exit: Exit.Exit<void, TeamRelayError> = Exit.void,
  ) {
    if (!sessions.has(session.id)) return;
    const ended = yield* remove(session, exit);
    if (link && !link.lost)
      yield* Effect.ignore(sendNotice(link, session, "leave", { isLast: ended !== null }));
    if (ended) yield* inBackground(summarize(ended));
  }, Effect.uninterruptible);

  // What a session's client is told

  const tellJoined = (session: Session) =>
    Queue.offer(session.events, {
      _tag: "joined",
      huddle: session.huddle,
      joinedAt: session.joinedAt,
    });

  /** Brings this conversation's sessions up to date with what was heard. */
  const settle = Effect.fnUntraced(function* (groupId: string) {
    const now = yield* Clock.currentTimeMillis;
    for (const session of [...sessions.values()].filter((item) => item.groupId === groupId)) {
      const first = registry.current(groupId);
      if (!first) continue;
      const isMoving =
        first.huddle.huddleId !== session.huddle.huddleId &&
        comesFirst(first.huddle, session.huddle);
      if (isMoving) {
        const { rootId, startedBy } = session.huddle;
        // Two started at once. This one's message has nothing under it that lasts.
        if (rootId && startedBy === me)
          yield* inBackground(chat.act({ _tag: "delete", groupId, eventId: rootId }));
        session.huddle = first.huddle;
        session.due = "join";
        session.dueAt = now;
        registry.hear(
          {
            _tag: "notice",
            type: "join",
            groupId,
            from: me ?? "",
            notice: { v: 1, ...noticeOf(session) },
          },
          now,
        );
        yield* tellJoined(session);
        yield* wake;
      }
      const participants =
        registry.list().find(({ huddle }) => huddle.huddleId === session.huddle.huddleId)
          ?.participants ?? [];
      const known = registry.find(groupId, session.huddle.huddleId);
      if (known?.huddle.rootId && known.huddle.rootId !== session.huddle.rootId) {
        session.huddle = known.huddle;
        yield* tellJoined(session);
      }
      if (
        participants.findIndex(({ sessionId }) => sessionId === session.id) >=
        PING_HUDDLE_MAX_PEOPLE
      ) {
        // Several came in for the last place.
        yield* inBackground(leave(session, Exit.fail(full)));
        continue;
      }
      if (Equal.equals(participants, session.told)) continue;
      session.told = participants;
      yield* Queue.offer(session.events, { _tag: "participants", participants });
    }
    yield* publishState;
  });

  /**
   * Says this session is there, to this server first and then to everyone. Does nothing when that
   * isn't due, so once it returns the others have heard.
   */
  const announce = Effect.fnUntraced(
    function* (current: Link, session: Session) {
      const now = yield* Clock.currentTimeMillis;
      if (now < session.dueAt || sessions.get(session.id) !== session) return;
      const type = session.due;
      registry.hear(
        {
          _tag: "notice",
          type,
          groupId: session.groupId,
          from: current.person.me,
          notice: { v: 1, ...noticeOf(session) },
        },
        now,
      );
      session.due = "heartbeat";
      session.dueAt = now + PING_HUDDLE_HEARTBEAT_MS;
      yield* settle(session.groupId);
      if (!sessions.has(session.id)) return;
      yield* sendNotice(current, session, type).pipe(
        Effect.onError(() =>
          Effect.sync(() => {
            session.due = type;
            session.dueAt = now;
          }),
        ),
      );
      session.refusals = 0;
    },
    (effect, _current, session) => session.turn.withPermits(1)(effect),
  );

  // Listening. It runs on the connection's reader, so nothing here may wait for the relay.

  const hearNotice = Effect.fnUntraced(function* (
    signal: Extract<HeardSignal, { _tag: "notice" }>,
    keys: ReadonlyArray<string>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const { type, groupId, from, notice } = signal;
    const key = `${groupId}/${notice.huddle.huddleId}`;
    const isMine = keys.includes(from);
    const here = [...sessions.values()].filter((session) => session.groupId === groupId);
    if (type === "decline") {
      if (isMine) rings.delete(key);
      else
        for (const session of here)
          if (session.huddle.huddleId === notice.huddle.huddleId)
            yield* Queue.offer(session.events, { _tag: "declined", pubkey: from });
      return yield* publishState;
    }
    const ended = registry.hear(type === "ring" ? { ...signal, type: "heartbeat" } : signal, now);
    if (type === "ring" && !isMine)
      rings.set(key, { groupId, huddle: notice.huddle, from, at: now });
    if (type === "join") for (const session of here) session.dueAt = now;
    if (ended) yield* onEnded(ended);
    yield* settle(groupId);
    yield* wake;
  });

  /** Drops whoever isn't a member any more: at once, and not when their heartbeats stop. */
  const keepMembers = Effect.fnUntraced(function* (
    groupId: string,
    members: ReadonlyArray<string>,
  ) {
    for (const { huddle, participants } of registry.list().filter((it) => it.groupId === groupId))
      for (const { pubkey, sessionId } of participants) {
        if (members.includes(pubkey)) continue;
        const own = sessions.get(sessionId);
        if (own) {
          yield* inBackground(leave(own, Exit.fail(notMember)));
          continue;
        }
        const ended = registry.drop(groupId, huddle.huddleId, sessionId);
        if (ended) yield* onEnded(ended);
      }
    for (const session of sessions.values())
      if (session.groupId === groupId)
        yield* Queue.offer(session.events, { _tag: "members", members });
    yield* settle(groupId);
  });

  /** They can come late or out of order: of two, the one NIP-01 keeps counts. */
  const hearMembers = Effect.fnUntraced(function* (groupId: string, list: NostrEvent) {
    const held = memberLists.get(groupId);
    if (held && byNewest(held, list) < 0) return;
    memberLists.set(groupId, list);
    yield* keepMembers(groupId, tagValues(list, "p"));
  });

  /** For what wasn't heard: the relay doesn't tell someone that they were removed. */
  const checkMembers = Effect.fn("PingHuddle.checkMembers")(function* (
    { person }: Link,
    groupId: string,
  ) {
    const held = memberLists.get(groupId);
    const lists = yield* person.connection.query([{ kinds: [KIND.groupMembers], "#d": [groupId] }]);
    const [newest] = lists.toSorted(byNewest);
    if (newest) return yield* hearMembers(groupId, newest);
    // The relay shows it to members only. One that came meanwhile says they are one again.
    if (memberLists.get(groupId) === held) yield* keepMembers(groupId, []);
  });

  const receive = (current: Link) => (event: NostrEvent) =>
    Effect.gen(function* () {
      const { me: own, secretKey } = current.person;
      if (event.kind === KIND.groupMembers) {
        const groupId = tagValue(event, "d");
        if (groupId && hasValidSignature(event)) yield* hearMembers(groupId, event);
        return;
      }
      if (event.kind !== KIND.huddleSignal || !hasValidSignature(event)) return;
      const signal = readSignal(event, own, secretKey);
      if (!signal) return;
      // Only for rings: a clock that is a little off must not hide people who are there.
      if (
        signal._tag === "notice" &&
        signal.type === "ring" &&
        Number(tagValue(event, "expiration")) * 1_000 <= (yield* Clock.currentTimeMillis)
      )
        return;
      if (signal._tag === "notice") {
        // What this server sent itself comes back too, and what someone sent before they were
        // removed may come after it.
        const list = memberLists.get(signal.groupId);
        if (signal.from === own || (list && !tagValues(list, "p").includes(signal.from))) return;
        return yield* hearNotice(signal, current.keys);
      }
      const { from, sealed, groupId } = signal;
      const session = sessions.get(sealed.to);
      if (session?.groupId !== groupId || registry.ownerOf(groupId, sealed.from) !== from) return;
      yield* Queue.offer(session.events, {
        _tag: "signal",
        from: { pubkey: from, sessionId: sealed.from },
        signal: sealed.signal,
      });
    });

  const failAll = Effect.fnUntraced(function* (error: TeamRelayError) {
    yield* Effect.forEach([...sessions.values()], (session) => leave(session, Exit.fail(error)), {
      discard: true,
    });
  });
  const forgetAll = Effect.suspend(() => {
    registry.clear();
    rings.clear();
    memberLists.clear();
    return publishState;
  });

  /** Ends what this computer is in without a word on the relay that comes next. */
  const endCalls = Effect.fn("PingHuddle.endCalls")(function* (error: TeamRelayError) {
    const old = link?.lost === false ? link : null;
    const held = [...sessions.values()];
    account = null;
    yield* closeLink;
    for (const session of held) {
      over.add(session.id);
      yield* remove(session, Exit.fail(error));
    }
    yield* forgetAll;
    // The others are still on the old relay. If this can't be sent, they notice in a while.
    if (old)
      yield* inBackground(
        Effect.forEach(held, (session) => sendNotice(old, session, "leave"), { discard: true }),
      );
  }, Effect.uninterruptible);

  const switchAccount = (error: TeamRelayError) =>
    Effect.suspend(() => {
      failures = 0;
      retryAt = 0;
      return endCalls(error);
    });

  /** Asks this computer and not the relay, which may be away just then. */
  const checkAccount = Effect.gen(function* () {
    if (account === null) return;
    const current = yield* relay.credentials.pipe(
      Effect.map(TeamRelayChat.relayAccount),
      // Settings or a key that can't be read say nothing about the account.
      Effect.catch((error) => Effect.succeed(endsAccount(error) ? null : account)),
    );
    if (account !== null && current !== account)
      yield* switchAccount(current === null ? signedOut : otherAccount);
  });

  /** The person's relay connection with this listening on it, opened if need be. */
  const connected = Effect.gen(function* () {
    // First, so that nothing connects for a feature that is off.
    yield* requireOn;
    const person = yield* chat.personSession.pipe(
      Effect.tapError((error) => (endsAccount(error) ? endCalls(error) : Effect.void)),
    );
    if (account !== null && account !== person.account) yield* endCalls(otherAccount);
    if (link && !link.lost && link.person.connection === person.connection) return link;
    yield* closeLink;
    // What changes until this one listens isn't heard.
    memberLists.clear();
    const keys = yield* person.keys.pipe(Effect.orElseSucceed(() => [person.me]));
    if (listenedOn !== person.connection) relayRefuses = false;
    listenedOn = person.connection;
    const opening: Link = { person, keys, scope: yield* Scope.fork(layerScope), lost: false };
    const lose = (reason?: TeamRelayError) =>
      Effect.suspend(() => {
        opening.lost = true;
        relayRefuses ||= reason !== undefined && isUnsupported(reason);
        return Clock.currentTimeMillis.pipe(
          Effect.tap((now) => Effect.sync(() => (lostAt = now))),
          Effect.andThen(backOff),
          Effect.andThen(publishState),
          Effect.andThen(wake),
        );
      });
    yield* person.connection
      .subscribe(
        "ping-huddles",
        [{ kinds: [KIND.huddleSignal, KIND.groupMembers], limit: 0 }],
        receive(opening),
        lose,
      )
      .pipe(
        Effect.andThen(
          person.connection.closed.pipe(Effect.andThen(lose()), Effect.forkIn(opening.scope)),
        ),
        Scope.provide(opening.scope),
      );
    link = opening;
    me = person.me;
    account = person.account;
    const now = yield* Clock.currentTimeMillis;
    if (now > lostAt + 2 * RETRY_CAP_MS) failures = 0;
    registry.restartClock(now);
    for (const session of sessions.values()) {
      session.due = "join";
      session.dueAt = now;
    }
    for (const groupId of new Set([...sessions.values()].map((session) => session.groupId)))
      yield* inBackground(checkMembers(opening, groupId));
    yield* publishState;
    yield* wake;
    return opening;
  }).pipe(lock.withPermits(1));

  // The loop

  const isOwn = (sessionId: string) => sessions.has(sessionId);

  /** Does what there is to do now, and answers when to look again if nothing wakes it before. */
  const tend = Effect.fn("PingHuddle.tend")(function* () {
    if (!(yield* isOn)) {
      yield* failAll(turnedOff);
      yield* closeLink.pipe(lock.withPermits(1));
      yield* forgetAll;
      return Number.POSITIVE_INFINITY;
    }
    const start = yield* Clock.currentTimeMillis;
    for (const session of sessions.values())
      if (session.detachedAt !== null && start >= session.detachedAt + RETURN_WITHIN_MS)
        yield* leave(session);
    if (watchers === 0 && sessions.size === 0) {
      yield* closeLink.pipe(lock.withPermits(1));
      yield* forgetAll;
      return Number.POSITIVE_INFINITY;
    }
    const returns = [...sessions.values()].flatMap(({ detachedAt }) =>
      detachedAt === null ? [] : [detachedAt + RETURN_WITHIN_MS],
    );
    if (start < retryAt) return Math.min(retryAt, ...returns);
    const current = yield* connected;
    for (const session of sessions.values()) {
      const now = yield* Clock.currentTimeMillis;
      if (now < session.dueAt) continue;
      yield* announce(current, session).pipe(
        Effect.catchIf(
          (error) => error.reason === "refused",
          (error) => {
            // Once may be a relay that is short of time; twice in a row it means it.
            if (error === unsupported || ++session.refusals >= 2)
              return leave(session, Exit.fail(error));
            session.dueAt = now + 2_000;
            return inBackground(checkMembers(current, session.groupId));
          },
        ),
      );
    }
    const now = yield* Clock.currentTimeMillis;
    const ended = registry.expire(now, isOwn);
    yield* Effect.forEach(ended, onEnded, { discard: true });
    for (const [key, ring] of rings) if (now >= ring.at + PING_HUDDLE_RING_MS) rings.delete(key);
    yield* Effect.forEach(new Set([...sessions.values()].map((s) => s.groupId)), settle, {
      discard: true,
    });
    yield* publishState;
    return Math.min(
      registry.nextExpiry(isOwn),
      ...returns,
      ...[...sessions.values()].map((session) => session.dueAt),
      ...[...rings.values()].map((ring) => ring.at + PING_HUDDLE_RING_MS),
    );
  });

  yield* tend().pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) =>
        // An expected failure is the relay being away. Causes here never hold a signal.
        (Cause.hasDies(cause) ? Effect.logError("Ping huddles failed", cause) : Effect.void).pipe(
          Effect.andThen(backOff),
          Effect.map(() => retryAt),
        ),
    ),
    Effect.flatMap((at) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) =>
          at === Number.POSITIVE_INFINITY
            ? Queue.take(wakes)
            : Queue.take(wakes).pipe(Effect.timeoutOption(Math.max(0, at - now))),
        ),
      ),
    ),
    Effect.forever,
    Effect.forkScoped,
  );
  const settingsChanges = yield* settings.subscribeChanges;
  yield* settingsChanges.pipe(
    Stream.runForEach(() => checkAccount.pipe(Effect.andThen(wake))),
    Effect.forkScoped,
  );
  // The same key may belong to someone else now.
  yield* relay.accountChanges.pipe(
    Stream.runForEach(() => switchAccount(otherAccount).pipe(Effect.andThen(wake))),
    Effect.forkScoped,
  );

  // Calls

  const huddles: PingHuddle["Service"]["huddles"] = Stream.unwrap(
    Effect.gen(function* () {
      yield* connected;
      yield* Effect.acquireRelease(Effect.sync(() => watchers++).pipe(Effect.andThen(wake)), () =>
        Effect.sync(() => watchers--).pipe(Effect.andThen(wake)),
      );
      return SubscriptionRef.changes(state);
    }),
  );

  /** Posts the message whose thread is the huddle's chat, unless it joined an earlier huddle. */
  const postRoot = Effect.fn("PingHuddle.postRoot")(function* (session: Session) {
    const { groupId, huddle } = session;
    yield* Effect.sleep(ANNOUNCE_AFTER);
    const known = () => registry.find(groupId, huddle.huddleId);
    if (!known()) return;
    const [starter] = yield* namesOf([huddle.startedBy]);
    yield* Effect.gen(function* () {
      // In an announcement channel only admins may post; the huddle then has no thread.
      const { eventId } = yield* chat.act({
        _tag: "post",
        groupId,
        content: `${starter} started a huddle`,
      });
      if (!eventId) return;
      const held = known();
      if (!held) return yield* Effect.asVoid(chat.act({ _tag: "delete", groupId, eventId }));
      held.huddle = { ...held.huddle, rootId: eventId };
      session.dueAt = yield* Clock.currentTimeMillis;
      yield* settle(groupId);
      yield* wake;
    }).pipe(Effect.uninterruptible);
  });

  const attach = Effect.fnUntraced(function* (input: PingHuddleJoinInput) {
    yield* requireOn;
    if (over.has(input.sessionId)) return yield* otherAccount;
    const isBack = input.joinedAt !== null && input.huddle !== null;
    // Coming back needs no relay: the loop says it is here once there is one again.
    const isAway = (error: TeamRelayError) => isBack && error.reason === "unreachable";
    const current = sessions.has(input.sessionId)
      ? null
      : yield* connected.pipe(Effect.catchIf(isAway, () => Effect.succeed(null)));
    const now = yield* Clock.currentTimeMillis;
    const events = yield* Queue.unbounded<PingHuddleEvent, TeamRelayError | Cause.Done>();
    const held = sessions.get(input.sessionId);
    if (held) {
      if (held.groupId !== input.groupId) return yield* refused("That session is in use.");
      yield* Queue.end(held.events);
      Object.assign(held, { events, detachedAt: null, media: input.media, dueAt: now, told: [] });
      yield* tellJoined(held);
      yield* settle(held.groupId);
      if (isBack)
        yield* inBackground(
          connected.pipe(Effect.flatMap((link) => checkMembers(link, held.groupId))),
        );
      yield* wake;
      return held;
    }
    // It left just now, and it doesn't say what to come back to.
    if (!current && !isBack) return yield* refused("You aren't in this huddle any more.");
    const { groupId } = input;
    const known =
      (input.huddle && registry.find(groupId, input.huddle.huddleId)) ?? registry.current(groupId);
    if (!isBack && known && known.sessions.size >= PING_HUDDLE_MAX_PEOPLE) return yield* full;
    const isNew = !known && !isBack;
    const session: Session = {
      id: input.sessionId,
      groupId,
      turn: yield* Semaphore.make(1),
      huddle: known?.huddle ??
        (isBack ? input.huddle : null) ?? {
          huddleId: input.sessionId,
          startedAt: now,
          startedBy: current?.person.me ?? "",
        },
      joinedAt: input.joinedAt ?? now,
      media: input.media,
      events,
      detachedAt: null,
      due: "join",
      dueAt: now,
      refusals: 0,
      told: [],
    };
    sessions.set(session.id, session);
    yield* tellJoined(session);
    if (!current) {
      yield* wake;
      return session;
    }
    // Here and not in the loop, so that whoever joins hears why it was refused.
    yield* announce(current, session).pipe(
      Effect.catchIf(isAway, () => Effect.void),
      Effect.onError(() => remove(session, Exit.void)),
    );
    // Someone may have been removed while this server was away.
    if (isBack) yield* inBackground(checkMembers(current, groupId));
    // Meanwhile it may have joined one that started just before.
    if (isNew && session.huddle.huddleId === session.id) yield* inBackground(postRoot(session));
    yield* wake;
    return session;
  });

  const join: PingHuddle["Service"]["join"] = (input) =>
    Stream.unwrap(
      Effect.acquireRelease(
        attach(input).pipe(Effect.map((session) => [session, session.events] as const)),
        ([session, events]) =>
          Effect.gen(function* () {
            // It left, or the client is back already on another stream.
            if (sessions.get(session.id) !== session || session.events !== events) return;
            session.detachedAt = yield* Clock.currentTimeMillis;
            yield* wake;
          }),
      ).pipe(Effect.map(([, events]) => Stream.fromQueue(events))),
    );

  const act: PingHuddle["Service"]["act"] = Effect.fn("PingHuddle.act")(function* (action) {
    yield* requireOn;
    if (action._tag === "decline") {
      const key = `${action.groupId}/${action.huddleId}`;
      const ring = rings.get(key);
      rings.delete(key);
      yield* publishState;
      if (!ring) return;
      const ringsOn = account;
      const { person } = yield* connected;
      if (account !== ringsOn) return;
      const at = yield* address(person, action.groupId, action.huddleId);
      const notice = {
        huddle: ring.huddle,
        session: action.huddleId,
        joinedAt: at.nowMs,
        media: { audio: false, video: false, screenSince: null },
        people: [],
      };
      // The second one stops the ringing on this person's other computers.
      for (const to of [ring.from, person.me])
        yield* person.connection.publish(buildNotice(at, "decline", notice, to));
      return;
    }
    const session = sessions.get(action.sessionId);
    if (action._tag === "leave") return session ? yield* leave(session) : undefined;
    if (!session) return yield* refused("You aren't in this huddle any more.");
    // Kept through an outage, for when there is someone to tell again.
    if (action._tag === "media") session.media = action.media;
    const current = yield* connected;
    // The account may have changed meanwhile.
    if (!sessions.has(session.id)) return yield* otherAccount;
    switch (action._tag) {
      case "media": {
        session.dueAt = yield* Clock.currentTimeMillis;
        return yield* announce(current, session);
      }
      case "ring": {
        for (const to of new Set(action.people))
          yield* sendNotice(current, session, "ring", { to });
        return;
      }
      case "signal": {
        const { to, signal } = action;
        if (registry.ownerOf(session.groupId, to.sessionId) !== to.pubkey)
          return yield* refused("They left the huddle.");
        const local = sessions.get(to.sessionId);
        // Two clients of this server need no relay to find each other.
        if (local) {
          yield* Queue.offer(local.events, {
            _tag: "signal",
            from: { pubkey: current.person.me, sessionId: session.id },
            signal,
          });
          return;
        }
        const events = buildSignals(
          yield* address(current.person, session.groupId, session.huddle.huddleId),
          to.pubkey,
          { from: session.id, to: to.sessionId, signal },
        );
        if (!events)
          return yield* new TeamRelayError({
            reason: "too-large",
            detail: "This device's call setup is too big for the relay.",
          });
        // Their computer ignores a session it hasn't heard of.
        yield* announce(current, session);
        yield* Effect.forEach(events, current.person.connection.publish, { discard: true }).pipe(
          Effect.tapError(({ reason }) =>
            // One of the two may just have been removed.
            reason === "refused"
              ? inBackground(checkMembers(current, session.groupId))
              : Effect.void,
          ),
        );
      }
    }
  });

  return PingHuddle.of({ huddles, join, act });
});

export const layer = Layer.effect(PingHuddle, make);
