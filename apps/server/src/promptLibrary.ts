import {
  EMPTY_PROMPT_LIBRARY,
  isSharedPromptLibraryItem,
  PromptLibrary,
  type PromptLibraryChange,
  PromptLibraryError,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "./config.ts";

const PROFILE_FILE_NAME = "prompt-library.json";
// Its own directory, so the watch sees only this file and not the database beside it.
const SHARED_DIRECTORY_NAME = "shared-prompts";

const promptLibraryJson = fromJsonStringPretty(PromptLibrary);
const decodePromptLibraryJson = Schema.decodeUnknownEffect(promptLibraryJson);
const encodePromptLibraryJson = Schema.encodeEffect(promptLibraryJson);

export class PromptLibraryService extends Context.Service<
  PromptLibraryService,
  {
    /** This profile's prompts and closings together with the ones every profile shares. */
    readonly get: Effect.Effect<PromptLibrary>;
    readonly update: (
      change: PromptLibraryChange,
    ) => Effect.Effect<PromptLibrary, PromptLibraryError>;
    /** The library now, then again whenever it changes here or in another profile. */
    readonly streamChanges: Stream.Stream<PromptLibrary>;
  }
>()("t3/promptLibrary/PromptLibraryService") {}

interface StoredLibrary {
  readonly library: PromptLibrary;
  /** False when the file exists but could not be read, so a save must not replace it. */
  readonly readable: boolean;
}

interface PublishedLibrary {
  readonly seq: number;
  readonly library: PromptLibrary;
}

/** Applies `change` to both files' contents; an item lives in the one its scope names. */
export function applyPromptLibraryChange(
  stores: { readonly profile: PromptLibrary; readonly shared: PromptLibrary },
  change: PromptLibraryChange,
): { readonly profile: PromptLibrary; readonly shared: PromptLibrary } {
  const replaceOrAppend = <Item extends { readonly id: string }>(
    items: ReadonlyArray<Item>,
    item: Item,
    owns: boolean,
  ): Item[] => {
    const index = items.findIndex((candidate) => candidate.id === item.id);
    if (!owns) return items.filter((candidate) => candidate.id !== item.id);
    if (index === -1) return [...items, item];
    return items.map((candidate, candidateIndex) => (candidateIndex === index ? item : candidate));
  };
  const apply = (library: PromptLibrary, shared: boolean): PromptLibrary => {
    switch (change._tag) {
      case "upsertPrompt":
        return {
          ...library,
          prompts: replaceOrAppend(
            library.prompts,
            change.prompt,
            isSharedPromptLibraryItem(change.prompt) === shared,
          ),
        };
      case "removePrompt":
        return { ...library, prompts: library.prompts.filter((item) => item.id !== change.id) };
      case "upsertClosing":
        return {
          ...library,
          closings: replaceOrAppend(
            library.closings,
            change.closing,
            isSharedPromptLibraryItem(change.closing) === shared,
          ),
        };
      case "removeClosing":
        return { ...library, closings: library.closings.filter((item) => item.id !== change.id) };
    }
  };
  return { profile: apply(stores.profile, false), shared: apply(stores.shared, true) };
}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const profilePath = path.join(config.stateDir, PROFILE_FILE_NAME);
  const sharedDirectory = path.join(
    config.sharedStateDir ?? config.stateDir,
    SHARED_DIRECTORY_NAME,
  );
  const sharedPath = path.join(sharedDirectory, PROFILE_FILE_NAME);

  const readStore = (filePath: string): Effect.Effect<StoredLibrary> =>
    fs.readFileString(filePath).pipe(
      Effect.flatMap((raw) => decodePromptLibraryJson(raw)),
      Effect.map((library): StoredLibrary => ({ library, readable: true })),
      Effect.catchIf(
        (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
        () => Effect.succeed<StoredLibrary>({ library: EMPTY_PROMPT_LIBRARY, readable: true }),
      ),
      Effect.catch((error) =>
        Effect.logWarning("Could not read the prompt library; leaving it untouched.", {
          path: filePath,
          error,
        }).pipe(Effect.as<StoredLibrary>({ library: EMPTY_PROMPT_LIBRARY, readable: false })),
      ),
    );

  const writeStore = Effect.fn("PromptLibraryService.writeStore")(
    function* (filePath: string, library: PromptLibrary) {
      yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
      const contents = yield* encodePromptLibraryJson(library);
      yield* writeFileStringAtomically({ filePath, contents: `${contents}\n` });
    },
    (effect, filePath) =>
      effect.pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.mapError(
          (cause) =>
            new PromptLibraryError({
              message: `Could not save the prompt library at ${filePath}.`,
              cause,
            }),
        ),
      ),
  );

  const changes = yield* PubSub.sliding<PublishedLibrary>(1);
  const published = yield* Ref.make<PublishedLibrary>({ seq: 0, library: EMPTY_PROMPT_LIBRARY });
  // Serialized so a slow older read cannot publish over a newer one.
  const refreshSemaphore = yield* Semaphore.make(1);
  const writeSemaphore = yield* Semaphore.make(1);

  const refresh = refreshSemaphore.withPermits(1)(
    Effect.gen(function* () {
      const [profile, shared] = yield* Effect.all([readStore(profilePath), readStore(sharedPath)]);
      const library: PromptLibrary = {
        prompts: [...profile.library.prompts, ...shared.library.prompts],
        closings: [...profile.library.closings, ...shared.library.closings],
      };
      const [changed, next] = yield* Ref.modify(
        published,
        (previous): readonly [readonly [boolean, PublishedLibrary], PublishedLibrary] => {
          if (JSON.stringify(previous.library) === JSON.stringify(library)) {
            return [[false, previous], previous];
          }
          const updated = { seq: previous.seq + 1, library };
          return [[true, updated], updated];
        },
      );
      if (changed) yield* PubSub.publish(changes, next);
      return next;
    }),
  );

  const update: PromptLibraryService["Service"]["update"] = (change) =>
    writeSemaphore
      .withPermits(1)(
        Effect.gen(function* () {
          const [profile, shared] = yield* Effect.all([
            readStore(profilePath),
            readStore(sharedPath),
          ]);
          const next = applyPromptLibraryChange(
            { profile: profile.library, shared: shared.library },
            change,
          );
          const writes = [
            { filePath: profilePath, store: profile, library: next.profile },
            { filePath: sharedPath, store: shared, library: next.shared },
          ].filter(
            ({ store, library }) => JSON.stringify(store.library) !== JSON.stringify(library),
          );
          const unreadable = writes.find(({ store }) => !store.readable);
          if (unreadable) {
            return yield* new PromptLibraryError({
              message: `The prompt library at ${unreadable.filePath} could not be read. Fix or remove it, then try again.`,
            });
          }
          for (const write of writes) yield* writeStore(write.filePath, write.library);
          return (yield* refresh).library;
        }),
      )
      .pipe(Effect.withSpan("PromptLibraryService.update"));

  yield* fs
    .makeDirectory(sharedDirectory, { recursive: true })
    .pipe(Effect.ignoreCause({ log: true }));
  yield* refresh;

  // Other profiles write the shared file; their servers run in separate processes.
  const watcherScope = yield* Scope.make("sequential");
  yield* Effect.addFinalizer(() => Scope.close(watcherScope, Exit.void));
  const sharedChanges = Stream.unwrap(
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>();
      const markReady = () => Deferred.doneUnsafe(ready, Exit.void);
      const events = fs
        .watch(sharedDirectory, { onReady: markReady })
        .pipe(
          Stream.as(undefined),
          Stream.ignoreCause({ log: true }),
          Stream.ensuring(Effect.sync(markReady)),
        );
      return Stream.merge(events, Stream.fromEffect(Deferred.await(ready)));
    }),
  ).pipe(Stream.debounce(Duration.millis(150)));
  yield* Stream.runForEach(sharedChanges, () => refresh).pipe(
    Effect.ignoreCause({ log: true }),
    Effect.forkIn(watcherScope),
  );

  return {
    get: Effect.map(refresh, (state) => state.library),
    update,
    get streamChanges() {
      return Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          const snapshot = yield* refresh;
          return Stream.concat(
            Stream.make(snapshot.library),
            Stream.fromSubscription(subscription).pipe(
              Stream.filter((next) => next.seq > snapshot.seq),
              Stream.map((next) => next.library),
            ),
          );
        }),
      );
    },
  } satisfies PromptLibraryService["Service"];
});

export const layer = Layer.effect(PromptLibraryService, make);
