import {
  type SandboxActionResult,
  type SandboxBuildBaseImageEvent,
  type SandboxBuildBaseImageInput,
  type SandboxBuildBaseImageStage,
  type SandboxConnectionInfo,
  type SandboxControlPlane,
  type SandboxProfileSettingsInput,
  type SandboxProfileSettingsResult,
  type SandboxSetProfileSettingInput,
  type SandboxEnsureEvent,
  type SandboxEnsureInput,
  type SandboxEnsureStage,
  SandboxOperationError,
  type SandboxRemoveInput,
  type SandboxSleepInput,
  type SandboxStatusInput,
  type SandboxStatusResult,
  type SandboxTrustRepoInput,
  T3_PROJECT_FILE_NAME,
  type T3ProjectFile,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { setPairingTokenOnUrl } from "@t3tools/shared/remote";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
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
import {
  classifyEnsureLogLine,
  extractPairingUrl,
  extractWorkdirFromUpOutput,
  generateSandboxName,
  inferRepoDirname,
  parseProfileListOutput,
  parseSandboxListOutput,
  parseUntrustedRepoConfig,
  validateSandboxName,
} from "./SandboxCliParser.ts";
import { resolveSbxBinary } from "./resolveSbxBinary.ts";
import {
  ControlPlane,
  controlPlaneError,
  parseProfileHistory,
  parseProfileSettingsDocument,
  parseUpResult,
} from "./SandboxControlPlane.ts";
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

function lastMeaningfulLines(output: string, maxLines = 6): string {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.slice(-maxLines).join("\n");
}

const isSandboxOperationError = Schema.is(SandboxOperationError);
const decodeSshHostsMap = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeBuildImageResult = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      imageId: Schema.String,
      prebuilt: Schema.optional(Schema.Boolean),
    }),
  ),
);

function parseBuildImageOutput(stdout: string) {
  const trimmed = stdout.trim();
  const direct = decodeBuildImageResult(trimmed);
  if (Option.isSome(direct)) {
    return direct;
  }
  const lastBrace = trimmed.lastIndexOf("{");
  if (lastBrace >= 0) {
    return decodeBuildImageResult(trimmed.slice(lastBrace));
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

  const readProjectFileSandboxDefaults = Effect.fn("SandboxService.readProjectFileSandboxDefaults")(
    function* (cwd: string | undefined): Effect.fn.Return<T3ProjectFile | null> {
      if (!cwd) return null;
      const contents = yield* fs
        .readFileString(path.join(cwd, T3_PROJECT_FILE_NAME))
        .pipe(Effect.orElseSucceed(() => null));
      if (contents === null) return null;
      return parseT3ProjectFile(contents);
    },
  );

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
  const requestedProvider = (input: SandboxEnsureInput) => {
    const provider = input.provider?.trim() ?? "";
    if (!provider) return Effect.undefined;
    return /^[a-z][a-z0-9-]{0,31}$/.test(provider)
      ? Effect.succeed(provider)
      : Effect.fail(new SandboxOperationError({ message: `"${provider}" is not a provider.` }));
  };

  const statusViaControlPlane = Effect.fn("SandboxService.statusViaControlPlane")(function* (
    controlPlane: SandboxControlPlane,
  ): Effect.fn.Return<SandboxStatusResult, SandboxOperationError> {
    const [profileRes, lsRes] = yield* Effect.all(
      [
        ControlPlane.call(controlPlane, { argv: ["profile", "ls", "--json"] }),
        ControlPlane.call(controlPlane, { argv: ["ls", "--json"] }),
      ],
      { concurrency: 2 },
    );
    const parsedProfiles = parseProfileListOutput(profileRes.stdout);
    if (profileRes.exit !== 0 && parsedProfiles.profiles.length === 0) {
      return {
        available: true,
        sbxPath: controlPlane.url,
        defaultProfile: null,
        untrustedRepoConfig: null,
        profiles: [],
        sandboxes: [],
        error: controlPlaneError(profileRes, "Failed to list the control plane's profiles."),
      };
    }
    const sandboxes = parseSandboxListOutput(lsRes.stdout, parsedProfiles.profiles);
    return {
      available: true,
      sbxPath: controlPlane.url,
      defaultProfile: parsedProfiles.defaultProfile,
      untrustedRepoConfig: null,
      profiles: parsedProfiles.profiles,
      sandboxes,
      error:
        lsRes.exit !== 0 && sandboxes.length === 0
          ? controlPlaneError(lsRes, "Failed to list the control plane's sandboxes.")
          : null,
    };
  });

  const ensureViaControlPlane = Effect.fn("SandboxService.ensureViaControlPlane")(function* (
    input: SandboxEnsureInput,
    controlPlane: SandboxControlPlane,
    emit: (event: SandboxEnsureEvent) => Effect.Effect<void>,
    emitNow: (event: SandboxEnsureEvent) => void,
  ): Effect.fn.Return<void, SandboxOperationError> {
    const initialStatus = yield* statusViaControlPlane(controlPlane);
    let sandboxName: string;
    let profile: string | undefined;
    let knownRepo: string | null = input.repo?.trim() || null;
    if (input.mode === "new") {
      const requested = input.name?.trim() ?? "";
      if (requested.length > 0) {
        const validated = validateSandboxName(requested);
        if (!validated) {
          return yield* new SandboxOperationError({
            message:
              "Sandbox name must start with a letter or digit and contain only lowercase letters, digits, and hyphens (max 31 characters).",
          });
        }
        sandboxName = validated;
      } else {
        const hex = (yield* random.uuidV4()).replace(/-/g, "").slice(0, 4);
        sandboxName = generateSandboxName(knownRepo ?? undefined, hex);
      }
      profile = input.profile?.trim() || initialStatus.defaultProfile || undefined;
    } else {
      const validated = validateSandboxName(input.name?.trim() ?? "");
      if (!validated) {
        return yield* new SandboxOperationError({
          message: "Select an existing sandbox to connect.",
        });
      }
      sandboxName = validated;
      const existing = initialStatus.sandboxes.find((entry) => entry.name === sandboxName);
      profile =
        existing?.profile ?? (input.profile?.trim() || initialStatus.defaultProfile || undefined);
      knownRepo = knownRepo ?? existing?.repo ?? null;
    }

    let stage: SandboxEnsureStage = input.mode === "new" ? "creating" : "waking";
    let message =
      input.mode === "new"
        ? `Creating sandbox "${sandboxName}"…`
        : `Waking sandbox "${sandboxName}"…`;
    const where = { sandboxName, ...(profile ? { profile } : {}) };
    yield* emit({ stage, message, ...where });

    const argv = ["up", sandboxName];
    if (input.mode === "new") {
      if (knownRepo) argv.push("--repo", knownRepo);
      const branch = input.branch?.trim();
      if (branch) argv.push("--branch", branch);
      const provider = yield* requestedProvider(input);
      if (provider) argv.push("--provider", provider);
    }
    argv.push("--no-open", "--json");

    // What it says while it works, as it comes.
    const result = yield* ControlPlane.run(controlPlane, { profile, argv }, (line) => {
      const classified = classifyEnsureLogLine(line, input.mode);
      if (classified) {
        stage = classified.stage;
        message = classified.message;
      }
      emitNow({ stage, message, logLine: line, ...where });
    });
    if (result.exit !== 0) {
      return yield* new SandboxOperationError({
        message: controlPlaneError(result, `sbx up exited with code ${result.exit}.`),
      });
    }
    const made = parseUpResult(result.stdout);
    if (!made.s3EnvironmentId) {
      return yield* new SandboxOperationError({
        message: `"${sandboxName}" is up, but it is not linked to your S3 Connect account: the profile needs [s3], and the control plane an S3 account for you.`,
      });
    }
    const repoDir = inferRepoDirname(knownRepo);
    const connection: SandboxConnectionInfo = {
      kind: "relay",
      environmentId: made.s3EnvironmentId,
      sandboxWorkdir: made.workdir ?? (repoDir ? `/work/${repoDir}` : "/work"),
    };
    yield* emit({
      stage: "connecting",
      message: `Connecting to "${sandboxName}" through S3 Connect…`,
      ...where,
    });
    yield* emit({
      stage: "ready",
      message: `Sandbox "${sandboxName}" ready`,
      ...where,
      connection,
    });
  });

  /** sleep and rm: long enough that only the streamed request outlasts the proxies in front. */
  const actViaControlPlane = Effect.fn("SandboxService.actViaControlPlane")(function* (
    controlPlane: SandboxControlPlane,
    argv: ReadonlyArray<string>,
    done: string,
    failed: string,
  ): Effect.fn.Return<SandboxActionResult, SandboxOperationError> {
    const result = yield* ControlPlane.run(controlPlane, { argv }, () => {});
    if (result.exit !== 0) {
      return yield* new SandboxOperationError({ message: controlPlaneError(result, failed) });
    }
    return {
      ok: true,
      message: lastMeaningfulLines(result.stderr, 2).replace(/^sbx:\s*/gm, "") || done,
    };
  });

  const noControlPlane = new SandboxOperationError({
    message: "A profile's settings are kept by a control plane: set one in Settings → Connections.",
  });

  const profileSettings = Effect.fn("SandboxService.profileSettings")(function* (
    input: SandboxProfileSettingsInput,
  ): Effect.fn.Return<SandboxProfileSettingsResult, SandboxOperationError> {
    if (!input.controlPlane) return yield* noControlPlane;
    const [result, history] = yield* Effect.all(
      [
        ControlPlane.call(input.controlPlane, {
          profile: input.profile,
          argv: ["profile", "settings", input.profile, "--json"],
        }),
        // Older control planes have no history: that is no history, not a failure.
        ControlPlane.call(input.controlPlane, {
          profile: input.profile,
          argv: ["profile", "history", input.profile, "--json"],
        }).pipe(Effect.orElseSucceed(() => null)),
      ],
      { concurrency: 2 },
    );
    if (result.exit !== 0) {
      return yield* new SandboxOperationError({
        message: controlPlaneError(result, `Could not read ${input.profile}'s settings.`),
      });
    }
    const parsed = parseProfileSettingsDocument(result.stdout);
    return {
      profile: input.profile,
      settings: parsed.settings,
      ...(parsed.admin !== undefined ? { admin: parsed.admin } : {}),
      history: history && history.exit === 0 ? parseProfileHistory(history.stdout) : [],
    };
  });

  const setProfileSetting = Effect.fn("SandboxService.setProfileSetting")(function* (
    input: SandboxSetProfileSettingInput,
  ): Effect.fn.Return<SandboxActionResult, SandboxOperationError> {
    // SECTION.KEY, or a profile's own top-level setting such as provider.
    if (!/^[\w-]+(\.[\w.-]+)?$/.test(input.setting)) {
      return yield* new SandboxOperationError({
        message: `"${input.setting}" is not a setting (SECTION.KEY).`,
      });
    }
    const argv =
      input.value === null
        ? ["profile", "unset", input.profile, input.setting, "--json"]
        : ["profile", "set", input.profile, input.setting, "--", input.value, "--json"];
    if (!input.controlPlane) return yield* noControlPlane;
    const result = yield* ControlPlane.call(input.controlPlane, { profile: input.profile, argv });
    if (result.exit !== 0) {
      return yield* new SandboxOperationError({
        message: controlPlaneError(result, `Could not change ${input.setting}.`),
      });
    }
    const told = lastMeaningfulLines(result.stderr, 1).replace(/^sbx:\s*/gm, "");
    return {
      ok: true,
      message:
        told ||
        (input.value === null
          ? `${input.setting} is the team's again.`
          : `${input.setting} is now yours.`),
    };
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
        (res) => res.exitCode === 0 && res.stdout.trim().startsWith("["),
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
        yield* emit({
          stage: "checking",
          message: "Checking sbxctl configuration…",
        });

        if (input.controlPlane) {
          return yield* ensureViaControlPlane(input, input.controlPlane, emit, (event) => {
            Queue.offerUnsafe(queue, event);
          });
        }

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
          if (input.mode === "new" && targetProfile) {
            upArgs.push("-p", targetProfile);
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
            const projectFile = yield* readProjectFileSandboxDefaults(cwd);
            const explicitBaseImage = input.baseImage?.trim() ?? "";
            const effectiveBaseImage =
              explicitBaseImage || projectFile?.sandboxBaseImage?.trim() || "";
            const isPrebuilt = Boolean(explicitBaseImage && input.baseImagePrebuilt);
            const effectiveImageCommands = (
              input.imageCommands && input.imageCommands.length > 0
                ? input.imageCommands
                : (projectFile?.sandboxImageCommands ?? [])
            )
              .map((cmd) => cmd.trim())
              .filter((cmd) => cmd.length > 0);
            if (isPrebuilt) {
              upArgs.push("--prebuilt-image", effectiveBaseImage);
            } else {
              if (effectiveBaseImage) {
                upArgs.push("--base-image", effectiveBaseImage);
              }
              for (const cmd of effectiveImageCommands) {
                upArgs.push("--image-cmd", cmd);
              }
            }
          }
          if (initialProfileInfo?.hasT3Plugin) {
            upArgs.push("--pair");
          }
          upArgs.push("--no-open");

          const handleLine = Effect.fn("SandboxService.ensure.handleLine")(function* (
            rawLine: string,
          ) {
            const line = rawLine.trimEnd();
            if (!line.trim()) return;
            fullOutput += `${line}\n`;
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
                Stream.runForEach(handleLine),
              );
              const readErr = child.stderr.pipe(
                Stream.decodeText(),
                Stream.splitLines,
                Stream.runForEach(handleLine),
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
        const sandboxWorkdir = yield* probeSandboxWorkdir(
          binary,
          sandboxName,
          cwd,
          knownRepo ?? sandboxEntry?.repo,
          fullOutput,
          input.mode,
        );

        const sshHost = profileInfo?.hasSshPlugin ? `sbx-${sandboxName}` : null;
        let connection: SandboxConnectionInfo;

        const pairingFromUp = extractPairingUrl(fullOutput);
        if (pairingFromUp) {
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
            message: `Profile "${resolvedProfileName ?? "default"}" has neither the [ssh] nor [t3] plugin enabled. Enable [ssh] enabled = true (or [t3] enabled = true) in ~/.config/sbx/config.toml to connect from S3 Code.`,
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
        const projectFile = yield* readProjectFileSandboxDefaults(cwd);

        const profile = input.profile?.trim();
        const baseImage = input.baseImage?.trim() || projectFile?.sandboxBaseImage?.trim() || "";
        const imageCommands = (
          input.imageCommands && input.imageCommands.length > 0
            ? input.imageCommands
            : (projectFile?.sandboxImageCommands ?? [])
        )
          .map((cmd) => cmd.trim())
          .filter((cmd) => cmd.length > 0);

        const args: string[] = [];
        if (profile) {
          args.push("-p", profile);
        }
        args.push("image", input.mode);
        if (baseImage) {
          args.push("--base-image", baseImage);
        }
        for (const cmd of imageCommands) {
          args.push("--image-cmd", cmd);
        }
        if (input.mode === "bake") {
          const repo = input.repo?.trim();
          const branch = input.branch?.trim();
          const setupCmd = input.setupCmd?.trim();
          if (repo) {
            args.push("--repo", repo);
          }
          if (branch) {
            args.push("--branch", branch);
          }
          if (setupCmd) {
            args.push("--setup-cmd", setupCmd);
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
    if (input.controlPlane) {
      return yield* actViaControlPlane(
        input.controlPlane,
        ["sleep", name, "--json"],
        `Put "${name}" to sleep.`,
        `Failed to sleep sandbox "${name}".`,
      );
    }
    const binary = yield* requireBinary;
    const cwd = yield* resolveExistingCwd(input.projectCwd);
    const res = yield* runBuffered(binary, ["sleep", name], cwd);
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
    if (input.controlPlane) {
      return yield* actViaControlPlane(
        input.controlPlane,
        ["rm", name, "--force", "--json"],
        `Removed sandbox "${name}".`,
        `Failed to remove sandbox "${name}".`,
      );
    }
    const binary = yield* requireBinary;
    const cwd = yield* resolveExistingCwd(input.projectCwd);
    const args = ["rm", name, ...(input.force ? ["--force"] : [])];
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
