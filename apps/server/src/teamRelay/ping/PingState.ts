/**
 * Ping state: a person's own Ping setup, kept on this server and synced with their other computers
 * through the relay. pingStore.ts has what is saved, pingSession.ts what happens on a connection.
 * One loop here works out from the flags, the files and who is looking whether there is work.
 */
import {
  isPingStateDocumentOn,
  pingStateValue,
  type PingStateDocument,
  type PingStateDocumentEntries,
  type PingStateEntries,
  type PingStateEvent,
  type PingStateUpdate,
} from "@t3tools/contracts/pingState";
import type { ServerSettings as ServerSettingsValue } from "@t3tools/contracts/settings";
import { TeamRelayError, TeamRelayIdentity } from "@t3tools/contracts/teamRelay";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as TeamRelay from "../TeamRelay.ts";
import * as TeamRelayChat from "../TeamRelayChat.ts";
import { isSyncable, PING_STATE_DOCUMENTS } from "./pingDocuments.ts";
import { remindDue } from "./PingLater.ts";
import { checkSchedule, hasScheduled, sendDue } from "./PingScheduled.ts";
import { openPingSession, type PingSession } from "./pingSession.ts";
import { openPingStore, typedEntries, type PingStore } from "./pingStore.ts";
import { turnedOff } from "./turnedOff.ts";

export class PingState extends Context.Service<
  PingState,
  {
    /** One document's entries by id, removed ones included. Fails while its flag is off. */
    readonly read: <Doc extends PingStateDocument>(
      doc: Doc,
    ) => Effect.Effect<PingStateEntries<Doc>, TeamRelayError>;
    /**
     * Saved here first, the person's other computers get it a moment later. All of it applies or
     * none: `conflict` when an `expectedUpdatedAt` differs, `too-large` when there is no room.
     * `import` gives way to whatever a person set or removed anywhere. `madeAt`, for a change that
     * failed before and is tried again, gives way to anything newer.
     */
    readonly update: (
      input: PingStateUpdate,
      madeAt?: number,
    ) => Effect.Effect<PingStateDocumentEntries, TeamRelayError>;
    /**
     * Every document whose flag is on, then changes from this and the person's other computers.
     * It stays open while the relay is away: `sync` says so, and a new snapshot follows once it is
     * back. Fails only when there is no connection to start with.
     */
    readonly changes: Stream.Stream<PingStateEvent, TeamRelayError>;
    /** What is saved here now, for work that isn't worth a connection. Null while off or unread. */
    readonly held: <Doc extends PingStateDocument>(
      doc: Doc,
    ) => Effect.Effect<PingStateEntries<Doc> | null>;
    /** After every change to what is `held` and every new connection. It opens none itself. */
    readonly heard: Stream.Stream<void>;
  }
>()("t3/teamRelay/ping/PingState") {}

const decodeIdentity = Schema.decodeUnknownEffect(TeamRelayIdentity);

const failed = (detail: string) => new TeamRelayError({ reason: "failed", detail });

const RETRY_CAP_MS = 60_000;
/** After this long without the relay closing anything, trouble starts from one second again. */
const CALM_MS = 2 * RETRY_CAP_MS;

const make = Effect.gen(function* () {
  const relay = yield* TeamRelay.TeamRelay;
  const chat = yield* TeamRelayChat.TeamRelayChat;
  const settings = yield* ServerSettings.ServerSettingsService;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const layerScope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);
  const live = yield* PubSub.unbounded<PingStateEvent | { readonly _tag: "opened" }>();
  /** Something the loop looks at may have changed. */
  const wakes = yield* Queue.sliding<void>(1);
  const wake = Queue.offer(wakes, undefined);

  let store: PingStore | null = null;
  let current: {
    readonly session: PingSession;
    readonly person: TeamRelayChat.PersonSession;
    readonly scope: Scope.Closeable;
    /** Its connection closed. */
    lost: boolean;
  } | null = null;
  let watchers = 0;

  const documentsOn = ({ pingFeatures }: ServerSettingsValue) =>
    PING_STATE_DOCUMENTS.filter((doc) => isPingStateDocumentOn(pingFeatures, doc));
  const enabled = settings.getSettings.pipe(
    Effect.map(documentsOn),
    Effect.mapError(() => failed("Could not read this computer's settings.")),
  );
  const isOn = (doc: PingStateDocument) =>
    enabled.pipe(
      Effect.map((docs) => docs.includes(doc)),
      Effect.orElseSucceed(() => false),
    );
  const requireOn = Effect.fnUntraced(function* (doc: PingStateDocument) {
    if (!(yield* isOn(doc))) return yield* turnedOff;
  });

  let failures = 0;
  let retryAt = 0;
  let interruptedAt = Number.NEGATIVE_INFINITY;
  const forgetFailures = Clock.currentTimeMillis.pipe(
    Effect.map((now) => {
      if (now > interruptedAt + CALM_MS) failures = 0;
    }),
  );
  /** Later each time. What fails while it waits already doesn't make it wait longer. */
  const backOff = Clock.currentTimeMillis.pipe(
    Effect.map((now) => {
      if (now >= retryAt) retryAt = now + Math.min(1_000 * 2 ** failures++, RETRY_CAP_MS);
    }),
  );
  /** The relay closed the connection or a subscription, which work that went well doesn't undo. */
  const interrupted = forgetFailures.pipe(
    Effect.andThen(Clock.currentTimeMillis),
    Effect.tap((now) => Effect.sync(() => (interruptedAt = now))),
    Effect.andThen(backOff),
    Effect.andThen(wake),
  );

  const byId = <Doc extends PingStateDocument>(doc: Doc, from: PingStore) =>
    Object.fromEntries(
      typedEntries(doc, from.entries(doc)).entries.map((entry) => [entry.id, entry]),
    ) as unknown as PingStateEntries<Doc>;

  const held = <Doc extends PingStateDocument>(doc: Doc) =>
    isOn(doc).pipe(Effect.map((on) => (on && store ? byId(doc, store) : null)));

  /** Chat counts what is unread, so it has to know which words count as a mention. */
  const passKeywords = Effect.gen(function* () {
    if (!current || current.lost) return;
    const { person } = current;
    const entries = yield* held("notifications");
    yield* person.countKeywords((entries && pingStateValue(entries, "keywords")?.words) ?? []);
  });

  const close = Effect.suspend(() => {
    const closing = current;
    current = null;
    return closing ? Scope.close(closing.scope, Exit.void) : Effect.void;
  }).pipe(Effect.uninterruptible);

  /** The documents saved here for this person, or for whoever this server's key was last. */
  const findStore = Effect.fnUntraced(function* (personId: string | null) {
    const { url, pubkey } = yield* relay.credentials;
    if (
      store?.url === url &&
      store.me === pubkey &&
      (personId ?? store.personId) === store.personId
    )
      return store;
    store = yield* openPingStore({
      url,
      me: pubkey,
      personId,
      publishChange: (event) =>
        PubSub.publish(live, event).pipe(
          Effect.andThen(
            event._tag === "changed" && event.docs.some(({ doc }) => doc === "notifications")
              ? passKeywords
              : Effect.void,
          ),
        ),
    }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, secrets));
    return store;
  });

  /** The documents, on the person's open relay connection, which this opens if need be. */
  const connected: Effect.Effect<PingStore, TeamRelayError> = Effect.gen(function* () {
    // First, so that nothing connects for features that are off.
    if ((yield* enabled).length === 0) return yield* turnedOff;
    const person = yield* chat.personSession;
    if (store && current && !current.lost && current.session.connection === person.connection)
      return store;
    yield* close;
    const { personId } = yield* relay.call("teamrelay.whoami", []).pipe(
      Effect.flatMap(decodeIdentity),
      Effect.mapError((error) =>
        error._tag === "TeamRelayError" ? error : failed("The relay didn't say who you are."),
      ),
    );
    const opened = yield* findStore(personId);
    if (!opened) return yield* failed("The relay didn't say who you are.");
    const docs = yield* enabled;
    if (docs.length === 0) return yield* turnedOff;
    const scope = yield* Scope.fork(layerScope);
    yield* Effect.gen(function* () {
      const session = yield* openPingSession({
        person,
        store: opened,
        isOn,
        publishSync: (sync) => PubSub.publish(live, { _tag: "sync", sync }),
        wake,
        interrupted,
      });
      // What other computers wrote is in, unless the relay is too busy: the loop tries that again.
      yield* session.read(docs).pipe(Effect.ignore);
      const opening = { session, person, scope, lost: false };
      current = opening;
      retryAt = 0;
      yield* person.connection.closed.pipe(
        Effect.andThen(Effect.sync(() => (opening.lost = true))),
        Effect.andThen(PubSub.publish(live, { _tag: "sync", sync: "offline" })),
        Effect.andThen(interrupted),
        Effect.forkIn(scope),
      );
    }).pipe(
      Scope.provide(scope),
      Effect.onError(() => Scope.close(scope, Exit.void)),
    );
    yield* PubSub.publish(live, { _tag: "opened" });
    yield* wake;
    return opened;
  }).pipe(lock.withPermits(1));

  /** Whether a computer of this person lacks something that is saved here. */
  const hasUnsent = (docs: ReadonlyArray<PingStateDocument>) =>
    findStore(null).pipe(
      lock.withPermits(1),
      Effect.map(
        (saved) =>
          !!saved && (saved.isBehind(docs) || (docs.includes("scheduled") && hasScheduled(saved))),
      ),
      Effect.catchIf(
        (error) => error.reason === "not-configured",
        () => Effect.succeed(false),
      ),
    );

  /** Does what there is to do now, and answers when to look again if nothing wakes it before. */
  const tend = Effect.fn("PingState.tend")(function* () {
    const docs = yield* enabled;
    yield* passKeywords;
    if (docs.length === 0) {
      yield* close.pipe(lock.withPermits(1));
      failures = 0;
      retryAt = 0;
      return Number.POSITIVE_INFINITY;
    }
    if ((yield* Clock.currentTimeMillis) < retryAt) return retryAt;
    // Even with a session, because another relay or key replaces the connection under it.
    if (watchers > 0 || (yield* hasUnsent(docs))) yield* connected;
    if (!current || current.lost) return Number.POSITIVE_INFINITY;
    const { session } = current;
    const read = yield* Effect.exit(session.read(docs));
    // A relay too busy to answer may still take what this computer has.
    yield* session.send(docs);
    yield* read;
    let next = Number.POSITIVE_INFINITY;
    const saved = store;
    if (saved && watchers > 0 && docs.includes("later")) next = yield* remindDue(saved);
    if (saved && docs.includes("scheduled")) {
      const person = yield* chat.personSession;
      const flags = (yield* settings.getSettings).pingFeatures;
      if (flags.scheduledSend && person.connection === session.connection && person.me === saved.me)
        next = Math.min(next, yield* sendDue(saved, person, flags.mentions));
    }
    yield* forgetFailures;
    return Math.max(Math.min(next, session.nextSend(docs)), retryAt);
  });

  yield* tend().pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) =>
        (Cause.hasDies(cause)
          ? Effect.logError("Ping state sync failed", cause)
          : Effect.void
        ).pipe(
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
    Stream.runForEach(() => wake),
    Effect.forkScoped,
  );

  const read = Effect.fn("PingState.read")(function* <Doc extends PingStateDocument>(doc: Doc) {
    yield* requireOn(doc);
    return byId(doc, yield* connected);
  });

  const update = Effect.fn("PingState.update")(function* (input: PingStateUpdate, madeAt?: number) {
    yield* requireOn(input.doc);
    if (input.changes.some(({ id, value }) => !isSyncable(input.doc, id, value)))
      return yield* new TeamRelayError({
        reason: "refused",
        detail: "Confidential messages stay on this device.",
      });
    const saved = yield* connected;
    if (input.doc === "scheduled") {
      const error = checkSchedule(saved, input);
      if (error) return yield* error;
      // The host clock owns the lease even when the browser is on a different computer.
      const now = yield* Clock.currentTimeMillis;
      input = {
        ...input,
        changes: input.changes.map((change) =>
          change.value?.holdUntil !== undefined
            ? { ...change, value: { ...change.value, holdUntil: now + 120000 } }
            : change,
        ),
      };
    }
    return typedEntries(
      input.doc,
      yield* saved.update(input, undefined, madeAt).pipe(
        Effect.tap(() => wake),
        Effect.uninterruptible,
      ),
    );
  });

  /** These documents' snapshot, their changes, and a snapshot for every new connection. */
  const follow = (docs: ReadonlyArray<PingStateDocument>, subscribedAt: number) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Before the snapshot, so nothing falls between the two.
        const events = yield* PubSub.subscribe(live);
        const snapshot = (): PingStateEvent => ({
          _tag: "snapshot",
          subscribedAt,
          sync: current && !current.lost ? current.session.sync() : "offline",
          docs: store ? docs.map((doc) => typedEntries(doc, store!.entries(doc))) : [],
        });
        return Stream.sync(snapshot).pipe(
          Stream.concat(
            Stream.fromSubscription(events).pipe(
              Stream.map((event) => (event._tag === "opened" ? snapshot() : event)),
              Stream.filterEffect((event) =>
                event._tag === "changed" && event.docs[0]
                  ? isOn(event.docs[0].doc)
                  : Effect.succeed(true),
              ),
            ),
          ),
        );
      }),
    );

  const changes: PingState["Service"]["changes"] = Stream.unwrap(
    Effect.gen(function* () {
      const updates = yield* settings.subscribeChanges;
      const subscribedAt = yield* Clock.currentTimeMillis;
      yield* connected;
      yield* Effect.acquireRelease(Effect.sync(() => watchers++).pipe(Effect.andThen(wake)), () =>
        Effect.sync(() => watchers--),
      );
      return Stream.concat(Stream.fromEffect(enabled), updates.pipe(Stream.map(documentsOn))).pipe(
        Stream.changesWith((a, b) => a.join() === b.join()),
        Stream.switchMap((docs) =>
          docs.length === 0
            ? Stream.succeed<PingStateEvent>({ _tag: "snapshot", sync: "syncing", docs: [] })
            : follow(docs, subscribedAt),
        ),
      );
    }),
  );

  const heard: PingState["Service"]["heard"] = Stream.fromPubSub(live).pipe(
    Stream.filter((event) => event._tag === "changed" || event._tag === "opened"),
    Stream.map(() => undefined),
  );

  return PingState.of({ read, update, changes, held, heard });
});

export const layer = Layer.effect(PingState, make);
