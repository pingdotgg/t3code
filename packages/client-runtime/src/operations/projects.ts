import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import type { CommandId, EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { FilesystemBrowseError } from "@t3tools/contracts/filesystem";
import type { ProjectMutation, ProjectTrackedFolder } from "@t3tools/contracts/project";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  type SourceControlDiscoveryResult,
  type SourceControlRepositoryInfo,
  SourceControlProviderKind,
} from "@t3tools/contracts/sourceControl";
import {
  cloneUrlProtocol,
  cloneUrlRepositoryPath,
  isScpLikeCloneUrl,
  withoutScpQuery,
} from "@t3tools/shared/cloneUrl";
import {
  isAbsolutePath,
  isExplicitRelativePath,
  isHostPath,
  isNetworkPath,
  isWslSharePath,
  newProjectFolderName,
  normalizeProjectPathForDispatch,
  workspaceRelativeFilePath,
} from "@t3tools/shared/path";
import { parseUrl } from "@t3tools/shared/url";
import { parseGitRemoteHost } from "@t3tools/source-control-core/shared/definition";
import * as Arr from "effect/Array";
import type * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";

import {
  appendBrowsePathSegment,
  ensureBrowseDirectoryPath,
  findProjectByPath,
  getBrowseLeafPathSegment,
  getBrowseParentPath,
  hasTrailingPathSeparator,
  hasUnrepresentableProjectPathWhitespace,
  inferProjectTitleFromPath,
  isExplicitRelativeProjectPath,
  isUnsupportedWindowsProjectPath,
  isWindowsPlatform,
  resolveProjectPathForDispatch,
  withTrailingPathSeparator,
} from "../state/projects.ts";
import type { EnvironmentProject } from "../state/models.ts";
import type { AtomCommandResult } from "../state/runtime.ts";
import {
  readHostCredentialSettings,
  sourceControlClients,
  sourceControlProviderName,
} from "../sourceControlClients.ts";
import type { SourceControlDefinition } from "../sourceControlClients.ts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { sourceControlInstallHintText } from "../contractLabels.ts";

export type AddProjectRemoteSource = SourceControlProviderKind | "url";

export function canCreateProjectInEnvironment(
  connectionPhase: EnvironmentConnectionPhase | null | undefined,
): boolean {
  return connectionPhase === "connected";
}

/**
 * The requested environment when it can take a project, else the first that can. An explicit
 * request that cannot is not redirected elsewhere.
 */
export function resolveAddProjectEnvironment<
  T extends {
    readonly environmentId: EnvironmentId;
    readonly connectionState: EnvironmentConnectionPhase;
  },
>(environmentOptions: ReadonlyArray<T>, requestedEnvironmentId: EnvironmentId | null): T | null {
  return (
    environmentOptions.find(
      (environment) =>
        (requestedEnvironmentId === null || environment.environmentId === requestedEnvironmentId) &&
        canCreateProjectInEnvironment(environment.connectionState),
    ) ?? null
  );
}

const isFilesystemBrowseError = Schema.is(FilesystemBrowseError);

/** Clone destinations may name folders that do not exist yet; cloning creates them. */
export function isMissingCloneParentBrowseFailure(input: {
  readonly cloning: boolean;
  readonly failure: unknown;
}): boolean {
  return (
    input.cloning &&
    isFilesystemBrowseError(input.failure) &&
    input.failure.failure === "read_directory_failed" &&
    input.failure.pathMissing === true
  );
}

export function availableScratchWorkspaceRoot(
  connectionPhase: EnvironmentConnectionPhase | null | undefined,
  serverConfig: Pick<ServerConfig, "scratchWorkspaceRoot"> | null | undefined,
): string | null {
  return canCreateProjectInEnvironment(connectionPhase)
    ? (serverConfig?.scratchWorkspaceRoot ?? null)
    : null;
}

export interface AddProjectRemoteSourceReadinessEntry {
  readonly ready: boolean;
  readonly hint: string | null;
}

export type AddProjectRemoteSourceReadiness = (
  source: AddProjectRemoteSource,
) => AddProjectRemoteSourceReadinessEntry;

export type AddProjectCloneFlow =
  | {
      readonly step: "repository";
      readonly environmentId: EnvironmentId;
      readonly source: AddProjectRemoteSource;
    }
  | {
      readonly step: "confirm";
      readonly environmentId: EnvironmentId;
      readonly source: AddProjectRemoteSource;
      readonly repositoryInput: string;
      readonly repository: SourceControlRepositoryInfo | null;
      readonly remoteUrl: string;
    };

const ADD_PROJECT_REMOTE_PROVIDER_SOURCES: ReadonlyArray<SourceControlProviderKind> =
  sourceControlClients.definitions.map((definition) => definition.kind);

export function addProjectRemoteSourceLabel(
  source: AddProjectRemoteSource,
  resolve: M = mSource,
): string {
  return source === "url" ? resolve(msg("Git URL")) : sourceControlClients.get(source).pickerLabel;
}

export function addProjectRemoteSourcePathHint(
  source: AddProjectRemoteSource,
  resolve: M = mSource,
): string {
  return source === "url"
    ? resolve(msg({ context: "placeholder for a git URL field" })`URL`)
    : sourceControlClients.get(source).repositoryPathHint;
}

export function addProjectRemoteSourceProvider(
  source: AddProjectRemoteSource,
): SourceControlProviderKind | null {
  return source === "url" ? null : source;
}

export function parseAddProjectRemoteSource(
  value: string | null | undefined,
): AddProjectRemoteSource {
  return (value ? sourceControlClients.find(value)?.kind : undefined) ?? "url";
}

// A GitHub Enterprise managed user's login holds an underscore (octocat_acme).
const REPOSITORY_SHORTHAND =
  /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,37}[A-Za-z0-9-])?\/[A-Za-z0-9._-]+(?:\.git)?$/;

/**
 * The clone URL of `owner/name` on the public host of the host a repository reads as before it
 * reports one. Null when that host has no public host.
 */
export function defaultHostCloneUrl(repository: string): string | null {
  const definition = sourceControlClients.get(undefined);
  if (definition.publicHost === null) return null;
  const path = repository.endsWith(".git") ? repository : `${repository}.git`;
  return definition.defaultCloneTransport === "https"
    ? `https://${definition.publicHost}/${path}`
    : `git@${definition.publicHost}:${path}`;
}

/** Owner present, repository name missing: `owner/` or `owner//`. */
const INCOMPLETE_GITHUB_OWNER_PATH = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,38})\/+$/;

/**
 * Message to show when a GitHub add-project field is only `owner/`.
 * Lookup would send that to GitHub and come back as a generic failure.
 * Returns null for complete names, bare repo names, URLs, and other sources.
 */
export function githubIncompleteOwnerRepositoryMessage(
  source: AddProjectRemoteSource,
  input: string,
  resolve: M = mSource,
): string | null {
  if (source !== "github") return null;
  if (!INCOMPLETE_GITHUB_OWNER_PATH.test(input.trim())) return null;
  return resolve(msg("Enter the full owner/repository name."));
}

/** What an environment knows about servers whose name does not say which host they run. */
export interface KnownSourceControlHosts {
  readonly discovery: SourceControlDiscoveryResult | null;
  readonly settings: Pick<ServerSettings, "sourceControlHosts"> | null | undefined;
  readonly projects: ReadonlyArray<Pick<EnvironmentProject, "repositoryIdentity">>;
}

function knownProviderKind(
  url: string,
  { discovery, settings, projects }: KnownSourceControlHosts,
): SourceControlProviderKind | undefined {
  const host = parseUrl(url)?.host;
  if (!host) return undefined;
  return (
    discovery?.sourceControlProviders.find(
      ({ auth }) =>
        Option.getOrNull(auth.host) === host || auth.accounts?.some((entry) => entry.host === host),
    )?.kind ??
    // Discovery does not report a token saved for a self-hosted server.
    sourceControlClients.definitions.find(
      ({ kind, credentials }) =>
        credentials && settings && readHostCredentialSettings(settings, kind).tokens[host],
    )?.kind ??
    projects.find(
      ({ repositoryIdentity: identity }) =>
        identity?.provider !== undefined &&
        identity.provider !== "unknown" &&
        parseGitRemoteHost(identity.locator.remoteUrl)?.host === host,
    )?.repositoryIdentity?.provider
  );
}

export function normalizePastedCloneUrl(input: string, known?: KnownSourceControlHosts): string {
  const typed = input.trim();
  // Commands with options, a target folder or a local path stay as typed.
  const target = /^(?:git|gh\s+repo)\s+clone\s+(["']?)([^-\s"'&;|][^\s"'&;|]*)\1$/.exec(typed)?.[2];
  const trimmed =
    target && (/^(?:https?|ssh|git):\/\//.test(target) || isScpLikeCloneUrl(target))
      ? target
      : typed;
  const shorthand = /^gh\s+repo\s+clone\s+(["']?)(\S+)\1$/.exec(trimmed)?.[2] ?? trimmed;
  if (REPOSITORY_SHORTHAND.test(shorthand)) return defaultHostCloneUrl(shorthand) ?? trimmed;
  return (
    sourceControlClients.repositoryUrlFromPage(
      trimmed,
      known && knownProviderKind(trimmed, known),
    ) ?? trimmed
  );
}

export function getDefaultCloneUrl(
  repository: Pick<SourceControlRepositoryInfo, "provider" | "url" | "sshUrl">,
): string {
  return sourceControlClients.get(repository.provider).defaultCloneTransport === "https"
    ? repository.url
    : repository.sshUrl;
}

export type OfferedSourceControlProviders = ServerSettings["offeredSourceControlProviders"];

/** Whether the project pickers offer a host. Only the default host is on until the user turns others on. */
export function isSourceControlProviderOffered(
  offered: OfferedSourceControlProviders | undefined,
  kind: SourceControlProviderKind,
): boolean {
  return offered?.[kind] ?? kind === sourceControlClients.get(undefined).kind;
}

export function sortAddProjectProviderSources(
  readiness: AddProjectRemoteSourceReadiness,
  offered: OfferedSourceControlProviders | undefined,
): ReadonlyArray<SourceControlProviderKind> {
  return Arr.sort(
    ADD_PROJECT_REMOTE_PROVIDER_SOURCES.filter((source) =>
      isSourceControlProviderOffered(offered, source),
    ),
    Order.mapInput(
      Order.Struct({
        ready: Order.flip(Order.Boolean),
        label: Order.String,
      }),
      (source: SourceControlProviderKind) => ({
        ready: readiness(source).ready,
        label: addProjectRemoteSourceLabel(source),
      }),
    ),
  );
}

const READY: AddProjectRemoteSourceReadinessEntry = { ready: true, hint: null };
const UNAVAILABLE_HINT = msg(
  "Provider status unavailable. Open Source Control settings and rescan.",
);

export function buildAddProjectRemoteSourceReadiness(
  discovery: SourceControlDiscoveryResult | null,
  resolve: M = mSource,
): AddProjectRemoteSourceReadiness {
  const providerByKind = new Map(
    (discovery?.sourceControlProviders ?? []).map((provider) => [provider.kind, provider]),
  );
  return (source) => {
    if (source === "url") return READY;
    const provider = providerByKind.get(source);
    if (!provider) return { ready: false, hint: resolve(UNAVAILABLE_HINT) };
    if (provider.status !== "available") {
      return { ready: false, hint: sourceControlInstallHintText(provider.installHint, resolve) };
    }
    if (provider.auth.status === "unauthenticated") {
      return {
        ready: false,
        hint:
          Option.getOrNull(provider.auth.detail) ??
          resolve(
            msg`${{ provider: sourceControlProviderName(provider.kind, provider.label) }} is not authenticated. Open Source Control settings for setup guidance.`,
          ),
      };
    }
    return READY;
  };
}

export function getAddProjectInitialQuery(baseDirectory: string | null | undefined): string {
  const trimmed = baseDirectory?.trim() ?? "";
  if (trimmed.length === 0) return "~/";
  // The browser navigates `~/` but not `~\` home paths.
  if (trimmed.startsWith("~\\")) return ensureBrowseDirectoryPath(trimmed.replaceAll("\\", "/"));
  // A bare relative setting such as `Desktop/dev` means a folder under home.
  const isAnchored =
    trimmed === "~" ||
    isAbsolutePath(trimmed) ||
    trimmed.startsWith("~/") ||
    isExplicitRelativePath(trimmed);
  return ensureBrowseDirectoryPath(isAnchored ? trimmed : `~/${trimmed}`);
}

/**
 * A project can be rooted below its repository's top folder. The clone lands at the top,
 * so this is the `/`-separated folder the project opens at once cloned ("" when none).
 */
export function projectSubdirectory(repositoryRoot: string | undefined, workspaceRoot: string) {
  // `workspaceRelativeFilePath` only folds case on a forward-slash UNC root when the path uses `\\`.
  const project = normalizeProjectPathForDispatch(
    isNetworkPath(workspaceRoot) ? `\\\\${workspaceRoot.slice(2)}` : workspaceRoot,
  );
  const relative = workspaceRelativeFilePath(project, repositoryRoot);
  return relative === null || relative === "." ? "" : relative;
}

export function getCloneDirectoryName(repositoryOrRemoteUrl: string | null | undefined): string {
  const trimmed = (repositoryOrRemoteUrl ?? "").trim();
  // Local paths keep both delimiters. SSH remotes keep a literal # in the repository path.
  const isLocalPath =
    !trimmed.includes("://") && (isHostPath(trimmed) || isExplicitRelativePath(trimmed));
  const withoutQuery = isLocalPath
    ? trimmed
    : isScpLikeCloneUrl(trimmed)
      ? withoutScpQuery(trimmed)
      : trimmed.split(cloneUrlProtocol(trimmed) === "ssh" ? "?" : /[?#]/, 1)[0]!;
  const schemeIndex = withoutQuery.indexOf("://");
  const hasHost =
    (schemeIndex >= 0 && !/^file:\/\/\//i.test(withoutQuery)) ||
    /^[^/\\:]+@[^/\\:]+:/.test(withoutQuery);
  const pathPart = schemeIndex >= 0 ? withoutQuery.slice(schemeIndex + "://".length) : withoutQuery;
  const segments = pathPart.split(/[/\\:]+/).filter((segment) => segment.trim().length > 0);
  if (hasHost && segments.length < 2) {
    return "";
  }

  // Git names a clone of `app/.git` after the checkout, `app`.
  const checkout = /(?:^|[/\\:])([^/\\:]+)[/\\]+\.git[/\\]*$/.exec(
    schemeIndex >= 0 ? pathPart.replace(/^[^/\\]*/, "") : pathPart,
  )?.[1];
  const lastSegment = (checkout ?? segments.at(-1) ?? "").trim();
  if (!checkout && hasHost && segments.length === 2 && /^\d+$/.test(lastSegment)) {
    return "";
  }
  const name = lastSegment.endsWith(".git") ? lastSegment.slice(0, -".git".length) : lastSegment;
  return name === "." || name === ".." || checkout === "~" ? "" : name;
}

/** The folder a clone gets below its base: `<repo>`, or `<host>/<owner>/<repo>` like ghq. */
export function getCloneDirectoryPath(
  remoteUrl: string,
  ghqCloneLayout: boolean,
  repository = remoteUrl,
): string {
  return (
    (ghqCloneLayout ? cloneUrlRepositoryPath(remoteUrl) : null) ?? getCloneDirectoryName(repository)
  );
}

/** The clone's own folder, which folder browsing keeps at the end of the destination. */
export function getCloneDirectoryLeafName(
  remoteUrl: string,
  ghqCloneLayout: boolean,
  repository = remoteUrl,
): string {
  return getCloneDirectoryPath(remoteUrl, ghqCloneLayout, repository).split("/").at(-1) ?? "";
}

export function getCloneDestinationPath(
  directoryPath: string,
  directoryName: string | null | undefined,
): string {
  const name = directoryName?.trim() ?? "";
  if (name.length === 0) {
    return directoryPath;
  }
  const base = ensureBrowseDirectoryPath(directoryPath);
  return `${base}${base.endsWith("\\") ? name.replaceAll("/", "\\") : name}`;
}

export function getNewProjectPathPreview(newProjectsRoot: string, name: string): string {
  return `${withTrailingPathSeparator(newProjectsRoot)}${newProjectFolderName(name)}`;
}

/** Asks `createNew`'s permission check whether projects may go in a picked folder. */
export const PICKED_NEW_PROJECT_PARENT = { parentDirectory: "/" } as const;

/**
 * A folder chosen for New project, as the path to browse it by. Unlike `resolveAddProjectPath`, the
 * folder's name is kept exactly, and a bare `code` is refused: the server would look for it in its
 * own working directory.
 */
export function resolveNewProjectParent(
  input: { readonly rawPath: string; readonly platform: string },
  resolve: M = mSource,
): { readonly ok: true; readonly path: string } | { readonly ok: false; readonly error: string } {
  const trimmed = input.rawPath.trim();
  // Most Windows programs drop a space that ends a name, so one typed there is taken as a slip.
  const path =
    trimmed === "~" || isWindowsPlatform(input.platform) ? trimmed : input.rawPath.trimStart();
  const problem =
    path.length === 0
      ? msg("Enter a project path.")
      : path !== "~" && !isHostPath(path)
        ? msg("Relative paths require an active project in this environment.")
        : isUnsupportedWindowsProjectPath(path, input.platform)
          ? msg("Windows-style paths are only supported on Windows environments.")
          : isWindowsPlatform(input.platform) && isWslSharePath(path)
            ? msg("This folder is inside WSL. Create the project on the WSL environment instead.")
            : null;
  if (problem !== null) return { ok: false, error: resolve(problem) };
  // Outside Windows a backslash is part of a name, so it says nothing about the separator.
  return {
    ok: true,
    path: isWindowsPlatform(input.platform)
      ? withTrailingPathSeparator(path)
      : `${path.replace(/\/+$/, "")}/`,
  };
}

/** Hands `onPicked` a typed or browsed New project folder as its host names it. Resolves to why it could not, else null. */
export async function pickNewProjectParent<E>(
  input: {
    readonly rawPath: string;
    readonly platform: string;
    readonly browse: (
      partialPath: string,
    ) => Promise<AtomCommandResult<{ readonly parentPath: string }, E>>;
    readonly describeFailure: (cause: Cause.Cause<E>) => string;
    readonly onPicked: (parentDirectory: string) => void;
  },
  resolve: M = mSource,
): Promise<string | null> {
  const typed = resolveNewProjectParent(input, resolve);
  if (!typed.ok) return typed.error;
  const folder = await input.browse(typed.path);
  if (folder._tag === "Failure") return input.describeFailure(folder.cause);
  input.onPicked(folder.value.parentPath);
  return null;
}

export interface NewProjectPublishTarget {
  readonly definition: SourceControlDefinition;
  readonly owner: string | null;
}

export function getNewProjectPublishTargets(
  discovery: SourceControlDiscoveryResult | null,
  offered: OfferedSourceControlProviders | undefined,
): ReadonlyArray<NewProjectPublishTarget> {
  const readiness = buildAddProjectRemoteSourceReadiness(discovery);
  return sourceControlClients.definitions.flatMap((definition) => {
    if (!isSourceControlProviderOffered(offered, definition.kind)) return [];
    if (!readiness(definition.kind).ready) return [];
    const provider = discovery?.sourceControlProviders.find(
      (candidate) => candidate.kind === definition.kind,
    );
    const placement = definition.newRepositoryOwner(
      provider ? Option.getOrNull(provider.auth.account) : null,
    );
    return placement === null ? [] : [{ definition, owner: placement.owner }];
  });
}

export function getNewProjectPublishTarget(
  targets: ReadonlyArray<NewProjectPublishTarget>,
  kind: SourceControlProviderKind | null,
): NewProjectPublishTarget | null {
  return targets.find((target) => target.definition.kind === kind) ?? targets[0] ?? null;
}

export function getNewProjectRepository(
  target: Pick<NewProjectPublishTarget, "owner">,
  workspaceRoot: string,
): string {
  const folderName = workspaceRoot.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
  return target.owner ? `${target.owner}/${folderName}` : folderName;
}

export function getCloneDestinationBrowsePath(input: {
  readonly browseDirectoryPath: string;
  readonly selectedDirectoryName: string;
  readonly cloneDirectoryName: string;
  readonly caseSensitive: boolean;
}): string {
  const selectedDirectoryPath = appendBrowsePathSegment(
    input.browseDirectoryPath,
    input.selectedDirectoryName,
  );
  const selectedDirectoryMatches = input.caseSensitive
    ? input.selectedDirectoryName === input.cloneDirectoryName
    : input.selectedDirectoryName.toLowerCase() === input.cloneDirectoryName.toLowerCase();
  return selectedDirectoryMatches
    ? selectedDirectoryPath
    : getCloneDestinationPath(selectedDirectoryPath, input.cloneDirectoryName);
}

// The native picker returns a full path, not a name under the browsed directory.
// Split it and reuse the in-app rules so a folder already named after the
// repository stays that folder instead of becoming repo/repo.
export function getCloneDestinationForPickedFolder(input: {
  readonly pickedPath: string;
  readonly cloneDirectoryName: string;
  readonly caseSensitive: boolean;
}): string {
  const parentPath = getBrowseParentPath(input.pickedPath);
  if (parentPath === null) {
    return getCloneDestinationPath(input.pickedPath, input.cloneDirectoryName);
  }
  return getCloneDestinationBrowsePath({
    browseDirectoryPath: parentPath,
    // Untrimmed: `/srv/demo ` is not `/srv/demo`.
    selectedDirectoryName: getBrowseLeafPathSegment(
      hasTrailingPathSeparator(input.pickedPath) ? input.pickedPath.slice(0, -1) : input.pickedPath,
    ),
    cloneDirectoryName: input.cloneDirectoryName,
    caseSensitive: input.caseSensitive,
  });
}

export const projectPathWhitespaceMessage = msg(
  "This folder's name ends in whitespace, which project paths cannot keep. Rename the folder, then choose it again.",
);

export function resolveAddProjectPath(
  input: {
    readonly rawPath: string;
    readonly currentProjectCwd?: string | null;
    readonly platform: string;
  },
  resolve: M = mSource,
): { readonly ok: true; readonly path: string } | { readonly ok: false; readonly error: string } {
  const rawPath = input.rawPath.trim();
  if (rawPath.length === 0) {
    return { ok: false, error: resolve(msg("Enter a project path.")) };
  }
  if (hasUnrepresentableProjectPathWhitespace(rawPath, input.platform, input.currentProjectCwd)) {
    return { ok: false, error: resolve(projectPathWhitespaceMessage) };
  }
  if (isUnsupportedWindowsProjectPath(rawPath, input.platform)) {
    return {
      ok: false,
      error: resolve(msg("Windows-style paths are only supported on Windows environments.")),
    };
  }
  if (isExplicitRelativeProjectPath(rawPath) && !input.currentProjectCwd) {
    return {
      ok: false,
      error: resolve(msg("Relative paths require an active project in this environment.")),
    };
  }
  const path = resolveProjectPathForDispatch(rawPath, input.currentProjectCwd, input.platform);
  return path.length === 0
    ? { ok: false, error: resolve(msg("Enter a project path.")) }
    : { ok: true, path };
}

export function findExistingAddProject(input: {
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly environmentId: EnvironmentId;
  readonly path: string;
}): EnvironmentProject | null {
  return (
    findProjectByPath(
      input.projects.filter((project) => project.environmentId === input.environmentId),
      input.path,
    ) ?? null
  );
}

export function buildProjectCreateCommand(input: {
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly trackedFolders?: ReadonlyArray<ProjectTrackedFolder>;
}): Extract<ProjectMutation, { type: "project.create" }> {
  return {
    type: "project.create",
    commandId: input.commandId,
    projectId: input.projectId,
    title: inferProjectTitleFromPath(input.workspaceRoot),
    workspaceRoot: input.workspaceRoot,
    createWorkspaceRootIfMissing: true,
    defaultModelSelection: null,
    ...(input.trackedFolders === undefined || input.trackedFolders.length === 0
      ? {}
      : { trackedFolders: input.trackedFolders }),
  };
}
