import {
  type AcpRegistryAcceptUrlAuthInput,
  type AcpRegistryUrlAuthAction,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type { AcpRegistryAvailableCommands, AcpRegistryLiveConfiguration } from "./probe.ts";

interface AvailableCommandsUpdate {
  readonly instanceId: ProviderInstanceId;
  readonly commands: AcpRegistryAvailableCommands | null;
  readonly revision: number;
}

interface AvailableCommandsEntry {
  readonly commands: AcpRegistryAvailableCommands;
  readonly revision: number;
}

interface AvailableCommandsState {
  readonly nextRevision: number;
  readonly entries: ReadonlyMap<ProviderInstanceId, AvailableCommandsEntry>;
}

interface LiveConfigurationUpdate {
  readonly instanceId: ProviderInstanceId;
  readonly configuration: AcpRegistryLiveConfiguration;
  readonly revision: number;
}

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

interface UrlAuthActionUpdate {
  readonly instanceId: ProviderInstanceId;
  readonly action: AcpRegistryUrlAuthAction | null;
  readonly revision: number;
}

const URL_AUTH_ACTION_TTL = Duration.minutes(10);

interface PendingUrlAuthAction {
  readonly action: AcpRegistryUrlAuthAction;
  readonly consent: Deferred.Deferred<boolean>;
  readonly expiresAt: DateTime.Utc;
  readonly revision: number;
}

interface PendingUrlAuthActionState {
  readonly nextRevision: number;
  readonly entries: ReadonlyMap<ProviderInstanceId, PendingUrlAuthAction>;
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
    readonly setProbedSlashSkillNames: (
      instanceId: ProviderInstanceId,
      slashSkillNames: ReadonlyArray<string>,
    ) => Effect.Effect<void>;
    readonly getAvailableCommands: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<Option.Option<AcpRegistryAvailableCommands>>;
    readonly getSlashSkillNames: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<ReadonlyArray<string>>;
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

const make = Effect.gen(function* () {
  const foregroundStarts = yield* PubSub.unbounded<string>();
  const activeForegroundCounts = yield* Ref.make(new Map<string, number>());
  const availableCommandsUpdates = yield* PubSub.unbounded<AvailableCommandsUpdate>();
  const availableCommandsByInstance = yield* Ref.make<AvailableCommandsState>({
    nextRevision: 0,
    entries: new Map(),
  });
  const probedSlashSkillNamesByInstance = yield* Ref.make(
    new Map<ProviderInstanceId, ReadonlyArray<string>>(),
  );
  const liveConfigurationUpdates = yield* PubSub.unbounded<LiveConfigurationUpdate>();
  const liveConfigurations = yield* Ref.make<LiveConfigurationState>({
    nextRevision: 0,
    entries: new Map(),
  });
  const urlAuthActionUpdates = yield* PubSub.unbounded<UrlAuthActionUpdate>();
  const pendingUrlAuthActions = yield* Ref.make<PendingUrlAuthActionState>({
    nextRevision: 0,
    entries: new Map(),
  });
  const urlAuthActionPermit = yield* Semaphore.make(1);
  const sessionMutationPermit = yield* Semaphore.make(1);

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
      Ref.modify(availableCommandsByInstance, (current) => {
        if (!current.entries.has(instanceId)) return [null, current] as const;
        const revision = current.nextRevision + 1;
        const entries = new Map(current.entries);
        entries.delete(instanceId);
        return [revision, { nextRevision: revision, entries }] as const;
      }).pipe(
        Effect.flatMap((revision) =>
          revision === null
            ? Effect.void
            : PubSub.publish(availableCommandsUpdates, {
                instanceId,
                commands: null,
                revision,
              }),
        ),
        Effect.andThen(
          Ref.update(probedSlashSkillNamesByInstance, (current) => {
            const next = new Map(current);
            next.delete(instanceId);
            return next;
          }),
        ),
        Effect.asVoid,
      );

  const setProbedSlashSkillNames: AcpRegistryRuntimeCoordinator["Service"]["setProbedSlashSkillNames"] =
    (instanceId, slashSkillNames) =>
      Ref.update(probedSlashSkillNamesByInstance, (current) => {
        const next = new Map(current);
        if (slashSkillNames.length === 0) next.delete(instanceId);
        else next.set(instanceId, slashSkillNames);
        return next;
      });

  const publishAvailableCommands: AcpRegistryRuntimeCoordinator["Service"]["publishAvailableCommands"] =
    (instanceId, commands) =>
      Ref.modify(availableCommandsByInstance, (current) => {
        const revision = current.nextRevision + 1;
        const entries = new Map(current.entries);
        entries.set(instanceId, { commands, revision });
        return [revision, { nextRevision: revision, entries }] as const;
      }).pipe(
        Effect.flatMap((revision) =>
          PubSub.publish(availableCommandsUpdates, {
            instanceId,
            commands,
            revision,
          }),
        ),
        Effect.asVoid,
      );

  const getAvailableCommandsEntry = Effect.fn("AcpRegistryRuntimeCoordinator.getAvailableCommands")(
    function* (instanceId: ProviderInstanceId) {
      const state = yield* Ref.get(availableCommandsByInstance);
      return {
        entry: state.entries.get(instanceId),
        nextRevision: state.nextRevision,
      };
    },
  );

  const getAvailableCommands: AcpRegistryRuntimeCoordinator["Service"]["getAvailableCommands"] = (
    instanceId,
  ) =>
    getAvailableCommandsEntry(instanceId).pipe(
      Effect.map(({ entry }) => Option.fromNullishOr(entry?.commands)),
    );

  const getSlashSkillNames: AcpRegistryRuntimeCoordinator["Service"]["getSlashSkillNames"] =
    Effect.fn("AcpRegistryRuntimeCoordinator.getSlashSkillNames")(function* (instanceId) {
      const live = (yield* Ref.get(availableCommandsByInstance)).entries.get(instanceId)?.commands;
      if (live !== undefined) return live.slashSkillNames ?? [];
      return (yield* Ref.get(probedSlashSkillNamesByInstance)).get(instanceId) ?? [];
    });

  const watchAvailableCommands: AcpRegistryRuntimeCoordinator["Service"]["watchAvailableCommands"] =
    (instanceId, onUpdate) =>
      Effect.scoped(
        Effect.gen(function* () {
          // Subscribe before reading to avoid missing publications.
          const subscription = yield* PubSub.subscribe(availableCommandsUpdates);
          const current = yield* getAvailableCommandsEntry(instanceId);
          let lastDelivered = current.entry?.revision ?? current.nextRevision;
          if (current.entry !== undefined) {
            yield* onUpdate(current.entry.commands);
          }
          yield* Stream.fromSubscription(subscription).pipe(
            Stream.runForEach((update) => {
              if (update.instanceId !== instanceId || update.revision <= lastDelivered) {
                return Effect.void;
              }
              lastDelivered = update.revision;
              return update.commands === null ? Effect.void : onUpdate(update.commands);
            }),
          );
        }),
      );

  const clearLiveConfiguration: AcpRegistryRuntimeCoordinator["Service"]["clearLiveConfiguration"] =
    (instanceId) =>
      Ref.update(liveConfigurations, (current) => {
        if (!current.entries.has(instanceId)) return current;
        const entries = new Map(current.entries);
        entries.delete(instanceId);
        return { ...current, entries };
      });

  const clearLiveConfigurationIfRevision: AcpRegistryRuntimeCoordinator["Service"]["clearLiveConfigurationIfRevision"] =
    Effect.fn("AcpRegistryRuntimeCoordinator.clearLiveConfigurationIfRevision")(
      function* (instanceId, revision) {
        return yield* Ref.modify(liveConfigurations, (current) => {
          const entry = current.entries.get(instanceId);
          if (entry === undefined) return [true, current] as const;
          if (entry.revision !== revision) return [false, current] as const;
          const entries = new Map(current.entries);
          entries.delete(instanceId);
          return [true, { ...current, entries }] as const;
        });
      },
    );

  const publishLiveConfiguration: AcpRegistryRuntimeCoordinator["Service"]["publishLiveConfiguration"] =
    (instanceId, configuration) =>
      Ref.modify(liveConfigurations, (current) => {
        const revision = current.nextRevision + 1;
        const entries = new Map(current.entries);
        entries.set(instanceId, { configuration, revision });
        return [revision, { nextRevision: revision, entries }] as const;
      }).pipe(
        Effect.flatMap((revision) =>
          PubSub.publish(liveConfigurationUpdates, {
            instanceId,
            configuration,
            revision,
          }),
        ),
        Effect.asVoid,
      );

  const getLiveConfigurationWithRevision: AcpRegistryRuntimeCoordinator["Service"]["getLiveConfigurationWithRevision"] =
    Effect.fn("AcpRegistryRuntimeCoordinator.getLiveConfigurationWithRevision")(
      function* (instanceId) {
        const entry = (yield* Ref.get(liveConfigurations)).entries.get(instanceId);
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
      Effect.scoped(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(liveConfigurationUpdates);
          let lastDelivered = options?.afterRevision ?? 0;
          const current = yield* getLiveConfigurationWithRevision(instanceId);
          if (Option.isSome(current.configuration) && current.revision > lastDelivered) {
            lastDelivered = current.revision;
            yield* onUpdate(current.configuration.value, current.revision);
          }
          yield* Stream.fromSubscription(subscription).pipe(
            Stream.filter(
              (update) => update.instanceId === instanceId && update.revision > lastDelivered,
            ),
            Stream.runForEach((update) => {
              lastDelivered = update.revision;
              return onUpdate(update.configuration, update.revision);
            }),
          );
        }),
      );

  const publishUrlAuthAction = (
    instanceId: ProviderInstanceId,
    action: AcpRegistryUrlAuthAction | null,
    revision: number,
  ) => PubSub.publish(urlAuthActionUpdates, { instanceId, action, revision }).pipe(Effect.asVoid);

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
        const cleanup = Ref.modify(pendingUrlAuthActions, (current) => {
          if (current.entries.get(instanceId)?.consent !== consent) {
            return [null, current] as const;
          }
          const revision = current.nextRevision + 1;
          const entries = new Map(current.entries);
          entries.delete(instanceId);
          return [revision, { nextRevision: revision, entries }] as const;
        }).pipe(
          Effect.flatMap((revision) =>
            revision === null ? Effect.void : publishUrlAuthAction(instanceId, null, revision),
          ),
        );
        return yield* Effect.gen(function* () {
          yield* urlAuthActionPermit.withPermits(1)(
            Effect.gen(function* () {
              const { previous, revision } = yield* Ref.modify(pendingUrlAuthActions, (current) => {
                const revision = current.nextRevision + 1;
                const entries = new Map(current.entries);
                const existing = entries.get(instanceId);
                entries.set(instanceId, { action: publishedAction, consent, expiresAt, revision });
                return [
                  { previous: existing, revision },
                  { nextRevision: revision, entries },
                ] as const;
              });
              if (previous !== undefined) {
                yield* Deferred.succeed(previous.consent, false).pipe(Effect.ignore);
              }
              yield* publishUrlAuthAction(instanceId, publishedAction, revision);
            }),
          );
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
      const pending = (yield* Ref.get(pendingUrlAuthActions)).entries.get(input.instanceId);
      if (pending?.action.elicitationId !== input.elicitationId) return false;
      if (DateTime.isGreaterThanOrEqualTo(yield* DateTime.now, pending.expiresAt)) {
        yield* Deferred.succeed(pending.consent, false).pipe(Effect.ignore);
        return false;
      }
      return yield* Deferred.succeed(pending.consent, true);
    });

  const getUrlAuthActionEntry = Effect.fn("AcpRegistryRuntimeCoordinator.getUrlAuthAction")(
    function* (instanceId: ProviderInstanceId) {
      const state = yield* Ref.get(pendingUrlAuthActions);
      return {
        entry: state.entries.get(instanceId),
        nextRevision: state.nextRevision,
      };
    },
  );

  const getUrlAuthAction: AcpRegistryRuntimeCoordinator["Service"]["getUrlAuthAction"] = (
    instanceId,
  ) =>
    getUrlAuthActionEntry(instanceId).pipe(
      Effect.map(({ entry }) => Option.fromNullishOr(entry?.action)),
    );

  const watchUrlAuthAction: AcpRegistryRuntimeCoordinator["Service"]["watchUrlAuthAction"] = (
    instanceId,
    onUpdate,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(urlAuthActionUpdates);
        const current = yield* getUrlAuthActionEntry(instanceId);
        let lastDelivered = current.entry?.revision ?? current.nextRevision;
        yield* onUpdate(current.entry?.action ?? null);
        yield* Stream.fromSubscription(subscription).pipe(
          Stream.runForEach((update) => {
            if (update.instanceId !== instanceId || update.revision <= lastDelivered) {
              return Effect.void;
            }
            lastDelivered = update.revision;
            return onUpdate(update.action);
          }),
        );
      }),
    );

  return AcpRegistryRuntimeCoordinator.of({
    withForegroundStartup,
    runBackgroundProbe,
    withSessionMutation,
    clearAvailableCommands,
    publishAvailableCommands,
    setProbedSlashSkillNames,
    getAvailableCommands,
    getSlashSkillNames,
    watchAvailableCommands,
    clearLiveConfiguration,
    clearLiveConfigurationIfRevision,
    publishLiveConfiguration,
    getLiveConfiguration,
    getLiveConfigurationWithRevision,
    watchLiveConfiguration,
    requestUrlAuthentication,
    acceptUrlAuthentication,
    getUrlAuthAction,
    watchUrlAuthAction,
  });
});

export const layer = Layer.effect(AcpRegistryRuntimeCoordinator, make);
