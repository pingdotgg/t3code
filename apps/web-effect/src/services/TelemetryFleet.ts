import {
  createTelemetryFleet,
  describeTelemetryHost,
  deviceTelemetryTier,
  type LocalTelemetryChoice,
  nextPrimaryTelemetryLock,
  type PrimaryTelemetryLock,
  TELEMETRY_PRIMARY_LOCK_STORAGE_KEY,
  type TelemetryChangeResult,
  type TelemetryHost,
} from "@t3tools/client-runtime/telemetry-fleet";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { isTelemetryTier, type TelemetryTier } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Stream from "effect/Stream";

import { readStoredText, writeStoredText } from "../lib/storage.ts";
import * as Environments from "./Environments.ts";
import * as SettingsCoreApi from "./SettingsCoreApi.ts";

/** What the telemetry row shows: this device, its own computer's lock, and every host. */
export interface TelemetryFleetState {
  /** This device's level, or null until its settings load and while they cannot be read. */
  readonly local: TelemetryTier | null;
  /** The saved settings cannot be read, so this device sends nothing. */
  readonly unreadable: boolean;
  /** This device runs below its saved choice because a reduction did not save. */
  readonly unsavedReduction: boolean;
  readonly lock: PrimaryTelemetryLock | null;
  readonly hosts: ReadonlyArray<TelemetryHost>;
}

/**
 * apps/web's telemetryFleet: this device's telemetry choice kept in step with every host it
 * reaches, over client-runtime's runner.
 */
export class TelemetryFleet extends Context.Service<
  TelemetryFleet,
  {
    readonly state: Stream.Stream<TelemetryFleetState>;
    /** What this device sends at, capped by its own computer's lock. Null while unknown. */
    readonly deviceTier: Stream.Stream<TelemetryTier | null>;
    readonly apply: (
      tier: TelemetryTier,
      selectedRaises: ReadonlySet<EnvironmentId>,
    ) => Effect.Effect<TelemetryChangeResult>;
  }
>()("@t3tools/web-effect/services/TelemetryFleet") {}

interface HostEntry {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
}

const sameEntries = (a: ReadonlyArray<HostEntry>, b: ReadonlyArray<HostEntry>) =>
  a.length === b.length &&
  a.every(
    (entry, index) =>
      entry.environmentId === b[index]?.environmentId &&
      entry.label === b[index]?.label &&
      entry.connected === b[index]?.connected,
  );

const readStoredLockTier = (): TelemetryTier | undefined => {
  const stored = readStoredText(TELEMETRY_PRIMARY_LOCK_STORAGE_KEY);
  return stored !== null && isTelemetryTier(stored) ? stored : undefined;
};

export const layer = Layer.effect(
  TelemetryFleet,
  Effect.gen(function* () {
    const environments = yield* Environments.Environments;
    const servers = yield* EnvironmentServers.EnvironmentServers;
    const settings = yield* SettingsCoreApi.SettingsCoreApi;
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
    const registry = AtomRegistry.make();
    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

    const hostsAtom = Atom.make<ReadonlyArray<TelemetryHost>>([]).pipe(Atom.keepAlive);
    const primaryAtom = Atom.make<EnvironmentId | null>(null).pipe(Atom.keepAlive);
    // Undefined until the settings load.
    const localAtom = Atom.make<LocalTelemetryChoice | undefined>(undefined).pipe(Atom.keepAlive);
    const lockStateAtom = Atom.make((get) =>
      nextPrimaryTelemetryLock(
        get(hostsAtom),
        get(primaryAtom),
        Option.getOrUndefined(get.self<PrimaryTelemetryLock | null | undefined>()),
      ),
    ).pipe(Atom.keepAlive);
    const deviceTierAtom = Atom.make<TelemetryTier | null>(null).pipe(Atom.keepAlive);
    // Bumped when the fleet's unsaved cap changes, which no atom here holds.
    const ceilingAtom = Atom.make(0).pipe(Atom.keepAlive);

    const readLocal = (): LocalTelemetryChoice => registry.get(localAtom) ?? null;

    let chosenTier: TelemetryTier | null = null;
    const applyDeviceTier = () => {
      const state = registry.get(lockStateAtom);
      if (state !== undefined) {
        writeStoredText(TELEMETRY_PRIMARY_LOCK_STORAGE_KEY, state?.status.effectiveTier ?? null);
      }
      const lock = state === undefined ? readStoredLockTier() : state?.status.effectiveTier;
      registry.set(deviceTierAtom, deviceTelemetryTier(chosenTier, lock));
    };

    const fleet = createTelemetryFleet({
      registry,
      hostsAtom,
      writeHost: (environmentId, input) =>
        runPromise(
          environments.rpc(environmentId).client.pipe(
            Effect.flatMap((client) => client[WS_METHODS.serverSetTelemetryTier](input)),
            Effect.map((status): TelemetryTier | undefined => status.configuredTier),
            Effect.withSpan("TelemetryFleet.writeHost"),
            Effect.orElseSucceed(() => undefined),
          ),
        ),
      readLocal,
      subscribeLocal: (listener) => registry.subscribe(localAtom, listener),
      saveLocal: ({ tier, updatedAt }) =>
        runPromise(
          Effect.gen(function* () {
            // apps/web saves nothing over settings it cannot read.
            if (SettingsCoreApi.unreadableStoredClientSettings()) return false;
            yield* settings.updateClientSettings({
              telemetryTier: tier,
              telemetryTierUpdatedAt: updatedAt,
            });
            registry.set(localAtom, { tier, updatedAt });
            return true;
          }),
        ),
      applyLocalEffects: (tier) => {
        chosenTier = tier;
        applyDeviceTier();
      },
    });

    yield* settings.clientSettings.pipe(
      Stream.runForEach((client) =>
        Effect.sync(() =>
          registry.set(
            localAtom,
            SettingsCoreApi.unreadableStoredClientSettings()
              ? null
              : { tier: client.telemetryTier, updatedAt: client.telemetryTierUpdatedAt },
          ),
        ),
      ),
      Effect.forkScoped,
    );
    yield* environments.primaryId.pipe(
      Effect.flatMap((id) => Effect.sync(() => registry.set(primaryAtom, id))),
      Effect.forkScoped,
    );

    const writable = (environmentId: EnvironmentId) =>
      environments.sessionGrants(environmentId).pipe(
        Effect.map(
          (grants) => grants.authenticated && grants.scopes.includes(AuthSettingsWriteScope),
        ),
        Effect.orElseSucceed(() => false),
      );
    const hostOf = (entry: HostEntry): Stream.Stream<TelemetryHost> =>
      entry.connected
        ? Stream.zipLatest(
            servers.config(entry.environmentId),
            // Read-only until the session answers, as apps/web's session state starts empty.
            Stream.concat(Stream.succeed(false), Stream.fromEffect(writable(entry.environmentId))),
          ).pipe(
            Stream.map(([serverConfig, canWrite]) =>
              describeTelemetryHost({ ...entry, writable: canWrite, serverConfig }),
            ),
          )
        : Stream.succeed(describeTelemetryHost({ ...entry, writable: false, serverConfig: null }));
    yield* environments.entries.pipe(
      Stream.map((entries) =>
        entries.map((entry): HostEntry => ({
          environmentId: entry.environmentId,
          label: entry.label,
          connected: entry.phase === "connected",
        })),
      ),
      Stream.changesWith(sameEntries),
      Stream.switchMap((entries): Stream.Stream<ReadonlyArray<TelemetryHost>> =>
        entries.length === 0 ? Stream.succeed([]) : Stream.zipLatestAll(...entries.map(hostOf)),
      ),
      Stream.runForEach((hosts) => Effect.sync(() => registry.set(hostsAtom, hosts))),
      Effect.forkScoped,
    );

    const stops = [
      fleet.start(),
      registry.subscribe(lockStateAtom, applyDeviceTier, { immediate: true }),
      fleet.subscribeLocalTier(() => registry.update(ceilingAtom, (tick) => tick + 1)),
    ];
    yield* Effect.addFinalizer(() => Effect.sync(() => stops.forEach((stop) => stop())));

    const stateAtom = Atom.make((get): TelemetryFleetState => {
      get(ceilingAtom);
      const local = get(localAtom);
      return {
        local: local === undefined ? null : fleet.localTier(),
        unreadable: local === null,
        unsavedReduction: fleet.hasUnsavedReduction(),
        lock: get(lockStateAtom) ?? null,
        hosts: get(hostsAtom),
      };
    });

    return TelemetryFleet.of({
      state: AtomRegistry.toStream(registry, stateAtom),
      deviceTier: AtomRegistry.toStream(registry, deviceTierAtom).pipe(Stream.changes),
      apply: Effect.fn("TelemetryFleet.apply")(
        (tier: TelemetryTier, selectedRaises: ReadonlySet<EnvironmentId>) =>
          Effect.promise(() => fleet.apply(tier, { selectedRaises })),
      ),
    });
  }),
);
