import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import { type M, msg } from "gt-i18n";

import {
  type EnvironmentWriteOutcome,
  type WrittenEnvironment,
  writeToEnvironments,
} from "./environmentMatrix.ts";
import { replanScopedWrite } from "./scopedSettings.ts";
import type { SettingTarget } from "./settingSwitch.ts";
import { atomCommandFailureMessage, isAtomCommandInterrupted } from "./state/runtime.ts";
import type { AtomCommandResult } from "./state/runtime.ts";

const OWN_ECHO_LIMIT = 8;

/**
 * How long a saved choice may still stand in for the settings. Its own update follows the reply at
 * once, but one can be skipped or merged with another client's newer change, which must show.
 */
export const SAVED_CHOICE_HOLD_MS = 5_000;

/** Runs `release` once the hold is over, unless the returned function or the registry ends it. */
export const holdSavedChoice = (registry: AtomRegistry.AtomRegistry, release: () => void) =>
  registry.mount(Atom.make(Effect.delay(Effect.sync(release), SAVED_CHOICE_HOLD_MS)));

/**
 * Some settings are saved whole, built from this client's copy, and that copy hears about a save
 * only when the server pushes it back. So saves to one environment run one at a time, each planned
 * as it starts from the newest settings this client holds: the previous save's response, unless an
 * independently changed copy has arrived.
 */
export function createSettingsSaveQueue(
  readSettings: (environmentId: EnvironmentId) => ServerSettings | null,
) {
  const queues = new Map<EnvironmentId, Promise<unknown>>();
  const responses = new Map<
    EnvironmentId,
    {
      readonly settings: ServerSettings;
      readonly copy: ServerSettings;
      readonly saved: readonly ServerSettings[];
    }
  >();
  return <Result extends { readonly _tag: string; readonly value?: ServerSettings }>(
    environmentId: EnvironmentId,
    /** Null settings are not loaded. */
    plan: (settings: ServerSettings | null) => ServerSettingsPatch,
    persist: (patch: ServerSettingsPatch) => Promise<Result>,
  ): Promise<Result> => {
    const save = (queues.get(environmentId) ?? Promise.resolve()).then(async () => {
      const copy = readSettings(environmentId);
      const response = responses.get(environmentId);
      // A copy equal to one of our earlier responses is a delayed echo, older than the latest.
      // Echoes arrive in order, so a seen echo and the responses before it cannot arrive again.
      const sinceEcho = (saved: readonly ServerSettings[], settings: ServerSettings) => {
        const index = saved.findIndex((entry) => Equal.equals(entry, settings));
        return index === -1 ? null : saved.slice(index + 1);
      };
      const echoed =
        copy === null || !response || response.copy === copy
          ? null
          : sinceEcho(response.saved, copy);
      const continues =
        copy !== null && response !== undefined && (response.copy === copy || echoed !== null);
      const settings = continues ? response.settings : copy;
      const result = await persist(plan(settings));
      const savedCopy = readSettings(environmentId);
      if (result._tag === "Success" && result.value !== undefined && savedCopy !== null) {
        // A changed copy may be a newer remote push or the delayed echo of our previous save.
        const history = [...(continues ? (echoed ?? response.saved) : []), result.value];
        const savedEcho = savedCopy === copy ? history : sinceEcho(history, savedCopy);
        if (savedEcho !== null || Equal.equals(savedCopy, settings)) {
          responses.set(environmentId, {
            settings: result.value,
            copy: savedCopy,
            saved: (savedEcho ?? history).slice(-OWN_ECHO_LIMIT),
          });
        } else {
          responses.delete(environmentId);
        }
      }
      return result;
    });
    queues.set(
      environmentId,
      save.catch(() => undefined),
    );
    return save;
  };
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function writeWasDropped(value: unknown, before: unknown, saved: unknown): boolean {
  if (value === null) return before != null && Equal.equals(saved, before);
  if (isPlainObject(value) && !Array.isArray(before) && !Array.isArray(saved)) {
    const field = (source: unknown, key: string) =>
      isPlainObject(source) ? source[key] : undefined;
    return Object.entries(value).some(([key, next]) =>
      writeWasDropped(next, field(before, key), field(saved, key)),
    );
  }
  const unchanged =
    typeof value === "string" && typeof before === "string"
      ? value.trim() === before
      : Equal.equals(value, before);
  return !unchanged && Equal.equals(saved, before);
}

/** Older servers silently drop unknown keys; report them so rows cannot stay mixed forever. */
export function droppedSettingKeys(
  write: { readonly patch: ServerSettingsPatch; readonly previous: ServerSettings },
  saved: ServerSettings | undefined,
) {
  if (saved === undefined) return [];
  return Object.entries(write.patch).flatMap(([key, value]) => {
    if (key === "backgroundActivity" && write.patch.backgroundActivity !== undefined) {
      // Servers normalize this object, so compare effective values rather than the raw patch.
      const before = resolveServerBackgroundActivitySettings(write.previous);
      const expected = resolveServerBackgroundActivitySettings(
        applyServerSettingsPatch(write.previous, {
          backgroundActivity: write.patch.backgroundActivity,
        }),
      );
      const after = resolveServerBackgroundActivitySettings(saved);
      const fields = Object.keys(before) as Array<keyof typeof before>;
      return fields.some(
        (field) =>
          !Equal.equals(expected[field], before[field]) &&
          Equal.equals(after[field], before[field]),
      )
        ? [key]
        : [];
    }
    const expected = applyServerSettingsPatch(write.previous, { [key]: value });
    if (!Object.hasOwn(expected, key)) {
      // An action such as a revoke is never stored under its own key, so compare what it changes.
      const before = applyServerSettingsPatch(write.previous, {});
      return (Object.keys(expected) as Array<keyof ServerSettings>).some(
        (field) =>
          !Equal.equals(expected[field], before[field]) &&
          Equal.equals(saved[field], before[field]),
      )
        ? [key]
        : [];
    }
    return writeWasDropped(
      value,
      write.previous[key as keyof ServerSettings],
      saved[key as keyof ServerSettings],
    )
      ? [key]
      : [];
  });
}

const MODEL_KEYS = [
  "defaultModelSelection",
  "fallbackModelSelection",
  "textGenerationModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
] as const;

interface ModelWrite {
  readonly environmentId: EnvironmentId;
  readonly apply: (settings: ServerSettings) => ServerSettings;
  readonly saved?: ServerSettings;
}

/** A mobile picker closes on selection. Its row and the next picker share the queued picks. */
export const pendingModelWritesAtom = Atom.make<readonly ModelWrite[]>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("settings:pending-model-writes"),
);

export function withPendingModelWrites<T extends SettingTarget>(
  targets: readonly T[],
  writes: readonly ModelWrite[],
): readonly T[] {
  if (writes.length === 0) return targets;
  return targets.map((target) => {
    const { environmentId, serverConfig } = target.environment;
    let settings = serverConfig.settings;
    for (const write of writes) {
      if (write.environmentId === environmentId) settings = write.apply(settings);
    }
    return settings === serverConfig.settings
      ? target
      : { ...target, settings: resolveProjectSettings(settings, target.projectId).settings };
  });
}

function previewModelWrite(
  registry: AtomRegistry.AtomRegistry,
  settingsAtom: Atom.Atom<ServerSettings | null>,
  write: { readonly environmentId: EnvironmentId; readonly patch: ServerSettingsPatch },
  plan: (settings: ServerSettings) => ServerSettingsPatch,
) {
  const { environmentId, patch } = write;
  const keys = MODEL_KEYS.filter((key) => Object.hasOwn(patch, key));
  const projects = Object.entries(patch.projectSettingsOverrides ?? {}).flatMap(([id, overrides]) =>
    overrides
      ? MODEL_KEYS.filter((key) => Object.hasOwn(overrides, key)).map((key) => ({ id, key }))
      : [],
  );
  if (keys.length === 0 && projects.length === 0) return;
  // A star update on the same connection says nothing about a pending model change.
  const models = (settings: ServerSettings) => [
    ...keys.map((key) => settings[key]),
    ...projects.map(
      ({ id, key }) => resolveProjectSettings(settings, id as ProjectId).settings[key],
    ),
  ];
  const entry: ModelWrite = {
    environmentId,
    apply: (settings) => applyServerSettingsPatch(settings, plan(settings)),
  };
  registry.update(pendingModelWritesAtom, (writes) => [...writes, entry]);
  return (saved?: ServerSettings) => {
    const remove = () =>
      registry.update(pendingModelWritesAtom, (writes) =>
        writes.filter((item) => item.apply !== entry.apply),
      );
    if (!saved) return remove();
    const selections = Atom.make((get) => {
      const current = get(settingsAtom);
      return current && models(current);
    }).pipe(Atom.withEquality(Equal.equals));
    const copy = registry.get(selections);
    if (!copy) return remove();
    // Two quick picks can bring us back to the original model before either
    // config update arrives. Remember earlier replies even after their views clear.
    const earlier = registry
      .get(pendingModelWritesAtom)
      .flatMap((item) =>
        item.environmentId === environmentId && item.saved ? [models(item.saved)] : [],
      );
    if (
      Equal.equals(models(saved), copy) &&
      earlier.every((previous) => Equal.equals(previous, copy))
    ) {
      return remove();
    }
    registry.update(pendingModelWritesAtom, (writes) =>
      writes.map((item) => (item === entry ? { ...entry, saved } : item)),
    );
    const stop = registry.subscribe(selections, (current) => {
      const index = earlier.findIndex((previous) => Equal.equals(previous, current));
      if (index >= 0) {
        earlier.splice(0, index + 1);
        return;
      }
      clear();
    });
    const stopHold = holdSavedChoice(registry, clear);
    function clear() {
      stopHold();
      stop();
      remove();
    }
  };
}

const UNSUPPORTED_SETTING = msg(
  "This environment does not support this setting. Update T3 Code on it.",
);

/** Saves run independently, but a second alert must not replace one still on screen. */
export function createSettingsSaveReporter(show: (message: string, m: M) => Promise<unknown>) {
  let pending: Promise<unknown> = Promise.resolve();
  return (
    write: Readonly<{ label: string; previous: ServerSettings; patch: ServerSettingsPatch }>,
    result: AtomCommandResult<ServerSettings, unknown>,
    m: M,
  ) => {
    if (isAtomCommandInterrupted(result)) return;
    if (result._tag === "Success" && droppedSettingKeys(write, result.value).length === 0) return;
    const error =
      result._tag === "Failure" ? atomCommandFailureMessage(result, m) : m(UNSUPPORTED_SETTING);
    const message = m(msg`${{ environment: write.label }}: ${{ error }}`);
    const present = () => show(message, m);
    pending = pending.then(present, present);
  };
}

/** Saves what `plan` makes of the targets, planned again from the newest settings when its turn comes. */
export function saveScopedWrites<
  Target extends {
    readonly environment: WrittenEnvironment & {
      readonly serverConfig: { readonly settings: ServerSettings };
    };
  },
>(
  targets: readonly Target[],
  plan: (targets: readonly Target[]) => ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly patch: ServerSettingsPatch;
  }>,
  queue: ReturnType<typeof createSettingsSaveQueue>,
  registry: AtomRegistry.AtomRegistry,
  settingsAtom: (id: EnvironmentId) => Atom.Atom<ServerSettings | null>,
  persist: (
    environmentId: EnvironmentId,
    patch: ServerSettingsPatch,
  ) => Promise<AtomCommandResult<ServerSettings, unknown>>,
): Promise<EnvironmentWriteOutcome<WrittenEnvironment>> {
  const environments = plan(targets).map((write) => ({
    environmentId: write.environmentId,
    label:
      targets.find(({ environment }) => environment.environmentId === write.environmentId)
        ?.environment.label ?? write.environmentId,
    write,
  }));
  return writeToEnvironments(environments, async ({ environmentId, write }) => {
    const replan = (settings: ServerSettings | null) =>
      replanScopedWrite(targets, plan, write, settings);
    const settle = previewModelWrite(registry, settingsAtom(environmentId), write, replan);
    let sent: { patch: ServerSettingsPatch; previous: ServerSettings } | null = null;
    const result = await queue(
      environmentId,
      (settings) => {
        const patch = replan(settings);
        sent = settings && { patch, previous: settings };
        return patch;
      },
      (patch) => persist(environmentId, patch),
    );
    const refused =
      result._tag === "Success" &&
      sent !== null &&
      droppedSettingKeys(sent, result.value).length > 0;
    settle?.(result._tag === "Success" && !refused ? result.value : undefined);
    return refused ? { refused: UNSUPPORTED_SETTING } : result;
  });
}
