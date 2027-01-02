import { type AuthEnvironmentScope, EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  globalIdleCompaction,
  idleCompactionPatch,
  requiredScopesForServerSettingsPatch,
  ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type M, mSource, msg } from "gt-i18n";

import { environmentWriteFailure } from "../environmentMatrix.ts";
import { errorDisplayMessage } from "../errors/translatable.ts";
import {
  type AtomCommand,
  type AtomCommandResult,
  createAtomCommandScheduler,
  isAtomCommandInterrupted,
  mapAtomCommandResult,
  runAtomCommand,
} from "./runtime.ts";
import {
  planEnvironmentPatches,
  type ScopedServerWrite,
  type ScopedSettingsEnvironment,
  type ScopedSettingsPlan,
} from "./scopedServerSettings.ts";

const SERVER_KEYS = new Set<string>(Object.keys(ServerSettings.fields));

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type ScopedSettingsPlanner = (
  environments: readonly ScopedSettingsEnvironment[],
) => ScopedSettingsPlan;

/**
 * A server save shown before its environment pushes the new settings back. It applies while in
 * flight, and after success only while that environment still reports one of `settledOver`.
 */
interface PendingScopedWrite {
  readonly save: object;
  readonly environmentId: EnvironmentId;
  readonly patch: ServerSettingsPatch;
  /** Until the save is sent, its patch is planned again over the saves queued before it. */
  readonly plan?: ScopedSettingsPlanner | undefined;
  /** The settings held when it was saved, then the replies to earlier saves not yet reported. */
  readonly settledOver?: readonly ServerSettings[];
}

export const pendingScopedWritesAtom = Atom.make<readonly PendingScopedWrite[]>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("settings:pending-scoped-writes"),
);

const pendingWriteApplies = (write: PendingScopedWrite, settings: ServerSettings | undefined) =>
  settings !== undefined &&
  (write.settledOver === undefined ||
    write.settledOver.some((over, index) =>
      index === 0 ? over === settings : Equal.equals(over, settings),
    ));

/** Settles one environment's write: a failure or an already-pushed result drops it. */
function settlePendingScopedWrites(
  writes: readonly PendingScopedWrite[],
  target: Pick<PendingScopedWrite, "save" | "environmentId">,
  readSettings: (environmentId: EnvironmentId) => ServerSettings | undefined,
  saved?: ServerSettings,
  unreported: readonly ServerSettings[] = [],
): readonly PendingScopedWrite[] {
  return writes.flatMap((write) => {
    const current = readSettings(write.environmentId);
    if (write.save !== target.save || write.environmentId !== target.environmentId) {
      return pendingWriteApplies(write, current) ? [write] : [];
    }
    if (saved === undefined || current === undefined || Equal.equals(current, saved)) return [];
    return [{ ...write, settledOver: [current, ...unreported] }];
  });
}

/** `environments` with the saves still on their way, for what a page shows. */
export function applyPendingScopedWrites<T extends ScopedSettingsEnvironment>(
  environments: readonly T[],
  writes: readonly PendingScopedWrite[],
): readonly T[] {
  if (writes.length === 0) return environments;
  return environments.map((environment) => {
    const config = environment.serverConfig;
    if (config === null) return environment;
    const settings = writes.reduce((current, write) => {
      if (
        write.environmentId !== environment.environmentId ||
        !pendingWriteApplies(write, config.settings)
      ) {
        return current;
      }
      const replanned = write.plan?.([
        { ...environment, serverConfig: { ...config, settings: current } },
      ]);
      const next = replanned?.serverWrites[0];
      if (next === undefined && replanned?.leftOut[0] !== undefined) return current;
      return applyServerSettingsPatch(current, next?.patch ?? write.patch);
    }, config.settings);
    if (settings === config.settings) return environment;
    // Legacy servers read `compactIdleThreads`, so project the mode back onto it.
    const { idleCompaction: _mode, ...legacy } = settings;
    const projected =
      config.settings.idleCompaction === undefined
        ? { ...legacy, ...idleCompactionPatch(config.settings, globalIdleCompaction(settings)) }
        : settings;
    return { ...environment, serverConfig: { ...config, settings: projected } };
  });
}

/** Clients get a stored secret as dots, a masked part of a URL, or a flag next to an empty value. */
const holdsRedactedSecret = (saved: unknown): boolean =>
  typeof saved === "string"
    ? /•••|redacted/i.test(saved)
    : typeof saved === "object" &&
      saved !== null &&
      ((saved as { readonly valueRedacted?: unknown }).valueRedacted === true ||
        Object.values(saved).some(holdsRedactedSecret));

/** Servers trim text and leave out empty fields, so neither makes two values differ. */
function comparable(value: unknown): unknown {
  if (value === null || value === "") return undefined;
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) return value.map(comparable);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, entry]) => {
      const next = comparable(entry);
      return next === undefined ? [] : [[key, next]];
    }),
  );
}

const same = (left: unknown, right: unknown) => Equal.equals(comparable(left), comparable(right));

/** Whether any part of a value that was to change from `before` to `expected` was left as it was. */
function writeWasDropped(expected: unknown, before: unknown, saved: unknown): boolean {
  if (same(expected, before)) return false;
  // A replaced secret comes back as the same marker as the one before it.
  const redacted = isPlainObject(saved) ? saved.valueRedacted === true : holdsRedactedSecret(saved);
  if (redacted && comparable(expected) !== undefined) return false;
  if (isPlainObject(expected) && !Array.isArray(before) && !Array.isArray(saved)) {
    const field = (source: unknown, key: string) =>
      isPlainObject(source) ? source[key] : undefined;
    return [
      ...new Set([...Object.keys(expected), ...Object.keys(isPlainObject(before) ? before : {})]),
    ].some((key) => writeWasDropped(expected[key], field(before, key), field(saved, key)));
  }
  return same(saved, before);
}

/** Older servers silently drop unknown keys; report them so rows cannot stay mixed forever. */
function droppedSettingKeys(write: ScopedServerWrite, saved: ServerSettings | undefined) {
  if (saved === undefined) return [];
  // A patch can be worded as a request, such as an edit, so compare what it should result in.
  const expected = applyServerSettingsPatch(write.previous, write.patch);
  return Object.entries(write.patch).flatMap(([key, value]) => {
    if (!SERVER_KEYS.has(key)) {
      // A request such as a revoke is never stored under its own key, so compare what it changes.
      const before = applyServerSettingsPatch(write.previous, {});
      const wanted = applyServerSettingsPatch(write.previous, { [key]: value });
      return (Object.keys(wanted) as Array<keyof ServerSettings>).some((field) =>
        writeWasDropped(wanted[field], before[field], saved[field]),
      )
        ? [key]
        : [];
    }
    if (key === "backgroundActivity" && write.patch.backgroundActivity !== undefined) {
      // Servers normalize this object, so compare effective values rather than the raw patch.
      const before = resolveServerBackgroundActivitySettings(write.previous);
      const wanted = resolveServerBackgroundActivitySettings(expected);
      const after = resolveServerBackgroundActivitySettings(saved);
      const fields = Object.keys(before) as Array<keyof typeof before>;
      return fields.some(
        (field) =>
          !Equal.equals(wanted[field], before[field]) && Equal.equals(after[field], before[field]),
      )
        ? [key]
        : [];
    }
    return writeWasDropped(
      expected[key as keyof ServerSettings],
      write.previous[key as keyof ServerSettings],
      saved[key as keyof ServerSettings],
    )
      ? [key]
      : [];
  });
}

/**
 * How long a saved value stands in for a report that hasn't come. An environment can skip straight
 * to a newer value, which looks the same as an old report, so its word counts after this.
 */
export const REPORT_WAIT = "5 seconds";

const OWN_ECHO_LIMIT = 8;

interface SentWrite {
  readonly write: ScopedServerWrite;
  readonly result: AtomCommandResult<ServerSettings, unknown>;
}

/**
 * Create one per app: it holds the queue, so a save stays in order after its page closes. Project
 * overrides are whole entries built from this client's copy, which trails its own saves. So saves
 * to one environment run one at a time, each planned as it starts from the newest settings held.
 */
export function createScopedSettingsWriter(options: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly updateSettings: AtomCommand<
    {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly patch: ServerSettingsPatch };
    },
    ServerSettings,
    unknown
  >;
  /** The settings pages show, by identity: a pending value ends when this object changes. */
  readonly readSettings: (environmentId: EnvironmentId) => ServerSettings | null;
  /** Whether the host answered without this scope. Until it answers, the command waits for it. */
  readonly deniesScope: (environmentId: EnvironmentId, scope: AuthEnvironmentScope) => boolean;
  /** Whether a host is as new as this app. Omit it where the app's versions don't match the host's. */
  readonly isServerCurrent?: (serverVersion: string) => boolean;
}) {
  const { registry, readSettings } = options;
  const scheduler = createAtomCommandScheduler();
  const responses = new Map<
    EnvironmentId,
    {
      readonly settings: ServerSettings;
      readonly copy: ServerSettings;
      readonly saved: readonly ServerSettings[];
    }
  >();

  const updatePending = (
    update: (writes: readonly PendingScopedWrite[]) => readonly PendingScopedWrite[],
  ) => registry.update(pendingScopedWritesAtom, update);

  const persist = (
    save: object,
    { environmentId, patch }: ScopedServerWrite,
    m: M,
  ): Promise<SentWrite["result"]> => {
    updatePending((writes) =>
      writes.map((write) =>
        write.save === save && write.environmentId === environmentId
          ? { ...write, patch, plan: undefined }
          : write,
      ),
    );
    const missing = requiredScopesForServerSettingsPatch(patch).find((scope) =>
      options.deniesScope(environmentId, scope),
    );
    return missing === undefined
      ? runAtomCommand(
          registry,
          options.updateSettings,
          { environmentId, input: { patch } },
          // A failure's cause can hold a secret that was typed, so it's shown and not logged.
          { reportFailure: false, reportDefect: false },
        )
      : Promise.resolve(
          AsyncResult.failure(
            Cause.fail(
              new EnvironmentAuthorizationError({
                requiredScope: missing,
                message: m(msg("This connection lacks permission to change these settings.")),
              }),
            ),
          ),
        );
  };

  const send = async (
    save: object,
    planned: ScopedServerWrite,
    environments: readonly ScopedSettingsEnvironment[],
    plan: ScopedSettingsPlanner,
    m: M,
  ): Promise<SentWrite> => {
    const { environmentId } = planned;
    const copy = readSettings(environmentId);
    const response = responses.get(environmentId);
    // A copy equal to one of our earlier responses is a delayed echo, older than the latest.
    // Echoes arrive in order, so a seen echo and the responses before it cannot arrive again.
    const sinceEcho = (saved: readonly ServerSettings[], settings: ServerSettings) => {
      const index = saved.findIndex((entry) => Equal.equals(entry, settings));
      return index === -1 ? null : saved.slice(index + 1);
    };
    const echoed =
      copy === null || !response || response.copy === copy ? null : sinceEcho(response.saved, copy);
    const continues =
      copy !== null && response !== undefined && (response.copy === copy || echoed !== null);
    const settings = continues ? response.settings : copy;
    let write = planned;
    let result: SentWrite["result"];
    try {
      // Planned alone: what another environment lost since cannot hold back this one's save.
      const replanned =
        settings === null
          ? null
          : plan(
              withSettings(
                environments.filter((entry) => entry.environmentId === environmentId),
                environmentId,
                settings,
              ),
            );
      const next = replanned?.serverWrites[0];
      const refused = next === undefined ? replanned?.leftOut[0] : undefined;
      if (refused !== undefined) throw new Error(refused.reason);
      write = next ?? planned;
      result = await persist(save, write, m);
    } catch (error) {
      // A change can refuse the newer settings; the value it showed must not stay on the page.
      result = AsyncResult.failure(Cause.fail(error));
    }
    const savedCopy = readSettings(environmentId);
    if (result._tag === "Success" && savedCopy !== null) {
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
    updatePending((writes) =>
      settlePendingScopedWrites(
        writes,
        { save, environmentId },
        (id) => readSettings(id) ?? undefined,
        result._tag === "Success" ? result.value : undefined,
        responses.get(environmentId)?.saved.slice(0, -1),
      ),
    );
    const settled = (pending: PendingScopedWrite) =>
      pending.save === save && pending.environmentId === environmentId;
    if (registry.get(pendingScopedWritesAtom).some(settled)) {
      const forget = Effect.sync(() => {
        updatePending((writes) => writes.filter((pending) => !settled(pending)));
        // The next save starts from what the page shows again, or it would bring this one back.
        if (result._tag === "Success" && responses.get(environmentId)?.settings === result.value) {
          responses.delete(environmentId);
        }
      });
      Effect.runFork(Effect.delay(forget, REPORT_WAIT));
    }
    return { write, result };
  };

  const failureMessage = ({ write, result }: SentWrite, m: M): string | null => {
    if (result._tag === "Success") {
      if (droppedSettingKeys(write, result.value).length === 0) return null;
      // A newer server drops keys it retired, so only an older one is fixed by updating it.
      return write.serverVersion !== undefined && options.isServerCurrent?.(write.serverVersion)
        ? m(msg("This setting no longer exists in the T3 Code version this environment runs."))
        : m(msg("This environment does not support this setting. Update T3 Code on it."));
    }
    const error = isAtomCommandInterrupted(result) ? undefined : Cause.squash(result.cause);
    return error instanceof Error
      ? (errorDisplayMessage(error, m) ?? error.message)
      : m(msg("The save failed. Try reconnecting and saving again."));
  };

  /** `plan` runs again for each environment as its save starts, on the settings it holds then. */
  return async (
    environments: readonly ScopedSettingsEnvironment[],
    plan: ScopedSettingsPlanner,
    m: M = mSource,
  ) => {
    const planned = plan(environments);
    const save = {};
    updatePending((writes) => [
      ...writes,
      ...planned.serverWrites.map((write) => ({ ...write, save, plan })),
    ]);
    const sent = await Promise.all(
      planned.serverWrites.map((write) =>
        Effect.runPromise(
          scheduler.schedule(
            registry,
            { mode: "serial", key: () => write.environmentId },
            write,
            Effect.promise(() => send(save, write, environments, plan, m)),
          ),
        ),
      ),
    );
    const outcomes = sent.map((entry) => ({
      ...entry.write,
      result: entry.result,
      message: failureMessage(entry, m),
    }));
    return {
      unavailableReason: planned.unavailableReason,
      leftOut: planned.leftOut,
      savedEnvironments: outcomes.filter(({ message }) => message === null),
      failedEnvironments: outcomes.flatMap(({ message, ...write }) =>
        message === null ? [] : [{ ...write, message }],
      ),
    };
  };
}

export type ScopedSettingsWriter = ReturnType<typeof createScopedSettingsWriter>;

/** What to save to one environment. A patch built from its settings has to be a function of them. */
export type EnvironmentSettingsChange =
  | ServerSettingsPatch
  | ((latest: ServerSettings) => ServerSettingsPatch);

/**
 * One environment's save as a command result, in line with every other save, for a row or form that
 * words its own errors; `previous` is what it planned from. A setting the server ignored is a
 * failure here too, although the command itself succeeded. With no connection the command still
 * runs: its error says nothing was sent, which a star waits on to send it again.
 */
export async function saveEnvironmentSettingsWith(
  save: ScopedSettingsWriter,
  environment: ScopedSettingsEnvironment | null | undefined,
  change: EnvironmentSettingsChange,
  m: M = mSource,
): Promise<
  AtomCommandResult<
    { readonly settings: ServerSettings; readonly previous: ServerSettings },
    unknown
  >
> {
  const { savedEnvironments, failedEnvironments, unavailableReason } = await save(
    environment ? [environment] : [],
    (current) =>
      planEnvironmentPatches(
        current,
        (_environmentId, latest) => (typeof change === "function" ? change(latest) : change),
        m,
        () => true,
      ),
    m,
  );
  const [saved] = savedEnvironments;
  const [failed] = failedEnvironments;
  if (saved !== undefined) {
    return mapAtomCommandResult(saved.result, (settings) => ({
      settings,
      previous: saved.previous,
    }));
  }
  return failed?.result._tag === "Failure"
    ? AsyncResult.failure(failed.result.cause)
    : AsyncResult.failure(Cause.fail(new Error(failed?.message ?? unavailableReason ?? "")));
}

/** Shows one alert after another: a second one would replace the one still on screen. */
export function createSaveAlerts(show: (title: string, message: string) => Promise<unknown>) {
  let shown: Promise<unknown> = Promise.resolve();
  return ({ title, message }: { readonly title: string; readonly message: string }) => {
    const present = () => show(title, message);
    shown = shown.then(present, present);
  };
}

/** What a phone's alert or form says about a save, or null once every environment has it. */
export function settingsWriteFailure(
  {
    unavailableReason,
    savedEnvironments,
    failedEnvironments,
  }: Awaited<ReturnType<ScopedSettingsWriter>>,
  /** Names the environment when only one was written, for a page that shows several. */
  named: boolean,
  m: M,
): { readonly title: string; readonly message: string } | null {
  if (unavailableReason !== null) {
    return { title: m(msg("The settings could not be saved.")), message: unavailableReason };
  }
  const failure = environmentWriteFailure(
    {
      saved: savedEnvironments,
      failed: failedEnvironments.map((environment) => ({
        environment,
        reason: (resolve) =>
          isAtomCommandInterrupted(environment.result)
            ? resolve(msg("The connection dropped before this finished."))
            : environment.message,
      })),
    },
    m,
  );
  return failure !== null && named && savedEnvironments.length + failedEnvironments.length === 1
    ? { ...failure, message: `${failedEnvironments[0]!.label}: ${failure.message}` }
    : failure;
}

/** What to tell the user about a save, or null once every environment has it. */
export function scopedSettingsSaveFailure(
  {
    unavailableReason,
    savedEnvironments,
    failedEnvironments,
  }: Awaited<ReturnType<ScopedSettingsWriter>>,
  m: M = mSource,
): {
  readonly type: "warning" | "error";
  readonly title: string;
  readonly description: string;
} | null {
  if (unavailableReason !== null) {
    return {
      type: "warning",
      title: m(msg("Setting not saved")),
      description: unavailableReason,
    };
  }
  if (failedEnvironments.length === 0) return null;
  return {
    type: "error",
    title:
      savedEnvironments.length > 0
        ? m(msg("Setting saved on some environments"))
        : m(msg("Setting not saved")),
    description: [
      ...failedEnvironments.map(({ label, message }) =>
        m(msg`Could not save on ${{ label }}: ${{ message }}`),
      ),
      ...(savedEnvironments.length > 0
        ? [
            m(
              msg`Saved on ${{ environments: savedEnvironments.map(({ label }) => label).join(", ") }}.`,
            ),
          ]
        : []),
    ].join("\n"),
  };
}

function withSettings(
  environments: readonly ScopedSettingsEnvironment[],
  environmentId: EnvironmentId,
  settings: ServerSettings,
) {
  return environments.map((environment) =>
    environment.environmentId === environmentId && environment.serverConfig
      ? { ...environment, serverConfig: { ...environment.serverConfig, settings } }
      : environment,
  );
}
