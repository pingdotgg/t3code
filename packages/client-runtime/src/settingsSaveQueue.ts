import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Equal from "effect/Equal";
import { type M, msg } from "gt-i18n";

import {
  type EnvironmentWriteOutcome,
  type WrittenEnvironment,
  writeToEnvironments,
} from "./environmentMatrix.ts";
import { replanScopedWrite } from "./scopedSettings.ts";
import { atomCommandFailureMessage, isAtomCommandInterrupted } from "./state/runtime.ts";
import type { AtomCommandResult } from "./state/runtime.ts";

const OWN_ECHO_LIMIT = 8;

/** This client's latest save, until the server has pushed it back. */
interface PendingEcho {
  readonly settings: ServerSettings;
  /** The last settings pushed to this client. */
  readonly copy: ServerSettings | null;
  /** Responses not pushed back yet, oldest first. */
  readonly saved: readonly ServerSettings[];
  /** `copy` is none of our saves, so another client changed the settings. */
  readonly changedElsewhere: boolean;
}

/** Echoes arrive in order, so one also settles the responses before it. The last one settles all. */
function receivePush(pending: PendingEcho, copy: ServerSettings): PendingEcho | undefined {
  if (pending.copy === copy) return pending;
  const index = pending.saved.findIndex((entry) => Equal.equals(entry, copy));
  if (index === -1) return { ...pending, copy, changedElsewhere: true };
  const saved = pending.saved.slice(index + 1);
  return saved.length === 0 ? undefined : { ...pending, copy, saved, changedElsewhere: false };
}

/**
 * Some settings are saved whole, built from this client's copy, and that copy hears about a save
 * only when the server pushes it back. So saves to one environment run one at a time, each planned
 * as it starts from the newest settings this client holds: the previous save's response until its
 * echo arrives, unless an independently changed copy has arrived.
 */
export function createSettingsSaveQueue(
  readSettings: (environmentId: EnvironmentId) => ServerSettings | null,
  /**
   * Hears every push while an echo is outstanding. Looking only when a save starts would take a
   * value another client restored after our echoes for one of them. Needs each push on its own,
   * before any grouping for display.
   */
  subscribe: (
    environmentId: EnvironmentId,
    onPush: (settings: ServerSettings | null) => void,
  ) => () => void,
) {
  const queues = new Map<EnvironmentId, Promise<unknown>>();
  const pendingEchoes = new Map<EnvironmentId, PendingEcho>();
  const subscriptions = new Map<EnvironmentId, () => void>();
  /** Pushes that arrived during the running save, which may include its own echo. */
  const pushesWhileSaving = new Map<EnvironmentId, ServerSettings[]>();

  const release = (environmentId: EnvironmentId) => {
    if (pendingEchoes.has(environmentId) || pushesWhileSaving.has(environmentId)) return;
    subscriptions.get(environmentId)?.();
    subscriptions.delete(environmentId);
  };
  const setPending = (environmentId: EnvironmentId, pending: PendingEcho | undefined) => {
    if (pending) pendingEchoes.set(environmentId, pending);
    else pendingEchoes.delete(environmentId);
  };
  const receive = (environmentId: EnvironmentId, settings: ServerSettings | null) => {
    if (settings === null) return;
    const pushes = pushesWhileSaving.get(environmentId);
    if (pushes) {
      pushes.push(settings);
      return;
    }
    const pending = pendingEchoes.get(environmentId);
    if (pending) setPending(environmentId, receivePush(pending, settings));
    release(environmentId);
  };

  return <Result extends { readonly _tag: string; readonly value?: ServerSettings }>(
    environmentId: EnvironmentId,
    /** Null settings are not loaded. */
    plan: (settings: ServerSettings | null) => ServerSettingsPatch,
    persist: (patch: ServerSettingsPatch) => Promise<Result>,
  ): Promise<Result> => {
    const save = (queues.get(environmentId) ?? Promise.resolve()).then(async () => {
      const copy = readSettings(environmentId);
      receive(environmentId, copy);
      const pending = pendingEchoes.get(environmentId);
      const continued = copy === null || pending?.changedElsewhere ? undefined : pending;
      const settings = continued?.settings ?? copy;
      const pushes: ServerSettings[] = [];
      pushesWhileSaving.set(environmentId, pushes);
      if (!subscriptions.has(environmentId)) {
        subscriptions.set(
          environmentId,
          subscribe(environmentId, (pushed) => receive(environmentId, pushed)),
        );
      }
      try {
        const result = await persist(plan(settings));
        const savedCopy = readSettings(environmentId);
        receive(environmentId, savedCopy);
        if (result._tag === "Success" && result.value !== undefined && savedCopy !== null) {
          // A save that changed nothing has no echo to wait for; keep any earlier one pending.
          const unchanged = Equal.equals(result.value, settings);
          setPending(
            environmentId,
            unchanged
              ? continued
              : {
                  settings: result.value,
                  copy,
                  saved: [...(continued?.saved ?? []), result.value].slice(-OWN_ECHO_LIMIT),
                  changedElsewhere: false,
                },
          );
        }
        return result;
      } finally {
        pushesWhileSaving.delete(environmentId);
        let next = pendingEchoes.get(environmentId);
        for (const push of pushes) {
          if (next === undefined) break;
          const received = receivePush(next, push);
          // What this save was planned from, sent again, is no change.
          next =
            received?.changedElsewhere && Equal.equals(push, settings)
              ? { ...next, copy: push }
              : received;
        }
        setPending(environmentId, next);
        release(environmentId);
      }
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
