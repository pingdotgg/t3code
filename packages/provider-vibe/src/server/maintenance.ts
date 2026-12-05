import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import {
  homebrewOwnershipFromCommandPath,
  isNixStoreCommandPath,
  makeManualOnlyProviderMaintenanceCapabilities,
  makeProviderMaintenanceCapabilities,
  normalizeCommandPath,
  resolveHomebrewProviderMaintenance,
  resolveMacPortsOwner,
  resolveMiseProviderMaintenance,
  runProviderMaintenanceProbe,
  type ProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilitiesResolver,
} from "@t3tools/provider-core/server/maintenanceResolver";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { VIBE_PROVIDER } from "./appServerSupport.ts";
import {
  isUnconstrainedVibeUvReceipt,
  pipxOwnsCommandPath,
  VIBE_PYPI_PACKAGE_NAME,
} from "./maintenanceParsing.ts";

const PYPI_URL = `https://pypi.org/pypi/${VIBE_PYPI_PACKAGE_NAME}/json`;
const UV_UPGRADE_COMMAND = `uv tool upgrade ${VIBE_PYPI_PACKAGE_NAME}`;
const decodePypiProject = Schema.decodeUnknownOption(
  Schema.Struct({
    info: Schema.Struct({ version: Schema.String }),
    urls: Schema.Array(Schema.Struct({ yanked: Schema.Boolean })),
  }),
);

export const fetchLatestVibeVersionFromPypi = Effect.fn(
  "VibeMaintenance.fetchLatestVibeVersionFromPypi",
)(function* (): Effect.fn.Return<string | null, never, HttpClient.HttpClient> {
  const client = yield* HttpClient.HttpClient;
  const payload = yield* client.execute(HttpClientRequest.get(PYPI_URL)).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.json),
    Effect.timeoutOption(Duration.seconds(4)),
    Effect.orElseSucceed(() => Option.none<unknown>()),
  );
  if (Option.isNone(payload)) return null;
  const project = Option.getOrNull(decodePypiProject(payload.value));
  const version = project?.info.version;
  return version && /^\d+\.\d+\.\d+$/.test(version) && project.urls.some((file) => !file.yanked)
    ? version
    : null;
});

const UV_CUSTOM_SOURCE_ENV = [
  "UV_CONFIG_FILE",
  "UV_CONSTRAINT",
  "UV_DEFAULT_INDEX",
  "UV_EXCLUDE_NEWER",
  "UV_EXCLUDE_NEWER_PACKAGE",
  "UV_EXTRA_INDEX_URL",
  "UV_FIND_LINKS",
  "UV_INDEX",
  "UV_INDEX_URL",
  "UV_NO_INDEX",
  "UV_OVERRIDE",
  "UV_PRERELEASE",
  "UV_RESOLUTION",
];

export const makeVibeMaintenanceResolver = (
  pypiLookup: Effect.Effect<string | null>,
): ProviderMaintenanceCapabilitiesResolver => ({
  resolve: Effect.fn("VibeMaintenance.resolve")(function* (context) {
    const provider = VIBE_PROVIDER;
    const manual = (input?: {
      readonly installPath?: string;
      readonly manualCommand?: string;
      readonly lookupLatestVersion?: Effect.Effect<string | null>;
    }): ProviderMaintenanceCapabilities =>
      makeManualOnlyProviderMaintenanceCapabilities({
        provider,
        packageName: null,
        ...input,
      });

    if (context === null) {
      return manual();
    }

    const commandPaths = [context.resolvedCommandPath, context.realCommandPath];
    // A mise shim or wrapper is recognized as mise-owned, but no mise tool installs Vibe, so it stays manual.
    if (
      yield* resolveMiseProviderMaintenance({ provider, packageName: null }, undefined, context)
    ) {
      return manual({ installPath: context.realCommandPath });
    }
    // The Nix store is read-only, so no updater can replace a binary that lives there.
    if (commandPaths.some(isNixStoreCommandPath)) {
      return manual({ installPath: context.realCommandPath });
    }
    const macPortsName = yield* resolveMacPortsOwner(context);
    if (macPortsName !== null) {
      return manual({
        installPath: context.realCommandPath,
        ...(macPortsName ? { manualCommand: `sudo port upgrade ${macPortsName}` } : {}),
      });
    }
    const homebrew = homebrewOwnershipFromCommandPath(context.realCommandPath);
    if (homebrew !== null) {
      if (homebrew.name !== VIBE_PYPI_PACKAGE_NAME) {
        return manual({ installPath: context.realCommandPath });
      }
      const brew = yield* resolveHomebrewProviderMaintenance(
        { provider, packageName: null },
        homebrew,
        context,
      );
      return brew ?? manual({ installPath: context.realCommandPath });
    }

    const env = { ...(yield* HostProcess.Environment), ...context.env };
    const uvPath = yield* resolveCommandPath("uv", { env });
    if (uvPath !== null && context.platform !== "win32") {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const toolDirOutput = yield* runProviderMaintenanceProbe(
        uvPath,
        ["tool", "dir"],
        context.env,
        [0],
        5_000,
      );
      const toolDir = toolDirOutput?.trim();
      if (toolDir && path.isAbsolute(toolDir)) {
        const realToolDir = yield* fileSystem
          .realPath(toolDir)
          .pipe(Effect.orElseSucceed(() => null));
        if (realToolDir !== null) {
          const installDir = path.join(realToolDir, VIBE_PYPI_PACKAGE_NAME);
          if (context.realCommandPath === path.join(installDir, "bin", "vibe-app-server")) {
            const receipt = yield* fileSystem
              .readFileString(path.join(installDir, "uv-receipt.toml"))
              .pipe(Effect.orElseSucceed(() => null));
            // uv upgrades retain the requirement and resolver options from installation.
            if (
              receipt === null ||
              !isUnconstrainedVibeUvReceipt(receipt) ||
              UV_CUSTOM_SOURCE_ENV.some((key) => env[key])
            ) {
              return manual({
                installPath: context.realCommandPath,
                manualCommand: UV_UPGRADE_COMMAND,
              });
            }
            // `vibe update` requires a terminal. Call its installer directly from T3.
            return makeProviderMaintenanceCapabilities({
              provider,
              packageName: null,
              updateExecutable: uvPath,
              updateArgs: ["tool", "upgrade", VIBE_PYPI_PACKAGE_NAME],
              updateLockKey: `uv-tool:${normalizeCommandPath(realToolDir)}`,
              updateCommand: UV_UPGRADE_COMMAND,
              env: context.env,
              lookupLatestVersion: pypiLookup,
            });
          }
        }
      }
    }

    if (pipxOwnsCommandPath(context.realCommandPath, context.env)) {
      return manual({
        installPath: context.realCommandPath,
        manualCommand: `pipx upgrade ${VIBE_PYPI_PACKAGE_NAME}`,
        lookupLatestVersion: pypiLookup,
      });
    }
    // pip, a project venv, or a standalone binary: ambiguous owner, manual update only.
    return manual({
      installPath: context.realCommandPath,
      lookupLatestVersion: pypiLookup,
    });
  }),
});
