import {
  AuthEnvironmentMaintainScope,
  AuthFilesystemReadScope,
  authScopeRequiredResponse,
  EnvironmentAuthorizationError,
  PLUGIN_MANIFEST_FILENAME,
  PLUGIN_MAX_INSTALLATIONS,
  PluginError,
  PluginCollectionError,
  type PluginCollectionTarget,
  type ThreadId,
  type PluginCollectionMutation,
  type PluginCollectionSnapshot,
  pluginContributionScopes,
  PluginManifest,
  PluginInstallation,
  type PluginSnapshot,
  type AuthEnvironmentScope,
  type PluginInstallInput,
  type PluginRemoveInput,
  type PluginSetEnabledInput,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as RcMap from "effect/RcMap";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type * as SqlClient from "effect/sql/SqlClient";
import { openMediaFile, readMediaFileHeader } from "../assets/MediaFile.ts";
import * as ServerConfig from "../config.ts";
import { automationDirectory, MAX_AUTOMATION_BYTES } from "./automationStorage.ts";
import { pluginCatalog } from "./catalog.ts";
import { makeDraftSync } from "./PluginComposerDrafts.ts";
import * as PluginDocuments from "./PluginDocuments.ts";

const MAX_MANIFEST_BYTES = 16 * 1024;
const MAX_STATE_BYTES = (MAX_MANIFEST_BYTES + 256) * PLUGIN_MAX_INSTALLATIONS;
const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(PluginManifest));
const decodeCatalog = Schema.decodeUnknownSync(
  Schema.Array(PluginManifest).check(Schema.isMaxLength(PLUGIN_MAX_INSTALLATIONS)),
);
const strict = { onExcessProperty: "error" } as const;
const PluginStateFile = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    installed: Schema.Array(PluginInstallation).check(
      Schema.isMaxLength(PLUGIN_MAX_INSTALLATIONS),
      Schema.makeFilter((entries) =>
        new Set(entries.map(({ manifest }) => manifest.id)).size === entries.length
          ? true
          : "Installed plugin IDs must be unique.",
      ),
    ),
  }),
);
const decodeState = Schema.decodeUnknownEffect(PluginStateFile);
const encodeState = Schema.encodeEffect(PluginStateFile);

type WriteFailure = PluginError | EnvironmentAuthorizationError;
type Scopes = ReadonlyArray<AuthEnvironmentScope>;
type CollectionSubscriptionOptions = {
  readonly actorLabel: Effect.Effect<string>;
  readonly finishedRuns: Effect.Effect<
    Stream.Stream<void, PluginCollectionError>,
    PluginCollectionError
  >;
  readonly qaChanges?: (
    threadId: ThreadId,
  ) => Effect.Effect<Stream.Stream<void, PluginCollectionError>, PluginCollectionError>;
};

const collectionAddressKey = (address: ReturnType<typeof PluginDocuments.addressOf>) =>
  address.map((segment) => `${segment.length}:${segment}`).join("");

const sameSnapshot = (a: PluginCollectionSnapshot, b: PluginCollectionSnapshot) =>
  a.documents.length === b.documents.length &&
  a.documents.every(
    (entry, index) =>
      entry.id === b.documents[index]?.id && entry.revision === b.documents[index]?.revision,
  ) &&
  a.qa?.length === b.qa?.length &&
  (a.qa?.every((entry, index) => {
    const next = b.qa?.[index];
    return entry.itemId === next?.itemId && entry.updatedAt === next.updatedAt;
  }) ??
    true) &&
  a.viewers?.length === b.viewers?.length &&
  (a.viewers?.every((label, index) => label === b.viewers?.[index]) ?? true) &&
  a.inbox?.length === b.inbox?.length &&
  (a.inbox?.every((entry, index) => {
    const next = b.inbox?.[index];
    return (
      entry.runId === next?.runId &&
      entry.status === next.status &&
      entry.summary === next.summary &&
      entry.title === next.title &&
      entry.outcome === next.outcome
    );
  }) ??
    true);

export class PluginCatalog extends Context.Service<
  PluginCatalog,
  {
    readonly draftSync: Effect.Success<ReturnType<typeof makeDraftSync>>;
    readonly collectionRead: (
      target: PluginCollectionTarget,
      sessionId: string,
      agent?: boolean,
    ) => Effect.Effect<PluginCollectionSnapshot, PluginCollectionError, SqlClient.SqlClient>;
    readonly collectionSubscribe: (
      target: PluginCollectionTarget,
      sessionId: string,
      options?: CollectionSubscriptionOptions,
    ) => Stream.Stream<PluginCollectionSnapshot, PluginCollectionError, SqlClient.SqlClient>;
    readonly collectionMutate: (
      input: PluginCollectionMutation,
      sessionId: string,
      agent?: boolean,
      actorLabel?: Effect.Effect<string>,
    ) => Effect.Effect<void, PluginCollectionError, SqlClient.SqlClient>;
    readonly list: Effect.Effect<PluginSnapshot, PluginError>;
    readonly changes: Stream.Stream<PluginSnapshot, PluginError>;
    readonly productTelemetryDisabled: () => boolean;
    readonly enabledCatalogIds?: () => ReadonlySet<string>;
    readonly enabledSnapshot: () => ReadonlyArray<PluginManifest>;
    readonly listEnabled: Effect.Effect<ReadonlyArray<PluginManifest>>;
    readonly enabledChanges: Stream.Stream<ReadonlyArray<PluginManifest>>;
    readonly install: (
      input: PluginInstallInput,
      scopes: Scopes,
    ) => Effect.Effect<PluginSnapshot, WriteFailure>;
    readonly setEnabled: (
      input: PluginSetEnabledInput,
      scopes: Scopes,
    ) => Effect.Effect<PluginSnapshot, WriteFailure>;
    readonly remove: (
      input: PluginRemoveInput,
      scopes: Scopes,
    ) => Effect.Effect<PluginSnapshot, WriteFailure>;
  }
>()("t3/plugins/PluginCatalog") {}

const readBoundedFile = Effect.fn("PluginCatalog.readBoundedFile")(function* (
  filePath: string,
  limit: number,
) {
  const file = yield* openMediaFile(filePath).pipe(
    Effect.mapError(() => new PluginError({ reason: "manifest-unreadable" })),
  );
  if (!file) return yield* new PluginError({ reason: "manifest-unreadable" });
  if (file.info.size > limit) return yield* new PluginError({ reason: "manifest-too-large" });
  const bytes = yield* readMediaFileHeader(filePath, file, limit + 1).pipe(
    Effect.mapError(() => new PluginError({ reason: "manifest-unreadable" })),
  );
  if (bytes.length > limit) return yield* new PluginError({ reason: "manifest-too-large" });
  return yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    catch: () => new PluginError({ reason: "manifest-invalid" }),
  });
}, Effect.scoped);

const requireScopes = Effect.fn("PluginCatalog.requireScopes")(function* (
  scopes: Scopes,
  required: Scopes,
) {
  const missing = required.find((scope) => !scopes.includes(scope));
  if (missing) {
    return yield* new EnvironmentAuthorizationError({
      message: `The authenticated token is missing required scope: ${missing}.`,
      ...authScopeRequiredResponse(missing),
    });
  }
});

const enabledManifests = (installed: ReadonlyArray<PluginInstallation>) =>
  installed.filter(({ enabled }) => enabled).map(({ manifest }) => manifest);

const disablesProductTelemetry = (enabled: ReadonlyArray<PluginManifest>) =>
  enabled.some(({ contributes }) => contributes?.telemetry === "disable-product-telemetry");

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const canonicalStateDir = yield* fs.realPath(stateDir).pipe(Effect.orElseSucceed(() => stateDir));
  const stateFile = path.join(canonicalStateDir, "plugins.json");
  const catalog = decodeCatalog(pluginCatalog, strict);
  const lock = yield* Semaphore.make(1);

  const load = Effect.fn("PluginCatalog.load")(function* () {
    const exists = yield* fs.exists(stateFile);
    if (!exists) return [] as ReadonlyArray<PluginInstallation>;
    const contents = yield* readBoundedFile(stateFile, MAX_STATE_BYTES);
    return (yield* decodeState(contents, strict)).installed;
  });

  const initial = yield* load().pipe(
    Effect.mapError(() => new PluginError({ reason: "storage-unavailable" })),
    Effect.tapError((error) => Effect.logWarning(error.message)),
    Effect.result,
  );

  const initialEnabled = Result.isSuccess(initial) ? enabledManifests(initial.success) : [];
  const initialState = {
    installations: initial,
    enabled: initialEnabled,
    productTelemetryDisabled: disablesProductTelemetry(initialEnabled),
  };
  const state = yield* Ref.make(initialState);
  const updates = yield* PubSub.sliding<typeof initialState>({ capacity: 1, replay: 1 });
  yield* PubSub.publish(updates, initialState);
  const requireInstallations = ({ installations }: typeof initialState) =>
    Effect.fromResult(installations);
  const snapshot = (installed: ReadonlyArray<PluginInstallation>): PluginSnapshot => ({
    catalog,
    installed,
  });
  const list = Ref.get(state).pipe(Effect.flatMap(requireInstallations), Effect.map(snapshot));
  const changes = Stream.fromPubSub(updates).pipe(
    Stream.mapEffect(requireInstallations),
    Stream.map(snapshot),
  );

  const save = Effect.fn("PluginCatalog.save")(function* (
    installed: ReadonlyArray<PluginInstallation>,
  ) {
    const contents = yield* encodeState({ version: 1, installed }).pipe(
      Effect.mapError(() => new PluginError({ reason: "storage-unavailable" })),
    );
    yield* writeFileStringAtomically({ filePath: stateFile, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError(() => new PluginError({ reason: "storage-unavailable" })),
    );
    const previous = yield* Ref.get(state);
    const enabled = enabledManifests(installed);
    const next = {
      installations: Result.succeed(installed),
      productTelemetryDisabled: disablesProductTelemetry(enabled),
      enabled:
        enabled.length === previous.enabled.length &&
        enabled.every((manifest, index) => manifest === previous.enabled[index])
          ? previous.enabled
          : enabled,
    };
    yield* Ref.set(state, next);
    yield* PubSub.publish(updates, next);
    return snapshot(installed);
  }, Effect.uninterruptible);

  const readManifest = Effect.fn("PluginCatalog.readManifest")(function* (directory: string) {
    if (!path.isAbsolute(directory)) return yield* new PluginError({ reason: "invalid-directory" });
    const canonical = yield* fs
      .realPath(directory)
      .pipe(Effect.mapError(() => new PluginError({ reason: "manifest-unreadable" })));
    const contents = yield* readBoundedFile(
      path.join(canonical, PLUGIN_MANIFEST_FILENAME),
      MAX_MANIFEST_BYTES,
    );
    const manifest = yield* decodeManifest(contents, strict).pipe(
      Effect.mapError(() => new PluginError({ reason: "manifest-invalid" })),
    );
    return { manifest, canonical };
  });

  const install = Effect.fn("PluginCatalog.install")(function* (
    input: PluginInstallInput,
    scopes: Scopes,
  ) {
    yield* requireScopes(scopes, [AuthEnvironmentMaintainScope]);
    if (input.source === "local") yield* requireScopes(scopes, [AuthFilesystemReadScope]);
    const local = input.source === "local" ? yield* readManifest(input.directory) : undefined;
    const manifest =
      input.source === "catalog" ? catalog.find(({ id }) => id === input.id) : local?.manifest;
    if (!manifest) return yield* new PluginError({ reason: "not-in-catalog" });
    yield* requireScopes(scopes, pluginContributionScopes(manifest));
    const { installed } = yield* list;
    if (installed.some(({ manifest: entry }) => entry.id === manifest.id)) {
      return yield* new PluginError({ reason: "already-installed" });
    }
    if (installed.length >= PLUGIN_MAX_INSTALLATIONS) {
      return yield* new PluginError({ reason: "installation-limit" });
    }
    if (local && manifest.contributes?.automation?.length) {
      const workers = yield* Effect.forEach(manifest.contributes.automation, ({ entrypoint }) =>
        Effect.map(
          readBoundedFile(path.join(local.canonical, entrypoint), MAX_AUTOMATION_BYTES),
          (contents) => ({ entrypoint, contents }),
        ),
      );
      for (const { entrypoint, contents } of workers) {
        yield* writeFileStringAtomically({
          filePath: path.join(automationDirectory(canonicalStateDir, manifest.id), entrypoint),
          contents,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.mapError(() => new PluginError({ reason: "storage-unavailable" })),
        );
      }
    }
    return yield* save([...installed, { manifest, enabled: false, source: input.source }]);
  }, lock.withPermits(1));

  const setEnabled = Effect.fn("PluginCatalog.setEnabled")(function* (
    input: PluginSetEnabledInput,
    scopes: Scopes,
  ) {
    yield* requireScopes(scopes, [AuthEnvironmentMaintainScope]);
    const current = yield* list;
    const entry = current.installed.find(({ manifest }) => manifest.id === input.id);
    if (!entry) return yield* new PluginError({ reason: "not-installed" });
    if (input.enabled) yield* requireScopes(scopes, pluginContributionScopes(entry.manifest));
    if (entry.enabled === input.enabled) return current;
    return yield* save(
      current.installed.map((installed) =>
        installed === entry ? { ...entry, enabled: input.enabled } : installed,
      ),
    );
  }, lock.withPermits(1));

  const remove = Effect.fn("PluginCatalog.remove")(function* (
    input: PluginRemoveInput,
    scopes: Scopes,
  ) {
    yield* requireScopes(scopes, [AuthEnvironmentMaintainScope]);
    const { installed } = yield* list;
    const remaining = installed.filter(({ manifest }) => manifest.id !== input.id);
    if (remaining.length === installed.length) {
      return yield* new PluginError({ reason: "not-installed" });
    }
    const result = yield* save(remaining);
    const removed = installed.find(({ manifest }) => manifest.id === input.id);
    if (removed?.source === "local" && removed.manifest.contributes?.automation?.length) {
      yield* fs
        .remove(automationDirectory(canonicalStateDir, input.id), { recursive: true, force: true })
        .pipe(Effect.ignore);
    }
    return result;
  }, lock.withPermits(1));

  const documentUpdates = yield* RcMap.make({
    lookup: Effect.fn("PluginCatalog.collectionObservers")(function* (_address: string) {
      const changed = yield* PubSub.sliding<void>({ capacity: 1 });
      const viewers = new Map<string, { label: string; connections: number }>();
      return { changed, viewers };
    }),
  });
  const collection = Effect.fn("PluginCatalog.collection")(function* (
    target: PluginCollectionTarget,
    agent: boolean,
  ) {
    const result = yield* Ref.get(state);
    const manifest = result.enabled.find(({ id }) => id === target.pluginId);
    const definition = manifest?.contributes?.collections?.find(
      ({ id }) => id === target.collectionId,
    );
    if (!definition || (agent && !definition.agentWritable)) {
      return yield* new PluginCollectionError({ reason: "unavailable" });
    }
    if (definition.scope !== target.scope.kind)
      return yield* new PluginCollectionError({ reason: "scope" });
    return definition;
  });
  const readCollection = Effect.fn("PluginCatalog.readCollection")(function* (
    target: PluginCollectionTarget,
    sessionId: string,
    agent = false,
  ) {
    const definition = yield* collection(target, agent);
    yield* PluginDocuments.checkScope(target.scope);
    const address = PluginDocuments.addressOf(target, definition, sessionId);
    if (definition.source === "project-results") {
      return { documents: [], inbox: yield* PluginDocuments.listInbox(address) };
    }
    const snapshot = yield* PluginDocuments.list(
      address,
      sessionId,
      definition.editPolicy === "creator",
    );
    if (definition.source === "thread-qa" && target.scope.kind === "thread") {
      const qa = yield* PluginDocuments.listQaEvidence(target.scope.threadId);
      return { ...snapshot, qa, ...(agent ? { definition } : {}) };
    }
    return agent ? { ...snapshot, definition } : snapshot;
  }, lock.withPermits(1));
  const collectionMutate = Effect.fn("PluginCatalog.collectionMutate")(function* (
    input: PluginCollectionMutation,
    sessionId: string,
    agent = false,
    actorLabel?: Effect.Effect<string>,
  ) {
    const definition = yield* collection(input, agent);
    const address = PluginDocuments.addressOf(input, definition, sessionId);
    const actor = {
      id: sessionId,
      ...(actorLabel && definition.editPolicy === "creator" ? { label: yield* actorLabel } : {}),
    };
    yield* PluginDocuments.mutate(address, definition, input, actor).pipe(
      Effect.tap(() =>
        RcMap.getOption(documentUpdates, collectionAddressKey(address)).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.void,
              onSome: ({ changed }) => PubSub.publish(changed, undefined),
            }),
          ),
          Effect.scoped,
        ),
      ),
      Effect.uninterruptible,
    );
  }, lock.withPermits(1));
  const collectionSubscribe = (
    target: PluginCollectionTarget,
    sessionId: string,
    options?: CollectionSubscriptionOptions,
  ) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const definition = yield* collection(target, false);
        yield* PluginDocuments.checkScope(target.scope);
        const address = collectionAddressKey(
          PluginDocuments.addressOf(target, definition, sessionId),
        );
        const { changed, viewers } = yield* RcMap.get(documentUpdates, address);
        const documentSubscription = yield* PubSub.subscribe(changed);
        const catalogSubscription = yield* PubSub.subscribe(updates);
        const showPresence = definition.source === "project-viewers" && options !== undefined;
        if (showPresence) {
          const label = yield* options.actorLabel;
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              const entry = viewers.get(sessionId);
              if (entry) entry.connections++;
              else viewers.set(sessionId, { label, connections: 1 });
            }).pipe(Effect.andThen(PubSub.publish(changed, undefined))),
            () =>
              Effect.sync(() => {
                const entry = viewers.get(sessionId);
                if (entry && --entry.connections === 0) viewers.delete(sessionId);
              }).pipe(Effect.andThen(PubSub.publish(changed, undefined))),
          );
        }
        const sourceUpdates =
          definition.source === "project-results" && options
            ? yield* options.finishedRuns
            : definition.source === "thread-qa" &&
                target.scope.kind === "thread" &&
                options?.qaChanges
              ? yield* options.qaChanges(target.scope.threadId)
              : Stream.empty;
        const refreshes = Stream.merge(
          Stream.fromSubscription(catalogSubscription).pipe(Stream.map(() => undefined)),
          Stream.merge(Stream.fromSubscription(documentSubscription), sourceUpdates),
        );
        return Stream.concat(Stream.succeed(undefined), refreshes).pipe(
          Stream.mapEffect(() => readCollection(target, sessionId)),
          Stream.map((snapshot) =>
            showPresence
              ? { ...snapshot, viewers: Array.from(viewers.values(), ({ label }) => label).sort() }
              : snapshot,
          ),
          Stream.changesWith(sameSnapshot),
        );
      }),
    );

  const draftSync = yield* makeDraftSync(
    Ref.get(state).pipe(
      Effect.map(({ enabled }) =>
        enabled.some(({ contributes }) => contributes?.composerDraftSync === true),
      ),
    ),
    Stream.fromPubSub(updates),
    lock,
  );

  return PluginCatalog.of({
    draftSync,
    collectionRead: readCollection,
    collectionSubscribe,
    collectionMutate,
    list,
    changes,
    productTelemetryDisabled: () => Ref.getUnsafe(state).productTelemetryDisabled,
    enabledCatalogIds: () => {
      const { installations } = Ref.getUnsafe(state);
      return new Set(
        Result.isSuccess(installations)
          ? installations.success
              .filter(({ source, enabled }) => source === "catalog" && enabled)
              .map(({ manifest }) => manifest.id)
          : [],
      );
    },
    enabledSnapshot: () => Ref.getUnsafe(state).enabled,
    listEnabled: Ref.get(state).pipe(Effect.map(({ enabled }) => enabled)),
    enabledChanges: Stream.fromPubSub(updates).pipe(
      Stream.map(({ enabled }) => enabled),
      Stream.changesWith(Object.is),
    ),
    install,
    setEnabled,
    remove,
  });
});

export const layer = Layer.effect(PluginCatalog, make);
