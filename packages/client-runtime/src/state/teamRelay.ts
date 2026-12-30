import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import {
  teamRelayConversationKey,
  type TeamRelayChatAction,
  type TeamRelayChatEvent,
  type TeamRelayChatMessage,
  type TeamRelayChatOverview,
  type TeamRelayPresenceStatus,
  type TeamRelayReadCursor,
  type TeamRelayReadReceipt,
  type TeamRelayThreadActivityEntry,
} from "@t3tools/contracts/teamRelayChat";
import { type TeamRelayPersonStatus } from "@t3tools/contracts/teamRelayPeople";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  runAtomCommand,
  squashAtomCommandFailure,
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";
import { isPingFeatureOn } from "../pingFeatures.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as Persistence from "../platform/persistence.ts";
import { createPingHuddleAtoms } from "./pingHuddle.ts";
import { createPingContentAtoms } from "./pingContent.ts";
import { createPingStateAtoms, followPingInbox } from "./pingState.ts";
import { createPingFilesAtoms } from "./pingFilesAtoms.ts";

/**
 * Team Relay (Labs) per environment: that server's key, who the relay says it belongs to, the
 * org's people and org admin for relay Admins, and legal holds for Compliance Officers. Every
 * action refreshes them all, so Settings never shows a stale role, grant or session.
 */
export function createTeamRelayEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
  options: {
    readonly serverConfigValueAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<ServerConfig | null>;
  },
) {
  const commandScheduler = createAtomCommandScheduler();
  const status = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:team-relay:status",
    tag: WS_METHODS.teamRelayStatus,
  });
  const chat = createTeamRelayChatAtoms(runtime, commandScheduler, options.serverConfigValueAtom);
  const bots = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:team-relay:bots",
    tag: WS_METHODS.teamRelayBots,
  });
  const org = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:team-relay:org",
    tag: WS_METHODS.teamRelayOrg,
  });
  const holds = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:team-relay:holds",
    tag: WS_METHODS.teamRelayHolds,
  });
  const refreshAll = (environmentId: EnvironmentId, registry: AtomRegistry.AtomRegistry) =>
    Effect.sync(() => {
      registry.refresh(status({ environmentId, input: {} }));
      registry.refresh(chat.people({ environmentId, input: {} }));
      registry.refresh(bots({ environmentId, input: {} }));
      registry.refresh(org({ environmentId, input: {} }));
      registry.refresh(holds({ environmentId, input: {} }));
    });
  const serialPerEnvironment = {
    mode: "serial" as const,
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  };
  return {
    status,
    bots,
    org,
    holds,
    ...chat,
    ...createPingStateAtoms(runtime, commandScheduler, options.serverConfigValueAtom),
    ...createPingHuddleAtoms(runtime, commandScheduler, options.serverConfigValueAtom),
    ...createPingContentAtoms(runtime, commandScheduler),
    ...createPingFilesAtoms(runtime, commandScheduler),
    pingWebhooks: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team-relay:ping-webhooks",
      tag: WS_METHODS.teamRelayPingWebhooks,
      scheduler: commandScheduler,
    }),
    personalSlack: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team-relay:personal-slack",
      tag: WS_METHODS.teamRelayPersonalSlack,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
    }),
    /** Who and which channels an officer can pick; the relay audits each read, so read on open. */
    complianceDirectory: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:team-relay:compliance-directory",
      tag: WS_METHODS.teamRelayComplianceDirectory,
      staleTimeMs: 5 * 60_000,
    }),
    /** Hold history, search and export; the relay audits each, so they run on demand. */
    compliance: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team-relay:compliance",
      tag: WS_METHODS.teamRelayCompliance,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
    }),
    admin: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team-relay:admin",
      tag: WS_METHODS.teamRelayAdmin,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: ({ environmentId }, registry) => refreshAll(environmentId, registry),
    }),
    /** The TruSphere page to open; the bind lands later, from the browser, on the server. */
    startTruSphereSignIn: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team-relay:start-trusphere-sign-in",
      tag: WS_METHODS.teamRelayStartTruSphereSignIn,
      scheduler: commandScheduler,
    }),
    /** Relay trust first; `connected: false` means go on with the Google sign-in. */
    connectTruSphere: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team-relay:connect-trusphere",
      tag: WS_METHODS.teamRelayConnectTruSphere,
      scheduler: commandScheduler,
      onSettled: ({ environmentId }, registry) => refreshAll(environmentId, registry),
    }),
    /** Redeems the code TruSphere's page showed; the key is bound when it succeeds. */
    completeTruSphereSignIn: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team-relay:complete-trusphere-sign-in",
      tag: WS_METHODS.teamRelayCompleteTruSphereSignIn,
      scheduler: commandScheduler,
      onSettled: ({ environmentId }, registry) => refreshAll(environmentId, registry),
    }),
    cancelTruSphereSignIn: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team-relay:cancel-trusphere-sign-in",
      tag: WS_METHODS.teamRelayCancelTruSphereSignIn,
      scheduler: commandScheduler,
    }),
    rotateKey: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team-relay:rotate-key",
      tag: WS_METHODS.teamRelayRotateKey,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: ({ environmentId }, registry) => refreshAll(environmentId, registry),
    }),
  };
}

/** What arrived live for the conversation on screen, on top of its history pages. */
export interface TeamRelayLiveState {
  /** Newest version of each message posted or edited since the subscription opened. */
  readonly messages: ReadonlyArray<TeamRelayChatMessage>;
  readonly deleted: ReadonlySet<string>;
  readonly activity: ReadonlyArray<TeamRelayThreadActivityEntry>;
  /** Conversation key → newest activity time, for conversations not on screen. */
  readonly pings: Readonly<Record<string, number>>;
  /** Key → status until a time in ms on this device's clock (older states leave it out). */
  readonly presence?: Readonly<Record<string, TeamRelayLivePresence>>;
  /** Key → typing in the conversation on screen until a time in ms on this device's clock. */
  readonly typing?: Readonly<Record<string, number>>;
  /** Key → their newest receipt in the conversation on screen, since the subscription opened. */
  readonly receipts?: Readonly<Record<string, TeamRelayReadReceipt>>;
  /** Key → their newest custom status from the relay; `status: null` means they cleared it. */
  readonly statuses?: Readonly<Record<string, TeamRelayLiveStatus>>;
  /** Monotonic counters for targeted Ping files/pins/bookmarks/links live refresh (flag `files`). */
  readonly pingPinsVersion?: number;
  readonly pingBookmarksVersion?: number;
  readonly pingAttachmentsVersion?: number;
  readonly pingLinksVersion?: number;
}

export interface TeamRelayLiveStatus {
  readonly status: TeamRelayPersonStatus | null;
  /** When it was set (unix seconds), to pick the newest across a person's keys. */
  readonly at: number;
}

export interface TeamRelayLivePresence {
  readonly status: TeamRelayPresenceStatus;
  readonly until: number;
}

export const EMPTY_TEAM_RELAY_LIVE: TeamRelayLiveState = {
  messages: [],
  deleted: new Set(),
  activity: [],
  pings: {},
  presence: {},
  typing: {},
  receipts: {},
  statuses: {},
};
const LIVE_LIMIT = 500;

/**
 * One live event folded in. Expiries count from `now`, when it arrived here, never from a
 * sender's or server's clock.
 */
export function applyTeamRelayChatEvent(
  state: TeamRelayLiveState,
  event: TeamRelayChatEvent,
  now: number,
): TeamRelayLiveState {
  switch (event._tag) {
    case "message": {
      const rest = state.messages.filter((m) => m.id !== event.message.id);
      const { [event.message.author]: _typed, ...typing } = state.typing ?? {};
      return {
        ...state,
        messages: [...rest, event.message].slice(-LIVE_LIMIT),
        typing,
      };
    }
    case "presence":
      return {
        ...state,
        presence: {
          ...state.presence,
          [event.pubkey]: { status: event.status, until: now + event.expiresIn * 1000 },
        },
      };
    case "status": {
      const held = state.statuses?.[event.pubkey];
      if (held && held.at > event.at) return state;
      return {
        ...state,
        statuses: { ...state.statuses, [event.pubkey]: { status: event.status, at: event.at } },
      };
    }
    case "typing":
      return {
        ...state,
        typing: { ...state.typing, [event.pubkey]: now + event.expiresIn * 1000 },
      };
    case "receipt":
      return {
        ...state,
        receipts: { ...state.receipts, [event.receipt.pubkey]: event.receipt },
      };
    case "activity":
      return { ...state, activity: [...state.activity, event.entry].slice(-LIVE_LIMIT) };
    case "deleted":
      return { ...state, deleted: new Set([...state.deleted, ...event.ids]) };
    case "ping":
      return { ...state, pings: { ...state.pings, [event.key]: event.at } };
    case "pingFilesChanged":
      if (event.kind === "pins") {
        return { ...state, pingPinsVersion: (state.pingPinsVersion ?? 0) + 1 };
      }
      if (event.kind === "bookmarks") {
        return { ...state, pingBookmarksVersion: (state.pingBookmarksVersion ?? 0) + 1 };
      }
      if (event.kind === "links") {
        return { ...state, pingLinksVersion: (state.pingLinksVersion ?? 0) + 1 };
      }
      return { ...state, pingAttachmentsVersion: (state.pingAttachmentsVersion ?? 0) + 1 };
    case "overviewChanged":
    case "incoming":
      return state;
  }
}

/** The newest `incoming` events, numbered so a listener can tell which it has not seen. */
export interface TeamRelayIncomingState {
  readonly sequence: number;
  readonly events: ReadonlyArray<{
    readonly sequence: number;
    readonly key: string;
    readonly message: TeamRelayChatMessage;
    readonly inThread: boolean;
    readonly groupMentioned: boolean;
  }>;
}

const EMPTY_INCOMING: TeamRelayIncomingState = { sequence: 0, events: [] };
const INCOMING_LIMIT = 50;

function applyIncoming(
  state: TeamRelayIncomingState,
  event: TeamRelayChatEvent,
): TeamRelayIncomingState {
  if (event._tag !== "incoming") return state;
  const sequence = state.sequence + 1;
  const entry = {
    sequence,
    key: event.key,
    message: event.message,
    inThread: event.inThread,
    groupMentioned: event.groupMentioned === true,
  };
  return { sequence, events: [...state.events, entry].slice(-INCOMING_LIMIT) };
}

let overviewRevision = 0;

/**
 * Each `overviewChanged` as a value never seen before. A refresh trigger fires only when its
 * value changes, and every `overviewChanged` compares equal to the last, so passing the events
 * through refreshed the overview (and its unread counts) once and never again.
 */
export const overviewChangeSignals = <E, R>(stream: Stream.Stream<TeamRelayChatEvent, E, R>) =>
  stream.pipe(
    Stream.filter((event) => event._tag === "overviewChanged"),
    Stream.mapAccum(
      () => 0,
      (previous, event) => {
        const revision = ++overviewRevision;
        const people = event.people ? revision : previous;
        return [people, [{ revision, people }]] as const;
      },
    ),
  );

// The relay batches read notifications. Clear counts immediately against this snapshot only,
// so a newly received mention or another account always has its own counts.
export function withLocalReads<E>(
  source: Atom.Atom<AsyncResult.AsyncResult<TeamRelayChatOverview, E>>,
) {
  const views = new WeakMap<TeamRelayChatOverview, Atom.Writable<TeamRelayChatOverview>>();
  const view = (snapshot: TeamRelayChatOverview) => {
    let current = views.get(snapshot);
    if (!current) {
      current = Atom.make(snapshot);
      views.set(snapshot, current);
    }
    return current;
  };
  return Atom.writable(
    (get) => AsyncResult.map(get(source), (snapshot) => get(view(snapshot))),
    (ctx, change: { groupId: string; cursor: TeamRelayReadCursor | null; failed?: boolean }) => {
      const snapshot = AsyncResult.getOrElse(ctx.get(source), () => null);
      if (!snapshot) return;
      const index = snapshot.channels.findIndex((channel) => channel.groupId === change.groupId);
      const original = snapshot.channels[index];
      if (!original || !original.member || original.archived || original.kind === "t3_thread")
        return;
      const atom = view(snapshot);
      const current = ctx.get(atom);
      const row = current.channels[index];
      if (!row || (change.failed && row.readCursor !== change.cursor)) return;
      const { cursor } = change;
      const next =
        !change.failed &&
        cursor &&
        cursor.at >= original.lastActivityAt &&
        (!original.readCursor || cursor.at >= original.readCursor.at)
          ? {
              ...original,
              readCursor: cursor,
              lastActivityAt: cursor.at,
              unreadCount: 0,
              mentionCount: 0,
            }
          : original;
      if (row === next) return;
      const channels = current.channels.slice();
      channels[index] = next;
      ctx.set(atom, { ...current, channels });
    },
    (refresh) => refresh(source),
  );
}

function createTeamRelayChatAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
  commandScheduler: ReturnType<typeof createAtomCommandScheduler>,
  serverConfigValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>,
) {
  const overviewChanges = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:team-relay:chat-overview-changes",
    tag: WS_METHODS.teamRelayChatSubscribe,
    transform: overviewChangeSignals,
  });
  const peopleChanges = Atom.family((environmentId: EnvironmentId) =>
    Atom.map(
      overviewChanges({ environmentId, input: { conversation: null } }),
      (result) => AsyncResult.getOrElse(result, () => ({ people: 0 })).people,
    ),
  );
  const refreshOnPeopleChange = ({ environmentId }: { readonly environmentId: EnvironmentId }) =>
    peopleChanges(environmentId);
  // Its `lastActivityAt` means something else once the `sidebar` flag changes.
  const overviewRefreshes = Atom.family((environmentId: EnvironmentId) => {
    const sidebarOn = Atom.map(serverConfigValueAtom(environmentId), (config) =>
      isPingFeatureOn(config, "sidebar"),
    );
    return Atom.make((get) => ({
      changes: get(overviewChanges({ environmentId, input: { conversation: null } })),
      sidebarOn: get(sidebarOn),
    }));
  });
  const serverOverview = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:team-relay:chat-overview",
    tag: WS_METHODS.teamRelayChatOverview,
    refreshTrigger: ({ environmentId }) => overviewRefreshes(environmentId),
  });
  const overlay = Atom.family((source: ReturnType<typeof serverOverview>) =>
    withLocalReads(source),
  );
  const chatOverview = (...args: Parameters<typeof serverOverview>) =>
    overlay(serverOverview(...args));
  const updateRead = (
    { environmentId, input }: { environmentId: EnvironmentId; input: TeamRelayChatAction },
    registry: AtomRegistry.AtomRegistry,
    failed = false,
  ) => {
    if (input._tag !== "setReadCursor" || input.conversation._tag !== "group") return;
    registry.set(chatOverview({ environmentId, input: {} }), {
      groupId: input.conversation.groupId,
      cursor: input.cursor,
      failed,
    });
  };
  const refreshOverview = (environmentId: EnvironmentId, registry: AtomRegistry.AtomRegistry) =>
    Effect.sync(() => registry.refresh(chatOverview({ environmentId, input: {} })));
  const threadSharing = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:team-relay:thread-sharing",
    tag: WS_METHODS.teamRelayThreadSharing,
    refreshTrigger: refreshOnPeopleChange,
  });
  const myProfile = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:team-relay:my-profile",
    tag: WS_METHODS.teamRelayMyProfile,
    staleTimeMs: 5 * 60_000,
  });
  return {
    chatOverview,
    pingInboxOlder: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team-relay:ping-inbox-older",
      tag: WS_METHODS.teamRelayPingInboxOlder,
      scheduler: commandScheduler,
    }),
    pingInbox: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:team-relay:ping-inbox",
      tag: WS_METHODS.teamRelayPingInbox,
      transform: followPingInbox,
      idleTtlMs: 0,
    }),
    people: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:team-relay:people",
      tag: WS_METHODS.teamRelayPeople,
      refreshTrigger: refreshOnPeopleChange,
    }),
    /** People who can be named in a team bot's access list, by relay person id. */
    peopleCandidates: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:team-relay:people-candidates",
      tag: WS_METHODS.teamRelayPeopleCandidates,
      refreshTrigger: refreshOnPeopleChange,
      staleTimeMs: 60_000,
    }),
    /** One page of a conversation; `before` pages back from the oldest message shown. */
    chatHistory: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:team-relay:chat-history",
      tag: WS_METHODS.teamRelayChatHistory,
      staleTimeMs: 60_000,
    }),
    /** An older page, fetched from a handler so the conversation can prepend it. */
    chatHistoryPage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team-relay:chat-history-page",
      tag: WS_METHODS.teamRelayChatHistory,
      scheduler: commandScheduler,
    }),
    chatLive: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:team-relay:chat-live",
      tag: WS_METHODS.teamRelayChatSubscribe,
      transform: (stream) =>
        stream.pipe(
          Stream.mapEffect((event) =>
            Clock.currentTimeMillis.pipe(Effect.map((now) => ({ event, now }))),
          ),
          Stream.scan(
            () => EMPTY_TEAM_RELAY_LIVE,
            (state, { event, now }) => applyTeamRelayChatEvent(state, event, now),
          ),
        ),
    }),
    /** New messages from other conversations, for notifications. Subscribe with `incoming: true`. */
    chatIncoming: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:team-relay:chat-incoming",
      tag: WS_METHODS.teamRelayChatSubscribe,
      transform: (stream) => stream.pipe(Stream.scan(() => EMPTY_INCOMING, applyIncoming)),
    }),
    chatAction: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team-relay:chat-action",
      tag: WS_METHODS.teamRelayChatAction,
      scheduler: commandScheduler,
      onStart: (target, registry) => updateRead(target, registry),
      onSettled: (target, registry, exit) =>
        exit._tag === "Failure"
          ? Effect.sync(() => updateRead(target, registry, true))
          : Effect.void,
      onSuccess: ({ environmentId, input }, registry) =>
        [
          "setEmoji",
          "channelRules",
          "restoreChannel",
          "archiveChannel",
          "createChannel",
          "join",
          "leave",
          "leaveThread",
          "startDm",
          "sendConfidential",
          "forward",
          "markAllRead",
        ].includes(input._tag ?? "")
          ? refreshOverview(environmentId, registry)
          : Effect.void,
    }),
    threadSharing,
    /** TruSphere cards for the people on screen; the server caches them about an hour. */
    personCards: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:team-relay:person-cards",
      tag: WS_METHODS.teamRelayPersonCards,
      staleTimeMs: 5 * 60_000,
    }),
    personProfile: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:team-relay:person-profile",
      tag: WS_METHODS.teamRelayPersonProfile,
      staleTimeMs: 60_000,
    }),
    myProfile,
    /** Saves own profile fields; a status change is published on the relay too. */
    updateMyProfile: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team-relay:update-my-profile",
      tag: WS_METHODS.teamRelayUpdateMyProfile,
      scheduler: commandScheduler,
      concurrency: {
        mode: "serial" as const,
        key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
      },
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => registry.refresh(myProfile({ environmentId, input: {} }))),
    }),
    threadShareAction: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team-relay:thread-share-action",
      tag: WS_METHODS.teamRelayThreadShareAction,
      scheduler: commandScheduler,
      concurrency: {
        mode: "serial" as const,
        key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
      },
      onSettled: ({ environmentId, input }, registry) =>
        Effect.sync(() => {
          // A revoke from an invite card names only the invite; its card updates live.
          if ("threadId" in input)
            registry.refresh(threadSharing({ environmentId, input: { threadId: input.threadId } }));
          registry.refresh(chatOverview({ environmentId, input: {} }));
        }),
    }),
  };
}

export const isTeamRelayError = Schema.is(TeamRelayError);

/** The relay's own words for a failed call, without the error's "Team Relay:" prefix. */
export function teamRelayFailure(error: unknown): string | null {
  if (isTeamRelayError(error)) return error.detail;
  return error instanceof Error ? error.message : null;
}

export async function startMessagingDm(
  registry: AtomRegistry.AtomRegistry,
  relay: ReturnType<typeof createTeamRelayEnvironmentAtoms>,
  environmentId: EnvironmentId,
  pubkey: string,
  fallback: string,
) {
  const result = await runAtomCommand(
    registry,
    relay.chatAction,
    { environmentId, input: { _tag: "startDm", people: [pubkey] } },
    { reportFailure: false },
  );
  if (result._tag === "Failure")
    return { error: teamRelayFailure(squashAtomCommandFailure(result)) ?? fallback };
  if (result.value.groupId === undefined) return { error: fallback };
  return {
    params: {
      environmentId,
      conversationKey: teamRelayConversationKey({ _tag: "group", groupId: result.value.groupId }),
      focusComposer: true,
    },
  };
}
