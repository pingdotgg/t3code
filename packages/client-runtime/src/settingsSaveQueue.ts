import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Equal from "effect/Equal";
import { msg } from "gt-i18n";

import {
  type EnvironmentWriteOutcome,
  type WrittenEnvironment,
  writeToEnvironments,
} from "./environmentMatrix.ts";
import { replanScopedWrite } from "./scopedSettings.ts";
import type { AtomCommandResult } from "./state/runtime.ts";

const OWN_ECHO_LIMIT = 8;

const UNSUPPORTED_SETTING = msg(
  "This environment does not support this setting. Update T3 Code on it.",
);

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
    return writeWasDropped(
      value,
      write.previous[key as keyof ServerSettings],
      saved[key as keyof ServerSettings],
    )
      ? [key]
      : [];
  });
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
    let sent: { patch: ServerSettingsPatch; previous: ServerSettings } | null = null;
    const result = await queue(
      environmentId,
      (settings) => {
        const patch = replanScopedWrite(targets, plan, write, settings);
        sent = settings && { patch, previous: settings };
        return patch;
      },
      (patch) => persist(environmentId, patch),
    );
    return result._tag === "Success" &&
      sent !== null &&
      droppedSettingKeys(sent, result.value).length > 0
      ? { refused: UNSUPPORTED_SETTING }
      : result;
  });
}

/**
 * Saves one patch to every target, planned from the newest settings of all of them together. For a
 * setting shown as one list over several environments: planning each from the others' rendered
 * copies would undo a save those copies do not show yet.
 */
export function saveUnifiedSettings(
  targets: ReadonlyArray<{
    readonly environment: WrittenEnvironment & {
      readonly serverConfig: { readonly settings: ServerSettings };
    };
  }>,
  plan: (settings: ReadonlyArray<ServerSettings>) => ServerSettingsPatch,
  queue: ReturnType<typeof createSettingsSaveQueue>,
  persist: (
    environmentId: EnvironmentId,
    patch: ServerSettingsPatch,
  ) => Promise<AtomCommandResult<ServerSettings, unknown>>,
): Promise<EnvironmentWriteOutcome<WrittenEnvironment>> {
  const newest = new Map<EnvironmentId, ServerSettings>();
  const { promise: allRead, resolve: markAllRead } = Promise.withResolvers<void>();
  // Every save joins all its queues in one step, so two saves never wait on each other.
  return writeToEnvironments(
    targets.map(({ environment }) => environment),
    async ({ environmentId, serverConfig }) => {
      let patch: ServerSettingsPatch = {};
      const result = await queue(
        environmentId,
        (settings) => {
          newest.set(environmentId, settings ?? serverConfig.settings);
          if (newest.size === targets.length) markAllRead();
          return {};
        },
        async () => {
          await allRead;
          patch = plan(targets.map(({ environment }) => newest.get(environment.environmentId)!));
          return persist(environmentId, patch);
        },
      );
      return result._tag === "Success" &&
        droppedSettingKeys({ patch, previous: newest.get(environmentId)! }, result.value).length > 0
        ? { refused: UNSUPPORTED_SETTING }
        : result;
    },
  );
}
