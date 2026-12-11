import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ServerProviderUpdateError,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUpdatedPayload,
  type ServerProviderUpdateState,
} from "@t3tools/contracts";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeUtil from "node:util";

import { providerUpdateMenu } from "../forkUpdater/providerUpdateMenu.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import { makeProviderMaintenanceCommandCoordinator } from "./providerMaintenanceCommandCoordinator.ts";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  invalidateLatestProviderVersion,
  makeTargetedProviderUpdateAction,
  resolveLatestProviderUpdateAction,
  resolveLatestProviderVersion,
  type ProviderMaintenanceCommandAction,
} from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import type { ProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";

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
          readonly cancel?: true | undefined;
          readonly targetVersion?: string | undefined;
        },
  ) => Effect.Effect<ServerProviderUpdatedPayload, ServerProviderUpdateError>;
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
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly env?: NodeJS.ProcessEnv;
    readonly onProgress?: (line: string) => Effect.Effect<void>;
  }) {
    const collectCommandResult = Effect.fn("ProviderMaintenanceRunner.collectCommandResult")(
      function* () {
        const env = input.env ? { env: input.env, extendEnv: true } : {};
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

function installationTargetKey(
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

// Updaters report on stderr, but may follow their error with hints (`claude update`
// ends with "Try running claude doctor"), so prefer the last line naming an error.
function failureReason(result: ProviderMaintenanceCommandResult): string | null {
  const streams = [result.stderr, result.stdout].map((output) =>
    output
      .split(/\r\n|\r|\n/)
      .map(toProgressLine)
      .filter((line) => line !== null),
  );
  return (
    streams.map((lines) => lines.findLast((line) => /error|fail/i.test(line))).find(Boolean) ??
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

function makeUpdateState(input: {
  readonly status: ServerProviderUpdateState["status"];
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly message: string | null;
  readonly output?: string | null;
}): ServerProviderUpdateState {
  return {
    status: input.status,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    message: input.message,
    output: input.output ?? null,
  };
}

/** @public */
export const make = Effect.fn("ProviderMaintenanceRunner.make")(function* (
  menu?: typeof providerUpdateMenu,
) {
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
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
      command: update.executable,
      args: update.args,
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
  ) =>
    siblingInstances(
      instanceId,
      provider,
      (capabilities) => capabilities.update?.lockKey === lockKey,
    );
  const withCommandLock = yield* makeProviderMaintenanceCommandCoordinator();
  const installations = new Set<string>();
  interface UpdateJob {
    recipients: ProviderInstanceId[];
    installation: string | undefined;
    clear: Effect.Effect<ReadonlyArray<ServerProvider>>;
    admitInstaller: Effect.Effect<void>;
    isCancelled: () => boolean;
    matches: (driver: ProviderDriverKind, id: ProviderInstanceId) => boolean;
    cancel: Effect.Effect<void>;
  }
  const jobs = new Set<UpdateJob>();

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

  const duplicate = (provider: ProviderDriverKind) =>
    new ServerProviderUpdateError({
      provider,
      reason: "An update is already running for this provider.",
    });
  const runJob = Effect.fn("ProviderMaintenanceRunner.runJob")(function* (
    provider: ProviderDriverKind,
    instanceId: ProviderInstanceId,
    targetVersion: string | undefined,
    job: UpdateJob,
  ) {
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
    // Enabled siblings on the same installation show this update's progress; disabled ones are
    // not refreshed afterwards, so a mirrored state there would never clear.
    const siblingsOnInstallation = (key: string) =>
      siblingInstances(
        instanceId,
        provider,
        (sibling) => installationTargetKey(provider, sibling) === key,
        { enabledOnly: true },
      );
    const siblings = yield* siblingsOnInstallation(targetKey);
    if (installations.has(targetKey)) return yield* duplicate(provider);
    installations.add(targetKey);
    job.installation = targetKey;
    job.recipients = siblings;

    const startedAtRef = yield* Ref.make<string | null>(null);
    const settled = yield* Ref.make(false);
    const report = menu?.(provider, instanceId, (yield* Clock.currentTimeMillis) / 1000);
    const setUpdateState = (state: ServerProviderUpdateState | null) =>
      providerRegistry
        .setProviderMaintenanceActionState({
          instanceIds: job.recipients,
          action: "update",
          state,
          targetVersion,
        })
        .pipe(
          Effect.tap(() => report?.(state) ?? Effect.void),
          Effect.uninterruptible,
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
        const finish = (state: ServerProviderUpdateState) =>
          Ref.set(settled, true).pipe(
            Effect.andThen(setUpdateState(state)),
            Effect.map((providers) => ({ providers })),
            Effect.uninterruptible,
          );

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
            yield* setRunningMessage("Checking for the latest version");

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
              const previous = job.recipients;
              const next = yield* siblingsOnInstallation(freshTargetKey);
              yield* providerRegistry.setProviderMaintenanceActionState({
                instanceIds: previous.filter((id) => !next.includes(id)),
                action: "update",
                state: null,
              });
              job.recipients = next;
              yield* setRunningMessage("Checking for the latest version");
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

            if (targetVersion === undefined) {
              const prior = (yield* providerRegistry.getProviders).find(
                (candidate) => candidate.instanceId === instanceId,
              );
              const precheck = yield* verifyFromRefresh(
                providerRegistry.refreshInstance(instanceId),
                provider,
                fresh,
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
              if (alreadyCurrent) {
                return yield* finish(
                  makeUpdateState({
                    status: "succeeded",
                    startedAt,
                    finishedAt: yield* nowIso,
                    message: needsOpenCodeServerRestart(precheck.verifiedProviders)
                      ? OPENCODE_SERVER_RESTART_MESSAGE
                      : "Already up to date.",
                  }),
                );
              }
            }

            let postDrainFailure: string | null = null;
            const result = yield* command
              ? setRunningMessage("Waiting for running provider work to finish.").pipe(
                  Effect.andThen(instancesSharingInstallation(instanceId, provider, lockKey)),
                  Effect.flatMap((sharingInstances) =>
                    installationGate.update(
                      sharingInstances,
                      Effect.gen(function* () {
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
                          postDrainFailure =
                            "Provider installation changed. Refresh and try again.";
                          return MANAGED_UPDATE_SUCCEEDED;
                        }
                        if (
                          targetVersion === undefined &&
                          fresh.requireVerifiedLatestVersion === true
                        ) {
                          yield* setRunningMessage("Checking for the latest version");
                          const rechecked = yield* resolveCandidate;
                          if (rechecked.unverifiedLatest) {
                            postDrainFailure =
                              "Could not verify the latest provider version. Check the network connection and try again.";
                            return MANAGED_UPDATE_SUCCEEDED;
                          }
                          if (
                            rechecked.advisory?.status === "broken" ||
                            rechecked.advisory?.status === "unsupported"
                          ) {
                            postDrainFailure =
                              "The latest provider version is incompatible with this T3 Code release. Review provider settings.";
                            return MANAGED_UPDATE_SUCCEEDED;
                          }
                        }
                        yield* job.admitInstaller;
                        yield* providerRegistry.prepareUpdate(sharingInstances);
                        yield* setRunningMessage(`Running ${describeCommand(command)}`);
                        return yield* runMaintenanceCommand(command, setRunningMessage);
                      }),
                    ),
                  ),
                )
              : // A managed install lands beside the runtime that open sessions hold, so nothing drains.
                job.admitInstaller.pipe(
                  Effect.andThen(setRunningMessage("Installing the latest version")),
                  Effect.andThen(managedUpdate!.run(setRunningMessage)),
                  Effect.as(MANAGED_UPDATE_SUCCEEDED),
                );
            const finishedAt = yield* nowIso;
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
            if (Cause.hasInterruptsOnly(cause)) return yield* Effect.interrupt;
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

        return yield* runCommandAndVerify().pipe(Effect.catchCause(recordFailedUpdate));
      },
    );

    job.clear = Effect.suspend(() => setUpdateState(null));
    return yield* setQueuedState.pipe(
      Effect.andThen(withCommandLock(lockKey, runProviderUpdate())),
      Effect.onInterrupt(() =>
        Effect.gen(function* () {
          if (job.isCancelled() || (yield* Ref.get(settled))) return;
          yield* setUpdateState(
            makeUpdateState({
              status: "failed",
              startedAt: yield* Ref.get(startedAtRef),
              finishedAt: yield* nowIso,
              message: "Update stopped before it finished.",
            }),
          );
        }),
      ),
    );
  });

  const updateProvider: ProviderMaintenanceRunnerShape["updateProvider"] = Effect.fn(
    "ProviderMaintenanceRunner.updateProvider",
  )(function* (target) {
    const provider = typeof target === "string" ? target : target.provider;
    const instanceId =
      typeof target === "string"
        ? defaultInstanceIdForDriver(provider)
        : (target.instanceId ?? defaultInstanceIdForDriver(provider));
    if (typeof target !== "string" && target.cancel) {
      const job = Array.from(jobs.values()).find((entry) => entry.matches(provider, instanceId));
      if (job) yield* job.cancel;
      return { providers: yield* providerRegistry.getProviders };
    }
    const targetVersion = typeof target === "string" ? undefined : target.targetVersion;
    const matches = (driver: ProviderDriverKind, id: ProviderInstanceId) =>
      driver === provider && job.recipients.includes(id);
    const stop = Deferred.makeUnsafe<void>();
    const done = Deferred.makeUnsafe<void>();
    let phase: "waiting" | "cancelled" | "admitted" = "waiting";
    const cancel = Effect.suspend(() => {
      if (phase === "admitted") return Effect.void;
      phase = "cancelled";
      return Deferred.succeed(stop, undefined).pipe(Effect.andThen(Deferred.await(done)));
    });
    const admitInstaller = Effect.suspend(() => {
      if (phase === "cancelled") return Effect.never;
      phase = "admitted";
      return Effect.void;
    });
    const job: UpdateJob = {
      matches,
      cancel,
      admitInstaller,
      isCancelled: () => phase === "cancelled",
      recipients: [instanceId],
      installation: undefined,
      clear: providerRegistry.getProviders,
    };
    if (Array.from(jobs).some((entry) => entry.matches(provider, instanceId)))
      return yield* duplicate(provider);
    jobs.add(job);
    const updateFiber = yield* Effect.raceFirst(
      runJob(provider, instanceId, targetVersion, job),
      Deferred.await(stop).pipe(Effect.as(null)),
    ).pipe(
      Effect.filterOrElse(
        (result) => result !== null,
        () => Effect.map(job.clear, (providers) => ({ providers })),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          jobs.delete(job);
          if (job.installation !== undefined) installations.delete(job.installation);
        }).pipe(Effect.andThen(Deferred.succeed(done, undefined))),
      ),
      Effect.forkIn(serviceScope),
    );
    return yield* Fiber.join(updateFiber);
  });

  return ProviderMaintenanceRunner.of({
    updateProvider,
  });
});

export const layer = Layer.effect(ProviderMaintenanceRunner, make(providerUpdateMenu));
