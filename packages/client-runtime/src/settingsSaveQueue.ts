import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Equal from "effect/Equal";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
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

// Servers redact stored secrets as the same marker, so an unchanged marker cannot prove a drop.
const REDACTED_SETTING_SECRET = "\u2022\u2022\u2022\u2022\u2022\u2022";

function writeWasDropped(value: unknown, before: unknown, saved: unknown): boolean {
  if (value === null) return before != null && Equal.equals(saved, before);
  if (isPlainObject(value) && !Array.isArray(before) && !Array.isArray(saved)) {
    const field = (source: unknown, key: string) =>
      isPlainObject(source) ? source[key] : undefined;
    return Object.entries(value).some(([key, next]) =>
      writeWasDropped(next, field(before, key), field(saved, key)),
    );
  }
  if (before === REDACTED_SETTING_SECRET && saved === REDACTED_SETTING_SECRET) return false;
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

const MODEL_SETTINGS = [
  "defaultModelSelection",
  "fallbackModelSelection",
  "textGenerationModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
] as const;

interface PendingModelWrite {
  readonly environmentId: EnvironmentId;
  readonly apply: (settings: ServerSettings) => ServerSettings;
}

/**
 * Model picks on their way to an environment. A mobile picker closes on a pick, so its row and
 * the picker opened next read the pick here until the environment's settings report it.
 */
export const pendingModelWritesAtom = Atom.make<ReadonlyArray<PendingModelWrite>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("settings:pending-model-writes"),
);

/** `targets` as they will be once `writes` are saved. */
export function withPendingModelWrites<Target extends SettingTarget>(
  targets: ReadonlyArray<Target>,
  writes: ReadonlyArray<PendingModelWrite>,
): ReadonlyArray<Target> {
  if (writes.length === 0) return targets;
  return targets.map((target) => {
    const saved = target.environment.serverConfig.settings;
    const settings = writes.reduce(
      (applied, write) =>
        write.environmentId === target.environment.environmentId ? write.apply(applied) : applied,
      saved,
    );
    return settings === saved
      ? target
      : { ...target, ...resolveProjectSettings(settings, target.projectId) };
  });
}

/** Shows a model pick while it saves. Call the result with whether the environment took it. */
function showPendingModelWrite(
  registry: AtomRegistry.AtomRegistry,
  settingsAtom: Atom.Atom<ServerSettings | null>,
  write: { readonly environmentId: EnvironmentId; readonly patch: ServerSettingsPatch },
  plan: (settings: ServerSettings) => ServerSettingsPatch,
) {
  const picksModel = [
    write.patch,
    ...Object.values(write.patch.projectSettingsOverrides ?? {}),
  ].some((changes) => changes && MODEL_SETTINGS.some((key) => Object.hasOwn(changes, key)));
  if (!picksModel) return null;
  const pending: PendingModelWrite = {
    environmentId: write.environmentId,
    apply: (settings) => applyServerSettingsPatch(settings, plan(settings)),
  };
  registry.update(pendingModelWritesAtom, (writes) => [...writes, pending]);
  const release = () =>
    registry.update(pendingModelWritesAtom, (writes) => writes.filter((item) => item !== pending));
  return (saved: boolean) => {
    if (!saved) return release();
    // The reply comes before the settings that hold the pick: keep it until they change.
    const stop = registry.subscribe(settingsAtom, () => {
      stop();
      release();
    });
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
  settingsAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerSettings | null>,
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
    const settle = showPendingModelWrite(registry, settingsAtom(environmentId), write, replan);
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
    settle?.(result._tag === "Success" && !refused);
    return refused ? { refused: UNSUPPORTED_SETTING } : result;
  });
}
