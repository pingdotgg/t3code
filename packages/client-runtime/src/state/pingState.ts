import { applyInboxPatch, type InboxPage } from "./pingInbox.ts";
import type { PingInboxPatch } from "@t3tools/contracts/pingInbox";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  isPingStateDocumentOn,
  PING_STATE_IMPORTED_AT,
  PING_STATE_DOCUMENT_FEATURES,
  type PingStateDocument,
  type PingStateDocumentEntries,
  type PingStateEntries,
  type PingStateEvent,
  type PingStateUpdate,
  type PingStateValue,
  type PingSyncStatus,
} from "@t3tools/contracts/pingState";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { readPingNotificationPrefs, type PingNotifySynced } from "./pingNotify.ts";
import { readPingMutes } from "./pingSidebarDocument.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  subscribe,
  subscriptionRetryDelay,
  type EnvironmentRpcStreamFailure,
} from "../rpc/client.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentSubscriptionAtomFamily,
  type AtomCommandScheduler,
} from "./runtime.ts";

const isRelayError = Schema.is(TeamRelayError);

interface Entry {
  readonly id: string;
  readonly value: unknown;
  readonly updatedAt: number;
}
type Entries = Readonly<Record<string, Entry>>;
/** The documents a server sent, by name; one whose flag is off is absent. */
type Documents = Readonly<Partial<Record<PingStateDocument, Entries>>>;

const byId = (entries: ReadonlyArray<Entry>): Entries =>
  Object.fromEntries(entries.map((entry) => [entry.id, entry]));

interface PingState {
  readonly docs: Documents;
  /** Null until the server said, or while every Ping document's flag is off. */
  readonly sync: PingSyncStatus | null;
  /** Another object for every snapshot. */
  readonly snapshot: object | null;
  readonly subscribedAt?: number | undefined;
}
export const EMPTY_PING_STATE: PingState = { docs: {}, sync: null, snapshot: null };

/** The server's stream ended; it is asked again in a moment, unless every flag is off. */
interface PingStateStopped {
  readonly _tag: "stopped";
  readonly reason: TeamRelayError["reason"];
}

/** One event folded in. A document that didn't change keeps its identity. */
export function applyPingStateEvent(
  state: PingState,
  event: PingStateEvent | PingStateStopped,
): PingState {
  switch (event._tag) {
    case "stopped":
      // What was there still is, except when it was turned off.
      return event.reason === "disabled" ? EMPTY_PING_STATE : { ...state, sync: "offline" };
    case "sync":
      return { ...state, sync: event.sync };
    case "snapshot":
    case "changed": {
      const snapshot = event._tag === "snapshot";
      const docs: { [Doc in PingStateDocument]?: Entries } = snapshot ? {} : { ...state.docs };
      for (const { doc, entries } of event.docs) docs[doc] = { ...docs[doc], ...byId(entries) };
      return snapshot
        ? { docs, sync: event.sync, snapshot: {}, subscribedAt: event.subscribedAt }
        : { ...state, docs };
    }
  }
}

type PingStateFailure = EnvironmentRpcStreamFailure<typeof WS_METHODS.teamRelayPingState>;

/** Keep the previous value while a relay failure backs off. A disabled view stays closed. */
const retryPing = <A, R, B>(
  events: Stream.Stream<A, PingStateFailure, R>,
  stopped: (error: TeamRelayError) => Stream.Stream<B>,
) =>
  Stream.suspend(() => {
    let failures = 0;
    const attempt = (): Stream.Stream<A | B, Exclude<PingStateFailure, TeamRelayError>, R> =>
      events.pipe(
        Stream.tap(() => Effect.sync(() => (failures = 0))),
        Stream.catchTag("TeamRelayError", (error) =>
          Stream.concat(
            stopped(error),
            error.reason === "disabled"
              ? Stream.empty
              : Stream.unwrap(
                  Effect.sleep(subscriptionRetryDelay("1 second", failures++)).pipe(
                    Effect.map(attempt),
                  ),
                ),
          ),
        ),
      );
    return attempt();
  });

export const followPingState = <R>(events: Stream.Stream<PingStateEvent, PingStateFailure, R>) =>
  retryPing(events, ({ reason }) =>
    Stream.succeed<PingStateStopped>({ _tag: "stopped", reason }),
  ).pipe(Stream.scan(() => EMPTY_PING_STATE, applyPingStateEvent));

export const followPingInbox = <R>(events: Stream.Stream<PingInboxPatch, PingStateFailure, R>) =>
  retryPing(events, (error) => Stream.succeed({ error: error.detail })).pipe(
    Stream.mapAccum(
      (): InboxPage | undefined => undefined,
      (
        page,
        event,
      ): readonly [InboxPage | undefined, readonly (InboxPage | { error: string })[]] => {
        if ("error" in event) return [page, page ? [] : [event]];
        const next = applyInboxPatch(page, event);
        return [next, [next]];
      },
    ),
  );

/** A change made here that the subscription may not show yet. */
export interface PingStateLocalChange {
  /** Which update made it. */
  readonly update: number;
  readonly doc: PingStateDocument;
  readonly id: string;
  readonly value: unknown;
  /** The server's stamp once saved; null while the request runs. */
  readonly savedAt: number | null;
  /** The snapshot that was shown when it was made. */
  readonly snapshot: object | null;
}

/**
 * Not saved yet, or perhaps not told yet. A later snapshot has every saved change in it, or is of
 * another relay or person, where this one never happened.
 */
const mayShow = (change: PingStateLocalChange, { snapshot }: PingState) =>
  change.savedAt === null || change.snapshot === snapshot;

/** A document as this person should see it: their own changes at once, until the server is as new. */
export function withLocalChanges(
  doc: PingStateDocument,
  state: PingState,
  changes: ReadonlyArray<PingStateLocalChange>,
): Entries | null {
  const entries = state.docs[doc];
  if (!entries) return null;
  const shown: Record<string, Entry> = {};
  // In the order they were made, so each shows over the one it replaced.
  for (const change of changes) {
    if (change.doc !== doc || !mayShow(change, state)) continue;
    const { id, value, savedAt } = change;
    const held = shown[id]?.updatedAt ?? entries[id]?.updatedAt;
    // Over an import it is already the person's own, as the server will stamp it.
    if (savedAt === null)
      shown[id] = {
        id,
        value,
        updatedAt: held === PING_STATE_IMPORTED_AT ? held + 1 : (held ?? 0),
      };
    else if (savedAt > (held ?? -1)) shown[id] = { id, value, updatedAt: savedAt };
  }
  return Object.keys(shown).length === 0 ? entries : { ...entries, ...shown };
}

/**
 * The changes after `update` was saved. Earlier ones to the same entries are done; before that they
 * stay, because a refused change goes back to them.
 */
export function saveLocalChanges(
  changes: ReadonlyArray<PingStateLocalChange>,
  update: number,
  saved: PingStateDocumentEntries,
): ReadonlyArray<PingStateLocalChange> {
  const stamps = byId(saved.entries);
  return changes.flatMap((change) => {
    const stamp = change.doc === saved.doc ? stamps[change.id]?.updatedAt : undefined;
    if (stamp === undefined || change.update > update) return [change];
    return change.update === update ? [{ ...change, savedAt: stamp }] : [];
  });
}

/** The changes the subscription doesn't show yet. They stay however long that takes. */
const undeliveredChanges = (
  changes: ReadonlyArray<PingStateLocalChange>,
  state: PingState,
): ReadonlyArray<PingStateLocalChange> =>
  changes.filter(
    (change) =>
      mayShow(change, state) &&
      (change.savedAt === null ||
        change.savedAt > (state.docs[change.doc]?.[change.id]?.updatedAt ?? -1)),
  );

/** How long to wait for what is synced before deciding without it. */
const NOTIFY_LOADING_MS = 10_000;

const DOCUMENTS = Object.keys(PING_STATE_DOCUMENT_FEATURES) as ReadonlyArray<PingStateDocument>;

/** Ping state per environment: each document live, and one command that changes them. */
export function createPingStateAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  scheduler: AtomCommandScheduler,
  serverConfigValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>,
) {
  /** Whether that computer syncs anything. A config that isn't here yet doesn't say it doesn't. */
  const isAnyOn = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const features = get(serverConfigValueAtom(environmentId))?.settings.pingFeatures;
      return !features || DOCUMENTS.some((doc) => isPingStateDocumentOn(features, doc));
    }),
  );
  const subscription = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "environment-data:team-relay:ping-state",
    subscribe: (_input: Record<string, never>) =>
      // A refresh must retain the last document until the server supplies its replacement.
      followPingState(subscribe(WS_METHODS.teamRelayPingState, {})).pipe(Stream.drop(1)),
    // It ended when every flag was off.
    restartTrigger: ({ environmentId }) => isAnyOn(environmentId),
  });
  const pingState = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) =>
        Option.getOrUndefined(AsyncResult.value(get(subscription({ environmentId, input: {} })))) ??
        EMPTY_PING_STATE,
    ),
  );
  const syncStatus = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(pingState(environmentId)).sync),
  );
  const localChanges = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<ReadonlyArray<PingStateLocalChange>>([]).pipe(Atom.keepAlive),
  );
  const document = Atom.family((key: string) => {
    const [doc, environmentId] = JSON.parse(key) as [PingStateDocument, EnvironmentId];
    return Atom.make(
      (get) =>
        withLocalChanges(doc, get(pingState(environmentId)), get(localChanges(environmentId))),
      // A snapshot after a reconnect usually says what was already there.
    ).pipe(Atom.withEquality(Equal.equals));
  });
  const entry = Atom.family((key: string) => {
    const [doc, environmentId, id] = JSON.parse(key) as [PingStateDocument, EnvironmentId, string];
    return Atom.make((get) => {
      const entries = get(document(JSON.stringify([doc, environmentId])));
      const held = entries && Object.hasOwn(entries, id) ? entries[id] : undefined;
      return held && held.value !== null ? { value: held.value, updatedAt: held.updatedAt } : null;
    }).pipe(Atom.withEquality(Equal.equals));
  });
  /** Runs while something still waits for the notification choices. */
  const notifyWait = Atom.family((_environmentId: EnvironmentId) =>
    runtime.atom(Effect.sleep(NOTIFY_LOADING_MS)),
  );
  const notifySynced = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): PingNotifySynced | "loading" | null => {
      const config = get(serverConfigValueAtom(environmentId));
      if (config && !config.settings.pingFeatures?.notifications) return null;
      const read = <Doc extends PingStateDocument>(doc: Doc) =>
        config &&
        (get(document(JSON.stringify([doc, environmentId]))) as PingStateEntries<Doc> | null);
      const sidebar = read("sidebar");
      const notifications = read("notifications");
      const choices = {
        muted: readPingMutes(sidebar ?? {}),
        prefs: notifications && readPingNotificationPrefs(notifications),
      };
      if (sidebar && notifications) return choices;
      if (AsyncResult.isInitial(get(notifyWait(environmentId)))) return "loading";
      return config ? choices : null;
    }).pipe(Atom.withEquality(Equal.equals)),
  );
  const command = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:team-relay:ping-state-update",
    tag: WS_METHODS.teamRelayPingStateUpdate,
    scheduler,
    // In order, so the last change to an entry is the one that stays.
    concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
  });
  let updates = 0;

  return {
    /**
     * One Ping document's entries by id, or null until the server sent it. Read a value with
     * `pingStateValue`. Only for a document whose flag is on: reading one subscribes.
     */
    pingDocument: <Doc extends PingStateDocument>(
      environmentId: EnvironmentId,
      doc: Doc,
    ): Atom.Atom<PingStateEntries<Doc> | null> =>
      document(JSON.stringify([doc, environmentId])) as Atom.Atom<PingStateEntries<Doc> | null>,
    /**
     * One entry's value, or null when there is none (yet, or any more). It changes only when this
     * entry does, so give each row its own. `updatedAt` is what `expectedUpdatedAt` takes.
     */
    pingEntry: <Doc extends PingStateDocument, Id extends string>(
      environmentId: EnvironmentId,
      doc: Doc,
      id: Id,
    ) =>
      entry(JSON.stringify([doc, environmentId, id])) as Atom.Atom<{
        readonly value: PingStateValue<Doc, Id>;
        readonly updatedAt: number;
      } | null>,
    /**
     * What `pingNotify` needs of the synced documents; null while the `notifications` flag is off.
     * While it is loading, keep what arrives and decide after: that lasts seconds at most, also
     * when the documents can't be read.
     */
    pingNotifySynced: (
      environmentId: EnvironmentId,
    ): Atom.Atom<PingNotifySynced | "loading" | null> => notifySynced(environmentId),
    /** How that computer keeps up with the person's others; null before it said. */
    pingSubscribedAt: (environmentId: EnvironmentId) =>
      Atom.make((get) => get(pingState(environmentId)).subscribedAt),
    pingSyncStatus: (environmentId: EnvironmentId): Atom.Atom<PingSyncStatus | null> =>
      syncStatus(environmentId),
    /**
     * Changes one document. It shows at once and goes back if the server refuses it: `conflict`
     * when an `expectedUpdatedAt` no longer holds, `too-large` when there is no room. Every call
     * writes to that computer's disk, so batch draft edits: at most one call a second.
     */
    updatePingState: {
      ...command,
      run: (
        registry: AtomRegistry.AtomRegistry,
        target: { readonly environmentId: EnvironmentId; readonly input: PingStateUpdate },
      ) =>
        Effect.suspend(() => {
          // An import may lose to a real change already on this server. Show only what it accepts.
          if (target.input.import) return command.run(registry, target);
          const update = ++updates;
          const local = localChanges(target.environmentId);
          const { doc, changes } = target.input;
          // Only when something shows Ping: asking for its state would subscribe.
          const state = pingState(target.environmentId);
          const shown = registry.getNodes().has(state) ? registry.get(state) : EMPTY_PING_STATE;
          registry.update(local, (all) => [
            ...undeliveredChanges(all, shown),
            ...changes.map(({ id, value }) => ({
              update,
              doc,
              id,
              value,
              savedAt: null,
              snapshot: shown.snapshot,
            })),
          ]);
          return command.run(registry, target).pipe(
            Effect.tap((saved) =>
              Effect.sync(() =>
                registry.update(local, (all) => saveLocalChanges(all, update, saved)),
              ),
            ),
            Effect.tapError((error) =>
              Effect.sync(() => {
                if (
                  (doc === "drafts" || doc === "scheduled") &&
                  isRelayError(error) &&
                  error.reason === "conflict"
                ) {
                  registry.refresh(
                    subscription({ environmentId: target.environmentId, input: {} }),
                  );
                }
              }),
            ),
            Effect.onError(() =>
              Effect.sync(() =>
                registry.update(local, (all) => all.filter((change) => change.update !== update)),
              ),
            ),
          );
        }),
    },
  };
}
