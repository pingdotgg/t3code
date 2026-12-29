/**
 * Thread invites, owner side: posts invites and grants access when an invitee asks (claim on
 * join). The relay keeps no invite records yet, so they live as relay events in the conversation
 * (threadInvites.ts) and this server grants with the owner's own `teamrelay.sharethread`.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import { bytesToHex, randomBytes } from "@noble/hashes/utils";
import {
  TEAM_RELAY_THREAD_INVITE_PROMPT_CHANNEL_MAX_SECONDS,
  type TeamRelayThreadInviteSummary,
  type TeamRelayThreadShareAction,
} from "@t3tools/contracts/teamRelayChat";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import { type ThreadId } from "@t3tools/contracts/baseSchemas";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { KIND, signEvent, tagValue, threadReplyTags, type NostrEvent } from "./nostr.ts";
import * as TeamRelay from "./TeamRelay.ts";
import * as TeamRelayChat from "./TeamRelayChat.ts";
import * as TeamRelayHost from "./TeamRelayHost.ts";
import { isPersonalSlackThreadOrAncestor } from "./personalSlackTaint.ts";
import {
  INVITE_TOPIC,
  REDEEM_TOPIC,
  RESULT_TOPIC,
  STATE_TOPIC,
  inviteDraft,
  parseInvite,
  parseInviteReaction,
  raisedLevel,
  reactionTarget,
  requestRefusal,
  resultTags,
  stateTags,
  type InviteRecord,
} from "./threadInvites.ts";

type InviteAction = Extract<
  TeamRelayThreadShareAction,
  { readonly _tag: "invite" | "revokeInvite" | "removePerson" | "stopSharing" }
>;

export class TeamRelayThreadInvites extends Context.Service<
  TeamRelayThreadInvites,
  {
    readonly act: (action: InviteAction) => Effect.Effect<void, TeamRelayError>;
    /** This thread's invites, newest first. */
    readonly list: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<TeamRelayThreadInviteSummary>, TeamRelayError>;
    /** Answers requests to join while a relay URL is set, catching up on missed ones first. */
    readonly start: Effect.Effect<void>;
    /** One pass over unanswered requests, for `start` and tests. */
    readonly catchUp: Effect.Effect<void, TeamRelayError>;
  }
>()("t3/teamRelay/TeamRelayThreadInvites") {}

/** How many of this person's invites, and answers to them, one pass reads. */
const SCAN_LIMIT = 500;

const decodeShares = Schema.decodeUnknownEffect(
  Schema.Struct({
    shares: Schema.Array(
      Schema.Struct({
        subjectType: Schema.String,
        subjectId: Schema.String,
        level: Schema.Literals(["view", "comment", "suggest", "prompt", "full"]),
      }),
    ),
  }),
);
const decodeResolved = Schema.decodeUnknownEffect(Schema.Struct({ personId: Schema.String }));

const refused = (detail: string) => new TeamRelayError({ reason: "refused", detail });
const isTeamRelayError = Schema.is(TeamRelayError);

const make = Effect.gen(function* () {
  const relay = yield* TeamRelay.TeamRelay;
  const chat = yield* TeamRelayChat.TeamRelayChat;
  const host = yield* TeamRelayHost.TeamRelayHost;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettingsService;
  const sql = yield* SqlClient.SqlClient;
  const layerScope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);
  /** Requests already answered, by event id; the relay remembers the rest. */
  const answered = new Set<string>();

  const nowSeconds = Clock.currentTimeMillis.pipe(Effect.map((ms) => Math.floor(ms / 1000)));

  const publish = Effect.fn("TeamRelayThreadInvites.publish")(function* (draft: {
    readonly kind: number;
    readonly tags: ReadonlyArray<ReadonlyArray<string>>;
    readonly content: string;
  }) {
    const person = yield* chat.personSession;
    const event = signEvent(person.secretKey, { ...draft, created_at: yield* nowSeconds });
    yield* person.connection.publish(event);
    return event;
  });

  const personIdOf = (pubkey: string) =>
    host.callAsHost("teamrelay.resolvekey", [pubkey]).pipe(
      Effect.flatMap(decodeResolved),
      Effect.map((resolved) => resolved.personId),
      Effect.option,
    );

  /** Every invite this person sent, with the owner's answers and closings on each. */
  const myInvites = Effect.fn("TeamRelayThreadInvites.myInvites")(function* () {
    const person = yield* chat.personSession;
    const invites = (yield* person.connection.query([
      { kinds: [KIND.chat], authors: [person.me], "#t": [INVITE_TOPIC], limit: SCAN_LIMIT },
    ])).flatMap((event) => parseInvite(event) ?? []);
    const ids = invites.map((invite) => invite.eventId);
    const marks =
      ids.length === 0
        ? []
        : yield* person.connection.query([
            {
              kinds: [KIND.reaction],
              authors: [person.me],
              "#t": [RESULT_TOPIC, STATE_TOPIC],
              "#e": ids,
              limit: SCAN_LIMIT * 4,
            },
          ]);
    return invites
      .map((invite) => {
        let state: "open" | "revoked" | "deleted" = "open";
        const latest = new Map<string, { at: number; outcome: string }>();
        for (const mark of marks) {
          if (reactionTarget(mark) !== invite.eventId) continue;
          const reaction = parseInviteReaction(mark);
          if (!reaction || reaction.inviteId !== invite.inviteId) continue;
          if (reaction._tag === "state") {
            if (state !== "deleted") state = reaction.state;
          } else if (reaction._tag === "result") {
            const previous = latest.get(reaction.person);
            if (!previous || mark.created_at >= previous.at)
              latest.set(reaction.person, { at: mark.created_at, outcome: reaction.outcome });
          }
        }
        const joined = [...latest].flatMap(([key, { outcome }]) =>
          outcome === "joined" ? [key] : [],
        );
        const removed = new Set(
          [...latest].flatMap(([key, { outcome }]) => (outcome === "removed" ? [key] : [])),
        );
        return { invite, state, joined, removed };
      })
      .sort((a, b) => b.invite.createdAt - a.invite.createdAt);
  });

  const invite = Effect.fn("TeamRelayThreadInvites.invite")(function* (
    action: Extract<InviteAction, { readonly _tag: "invite" }>,
  ) {
    const overview = yield* chat.overview;
    const conversation = overview.channels.find((c) => c.groupId === action.conversation);
    if (!conversation || !conversation.member)
      return yield* refused("Join that conversation before inviting it.");
    if (conversation.kind === "t3_thread")
      return yield* refused("A shared thread can't be invited to another thread.");
    if (conversation.archived) return yield* refused("That channel is archived.");
    const main = (key: string) =>
      overview.people.find((person) => person.pubkey === key)?.sameAs ?? key;
    const bots = new Set(overview.people.flatMap((p) => (p.bot ? [p.pubkey] : [])));
    // Frozen now: who is in the conversation at this moment, people only.
    const humans = conversation.members.filter(
      (key) => key !== overview.me && main(key) !== overview.me && !bots.has(key),
    );
    if (humans.length === 0) return yield* refused("There's nobody else here to invite.");
    const chosen = action.people === undefined ? humans : [...new Set(action.people.map(main))];
    if (chosen.some((key) => !humans.includes(key)))
      return yield* refused("Invite only people in this conversation.");
    const scope = action.people === undefined ? "conversation" : "people";
    const oneToOne = conversation.kind === "dm" && humans.length === 1;
    if (action.expiresInSeconds === null && !oneToOne)
      return yield* refused("Only a one-to-one DM can have an invite that never expires.");
    const channelWide = conversation.kind !== "dm" && scope === "conversation";
    if (
      action.level === "prompt" &&
      channelWide &&
      (action.expiresInSeconds === null ||
        action.expiresInSeconds > TEAM_RELAY_THREAD_INVITE_PROMPT_CHANNEL_MAX_SECONDS)
    )
      return yield* refused("A channel-wide invite to message the agent expires within 24 hours.");
    const keysOf = (key: string) => [
      key,
      ...overview.people.flatMap((p) => (p.sameAs === key ? [p.pubkey] : [])),
    ];
    const shell = yield* orchestrator
      .getThreadShell(action.threadId)
      .pipe(Effect.mapError(() => refused("The thread could not be read.")));
    if (shell === null) return yield* refused("No such thread.");
    if (yield* isPersonalSlackThreadOrAncestor(sql, action.threadId)) {
      return yield* refused("A thread that has read personal Slack cannot be shared in Ping.");
    }
    const groupId = yield* host.ensureThread(action.threadId);
    const person = yield* chat.personSession;
    const now = yield* nowSeconds;
    const project = [action.project, shell.branch].filter(Boolean).join(" · ");
    const draft = inviteDraft({
      secretKey: person.secretKey,
      conversation: action.conversation,
      replyTags: action.rootId
        ? threadReplyTags({ rootId: action.rootId, alsoToChannel: action.alsoToChannel })
        : [],
      inviteId: bytesToHex(randomBytes(12)),
      groupId,
      level: action.level,
      scope,
      expiresAt: action.expiresInSeconds === null ? null : now + action.expiresInSeconds,
      invitees: chosen.flatMap(keysOf),
      mentions: chosen,
      inviteeCount: chosen.length,
      readers: [...chosen.flatMap(keysOf), ...keysOf(overview.me)],
      meta: { title: shell.title.slice(0, 200) || "T3 thread", ...(project ? { project } : {}) },
      ...(action.note?.trim() ? { note: action.note.trim() } : {}),
      threadId: action.threadId,
      ownerKeys: keysOf(overview.me),
    });
    yield* publish({ kind: KIND.chat, ...draft });
  });

  const invitesOf = Effect.fn("TeamRelayThreadInvites.invitesOf")(function* (threadId: ThreadId) {
    const groupId = yield* host.groupIdOf(threadId);
    return (yield* myInvites()).filter((entry) => entry.invite.groupId === groupId);
  });

  const close = (invite: InviteRecord, state: "revoked" | "deleted") =>
    publish({ kind: KIND.reaction, tags: stateTags(invite, state), content: "🚫" });

  const answer = (input: {
    readonly invite: InviteRecord;
    readonly person: string;
    readonly requestId?: string;
    readonly outcome: "joined" | "refused" | "removed";
    readonly reason?: string;
  }) =>
    publish({
      kind: KIND.reaction,
      tags: resultTags(input),
      content: input.outcome === "joined" ? "✓" : "✗",
    }).pipe(Effect.tap(() => Effect.sync(() => input.requestId && answered.add(input.requestId))));

  const act = Effect.fn("TeamRelayThreadInvites.act")(function* (action: InviteAction) {
    switch (action._tag) {
      case "invite":
        return yield* invite(action);
      case "revokeInvite": {
        const found = (yield* myInvites()).find(
          (entry) => entry.invite.inviteId === action.inviteId,
        );
        if (!found) return yield* refused("No such invite for this thread.");
        if (found.state === "open") yield* close(found.invite, "revoked");
        return;
      }
      case "removePerson": {
        const groupId = yield* host.groupIdOf(action.threadId);
        yield* relay.call("teamrelay.unsharethread", [groupId, "person", action.personId]);
        // Keeps them out of open invites too: their join answers turn to `removed`.
        for (const entry of yield* invitesOf(action.threadId))
          for (const key of entry.joined) {
            const personId = yield* personIdOf(key);
            if (personId._tag === "Some" && personId.value === action.personId)
              yield* answer({ invite: entry.invite, person: key, outcome: "removed" });
          }
        return;
      }
      case "stopSharing": {
        const groupId = yield* host.groupIdOf(action.threadId);
        const listed = yield* relay.call("teamrelay.listthreadshares", [groupId]).pipe(
          Effect.flatMap(decodeShares),
          Effect.catchIf(
            (error) => isTeamRelayError(error) && error.status === 404,
            () => Effect.succeed({ shares: [] }),
          ),
          Effect.mapError((error) =>
            isTeamRelayError(error) ? error : refused("The relay's share list was not understood."),
          ),
        );
        for (const share of listed.shares)
          yield* relay.call("teamrelay.unsharethread", [
            groupId,
            share.subjectType,
            share.subjectId,
          ]);
        for (const entry of yield* invitesOf(action.threadId))
          if (entry.state === "open") yield* close(entry.invite, "revoked");
        return;
      }
    }
  });

  const list = Effect.fn("TeamRelayThreadInvites.list")(function* (threadId: ThreadId) {
    return (yield* invitesOf(threadId)).map(
      ({ invite, state, joined }): TeamRelayThreadInviteSummary => ({
        inviteId: invite.inviteId,
        conversation: invite.conversation,
        eventId: invite.eventId,
        level: invite.level,
        scope: invite.scope,
        invitees: new Set(invite.invitees).size,
        joined: joined.length,
        sentAt: invite.createdAt,
        expiresAt: invite.expiresAt,
        state,
      }),
    );
  });

  /** Whether the request's sender is one of the invite's people, by person, not only by key. */
  const isInvitee = Effect.fn("TeamRelayThreadInvites.isInvitee")(function* (
    invite: InviteRecord,
    sender: string,
  ) {
    if (invite.invitees.includes(sender)) return true;
    const senderId = yield* personIdOf(sender);
    if (senderId._tag === "None") return false;
    for (const key of invite.invitees) {
      const id = yield* personIdOf(key);
      if (id._tag === "Some" && id.value === senderId.value) return true;
    }
    return false;
  });

  /**
   * Answers one request to join. A request whose answer can't be sent stays unanswered, and
   * the next pass tries again; granting twice is harmless, as a level never goes down.
   */
  const handle = Effect.fn("TeamRelayThreadInvites.handle")(function* (
    request: NostrEvent,
    byId: ReadonlyMap<
      string,
      { invite: InviteRecord; state: "open" | "revoked" | "deleted"; removed: ReadonlySet<string> }
    >,
  ) {
    if (answered.has(request.id)) return;
    const reaction = parseInviteReaction(request);
    const target = reactionTarget(request);
    const entry = target ? byId.get(target) : undefined;
    if (reaction?._tag !== "redeem" || !entry || entry.invite.inviteId !== reaction.inviteId)
      return;
    const { invite } = entry;
    if (tagValue(request, "h") !== invite.conversation) return;
    const refuse = (reason: string) =>
      answer({ invite, person: request.pubkey, requestId: request.id, outcome: "refused", reason });
    const threadId = yield* host.threadOf(invite.groupId);
    const shell =
      threadId === undefined
        ? null
        : yield* orchestrator.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => undefined));
    if (shell === undefined) return; // Unreadable for now: try again on the next pass.
    let state = entry.state;
    if (shell === null && state === "open") {
      yield* close(invite, "deleted");
      state = "deleted";
    }
    const refusal = requestRefusal({ invite, request, state, now: yield* nowSeconds });
    if (refusal !== null) return yield* refuse(refusal);
    if (yield* isPersonalSlackThreadOrAncestor(sql, threadId!)) {
      if (state === "open") yield* close(invite, "revoked");
      return yield* refuse("this thread has read personal Slack and cannot be shared");
    }
    if (entry.removed.has(request.pubkey)) return yield* refuse("the owner removed your access");
    if (!(yield* isInvitee(invite, request.pubkey))) return yield* refuse("you weren't invited");
    const personId = yield* personIdOf(request.pubkey);
    if (personId._tag === "None") return yield* refuse("you weren't invited");
    const sharing = yield* host.sharing(threadId!);
    const existing = sharing.shares.find(
      (share) => share.subjectType === "person" && share.subjectId === personId.value,
    )?.level;
    const level = raisedLevel(existing, invite.level);
    if (level !== null) {
      const granted = yield* relay
        .call("teamrelay.sharethread", [invite.groupId, "person", personId.value, level])
        .pipe(
          Effect.as(null),
          Effect.catch((error) => Effect.succeed(error)),
        );
      if (granted !== null) {
        if (granted.reason === "refused") return yield* refuse(granted.detail);
        return yield* granted;
      }
    }
    yield* answer({ invite, person: request.pubkey, requestId: request.id, outcome: "joined" });
  });

  const catchUp = lock
    .withPermits(1)(
      Effect.gen(function* () {
        const person = yield* chat.personSession;
        const [requests, answers, invites] = yield* Effect.all(
          [
            person.connection.query([
              {
                kinds: [KIND.reaction],
                "#p": [person.me],
                "#t": [REDEEM_TOPIC],
                limit: SCAN_LIMIT,
              },
            ]),
            person.connection.query([
              {
                kinds: [KIND.reaction],
                authors: [person.me],
                "#t": [RESULT_TOPIC],
                limit: SCAN_LIMIT * 4,
              },
            ]),
            myInvites(),
          ],
          { concurrency: "unbounded" },
        );
        for (const done of answers) {
          const reaction = parseInviteReaction(done);
          if (reaction?._tag === "result" && reaction.requestId) answered.add(reaction.requestId);
        }
        const byId = new Map(invites.map((entry) => [entry.invite.eventId, entry] as const));
        for (const request of [...requests].sort((a, b) => a.created_at - b.created_at))
          yield* handle(request, byId);
        // A deleted thread's open invites are closed, so their cards say so.
        for (const entry of invites) {
          if (entry.state !== "open") continue;
          const threadId = yield* host.threadOf(entry.invite.groupId);
          if (threadId === undefined) continue;
          const shell = yield* orchestrator
            .getThreadShell(threadId)
            .pipe(Effect.orElseSucceed(() => undefined));
          if (shell === null) yield* close(entry.invite, "deleted");
        }
      }),
    )
    .pipe(Effect.withSpan("TeamRelayThreadInvites.catchUp"));

  /**
   * Live requests run a catch-up pass rather than one at a time: it reads the invite's current
   * state and answers, and is serialized, so two requests never race.
   */
  const start = Effect.gen(function* () {
    const enabled = settings.getSettings.pipe(
      Effect.map((s) => s.teamRelayUrl.trim() !== ""),
      Effect.orElseSucceed(() => false),
    );
    const attempt = Effect.gen(function* () {
      if (!(yield* enabled)) return yield* Effect.fail("off" as const);
      const person = yield* chat.personSession;
      yield* catchUp;
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* person.connection.subscribe(
            "thread-invite-requests",
            [{ kinds: [KIND.reaction], "#p": [person.me], "#t": [REDEEM_TOPIC], limit: 0 }],
            () => catchUp.pipe(Effect.ignore, Effect.forkIn(layerScope), Effect.asVoid),
          );
          yield* person.connection.closed;
        }),
      );
      return yield* Effect.fail("closed" as const);
    });
    yield* attempt.pipe(
      // oxlint-disable-next-line t3code/no-unbounded-retry -- answers join requests for the life of the server while a relay URL is set; the capped backoff ends only when layerScope closes
      Effect.retry(
        Schedule.min([Schedule.exponential("30 seconds"), Schedule.spaced("5 minutes")]),
      ),
      Effect.ignore,
      Effect.forkIn(layerScope),
    );
  });

  return TeamRelayThreadInvites.of({ act, list, start, catchUp });
});

export const layer = Layer.effect(TeamRelayThreadInvites, make);
