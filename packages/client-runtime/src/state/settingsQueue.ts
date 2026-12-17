import {
  ServerSettingsPatch,
  type EnvironmentId,
  type ServerConfig,
  type ServerSettings,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentRpcInput } from "../rpc/client.ts";
import type { WS_METHODS } from "@t3tools/contracts";
import { runAtomCommand, type AtomCommand, type AtomCommandResult } from "./runtime.ts";

type Input = EnvironmentRpcInput<typeof WS_METHODS.serverUpdateSettings>;
type Target = { readonly environmentId: EnvironmentId; readonly input: Input };
const QueueSchema = Schema.fromJsonString(Schema.Array(ServerSettingsPatch));
const decodeQueue = Schema.decodeUnknownSync(QueueSchema);
const encodeQueue = Schema.encodeSync(QueueSchema);
const isSettingsPatch = Schema.is(ServerSettingsPatch);

export interface SettingsQueueStorage {
  readonly read: (environmentId: EnvironmentId) => string | null;
  readonly write: (environmentId: EnvironmentId, value: string) => void;
}

interface PendingSettings {
  readonly patch: ServerSettingsPatch;
  readonly saved?: ServerSettings;
  readonly settledOver?: ServerSettings;
}

export class SettingsQueueError extends Schema.TaggedError<SettingsQueueError>()(
  "SettingsQueueError",
  {
    message: Schema.String,
  },
) {}

function patchWasDropped(before: unknown, patch: unknown, saved: unknown): boolean {
  const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  if (isObject(patch) && isObject(before) && isObject(saved)) {
    return Object.entries(patch).some(([key, value]) =>
      patchWasDropped(before[key], value, saved[key]),
    );
  }
  const unchanged =
    typeof before === "string" && typeof patch === "string"
      ? before === patch.trim()
      : Equal.equals(before, patch);
  return !unchanged && Equal.equals(before, saved);
}

export function createSettingsQueue<E>(options: {
  readonly command: AtomCommand<Target, ServerSettings, E>;
  readonly configValueAtom: (environmentId: EnvironmentId | null) => Atom.Atom<ServerConfig | null>;
  readonly readyAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  readonly storage: SettingsQueueStorage;
  readonly onFailure: (error: unknown) => void;
}) {
  type Result = AtomCommandResult<ServerSettings, E | SettingsQueueError>;
  const closed = new WeakSet<AtomRegistry.AtomRegistry>();
  const lifetimeAtom = Atom.make((get) => {
    get.addFinalizer(() => closed.add(get.registry));
  }).pipe(Atom.keepAlive);
  const pendingAtom = Atom.family((environmentId: EnvironmentId) => {
    let restored: readonly PendingSettings[] = [];
    try {
      const stored = options.storage.read(environmentId);
      if (stored) restored = decodeQueue(stored).map((patch) => ({ patch }));
    } catch (error) {
      options.onFailure(error);
    }
    return Atom.make(restored).pipe(Atom.keepAlive);
  });
  const running = new WeakMap<AtomRegistry.AtomRegistry, Map<EnvironmentId, Promise<void>>>();
  const replies = new WeakMap<PendingSettings, (result: Result) => void>();
  const interrupted = new WeakSet<PendingSettings>();
  const save = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    pending: readonly PendingSettings[],
  ) => {
    options.storage.write(
      environmentId,
      encodeQueue(pending.filter((entry) => entry.saved === undefined).map((entry) => entry.patch)),
    );
    registry.set(pendingAtom(environmentId), pending);
  };
  const acceptOffline = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) => {
    let settings = registry.get(options.configValueAtom(environmentId))?.settings;
    if (!settings) return;
    for (const entry of registry.get(pendingAtom(environmentId))) {
      interrupted.add(entry);
      settings = applyServerSettingsPatch(settings, entry.patch);
      const reply = replies.get(entry);
      replies.delete(entry);
      reply?.(AsyncResult.success(settings));
    }
  };
  const flush = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) => {
    if (closed.has(registry) || !registry.get(options.readyAtom(environmentId))) return;
    let lanes = running.get(registry);
    if (!lanes) {
      lanes = new Map();
      running.set(registry, lanes);
    }
    if (lanes.has(environmentId)) return;
    const work = async () => {
      while (registry.get(options.readyAtom(environmentId))) {
        const entry = registry.get(pendingAtom(environmentId)).find((entry) => !entry.saved);
        if (!entry) return;
        const before = registry.get(options.configValueAtom(environmentId))?.settings;
        interrupted.delete(entry);
        let result: Result = await runAtomCommand(registry, options.command, {
          environmentId,
          input: { patch: entry.patch },
        });
        if (closed.has(registry)) return;
        if (
          result._tag === "Failure" &&
          (interrupted.has(entry) || !registry.get(options.readyAtom(environmentId)))
        ) {
          acceptOffline(registry, environmentId);
          return;
        }
        if (
          result._tag === "Success" &&
          before &&
          patchWasDropped(before, entry.patch, result.value)
        ) {
          result = AsyncResult.failure(
            Cause.fail(
              new SettingsQueueError({
                message: "This environment does not support this setting. Update T3 Code on it.",
              }),
            ),
          );
        }
        const pending = registry.get(pendingAtom(environmentId));
        const settledOver = registry.get(options.configValueAtom(environmentId))?.settings;
        save(
          registry,
          environmentId,
          result._tag === "Success"
            ? pending.map((item) =>
                item === entry
                  ? { ...entry, saved: result.value, ...(settledOver ? { settledOver } : {}) }
                  : item,
              )
            : pending.filter((item) => item !== entry),
        );
        const reply = replies.get(entry);
        replies.delete(entry);
        if (reply) reply(result);
        else if (result._tag === "Failure") options.onFailure(result);
      }
    };
    // Defer until the lane is registered, including when the queue is empty.
    let failed = false;
    const lane = Promise.resolve()
      .then(work)
      .catch((error: unknown) => {
        failed = true;
        if (closed.has(registry)) return;
        const result: Result = AsyncResult.failure(
          Cause.fail(new SettingsQueueError({ message: "Could not sync queued settings." })),
        );
        for (const entry of registry.get(pendingAtom(environmentId))) {
          const reply = replies.get(entry);
          replies.delete(entry);
          reply?.(result);
        }
        options.onFailure(error);
      })
      .finally(() => {
        lanes.delete(environmentId);
        if (
          !failed &&
          !closed.has(registry) &&
          registry.get(options.readyAtom(environmentId)) &&
          registry.get(pendingAtom(environmentId)).some((entry) => !entry.saved)
        ) {
          flush(registry, environmentId);
        }
      });
    lanes.set(environmentId, lane);
  };
  const configValueAtom = Atom.family((environmentId: EnvironmentId | null) =>
    Atom.make((get) => {
      get(lifetimeAtom);
      const config = get(options.configValueAtom(environmentId));
      if (environmentId === null) return config;
      const pending = get(pendingAtom(environmentId));
      if (get(options.readyAtom(environmentId))) {
        queueMicrotask(() => flush(get.registry, environmentId));
      } else {
        queueMicrotask(() => {
          if (!closed.has(get.registry)) acceptOffline(get.registry, environmentId);
        });
      }
      if (config === null || pending.length === 0) return config;
      const acknowledged = pending.findLastIndex(
        (entry) =>
          entry.saved !== undefined &&
          (Equal.equals(entry.saved, config.settings) || entry.settledOver !== config.settings),
      );
      if (acknowledged >= 0) {
        queueMicrotask(() => {
          if (closed.has(get.registry)) return;
          const accepted = new Set(pending.slice(0, acknowledged + 1));
          get.registry.update(pendingAtom(environmentId), (current) =>
            current.filter((entry) => !accepted.has(entry)),
          );
        });
      }
      const settings = pending
        .slice(acknowledged + 1)
        .reduce(
          (settings, entry) => applyServerSettingsPatch(settings, entry.patch),
          config.settings,
        );
      return settings === config.settings ? config : { ...config, settings };
    }).pipe(
      Atom.setLazy(false),
      Atom.withLabel(`environment-data:server:queued-settings:${environmentId}`),
    ),
  );
  const command = {
    ...options.command,
    run: (registry: AtomRegistry.AtomRegistry, target: Target) => Effect.suspend(() => {
      // Provider creation/removal is an action with its own validation, rather than a settings patch.
      if (
        target.input.providerInstanceMutation !== undefined ||
        !isSettingsPatch(target.input.patch)
      ) {
        return options.command.run(registry, target);
      }
      const config = registry.get(configValueAtom(target.environmentId));
      if (config === null) return options.command.run(registry, target);
      const entry: PendingSettings = { patch: target.input.patch };
      const online = registry.get(options.readyAtom(target.environmentId));
      const reply = online
        ? new Promise<Result>((resolve) => replies.set(entry, resolve))
        : undefined;
      save(registry, target.environmentId, [
        ...registry.get(pendingAtom(target.environmentId)),
        entry,
      ]);
      flush(registry, target.environmentId);
      return reply === undefined ? Effect.succeed(applyServerSettingsPatch(config.settings, entry.patch)) : Effect.promise(() => reply).pipe(Effect.flatMap((result) => result._tag === "Success" ? Effect.succeed(result.value) : Effect.failCause(result.cause)));
    }),
  };
  const queuedCountAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) => get(pendingAtom(environmentId)).filter((entry) => entry.saved === undefined).length,
    ),
  );
  return { configValueAtom, command, queuedCountAtom };
}
