import type {
  AcpRegistryAcceptUrlAuthInput,
  AcpRegistryUrlAuthAction,
} from "@t3tools/contracts/acpRegistry";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { AcpRegistryAvailableCommands, AcpRegistryLiveConfiguration } from "./probe.ts";

interface LiveConfigurationEntry {
  readonly configuration: AcpRegistryLiveConfiguration;
  readonly revision: number;
}

interface LiveConfigurationState {
  readonly nextRevision: number;
  readonly entries: ReadonlyMap<ProviderInstanceId, LiveConfigurationEntry>;
}

export interface AcpRegistryLiveConfigurationSnapshot {
  readonly configuration: Option.Option<AcpRegistryLiveConfiguration>;
  readonly revision: number;
}

const URL_AUTH_ACTION_TTL = Duration.minutes(10);

interface PendingUrlAuthAction {
  readonly action: AcpRegistryUrlAuthAction;
  readonly consent: Deferred.Deferred<boolean>;
  readonly expiresAt: DateTime.Utc;
}

export class AcpRegistryRuntimeCoordinator extends Context.Service<
  AcpRegistryRuntimeCoordinator,
  {
    readonly withForegroundStartup: <A, E, R>(
      agentId: string,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    readonly runBackgroundProbe: <A, E, R>(
      agentId: string,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<Option.Option<A>, E, R>;
    readonly withSessionMutation: <A, E, R>(
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    readonly clearAvailableCommands: (instanceId: ProviderInstanceId) => Effect.Effect<void>;
    readonly publishAvailableCommands: (
      instanceId: ProviderInstanceId,
      commands: AcpRegistryAvailableCommands,
    ) => Effect.Effect<void>;
    readonly getAvailableCommands: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<Option.Option<AcpRegistryAvailableCommands>>;
    readonly watchAvailableCommands: (
      instanceId: ProviderInstanceId,
      onUpdate: (commands: AcpRegistryAvailableCommands) => Effect.Effect<void>,
    ) => Effect.Effect<void>;
    readonly clearLiveConfiguration: (instanceId: ProviderInstanceId) => Effect.Effect<void>;
    readonly clearLiveConfigurationIfRevision: (
      instanceId: ProviderInstanceId,
      revision: number,
    ) => Effect.Effect<boolean>;
    readonly publishLiveConfiguration: (
      instanceId: ProviderInstanceId,
      configuration: AcpRegistryLiveConfiguration,
    ) => Effect.Effect<void>;
    readonly getLiveConfiguration: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<Option.Option<AcpRegistryLiveConfiguration>>;
    readonly getLiveConfigurationWithRevision: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<AcpRegistryLiveConfigurationSnapshot>;
    readonly watchLiveConfiguration: (
      instanceId: ProviderInstanceId,
      onUpdate: (
        configuration: AcpRegistryLiveConfiguration,
        revision: number,
      ) => Effect.Effect<void>,
      options?: { readonly afterRevision?: number },
    ) => Effect.Effect<void>;
    /** Kept per project folder, which its Git worktrees share. */
    readonly setEditsWithoutAsking: (
      instanceId: ProviderInstanceId,
      cwd: string,
      value: boolean,
    ) => Effect.Effect<void>;
    readonly editsWithoutAsking: (
      instanceId: ProviderInstanceId,
      cwd: string,
    ) => Effect.Effect<boolean>;
    readonly clearEditsWithoutAsking: (instanceId: ProviderInstanceId) => Effect.Effect<void>;
    readonly requestUrlAuthentication: (
      instanceId: ProviderInstanceId,
      action: AcpRegistryUrlAuthAction,
    ) => Effect.Effect<boolean>;
    readonly acceptUrlAuthentication: (
      input: AcpRegistryAcceptUrlAuthInput,
    ) => Effect.Effect<boolean>;
    readonly getUrlAuthAction: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<Option.Option<AcpRegistryUrlAuthAction>>;
    readonly watchUrlAuthAction: (
      instanceId: ProviderInstanceId,
      onUpdate: (action: AcpRegistryUrlAuthAction | null) => Effect.Effect<void>,
    ) => Effect.Effect<void>;
  }
>()("@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator") {}

const withoutEntry = <K, V>(entries: ReadonlyMap<K, V>, key: K): ReadonlyMap<K, V> => {
  const next = new Map(entries);
  next.delete(key);
  return next;
};

/** The selected value now and each time it is replaced; changes to other entries are dropped. */
const selectedChanges = <S, A>(
  store: SubscriptionRef.SubscriptionRef<S>,
  select: (state: S) => A,
) =>
  SubscriptionRef.changes(store).pipe(
    Stream.map(select),
    Stream.changesWith((left, right) => left === right),
  );

const make = Effect.gen(function* () {
  const foregroundStarts = yield* PubSub.unbounded<string>();
  const activeForegroundCounts = yield* Ref.make(new Map<string, number>());
  // Each publish stores a new object, so a repeated advertisement still reaches the watchers.
  const availableCommands = yield* SubscriptionRef.make<
    ReadonlyMap<ProviderInstanceId, { readonly commands: AcpRegistryAvailableCommands }>
  >(new Map());
  const liveConfigurations = yield* SubscriptionRef.make<LiveConfigurationState>({
    nextRevision: 0,
    entries: new Map(),
  });
  const pendingUrlAuthActions = yield* SubscriptionRef.make<
    ReadonlyMap<ProviderInstanceId, PendingUrlAuthAction>
  >(new Map());
  const sessionMutationPermit = yield* Semaphore.make(1);
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const unaskedEditFolders = new Map<ProviderInstanceId, Set<string>>();
  // Finding the folder reads files, and a later report must not be overtaken by an earlier one.
  const unaskedEditPermit = yield* Semaphore.make(1);

  const withForegroundStartup: AcpRegistryRuntimeCoordinator["Service"]["withForegroundStartup"] = (
    agentId,
    effect,
  ) =>
    Effect.acquireUseRelease(
      Ref.update(activeForegroundCounts, (current) => {
        const next = new Map(current);
        next.set(agentId, (next.get(agentId) ?? 0) + 1);
        return next;
      }).pipe(Effect.andThen(PubSub.publish(foregroundStarts, agentId))),
      () => effect,
      () =>
        Ref.update(activeForegroundCounts, (current) => {
          const next = new Map(current);
          const remaining = (next.get(agentId) ?? 1) - 1;
          if (remaining <= 0) next.delete(agentId);
          else next.set(agentId, remaining);
          return next;
        }),
    );

  const runBackgroundProbe: AcpRegistryRuntimeCoordinator["Service"]["runBackgroundProbe"] = (
    agentId,
    effect,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        // Subscribe first so foreground starts cannot slip between the state check and probe.
        const subscription = yield* PubSub.subscribe(foregroundStarts);
        if ((yield* Ref.get(activeForegroundCounts)).has(agentId)) {
          return Option.none();
        }
        const foregroundStarted = Stream.fromSubscription(subscription).pipe(
          Stream.filter((candidate) => candidate === agentId),
          Stream.runHead,
          Effect.as(Option.none()),
        );
        return yield* Effect.raceFirst(effect.pipe(Effect.asSome), foregroundStarted);
      }),
    );

  const withSessionMutation: AcpRegistryRuntimeCoordinator["Service"]["withSessionMutation"] = (
    effect,
  ) => sessionMutationPermit.withPermit(effect);

  const clearAvailableCommands: AcpRegistryRuntimeCoordinator["Service"]["clearAvailableCommands"] =
    (instanceId) =>
      SubscriptionRef.update(availableCommands, (current) => withoutEntry(current, instanceId));

  const publishAvailableCommands: AcpRegistryRuntimeCoordinator["Service"]["publishAvailableCommands"] =
    (instanceId, commands) =>
      SubscriptionRef.update(availableCommands, (current) =>
        new Map(current).set(instanceId, { commands }),
      );

  const getAvailableCommands: AcpRegistryRuntimeCoordinator["Service"]["getAvailableCommands"] =
    Effect.fn("AcpRegistryRuntimeCoordinator.getAvailableCommands")(function* (instanceId) {
      const entry = (yield* SubscriptionRef.get(availableCommands)).get(instanceId);
      return Option.fromNullishOr(entry?.commands);
    });

  const watchAvailableCommands: AcpRegistryRuntimeCoordinator["Service"]["watchAvailableCommands"] =
    (instanceId, onUpdate) =>
      selectedChanges(availableCommands, (current) => current.get(instanceId)).pipe(
        Stream.filter(Predicate.isNotUndefined),
        Stream.runForEach(({ commands }) => onUpdate(commands)),
      );

  const clearLiveConfiguration: AcpRegistryRuntimeCoordinator["Service"]["clearLiveConfiguration"] =
    (instanceId) =>
      SubscriptionRef.update(liveConfigurations, (current) => ({
        ...current,
        entries: withoutEntry(current.entries, instanceId),
      }));

  const clearLiveConfigurationIfRevision: AcpRegistryRuntimeCoordinator["Service"]["clearLiveConfigurationIfRevision"] =
    Effect.fn("AcpRegistryRuntimeCoordinator.clearLiveConfigurationIfRevision")(
      (instanceId, revision) =>
        SubscriptionRef.modify(liveConfigurations, (current) => {
          const entry = current.entries.get(instanceId);
          if (entry !== undefined && entry.revision !== revision) return [false, current];
          return [true, { ...current, entries: withoutEntry(current.entries, instanceId) }];
        }),
    );

  const publishLiveConfiguration: AcpRegistryRuntimeCoordinator["Service"]["publishLiveConfiguration"] =
    (instanceId, configuration) =>
      SubscriptionRef.update(liveConfigurations, (current) => {
        const revision = current.nextRevision + 1;
        return {
          nextRevision: revision,
          entries: new Map(current.entries).set(instanceId, { configuration, revision }),
        };
      });

  const getLiveConfigurationWithRevision: AcpRegistryRuntimeCoordinator["Service"]["getLiveConfigurationWithRevision"] =
    Effect.fn("AcpRegistryRuntimeCoordinator.getLiveConfigurationWithRevision")(
      function* (instanceId) {
        const entry = (yield* SubscriptionRef.get(liveConfigurations)).entries.get(instanceId);
        return entry === undefined
          ? { configuration: Option.none(), revision: 0 }
          : { configuration: Option.some(entry.configuration), revision: entry.revision };
      },
    );

  const getLiveConfiguration: AcpRegistryRuntimeCoordinator["Service"]["getLiveConfiguration"] =
    Effect.fn("AcpRegistryRuntimeCoordinator.getLiveConfiguration")(function* (instanceId) {
      return (yield* getLiveConfigurationWithRevision(instanceId)).configuration;
    });

  const watchLiveConfiguration: AcpRegistryRuntimeCoordinator["Service"]["watchLiveConfiguration"] =
    (instanceId, onUpdate, options) =>
      selectedChanges(liveConfigurations, (current) => current.entries.get(instanceId)).pipe(
        Stream.filter(Predicate.isNotUndefined),
        Stream.filter((entry) => entry.revision > (options?.afterRevision ?? 0)),
        Stream.runForEach((entry) => onUpdate(entry.configuration, entry.revision)),
      );

  const readLine = (file: string) =>
    fileSystem.readFileString(file).pipe(
      Effect.map((text) => text.trim()),
      Effect.orElseSucceed(() => ""),
    );

  /** The Git folder a checkout shares with its linked worktrees, or `cwd` outside a checkout. */
  const projectFolder = Effect.fnUntraced(function* (cwd: string) {
    const dotGit = path.join(cwd, ".git");
    const pointer = /^gitdir: (.+)$/u.exec(yield* readLine(dotGit))?.[1];
    const gitDir = pointer === undefined ? dotGit : path.resolve(cwd, pointer);
    const commonDir = path.resolve(gitDir, yield* readLine(path.join(gitDir, "commondir")));
    return yield* fileSystem.realPath(commonDir).pipe(
      Effect.catch(() => fileSystem.realPath(cwd)),
      Effect.orElseSucceed(() => cwd),
    );
  });

  const setEditsWithoutAsking: AcpRegistryRuntimeCoordinator["Service"]["setEditsWithoutAsking"] =
    Effect.fn("AcpRegistryRuntimeCoordinator.setEditsWithoutAsking")(
      function* (instanceId, cwd, value) {
        if (!value && !unaskedEditFolders.has(instanceId)) return;
        const folder = yield* projectFolder(cwd);
        const folders = unaskedEditFolders.get(instanceId) ?? new Set();
        if (value) folders.add(folder);
        else folders.delete(folder);
        if (folders.size > 0) unaskedEditFolders.set(instanceId, folders);
        else unaskedEditFolders.delete(instanceId);
      },
      (effect) => unaskedEditPermit.withPermit(effect),
    );

  const editsWithoutAsking: AcpRegistryRuntimeCoordinator["Service"]["editsWithoutAsking"] =
    Effect.fn("AcpRegistryRuntimeCoordinator.editsWithoutAsking")(function* (instanceId, cwd) {
      if (!unaskedEditFolders.has(instanceId)) return false;
      const folder = yield* projectFolder(cwd);
      return unaskedEditFolders.get(instanceId)?.has(folder) === true;
    });

  const clearEditsWithoutAsking: AcpRegistryRuntimeCoordinator["Service"]["clearEditsWithoutAsking"] =
    (instanceId) =>
      unaskedEditPermit.withPermit(Effect.sync(() => void unaskedEditFolders.delete(instanceId)));

  const requestUrlAuthentication: AcpRegistryRuntimeCoordinator["Service"]["requestUrlAuthentication"] =
    Effect.fn("AcpRegistryRuntimeCoordinator.requestUrlAuthentication")(
      function* (instanceId, action) {
        const consent = yield* Deferred.make<boolean>();
        const createdAt = yield* DateTime.now;
        const expiresAt = DateTime.addDuration(createdAt, URL_AUTH_ACTION_TTL);
        const publishedAction = {
          ...action,
          createdAt: DateTime.formatIso(createdAt),
          expiresAt: DateTime.formatIso(expiresAt),
        } satisfies AcpRegistryUrlAuthAction;
        const cleanup = SubscriptionRef.update(pendingUrlAuthActions, (current) =>
          current.get(instanceId)?.consent === consent
            ? withoutEntry(current, instanceId)
            : current,
        );
        return yield* Effect.gen(function* () {
          const previous = yield* SubscriptionRef.modify(pendingUrlAuthActions, (current) => [
            current.get(instanceId),
            new Map(current).set(instanceId, { action: publishedAction, consent, expiresAt }),
          ]);
          if (previous !== undefined) {
            yield* Deferred.succeed(previous.consent, false).pipe(Effect.ignore);
          }
          return yield* Deferred.await(consent).pipe(
            Effect.timeoutOrElse({
              duration: URL_AUTH_ACTION_TTL,
              orElse: () => Effect.succeed(false),
            }),
          );
        }).pipe(Effect.ensuring(cleanup));
      },
    );

  const acceptUrlAuthentication: AcpRegistryRuntimeCoordinator["Service"]["acceptUrlAuthentication"] =
    Effect.fn("AcpRegistryRuntimeCoordinator.acceptUrlAuthentication")(function* (input) {
      const pending = (yield* SubscriptionRef.get(pendingUrlAuthActions)).get(input.instanceId);
      if (pending?.action.elicitationId !== input.elicitationId) return false;
      if (DateTime.isGreaterThanOrEqualTo(yield* DateTime.now, pending.expiresAt)) {
        yield* Deferred.succeed(pending.consent, false).pipe(Effect.ignore);
        return false;
      }
      return yield* Deferred.succeed(pending.consent, true);
    });

  const getUrlAuthAction: AcpRegistryRuntimeCoordinator["Service"]["getUrlAuthAction"] = Effect.fn(
    "AcpRegistryRuntimeCoordinator.getUrlAuthAction",
  )(function* (instanceId) {
    const pending = (yield* SubscriptionRef.get(pendingUrlAuthActions)).get(instanceId);
    return Option.fromNullishOr(pending?.action);
  });

  const watchUrlAuthAction: AcpRegistryRuntimeCoordinator["Service"]["watchUrlAuthAction"] = (
    instanceId,
    onUpdate,
  ) =>
    selectedChanges(
      pendingUrlAuthActions,
      (current) => current.get(instanceId)?.action ?? null,
    ).pipe(Stream.runForEach(onUpdate));

  return AcpRegistryRuntimeCoordinator.of({
    withForegroundStartup,
    runBackgroundProbe,
    withSessionMutation,
    clearAvailableCommands,
    publishAvailableCommands,
    getAvailableCommands,
    watchAvailableCommands,
    clearLiveConfiguration,
    clearLiveConfigurationIfRevision,
    publishLiveConfiguration,
    getLiveConfiguration,
    getLiveConfigurationWithRevision,
    watchLiveConfiguration,
    setEditsWithoutAsking,
    editsWithoutAsking,
    clearEditsWithoutAsking,
    requestUrlAuthentication,
    acceptUrlAuthentication,
    getUrlAuthAction,
    watchUrlAuthAction,
  });
});

export const layer = Layer.effect(AcpRegistryRuntimeCoordinator, make);
