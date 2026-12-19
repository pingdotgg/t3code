import type {
  EnvironmentId,
  ExecutionEnvironmentPlatformOs,
  ServerConfig,
  ServerInstallation,
  ServerSelfUpdateCapability,
} from "@t3tools/contracts";
import type { ServerUpdateState } from "@t3tools/client-runtime/state/server";
import { cliInstallVersionCommand, isForkOrPrBuildVersion } from "@t3tools/shared/cliRelease";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import * as Schema from "effect/Schema";
import { mSource, msg } from "gt-react";

import { APP_VERSION } from "./branding";
import { getLocalStorageItem, setLocalStorageItem } from "./hooks/useLocalStorage";
import type { MessageResolver } from "./i18n/messages";

export interface VersionMismatch {
  readonly clientVersion: string;
  readonly serverVersion: string;
  readonly hint: string;
}

const VERSION_MISMATCH_DISMISSALS_STORAGE_KEY = "t3code:version-mismatch-dismissals:v1";

const dismissedServerUpdateFailures = new WeakSet<ServerUpdateState>();

export function isServerUpdateFailureDismissed(state: ServerUpdateState): boolean {
  return state.status === "failed" && dismissedServerUpdateFailures.has(state);
}

export function dismissServerUpdateFailure(state: ServerUpdateState): void {
  if (state.status === "failed") dismissedServerUpdateFailures.add(state);
}

const VersionMismatchDismissalsSchema = Schema.Struct({
  keys: Schema.Array(Schema.String),
});

type VersionMismatchDismissals = typeof VersionMismatchDismissalsSchema.Type;

function normalizeVersion(version: string | null | undefined): string | null {
  const trimmed = version?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

function versionCore(version: string): string {
  return version.replace(/[-+].*$/, "");
}

export function resolveVersionMismatch(
  serverVersion: string | null | undefined,
  clientVersion: string = APP_VERSION,
  resolve: MessageResolver = mSource,
): VersionMismatch | null {
  const normalizedClientVersion = normalizeVersion(clientVersion);
  const normalizedServerVersion = normalizeVersion(serverVersion);
  if (!normalizedClientVersion || !normalizedServerVersion) {
    return null;
  }

  const clientCore = versionCore(normalizedClientVersion);
  const serverCore = versionCore(normalizedServerVersion);
  const clientParsed = parseSemver(normalizedClientVersion);
  const serverParsed = parseSemver(normalizedServerVersion);
  const clientPrerelease = clientParsed?.prerelease[0];
  const serverPrerelease = serverParsed?.prerelease[0];
  const comparePrereleaseBuilds =
    (clientPrerelease === "nightly" && serverPrerelease === "nightly") ||
    (clientPrerelease === "mvn" && serverPrerelease === "mvn") ||
    (clientPrerelease === "pr" &&
      serverPrerelease === "pr" &&
      clientParsed?.prerelease[1] !== undefined &&
      clientParsed.prerelease[1] === serverParsed?.prerelease[1]);
  const serverIsBehind =
    parseSemver(clientCore) && parseSemver(serverCore)
      ? compareSemverVersions(
          comparePrereleaseBuilds ? normalizedServerVersion : serverCore,
          comparePrereleaseBuilds ? normalizedClientVersion : clientCore,
        ) < 0
      : normalizedServerVersion !== normalizedClientVersion;
  if (!serverIsBehind) {
    return null;
  }

  return {
    clientVersion: normalizedClientVersion,
    serverVersion: normalizedServerVersion,
    hint: resolve(
      msg("Version mismatch. Try syncing the client and server to the same mncode version."),
    ),
  };
}

export function resolveServerConfigVersionMismatch(
  serverConfig: Pick<ServerConfig, "environment"> | null | undefined,
  resolve: MessageResolver = mSource,
): VersionMismatch | null {
  return resolveVersionMismatch(serverConfig?.environment.serverVersion, APP_VERSION, resolve);
}

export function resolveServerSelfUpdateCapability(
  serverConfig: Pick<ServerConfig, "environment"> | null | undefined,
): ServerSelfUpdateCapability | null {
  return serverConfig?.environment.capabilities.serverSelfUpdate ?? null;
}

export function supportsDesktopAppUpdate(
  serverConfig: Pick<ServerConfig, "environment"> | null | undefined,
): boolean {
  return serverConfig?.environment.capabilities.desktopAppUpdate === true;
}

export function manualServerUpdateInstallsCli(
  targetVersion: string,
  installation?: ServerInstallation,
): boolean {
  return (
    installation?.kind === "npm-global" ||
    installation?.kind === "t3-launcher" ||
    isForkOrPrBuildVersion(targetVersion)
  );
}

export function manualServerUpdateCommand(
  targetVersion: string,
  installation?: ServerInstallation,
  platformOs?: ExecutionEnvironmentPlatformOs,
): string {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  if (installation?.kind === "t3-launcher") {
    // An inherited T3CODE_HOME would otherwise send the update to a home the launcher is not in.
    return `${quote(installation.launcher)} update --base-dir ${quote(installation.baseDir)} ${targetVersion}`;
  }
  if (isForkOrPrBuildVersion(targetVersion)) {
    return cliInstallVersionCommand(targetVersion, {
      platform: platformOs === "windows" ? "win32" : "posix",
    });
  }
  if (installation?.kind === "npm-global") {
    return `npm install --global --prefix ${quote(installation.prefix)} t3@${targetVersion}`;
  }
  const runner =
    installation?.kind === "pnpm-dlx" ? "pnpm dlx" : installation?.kind === "bunx" ? "bunx" : "npx";
  return `${runner} t3@${targetVersion}`;
}

export function buildVersionMismatchDismissalKey(
  environmentId: EnvironmentId,
  mismatch: Pick<VersionMismatch, "clientVersion" | "serverVersion">,
): string {
  return `${environmentId}:${mismatch.clientVersion}:${mismatch.serverVersion}`;
}

function readVersionMismatchDismissals(): VersionMismatchDismissals {
  try {
    return (
      getLocalStorageItem(
        VERSION_MISMATCH_DISMISSALS_STORAGE_KEY,
        VersionMismatchDismissalsSchema,
      ) ?? { keys: [] }
    );
  } catch (error) {
    console.error("Could not read version-mismatch dismissals.", error);
    return { keys: [] };
  }
}

function writeVersionMismatchDismissals(document: VersionMismatchDismissals): void {
  try {
    setLocalStorageItem(
      VERSION_MISMATCH_DISMISSALS_STORAGE_KEY,
      document,
      VersionMismatchDismissalsSchema,
    );
  } catch (error) {
    console.error("Could not persist version-mismatch dismissals.", error);
  }
}

export function isVersionMismatchDismissed(dismissalKey: string | null | undefined): boolean {
  if (!dismissalKey) {
    return false;
  }
  return readVersionMismatchDismissals().keys.includes(dismissalKey);
}

export function dismissVersionMismatch(dismissalKey: string | null | undefined): void {
  if (!dismissalKey) {
    return;
  }
  const document = readVersionMismatchDismissals();
  if (document.keys.includes(dismissalKey)) {
    return;
  }
  writeVersionMismatchDismissals({
    keys: [...document.keys, dismissalKey],
  });
}
