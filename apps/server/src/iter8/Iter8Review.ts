import {
  type Iter8CreateNoteInput,
  type Iter8DeleteNoteInput,
  Iter8ReviewError,
  type Iter8ReviewSnapshot,
  type Iter8SendRoundInput,
  type Iter8SendRoundResult,
  type Iter8UpdateNoteInput,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import {
  readInstancePageAccess,
  readInstanceSnapshot,
  type Iter8PageAccess,
} from "../pluginCards/sources/iter8Store.ts";
import { makeDirectoryWatcher } from "../pluginCards/sources/shared/directoryWatcher.ts";
import {
  discoverIter8Homes,
  type Iter8InstanceHome,
  pageServedBy,
  probeIter8Service,
} from "./iter8Instances.ts";
import * as Overlay from "./iter8OverlayClient.ts";

export class Iter8Review extends Context.Service<
  Iter8Review,
  {
    readonly subscribe: Stream.Stream<Iter8ReviewSnapshot, Iter8ReviewError>;
    readonly createNote: (input: Iter8CreateNoteInput) => Effect.Effect<void, Iter8ReviewError>;
    readonly updateNote: (input: Iter8UpdateNoteInput) => Effect.Effect<void, Iter8ReviewError>;
    readonly deleteNote: (input: Iter8DeleteNoteInput) => Effect.Effect<void, Iter8ReviewError>;
    readonly sendRound: (
      input: Iter8SendRoundInput,
    ) => Effect.Effect<Iter8SendRoundResult, Iter8ReviewError>;
  }
>()("t3/iter8/Iter8Review") {}

const REPLAY_PROBE_NOTE_ID = `N${Number.MAX_SAFE_INTEGER}`;
const WATCHED_FILES = new Set(["iter8.db", "iter8.db-wal", "service.lock", "control.sock"]);
const ATTACHED_SEND_HISTORY = 512;

const unavailableError = new Iter8ReviewError({ reason: "unavailable" });

const encodeSendKey = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

export const unavailable: Iter8Review["Service"] = {
  subscribe: Stream.make({ available: false, sessions: [], pages: [] }),
  createNote: () => Effect.fail(unavailableError),
  updateNote: () => Effect.fail(unavailableError),
  deleteNote: () => Effect.fail(unavailableError),
  sendRound: () => Effect.fail(unavailableError),
};

const readInstance = Effect.fn("Iter8Review.readInstance")(function* (
  instance: Iter8InstanceHome,
  writeFailed = false,
) {
  const [snapshot, status] = yield* Effect.all(
    [
      readInstanceSnapshot(instance),
      writeFailed ? Effect.succeed(null) : probeIter8Service(instance),
    ],
    { concurrency: 2 },
  );
  const pages = yield* Effect.forEach(
    snapshot.pages,
    (page) =>
      Effect.gen(function* () {
        const access = status === null ? null : yield* readInstancePageAccess(instance, page.id);
        const served =
          status !== null &&
          access !== null &&
          page.origin === `http://${access.pageId}.localhost:${access.port}` &&
          (yield* pageServedBy({ ...access, status }));
        return { ...page, served };
      }),
    { concurrency: 8 },
  );
  return {
    readiness: {
      id: instance.id,
      label: instance.label,
      canRead: snapshot.available,
      canWrite: status !== null,
    },
    pages,
    sessions: snapshot.sessions,
  };
});

const make = Effect.fn("Iter8Review.make")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const environment = yield* HostProcess.Environment;
  const discover = discoverIter8Homes({ home, iter8Home: environment.ITER8_HOME }).pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
  );
  const failures = yield* PubSub.unbounded<string>();
  const attachLock = yield* Semaphore.make(1);
  const attachedSends = new Map<string, number>();

  const subscribe = Effect.fn("Iter8Review.subscribe")(function* () {
    const scope = yield* Scope.Scope;
    const changes = yield* Queue.unbounded<
      | { readonly kind: "directory"; readonly directory: string }
      | { readonly kind: "write-failed"; readonly id: string }
    >();
    const failedWrites = yield* PubSub.subscribe(failures);
    yield* Stream.fromSubscription(failedWrites).pipe(
      Stream.runForEach((id) => Queue.offer(changes, { kind: "write-failed", id })),
      Effect.forkIn(scope, { startImmediately: true }),
    );

    const watched = new Set<string>();
    const instances = new Map<string, Iter8InstanceHome>();
    const current = new Map<string, Effect.Success<ReturnType<typeof readInstance>>>();
    const watchDirectory = Effect.fn("Iter8Review.watchDirectory")(function* (
      directory: string,
      accept: (file: string) => boolean = (file) => WATCHED_FILES.has(file),
    ) {
      if (watched.has(directory)) return;
      watched.add(directory);
      const watcher = yield* makeDirectoryWatcher({
        debounce: Duration.millis(500),
        accept: (_dir, file) => accept(file),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(Scope.Scope, scope),
      );
      // Register before attaching the watch so creation during initial discovery is observed.
      yield* watcher.changes.pipe(
        Stream.runForEach(() => Queue.offer(changes, { kind: "directory", directory })),
        Effect.forkIn(scope, { startImmediately: true }),
      );
      yield* watcher.watchWhenPresent(directory);
    });

    const alternateName = (name: string) => name.startsWith(".iter8-");
    const discoverNewInstances = Effect.fn("Iter8Review.discoverNewInstances")(function* () {
      const names = yield* fs.readDirectory(home).pipe(Effect.orElseSucceed(() => []));
      for (const name of names.filter(alternateName)) {
        const directory = path.join(home, name);
        const info = yield* fs.stat(directory).pipe(Effect.option);
        if (Option.isNone(info) || info.value.type !== "Directory") continue;
        const realPath = yield* fs.realPath(directory).pipe(Effect.orElseSucceed(() => directory));
        yield* watchDirectory(realPath);
      }

      const discovered = yield* discover;
      const added = discovered.filter(({ id }) => !instances.has(id));
      for (const instance of added) {
        instances.set(instance.id, instance);
        yield* watchDirectory(instance.home);
      }
      const snapshots = yield* Effect.forEach(added, (instance) => readInstance(instance), {
        concurrency: "unbounded",
      });
      for (const snapshot of snapshots) current.set(snapshot.readiness.id, snapshot);
    });

    const merge = (): Iter8ReviewSnapshot => {
      const entries = [...current.values()];
      return {
        available: entries.some(({ readiness }) => readiness.canRead),
        instances: entries.map(({ readiness }) => readiness),
        pages: entries.flatMap(({ pages }) => pages),
        sessions: entries.flatMap(({ sessions }) => sessions),
      };
    };

    yield* watchDirectory(home, (file) => alternateName(file) || WATCHED_FILES.has(file));
    yield* discoverNewInstances();
    return Stream.concat(
      Stream.make(merge()),
      Stream.fromQueue(changes).pipe(
        Stream.mapEffect((change) =>
          Effect.gen(function* () {
            if (change.kind === "directory") {
              const instance = [...instances.values()].find(
                ({ home }) => home === change.directory,
              );
              if (change.directory === home || instance === undefined) {
                yield* discoverNewInstances();
              }
              if (instance !== undefined) current.set(instance.id, yield* readInstance(instance));
            } else {
              const instance = instances.get(change.id);
              if (instance !== undefined)
                current.set(instance.id, yield* readInstance(instance, true));
            }
            return merge();
          }),
        ),
      ),
    ).pipe(Stream.changes);
  });

  const rejectUnavailable = Effect.fn("Iter8Review.rejectUnavailable")(function* (
    instance: Iter8InstanceHome,
    detail = "does not serve this page",
  ) {
    yield* PubSub.publish(failures, instance.id);
    return yield* new Iter8ReviewError({
      reason: "unavailable",
      detail: `${instance.label}: ${detail}`,
    });
  });

  const pageAccess = Effect.fn("Iter8Review.pageAccess")(function* (input: {
    readonly pageId: string;
    readonly instanceId?: string;
  }) {
    const instances = yield* discover;
    const candidates =
      input.instanceId === undefined
        ? instances
        : instances.filter(({ id }) => id === input.instanceId);
    if (candidates.length === 0) {
      return yield* new Iter8ReviewError({
        reason: "unavailable",
        detail: `iter8 instance ${input.instanceId} is unavailable`,
      });
    }
    let unserved: Iter8InstanceHome | undefined;
    for (const instance of candidates) {
      const page = yield* readInstancePageAccess(instance, input.pageId);
      if (page === null) continue;
      unserved ??= instance;
      const status = yield* probeIter8Service(instance);
      if (status !== null && (yield* pageServedBy({ ...page, status }))) {
        return { instance, page };
      }
    }
    if (unserved !== undefined) return yield* rejectUnavailable(unserved);
    return yield* new Iter8ReviewError({ reason: "unknown-page" });
  });

  const withServedPage = <A>(
    input: { readonly pageId: string; readonly instanceId?: string },
    write: (
      page: Iter8PageAccess,
      instance: Iter8InstanceHome,
    ) => Effect.Effect<A, Iter8ReviewError>,
  ) =>
    pageAccess(input).pipe(
      Effect.flatMap(({ page, instance }) =>
        write(page, instance).pipe(
          Effect.catchIf(
            (error) => error.reason === "unavailable",
            (error) => rejectUnavailable(instance, error.detail),
          ),
        ),
      ),
    );

  const createNote = Effect.fn("Iter8Review.createNote")(function* (input: Iter8CreateNoteInput) {
    yield* withServedPage(input, (page) =>
      Overlay.createDraft(page, Overlay.draftBodyFromCreateInput(input)),
    );
  });

  const updateNote = Effect.fn("Iter8Review.updateNote")(function* (input: Iter8UpdateNoteInput) {
    yield* withServedPage(input, (page) =>
      Effect.gen(function* () {
        const notes = yield* Overlay.listDrafts(page);
        const note = notes.find(({ id }) => id === input.noteId);
        if (note === undefined) return yield* new Iter8ReviewError({ reason: "unknown-note" });
        yield* Overlay.putDraft(page, note.id, {
          ...note.draft,
          intent: input.intent,
          body: input.body,
        });
      }),
    );
  });

  const deleteNote = Effect.fn("Iter8Review.deleteNote")(function* (input: Iter8DeleteNoteInput) {
    yield* withServedPage(input, (page) => Overlay.deleteDraft(page, input.noteId));
  });

  const pairingForSend = Effect.fn("Iter8Review.pairingForSend")(function* (
    input: Iter8SendRoundInput,
    page: Iter8PageAccess,
    instance: Iter8InstanceHome,
  ) {
    const generation = input.generation ?? page.generation;
    if (input.attachOwnerId === undefined) return { outcome: "accepted", generation } as const;
    const key = yield* encodeSendKey([
      instance.id,
      page.pageId,
      page.token,
      input.idempotencyKey,
    ]).pipe(Effect.mapError(() => unavailableError));
    const previous = attachedSends.get(key);
    if (previous !== undefined) return { outcome: "accepted", generation: previous } as const;
    const snapshot = yield* readInstanceSnapshot(instance);
    const current = snapshot.pages.find(({ id }) => id === page.pageId);
    if (current === undefined) {
      return yield* new Iter8ReviewError({
        reason: "unavailable",
        detail: "could not confirm the current page owner",
      });
    }
    if (
      snapshot.sessions.some(
        ({ ownerId, state }) => ownerId === current.ownerId && state !== "gone",
      )
    ) {
      return { outcome: "accepted", generation } as const;
    }
    const pairing = yield* Overlay.attachPage(page, input.attachOwnerId);
    if (pairing.outcome === "accepted") {
      // A retry needs the generation from the original attach, even after another pairing.
      attachedSends.set(key, pairing.generation);
      if (attachedSends.size > ATTACHED_SEND_HISTORY) {
        const oldest = attachedSends.keys().next();
        if (!oldest.done) attachedSends.delete(oldest.value);
      }
    }
    return pairing;
  });

  const submitRound = Effect.fn("Iter8Review.submitRound")(function* (
    input: Iter8SendRoundInput,
    page: Iter8PageAccess,
    instance: Iter8InstanceHome,
  ) {
    const pairing = yield* pairingForSend(input, page, instance);
    if (pairing.outcome === "refused") return pairing;
    const noteIds = input.noteIds ?? (yield* Overlay.listDrafts(page)).map(({ id }) => id);
    if (noteIds.length === 0) {
      // A send that reached iter8 turned the drafts into a round, so an empty page may be a retry
      // after a lost response. iter8 answers a known key before it checks note ids, so a probe
      // with an id that is never a draft replays that round and is refused for any other key.
      const replay = yield* Overlay.sendRound(page, {
        idempotencyKey: input.idempotencyKey,
        noteIds: [REPLAY_PROBE_NOTE_ID],
        generation: pairing.generation,
      }).pipe(
        Effect.catchIf(
          (error) => error.reason === "unknown-note",
          () => Effect.succeed(null),
        ),
      );
      if (replay?.outcome === "accepted") return replay;
      return yield* new Iter8ReviewError({ reason: "rejected", detail: "no drafts" });
    }
    return yield* Overlay.sendRound(page, {
      idempotencyKey: input.idempotencyKey,
      noteIds,
      generation: pairing.generation,
    });
  });

  const sendRound = Effect.fn("Iter8Review.sendRound")(function* (input: Iter8SendRoundInput) {
    const send = withServedPage(input, (page, instance) => submitRound(input, page, instance));
    // iter8's attach can replace a live owner, so competing RuCode sends must resolve in order.
    return yield* input.attachOwnerId === undefined ? send : attachLock.withPermits(1)(send);
  });

  return Iter8Review.of({
    subscribe: Stream.unwrap(subscribe()),
    createNote,
    updateNote,
    deleteNote,
    sendRound,
  });
});

export const layer = Layer.effect(Iter8Review, make());
