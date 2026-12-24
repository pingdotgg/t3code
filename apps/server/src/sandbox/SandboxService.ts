import {
  SANDBOX_CREATED_BY_TAG_KEY,
  SANDBOX_CREATED_BY_TAG_VALUE,
  type SandboxActionResult,
  type SandboxAddTeamMemberInput,
  type SandboxConnectionInfo,
  type SandboxControlPlane,
  type SandboxCreateProfileInput,
  type SandboxEnsureEvent,
  type SandboxEnsureInput,
  type SandboxEnsureStage,
  SandboxOperationError,
  type SandboxProfileSettingsInput,
  type SandboxProfileSettingsResult,
  type SandboxRemoveInput,
  type SandboxRemoveProfileInput,
  type SandboxRemoveTeamMemberInput,
  type SandboxRunPluginActionInput,
  type SandboxSetProfileSettingInput,
  type SandboxSleepInput,
  type SandboxStatusInput,
  type SandboxStatusResult,
  type SandboxTeamInput,
  type SandboxTeamResult,
} from "@t3tools/contracts/sandbox";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { setPairingTokenOnUrl } from "@t3tools/shared/remote";
import * as ControlPlaneSandboxes from "@t3tools/shared/sandbox/controlPlaneSandboxes";
import {
  parseLinkTicket,
  SBX_UNKNOWN_COMMAND_EXIT,
  type SandboxLinkTicket,
} from "@t3tools/shared/sandbox/controlPlane";
import { generateSandboxName } from "@t3tools/shared/sandbox/sandboxNames";
import {
  lastMeaningfulLines,
  optionalSandboxProfile,
  profileSettingNameProblem,
  requestedSandboxProvider,
} from "@t3tools/shared/sandbox/controlPlaneSandboxes";
import { SshPasswordPrompt } from "@t3tools/ssh/auth";
import { resolveSshTarget } from "@t3tools/ssh/command";
import { SshEnvironmentManager } from "@t3tools/ssh/tunnel";
import * as Context from "effect/Context";
import type * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import serverPackageJson from "../../package.json" with { type: "json" };
import { resolveSbxBinary } from "../sharedSessions/resolveSbxBinary.ts";
import * as SharedSessionStore from "../sharedSessions/SharedSessionStore.ts";
import {
  classifyEnsureLogLine,
  extractPairingUrl,
  extractWorkdirFromUpOutput,
  fromControlPlanePromise,
  inferRepoDirname,
  parseProfileListOutput,
  parseSandboxListOutput,
  parseUntrustedRepoConfig,
  parseUpResult,
  validateSandboxName,
} from "./SandboxControlPlane.ts";

export interface SandboxServiceShape {
  readonly status: (
    input: SandboxStatusInput,
  ) => Effect.Effect<SandboxStatusResult, SandboxOperationError>;
  readonly ensure: (
    input: SandboxEnsureInput,
  ) => Stream.Stream<SandboxEnsureEvent, SandboxOperationError>;
  readonly sleep: (
    input: SandboxSleepInput,
  ) => Effect.Effect<SandboxActionResult, SandboxOperationError>;
  readonly remove: (
    input: SandboxRemoveInput,
  ) => Effect.Effect<SandboxActionResult, SandboxOperationError>;
  readonly runPluginAction: (
    input: SandboxRunPluginActionInput,
  ) => Effect.Effect<SandboxActionResult, SandboxOperationError>;
  /**
   * A ticket for linking this server to the awake sandbox's T3 server (sbxctl's `[t3_link]`),
   * or null when its profile does not link sandboxes.
   */
  readonly linkTicket: (
    input: SandboxRemoveInput,
  ) => Effect.Effect<SandboxLinkTicket | null, SandboxOperationError>;
  readonly profileSettings: (
    input: SandboxProfileSettingsInput,
  ) => Effect.Effect<SandboxProfileSettingsResult, SandboxOperationError>;
  readonly setProfileSetting: (
    input: SandboxSetProfileSettingInput,
  ) => Effect.Effect<SandboxActionResult, SandboxOperationError>;
  readonly createProfile: (
    input: SandboxCreateProfileInput,
  ) => Effect.Effect<SandboxActionResult, SandboxOperationError>;
  readonly removeProfile: (
    input: SandboxRemoveProfileInput,
  ) => Effect.Effect<SandboxActionResult, SandboxOperationError>;
  readonly team: (
    input: SandboxTeamInput,
  ) => Effect.Effect<SandboxTeamResult, SandboxOperationError>;
  readonly addTeamMember: (
    input: SandboxAddTeamMemberInput,
  ) => Effect.Effect<SandboxActionResult, SandboxOperationError>;
  readonly removeTeamMember: (
    input: SandboxRemoveTeamMemberInput,
  ) => Effect.Effect<SandboxActionResult, SandboxOperationError>;
}

/**
 * Sandboxes, through an sbxctl control plane when configured or the host's local `sbx` CLI
 * otherwise. Profile settings and team operations exist only on a control plane.
 */
export class SandboxService extends Context.Service<SandboxService, SandboxServiceShape>()(
  "t3/sandbox/SandboxService",
) {
  static readonly layer = Layer.suspend(() => makeLayer);
}

export const NO_CONTROL_PLANE_MESSAGE =
  "This sandbox operation requires an sbxctl control plane: set one in Settings → Connections.";

const noControlPlane = new SandboxOperationError({ message: NO_CONTROL_PLANE_MESSAGE });

const NO_SANDBOXES: SandboxStatusResult = {
  available: false,
  sbxPath: null,
  defaultProfile: null,
  profiles: [],
  sandboxes: [],
  error: null,
};

const SHORT_COMMAND_TIMEOUT = "30 seconds";
const PROBE_WORKDIR_TIMEOUT = "15 seconds";

interface BufferedCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const isSandboxOperationError = Schema.is(SandboxOperationError);
const decodeSshHostsMap = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

function toOperationError(fallback: string, cause: unknown): SandboxOperationError {
  if (isSandboxOperationError(cause)) return cause;
  const message =
    typeof cause === "object" &&
    cause !== null &&
    "message" in cause &&
    typeof cause.message === "string" &&
    cause.message.trim().length > 0
      ? cause.message
      : fallback;
  return new SandboxOperationError({ message });
}

const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const sshManager = yield* SshEnvironmentManager;
  const sharedSessions = yield* Effect.serviceOption(SharedSessionStore.SharedSessionStore);
  const findSbxBinary = resolveSbxBinary.pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
  );
  const runtimeContext = yield* Effect.context<
    | ChildProcessSpawner.ChildProcessSpawner
    | Digest.Digest
    | FileSystem.FileSystem
    | HttpClient.HttpClient
    | NetService.NetService
    | Path.Path
    | SecureRandom.SecureRandom
  >();

  const requireControlPlane = (controlPlane: SandboxControlPlane | undefined) =>
    controlPlane ? Effect.succeed(controlPlane) : Effect.fail(noControlPlane);

  const resolveLocalOwner = Effect.fn("SandboxService.resolveLocalOwner")(
    function* (): Effect.fn.Return<string | null> {
      const env = yield* HostProcess.Environment;
      const explicitOwner = env.SBX_OWNER?.trim();
      if (explicitOwner) return explicitOwner;
      const username = (yield* HostProcess.Username)?.trim();
      if (username) return username;
      return env.USER?.trim() || env.USERNAME?.trim() || null;
    },
  );

  const resolveExistingCwd = Effect.fn("SandboxService.resolveExistingCwd")(function* (
    projectCwd?: string,
  ): Effect.fn.Return<string | undefined> {
    const trimmed = projectCwd?.trim();
    if (!trimmed) return undefined;
    return yield* fs.stat(trimmed).pipe(
      Effect.map((info) => (info.type === "Directory" ? trimmed : undefined)),
      Effect.orElseSucceed(() => undefined),
    );
  });

  const hasConfiguredSshHost = Effect.fn("SandboxService.hasConfiguredSshHost")(function* (
    sandboxName: string,
  ) {
    const env = yield* HostProcess.Environment;
    const homeDir = yield* HostProcess.HomeDirectory;
    const rawStateDir = env.SBX_STATE_DIR?.trim();
    const stateDir = rawStateDir
      ? rawStateDir.startsWith("~/")
        ? path.join(homeDir, rawStateDir.slice(2))
        : rawStateDir === "~"
          ? homeDir
          : rawStateDir
      : path.join(homeDir, ".local", "state", "sbx");
    const rawHosts = yield* fs
      .readFileString(path.join(stateDir, "ssh", "hosts.json"))
      .pipe(Effect.option);
    if (Option.isNone(rawHosts)) return false;
    const parsed = decodeSshHostsMap(rawHosts.value);
    return Option.isSome(parsed) && Object.hasOwn(parsed.value, `sbx-${sandboxName}`);
  });

  const runBuffered = Effect.fn("SandboxService.runBuffered")(function* (
    binary: string,
    args: ReadonlyArray<string>,
    cwd: string | undefined,
    timeout: "15 seconds" | "30 seconds" | "90 seconds" = SHORT_COMMAND_TIMEOUT,
  ): Effect.fn.Return<BufferedCommandResult, SandboxOperationError> {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(binary, [...args], {
            ...(cwd ? { cwd } : {}),
            extendEnv: true,
            forceKillAfter: "1 second",
          }),
        );
        let stdout = "";
        let stderr = "";
        const readStdout = child.stdout.pipe(
          Stream.decodeText(),
          Stream.runForEach((chunk) =>
            Effect.sync(() => {
              stdout += chunk;
            }),
          ),
        );
        const readStderr = child.stderr.pipe(
          Stream.decodeText(),
          Stream.runForEach((chunk) =>
            Effect.sync(() => {
              stderr += chunk;
            }),
          ),
        );
        const [exitCode] = yield* Effect.all([child.exitCode, readStdout, readStderr], {
          concurrency: "unbounded",
        });
        return { exitCode, stdout, stderr };
      }),
    ).pipe(
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.fail(
            new SandboxOperationError({
              message: `sbx command timed out: ${args.join(" ")}`,
            }),
          ),
      }),
      Effect.mapError((cause) =>
        toOperationError(`Failed to execute sbx ${args.join(" ")}`, cause),
      ),
    );
  });

  const requireBinary = findSbxBinary.pipe(
    Effect.filterOrFail(
      (binary): binary is string => binary !== null,
      () =>
        new SandboxOperationError({
          message:
            "sbxctl CLI (sbx) was not found. Install sbxctl on your PATH (or set SBX_BIN), or set a control plane in Settings → Connections.",
        }),
    ),
  );

  const requestedProvider = (input: SandboxEnsureInput) =>
    Effect.try({
      try: () => requestedSandboxProvider(input),
      catch: (cause) => toOperationError("Invalid provider.", cause),
    });

  const resolveOptionalProfile = (profile: string | undefined) =>
    Effect.try({
      try: () => optionalSandboxProfile(profile),
      catch: (cause) => toOperationError("Invalid sandbox profile.", cause),
    });

  const probeSandboxWorkdir = Effect.fn("SandboxService.probeSandboxWorkdir")(function* (
    binary: string,
    sandboxName: string,
    cwd: string | undefined,
    fallbackRepo: string | null | undefined,
    upOutput: string,
    mode: SandboxEnsureInput["mode"],
  ): Effect.fn.Return<string> {
    const fromUp = extractWorkdirFromUpOutput(upOutput);
    if (fromUp) return fromUp;

    const repoDir = inferRepoDirname(fallbackRepo);
    if (repoDir) return `/work/${repoDir}`;

    if (mode === "new") {
      return "/work/work";
    }

    const probe = yield* runBuffered(
      binary,
      [
        "run",
        sandboxName,
        "--",
        "sh",
        "-c",
        '[ -n "$SBX_WORKDIR" ] && [ -d "$SBX_WORKDIR" ] && { echo "$SBX_WORKDIR"; exit 0; }; for d in /work/*; do [ -d "$d/.git" ] && { echo "$d"; exit 0; }; done; ls -1d /work/* 2>/dev/null | head -n 1',
      ],
      cwd,
      PROBE_WORKDIR_TIMEOUT,
    ).pipe(Effect.orElseSucceed(() => ({ exitCode: 1, stdout: "", stderr: "" })));

    const firstDir = probe.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.startsWith("/"));
    return firstDir || "/work";
  });

  const status = Effect.fn("SandboxService.status")(function* (
    input: SandboxStatusInput,
  ): Effect.fn.Return<SandboxStatusResult, SandboxOperationError> {
    if (input.controlPlane) {
      return yield* fromControlPlanePromise(() =>
        ControlPlaneSandboxes.status(input.controlPlane!),
      );
    }

    const binary = yield* findSbxBinary;
    if (!binary) {
      return NO_SANDBOXES;
    }

    const cwd = yield* resolveExistingCwd(input.projectCwd);
    const currentOwner = yield* resolveLocalOwner();
    const baseLsArgs = input.refresh ? ["ls"] : ["ls", "--local"];
    const [profileRes, lsRes] = yield* Effect.all(
      [
        runBuffered(binary, ["profile", "ls", "--json"], cwd),
        runBuffered(binary, [...baseLsArgs, "--json"], cwd),
      ],
      { concurrency: 2 },
    );

    const combinedProfileOut = `${profileRes.stdout}\n${profileRes.stderr}`;
    const parsedProfiles = parseProfileListOutput(profileRes.stdout);
    const untrusted = parseUntrustedRepoConfig(combinedProfileOut);

    if (profileRes.exitCode !== 0 && parsedProfiles.profiles.length === 0) {
      return {
        available: true,
        sbxPath: binary,
        defaultProfile: null,
        profiles: [],
        sandboxes: [],
        error: untrusted
          ? `Repository sandbox config (${untrusted.file}) is not trusted on this machine. Run \`sbx trust\` first.`
          : lastMeaningfulLines(combinedProfileOut).replace(/^sbx(ctl)?:\s*/gm, "") ||
            "Failed to list sbx profiles.",
        ...(currentOwner ? { currentOwner } : {}),
      };
    }

    const combinedLsOut = `${lsRes.stdout}\n${lsRes.stderr}`;
    const lsUntrusted = untrusted ?? parseUntrustedRepoConfig(combinedLsOut);
    const sandboxes = parseSandboxListOutput(lsRes.stdout, parsedProfiles.profiles);
    const lsError =
      lsRes.exitCode !== 0 && sandboxes.length === 0
        ? lsUntrusted
          ? `Repository sandbox config (${lsUntrusted.file}) is not trusted on this machine. Run \`sbx trust\` first.`
          : lastMeaningfulLines(combinedLsOut).replace(/^sbx(ctl)?:\s*/gm, "") ||
            "Failed to list sbx sandboxes."
        : null;

    return {
      available: true,
      sbxPath: binary,
      defaultProfile: parsedProfiles.defaultProfile,
      profiles: parsedProfiles.profiles,
      ...(parsedProfiles.providers.length > 0 ? { providers: parsedProfiles.providers } : {}),
      sandboxes,
      error: lsError,
      ...(currentOwner ? { currentOwner } : {}),
    };
  });

  const ensure = (
    input: SandboxEnsureInput,
  ): Stream.Stream<SandboxEnsureEvent, SandboxOperationError> =>
    Stream.callback<SandboxEnsureEvent, SandboxOperationError>((queue) => {
      // Per-event queue emission shares the enclosing SandboxService.ensure span.
      const emit = Effect.fnUntraced(function* (event: SandboxEnsureEvent) {
        yield* Queue.offer(queue, event);
      });

      const program = Effect.gen(function* () {
        if (input.controlPlane) {
          const uuid = yield* random.uuidV4();
          yield* fromControlPlanePromise((signal) =>
            ControlPlaneSandboxes.ensure(input.controlPlane!, input, {
              onEvent: (event) => {
                Queue.offerUnsafe(queue, event);
              },
              signal,
              uuid: () => uuid,
            }),
          );
          return;
        }

        yield* emit({
          stage: "checking",
          message: "Checking sbxctl configuration…",
        });

        const binary = yield* requireBinary;
        const cwd = yield* resolveExistingCwd(input.projectCwd);
        const requestedProfile = yield* resolveOptionalProfile(input.profile);
        const provider = input.mode === "new" ? yield* requestedProvider(input) : undefined;
        const initialStatus = yield* status({
          ...(cwd ? { projectCwd: cwd } : {}),
          refresh: false,
        });

        if (initialStatus.error && initialStatus.profiles.length === 0) {
          return yield* new SandboxOperationError({ message: initialStatus.error });
        }

        let sandboxName: string;
        let targetProfile: string | undefined;
        let knownRepo: string | null = input.repo?.trim() || null;
        let existingEntry: (typeof initialStatus.sandboxes)[number] | undefined;

        if (input.mode === "new") {
          const requestedName = input.name?.trim() ?? "";
          if (requestedName.length > 0) {
            const validated = validateSandboxName(requestedName);
            if (!validated) {
              return yield* new SandboxOperationError({
                message:
                  "Sandbox name must start with a letter or digit and contain only lowercase letters, digits, and hyphens (max 31 characters).",
              });
            }
            sandboxName = validated;
          } else {
            sandboxName = generateSandboxName(
              input.nameSeed ?? (yield* random.uuidV4()),
              new Set(initialStatus.sandboxes.map((entry) => entry.name)),
              input.nameStyle,
            );
          }
          targetProfile = requestedProfile ?? (initialStatus.defaultProfile || undefined);
        } else {
          const requestedName = input.name?.trim() ?? "";
          const validated = validateSandboxName(requestedName);
          if (!validated) {
            return yield* new SandboxOperationError({
              message: "Select an existing sandbox to connect.",
            });
          }
          sandboxName = validated;
          existingEntry = initialStatus.sandboxes.find((entry) => entry.name === sandboxName);
          targetProfile =
            existingEntry?.profile ??
            requestedProfile ??
            (initialStatus.defaultProfile || undefined);
          knownRepo = knownRepo ?? existingEntry?.repo ?? null;
        }

        const initialProfileInfo = initialStatus.profiles.find(
          (profile) => profile.name === targetProfile,
        );
        const canSkipUp =
          input.mode === "existing" &&
          existingEntry?.status === "awake" &&
          Boolean(initialProfileInfo?.hasSshPlugin) &&
          !initialProfileInfo?.hasT3Plugin &&
          !initialProfileInfo?.hasS3Plugin &&
          (yield* hasConfiguredSshHost(sandboxName));

        let fullOutput = "";
        let stdoutOutput = "";
        if (canSkipUp) {
          yield* emit({
            stage: "connecting",
            message: `Connecting to "${sandboxName}"…`,
            sandboxName,
            ...(targetProfile ? { profile: targetProfile } : {}),
          });
        } else {
          let currentStage: SandboxEnsureStage = input.mode === "new" ? "creating" : "waking";
          let currentMessage =
            input.mode === "new"
              ? `Creating sandbox "${sandboxName}"…`
              : `Waking sandbox "${sandboxName}"…`;
          yield* emit({
            stage: currentStage,
            message: currentMessage,
            sandboxName,
            ...(targetProfile ? { profile: targetProfile } : {}),
          });

          const upArgs: string[] = [];
          if (targetProfile) {
            upArgs.push("-p", targetProfile);
          }
          upArgs.push("up", sandboxName);
          if (input.mode === "new") {
            if (knownRepo) {
              upArgs.push("--repo", knownRepo);
            }
            const branch = input.branch?.trim();
            if (branch) {
              upArgs.push("--branch", branch);
            }
            if (provider) {
              upArgs.push("--provider", provider);
            }
            if (input.waitSetup) upArgs.push("--wait-setup");
            if (input.skipStart) upArgs.push("--no-start");
            upArgs.push("--tag", `${SANDBOX_CREATED_BY_TAG_KEY}=${SANDBOX_CREATED_BY_TAG_VALUE}`);
          }
          if (initialProfileInfo?.hasT3Plugin && !initialProfileInfo.hasS3Plugin) {
            upArgs.push("--pair");
          }
          upArgs.push("--no-open", "--json");

          // Per-line stdout/stderr parsing shares the enclosing SandboxService.ensure span.
          const handleLine = Effect.fnUntraced(function* (rawLine: string, fromStdout = false) {
            const line = rawLine.trimEnd();
            if (!line.trim()) return;
            if (fromStdout) {
              stdoutOutput += `${line}\n`;
            }
            fullOutput += `${line}\n`;
            if (
              fromStdout &&
              (line.trimStart().startsWith("{") || stdoutOutput.trimStart().startsWith("{"))
            ) {
              return;
            }
            const classified = classifyEnsureLogLine(line, input.mode);
            if (classified) {
              currentStage = classified.stage;
              currentMessage = classified.message;
            }
            yield* emit({
              stage: currentStage,
              message: currentMessage,
              logLine: line,
              sandboxName,
              ...(targetProfile ? { profile: targetProfile } : {}),
            });
          });

          const exitCode = yield* Effect.scoped(
            Effect.gen(function* () {
              const child = yield* spawner
                .spawn(
                  ChildProcess.make(binary, upArgs, {
                    ...(cwd ? { cwd } : {}),
                    extendEnv: true,
                    forceKillAfter: "1 second",
                  }),
                )
                .pipe(
                  Effect.mapError((cause) =>
                    toOperationError(`Failed to start sbx up for ${sandboxName}`, cause),
                  ),
                );
              const readOut = child.stdout.pipe(
                Stream.decodeText(),
                Stream.splitLines,
                Stream.runForEach((line) => handleLine(line, true)),
              );
              const readErr = child.stderr.pipe(
                Stream.decodeText(),
                Stream.splitLines,
                Stream.runForEach((line) => handleLine(line, false)),
              );
              const [code] = yield* Effect.all([child.exitCode, readOut, readErr], {
                concurrency: "unbounded",
              }).pipe(
                Effect.mapError((cause) =>
                  toOperationError(`Failed reading sbx up output for ${sandboxName}`, cause),
                ),
              );
              return code;
            }),
          );

          if (exitCode !== 0) {
            const untrusted = parseUntrustedRepoConfig(fullOutput);
            const detail = untrusted
              ? `Repository sandbox config (${untrusted.file}) is not trusted on this machine. Run \`sbx trust\` first.`
              : lastMeaningfulLines(fullOutput).replace(/^sbx(ctl)?:\s*/gm, "") ||
                `sbx up exited with code ${exitCode}.`;
            return yield* new SandboxOperationError({ message: detail });
          }
        }

        const postStatus =
          initialProfileInfo === undefined
            ? yield* status({
                ...(cwd ? { projectCwd: cwd } : {}),
                refresh: false,
              }).pipe(Effect.orElseSucceed(() => initialStatus))
            : initialStatus;

        const sandboxEntry = postStatus.sandboxes.find((entry) => entry.name === sandboxName);
        const resolvedProfileName = sandboxEntry?.profile ?? targetProfile;
        const profileInfo = postStatus.profiles.find(
          (profile) => profile.name === resolvedProfileName,
        );
        const upJson = parseUpResult(stdoutOutput);
        const sandboxWorkdir =
          upJson.workdir ??
          (yield* probeSandboxWorkdir(
            binary,
            sandboxName,
            cwd,
            knownRepo ?? sandboxEntry?.repo,
            fullOutput,
            input.mode,
          ));

        const sshHost = profileInfo?.hasSshPlugin ? `sbx-${sandboxName}` : null;
        let connection: SandboxConnectionInfo;

        const relayEnvironmentId =
          upJson.s3EnvironmentId ??
          (profileInfo?.hasS3Plugin ? (sandboxEntry?.s3EnvironmentId ?? null) : null);
        const pairingFromUp = extractPairingUrl(fullOutput);

        if (relayEnvironmentId) {
          connection = {
            kind: "relay",
            environmentId: relayEnvironmentId,
            sandboxWorkdir,
          };
        } else if (pairingFromUp) {
          connection = {
            kind: "pairing",
            pairingUrl: pairingFromUp.pairingUrl,
            httpBaseUrl: pairingFromUp.httpBaseUrl,
            sandboxWorkdir,
            sshHost,
          };
        } else if (profileInfo?.hasT3Plugin) {
          yield* emit({
            stage: "connecting",
            message: `Pairing S3 Code with "${sandboxName}"…`,
            sandboxName,
            ...(resolvedProfileName ? { profile: resolvedProfileName } : {}),
          });
          const pairArgs = [
            ...(resolvedProfileName ? ["-p", resolvedProfileName] : []),
            "pair",
            sandboxName,
            "--no-open",
          ];
          const pairRes = yield* runBuffered(binary, pairArgs, cwd);
          const pairOutput = `${pairRes.stdout}\n${pairRes.stderr}`;
          const extracted = extractPairingUrl(pairOutput);
          if (pairRes.exitCode !== 0 || !extracted) {
            return yield* new SandboxOperationError({
              message:
                lastMeaningfulLines(pairOutput).replace(/^sbx(ctl)?:\s*/gm, "") ||
                `Failed to get S3 pairing link for sandbox "${sandboxName}".`,
            });
          }
          connection = {
            kind: "pairing",
            pairingUrl: extracted.pairingUrl,
            httpBaseUrl: extracted.httpBaseUrl,
            sandboxWorkdir,
            sshHost,
          };
        } else if (profileInfo?.hasSshPlugin) {
          const resolvedSshHost = `sbx-${sandboxName}`;
          if (!input.preferServerSshBridge) {
            connection = {
              kind: "ssh",
              sshHost: resolvedSshHost,
              sandboxWorkdir,
            };
          } else {
            yield* emit({
              stage: "connecting",
              message: `Starting S3 server inside "${sandboxName}" over SSH…`,
              sandboxName,
              ...(resolvedProfileName ? { profile: resolvedProfileName } : {}),
            });
            const sshTarget = yield* resolveSshTarget(resolvedSshHost).pipe(
              Effect.provide(runtimeContext),
              Effect.mapError((cause) =>
                toOperationError(`Failed to resolve SSH host ${resolvedSshHost}`, cause),
              ),
            );
            const bootstrap = yield* sshManager
              .ensureEnvironment(sshTarget, { issuePairingToken: true })
              .pipe(
                Effect.provideService(
                  SshPasswordPrompt,
                  SshPasswordPrompt.of({
                    isAvailable: false,
                    request: Effect.fn("SandboxService.sshPasswordPrompt")(() =>
                      Effect.succeed(null),
                    ),
                  }),
                ),
                Effect.provide(runtimeContext),
                Effect.mapError((cause) =>
                  toOperationError(
                    `Failed to bootstrap S3 server over SSH (${resolvedSshHost})`,
                    cause,
                  ),
                ),
              );
            if (!bootstrap.pairingToken) {
              return yield* new SandboxOperationError({
                message: `Connected to ${resolvedSshHost}, but failed to issue an S3 pairing token.`,
              });
            }
            const pairingUrl = setPairingTokenOnUrl(
              new URL("/pair", bootstrap.httpBaseUrl),
              bootstrap.pairingToken,
            ).toString();
            connection = {
              kind: "pairing",
              pairingUrl,
              httpBaseUrl: bootstrap.httpBaseUrl,
              sandboxWorkdir,
              sshHost: resolvedSshHost,
            };
          }
        } else {
          return yield* new SandboxOperationError({
            message: `Profile "${resolvedProfileName ?? "default"}" has none of the [s3], [t3], or [ssh] plugins enabled. Enable one in your sbx config to connect from S3 Code.`,
          });
        }

        yield* emit({
          stage: "ready",
          message: `Sandbox "${sandboxName}" ready`,
          sandboxName,
          ...(resolvedProfileName ? { profile: resolvedProfileName } : {}),
          connection,
        });
        if (Option.isSome(sharedSessions)) {
          yield* sharedSessions.value
            .syncNow(input.projectCwd !== undefined ? { projectCwd: input.projectCwd } : {})
            .pipe(Effect.ignore, Effect.forkDetach);
        }
      });

      return program.pipe(
        Effect.withSpan("SandboxService.ensure"),
        Effect.provide(runtimeContext),
        Effect.matchCauseEffect({
          onFailure: (cause) => Queue.failCause(queue, cause),
          onSuccess: () => Queue.end(queue).pipe(Effect.asVoid),
        }),
      );
    });

  const sleep = Effect.fn("SandboxService.sleep")(function* (input: SandboxSleepInput) {
    if (input.controlPlane) {
      return yield* fromControlPlanePromise((signal) =>
        ControlPlaneSandboxes.sleep(input.controlPlane!, input.name, {
          profile: input.profile,
          signal,
        }),
      );
    }
    const name = validateSandboxName(input.name);
    if (!name) {
      return yield* new SandboxOperationError({ message: `Invalid sandbox name "${input.name}".` });
    }
    const profile = yield* resolveOptionalProfile(input.profile);
    const binary = yield* requireBinary;
    const cwd = yield* resolveExistingCwd(input.projectCwd);
    const res = yield* runBuffered(
      binary,
      [...(profile ? ["-p", profile] : []), "sleep", name, "--json"],
      cwd,
    );
    const output = lastMeaningfulLines(`${res.stderr}\n${res.stdout}`).replace(
      /^sbx(ctl)?:\s*/gm,
      "",
    );
    if (res.exitCode !== 0) {
      return yield* new SandboxOperationError({
        message: output || `Failed to sleep sandbox "${name}".`,
      });
    }
    if (Option.isSome(sharedSessions)) {
      yield* sharedSessions.value
        .syncNow(input.projectCwd !== undefined ? { projectCwd: input.projectCwd } : {})
        .pipe(Effect.ignore, Effect.forkDetach);
    }
    return { ok: true, message: output || `Put "${name}" to sleep.` };
  });

  const remove = Effect.fn("SandboxService.remove")(function* (input: SandboxRemoveInput) {
    if (input.controlPlane) {
      // Always forced: the control plane cannot ask, and the person already did.
      return yield* fromControlPlanePromise((signal) =>
        ControlPlaneSandboxes.remove(input.controlPlane!, input.name, true, {
          profile: input.profile,
          tree: input.tree,
          signal,
        }),
      );
    }
    const name = validateSandboxName(input.name);
    if (!name) {
      return yield* new SandboxOperationError({ message: `Invalid sandbox name "${input.name}".` });
    }
    const profile = yield* resolveOptionalProfile(input.profile);
    const binary = yield* requireBinary;
    const cwd = yield* resolveExistingCwd(input.projectCwd);
    const args = [
      ...(profile ? ["-p", profile] : []),
      "rm",
      name,
      ...(input.force ? ["--force"] : []),
      ...(input.tree ? ["--tree"] : []),
      "--json",
    ];
    const res = yield* runBuffered(binary, args, cwd);
    const output = lastMeaningfulLines(`${res.stderr}\n${res.stdout}`).replace(
      /^sbx(ctl)?:\s*/gm,
      "",
    );
    if (res.exitCode !== 0) {
      return yield* new SandboxOperationError({
        message: output || `Failed to remove sandbox "${name}".`,
      });
    }
    return { ok: true, message: output || `Removed sandbox "${name}".` };
  });

  const runPluginAction = Effect.fn("SandboxService.runPluginAction")(function* (
    input: SandboxRunPluginActionInput,
  ) {
    if (input.controlPlane) {
      return yield* fromControlPlanePromise((signal) =>
        ControlPlaneSandboxes.runPluginAction(
          input.controlPlane!,
          {
            name: input.name,
            command: input.command,
            profile: input.profile,
            tree: input.tree,
          },
          { signal },
        ),
      );
    }
    const name = validateSandboxName(input.name);
    if (!name) {
      return yield* new SandboxOperationError({ message: `Invalid sandbox name "${input.name}".` });
    }
    const command = yield* Effect.try({
      try: () => ControlPlaneSandboxes.validatePluginCommandName(input.command),
      catch: (error) =>
        new SandboxOperationError({
          message:
            error instanceof Error ? error.message : `Invalid plugin command "${input.command}".`,
        }),
    });
    const profile = yield* resolveOptionalProfile(input.profile);
    const binary = yield* requireBinary;
    const cwd = yield* resolveExistingCwd(input.projectCwd);
    const args = [
      ...(profile ? ["-p", profile] : []),
      command,
      name,
      ...(input.tree ? ["--tree"] : []),
      "--json",
    ];
    const res = yield* runBuffered(binary, args, cwd);
    const output = lastMeaningfulLines(`${res.stderr}\n${res.stdout}`).replace(
      /^sbx(ctl)?:\s*/gm,
      "",
    );
    if (res.exitCode !== 0) {
      return yield* new SandboxOperationError({
        message: output || `Failed to run ${command} on "${name}".`,
      });
    }
    return { ok: true, message: output || `Completed ${command} on "${name}".` };
  });

  const linkTicket = Effect.fn("SandboxService.linkTicket")(function* (input: SandboxRemoveInput) {
    if (input.controlPlane) {
      return yield* fromControlPlanePromise(() =>
        ControlPlaneSandboxes.linkTicket(input.controlPlane!, input.name, {
          profile: input.profile,
        }),
      );
    }
    const name = validateSandboxName(input.name);
    if (!name) {
      return yield* new SandboxOperationError({ message: `Invalid sandbox name "${input.name}".` });
    }
    const profile = yield* resolveOptionalProfile(input.profile);
    const binary = yield* requireBinary;
    const cwd = yield* resolveExistingCwd(input.projectCwd);
    const res = yield* runBuffered(
      binary,
      [...(profile ? ["-p", profile] : []), "t3-link", "ticket", name, "--json"],
      cwd,
      "90 seconds",
    );
    if (res.exitCode === SBX_UNKNOWN_COMMAND_EXIT) return null;
    const ticket = res.exitCode === 0 ? parseLinkTicket(res.stdout) : null;
    if (!ticket) {
      return yield* new SandboxOperationError({
        message:
          lastMeaningfulLines(res.stderr).replace(/^sbx(ctl)?:\s*/gm, "") ||
          `Could not get a link ticket for "${name}".`,
      });
    }
    return ticket;
  });

  const profileSettings = Effect.fn("SandboxService.profileSettings")(function* (
    input: SandboxProfileSettingsInput,
  ) {
    const controlPlane = yield* requireControlPlane(input.controlPlane);
    return yield* fromControlPlanePromise(() =>
      ControlPlaneSandboxes.profileSettings(controlPlane, input.profile),
    );
  });

  const setProfileSetting = Effect.fn("SandboxService.setProfileSetting")(function* (
    input: SandboxSetProfileSettingInput,
  ) {
    const problem = profileSettingNameProblem(input.setting);
    if (problem) return yield* new SandboxOperationError({ message: problem });
    const controlPlane = yield* requireControlPlane(input.controlPlane);
    return yield* fromControlPlanePromise(() =>
      ControlPlaneSandboxes.setProfileSetting(controlPlane, input),
    );
  });

  const createProfile = Effect.fn("SandboxService.createProfile")(function* (
    input: SandboxCreateProfileInput,
  ) {
    const controlPlane = yield* requireControlPlane(input.controlPlane);
    return yield* fromControlPlanePromise(() =>
      ControlPlaneSandboxes.createProfile(controlPlane, input),
    );
  });

  const removeProfile = Effect.fn("SandboxService.removeProfile")(function* (
    input: SandboxRemoveProfileInput,
  ) {
    const controlPlane = yield* requireControlPlane(input.controlPlane);
    return yield* fromControlPlanePromise(() =>
      ControlPlaneSandboxes.removeProfile(controlPlane, input.name),
    );
  });

  const team = Effect.fn("SandboxService.team")(function* (input: SandboxTeamInput) {
    const controlPlane = yield* requireControlPlane(input.controlPlane);
    return yield* fromControlPlanePromise(() => ControlPlaneSandboxes.team(controlPlane));
  });

  const addTeamMember = Effect.fn("SandboxService.addTeamMember")(function* (
    input: SandboxAddTeamMemberInput,
  ) {
    const controlPlane = yield* requireControlPlane(input.controlPlane);
    return yield* fromControlPlanePromise(() =>
      ControlPlaneSandboxes.addTeamMember(controlPlane, input),
    );
  });

  const removeTeamMember = Effect.fn("SandboxService.removeTeamMember")(function* (
    input: SandboxRemoveTeamMemberInput,
  ) {
    const controlPlane = yield* requireControlPlane(input.controlPlane);
    return yield* fromControlPlanePromise(() =>
      ControlPlaneSandboxes.removeTeamMember(controlPlane, input.email),
    );
  });

  return SandboxService.of({
    status,
    ensure,
    sleep,
    remove,
    runPluginAction,
    linkTicket,
    profileSettings,
    setProfileSetting,
    createProfile,
    removeProfile,
    team,
    addTeamMember,
    removeTeamMember,
  });
});

const makeLayer = Layer.effect(SandboxService, make).pipe(
  Layer.provide(
    SshEnvironmentManager.layer({
      resolveCliRunner: Effect.succeed({
        archiveVersion: serverPackageJson.version,
      }),
    }).pipe(Layer.provide(SshPasswordPrompt.disabledLayer)),
  ),
  Layer.provide(NetService.layer),
);
