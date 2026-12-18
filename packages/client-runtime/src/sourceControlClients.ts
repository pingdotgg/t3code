import { builtInSourceControlDefinitions } from "@t3tools/source-control-definitions/registry";
import {
  HostCredentialSettings,
  readSourceControlHostSettings,
  type SourceControlAppSignIn,
  type SourceControlDefinition,
} from "@t3tools/source-control-core/shared/definition";
import {
  PullRequestUnavailableError,
  type ServerSettings,
  type SourceControlAppAccessInput,
  type SourceControlProviderKind,
} from "@t3tools/contracts";
import { parseGitRemoteRepository } from "@t3tools/shared/git";
import * as Schema from "effect/Schema";

export {
  isMonochromeSourceControlIcon,
  parseGitRemoteHost,
  UNKNOWN_SOURCE_CONTROL_CLIENT,
  type ChangeRequestLink,
  type ChangeRequestTerminology,
  hostAccountsFor,
  type HostAccountChoice,
  type HostCredentialSettings,
  type ParsedChangeRequestUrl,
  type ReferenceAutolink,
  type SourceControlAppSignIn,
  type SourceControlDefinition,
  type SourceControlHostCredentials,
  type SourceControlIcon,
} from "@t3tools/source-control-core/shared/definition";

export const sourceControlClients = builtInSourceControlDefinitions;

const isPullRequestUnavailable = Schema.is(PullRequestUnavailableError);

export function pullRequestAuthenticationSettingsProvider(
  failure: unknown,
): SourceControlProviderKind | undefined {
  if (
    !isPullRequestUnavailable(failure) ||
    failure.reason !== "cli-unauthenticated" ||
    failure.provider !== "bitbucket"
  ) {
    return undefined;
  }
  return failure.provider;
}

/** The saved per-hostname accounts and tokens of a host whose definition has `credentials`. */
export function readHostCredentialSettings(
  settings: Pick<ServerSettings, "sourceControlHosts">,
  kind: string,
): HostCredentialSettings {
  return readSourceControlHostSettings(HostCredentialSettings, settings.sourceControlHosts[kind]);
}

/** A host's change request term where it opens a sentence: "Merge request merged". */
export function capitalizeTerm(term: string): string {
  return term.charAt(0).toUpperCase() + term.slice(1);
}

/** The repository a remote names, when its host has an app sign-in that could reach it. */
export function appSignInTargetForRemote(remoteUrl: string): {
  readonly definition: SourceControlDefinition;
  readonly appSignIn: SourceControlAppSignIn;
  readonly input: SourceControlAppAccessInput;
} | null {
  const parsed = parseGitRemoteRepository(remoteUrl);
  const provider = sourceControlClients.recognizeRemote(remoteUrl);
  const definition = provider ? sourceControlClients.find(provider.kind) : undefined;
  const appSignIn = definition?.credentials?.appSignIn;
  if (parsed === null || definition === undefined || appSignIn === undefined) return null;
  if (!appSignIn.hosts.includes(parsed.host)) return null;
  // The parser lowercases; keep the remote's own casing for display when it names the same path.
  const asWritten = remoteUrl
    .trim()
    .replace(/\.git\/?$/i, "")
    .split(/[/:]/)
    .slice(-2)
    .join("/");
  const repository = asWritten.toLowerCase() === parsed.path ? asWritten : parsed.path;
  return {
    definition,
    appSignIn,
    input: { provider: definition.kind, host: parsed.host, repository },
  };
}

export function normalizeSourceControlTokenHost(kind: string, raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/u, "");
  if (!trimmed) return "";
  if (kind === "gitlab") {
    if (/^http:\/\//iu.test(trimmed)) {
      return `http://${trimmed.slice("http://".length).toLowerCase()}`;
    }
    if (/^https:\/\//iu.test(trimmed)) {
      return trimmed.slice("https://".length).toLowerCase();
    }
  }
  return trimmed.toLowerCase();
}

export function readWatchedIssueProjects(
  settings: Pick<ServerSettings, "sourceControlHosts"> | null | undefined,
  kind: SourceControlProviderKind | string,
): Readonly<Record<string, ReadonlyArray<string>>> {
  const raw = settings?.sourceControlHosts[kind] as
    | { readonly watchedIssueProjects?: Readonly<Record<string, ReadonlyArray<string>>> }
    | undefined;
  const record = raw?.watchedIssueProjects;
  if (!record || typeof record !== "object") return {};
  const result: Record<string, ReadonlyArray<string>> = {};
  for (const [host, projects] of Object.entries(record)) {
    const normalizedHost = normalizeSourceControlTokenHost(String(kind), host);
    if (!normalizedHost || !Array.isArray(projects)) continue;
    const cleaned = [
      ...new Set(
        projects
          .filter((entry): entry is string => typeof entry === "string")
          .map((entry) => entry.trim().replace(/^\/+|\/+$/gu, ""))
          .filter((entry) => entry.length > 0),
      ),
    ];
    if (cleaned.length > 0) result[normalizedHost] = cleaned;
  }
  return result;
}

export function toggleWatchedIssueProject(
  current: Readonly<Record<string, ReadonlyArray<string>>>,
  host: string,
  projectPath: string,
  forceAdd?: boolean,
): Record<string, ReadonlyArray<string>> {
  const cleaned = projectPath.trim().replace(/^\/+|\/+$/gu, "");
  const existing = current[host] ?? [];
  const lower = cleaned.toLowerCase();
  const has = existing.some((item) => item.toLowerCase() === lower);
  const nextList =
    has && !forceAdd
      ? existing.filter((item) => item.toLowerCase() !== lower)
      : has
        ? existing
        : [...existing, cleaned];
  const next: Record<string, ReadonlyArray<string>> = {};
  for (const [key, list] of Object.entries(current)) {
    if (key !== host && list.length > 0) next[key] = list;
  }
  if (nextList.length > 0) next[host] = nextList;
  return next;
}

export function listWatchedIssueHostOptions(
  tokens: Readonly<Record<string, unknown>>,
  watched: Readonly<Record<string, ReadonlyArray<string>>>,
  kind = "gitlab",
  defaultHost = "gitlab.com",
): ReadonlyArray<string> {
  return [
    ...new Set(
      [
        ...Object.keys(tokens).map((host) => normalizeSourceControlTokenHost(kind, host)),
        ...Object.keys(watched),
        defaultHost,
      ].filter((host) => host.length > 0),
    ),
  ];
}
