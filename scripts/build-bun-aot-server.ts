import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { DEFAULT_OPENCONNECT_RELAY_URL } from "@t3tools/shared/relayUrl";
import { resolveCommandPath } from "@t3tools/shared/shell";

import {
  CLI_RUNTIME_EXTERNAL_PREFIXES,
  CURSOR_RUNTIME_DEPENDENCIES,
} from "./lib/cli-external-packages.ts";
import { loadRepoEnv } from "./lib/public-config.ts";
import { resolveTaggedSourceVersion } from "./lib/tagged-source-version.ts";

const TELEMETRY_CHANNELS = ["stable", "nightly", "preview", "dev"] as const;

export class BunAotBuildError extends Schema.TaggedError<BunAotBuildError>()("BunAotBuildError", {
  step: Schema.String,
  detail: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    return `Bun AOT server build failed (${this.step}): ${this.detail}`;
  }
}

const ServerManifest = Schema.Struct({
  version: Schema.String,
});
const decodeServerManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(ServerManifest));
const decodeUnknownJsonObject = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

function formatIndentedJson(value: Readonly<Record<string, unknown>>): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function encodeDefineString(value: string): string {
  return JSON.stringify(value);
}

function encodeDefineJson(value: Readonly<Record<string, string>>): string {
  return JSON.stringify(value);
}

function resolveBunExternalArgs(): Array<string> {
  const args: Array<string> = [];
  for (const prefix of CLI_RUNTIME_EXTERNAL_PREFIXES) {
    args.push("--external", prefix.endsWith("/") ? `${prefix}*` : prefix);
  }
  for (const name of CURSOR_RUNTIME_DEPENDENCIES) {
    args.push("--external", name, "--external", `${name}/*`);
  }
  return args;
}

export function buildBunAotCompileArgs(input: {
  readonly outfile: string;
  readonly defines: Readonly<Record<string, string>>;
}): ReadonlyArray<string> {
  const defineArgs = Object.entries(input.defines).flatMap(([key, value]) => [
    "--define",
    `${key}=${value}`,
  ]);
  return [
    "build",
    "--compile",
    "--aot",
    "--aot-allow-code-from-disk",
    "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig",
    "--no-compile-autoload-tsconfig",
    "--no-compile-autoload-package-json",
    "./src/bin.ts",
    "--outfile",
    input.outfile,
    ...resolveBunExternalArgs(),
    ...defineArgs,
  ];
}

const runCaptured = Effect.fn("bunAot.runCaptured")(function* (
  command: ChildProcess.StandardCommand,
  step: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner
    .spawn(command)
    .pipe(
      Effect.mapError((cause) => new BunAotBuildError({ step, detail: "spawn failed", cause })),
    );
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      Stream.mkString(Stream.decodeText(child.stdout)),
      Stream.mkString(Stream.decodeText(child.stderr)),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  ).pipe(
    Effect.mapError(
      (cause) => new BunAotBuildError({ step, detail: "output collection failed", cause }),
    ),
  );
  return { stdout, stderr, exitCode };
});

export const resolveBunBinary = Effect.fn("bunAot.resolveBunBinary")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const onPath = yield* resolveCommandPath("bun");
  if (onPath !== null) return Option.some(onPath);

  const homeDir = yield* HostProcess.HomeDirectory;
  const fallback = path.join(homeDir, ".local/bin/bun");
  return (yield* fs.exists(fallback).pipe(Effect.orElseSucceed(() => false)))
    ? Option.some(fallback)
    : Option.none<string>();
});

export const buildBunAotServer = Effect.fn("bunAot.buildBunAotServer")(function* (input: {
  readonly repoRoot: string;
  readonly outfile: string;
  readonly buildVersion?: string;
  readonly targetArch?: "arm64" | "x64";
  readonly telemetryChannel?: string;
  readonly verbose?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const hostPlatform = yield* HostProcess.Platform;
  const hostArch = yield* HostProcess.Architecture;

  if (input.targetArch !== undefined && hostArch !== input.targetArch) {
    return yield* new BunAotBuildError({
      step: "host-arch",
      detail: `Bun AOT build for ${input.targetArch} requires a matching host architecture (got ${hostArch}).`,
    });
  }

  const bunOption = yield* resolveBunBinary();
  if (Option.isNone(bunOption)) {
    return yield* new BunAotBuildError({
      step: "resolve-bun",
      detail: "bun binary was not found on PATH or at ~/.local/bin/bun.",
    });
  }

  const serverDir = path.join(input.repoRoot, "apps/server");
  const serverManifestPath = path.join(serverDir, "package.json");
  const manifestRaw = yield* fs.readFileString(serverManifestPath);
  const manifest = yield* decodeServerManifest(manifestRaw).pipe(
    Effect.mapError(
      (cause) =>
        new BunAotBuildError({
          step: "read-manifest",
          detail: `Invalid ${serverManifestPath}`,
          cause,
        }),
    ),
  );

  const effectiveVersion =
    input.buildVersion?.trim() || resolveTaggedSourceVersion(input.repoRoot, manifest.version);
  const telemetryChannel =
    input.telemetryChannel?.trim() || env.T3CODE_TELEMETRY_CHANNEL?.trim() || "dev";
  if (!TELEMETRY_CHANNELS.includes(telemetryChannel as (typeof TELEMETRY_CHANNELS)[number])) {
    return yield* new BunAotBuildError({
      step: "telemetry-channel",
      detail: `T3CODE_TELEMETRY_CHANNEL must be one of ${TELEMETRY_CHANNELS.join(", ")}, got "${telemetryChannel}".`,
    });
  }

  const cliBuildChannel = /^[^-+]+-(?:nightly|preview)\./.test(effectiveVersion)
    ? "nightly"
    : "latest";
  const sourceDir = path.join(serverDir, "src");
  const rawAssetFiles = (yield* fs.readDirectory(sourceDir, { recursive: true }).pipe(
    Effect.mapError(
      (cause) =>
        new BunAotBuildError({
          step: "read-raw-assets",
          detail: `Failed to list ${sourceDir}`,
          cause,
        }),
    ),
  ))
    .map((entry) => entry.replaceAll("\\", "/"))
    .filter((entry) => /\.raw\.(?:html|js|mjs|cjs)$/.test(entry))
    .toSorted();
  if (rawAssetFiles.length === 0) {
    return yield* new BunAotBuildError({
      step: "read-raw-assets",
      detail: `No *.raw.{html,js,mjs,cjs} files found under ${sourceDir}`,
    });
  }
  const serverAssets = Object.fromEntries(
    yield* Effect.forEach(rawAssetFiles, (file) =>
      fs.readFileString(path.join(sourceDir, file)).pipe(
        Effect.map((text) => [file, text] as const),
        Effect.mapError(
          (cause) =>
            new BunAotBuildError({
              step: "read-raw-assets",
              detail: `Failed to read ${path.join(sourceDir, file)}`,
              cause,
            }),
        ),
      ),
    ),
  );
  const piMcpExtensionPath = path.join(
    input.repoRoot,
    "packages/provider-pi/src/server/mcpExtension.ts",
  );
  const piMcpExtensionSource = yield* fs.readFileString(piMcpExtensionPath).pipe(
    Effect.mapError(
      (cause) =>
        new BunAotBuildError({
          step: "read-pi-extension",
          detail: `Failed to read ${piMcpExtensionPath}`,
          cause,
        }),
    ),
  );
  const repoEnv = loadRepoEnv({ baseEnv: env, repoRoot: input.repoRoot });
  const defines = {
    __T3CODE_SERVER_ASSETS__: encodeDefineJson(serverAssets),
    __T3CODE_PI_MCP_EXTENSION__: encodeDefineString(piMcpExtensionSource),
    __T3CODE_BUILD_CHANNEL__: encodeDefineString(cliBuildChannel),
    __T3CODE_TELEMETRY_CHANNEL__: encodeDefineString(telemetryChannel),
    __T3CODE_BUILD_RELAY_URL__: encodeDefineString(
      repoEnv.T3CODE_RELAY_URL?.trim() || DEFAULT_OPENCONNECT_RELAY_URL,
    ),
    __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_URL__: encodeDefineString(
      repoEnv.T3CODE_RELAY_CLIENT_OTLP_TRACES_URL?.trim() ?? "",
    ),
    __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_DATASET__: encodeDefineString(
      repoEnv.T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET?.trim() ?? "",
    ),
    __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_TOKEN__: encodeDefineString(
      repoEnv.T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN?.trim() ?? "",
    ),
  };

  const resolvedOutfile = path.resolve(input.repoRoot, input.outfile);
  yield* fs.makeDirectory(path.dirname(resolvedOutfile), { recursive: true });
  yield* fs.remove(resolvedOutfile, { force: true });

  const needsManifestOverride = manifest.version !== effectiveVersion;
  yield* Effect.acquireUseRelease(
    Effect.gen(function* () {
      if (!needsManifestOverride) return;
      const parsed = yield* decodeUnknownJsonObject(manifestRaw).pipe(
        Effect.mapError(
          (cause) =>
            new BunAotBuildError({
              step: "parse-manifest",
              detail: `Invalid JSON in ${serverManifestPath}`,
              cause,
            }),
        ),
      );
      yield* fs.writeFileString(
        serverManifestPath,
        formatIndentedJson({ ...parsed, version: effectiveVersion }),
      );
    }),
    () =>
      Effect.gen(function* () {
        const result = yield* runCaptured(
          ChildProcess.make(
            bunOption.value,
            buildBunAotCompileArgs({ outfile: resolvedOutfile, defines }),
            {
              cwd: serverDir,
              stdout: input.verbose ? "inherit" : "pipe",
              stderr: input.verbose ? "inherit" : "pipe",
            },
          ),
          "bun-compile-aot",
        );
        if (result.exitCode !== 0) {
          return yield* new BunAotBuildError({
            step: "bun-compile-aot",
            detail:
              `${result.stderr}\n${result.stdout}`.trim() ||
              `exited with status ${result.exitCode}`,
          });
        }
      }),
    (_resource, exit) =>
      needsManifestOverride
        ? fs.writeFileString(serverManifestPath, manifestRaw).pipe(
            Effect.catch((cause) =>
              Exit.isFailure(exit)
                ? Effect.logError(cause)
                : Effect.fail(
                    new BunAotBuildError({
                      step: "restore-manifest",
                      detail: `Failed to restore ${serverManifestPath}`,
                      cause,
                    }),
                  ),
            ),
          )
        : Effect.void,
  );

  yield* fs.chmod(resolvedOutfile, 0o755);

  if (hostPlatform === "darwin") {
    const signResult = yield* runCaptured(
      ChildProcess.make("codesign", ["--force", "--sign", "-", resolvedOutfile], {
        stdout: "pipe",
        stderr: "pipe",
      }),
      "codesign-sign",
    );
    if (signResult.exitCode !== 0) {
      return yield* new BunAotBuildError({
        step: "codesign-sign",
        detail: signResult.stderr.trim() || `exited with status ${signResult.exitCode}`,
      });
    }

    const verifyResult = yield* runCaptured(
      ChildProcess.make("codesign", ["--verify", "--strict", resolvedOutfile], {
        stdout: "pipe",
        stderr: "pipe",
      }),
      "codesign-verify",
    );
    if (verifyResult.exitCode !== 0) {
      return yield* new BunAotBuildError({
        step: "codesign-verify",
        detail: verifyResult.stderr.trim() || `exited with status ${verifyResult.exitCode}`,
      });
    }

    const lipoResult = yield* runCaptured(
      ChildProcess.make("lipo", ["-archs", resolvedOutfile], {
        stdout: "pipe",
        stderr: "pipe",
      }),
      "lipo-archs",
    );
    const expectedArch = (input.targetArch ?? hostArch) === "arm64" ? "arm64" : "x86_64";
    if (lipoResult.exitCode !== 0 || lipoResult.stdout.trim() !== expectedArch) {
      return yield* new BunAotBuildError({
        step: "lipo-archs",
        detail: `expected ${expectedArch}, got "${lipoResult.stdout.trim()}" (${lipoResult.stderr.trim()})`,
      });
    }
  }

  const versionProbe = yield* runCaptured(
    ChildProcess.make(resolvedOutfile, ["--version"], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...env, NO_COLOR: "1" },
    }),
    "version-probe",
  );
  const actualVersion = versionProbe.stdout.trim();
  const expectedVersionOutput = `t3 v${effectiveVersion}`;
  if (versionProbe.exitCode !== 0 || actualVersion !== expectedVersionOutput) {
    return yield* new BunAotBuildError({
      step: "version-probe",
      detail: `expected "${expectedVersionOutput}", got "${actualVersion}" (exit ${versionProbe.exitCode}, stderr: ${versionProbe.stderr.trim()})`,
    });
  }

  const stat = yield* fs.stat(resolvedOutfile);
  yield* Effect.log(
    `[bun-aot] Built ${resolvedOutfile} (${String(stat.size)} bytes, ${actualVersion}).`,
  );
  return resolvedOutfile;
});
