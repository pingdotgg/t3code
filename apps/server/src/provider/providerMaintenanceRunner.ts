import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ServerProviderUpdateError,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUpdateCancelInput,
  type ServerProviderUpdateCancelResult,
  type ServerProviderUpdatedPayload,
  type ServerProviderUpdateState,
  type ServerProviderUpdateWaitReason,
} from "@t3tools/contracts";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeUtil from "node:util";

import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import { makeProviderMaintenanceCommandCoordinator } from "./providerMaintenanceCommandCoordinator.ts";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  HOMEBREW_UPDATE_LOCK_KEY,
  invalidateLatestProviderVersion,
  makeTargetedProviderUpdateAction,
  resolveLatestProviderUpdateAction,
  resolveLatestProviderVersion,
  type ProviderMaintenanceCommandAction,
} from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import type { ProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
const isServerProviderUpdateError = Schema.is(ServerProviderUpdateError);

const UPDATE_OUTPUT_MAX_BYTES = 10_000;
// Sample installer output because every progress update resends the provider list to all clients.
const UPDATE_PROGRESS_INTERVAL = Duration.seconds(1);
const UPDATE_PROGRESS_MAX_LENGTH = 200;
// An installer may write for minutes without a line ending; only its tail matters.
const UPDATE_PARTIAL_LINE_MAX_LENGTH = 4_096;

export interface ProviderMaintenanceCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
}

export interface ProviderMaintenanceRunnerShape {
  readonly updateProvider: (
    target:
      | ProviderDriverKind
      | {
          readonly provider: ProviderDriverKind;
          readonly instanceId?: ProviderInstanceId | undefined;
          readonly targetVersion?: string | undefined;
          /**
           * Read once the update holds its lock, with the version it would install; false drops it
           * without installing and puts back the update state it replaced.
           */
          readonly canStart?:
            | ((candidateVersion: string | null) => Effect.Effect<boolean>)
            | undefined;
          /**
           * Bounded wait for sessions/work to drain before giving up (used by background auto-updates).
           * Never interrupts an installer command once it starts.
           */
          readonly drainTimeout?: Duration.Input | undefined;
        },
  ) => Effect.Effect<ServerProviderUpdatedPayload, ServerProviderUpdateError>;
  /**
   * Cancels an active provider update only while it is waiting to drain running work before the
   * installer command starts. No-ops with `cancelled: false` once installation begins.
   */
  readonly cancelProviderUpdate: (
    input: ServerProviderUpdateCancelInput,
  ) => Effect.Effect<ServerProviderUpdateCancelResult, ServerProviderUpdateError>;
}

export class ProviderMaintenanceRunner extends Context.Service<
  ProviderMaintenanceRunner,
  ProviderMaintenanceRunnerShape
>()("t3/provider/providerMaintenanceRunner") {}

class ProviderMaintenanceCommandError extends Schema.TaggedError<ProviderMaintenanceCommandError>()(
  "ProviderMaintenanceCommandError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

interface VerifiedProviderRefresh {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly verifiedProviders: ReadonlyArray<ServerProvider>;
  readonly advisoryEnriched: boolean;
}

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const OPENCODE_SERVER_RESTART_MESSAGE =
  "OpenCode CLI updated. Restart the configured local OpenCode server to use the new version.";

const needsOpenCodeServerRestart = (providers: ReadonlyArray<ServerProvider>) =>
  providers.some(
    (provider) =>
      provider.driver === ProviderDriverKind.make("opencode") &&
      provider.installedVersion != null &&
      provider.version != null &&
      provider.installedVersion !== provider.version,
  );

const runProviderMaintenanceCommandWithSpawner = Effect.fn("ProviderMaintenanceRunner.runCommand")(
  function* (input: {
    readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
    readonly fileSystem: FileSystem.FileSystem;
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly env?: NodeJS.ProcessEnv;
    readonly homebrew: boolean;
    readonly onProgress?: (line: string) => Effect.Effect<void>;
  }) {
    const collectCommandResult = Effect.fn("ProviderMaintenanceRunner.collectCommandResult")(
      function* () {
        // Native updaters pass no env or a single variable, so the server's AppImage runtime is
        // removed here rather than trusted to the caller.
        const environment = {
          ...stripAppImageRuntimeEnv(yield* HostProcess.Environment),
          ...input.env,
        };
        if (input.homebrew && environment.HOMEBREW_CURLRC === undefined) {
          // Let curl fail a stalled fetch while Homebrew still owns the install and its locks.
          environment.HOMEBREW_CURLRC = yield* Effect.gen(function* () {
            const path = yield* input.fileSystem.makeTempFileScoped({
              prefix: "t3-homebrew-curl-",
            });
            yield* input.fileSystem.writeFileString(
              path,
              "connect-timeout = 30\nspeed-limit = 1\nspeed-time = 120\n",
            );
            return path;
          }).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderMaintenanceCommandError({
                  message: "Could not configure Homebrew download timeouts.",
                  cause,
                }),
            ),
          );
        }
        const env = { env: environment, extendEnv: true };
        // Windows batch shims require shell dispatch through resolveSpawnCommand.
        const resolved = yield* resolveSpawnCommand(input.command, input.args, env);
        const child = yield* input.spawner
          .spawn(
            ChildProcess.make(resolved.command, resolved.args, {
              shell: resolved.shell,
              // Nothing answers an update command, so one that reads stdin must see EOF, not wait.
              stdin: "ignore",
              ...env,
            }),
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderMaintenanceCommandError({
                  message: `Failed to run update command ${input.command}: ${cause.message}`,
                  cause,
                }),
            ),
          );
        yield* Effect.addFinalizer(() => child.kill().pipe(Effect.ignore));

        const pendingProgress = yield* Ref.make<string | null>(null);
        const onProgress = input.onProgress;
        if (onProgress) {
          yield* Ref.getAndSet(pendingProgress, null).pipe(
            Effect.flatMap((line) => (line === null ? Effect.void : onProgress(line))),
            Effect.repeat(Schedule.spaced(UPDATE_PROGRESS_INTERVAL)),
            Effect.forkScoped,
          );
        }
        const trackProgress = <E>(stream: Stream.Stream<Uint8Array, E>) => {
          if (!onProgress) {
            return stream;
          }
          const decoder = new TextDecoder();
          let partialLine = "";
          return stream.pipe(
            Stream.tap((chunk) => {
              const split = splitOutputLines(partialLine, decoder.decode(chunk, { stream: true }));
              partialLine = split.partialLine;
              const line =
                toProgressLine(split.partialLine) ??
                split.lines.map(toProgressLine).findLast((value) => value !== null);
              return line ? Ref.set(pendingProgress, line) : Effect.void;
            }),
          );
        };

        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            collectUint8StreamText({
              stream: trackProgress(child.stdout),
              maxBytes: UPDATE_OUTPUT_MAX_BYTES,
            }),
            collectUint8StreamText({
              stream: trackProgress(child.stderr),
              maxBytes: UPDATE_OUTPUT_MAX_BYTES,
            }),
            child.exitCode,
          ],
          { concurrency: "unbounded" },
        ).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderMaintenanceCommandError({
                message: cause instanceof Error ? cause.message : "Update command failed to run.",
                cause,
              }),
          ),
        );

        return {
          stdout: stdout.text,
          stderr: stderr.text,
          exitCode: Number(exitCode),
          stdoutTruncated: stdout.truncated,
          stderrTruncated: stderr.truncated,
        } satisfies ProviderMaintenanceCommandResult;
      },
    );

    // No timeout: killing an installer mid-install leaves the provider half-replaced (npm has moved
    // the old package and its shims aside; `claude update` leaves a truncated binary), and an
    // installer still running must keep the update's locks until it exits.
    return yield* collectCommandResult().pipe(Effect.scoped);
  },
);

function splitOutputLines(
  partialLine: string,
  text: string,
): { readonly lines: ReadonlyArray<string>; readonly partialLine: string } {
  const parts = (partialLine + text).replace(/\x1b\[(?:0*1?G|999D)/g, "\r").split(/\r\n|\r|\n/);
  return { partialLine: (parts.pop() ?? "").slice(-UPDATE_PARTIAL_LINE_MAX_LENGTH), lines: parts };
}

function toProgressLine(line: string): string | null {
  if (/\x1b(?:\[[0-9]*)?$/.test(line)) {
    return null;
  }
  const text = NodeUtil.stripVTControlCharacters(line).replace(/\s+/g, " ").trim();
  if (text.length === 0) {
    return null;
  }
  return text.length <= UPDATE_PROGRESS_MAX_LENGTH
    ? text
    : `${text.slice(0, UPDATE_PROGRESS_MAX_LENGTH - 1)}…`;
}

function updateLockKey(capabilities: ProviderMaintenanceCapabilities): string | null {
  return capabilities.update?.lockKey ?? capabilities.managedUpdate?.lockKey ?? null;
}

export function installationTargetKey(
  provider: ProviderDriverKind,
  capabilities: ProviderMaintenanceCapabilities,
): string | null {
  const lockKey = updateLockKey(capabilities);
  if (lockKey === null) {
    return null;
  }
  const update = capabilities.update;
  return update !== null
    ? ["installation", provider, lockKey, update.executable, ...update.args].join("\0")
    : ["installation", provider, lockKey].join("\0");
}

const MANAGED_UPDATE_SUCCEEDED: ProviderMaintenanceCommandResult = {
  stdout: "",
  stderr: "",
  exitCode: 0,
  stdoutTruncated: false,
  stderrTruncated: false,
};

function describeCommand(command: ProviderMaintenanceCommandAction): string {
  const executable = command.executable.split(/[\\/]/).pop() || command.executable;
  return [executable, ...command.args].join(" ");
}

function trimNullable(value: string): string | null {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function truncateText(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : value.slice(0, maxLength);
}

function commandOutput(result: ProviderMaintenanceCommandResult): string | null {
  const output = trimNullable([result.stderr, result.stdout].filter(Boolean).join("\n\n"));
  if (!output) {
    return null;
  }
  return truncateText(output, UPDATE_OUTPUT_MAX_BYTES);
}

const NPM_ERROR_DETAIL =
  /^npm (?:error|ERR!)(?: (?:code|syscall|path|dest|errno|file) | A complete log of this run|$)/;

// Updaters report on stderr, but may follow their error with hints (`claude update`
// ends with "Try running claude doctor"), so prefer the last line naming an error.
// npm instead opens with `code E…` and its syscall/path details, then the error, then
// hints and "npm error A complete log of this run can be found in …".
function failureReason(result: ProviderMaintenanceCommandResult): string | null {
  const streams = [result.stderr, result.stdout].map((output) =>
    output
      .split(/\r\n|\r|\n/)
      .map(toProgressLine)
      .filter((line) => line !== null),
  );
  const [stderr = []] = streams;
  const npmCodeLine = stderr.findIndex((line) => /^npm (?:error|ERR!) code E/.test(line));
  const npmError =
    npmCodeLine === -1
      ? undefined
      : stderr.slice(npmCodeLine + 1).find((line) => !NPM_ERROR_DETAIL.test(line));
  const lastMatching = (matches: (line: string) => boolean) =>
    streams.map((lines) => lines.findLast(matches)).find(Boolean);
  return (
    npmError ??
    lastMatching((line) => /\bE(?!RROR\b)[A-Z]{2,}: /.test(line)) ??
    lastMatching(
      (line) => /error|fail/i.test(line) && !/A complete log of this run can be found/.test(line),
    ) ??
    streams.map((lines) => lines.at(-1)).find(Boolean) ??
    null
  );
}

function failureMessage(result: ProviderMaintenanceCommandResult): string {
  const summary =
    result.exitCode !== null && result.exitCode !== 0
      ? `Update command exited with code ${result.exitCode}`
      : "Update command failed";
  const reason = failureReason(result);
  return reason ? `${summary}: ${reason}` : `${summary}.`;
}

function isOutdatedProvider(provider: ServerProvider | undefined): boolean {
  return provider?.versionAdvisory?.status === "behind_latest";
}

function isStillInstalled(provider: ServerProvider): boolean {
  return provider.installed;
}

function waitReasonMessage(reason: ServerProviderUpdateWaitReason): string {
  switch (reason) {
    case "active_turns":
      return "Waiting for active turns to finish.";
    case "listening_server":
      return "Waiting for a background server to stop.";
    case "background_work":
      return "Waiting for background provider work to finish.";
    case "in_flight_work":
      return "Waiting for running provider work to finish.";
  }
}

function makeUpdateState(input: {
  readonly status: ServerProviderUpdateState["status"];
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly message: string | null;
  readonly output?: string | null;
  readonly canCancel?: boolean | undefined;
  readonly waitReason?: ServerProviderUpdateWaitReason | undefined;
}): ServerProviderUpdateState {
  return {
    status: input.status,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    message: input.message,
    output: input.output ?? null,
    ...(input.canCancel !== undefined ? { canCancel: input.canCancel } : {}),
    ...(input.waitReason !== undefined ? { waitReason: input.waitReason } : {}),
  };
}

/** @public */
export const make = Effect.fn("ProviderMaintenanceRunner.make")(function* () {
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const fileSystem = yield* FileSystem.FileSystem;
  const manifestService = yield* ModelManifest.ModelManifest;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;
  const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
  const serviceScope = yield* Effect.scope;
  const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const runMaintenanceCommand = (
    update: ProviderMaintenanceCommandAction,
    onProgress: (line: string) => Effect.Effect<void>,
  ) =>
    runProviderMaintenanceCommandWithSpawner({
      spawner,
      fileSystem,
      command: update.executable,
      args: update.args,
      homebrew: update.lockKey === HOMEBREW_UPDATE_LOCK_KEY,
      onProgress,
      ...(update.env ? { env: update.env } : {}),
    });
  const siblingInstances = Effect.fn("ProviderMaintenanceRunner.siblingInstances")(function* (
    instanceId: ProviderInstanceId,
    provider: ProviderDriverKind,
    matches: (capabilities: ProviderMaintenanceCapabilities) => boolean,
    options?: { readonly enabledOnly?: boolean },
  ) {
    const providers = yield* providerRegistry.getProviders;
    const shared = yield* Effect.forEach(
      providers.filter(
        (candidate) =>
          candidate.instanceId !== instanceId &&
          candidate.driver === provider &&
          (options?.enabledOnly !== true || candidate.enabled),
      ),
      (candidate) =>
        providerRegistry
          .getProviderMaintenanceCapabilitiesForInstance(candidate.instanceId, candidate.driver)
          .pipe(
            Effect.map((capabilities) => (matches(capabilities) ? [candidate.instanceId] : [])),
          ),
      { concurrency: "unbounded" },
    );
    return [instanceId, ...shared.flat()];
  });
  // Instances with other homes or accounts can still run the binary this update replaces. The
  // lock key names the package manager location, so other drivers there keep their own package.
  const instancesSharingInstallation = (
    instanceId: ProviderInstanceId,
    provider: ProviderDriverKind,
    lockKey: string,
    installPath: string | undefined,
  ) =>
    siblingInstances(
      instanceId,
      provider,
      (capabilities) =>
        capabilities.update?.lockKey === lockKey ||
        (installPath !== undefined && capabilities.installPath === installPath),
    );
  const commandCoordinator = yield* makeProviderMaintenanceCommandCoordinator({
    makeAlreadyRunningError: () =>
      new ServerProviderUpdateError({
        provider: ProviderDriverKind.make("unknown"),
        reason: "An update is already running for this provider.",
      }),
  });

  interface ActiveWaitingCancel {
    readonly keys: ReadonlyArray<ProviderInstanceId>;
    readonly cancel: () => Effect.Effect<boolean>;
  }
  const activeWaitingCancelsRef = yield* Ref.make<
    ReadonlyMap<ProviderInstanceId, ReadonlySet<ActiveWaitingCancel>>
  >(new Map());
  const registerWaitingCancel = (handle: ActiveWaitingCancel) =>
    Ref.update(activeWaitingCancelsRef, (current) => {
      const next = new Map(current);
      for (const key of handle.keys) {
        const updated = new Set(next.get(key));
        updated.add(handle);
        next.set(key, updated);
      }
      return next;
    });
  const unregisterWaitingCancel = (handle: ActiveWaitingCancel) =>
    Ref.update(activeWaitingCancelsRef, (current) => {
      let changed = false;
      const next = new Map(current);
      for (const key of handle.keys) {
        const existing = next.get(key);
        if (!existing?.has(handle)) continue;
        changed = true;
        if (existing.size === 1) {
          next.delete(key);
        } else {
          const updated = new Set(existing);
          updated.delete(handle);
          next.set(key, updated);
        }
      }
      return changed ? next : current;
    });

  const verifyFromRefresh = (
    refresh: Effect.Effect<ReadonlyArray<ServerProvider>>,
    provider: ProviderDriverKind,
    maintenanceCapabilities: ProviderMaintenanceCapabilities,
    instanceId: ProviderInstanceId,
    phase: "pre-update" | "post-update",
  ): Effect.Effect<VerifiedProviderRefresh> =>
    refresh.pipe(
      Effect.flatMap((providers) => {
        const refreshedProviders = providers.filter(
          (candidate) => candidate.driver === provider && candidate.instanceId === instanceId,
        );
        if (refreshedProviders.length === 0) {
          return Effect.succeed<VerifiedProviderRefresh>({
            providers,
            verifiedProviders: [],
            advisoryEnriched: true,
          });
        }
        return Effect.forEach(
          refreshedProviders,
          (refreshedProvider) =>
            enrichProviderSnapshotWithVersionAdvisory(
              refreshedProvider,
              maintenanceCapabilities,
              // Pre/post-update verification must not treat a stale cached version as live proof.
              { fallbackToStale: false },
            ).pipe(
              Effect.provideService(HttpClient.HttpClient, httpClient),
              Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
            ),
          {
            concurrency: "unbounded",
          },
        ).pipe(
          Effect.map((verifiedProviders): VerifiedProviderRefresh => ({
            providers,
            verifiedProviders,
            advisoryEnriched: true,
          })),
          Effect.catchCause((cause) =>
            Effect.logWarning("Provider version verification failed", {
              provider,
              phase,
              cause: Cause.pretty(cause),
            }).pipe(
              Effect.as<VerifiedProviderRefresh>({
                providers,
                verifiedProviders: refreshedProviders,
                advisoryEnriched: false,
              }),
            ),
          ),
        );
      }),
    );

  const updateProvider: ProviderMaintenanceRunnerShape["updateProvider"] = Effect.fn(
    "ProviderMaintenanceRunner.updateProvider",
  )(function* (target) {
    const provider = typeof target === "string" ? target : target.provider;
    const instanceId =
      typeof target === "string"
        ? defaultInstanceIdForDriver(provider)
        : (target.instanceId ?? defaultInstanceIdForDriver(provider));
    const targetVersion = typeof target === "string" ? undefined : target.targetVersion;
    const canStart = typeof target === "string" ? undefined : target.canStart;
    const drainTimeout = typeof target === "string" ? undefined : target.drainTimeout;
    const capabilities = yield* providerRegistry.getProviderMaintenanceCapabilitiesForInstance(
      instanceId,
      provider,
    );
    const lockKey = updateLockKey(capabilities);
    const targetKey = installationTargetKey(provider, capabilities);
    if (lockKey === null || targetKey === null) {
      return yield* new ServerProviderUpdateError({
        provider,
        reason: "This provider does not support one-click updates.",
      });
    }
    // Bounded background auto-updates bail silently before touching updateState or probing if
    // any sharing instance already has active/pinned work.
    if (drainTimeout !== undefined && capabilities.update !== null) {
      const initialSharingInstances = yield* instancesSharingInstallation(
        instanceId,
        provider,
        lockKey,
        capabilities.installPath,
      );
      const busyReason = yield* installationGate
        .describeWaitReason(initialSharingInstances, {
          ignoreIdleSessions: true,
        })
        .pipe(Effect.timeoutOption(drainTimeout));
      if (Option.isNone(busyReason) || busyReason.value !== null) {
        return { providers: yield* providerRegistry.getProviders };
      }
    }
    // Enabled siblings on the same installation show this update's progress; disabled ones are
    // not refreshed afterwards, so a mirrored state there would never clear.
    const siblingsOnInstallation = (key: string) =>
      siblingInstances(
        instanceId,
        provider,
        (sibling) => installationTargetKey(provider, sibling) === key,
        { enabledOnly: true },
      );
    const stateRecipientsRef = yield* Ref.make(yield* siblingsOnInstallation(targetKey));
    const priorProviders = yield* providerRegistry.getProviders;
    const restoredUpdateStateFor = (id: ProviderInstanceId): ServerProviderUpdateState | null => {
      const prior =
        priorProviders.find((candidate) => candidate.instanceId === id)?.updateState ?? null;
      return prior?.status === "queued" || prior?.status === "running" ? null : prior;
    };

    const startedAtRef = yield* Ref.make<string | null>(null);
    const settled = yield* Ref.make(false);
    const cancelSettled = yield* Deferred.make<void>();
    const installStatePublished = yield* Deferred.make<void>();
    const activeCancelHandleRef = yield* Ref.make<ActiveWaitingCancel | null>(null);
    const cleanupActiveCancelHandle = Ref.getAndSet(activeCancelHandleRef, null).pipe(
      Effect.flatMap((handle) => (handle ? unregisterWaitingCancel(handle) : Effect.void)),
    );
    const setUpdateState = (state: ServerProviderUpdateState | null) =>
      Ref.get(stateRecipientsRef).pipe(
        Effect.flatMap((instanceIds) =>
          providerRegistry.setProviderMaintenanceActionState({
            instanceIds,
            action: "update",
            state,
            targetVersion,
          }),
        ),
      );
    const setQueuedState = setUpdateState(
      makeUpdateState({
        status: "queued",
        startedAt: null,
        finishedAt: null,
        message: "Waiting for another provider update to finish.",
      }),
    ).pipe(Effect.asVoid);

    const runProviderUpdate = Effect.fn("ProviderMaintenanceRunner.runProviderUpdate")(
      function* () {
        // Uninterruptible, so a dropped request cannot leave settled set without the state.
        const finish = (state: ServerProviderUpdateState | null) =>
          Ref.set(settled, true).pipe(
            Effect.andThen(setUpdateState(state)),
            Effect.map((providers) => ({ providers })),
            Effect.uninterruptible,
          );
        const restoreRecipients = Effect.gen(function* () {
          yield* Ref.set(settled, true);
          const recipients = yield* Ref.get(stateRecipientsRef);
          for (const recipientId of recipients) {
            yield* providerRegistry.setProviderMaintenanceActionState({
              instanceIds: [recipientId],
              action: "update",
              state: restoredUpdateStateFor(recipientId),
              targetVersion,
            });
          }
          return { providers: yield* providerRegistry.getProviders };
        }).pipe(Effect.uninterruptible);

        const runCommandAndVerify = Effect.fn("ProviderMaintenanceRunner.runCommandAndVerify")(
          function* () {
            const startedAt = yield* nowIso;
            yield* Ref.set(startedAtRef, startedAt);
            const setRunningMessage = (message: string) =>
              setUpdateState(
                makeUpdateState({
                  status: "running",
                  startedAt,
                  finishedAt: null,
                  message,
                }),
              ).pipe(Effect.asVoid);
            if (drainTimeout === undefined) {
              yield* setRunningMessage("Checking for the latest version");
            }

            // Recheck ownership after acquiring the cached lock in case the executable changed.
            const fresh = yield* providerRegistry.getProviderMaintenanceCapabilitiesForInstance(
              instanceId,
              provider,
              { fresh: true },
            );
            if (updateLockKey(fresh) !== lockKey) {
              return yield* finish(
                makeUpdateState({
                  status: "failed",
                  startedAt,
                  finishedAt: yield* nowIso,
                  message: "Provider installation changed. Refresh and try again.",
                }),
              );
            }

            // A fresh resolution can name another executable under the same lock, so the
            // progress follows the installation the command will actually update.
            const freshTargetKey = installationTargetKey(provider, fresh);
            if (freshTargetKey !== null && freshTargetKey !== targetKey) {
              const previous = yield* Ref.get(stateRecipientsRef);
              const next = yield* siblingsOnInstallation(freshTargetKey);
              yield* providerRegistry.setProviderMaintenanceActionState({
                instanceIds: previous.filter((id) => !next.includes(id)),
                action: "update",
                state: null,
              });
              yield* Ref.set(stateRecipientsRef, next);
              if (drainTimeout === undefined) {
                yield* setRunningMessage("Checking for the latest version");
              }
            }

            const resolveCandidate = Effect.gen(function* () {
              // Check compatibility against what an unpinned command would install now.
              const candidateVersion =
                targetVersion ??
                (yield* invalidateLatestProviderVersion(fresh).pipe(
                  Effect.andThen(resolveLatestProviderVersion(fresh)),
                  Effect.provideService(HttpClient.HttpClient, httpClient),
                  Effect.provideService(
                    ProviderLatestVersions.ProviderLatestVersions,
                    latestVersions,
                  ),
                ));
              const manifest = yield* manifestService.current;
              const advisory = ModelManifest.providerCompatibility(
                manifest,
                provider,
                candidateVersion,
              );
              const unverifiedLatest =
                targetVersion === undefined &&
                fresh.requireVerifiedLatestVersion === true &&
                candidateVersion === null;
              return { candidateVersion, advisory, unverifiedLatest };
            });

            const { candidateVersion, advisory, unverifiedLatest } = yield* resolveCandidate;
            const command =
              targetVersion !== undefined
                ? makeTargetedProviderUpdateAction(fresh, targetVersion)
                : resolveLatestProviderUpdateAction(fresh, candidateVersion);
            const managedUpdate = targetVersion === undefined ? fresh.managedUpdate : undefined;
            const rejected =
              targetVersion !== undefined
                ? !command ||
                  advisory?.recommendedVersion !== targetVersion ||
                  advisory.status !== "supported"
                : unverifiedLatest ||
                  advisory?.status === "broken" ||
                  advisory?.status === "unsupported";
            if (rejected || (!command && !managedUpdate)) {
              return yield* finish(
                makeUpdateState({
                  status: "failed",
                  startedAt,
                  finishedAt: yield* nowIso,
                  message:
                    targetVersion !== undefined
                      ? "This version is no longer recommended or this installer cannot install a specific version. Refresh provider settings."
                      : unverifiedLatest
                        ? "Could not verify the latest provider version. Check the network connection and try again."
                        : "The latest provider version is incompatible with this T3 Code release. Review provider settings.",
                }),
              );
            }
            // The wait for another installer can outlast the reason an automatic update was
            // started, and a newer release can land after it was chosen.
            if (canStart && !(yield* canStart(candidateVersion))) {
              return yield* restoreRecipients;
            }

            const checkAlreadyCurrent = Effect.fn("ProviderMaintenanceRunner.checkAlreadyCurrent")(
              function* (
                currentCapabilities: ProviderMaintenanceCapabilities,
              ): Effect.fn.Return<string | null> {
                const prior = (yield* providerRegistry.getProviders).find(
                  (candidate) => candidate.instanceId === instanceId,
                );
                const precheck = yield* verifyFromRefresh(
                  providerRegistry.refreshInstance(instanceId),
                  provider,
                  currentCapabilities,
                  instanceId,
                  "pre-update",
                );
                const alreadyCurrent =
                  precheck.advisoryEnriched &&
                  prior !== undefined &&
                  precheck.verifiedProviders.length > 0 &&
                  precheck.verifiedProviders.every(
                    (verified) =>
                      verified.checkedAt !== prior.checkedAt &&
                      verified.installed &&
                      verified.status !== "error" &&
                      verified.versionAdvisory?.status === "current",
                  );
                if (!alreadyCurrent) return null;
                return needsOpenCodeServerRestart(precheck.verifiedProviders)
                  ? OPENCODE_SERVER_RESTART_MESSAGE
                  : "Already up to date.";
              },
            );

            if (targetVersion === undefined) {
              const alreadyCurrentMessage = yield* checkAlreadyCurrent(fresh);
              if (alreadyCurrentMessage !== null) {
                return yield* finish(
                  makeUpdateState({
                    status: "succeeded",
                    startedAt,
                    finishedAt: yield* nowIso,
                    message: alreadyCurrentMessage,
                  }),
                );
              }
            }

            let postDrainFailure: string | null = null;
            let postDrainAlreadyCurrent: string | null = null;
            // The drain can also outlast the reason an automatic update was started.
            let drainedOut = false;
            let cancelledByUser = false;
            let waitedForDrain = false;
            const result = yield* command
              ? Effect.gen(function* () {
                  const sharingInstances = yield* instancesSharingInstallation(
                    instanceId,
                    provider,
                    lockKey,
                    fresh.installPath,
                  );
                  const phaseRef = yield* Ref.make<
                    "waiting" | "cancelled" | "installing" | "settled"
                  >("waiting");
                  const cancelSignal = yield* Deferred.make<void>();
                  const cancelKeys = Array.from(
                    new Set([...(yield* Ref.get(stateRecipientsRef)), ...sharingInstances]),
                  );
                  const cancelHandle: ActiveWaitingCancel = {
                    keys: cancelKeys,
                    cancel: Effect.fn("ProviderMaintenanceRunner.cancelWaiting")(function* () {
                      const decision = yield* Effect.uninterruptible(
                        Ref.modify(phaseRef, (phase) =>
                          phase === "waiting"
                            ? (["cancelled_now", "cancelled"] as const)
                            : ([phase, phase] as const),
                        ).pipe(
                          Effect.tap((next) =>
                            next === "cancelled_now"
                              ? Deferred.succeed(cancelSignal, undefined)
                              : Effect.void,
                          ),
                        ),
                      );
                      if (decision === "cancelled_now") {
                        yield* Deferred.await(cancelSettled);
                        return true;
                      }
                      if (decision === "installing") {
                        yield* Deferred.await(installStatePublished);
                        return false;
                      }
                      // Already settled or cancelled by another caller; wait for final state write.
                      yield* Deferred.await(cancelSettled);
                      return false;
                    }),
                  };
                  const settleBeforeInstall = () =>
                    Ref.modify(phaseRef, (phase) =>
                      phase === "waiting"
                        ? ([true, "settled"] as const)
                        : ([false, phase] as const),
                    );
                  let lastWaitReason: ServerProviderUpdateWaitReason | null = null;
                  const reportWaiting = (reason: ServerProviderUpdateWaitReason) => {
                    if (reason === lastWaitReason) return Effect.void;
                    lastWaitReason = reason;
                    return setUpdateState(
                      makeUpdateState({
                        status: "running",
                        startedAt,
                        finishedAt: null,
                        message: waitReasonMessage(reason),
                        canCancel: true,
                        waitReason: reason,
                      }),
                    ).pipe(Effect.asVoid);
                  };

                  yield* registerWaitingCancel(cancelHandle);
                  yield* Ref.set(activeCancelHandleRef, cancelHandle);

                  const runInsideGate = Effect.gen(function* () {
                    if (waitedForDrain && drainTimeout === undefined) {
                      // Drain finished; clear stale wait-reason wording while post-drain checks run.
                      yield* setUpdateState(
                        makeUpdateState({
                          status: "running",
                          startedAt,
                          finishedAt: null,
                          message: "Checking for the latest version",
                          canCancel: true,
                        }),
                      ).pipe(Effect.asVoid);
                    }
                    // The drain can take minutes; recheck ownership before running the command.
                    const current =
                      yield* providerRegistry.getProviderMaintenanceCapabilitiesForInstance(
                        instanceId,
                        provider,
                        { fresh: true },
                      );
                    if (
                      updateLockKey(current) !== lockKey ||
                      installationTargetKey(provider, current) !==
                        installationTargetKey(provider, fresh)
                    ) {
                      if (!(yield* settleBeforeInstall())) {
                        cancelledByUser = true;
                        return MANAGED_UPDATE_SUCCEEDED;
                      }
                      postDrainFailure = "Provider installation changed. Refresh and try again.";
                      return MANAGED_UPDATE_SUCCEEDED;
                    }
                    if (waitedForDrain && targetVersion === undefined) {
                      yield* invalidateLatestProviderVersion(current).pipe(
                        Effect.provideService(
                          ProviderLatestVersions.ProviderLatestVersions,
                          latestVersions,
                        ),
                      );
                      const alreadyCurrentMessage = yield* checkAlreadyCurrent(current);
                      if (alreadyCurrentMessage !== null) {
                        if (!(yield* settleBeforeInstall())) {
                          cancelledByUser = true;
                          return MANAGED_UPDATE_SUCCEEDED;
                        }
                        // Refresh enabled siblings on the same installation so their versions stay in sync.
                        const recipients = yield* Ref.get(stateRecipientsRef);
                        yield* Effect.forEach(
                          recipients.filter((id) => id !== instanceId),
                          (siblingId) =>
                            providerRegistry.refreshInstance(siblingId).pipe(Effect.ignore),
                          { concurrency: "unbounded", discard: true },
                        );
                        postDrainAlreadyCurrent = alreadyCurrentMessage;
                        return MANAGED_UPDATE_SUCCEEDED;
                      }
                    }
                    if (
                      targetVersion === undefined &&
                      fresh.requireVerifiedLatestVersion === true
                    ) {
                      if (!(waitedForDrain && drainTimeout === undefined)) {
                        yield* setRunningMessage("Checking for the latest version");
                      }
                      const rechecked = yield* resolveCandidate;
                      if (rechecked.unverifiedLatest) {
                        if (!(yield* settleBeforeInstall())) {
                          cancelledByUser = true;
                          return MANAGED_UPDATE_SUCCEEDED;
                        }
                        postDrainFailure =
                          "Could not verify the latest provider version. Check the network connection and try again.";
                        return MANAGED_UPDATE_SUCCEEDED;
                      }
                      if (
                        rechecked.advisory?.status === "broken" ||
                        rechecked.advisory?.status === "unsupported"
                      ) {
                        if (!(yield* settleBeforeInstall())) {
                          cancelledByUser = true;
                          return MANAGED_UPDATE_SUCCEEDED;
                        }
                        postDrainFailure =
                          "The latest provider version is incompatible with this T3 Code release. Review provider settings.";
                        return MANAGED_UPDATE_SUCCEEDED;
                      }
                    }
                    // The latest release can change while the drain runs.
                    if (
                      canStart &&
                      !(yield* canStart((yield* resolveCandidate).candidateVersion))
                    ) {
                      if (!(yield* settleBeforeInstall())) {
                        cancelledByUser = true;
                        return MANAGED_UPDATE_SUCCEEDED;
                      }
                      drainedOut = true;
                      return MANAGED_UPDATE_SUCCEEDED;
                    }
                    // Lock out cancellation atomically before touching the provider runtime or installer.
                    const enteredInstall = yield* Ref.modify(phaseRef, (phase) =>
                      phase === "waiting"
                        ? ([true, "installing"] as const)
                        : ([false, phase] as const),
                    );
                    if (!enteredInstall) {
                      cancelledByUser = true;
                      return MANAGED_UPDATE_SUCCEEDED;
                    }
                    yield* setRunningMessage("Preparing update");
                    yield* Deferred.succeed(installStatePublished, undefined);
                    yield* cleanupActiveCancelHandle;
                    yield* providerRegistry.prepareUpdate(sharingInstances);
                    yield* setRunningMessage(`Running ${describeCommand(command)}`);
                    return yield* runMaintenanceCommand(command, setRunningMessage);
                  });

                  const gateOptions = {
                    ...(drainTimeout === undefined ? { onWaiting: reportWaiting } : {}),
                    onDrained: ({ waited }: { readonly waited: boolean }) =>
                      Effect.sync(() => {
                        if (waited) waitedForDrain = true;
                      }),
                  };
                  const gateEffect =
                    drainTimeout !== undefined
                      ? installationGate
                          .tryUpdate(
                            sharingInstances,
                            runInsideGate,
                            ProviderInstallationGate.installingIdentity(fresh),
                            { ...gateOptions, drainTimeout },
                          )
                          .pipe(
                            Effect.flatMap((outcome) => {
                              if (Option.isNone(outcome)) {
                                return settleBeforeInstall().pipe(
                                  Effect.map((didSettle) => {
                                    if (didSettle) {
                                      drainedOut = true;
                                    } else {
                                      cancelledByUser = true;
                                    }
                                    return MANAGED_UPDATE_SUCCEEDED;
                                  }),
                                );
                              }
                              return Effect.succeed(outcome.value);
                            }),
                          )
                      : installationGate.update(
                          sharingInstances,
                          runInsideGate,
                          ProviderInstallationGate.installingIdentity(fresh),
                          gateOptions,
                        );

                  const gateFiber = yield* Effect.gen(function* () {
                    if (drainTimeout === undefined) {
                      const detectedReason =
                        yield* installationGate.describeWaitReason(sharingInstances);
                      if (detectedReason !== null) {
                        waitedForDrain = true;
                        yield* reportWaiting(detectedReason);
                      }
                    }
                    return yield* gateEffect;
                  }).pipe(Effect.forkChild);
                  const raced = yield* Effect.raceFirst(
                    Fiber.await(gateFiber).pipe(Effect.as({ _tag: "completed" as const })),
                    Deferred.await(cancelSignal).pipe(Effect.as({ _tag: "cancelled" as const })),
                  ).pipe(Effect.ensuring(settleBeforeInstall().pipe(Effect.asVoid)));

                  if (raced._tag === "cancelled") {
                    // Wait synchronously so all gate permits, markers, and drain revocations finish.
                    yield* Fiber.interrupt(gateFiber);
                    cancelledByUser = true;
                    return MANAGED_UPDATE_SUCCEEDED;
                  }
                  if ((yield* Ref.get(phaseRef)) === "cancelled") {
                    cancelledByUser = true;
                    return MANAGED_UPDATE_SUCCEEDED;
                  }
                  return yield* Fiber.join(gateFiber);
                })
              : // A managed install lands beside the runtime that open sessions hold, so nothing drains.
                setRunningMessage("Installing the latest version").pipe(
                  Effect.andThen(managedUpdate!.run(setRunningMessage)),
                  Effect.as(MANAGED_UPDATE_SUCCEEDED),
                );
            if (cancelledByUser) {
              const payload = yield* finish(null);
              return { ...payload, cancelled: true };
            }
            if (drainedOut) {
              return yield* restoreRecipients;
            }
            const finishedAt = yield* nowIso;
            if (postDrainAlreadyCurrent !== null) {
              return yield* finish(
                makeUpdateState({
                  status: "succeeded",
                  startedAt,
                  finishedAt,
                  message: postDrainAlreadyCurrent,
                }),
              );
            }
            if (postDrainFailure !== null) {
              return yield* finish(
                makeUpdateState({
                  status: "failed",
                  startedAt,
                  finishedAt,
                  message: postDrainFailure,
                }),
              );
            }
            if (result.exitCode !== 0) {
              yield* Effect.logWarning("Provider update command failed", {
                provider,
                command: command && describeCommand(command),
                exitCode: result.exitCode,
                output: commandOutput(result),
              });
              return yield* finish(
                makeUpdateState({
                  status: "failed",
                  startedAt,
                  finishedAt,
                  message: failureMessage(result),
                  output: commandOutput(result),
                }),
              );
            }

            yield* setRunningMessage("Verifying the installed version");
            const verified = yield* providerRegistry.getProviderMaintenanceCapabilitiesForInstance(
              instanceId,
              provider,
              { fresh: true },
            );
            yield* invalidateLatestProviderVersion(verified).pipe(
              Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
            );
            const { verifiedProviders } = yield* verifyFromRefresh(
              providerRegistry.refreshAfterUpdate(provider, instanceId),
              provider,
              verified,
              instanceId,
              "post-update",
            );
            // Cursor about probes can fail transiently; missing versions alone do not imply failure.
            const couldNotVerify =
              verifiedProviders.length === 0 ||
              verifiedProviders.some((verifiedProvider) => {
                const installedVersion =
                  verifiedProvider.installedVersion !== undefined
                    ? verifiedProvider.installedVersion
                    : verifiedProvider.version;
                return (
                  !isStillInstalled(verifiedProvider) ||
                  (verifiedProvider.status === "error" &&
                    (verifiedProvider.auth.status !== "unauthenticated" ||
                      !verifiedProvider.version)) ||
                  (targetVersion !== undefined &&
                    installedVersion?.replace(/^v/, "") !== targetVersion)
                );
              });
            const startupFailure = verifiedProviders.find(
              (verifiedProvider) =>
                verifiedProvider.status === "error" && verifiedProvider.message?.trim(),
            )?.message;
            const stillOutdated =
              targetVersion === undefined &&
              verifiedProviders.some((verifiedProvider) => isOutdatedProvider(verifiedProvider));
            return yield* finish(
              makeUpdateState({
                status: couldNotVerify || stillOutdated ? "unchanged" : "succeeded",
                startedAt,
                finishedAt,
                message: couldNotVerify
                  ? startupFailure
                    ? `Update command completed, but the provider cannot start: ${startupFailure.trim()}`
                    : "Update command completed, but T3 Code could not verify the provider version."
                  : stillOutdated
                    ? "Update command completed, but T3 Code still detects an outdated provider version."
                    : needsOpenCodeServerRestart(verifiedProviders)
                      ? OPENCODE_SERVER_RESTART_MESSAGE
                      : "Provider updated.",
                output: commandOutput(result),
              }),
            );
          },
        );

        const recordFailedUpdate = Effect.fn("ProviderMaintenanceRunner.recordFailedUpdate")(
          function* (cause: Cause.Cause<unknown>) {
            const failure = Cause.squash(cause);
            const startedAt = yield* Ref.get(startedAtRef);
            return yield* finish(
              makeUpdateState({
                status: "failed",
                startedAt,
                finishedAt: yield* nowIso,
                message: failure instanceof Error ? failure.message : "Update command failed.",
                output: null,
              }),
            );
          },
        );

        return yield* runCommandAndVerify().pipe(
          Effect.catchCause(recordFailedUpdate),
          Effect.ensuring(
            cleanupActiveCancelHandle.pipe(
              Effect.andThen(Deferred.succeed(installStatePublished, undefined)),
            ),
          ),
        );
      },
    );

    // Installers cannot be safely killed mid-install, so the update outlives a disconnecting caller.
    const updateFiber = yield* commandCoordinator
      .withCommandLock({
        targetKey,
        lockKey,
        onQueued: setQueuedState,
        run: runProviderUpdate(),
      })
      .pipe(
        // Server shutdown interrupts the update; a "running" state would spin until restart.
        Effect.onInterrupt(() =>
          Effect.gen(function* () {
            // A finished state stays, even if shutdown lands while it is being written.
            if (yield* Ref.get(settled)) return;
            yield* setUpdateState(
              makeUpdateState({
                status: "failed",
                startedAt: yield* Ref.get(startedAtRef),
                finishedAt: yield* nowIso,
                message: "Update stopped before it finished.",
              }),
            );
          }).pipe(
            Effect.ensuring(
              cleanupActiveCancelHandle.pipe(
                Effect.andThen(Deferred.succeed(installStatePublished, undefined)),
              ),
            ),
            Effect.ignore,
          ),
        ),
        // Resolve cancelSettled only after withCommandLock releases the target reservation.
        Effect.ensuring(Deferred.succeed(cancelSettled, undefined)),
        Effect.forkIn(serviceScope),
      );
    return yield* Fiber.join(updateFiber).pipe(
      Effect.mapError((error) =>
        isServerProviderUpdateError(error)
          ? new ServerProviderUpdateError({
              provider,
              reason: error.reason,
            })
          : error,
      ),
    );
  });

  const cancelProviderUpdate: ProviderMaintenanceRunnerShape["cancelProviderUpdate"] = Effect.fn(
    "ProviderMaintenanceRunner.cancelProviderUpdate",
  )(function* (input) {
    const instanceId = input.instanceId ?? defaultInstanceIdForDriver(input.provider);
    const handles = Array.from((yield* Ref.get(activeWaitingCancelsRef)).get(instanceId) ?? []);
    let cancelled = false;
    for (const handle of handles) {
      if (yield* handle.cancel()) {
        cancelled = true;
      }
    }
    return {
      cancelled,
      providers: yield* providerRegistry.getProviders,
    };
  });

  return ProviderMaintenanceRunner.of({
    updateProvider,
    cancelProviderUpdate,
  });
});

export const layer = Layer.effect(ProviderMaintenanceRunner, make());
