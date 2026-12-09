import {
  SANDBOX_CREATED_BY_TAG_KEY,
  SANDBOX_CREATED_BY_TAG_VALUE,
  type SandboxActionResult,
  type SandboxAddTeamMemberInput,
  type SandboxBuildBaseImageEvent,
  type SandboxBuildBaseImageInput,
  type SandboxBuildBaseImageStage,
  type SandboxConnectionInfo,
  type SandboxControlPlane,
  type SandboxCreateProfileInput,
  type SandboxProfileSettingsInput,
  type SandboxProfileSettingsResult,
  type SandboxRemoveProfileInput,
  type SandboxRemoveTeamMemberInput,
  type SandboxSetDefaultProfileInput,
  type SandboxSetProfileSettingInput,
  type SandboxEnsureEvent,
  type SandboxEnsureInput,
  type SandboxEnsureStage,
  SandboxOperationError,
  type SandboxRemoveInput,
  type SandboxSleepInput,
  type SandboxStatusInput,
  type SandboxStatusResult,
  type SandboxTeamInput,
  type SandboxTeamResult,
  type SandboxTrustRepoInput,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { setPairingTokenOnUrl } from "@t3tools/shared/remote";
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
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import serverPackageJson from "../../package.json" with { type: "json" };
import * as ControlPlaneSandboxes from "@t3tools/shared/sandbox/controlPlaneSandboxes";
import {
  lastMeaningfulLines,
  optionalSandboxProfile,
  profileSettingNameProblem,
  requestedSandboxProvider,
} from "@t3tools/shared/sandbox/controlPlaneSandboxes";
import {
  classifyEnsureLogLine,
  extractPairingUrl,
  extractWorkdirFromUpOutput,
  generateSandboxName,
  inferRepoDirname,
  parseProfileListOutput,
  parseSandboxListOutput,
  parseUntrustedRepoConfig,
  validateProfileName,
  validateSandboxName,
} from "./SandboxCliParser.ts";
import { resolveSbxBinary } from "./resolveSbxBinary.ts";
import { fromControlPlanePromise, parseUpResult } from "./SandboxControlPlane.ts";
import * as SharedSessionStore from "../sharedSessions/SharedSessionStore.ts";

export interface SandboxServiceShape {
  readonly status: (
    input: SandboxStatusInput,
  ) => Effect.Effect<SandboxStatusResult, SandboxOperationError>;
  readonly ensure: (
    input: SandboxEnsureInput,
  ) => Stream.Stream<SandboxEnsureEvent, SandboxOperationError>;
  readonly buildBaseImage: (
    input: SandboxBuildBaseImageInput,
  ) => Stream.Stream<SandboxBuildBaseImageEvent, SandboxOperationError>;
  readonly sleep: (
    input: SandboxSleepInput,
  ) => Effect.Effect<SandboxActionResult, SandboxOperationError>;
  readonly remove: (
    input: SandboxRemoveInput,
  ) => Effect.Effect<SandboxActionResult, SandboxOperationError>;
  readonly trustRepo: (
    input: SandboxTrustRepoInput,
  ) => Effect.Effect<SandboxActionResult, SandboxOperationError>;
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
  readonly setDefaultProfile: (
    input: SandboxSetDefaultProfileInput,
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

export class SandboxService extends Context.Service<SandboxService, SandboxServiceShape>()(
  "t3/sandbox/SandboxService",
) {
  static readonly layer = Layer.suspend(() => makeLayer);
}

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
const decodeBuildImageResult = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({
        image: Schema.String,
        prebuilt: Schema.optional(Schema.Boolean),
      }),
      Schema.Struct({
        imageId: Schema.String,
        prebuilt: Schema.optional(Schema.Boolean),
      }),
    ]),
  ),
);

function parseBuildImageOutput(
  stdout: string,
): Option.Option<{ readonly imageId: string; readonly prebuilt?: boolean | undefined }> {
  const normalize = (
    decoded: Option.Option<
      | { readonly image: string; readonly prebuilt?: boolean | undefined }
      | { readonly imageId: string; readonly prebuilt?: boolean | undefined }
    >,
  ) =>
    Option.map(decoded, (value) => ({
      imageId: "image" in value ? value.image : value.imageId,
      prebuilt: value.prebuilt,
    }));
  const trimmed = stdout.trim();
  const direct = normalize(decodeBuildImageResult(trimmed));
  if (Option.isSome(direct)) {
    return direct;
  }
  const lastBrace = trimmed.lastIndexOf("{");
  if (lastBrace >= 0) {
    return normalize(decodeBuildImageResult(trimmed.slice(lastBrace)));
  }
  return Option.none();
}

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

  const resolveExistingCwd = (projectCwd?: string): Effect.Effect<string | undefined> => {
    const trimmed = projectCwd?.trim();
    if (!trimmed) return Effect.undefined;
    return fs.stat(trimmed).pipe(
      Effect.map((info) => (info.type === "Directory" ? trimmed : undefined)),
      Effect.orElseSucceed(() => undefined),
    );
  };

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

  const runBuffered = (
    binary: string,
    args: ReadonlyArray<string>,
    cwd: string | undefined,
    timeout: "15 seconds" | "30 seconds" = SHORT_COMMAND_TIMEOUT,
  ): Effect.Effect<BufferedCommandResult, SandboxOperationError> =>
    Effect.scoped(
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

  const requireBinary = findSbxBinary.pipe(
    Effect.filterOrFail(
      (binary): binary is string => binary !== null,
      () =>
        new SandboxOperationError({
          message: "sbxctl CLI (sbx) was not found. Install sbxctl on your PATH or set SBX_BIN.",
        }),
    ),
  );

  /** The provider asked for a new sandbox, if any: a name as `sbx up --provider` takes it. */
  const requestedProvider = (input: SandboxEnsureInput) =>
    Effect.try({
      try: () => requestedSandboxProvider(input),
      catch: (cause) => toOperationError("Invalid provider.", cause),
    });

  /** The profile asked for a sandbox command, if any, validated before building CLI args. */
  const resolveOptionalProfile = (profile: string | undefined) =>
    Effect.try({
      try: () => optionalSandboxProfile(profile),
      catch: (cause) => toOperationError("Invalid sandbox profile.", cause),
    });

  // With a control plane, each operation is the shared one (`@t3tools/shared/sandbox`), which
  // the mobile app also runs on its own.
  const statusViaControlPlane = (controlPlane: SandboxControlPlane) =>
    fromControlPlanePromise(() => ControlPlaneSandboxes.status(controlPlane)).pipe(
      Effect.withSpan("SandboxService.statusViaControlPlane"),
    );

  const ensureViaControlPlane = Effect.fn("SandboxService.ensureViaControlPlane")(function* (
    input: SandboxEnsureInput,
    controlPlane: SandboxControlPlane,
    emitNow: (event: SandboxEnsureEvent) => void,
  ): Effect.fn.Return<void, SandboxOperationError> {
    const uuid = yield* random.uuidV4();
    yield* fromControlPlanePromise((signal) =>
      ControlPlaneSandboxes.ensure(controlPlane, input, {
        onEvent: emitNow,
        signal,
        uuid: () => uuid,
      }),
    );
  });

  const noControlPlane = new SandboxOperationError({
    message: "A profile's settings are kept by a control plane: set one in Settings → Connections.",
  });

  const profileSettings = Effect.fn("SandboxService.profileSettings")(function* (
    input: SandboxProfileSettingsInput,
  ): Effect.fn.Return<SandboxProfileSettingsResult, SandboxOperationError> {
    const controlPlane = input.controlPlane;
    if (!controlPlane) return yield* noControlPlane;
    return yield* fromControlPlanePromise(() =>
      ControlPlaneSandboxes.profileSettings(controlPlane, input.profile),
    );
  });

  const setProfileSetting = Effect.fn("SandboxService.setProfileSetting")(function* (
    input: SandboxSetProfileSettingInput,
  ): Effect.fn.Return<SandboxActionResult, SandboxOperationError> {
    const problem = profileSettingNameProblem(input.setting);
    if (problem) return yield* new SandboxOperationError({ message: problem });
    const controlPlane = input.controlPlane;
    if (!controlPlane) return yield* noControlPlane;
    return yield* fromControlPlanePromise(() =>
      ControlPlaneSandboxes.setProfileSetting(controlPlane, input),
    );
  });

  const createProfile = Effect.fn("SandboxService.createProfile")(function* (
    input: SandboxCreateProfileInput,
  ): Effect.fn.Return<SandboxActionResult, SandboxOperationError> {
    const controlPlane = input.controlPlane;
    if (!controlPlane) return yield* noControlPlane;
    return yield* fromControlPlanePromise(() =>
      ControlPlaneSandboxes.createProfile(controlPlane, input),
    );
  });

  const removeProfile = Effect.fn("SandboxService.removeProfile")(function* (
    input: SandboxRemoveProfileInput,
  ): Effect.fn.Return<SandboxActionResult, SandboxOperationError> {
    const controlPlane = input.controlPlane;
    if (!controlPlane) return yield* noControlPlane;
    return yield* fromControlPlanePromise(() =>
      ControlPlaneSandboxes.removeProfile(controlPlane, input.name),
    );
  });

  const setDefaultProfile = Effect.fn("SandboxService.setDefaultProfile")(function* (
    input: SandboxSetDefaultProfileInput,
  ): Effect.fn.Return<SandboxActionResult, SandboxOperationError> {
    const name = validateProfileName(input.profile);
    if (!name) {
      return yield* new SandboxOperationError({
        message: `Invalid profile name "${input.profile}".`,
      });
    }
    if (input.controlPlane) {
      return yield* new SandboxOperationError({
        message:
          "A control plane does not store a personal default profile; choose your default in Settings instead.",
      });
    }
    const binary = yield* requireBinary;
    const cwd = yield* resolveExistingCwd(input.projectCwd);
    const res = yield* runBuffered(binary, ["profile", "default", name, "--json"], cwd);
    if (res.exitCode !== 0) {
      const output = lastMeaningfulLines(`${res.stderr}\n${res.stdout}`).replace(
        /^sbx(ctl)?:\s*/gm,
        "",
      );
      return yield* new SandboxOperationError({
        message: output || `Failed to set default sandbox profile "${name}".`,
      });
    }
    return {
      ok: true,
      message:
        lastMeaningfulLines(res.stderr, 1).replace(/^sbx(ctl)?:\s*/gm, "") ||
        `Default sandbox profile set to "${name}".`,
    };
  });

  const team = Effect.fn("SandboxService.team")(function* (
    input: SandboxTeamInput,
  ): Effect.fn.Return<SandboxTeamResult, SandboxOperationError> {
    const controlPlane = input.controlPlane;
    if (!controlPlane) return yield* noControlPlane;
    return yield* fromControlPlanePromise(() => ControlPlaneSandboxes.team(controlPlane));
  });

  const addTeamMember = Effect.fn("SandboxService.addTeamMember")(function* (
    input: SandboxAddTeamMemberInput,
  ): Effect.fn.Return<SandboxActionResult, SandboxOperationError> {
    const controlPlane = input.controlPlane;
    if (!controlPlane) return yield* noControlPlane;
    return yield* fromControlPlanePromise(() =>
      ControlPlaneSandboxes.addTeamMember(controlPlane, input),
    );
  });

  const removeTeamMember = Effect.fn("SandboxService.removeTeamMember")(function* (
    input: SandboxRemoveTeamMemberInput,
  ): Effect.fn.Return<SandboxActionResult, SandboxOperationError> {
    const controlPlane = input.controlPlane;
    if (!controlPlane) return yield* noControlPlane;
    return yield* fromControlPlanePromise(() =>
      ControlPlaneSandboxes.removeTeamMember(controlPlane, input.email),
    );
  });

  const status = Effect.fn("SandboxService.status")(function* (
    input: SandboxStatusInput,
  ): Effect.fn.Return<SandboxStatusResult, SandboxOperationError> {
    if (input.controlPlane) return yield* statusViaControlPlane(input.controlPlane);
    const binary = yield* findSbxBinary;
    if (!binary) {
      return {
        available: false,
        sbxPath: null,
        defaultProfile: null,
        untrustedRepoConfig: null,
        profiles: [],
        sandboxes: [],
        error: null,
      };
    }

    const cwd = yield* resolveExistingCwd(input.projectCwd);

    const baseLsArgs = input.refresh ? ["ls"] : ["ls", "--local"];
    const fetchProfiles = runBuffered(binary, ["profile", "ls", "--json"], cwd).pipe(
      Effect.filterOrElse(
        (res) => res.exitCode === 0 && res.stdout.trim().startsWith("{"),
        () => runBuffered(binary, ["profile", "ls"], cwd),
      ),
    );
    const fetchSandboxes = runBuffered(binary, [...baseLsArgs, "--json"], cwd).pipe(
      Effect.filterOrElse(
        (res) => {
          const trimmed = res.stdout.trim();
          return res.exitCode === 0 && (trimmed.startsWith("[") || trimmed.startsWith("{"));
        },
        () => runBuffered(binary, baseLsArgs, cwd),
      ),
    );
    const [profileRes, lsRes] = yield* Effect.all([fetchProfiles, fetchSandboxes], {
      concurrency: 2,
    });

    const combinedProfileOut = `${profileRes.stdout}\n${profileRes.stderr}`;
    const parsedProfiles = parseProfileListOutput(profileRes.stdout);
    let untrustedRepoConfig =
      parsedProfiles.untrustedRepoConfig ?? parseUntrustedRepoConfig(combinedProfileOut);

    if (profileRes.exitCode !== 0 && parsedProfiles.profiles.length === 0) {
      return {
        available: true,
        sbxPath: binary,
        defaultProfile: null,
        untrustedRepoConfig,
        profiles: [],
        sandboxes: [],
        error: lastMeaningfulLines(combinedProfileOut) || "Failed to list sbx profiles.",
      };
    }

    const combinedLsOut = `${lsRes.stdout}\n${lsRes.stderr}`;
    if (!untrustedRepoConfig) {
      untrustedRepoConfig = parseUntrustedRepoConfig(combinedLsOut);
    }

    const sandboxes = parseSandboxListOutput(lsRes.stdout, parsedProfiles.profiles);
    const lsError =
      lsRes.exitCode !== 0 && sandboxes.length === 0
        ? lastMeaningfulLines(combinedLsOut) || "Failed to list sbx sandboxes."
        : null;

    return {
      available: true,
      sbxPath: binary,
      defaultProfile: parsedProfiles.defaultProfile,
      untrustedRepoConfig,
      profiles: parsedProfiles.profiles,
      sandboxes,
      error: lsError,
    };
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
        'for d in /work/*; do [ -d "$d/.git" ] && { echo "$d"; exit 0; }; done; ls -1d /work/* 2>/dev/null | head -n 1',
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

  const ensure = (
    input: SandboxEnsureInput,
  ): Stream.Stream<SandboxEnsureEvent, SandboxOperationError> =>
    Stream.callback<SandboxEnsureEvent, SandboxOperationError>((queue) => {
      const emit = (event: SandboxEnsureEvent) => Queue.offer(queue, event).pipe(Effect.asVoid);

      const program = Effect.gen(function* () {
        if (input.controlPlane) {
          // The shared operation says `checking` first, as below.
          return yield* ensureViaControlPlane(input, input.controlPlane, (event) => {
            Queue.offerUnsafe(queue, event);
          });
        }

        yield* emit({
          stage: "checking",
          message: "Checking sbxctl configuration…",
        });

        const binary = yield* requireBinary;
        const cwd = yield* resolveExistingCwd(input.projectCwd);
        const initialStatus = yield* status({
          ...(input.projectCwd !== undefined ? { projectCwd: input.projectCwd } : {}),
          refresh: false,
        });

        if (initialStatus.untrustedRepoConfig) {
          return yield* new SandboxOperationError({
            message: `Repository sandbox config (${initialStatus.untrustedRepoConfig.file}) is not trusted on this machine. Trust .sbxctl first before starting a sandbox.`,
          });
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
            const hex = (yield* random.uuidV4()).replace(/-/g, "").slice(0, 4);
            sandboxName = generateSandboxName(
              knownRepo ?? (cwd ? path.basename(cwd) : undefined),
              hex,
            );
          }
          targetProfile = input.profile?.trim() || initialStatus.defaultProfile || undefined;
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
            (input.profile?.trim() || initialStatus.defaultProfile || undefined);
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

          const upProfile = yield* resolveOptionalProfile(
            input.mode === "new"
              ? targetProfile
              : (existingEntry?.profile ?? (input.profile?.trim() || undefined)),
          );
          const upArgs: string[] = [];
          if (upProfile) {
            upArgs.push("-p", upProfile);
          }
          upArgs.push("up", sandboxName);
          if (input.mode === "new") {
            if (knownRepo) {
              upArgs.push("--repo", knownRepo);
            }
            const provider = yield* requestedProvider(input);
            if (provider) {
              upArgs.push("--provider", provider);
            }
            const branch = input.branch?.trim();
            if (branch) {
              upArgs.push("--branch", branch);
            }
            upArgs.push("--tag", `${SANDBOX_CREATED_BY_TAG_KEY}=${SANDBOX_CREATED_BY_TAG_VALUE}`);
          }
          if (initialProfileInfo?.hasT3Plugin) {
            upArgs.push("--pair");
          }
          upArgs.push("--no-open", "--json");

          const handleLine = Effect.fn("SandboxService.ensure.handleLine")(function* (
            rawLine: string,
            fromStdout = false,
          ) {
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
              ? `Repository sandbox config (${untrusted.file}) is not trusted on this machine. Trust .sbxctl first.`
              : lastMeaningfulLines(fullOutput) || `sbx up exited with code ${exitCode}.`;
            return yield* new SandboxOperationError({ message: detail });
          }
        }

        const postStatus =
          initialProfileInfo === undefined
            ? yield* status({
                ...(input.projectCwd !== undefined ? { projectCwd: input.projectCwd } : {}),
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

        const pairingFromUp = extractPairingUrl(fullOutput);
        const relayEnvironmentId =
          upJson.s3EnvironmentId ??
          (profileInfo?.hasS3Plugin ? (sandboxEntry?.s3EnvironmentId ?? null) : null);
        if (pairingFromUp) {
          connection = {
            kind: "pairing",
            pairingUrl: pairingFromUp.pairingUrl,
            httpBaseUrl: pairingFromUp.httpBaseUrl,
            sandboxWorkdir,
            sshHost,
          };
        } else if (relayEnvironmentId) {
          connection = {
            kind: "relay",
            environmentId: relayEnvironmentId,
            sandboxWorkdir,
          };
        } else if (profileInfo?.hasT3Plugin) {
          yield* emit({
            stage: "connecting",
            message: `Pairing S3 Code with "${sandboxName}"…`,
            sandboxName,
            ...(resolvedProfileName ? { profile: resolvedProfileName } : {}),
          });
          const pairRes = yield* runBuffered(binary, ["pair", sandboxName, "--no-open"], cwd);
          const pairOutput = `${pairRes.stdout}\n${pairRes.stderr}`;
          const extracted = extractPairingUrl(pairOutput);
          if (pairRes.exitCode !== 0 || !extracted) {
            return yield* new SandboxOperationError({
              message:
                lastMeaningfulLines(pairOutput) ||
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
            message: `Profile "${resolvedProfileName ?? "default"}" has none of the [ssh], [t3], or [s3] plugins enabled. Enable one in your sbx config to connect from S3 Code.`,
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
            .syncNow({ projectCwd: input.projectCwd })
            .pipe(Effect.ignore, Effect.forkDetach);
        }
      });

      return program.pipe(
        Effect.provide(runtimeContext),
        Effect.matchCauseEffect({
          onFailure: (cause) => Queue.failCause(queue, cause),
          onSuccess: () => Queue.end(queue).pipe(Effect.asVoid),
        }),
      );
    });

  const buildBaseImage = (
    input: SandboxBuildBaseImageInput,
  ): Stream.Stream<SandboxBuildBaseImageEvent, SandboxOperationError> =>
    Stream.callback<SandboxBuildBaseImageEvent, SandboxOperationError>((queue) => {
      const emit = (event: SandboxBuildBaseImageEvent) =>
        Queue.offer(queue, event).pipe(Effect.asVoid);

      const program = Effect.gen(function* () {
        yield* emit({
          stage: "preparing",
          message:
            input.mode === "bake"
              ? "Preparing repository and dependency image bake…"
              : "Preparing custom base image build…",
        });

        const binary = yield* requireBinary;
        const cwd = yield* resolveExistingCwd(input.projectCwd);

        const profile = input.profile?.trim();
        const args: string[] = [];
        if (profile) {
          args.push("-p", profile);
        }
        args.push("image", input.mode);
        if (input.mode === "bake") {
          const repo = input.repo?.trim();
          const branch = input.branch?.trim();
          if (repo) {
            args.push("--repo", repo);
          }
          if (branch) {
            args.push("--branch", branch);
          }
        }
        args.push("--json");

        let stdoutBuffer = "";
        let stderrBuffer = "";
        const activeStage: SandboxBuildBaseImageStage =
          input.mode === "bake" ? "baking" : "building";

        yield* emit({
          stage: activeStage,
          message:
            input.mode === "bake"
              ? "Baking image with repository and setup steps…"
              : "Building custom base image…",
        });

        const handleStderrLine = Effect.fn("SandboxService.buildBaseImage.handleStderrLine")(
          function* (rawLine: string) {
            const line = rawLine.trimEnd();
            if (!line.trim()) return;
            stderrBuffer += `${line}\n`;
            const stripped = line.replace(/^sbx:\s*/i, "").trim();
            yield* emit({
              stage: activeStage,
              message:
                stripped || (input.mode === "bake" ? "Baking base image…" : "Building base image…"),
              logLine: line,
            });
          },
        );

        const exitCode = yield* Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawner
              .spawn(
                ChildProcess.make(binary, args, {
                  ...(cwd ? { cwd } : {}),
                  extendEnv: true,
                  forceKillAfter: "1 second",
                }),
              )
              .pipe(
                Effect.mapError((cause) =>
                  toOperationError(`Failed to start sbx image ${input.mode}`, cause),
                ),
              );
            const readOut = child.stdout.pipe(
              Stream.decodeText(),
              Stream.runForEach((chunk) =>
                Effect.sync(() => {
                  stdoutBuffer += chunk;
                }),
              ),
            );
            const readErr = child.stderr.pipe(
              Stream.decodeText(),
              Stream.splitLines,
              Stream.runForEach(handleStderrLine),
            );
            const [code] = yield* Effect.all([child.exitCode, readOut, readErr], {
              concurrency: "unbounded",
            }).pipe(
              Effect.mapError((cause) =>
                toOperationError(`Failed reading sbx image ${input.mode} output`, cause),
              ),
            );
            return code;
          }),
        );

        if (exitCode !== 0) {
          const detail =
            lastMeaningfulLines(`${stderrBuffer}\n${stdoutBuffer}`) ||
            `sbx image ${input.mode} exited with code ${exitCode}.`;
          return yield* new SandboxOperationError({ message: detail });
        }

        const parsed = parseBuildImageOutput(stdoutBuffer);
        if (Option.isNone(parsed) || parsed.value.imageId.trim().length === 0) {
          return yield* new SandboxOperationError({
            message:
              lastMeaningfulLines(`${stderrBuffer}\n${stdoutBuffer}`) ||
              `sbx image ${input.mode} completed without returning an imageId.`,
          });
        }

        yield* emit({
          stage: "ready",
          message: `Built image ${parsed.value.imageId}`,
          imageId: parsed.value.imageId,
          prebuilt: parsed.value.prebuilt ?? true,
        });
      });

      return program.pipe(
        Effect.provide(runtimeContext),
        Effect.matchCauseEffect({
          onFailure: (cause) => Queue.failCause(queue, cause),
          onSuccess: () => Queue.end(queue).pipe(Effect.asVoid),
        }),
      );
    });

  const sleep = Effect.fn("SandboxService.sleep")(function* (
    input: SandboxSleepInput,
  ): Effect.fn.Return<SandboxActionResult, SandboxOperationError> {
    const name = validateSandboxName(input.name);
    if (!name) {
      return yield* new SandboxOperationError({ message: `Invalid sandbox name "${input.name}".` });
    }
    const profile = yield* resolveOptionalProfile(input.profile);
    const controlPlane = input.controlPlane;
    if (controlPlane) {
      return yield* fromControlPlanePromise((signal) =>
        ControlPlaneSandboxes.sleep(controlPlane, name, {
          ...(profile ? { profile } : {}),
          signal,
        }),
      );
    }
    const binary = yield* requireBinary;
    const cwd = yield* resolveExistingCwd(input.projectCwd);
    const res = yield* runBuffered(
      binary,
      [...(profile ? ["-p", profile] : []), "sleep", name],
      cwd,
    );
    const output = lastMeaningfulLines(`${res.stdout}\n${res.stderr}`);
    if (res.exitCode !== 0) {
      return yield* new SandboxOperationError({
        message: output || `Failed to sleep sandbox "${name}".`,
      });
    }
    if (Option.isSome(sharedSessions)) {
      yield* sharedSessions.value
        .syncNow({ projectCwd: input.projectCwd })
        .pipe(Effect.ignore, Effect.forkDetach);
    }
    return { ok: true, message: output || `Put "${name}" to sleep.` };
  });

  const remove = Effect.fn("SandboxService.remove")(function* (
    input: SandboxRemoveInput,
  ): Effect.fn.Return<SandboxActionResult, SandboxOperationError> {
    const name = validateSandboxName(input.name);
    if (!name) {
      return yield* new SandboxOperationError({ message: `Invalid sandbox name "${input.name}".` });
    }
    const profile = yield* resolveOptionalProfile(input.profile);
    const controlPlane = input.controlPlane;
    if (controlPlane) {
      // Always forced: the control plane cannot ask, and the person already did.
      return yield* fromControlPlanePromise((signal) =>
        ControlPlaneSandboxes.remove(controlPlane, name, true, {
          ...(profile ? { profile } : {}),
          signal,
        }),
      );
    }
    const binary = yield* requireBinary;
    const cwd = yield* resolveExistingCwd(input.projectCwd);
    const args = [
      ...(profile ? ["-p", profile] : []),
      "rm",
      name,
      ...(input.force ? ["--force"] : []),
    ];
    const res = yield* runBuffered(binary, args, cwd);
    const output = lastMeaningfulLines(`${res.stdout}\n${res.stderr}`);
    if (res.exitCode !== 0) {
      return yield* new SandboxOperationError({
        message: output || `Failed to remove sandbox "${name}".`,
      });
    }
    return { ok: true, message: output || `Removed sandbox "${name}".` };
  });

  const trustRepo = Effect.fn("SandboxService.trustRepo")(function* (
    input: SandboxTrustRepoInput,
  ): Effect.fn.Return<SandboxActionResult, SandboxOperationError> {
    const binary = yield* requireBinary;
    const cwd = yield* resolveExistingCwd(input.projectCwd);
    if (!cwd) {
      return yield* new SandboxOperationError({
        message: `Project directory does not exist: ${input.projectCwd}`,
      });
    }
    const args = [
      "trust",
      ...(input.baseProfile?.trim() ? ["--base", input.baseProfile.trim()] : []),
    ];
    const res = yield* runBuffered(binary, args, cwd);
    const output = lastMeaningfulLines(`${res.stdout}\n${res.stderr}`);
    if (res.exitCode !== 0) {
      return yield* new SandboxOperationError({
        message: output || "Failed to trust repository .sbxctl configuration.",
      });
    }
    return { ok: true, message: output || "Trusted repository .sbxctl configuration." };
  });

  return SandboxService.of({
    status,
    ensure,
    buildBaseImage,
    sleep,
    remove,
    trustRepo,
    profileSettings,
    setProfileSetting,
    createProfile,
    removeProfile,
    setDefaultProfile,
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
