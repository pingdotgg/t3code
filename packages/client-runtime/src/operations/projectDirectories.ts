import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import {
  type EnvironmentId,
  FilesystemBrowseError,
  type FilesystemBrowseResult,
  isValidNewProjectsDirectory,
  PROJECT_DIRECTORY_SETTING_MAX_LENGTH,
} from "@t3tools/contracts";
import {
  isAbsolutePath,
  isExplicitRelativePath,
  isWindowsAbsolutePath,
  normalizeProjectPathForDispatch,
} from "@t3tools/shared/path";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import {
  ensureBrowseDirectoryPath,
  isUnsupportedWindowsProjectPath,
  isWindowsPlatform,
} from "../state/projects.ts";
import { getAddProjectInitialQuery } from "./projects.ts";

export type ProjectDirectorySettingKey = "newProjectsDirectory" | "addProjectBaseDirectory";

const isFilesystemBrowseError = Schema.is(FilesystemBrowseError);

export function platformFromServerOs(os: string | null | undefined): string {
  if (os === "windows") return "Win32";
  if (os === "darwin") return "MacIntel";
  if (os === "linux") return "Linux";
  return "";
}

function shortenUnderHome(pathValue: string, homeDirectory: string | null | undefined): string {
  const home = homeDirectory?.trim().replace(/[\\/]+$/, "") ?? "";
  if (home.length === 0) return pathValue;
  const matchesHome = isWindowsAbsolutePath(home)
    ? pathValue.slice(0, home.length).toLowerCase() === home.toLowerCase()
    : pathValue.startsWith(home);
  if (!matchesHome) return pathValue;
  const rest = pathValue.slice(home.length);
  if (rest.length === 0) return "~";
  return rest.startsWith("/") || rest.startsWith("\\") ? `~${rest}` : pathValue;
}

export function defaultNewProjectsDirectoryPlaceholder(
  serverConfig?: {
    readonly newProjectsRoot?: string | undefined;
    readonly homeDirectory?: string | undefined;
    readonly keybindingsConfigPath?: string | undefined;
    readonly settings?: { readonly newProjectsDirectory?: string | undefined } | undefined;
  } | null,
): string {
  const isCustom = (serverConfig?.settings?.newProjectsDirectory?.trim().length ?? 0) > 0;
  const rawRoot = !isCustom ? (serverConfig?.newProjectsRoot?.trim() ?? "") : "";
  if (rawRoot.length > 0) {
    return shortenUnderHome(rawRoot, serverConfig?.homeDirectory);
  }
  const keybindingsPath = serverConfig?.keybindingsConfigPath?.trim() ?? "";
  const lastSep = Math.max(keybindingsPath.lastIndexOf("/"), keybindingsPath.lastIndexOf("\\"));
  if (lastSep > 0) {
    const sep = keybindingsPath[lastSep]!;
    const derivedRoot = `${keybindingsPath.slice(0, lastSep)}${sep}projects`;
    return shortenUnderHome(derivedRoot, serverConfig?.homeDirectory);
  }
  return "~/.agentvela/projects";
}

export function getInitialProjectDirectoryBrowseQuery(input: {
  readonly settingKey: ProjectDirectorySettingKey;
  readonly currentSetting: string | null | undefined;
}): string {
  if (input.settingKey === "addProjectBaseDirectory") {
    return getAddProjectInitialQuery(input.currentSetting);
  }
  const trimmed = input.currentSetting?.trim() ?? "";
  if (trimmed.length === 0 || !isValidNewProjectsDirectory(trimmed) || trimmed === "~") {
    return "~/";
  }
  if (trimmed.startsWith("~\\")) {
    return ensureBrowseDirectoryPath(`~/${trimmed.slice(2).replaceAll("\\", "/")}`);
  }
  return ensureBrowseDirectoryPath(trimmed);
}

function isUnsupportedDirectoryForPlatform(
  settingKey: ProjectDirectorySettingKey,
  trimmed: string,
  platform: string,
): "windows-on-posix" | "posix-on-windows" | null {
  if (platform.length === 0) return null;
  if (!isWindowsPlatform(platform)) {
    if (isUnsupportedWindowsProjectPath(trimmed, platform) || trimmed.startsWith("~\\")) {
      return "windows-on-posix";
    }
    return null;
  }
  if (
    settingKey === "newProjectsDirectory" &&
    trimmed.startsWith("/") &&
    !trimmed.startsWith("//")
  ) {
    return "posix-on-windows";
  }
  return null;
}

export function getProjectDirectoryGitCheckPath(
  rawValue: string | null | undefined,
  platform = "",
): string | null {
  const trimmed = rawValue?.trim() ?? "";
  if (
    trimmed.length === 0 ||
    !isValidNewProjectsDirectory(trimmed) ||
    isUnsupportedDirectoryForPlatform("newProjectsDirectory", trimmed, platform) !== null
  ) {
    return null;
  }
  const browsePath =
    trimmed === "~"
      ? "~/"
      : trimmed.startsWith("~\\")
        ? ensureBrowseDirectoryPath(`~/${trimmed.slice(2).replaceAll("\\", "/")}`)
        : isAbsolutePath(trimmed) || trimmed.startsWith("~/") || isExplicitRelativePath(trimmed)
          ? ensureBrowseDirectoryPath(trimmed)
          : null;
  return browsePath !== null && browsePath.length <= PROJECT_DIRECTORY_SETTING_MAX_LENGTH + 1
    ? browsePath
    : null;
}

export function normalizeSelectedProjectDirectory(
  rawValue: string,
  settingKey: ProjectDirectorySettingKey = "newProjectsDirectory",
): string {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) return "";
  if (trimmed === "~" || trimmed === "~/" || trimmed === "~\\") {
    return settingKey === "addProjectBaseDirectory" ? "" : "~";
  }
  return normalizeProjectPathForDispatch(trimmed);
}

export function validateProjectDirectorySetting(
  input: {
    readonly settingKey: ProjectDirectorySettingKey;
    readonly value: string;
    readonly platform?: string | undefined;
    readonly platforms?: readonly string[] | undefined;
  },
  resolve: MFunctionType = mFallback,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: string } {
  const trimmed = input.value.trim();
  if (trimmed.length === 0) {
    return { ok: true, value: "" };
  }
  if (trimmed.length > PROJECT_DIRECTORY_SETTING_MAX_LENGTH) {
    return {
      ok: false,
      error: resolve(msg("Folder path must be at most 511 characters.")),
    };
  }
  const platforms = input.platforms ?? (input.platform ? [input.platform] : []);
  for (const platform of platforms) {
    const mismatch = isUnsupportedDirectoryForPlatform(input.settingKey, trimmed, platform);
    if (mismatch === "windows-on-posix") {
      return {
        ok: false,
        error: resolve(msg("Windows-style paths are only supported on Windows environments.")),
      };
    }
    if (mismatch === "posix-on-windows") {
      return {
        ok: false,
        error: resolve(
          msg(
            "POSIX root paths are not supported on Windows environments. Use ~/ or a drive path.",
          ),
        ),
      };
    }
  }
  if (input.settingKey === "newProjectsDirectory" && !isValidNewProjectsDirectory(trimmed)) {
    return {
      ok: false,
      error: resolve(msg("Enter an absolute path or a path starting with ~.")),
    };
  }
  return {
    ok: true,
    value: normalizeSelectedProjectDirectory(trimmed, input.settingKey),
  };
}

export function extractBrowseRepositoryStatus(input: {
  readonly data: FilesystemBrowseResult | null | undefined;
  readonly failure: unknown;
}): {
  readonly repositoryRoot: string | null;
  readonly pathMissing: boolean;
} {
  if (input.data !== null && input.data !== undefined) {
    return { repositoryRoot: input.data.repositoryRoot ?? null, pathMissing: false };
  }
  const squashed = Cause.isCause(input.failure) ? Cause.squash(input.failure) : input.failure;
  if (isFilesystemBrowseError(squashed)) {
    return {
      repositoryRoot: squashed.repositoryRoot ?? null,
      pathMissing: squashed.pathMissing === true,
    };
  }
  return { repositoryRoot: null, pathMissing: false };
}

export function resolveFolderBrowserInitialEnvironmentId(
  environments: ReadonlyArray<{ readonly environmentId: EnvironmentId }>,
  preferredEnvironmentId: EnvironmentId | null,
): EnvironmentId | null {
  if (
    preferredEnvironmentId !== null &&
    environments.some((environment) => environment.environmentId === preferredEnvironmentId)
  ) {
    return preferredEnvironmentId;
  }
  return environments[0]?.environmentId ?? null;
}

export function buildFolderBrowserListView(input: {
  readonly browseAccess: {
    readonly canReadFiles: boolean;
    readonly isPending: boolean;
    readonly error: string | null;
  };
  readonly browseQuery: {
    readonly data: FilesystemBrowseResult | null | undefined;
    readonly failure: unknown;
    readonly isPending: boolean;
    readonly error: string | null;
  };
  readonly browsePath: {
    readonly canBrowseUp: boolean;
    readonly parentPath: string | null;
    readonly directoryPath: string;
  };
  readonly entries: ReadonlyArray<{ readonly name: string; readonly fullPath: string }>;
}) {
  return {
    canReadFiles: input.browseAccess.canReadFiles,
    accessPending: input.browseAccess.isPending,
    accessError: input.browseAccess.error,
    queryPending: input.browseQuery.isPending,
    queryError: input.browseQuery.error,
    pathMissing: extractBrowseRepositoryStatus(input.browseQuery).pathMissing,
    canBrowseUp: input.browsePath.canBrowseUp,
    parentPath: input.browsePath.parentPath,
    directoryPath: input.browsePath.directoryPath,
    entries: input.entries,
  };
}
