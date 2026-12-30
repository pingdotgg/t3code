/**
 * Working on a conversation with teammates: who else has it open, and handing it to someone. Both
 * go through the cloud, which decides who may see what. Nothing of the conversation is sent there.
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  CabriCodeHandoff,
  CabriCodeHandoffCreateInput,
  CabriCodeHandoffListQuery,
  CabriCodeHandoffRecipients,
  CabriCodeHandoffStatus,
  CabriCodeOrgId,
  CabriCodePresenceParticipant,
  CabriCodePresenceState,
} from "@t3tools/contracts/cabricodeCloud";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import type * as HttpClient from "effect/http/HttpClient";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type M, type Msg, msg, part, plural } from "gt-i18n";

import { managedRelaySessionAtom, type ManagedRelaySession } from "../relay/managedRelayState.ts";
import { formatRelativeTimeLabel } from "../relativeTime.ts";
import { makeCloudClient, signedInTarget } from "./cabricodeCloudClient.ts";
import { createRuntimeCommand } from "./runtime.ts";

const HEARTBEAT = "15 seconds";
const TYPING_LASTS = "5 seconds";
const INBOX_REFRESH = "60 seconds";
const LOCATE_RETRY = "60 seconds";
/** An hour. Opening the thread again starts over. */
const LOCATE_RETRIES = 60;
const PAGE_SIZE = 50;

export type HandoffView = "inbox" | "sent" | "resolved";

export interface HandoffInbox {
  /** Newest first, of all the organizations of the person. */
  readonly items: ReadonlyArray<CabriCodeHandoff>;
  /** An organization has more than what is shown. */
  readonly truncated: boolean;
}

/** What an app knows of the person in front of it. Each `on…` returns the way to stop. */
export interface PresenceSignals {
  readonly isVisible: () => boolean;
  readonly onVisibleChange: (listener: () => void) => () => void;
  /** The message the person has not sent yet. It never leaves the app. */
  readonly draftText: (thread: ScopedThreadRef) => string;
  readonly onDraftsChange: (listener: () => void) => () => void;
  readonly deviceLabel: () => string;
}

const VIEW_QUERIES: Record<HandoffView, ReadonlyArray<CabriCodeHandoffListQuery>> = {
  inbox: [
    { box: "inbox", status: "open" },
    { box: "inbox", status: "acknowledged" },
  ],
  sent: [{ box: "sent" }],
  resolved: [{ box: "all", status: "resolved" }],
};

/** What `read` says now, and again after each call of the listener. */
const follow = <A>(subscribe: (listener: () => void) => () => void, read: () => A) =>
  Stream.callback<A>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const stop = subscribe(() => Queue.offerUnsafe(queue, read()));
        Queue.offerUnsafe(queue, read());
        return stop;
      }),
      (stop) => Effect.sync(stop),
    ),
  );

/** `typing` for a moment after each edit, and `idle` while the app is out of view. */
export const presenceStates = (
  thread: ScopedThreadRef,
  from: PresenceSignals,
): Stream.Stream<CabriCodePresenceState> => {
  const visible = follow(from.onVisibleChange, from.isVisible);
  const typing = follow(from.onDraftsChange, () => from.draftText(thread)).pipe(
    Stream.changes,
    Stream.zipWithIndex,
    Stream.switchMap(([text, edits]) =>
      // What was there already is no typing, and neither is a message that left.
      edits === 0 || text.trim() === ""
        ? Stream.succeed(false)
        : Stream.concat(
            Stream.succeed(true),
            Stream.fromEffect(Effect.as(Effect.sleep(TYPING_LASTS), false)),
          ),
    ),
  );
  return visible.pipe(
    Stream.zipLatestWith(typing, (isVisible, isTyping) =>
      !isVisible ? ("idle" as const) : isTyping ? ("typing" as const) : ("viewing" as const),
    ),
    Stream.changes,
  );
};

export function createMultiplayerAtoms<R, E>(
  runtime: Atom.AtomRuntime<HttpClient.HttpClient | R, E>,
  options: {
    readonly label: string;
    readonly relayUrl: () => string;
    readonly presence: PresenceSignals;
  },
) {
  const { label, relayUrl, presence } = options;

  const connect = Effect.fnUntraced(function* (session: ManagedRelaySession | null) {
    const target = yield* signedInTarget(relayUrl(), session);
    return yield* makeCloudClient(target.relayUrl, target.sessionJwt);
  });

  /** The organization that a machine belongs to, or null when the person can share it with nobody. */
  const locate = Effect.fn("multiplayer.locate")(function* (
    session: ManagedRelaySession | null,
    environmentId: EnvironmentId,
  ) {
    if (session === null || relayUrl() === "") return null;
    const client = yield* connect(session);
    return yield* client.presenceClient.locate({ params: { environmentId } }).pipe(
      Effect.map(({ orgId }): CabriCodeOrgId | null => orgId),
      Effect.catchTags({ CabriCodeNotFoundError: () => Effect.succeed(null) }),
    );
  });

  /**
   * The teammates who have the thread open. Reading it is what makes the person present to them, so
   * only a view of the thread may, and it says goodbye when the last one goes.
   */
  const participantsAtom = Atom.family((thread: ScopedThreadRef) => {
    const { environmentId, threadId } = thread;
    const present = (session: ManagedRelaySession, orgId: CabriCodeOrgId) => {
      const beat = (state: CabriCodePresenceState) =>
        connect(session).pipe(
          Effect.flatMap((client) =>
            client.presenceClient.heartbeat({
              params: { orgId },
              payload: { environmentId, threadId, state, deviceLabel: presence.deviceLabel() },
            }),
          ),
          Effect.map(({ participants }) =>
            participants.filter(({ userId }) => userId !== session.accountId),
          ),
          // The next one may get through; until then nobody is known to be there.
          Effect.orElseSucceed((): ReadonlyArray<CabriCodePresenceParticipant> => []),
        );
      const leave = connect(session).pipe(
        Effect.flatMap((client) =>
          client.presenceClient.leave({ params: { orgId }, query: { environmentId, threadId } }),
        ),
        // It ends by itself soon after the last heartbeat.
        Effect.ignore,
      );
      return presenceStates(thread, presence).pipe(
        Stream.switchMap((state) =>
          state === "idle"
            ? Stream.fromEffect(beat(state))
            : Stream.fromEffectSchedule(beat(state), Schedule.spaced(HEARTBEAT)),
        ),
        Stream.ensuring(leave),
      );
    };
    return runtime
      .atom((get) => {
        const session = get(managedRelaySessionAtom);
        return Stream.fromEffect(
          locate(session, environmentId).pipe(
            Effect.retry({ schedule: Schedule.spaced(LOCATE_RETRY), times: LOCATE_RETRIES }),
            Effect.orElseSucceed(() => null),
          ),
        ).pipe(
          Stream.flatMap((orgId) =>
            session === null || orgId === null ? Stream.succeed([]) : present(session, orgId),
          ),
        );
      })
      .pipe(Atom.withLabel(`${label}:presence:${environmentId}:${threadId}`));
  });

  /** Whom a conversation on the machine can go to; null when the machine has no organization. */
  const recipientsAtom = Atom.family((environmentId: EnvironmentId) =>
    runtime
      .atom((get) => {
        const session = get(managedRelaySessionAtom);
        return Effect.gen(function* () {
          const orgId = yield* locate(session, environmentId);
          if (orgId === null) return null;
          const client = yield* connect(session);
          const recipients = yield* client.handoffsClient.recipients({ params: { orgId } });
          return { orgId, ...recipients };
        });
      })
      .pipe(Atom.withLabel(`${label}:handoff-recipients:${environmentId}`)),
  );

  const loadHandoffs = Effect.fn("multiplayer.handoffs")(function* (
    session: ManagedRelaySession | null,
    view: HandoffView,
  ) {
    const client = yield* connect(session);
    const { orgs } = yield* client.orgs.list();
    const pages = yield* Effect.forEach(
      orgs.flatMap(({ id }) => VIEW_QUERIES[view].map((query) => ({ orgId: id, query }))),
      ({ orgId, query }) =>
        client.handoffsClient
          .list({ params: { orgId }, query: { ...query, limit: PAGE_SIZE } })
          // Suspended, or left since the list was read: the others still count.
          .pipe(
            Effect.catchTags({
              CabriCodeNotFoundError: () => Effect.succeed({ items: [], nextCursor: null }),
            }),
          ),
      { concurrency: 4 },
    );
    return {
      items: pages
        .flatMap(({ items }) => items)
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)),
      truncated: pages.some(({ nextCursor }) => nextCursor !== null),
    } satisfies HandoffInbox;
  });
  const handoffsAtom = Atom.family((view: HandoffView) =>
    runtime
      .atom((get) => loadHandoffs(get(managedRelaySessionAtom), view))
      .pipe(Atom.withRefresh(INBOX_REFRESH), Atom.withLabel(`${label}:handoffs:${view}`)),
  );
  /** How many handoffs nobody has acknowledged; null while signed out. */
  const newHandoffCountAtom = Atom.make((get) =>
    get(managedRelaySessionAtom) === null
      ? null
      : AsyncResult.match(get(handoffsAtom("inbox")), {
          onInitial: () => 0,
          onFailure: () => 0,
          onSuccess: ({ value }) => value.items.filter(({ status }) => status === "open").length,
        }),
  ).pipe(Atom.withLabel(`${label}:new-handoffs`));
  const refreshHandoffs = (registry: AtomRegistry.AtomRegistry) =>
    Effect.sync(() => {
      for (const view of ["inbox", "sent", "resolved"] as const) {
        registry.refresh(handoffsAtom(view));
      }
    });

  const send = createRuntimeCommand(runtime, {
    label: `${label}:send-handoff`,
    execute: (
      input: { readonly orgId: CabriCodeOrgId; readonly handoff: CabriCodeHandoffCreateInput },
      registry,
    ) =>
      connect(registry.get(managedRelaySessionAtom)).pipe(
        Effect.flatMap((client) =>
          client.handoffsClient.send({ params: { orgId: input.orgId }, payload: input.handoff }),
        ),
        Effect.tap(() => refreshHandoffs(registry)),
      ),
  });

  const setStatus = createRuntimeCommand(runtime, {
    label: `${label}:update-handoff`,
    execute: (
      input: {
        readonly handoff: Pick<CabriCodeHandoff, "id" | "orgId">;
        readonly status: CabriCodeHandoffStatus;
      },
      registry,
    ) =>
      connect(registry.get(managedRelaySessionAtom)).pipe(
        Effect.flatMap((client) =>
          client.handoffsClient.update({
            params: { orgId: input.handoff.orgId, handoffId: input.handoff.id },
            payload: { status: input.status },
          }),
        ),
        // Also after a refusal: someone else may have changed or deleted it.
        Effect.ensuring(refreshHandoffs(registry)),
      ),
  });

  const remove = createRuntimeCommand(runtime, {
    label: `${label}:delete-handoff`,
    execute: (handoff: Pick<CabriCodeHandoff, "id" | "orgId">, registry) =>
      connect(registry.get(managedRelaySessionAtom)).pipe(
        Effect.flatMap((client) =>
          client.handoffsClient.delete({
            params: { orgId: handoff.orgId, handoffId: handoff.id },
          }),
        ),
        Effect.ensuring(refreshHandoffs(registry)),
      ),
  });

  return {
    participantsAtom,
    recipientsAtom,
    handoffsAtom,
    newHandoffCountAtom,
    send,
    setStatus,
    remove,
  };
}

export const HANDOFF_VIEWS: ReadonlyArray<{ readonly view: HandoffView; readonly label: string }> =
  [
    { view: "inbox", label: msg("For you") },
    { view: "sent", label: msg("Sent") },
    { view: "resolved", label: msg("Resolved") },
  ];

export type HandoffAction = "acknowledge" | "resolve" | "reopen" | "delete";

/** What the person can do with it. The cloud decides again. */
export function handoffActions(
  handoff: Pick<CabriCodeHandoff, "status" | "fromUserId">,
  accountId: string | null,
): ReadonlyArray<HandoffAction> {
  const sent = handoff.fromUserId === accountId;
  return [
    ...(handoff.status === "open" && !sent ? (["acknowledge"] as const) : []),
    handoff.status === "resolved" ? "reopen" : "resolve",
    ...(sent ? (["delete"] as const) : []),
  ];
}

export const HANDOFF_ACTION_STATUS: Record<
  Exclude<HandoffAction, "delete">,
  CabriCodeHandoffStatus
> = { acknowledge: "acknowledged", resolve: "resolved", reopen: "open" };

export const HANDOFF_ACTION_LABELS: Record<HandoffAction, string | Msg> = {
  acknowledge: msg({ context: "verb, tell the sender you will look" })`Acknowledge`,
  resolve: msg({ context: "verb, mark a handoff as done" })`Resolve`,
  reopen: msg({ context: "verb, mark a handoff as not done" })`Reopen`,
  delete: msg({ context: "verb, delete a handoff" })`Delete`,
};

export const HANDOFFS_EMPTY: Record<HandoffView, string> = {
  inbox: msg("Nothing is waiting for you."),
  sent: msg("You have not handed off a thread yet."),
  resolved: msg("No handoff is resolved yet."),
};

/** The line under the title of a handoff: who, when, and what became of it. */
export function handoffFacts(
  handoff: CabriCodeHandoff,
  accountId: string | null,
  now: number,
  m: M,
): string {
  const { fromName: name, toName, status } = handoff;
  return [
    handoff.fromUserId === accountId
      ? m(msg`To ${{ name: toName }}`)
      : handoff.toTeamId === null
        ? m(msg`From ${{ name }}`)
        : m(msg`From ${{ name }} to ${{ team: toName }}`),
    formatRelativeTimeLabel(handoff.createdAt, m, now),
    ...(status === "acknowledged"
      ? [m(msg({ context: "state of a handoff" })`Acknowledged`)]
      : status === "resolved"
        ? [m(msg({ context: "state of a handoff" })`Resolved`)]
        : []),
  ].join(" · ");
}

export interface HandoffRecipientOption {
  /** People and teams share one list, so their ids carry the kind. */
  readonly value: string;
  readonly label: string;
  readonly input: Pick<CabriCodeHandoffCreateInput, "toUserId" | "toTeamId">;
}

type LoadedRecipients = CabriCodeHandoffRecipients | null;

/** The choices, and why there are none; `undefined` is still loading. */
export function handoffRecipientChoices(
  result: AsyncResult.AsyncResult<LoadedRecipients, unknown>,
  m: M,
) {
  const loaded = AsyncResult.getOrElse(result, () => undefined);
  const people = (loaded?.members ?? []).map(({ userId, displayName }): HandoffRecipientOption => ({
    value: `user:${userId}`,
    label: displayName,
    input: { toUserId: userId },
  }));
  const teams = (loaded?.teams ?? []).map(({ teamId, name }): HandoffRecipientOption => ({
    value: `team:${teamId}`,
    label: name,
    input: { toTeamId: teamId },
  }));
  const failed = AsyncResult.isFailure(result) && !result.waiting;
  const problem = failed
    ? m(msg("Could not reach the server. Check your connection, then try again."))
    : loaded === null
      ? m(
          msg(
            "This environment does not belong to an organization, so there is nobody to hand off to.",
          ),
        )
      : loaded !== undefined && people.length + teams.length === 0
        ? m(msg("There is nobody else in the organization yet."))
        : null;
  return { people, teams, failed, problem };
}

/** What one person is doing, with the device they do it on. */
export function presenceLabel(participant: CabriCodePresenceParticipant, m: M): string {
  const { displayName: name, state, deviceLabel } = participant;
  const what =
    state === "typing"
      ? m(msg`${{ name }} is typing`)
      : state === "viewing"
        ? m(msg`${{ name }} is viewing`)
        : m(msg`${{ name }} is away`);
  return deviceLabel === undefined ? what : `${what} · ${deviceLabel}`;
}

/** Everyone in one line, for where there is room for only one. */
export function presenceSummary(
  participants: ReadonlyArray<CabriCodePresenceParticipant>,
  m: M,
): string | null {
  const [first] = participants;
  if (first === undefined) return null;
  const typing = participants.filter(({ state }) => state === "typing");
  if (typing.length > 1) return m(msg("Several people are typing"));
  if (typing.length === 1) return m(msg`${{ name: typing[0]!.displayName }} is typing`);
  if (participants.length === 1) return presenceLabel(first, m);
  const count = participants.length - 1;
  return m(
    msg`${{ name: first.displayName }} ${plural(
      { count },
      { one: part`and ${{ count }} other are here`, other: part`and ${{ count }} others are here` },
    )}`,
  );
}

/** One letter or two, for a person without a picture. */
export function presenceInitials(name: string): string {
  const words = name.trim().split(/\s+/u);
  const first = [...(words[0] ?? "")][0] ?? "?";
  const last = words.length > 1 ? ([...(words.at(-1) ?? "")][0] ?? "") : "";
  return (first + last).toUpperCase();
}
