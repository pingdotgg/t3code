import {
  type PullRequestAction,
  type PullRequestActor,
  type PullRequestReviewVerdict,
  type RepositoryIdentity,
  secretSetting,
  SettingsSecretValue,
  type SourceControlChangeRequestUrlPattern,
  type SourceControlClientDefinition,
  type SourceControlCliSignIn,
  type SourceControlIcon,
  type SourceControlIconGradient,
  type SourceControlIconPaint,
  type SourceControlIconPath,
  SourceControlProviderKind,
  type SourceControlProviderInfo,
  TrimmedNonEmptyString,
  TrimmedString,
} from "@t3tools/contracts";

export type {
  SourceControlChangeRequestUrlPattern,
  SourceControlClientDefinition,
  SourceControlCliSignIn,
  SourceControlIcon,
  SourceControlIconGradient,
  SourceControlIconPaint,
  SourceControlIconPath,
};
import {
  canonicalRepositoryPath,
  normalizeGitRemoteUrl,
  parseGitRemoteRepository,
} from "@t3tools/shared/git";
import { userlessScpRemoteHost } from "@t3tools/shared/sourceControl";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

/**
 * The two strings are what `changeRequestHost` and the project's `repositoryIdentity` produce
 * from a git remote — lower case, no port, the full path below the host — because links are
 * matched against those. `authority` keeps the port for hosts whose identity includes it.
 */
export interface ChangeRequestLink {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly authority?: string;
}

/**
 * An issue as a URL names it: the host it is served from, the container the tracker addresses
 * it by, and its native key there. Written like a project's own binding, lower case, because
 * links are matched against those.
 */
export interface IssueLink {
  readonly host: string;
  readonly scope: string;
  /** An equivalent binding scope when the provider allows another spelling in URLs. */
  readonly scopeAlias?: string;
  readonly key: string;
}

export interface ParsedChangeRequestUrl extends ChangeRequestLink {
  /** The repository's browser URL, without query or hash. */
  readonly repositoryUrl: string;
}

export interface CommitLink {
  readonly host: string;
  readonly repository: string;
  readonly sha: string;
  readonly authority?: string;
}

export interface CommitUrlInput extends Omit<ChangeRequestUrlInput, "number"> {
  readonly sha: string;
}

export interface ChangeRequestTerminology {
  readonly shortLabel: string;
  /** Spelled out because the article follows how the label is said: "an MR". */
  readonly shortLabelWithArticle: string;
  readonly singular: string;
  readonly plural: string;
}

export interface ChangeRequestUrlInput {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly remoteUrl?: string | undefined;
  /** The repository's browser URL; when given, the result is this plus the host's route. */
  readonly webUrl?: string | undefined;
}

export type ChangeRequestProjectIdentity = Pick<
  RepositoryIdentity,
  "canonicalKey" | "locator" | "webUrl" | "displayName" | "owner" | "name"
>;

export type ChangeRequestHostIdentity =
  | {
      readonly canonicalKey?: string | undefined;
      readonly locator?: { readonly remoteUrl: string } | undefined;
      readonly webUrl?: string | undefined;
    }
  | null
  | undefined;

export type RepositorySelectorIdentity = Pick<
  RepositoryIdentity,
  "provider" | "displayName" | "owner" | "name"
>;

export type IssueScopeIdentity = RepositorySelectorIdentity &
  Partial<Pick<RepositoryIdentity, "canonicalKey">>;

/** A git-host tracker a project's issues are read from and filed in. */
export interface IssueBinding {
  readonly tracker: SourceControlProviderKind;
  readonly host: string;
  readonly scope: string;
}

/** A git remote's host, as `recognizeRemote` reads it. */
export interface GitRemoteHost {
  /** Trimmed. */
  readonly remoteUrl: string;
  /** Lower case. Keeps the port of an HTTP remote, never an SSH one. */
  readonly host: string;
  /** `host` without its port. */
  readonly hostname: string;
}

export interface ChangeRequestCheckoutInput {
  readonly number: number;
  readonly headBranch: string;
  readonly headRepositoryNameWithOwner?: string | null | undefined;
  readonly repositoryUrl?: string | null | undefined;
}

/** Media a host serves only to a request carrying a credential, as `mediaUrl` reads it. */
export interface SourceControlMediaUrl {
  /** The canonical URL to fetch, the same for every spelling of one file. */
  readonly fetchUrl: string;
  /** A file name for the media, safe to put in a path or a download. */
  readonly fileName: string;
  /** How to preview a link to this URL. An opaque upload needs a content type check. */
  readonly kind?: "image" | "video" | "unknown";
  /** Set when the bytes behind `fetchUrl` can never change, so a client may cache them by it. */
  readonly immutable?: true;
}

export interface ReferenceAutolink {
  /** Where `text` starts in the string that was searched. */
  readonly index: number;
  readonly text: string;
  /** What to show for the link, which can be shorter than `text`, as for a commit SHA. */
  readonly label: string;
  readonly url: string;
  readonly kind: "reference" | "commit" | "mention";
}

/** Whether the mark is drawn in the text colour alone, so a client may tint it. */
export function isMonochromeSourceControlIcon(icon: SourceControlIcon): boolean {
  return icon.paths.every(
    (path) =>
      (path.fill === undefined || path.fill === "currentColor") &&
      (path.stroke === undefined || path.stroke === "currentColor"),
  );
}

/**
 * For a host whose server signs in per hostname, with a saved token or one of a CLI's logins.
 * Its `settings` include `hostCredentialSettingsFields`, and clients show controls for those
 * instead of the generic settings form.
 */
export interface SourceControlHostCredentials {
  /** The command name, as `gh`. */
  readonly cliName: string;
  /** The CLI's product name, as `GitHub CLI`. */
  readonly cliLabel: string;
  readonly loginCommand: string;
  /** The variable the server reads a token from, which a saved token takes precedence over. */
  readonly tokenEnvVar: string;
  /** What a token must be granted, completing "Give it …". */
  readonly tokenAccess: string;
  readonly newTokenUrl: (host: string) => string;
  /** Signing in through the forge's own app instead of a token or CLI login. */
  readonly appSignIn?: SourceControlAppSignIn;
}

/**
 * A forge app the server signs in to with a device code, on the hosts it is registered on. The
 * session it keeps is the `signIns` setting, which takes precedence over everything but a saved
 * token.
 */
export interface SourceControlAppSignIn {
  /** The app's name on the forge, as the consent screen shows it. */
  readonly appName: string;
  readonly hosts: ReadonlyArray<string>;
  /** Where an account or organization installs the app so it can reach its repositories. */
  readonly installUrl: string;
  /** Where the user revokes the app's access entirely. */
  readonly revokeUrl: string;
}

export const SourceControlHostName = TrimmedNonEmptyString.pipe(
  Schema.decodeTo(Schema.String, SchemaTransformation.toLowerCase()),
);

export const HostAccountChoice = Schema.Struct({
  account: Schema.optionalKey(TrimmedNonEmptyString),
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
});
export type HostAccountChoice = typeof HostAccountChoice.Type;

/** Per-hostname settings of a host with `credentials`, keyed by lower-case hostname. */
export const hostCredentialSettingsFields = {
  hosts: Schema.Record(SourceControlHostName, HostAccountChoice).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
    Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
  ),
  tokens: Schema.Record(SourceControlHostName, SettingsSecretValue).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
    secretSetting,
    Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
  ),
  /** The serialized session of an `appSignIn`, owned by the server's driver. */
  signIns: Schema.Record(SourceControlHostName, TrimmedString).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
    secretSetting,
    Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
  ),
};

export const HostCredentialSettings = Schema.Struct(hostCredentialSettingsFields);
export type HostCredentialSettings = typeof HostCredentialSettings.Type;

/**
 * What the server and every client know about a forge. It is plain data and pure functions so
 * one copy serves both sides; a lint rule keeps UI runtimes out of `shared/`.
 */
export interface SourceControlDefinition {
  readonly kind: SourceControlProviderKind;
  readonly label: string;
  readonly pickerLabel: string;
  /** Null for a host without a mark of its own; clients draw a generic change request glyph. */
  readonly icon: SourceControlIcon | null;
  /** Further words settings search finds this host by, besides its label. */
  readonly searchKeywords?: ReadonlyArray<string>;
  readonly credentials?: SourceControlHostCredentials;
  /** Command and optional token page URL for CLI-backed hosts without built-in token settings. */
  readonly cliSignIn?: SourceControlCliSignIn;
  readonly changeRequest: ChangeRequestTerminology;
  readonly repositoryPathHint: string;
  readonly publicHost: string | null;
  readonly publishDescription: string;
  readonly publishHost: (signedInHost: string | null) => string;
  readonly newRepositoryOwner: (account: string | null) => { readonly owner: string | null } | null;
  readonly defaultCloneTransport: "https" | "ssh";
  readonly changeRequestUrl: (input: ChangeRequestUrlInput) => string | null;
  /** Declarative URL templates sent to clients so review links parse without rebuilding clients. */
  readonly changeRequestUrlPatterns?: ReadonlyArray<SourceControlChangeRequestUrlPattern>;
  /** Declarative URL template with `{repository}`, `{number}`, and optional `{host}` for clients. */
  readonly changeRequestUrlTemplate?: string;
  readonly commitUrl?: (input: CommitUrlInput) => string | null;
  /** `known` is set when the caller already knows this host serves the URL's repository. */
  readonly parseCommitUrl?: (url: URL, known: boolean) => CommitLink | null;
  /** Null when the URL is not one of this host's change requests. */
  readonly parseChangeRequestUrl: (url: URL) => ParsedChangeRequestUrl | null;
  /**
   * Null when the URL is not one of this host's issues. Absent for a host with none. `known` is
   * set when the caller already knows this host serves the URL's repository.
   */
  readonly parseIssueUrl?: (url: URL, known: boolean) => IssueLink | null;
  /**
   * The repository URL when `url` is a page inside one of this host's repositories. `known` is set
   * when the caller already knows this host serves the URL's repository. Off a known host, return
   * `url.href` when the path may already be a clone URL, so no rewrite happens.
   */
  readonly repositoryUrlFromPage?: (url: URL, known: boolean) => string | null;
  /**
   * The change request URL a `reference` autolink might name, such as a GitHub `#123` written
   * through the issue route. Only a candidate: the caller must read it as a change request
   * before treating it as one.
   */
  readonly changeRequestUrlFromReferenceAutolink: (url: URL) => string | null;
  /**
   * The actions this host can take on a change request, the same list its server provider
   * declares in `capabilities.actions`.
   */
  readonly changeRequestActions: ReadonlySet<PullRequestAction>;
  readonly checkoutCommand: (changeRequest: ChangeRequestCheckoutInput) => string | null;
  /**
   * Matches a shell command that merges or closes a change request with this host's CLI, which
   * sends T3 no notification of its own. Absent for a host with no such CLI.
   */
  readonly changeRequestCloseCommand?: RegExp;
  /**
   * Matches a shell command that opens a change request with this host's CLI and prints its URL
   * on a line of its own. Absent for a host with no such CLI.
   */
  readonly changeRequestCreateCommand?: RegExp;
  readonly authorProfileUrl: (
    author: Pick<PullRequestActor, "login" | "isBot">,
    repositoryUrl: string,
  ) => string | null;
  /**
   * The references this host's own renderer links in plain text, such as `#12` or a commit SHA,
   * resolved against `repositoryUrl`, in the order they appear. Absent for a host whose grammar
   * T3 does not apply.
   */
  readonly referenceAutolinks?: (
    text: string,
    repositoryUrl: string,
  ) => ReadonlyArray<ReferenceAutolink>;
  /** True when the host renders a single newline in change request text as a line break. */
  readonly hardLineBreaks?: boolean;
  /** True when the host's change request activity carries no review verdicts, so who approved is unknown. */
  readonly omitsReviewVerdicts?: boolean;
  /** Where the host lists a change request's checks. Absent means the change request's own page. */
  readonly changeRequestChecksUrl?: (changeRequestUrl: string) => string;
  /**
   * The actions a server too old to report `capabilities.actions` could still take on this host's
   * change requests. Absent means none.
   */
  readonly changeRequestActionsWhenUnreported?: ReadonlySet<PullRequestAction>;
  /**
   * `host` when the server lists change requests in many repositories on this host with one read,
   * so a page's size bounds the rows of every repository together. Absent means one read per
   * repository.
   */
  readonly changeRequestListScope?: "host" | "repository";
  readonly reviewSummaryRequired: (verdict: PullRequestReviewVerdict) => boolean;
  readonly checkoutCommandArgument: (input: string) => string | null;
  readonly isChangeRequestReference: (url: string) => boolean;
  readonly isChangeRequestInRepository: (
    identity: ChangeRequestProjectIdentity,
    link: ChangeRequestLink | CommitLink,
  ) => boolean;
  readonly canReadChangeRequestOnHost: (
    identity: ChangeRequestProjectIdentity,
    link: ChangeRequestLink,
  ) => boolean;
  readonly checkoutChangeRequestHost: (identity: ChangeRequestProjectIdentity) => string | null;
  /**
   * The ref the target repository publishes change request `number`'s head under, which names the
   * head even when it lives in a fork. Absent for a host that publishes none.
   */
  readonly changeRequestHeadRef?: (number: number) => string;
  /** Null when this host does not claim the remote. Asked in the registry's recognition order. */
  readonly recognizeRemote: (remote: GitRemoteHost) => SourceControlProviderInfo | null;
  /** The host change requests in the project are listed and keyed under. */
  readonly changeRequestHost?: (identity: ChangeRequestHostIdentity) => string;
  /**
   * What the host's tools take to select the project's repository. Absent means the repository
   * path, `owner/name`.
   */
  readonly repositorySelector?: (identity: RepositorySelectorIdentity) => string | null;
  /**
   * The container the project's issues live in, where that is not its repository: Azure DevOps
   * keeps work items per project. Null when the repository cannot be placed.
   */
  readonly issueScope?: (identity: IssueScopeIdentity) => string | null;
  /**
   * The key of a remote's lower case `host/path`, `.git` suffix kept, for a host that spells it
   * apart from `normalizeGitRemoteUrl`: over SSH and the web, or with `.git` as part of the name.
   * Null when the key is not this host's. Persisted keys are built with it: output must not change.
   */
  readonly repositoryKeyFromRemote?: (key: string) => string | null;
  /**
   * For a host with more than one spelling of a repository key: the one every spelling compares
   * equal under. Null when the key is not this host's.
   */
  readonly canonicalRepositoryKey?: (key: string) => string | null;
  /**
   * Null when `url` is not media this host keeps behind a credential. A client cannot load such
   * media itself, so it asks the server, whose driver for this host fetches it.
   */
  readonly mediaUrl?: (url: URL) => SourceControlMediaUrl | null;
  /**
   * A URL `mediaUrl` claims for the bytes of `path` at full commit `sha` in the repository at
   * `repositoryUrl`. Null or absent when the host cannot serve one.
   */
  readonly rawFileUrl?: (input: {
    readonly repositoryUrl: string;
    readonly sha: string;
    readonly path: string;
  }) => string | null;
  readonly settings?: SourceControlHostSettingsSchema;
}

export type SourceControlHostSettingsSchema = {
  readonly fields: Readonly<Record<string, Schema.Top>>;
} & Schema.Decoder<object>;

const FULL_COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu;

export function parseCommitPath(url: URL, route: RegExp): CommitLink | null {
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const match = route.exec(url.pathname);
  const repository = match?.[1];
  const sha = match?.[2];
  return repository && sha && FULL_COMMIT_SHA.test(sha)
    ? {
        host: url.hostname.toLowerCase(),
        repository: canonicalRepositoryPath(repository),
        sha: sha.toLowerCase(),
        ...(url.port ? { authority: url.host.toLowerCase() } : {}),
      }
    : null;
}

export function buildCommitUrl(
  { host, repository, sha, remoteUrl, webUrl }: CommitUrlInput,
  route: string,
): string | null {
  if (!repository || !FULL_COMMIT_SHA.test(sha)) return null;
  try {
    const url = new URL(webUrl || `${remoteWebOrigin(host, remoteUrl)}/${repository}`);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.pathname = changeRequestUrlBelow(url.pathname, `${route}/${sha.toLowerCase()}`);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * Reads a change request from `url` with `route`, whose first group is the repository path and
 * second the number.
 */
export function parseChangeRequestPath(url: URL, route: RegExp): ParsedChangeRequestUrl | null {
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const match = route.exec(url.pathname);
  const repository = match?.[1];
  const number = Number(match?.[2]);
  return repository && Number.isSafeInteger(number) && number > 0
    ? {
        host: url.hostname.toLowerCase(),
        repository: canonicalRepositoryPath(repository),
        number,
        repositoryUrl: `${url.origin}/${repository}`,
      }
    : null;
}

/** Reads an issue from `url` with `route`, whose groups are the scope and the issue number. */
export function parseIssuePath(url: URL, route: RegExp): IssueLink | null {
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const match = route.exec(url.pathname);
  const scope = match?.[1];
  const number = Number(match?.[2]);
  return scope && Number.isSafeInteger(number) && number > 0
    ? { host: url.hostname.toLowerCase(), scope: scope.toLowerCase(), key: String(number) }
    : null;
}

/** Reads a repository page from `url` with `route`, whose first group is the repository path. */
export function repositoryUrlFromPagePath(url: URL, route: RegExp): string | null {
  const repository = route.exec(url.pathname)?.[1];
  if (!repository) return null;
  // Keeps the credentials and port a private clone relies on.
  const repositoryUrl = new URL(url);
  repositoryUrl.pathname = `/${repository}`;
  repositoryUrl.search = "";
  repositoryUrl.hash = "";
  return repositoryUrl.href;
}

export function changeRequestUrlBelow(webUrl: string, route: string): string {
  return `${webUrl.replace(/\/+$/u, "")}/${route}`;
}

/** An HTTP remote on `host` names the server's web origin, port included; SSH remotes do not. */
export function remoteWebOrigin(host: string, remoteUrl: string | undefined): string {
  try {
    const remote = new URL(remoteUrl ?? "");
    if (
      (remote.protocol === "http:" || remote.protocol === "https:") &&
      (remote.hostname.toLowerCase() === host.toLowerCase() ||
        remote.host.toLowerCase() === host.toLowerCase())
    ) {
      return remote.origin;
    }
  } catch {
    // SSH remotes do not specify the server's web origin.
  }
  return `https://${host}`;
}

export function isSafeHttpUrl(value: string): boolean {
  return httpUrl(value) !== null;
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isValidRepositoryPath(value: string): boolean {
  if (value.length === 0 || value.startsWith("/") || value.endsWith("/")) return false;
  for (const segment of value.split("/")) {
    if (segment.length === 0 || segment === "." || segment === ".." || /\s/u.test(segment)) {
      return false;
    }
  }
  return true;
}

function effectivePort(url: URL): string {
  if (url.port !== "") return url.port;
  return url.protocol === "http:" ? "80" : "443";
}

function matchesPatternHost(url: URL, patternHost: string): boolean {
  const normalized = patternHost.trim().toLowerCase();
  if (normalized.length === 0) return false;
  const hasExplicitPort = /:\d+$/u.test(normalized);
  try {
    const parsed = new URL(`https://${normalized}`);
    if (url.hostname.toLowerCase() !== parsed.hostname.toLowerCase()) return false;
    return hasExplicitPort ? effectivePort(url) === effectivePort(parsed) : true;
  } catch {
    return false;
  }
}

/**
 * Matches a declarative change request URL template (`{repository}` and `{number}` with a non-empty
 * literal separator) without RegExp or `URLPattern`, so web, Node, and Hermes agree identically.
 */
export function parseChangeRequestUrlPattern(
  url: URL,
  pattern: SourceControlChangeRequestUrlPattern,
  defaultHost: string | null = null,
): ParsedChangeRequestUrl | null {
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (!matchesPatternHost(url, pattern.host)) return null;

  const template = pattern.path.trim();
  if (!template.startsWith("/")) return null;
  const repoToken = "{repository}";
  const numberToken = "{number}";
  const repoIdx = template.indexOf(repoToken);
  const numIdx = template.indexOf(numberToken);
  if (
    repoIdx < 0 ||
    numIdx < 0 ||
    template.indexOf(repoToken, repoIdx + 1) >= 0 ||
    template.indexOf(numberToken, numIdx + 1) >= 0
  ) {
    return null;
  }

  const pathname = url.pathname;
  let rawRepository: string | null = null;
  let number: number | null = null;

  if (repoIdx < numIdx) {
    const prefix = template.slice(0, repoIdx);
    const middle = template.slice(repoIdx + repoToken.length, numIdx);
    const suffix = template.slice(numIdx + numberToken.length);
    if (middle.length === 0 || !pathname.startsWith(prefix)) return null;

    let searchFrom = prefix.length + 1;
    while (searchFrom < pathname.length) {
      const midPos = pathname.indexOf(middle, searchFrom);
      if (midPos < 0) break;
      searchFrom = midPos + 1;
      const candidateRepo = pathname.slice(prefix.length, midPos);
      if (!isValidRepositoryPath(candidateRepo)) continue;
      const afterMiddle = pathname.slice(midPos + middle.length);
      let digitEnd = 0;
      while (digitEnd < afterMiddle.length && isAsciiDigit(afterMiddle.charCodeAt(digitEnd))) {
        digitEnd += 1;
      }
      if (digitEnd === 0) continue;
      const rest = afterMiddle.slice(digitEnd);
      if (suffix.length > 0) {
        if (!rest.startsWith(suffix)) continue;
        const tail = rest.slice(suffix.length);
        if (tail.length > 0 && !suffix.endsWith("/") && !tail.startsWith("/")) continue;
      } else if (rest.length > 0 && !rest.startsWith("/")) {
        continue;
      }
      const parsedNumber = Number(afterMiddle.slice(0, digitEnd));
      if (!Number.isSafeInteger(parsedNumber) || parsedNumber <= 0) continue;
      rawRepository = candidateRepo;
      number = parsedNumber;
      break;
    }
  } else {
    const prefix = template.slice(0, numIdx);
    const middle = template.slice(numIdx + numberToken.length, repoIdx);
    const suffix = template.slice(repoIdx + repoToken.length);
    if (middle.length === 0 || !pathname.startsWith(prefix)) return null;

    const afterPrefix = pathname.slice(prefix.length);
    let digitEnd = 0;
    while (digitEnd < afterPrefix.length && isAsciiDigit(afterPrefix.charCodeAt(digitEnd))) {
      digitEnd += 1;
    }
    if (digitEnd === 0) return null;
    const parsedNumber = Number(afterPrefix.slice(0, digitEnd));
    if (!Number.isSafeInteger(parsedNumber) || parsedNumber <= 0) return null;
    const afterNumber = afterPrefix.slice(digitEnd);
    if (!afterNumber.startsWith(middle)) return null;
    const afterMiddle = afterNumber.slice(middle.length);
    if (suffix.length > 0) {
      let searchFrom = 1;
      while (searchFrom < afterMiddle.length) {
        const suffixPos = afterMiddle.indexOf(suffix, searchFrom);
        if (suffixPos <= 0) break;
        searchFrom = suffixPos + 1;
        const tail = afterMiddle.slice(suffixPos + suffix.length);
        if (tail.length > 0 && !suffix.endsWith("/") && !tail.startsWith("/")) continue;
        const candidateRepo = afterMiddle.slice(0, suffixPos);
        if (!isValidRepositoryPath(candidateRepo)) continue;
        rawRepository = candidateRepo;
        number = parsedNumber;
        break;
      }
    } else {
      const candidateRepo = afterMiddle.replace(/\/+$/u, "");
      if (!isValidRepositoryPath(candidateRepo)) return null;
      rawRepository = candidateRepo;
      number = parsedNumber;
    }
  }

  if (rawRepository === null || number === null) return null;
  const targetHost = (
    pattern.repositoryHost?.trim() ||
    defaultHost?.trim() ||
    url.hostname
  ).toLowerCase();
  const sameHost = targetHost === url.hostname.toLowerCase();
  const repositoryUrl = sameHost
    ? `${url.origin}/${rawRepository}`
    : `${url.protocol}//${targetHost}/${rawRepository}`;
  return {
    host: targetHost,
    repository: canonicalRepositoryPath(rawRepository),
    number,
    ...(sameHost && url.port ? { authority: url.host.toLowerCase() } : {}),
    repositoryUrl,
  };
}

export function formatChangeRequestUrlTemplate(
  template: string,
  { host, repository, number, remoteUrl }: ChangeRequestUrlInput,
): string | null {
  const cleanRepo = repository.trim().replace(/^\/+|\/+$/gu, "");
  if (!isValidRepositoryPath(cleanRepo) || !Number.isSafeInteger(number) || number <= 0) {
    return null;
  }
  const rendered = template
    .trim()
    .replaceAll("{host}", host.trim())
    .replaceAll("{repository}", cleanRepo)
    .replaceAll("{number}", String(number));
  if (rendered.length === 0) return null;
  try {
    const url = rendered.startsWith("/")
      ? new URL(rendered, remoteWebOrigin(host, remoteUrl))
      : new URL(rendered);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function sanitizeCliSignIn(
  cliSignIn: SourceControlCliSignIn | undefined,
): SourceControlCliSignIn | undefined {
  if (cliSignIn === undefined) return undefined;
  const command = cliSignIn.command.trim();
  if (command.length === 0) return undefined;
  const tokenUrl = cliSignIn.tokenUrl?.trim();
  return tokenUrl && isSafeHttpUrl(tokenUrl) ? { command, tokenUrl } : { command };
}

/** Extracts the pure-data client view of a host definition for wire delivery to clients. */
export function toClientSourceControlDefinition(
  definition: SourceControlDefinition,
): SourceControlClientDefinition {
  const cliSignIn = sanitizeCliSignIn(definition.cliSignIn);
  return {
    kind: definition.kind,
    label: definition.label,
    pickerLabel: definition.pickerLabel,
    icon: definition.icon,
    ...(definition.searchKeywords && definition.searchKeywords.length > 0
      ? { searchKeywords: [...definition.searchKeywords] }
      : {}),
    ...(cliSignIn !== undefined ? { cliSignIn } : {}),
    changeRequest: { ...definition.changeRequest },
    repositoryPathHint: definition.repositoryPathHint,
    publicHost: definition.publicHost,
    publishDescription: definition.publishDescription,
    defaultCloneTransport: definition.defaultCloneTransport,
    changeRequestActions: [...definition.changeRequestActions],
    ...(definition.changeRequestUrlPatterns && definition.changeRequestUrlPatterns.length > 0
      ? { changeRequestUrlPatterns: [...definition.changeRequestUrlPatterns] }
      : {}),
    ...(definition.changeRequestUrlTemplate
      ? { changeRequestUrlTemplate: definition.changeRequestUrlTemplate }
      : {}),
    ...(definition.hardLineBreaks !== undefined
      ? { hardLineBreaks: definition.hardLineBreaks }
      : {}),
    ...(definition.omitsReviewVerdicts !== undefined
      ? { omitsReviewVerdicts: definition.omitsReviewVerdicts }
      : {}),
    ...(definition.changeRequestListScope !== undefined
      ? { changeRequestListScope: definition.changeRequestListScope }
      : {}),
  };
}

/** Rehydrates a server-sent plugin definition into a client-side `SourceControlDefinition`. */
export function fromClientSourceControlDefinition(
  data: SourceControlClientDefinition,
): SourceControlDefinition {
  const cliSignIn = sanitizeCliSignIn(data.cliSignIn);
  const publicHostLower = data.publicHost?.trim().toLowerCase() ?? null;
  const patterns = data.changeRequestUrlPatterns ?? [];
  const parseChangeRequestUrl = (url: URL): ParsedChangeRequestUrl | null => {
    for (const pattern of patterns) {
      const parsed = parseChangeRequestUrlPattern(url, pattern, publicHostLower);
      if (parsed !== null) return parsed;
    }
    return null;
  };
  return {
    kind: data.kind,
    label: data.label,
    pickerLabel: data.pickerLabel,
    icon: data.icon,
    ...(data.searchKeywords !== undefined ? { searchKeywords: data.searchKeywords } : {}),
    ...(cliSignIn !== undefined ? { cliSignIn } : {}),
    changeRequest: data.changeRequest,
    repositoryPathHint: data.repositoryPathHint,
    publicHost: publicHostLower,
    publishDescription: data.publishDescription,
    publishHost: (signedInHost) => signedInHost ?? publicHostLower ?? "your server",
    newRepositoryOwner: () => null,
    defaultCloneTransport: data.defaultCloneTransport,
    changeRequestUrl: (input) =>
      data.changeRequestUrlTemplate
        ? formatChangeRequestUrlTemplate(data.changeRequestUrlTemplate, input)
        : null,
    ...(data.changeRequestUrlPatterns !== undefined
      ? { changeRequestUrlPatterns: data.changeRequestUrlPatterns }
      : {}),
    ...(data.changeRequestUrlTemplate !== undefined
      ? { changeRequestUrlTemplate: data.changeRequestUrlTemplate }
      : {}),
    parseChangeRequestUrl,
    changeRequestUrlFromReferenceAutolink: () => null,
    changeRequestActions: new Set(data.changeRequestActions),
    checkoutCommand: () => null,
    authorProfileUrl: () => null,
    ...(data.hardLineBreaks !== undefined ? { hardLineBreaks: data.hardLineBreaks } : {}),
    ...(data.omitsReviewVerdicts !== undefined
      ? { omitsReviewVerdicts: data.omitsReviewVerdicts }
      : {}),
    ...(data.changeRequestListScope !== undefined
      ? { changeRequestListScope: data.changeRequestListScope }
      : {}),
    reviewSummaryRequired: () => false,
    checkoutCommandArgument: () => null,
    isChangeRequestReference: (value) => {
      const url = httpUrl(value);
      return url !== null && parseChangeRequestUrl(url) !== null;
    },
    isChangeRequestInRepository: (identity, link) =>
      isChangeRequestInProjectRepository(
        projectChangeRequestHost(identity, data.kind),
        identity,
        link,
      ),
    canReadChangeRequestOnHost: (identity, link) =>
      isChangeRequestOnProjectHost(projectChangeRequestHost(identity, data.kind), identity, link),
    checkoutChangeRequestHost: (identity) => projectChangeRequestHost(identity, undefined) ?? null,
    recognizeRemote: (remote) =>
      publicHostLower !== null &&
      (remote.hostname === publicHostLower || remote.host === publicHostLower)
        ? {
            kind: data.kind,
            name: data.label,
            baseUrl: `https://${publicHostLower}`,
          }
        : null,
  };
}

export function defineSourceControl<const Definition extends SourceControlDefinition>(
  definition: Definition,
): Definition {
  return definition;
}

export function isChangeRequestAuthorityOfProject(
  identity: ChangeRequestProjectIdentity,
  link: ChangeRequestLink | CommitLink,
): boolean {
  if (link.authority === undefined) return true;
  try {
    const remote = new URL(identity.locator.remoteUrl);
    if (remote.protocol === "http:" || remote.protocol === "https:") {
      return remote.host.toLowerCase() === link.authority;
    }
  } catch {
    // SSH remotes do not specify the server's HTTP port.
  }
  return true;
}

/** The host of the project's repository key, or `kind` when the key has none. */
export function projectChangeRequestHost<const Kind extends string | undefined>(
  identity: ChangeRequestHostIdentity,
  kind: Kind,
): string | Kind {
  const host = identity?.canonicalKey?.split("/")[0]?.trim();
  return host === undefined || host.length === 0 ? kind : host.toLowerCase();
}

/** `projectHost` is the project's `changeRequestHost`. */
export function isChangeRequestOnProjectHost(
  projectHost: string,
  identity: ChangeRequestProjectIdentity,
  link: ChangeRequestLink | CommitLink,
): boolean {
  if (!isChangeRequestAuthorityOfProject(identity, link)) return false;
  return projectHost === link.host.toLowerCase() || projectHost === link.authority;
}

function projectRepositoryPath(identity: ChangeRequestProjectIdentity): string | null {
  return (
    identity.displayName ??
    (identity.owner && identity.name ? `${identity.owner}/${identity.name}` : null)
  );
}

export function isChangeRequestInProjectRepository(
  projectHost: string,
  identity: ChangeRequestProjectIdentity,
  link: ChangeRequestLink | CommitLink,
): boolean {
  const repository = projectRepositoryPath(identity);
  return (
    repository !== null &&
    canonicalRepositoryPath(repository) === canonicalRepositoryPath(link.repository) &&
    isChangeRequestOnProjectHost(projectHost, identity, link)
  );
}

function hasBracketedHost(text: string): boolean {
  const atBracket = text.indexOf("@[");
  const hostStart = atBracket >= 0 ? atBracket + 1 : 0;
  return text.startsWith("[", hostStart) && text.includes("]", hostStart + 1);
}

// Follows Git's connect.c split (brackets on remote and host part) and ssh's last-"@" split.
function scpRemoteHost(remote: string): string | null {
  const colon = remote.indexOf(":");
  if (colon < 0 || remote.includes("://")) return null;
  const slash = remote.indexOf("/");
  if (slash >= 0 && slash < colon) return null;
  const userHost = remote.slice(0, colon);
  if (hasBracketedHost(remote) || hasBracketedHost(userHost)) return null;
  if (userHost.startsWith("-") || remote.startsWith("-", colon + 1)) return null;
  const at = userHost.lastIndexOf("@");
  const host = at > 0 ? userHost.slice(at + 1) : "";
  return host.trim().length > 0 ? host : null;
}

/** Null when the remote names no host, such as a local path. */
export function parseGitRemoteHost(remoteUrl: string): GitRemoteHost | null {
  const trimmed = remoteUrl.trim();
  if (trimmed.length === 0) return null;
  let host: string;
  const scpHost = scpRemoteHost(trimmed) ?? userlessScpRemoteHost(trimmed);
  if (scpHost) {
    host = scpHost.toLowerCase();
  } else {
    try {
      const url = new URL(trimmed);
      host = (url.protocol === "ssh:" ? url.hostname : url.host).toLowerCase();
    } catch {
      return null;
    }
  }
  if (host.length === 0) return null;
  let hostname: string;
  try {
    hostname = new URL(`https://${host}`).hostname.toLowerCase();
  } catch {
    hostname = host.replace(/:\d+$/u, "").toLowerCase();
  }
  return { remoteUrl: trimmed, host, hostname };
}

/** What a remote on a host no definition claims reads as. */
export function unknownRemoteProvider(remote: GitRemoteHost): SourceControlProviderInfo {
  return {
    kind: SourceControlProviderKind.make("unknown"),
    name: remote.host,
    baseUrl: `https://${remote.host}`,
  };
}

/** What `definition` alone makes of a remote, for a host's own code that asks only about itself. */
export function recognizeRemoteWith(
  definition: Pick<SourceControlDefinition, "recognizeRemote">,
  remoteUrl: string,
): SourceControlProviderInfo | null {
  const remote = parseGitRemoteHost(remoteUrl);
  return remote === null ? null : definition.recognizeRemote(remote);
}

function defaultRepositorySelector(
  identity: RepositorySelectorIdentity | null | undefined,
): string | null {
  if (!identity) return null;
  if (identity.displayName) return identity.displayName;
  return identity.owner && identity.name ? `${identity.owner}/${identity.name}` : null;
}

export const UNKNOWN_SOURCE_CONTROL_CLIENT: SourceControlDefinition = {
  kind: SourceControlProviderKind.make("unknown"),
  label: "source control",
  pickerLabel: "source control",
  icon: null,
  changeRequest: {
    shortLabel: "change request",
    shortLabelWithArticle: "a change request",
    singular: "change request",
    plural: "change requests",
  },
  repositoryPathHint: "URL",
  publicHost: null,
  publishDescription: "Your signed-in server",
  publishHost: (signedInHost) => signedInHost ?? "your server",
  newRepositoryOwner: () => null,
  defaultCloneTransport: "ssh",
  changeRequestUrl: () => null,
  parseChangeRequestUrl: () => null,
  changeRequestUrlFromReferenceAutolink: () => null,
  changeRequestActions: new Set(),
  checkoutCommand: () => null,
  authorProfileUrl: () => null,
  reviewSummaryRequired: () => false,
  checkoutCommandArgument: () => null,
  isChangeRequestReference: () => false,
  checkoutChangeRequestHost: () => null,
  recognizeRemote: () => null,
  isChangeRequestInRepository: (identity, link) =>
    isChangeRequestInProjectRepository(
      projectChangeRequestHost(identity, "unknown"),
      identity,
      link,
    ),
  canReadChangeRequestOnHost: (identity, link) =>
    isChangeRequestOnProjectHost(projectChangeRequestHost(identity, "unknown"), identity, link),
};

export interface ParsedChangeRequest {
  readonly definition: SourceControlDefinition;
  readonly link: ParsedChangeRequestUrl;
}

export interface ParsedCommit {
  readonly definition: SourceControlDefinition;
  readonly link: CommitLink;
}

export interface SourceControlMedia extends SourceControlMediaUrl {
  readonly definition: SourceControlDefinition;
}

export interface SourceControlDefinitionRegistry {
  readonly definitions: ReadonlyArray<SourceControlDefinition>;
  readonly get: (kind: string | null | undefined) => SourceControlDefinition;
  readonly find: (kind: string) => SourceControlDefinition | undefined;
  readonly findByPublicHost: (hostname: string) => SourceControlDefinition | undefined;
  /**
   * The host whose `publicHost` is `hostname` or a parent domain of it, such as GitHub for
   * `gist.github.com`: which host a link is on, not one T3 can read from.
   */
  readonly findByPublicDomain: (hostname: string) => SourceControlDefinition | undefined;
  /** The first host, in registry order, that reads `url` as one of its change requests. */
  readonly parseChangeRequestUrl: (url: string) => ParsedChangeRequest | null;
  /** The first host, in registry order, that reads `url` as one of its issues, or `kind` alone. */
  readonly parseIssueUrl: (
    url: string,
    kind?: SourceControlProviderKind,
  ) => { readonly definition: SourceControlDefinition; readonly link: IssueLink } | null;
  readonly parseCommitUrl: (url: string, kind?: SourceControlProviderKind) => ParsedCommit | null;
  readonly findByChangeRequestUrl: (url: string) => SourceControlDefinition | undefined;
  readonly hostLabelForChangeRequestUrl: (url: string) => string;
  readonly isSameChangeRequest: (left: string, right: string) => boolean;
  readonly changeRequestUrlFromReferenceAutolink: (url: string) => string | null;
  /** The repository a page URL copied from a browser is in, such as a branch or file view. */
  readonly repositoryUrlFromPage: (url: string) => string | null;
  /**
   * The host a remote is on, from the first definition in recognition order that claims it, or an
   * unknown host. Null when the remote names no host.
   */
  readonly recognizeRemote: (remoteUrl: string) => SourceControlProviderInfo | null;
  /** `normalizeGitRemoteUrl`, in the spelling the remote's host uses on the web. */
  readonly repositoryKeyFromRemote: (remoteUrl: string) => string;
  readonly canonicalRepositoryKey: (key: string) => string;
  /** The host that has more than one spelling of `key`, if any does. */
  readonly findByRepositoryKey: (key: string) => SourceControlDefinition | undefined;
  readonly repositorySelector: (
    identity: RepositorySelectorIdentity | null | undefined,
  ) => string | null;
  /** Where the project's issues live: the host's `issueScope`, else its repository. */
  readonly issueScope: (identity: IssueScopeIdentity | null | undefined) => string | null;
  /**
   * Every repository whose issues are the project's own: its primary one, then the fork its
   * `origin` remote names when that is on the same host. Empty for a project with no host.
   */
  readonly issueBindings: (
    identity: RepositoryIdentity | null | undefined,
  ) => ReadonlyArray<IssueBinding>;
  readonly changeRequestHost: <const Kind extends string | undefined>(
    identity: ChangeRequestHostIdentity,
    kind: Kind,
  ) => string | Kind;
  /** The first host, in registry order, that keeps `url` behind a credential. */
  readonly mediaUrl: (url: string) => SourceControlMedia | null;
}

function httpUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

function inOrder(
  definitions: ReadonlyArray<SourceControlDefinition>,
  firstKinds: ReadonlyArray<SourceControlProviderKind> | undefined,
): ReadonlyArray<SourceControlDefinition> {
  const first = (firstKinds ?? []).flatMap(
    (kind) => definitions.find((definition) => definition.kind === kind) ?? [],
  );
  return [...first, ...definitions.filter((definition) => !first.includes(definition))];
}

/**
 * `definitions` sets display order and the fallback for repositories with an unknown host.
 * Claim host-specific URL routes before hosts that accept them on any hostname.
 * Remote recognition needs a separate order because one hostname can carry several hosts' labels.
 */
export function makeSourceControlDefinitionRegistry(
  definitions: ReadonlyArray<SourceControlDefinition>,
  options?: {
    readonly claimChangeRequestUrlsFirst?: ReadonlyArray<SourceControlProviderKind>;
    readonly recognizeRemotesIn?: ReadonlyArray<SourceControlProviderKind>;
  },
): SourceControlDefinitionRegistry {
  const byKind = new Map<string, SourceControlDefinition>();
  for (const definition of definitions) {
    if (byKind.has(definition.kind)) {
      throw new Error(`Source control host '${definition.kind}' is defined more than once.`);
    }
    byKind.set(definition.kind, definition);
  }
  const claimOrder = inOrder(definitions, options?.claimChangeRequestUrlsFirst);
  const recognitionOrder = inOrder(definitions, options?.recognizeRemotesIn);
  // Keys persisted before paths had one spelling still compare equal.
  const canonicalKeyPath = (key: string) => {
    const slash = key.indexOf("/");
    return slash < 0
      ? key
      : `${key.slice(0, slash)}/${canonicalRepositoryPath(key.slice(slash + 1))}`;
  };
  const repositoryKeyOwner = (written: string) => {
    const key = canonicalKeyPath(written);
    for (const definition of definitions) {
      const canonical = definition.canonicalRepositoryKey?.(key);
      if (canonical != null) return { definition, canonical };
    }
    return undefined;
  };
  const remoteOwner = (remote: GitRemoteHost) =>
    recognitionOrder.find((definition) => definition.recognizeRemote(remote) !== null);
  const repositorySelector = (identity: RepositorySelectorIdentity | null | undefined) =>
    identity?.provider === undefined
      ? defaultRepositorySelector(identity)
      : (byKind.get(identity.provider)?.repositorySelector ?? defaultRepositorySelector)(identity);
  const parseChangeRequestUrl = (value: string): ParsedChangeRequest | null => {
    const url = httpUrl(value);
    if (url === null) return null;
    for (const definition of claimOrder) {
      const link = definition.parseChangeRequestUrl(url);
      if (link !== null) return { definition, link };
    }
    return null;
  };
  const issueScope = (identity: IssueScopeIdentity | null | undefined) => {
    const scopeOf =
      identity?.provider === undefined ? undefined : byKind.get(identity.provider)?.issueScope;
    return scopeOf === undefined || identity == null
      ? repositorySelector(identity)
      : scopeOf(identity);
  };
  const changeRequestHost = <const Kind extends string | undefined>(
    identity: ChangeRequestHostIdentity,
    kind: Kind,
  ): string | Kind =>
    (kind === undefined ? undefined : byKind.get(kind)?.changeRequestHost?.(identity)) ??
    projectChangeRequestHost(identity, kind);
  const issueBindings = (identity: RepositoryIdentity | null | undefined) => {
    const tracker = identity?.provider;
    if (!identity || tracker === undefined || tracker === "unknown") return [];
    const scope = issueScope(identity);
    if (scope === null) return [];
    const host = changeRequestHost(identity, tracker);
    const primary = { tracker, host, scope };
    const origin = identity.origin;
    // The origin keeps no provider or web URL, so it is read only on the primary's server. Keys
    // drop schemes and ports, so an HTTP origin must match the primary's remote, its web address
    // when the remote is SSH, else the issue host.
    const originUrl = origin?.remoteUrl === undefined ? null : httpUrl(origin.remoteUrl);
    const primaryUrl =
      (identity.locator?.remoteUrl === undefined ? null : httpUrl(identity.locator.remoteUrl)) ??
      (identity.webUrl === undefined ? null : httpUrl(identity.webUrl));
    if (
      origin === undefined ||
      projectChangeRequestHost(origin, undefined) !==
        projectChangeRequestHost(identity, undefined) ||
      (originUrl !== null &&
        (primaryUrl === null ? originUrl.host !== host : originUrl.origin !== primaryUrl.origin))
    )
      return [primary];
    const originScope = issueScope({
      provider: tracker,
      canonicalKey: origin.canonicalKey,
      displayName: origin.displayName ?? origin.canonicalKey.split("/").slice(1).join("/"),
    });
    if (originScope === null || originScope.toLowerCase() === scope.toLowerCase()) return [primary];
    return [primary, { tracker, host, scope: originScope }];
  };
  return {
    definitions,
    get: (kind) =>
      (kind == null ? definitions[0] : byKind.get(kind)) ?? UNKNOWN_SOURCE_CONTROL_CLIENT,
    find: (kind) => byKind.get(kind),
    findByPublicHost: (hostname) => {
      const host = hostname.toLowerCase();
      return definitions.find((definition) => definition.publicHost === host);
    },
    findByPublicDomain: (hostname) => {
      const host = hostname.toLowerCase();
      return definitions.find(
        (definition) =>
          definition.publicHost !== null &&
          (host === definition.publicHost || host.endsWith(`.${definition.publicHost}`)),
      );
    },
    parseChangeRequestUrl,
    parseIssueUrl: (value, kind) => {
      const url = httpUrl(value);
      if (url === null) return null;
      const preferred = kind === undefined ? undefined : byKind.get(kind);
      for (const definition of kind === undefined ? claimOrder : preferred ? [preferred] : []) {
        const link = definition.parseIssueUrl?.(url, preferred !== undefined) ?? null;
        if (link !== null) return { definition, link };
      }
      return null;
    },
    parseCommitUrl: (value, kind) => {
      const url = httpUrl(value);
      if (url === null) return null;
      const preferred = kind === undefined ? undefined : byKind.get(kind);
      for (const definition of kind === undefined ? claimOrder : preferred ? [preferred] : []) {
        const link = definition.parseCommitUrl?.(url, preferred !== undefined);
        if (link != null) return { definition, link };
      }
      return null;
    },
    findByChangeRequestUrl: (url) => parseChangeRequestUrl(url)?.definition,
    hostLabelForChangeRequestUrl: (url) =>
      parseChangeRequestUrl(url)?.definition.label ?? "the host",
    isSameChangeRequest: (left, right) => {
      const a = parseChangeRequestUrl(left)?.link;
      const b = parseChangeRequestUrl(right)?.link;
      return (
        a !== undefined &&
        b !== undefined &&
        a.host === b.host &&
        a.repository === b.repository &&
        a.number === b.number &&
        a.authority === b.authority
      );
    },
    changeRequestUrlFromReferenceAutolink: (value) => {
      const url = httpUrl(value);
      if (url === null) return null;
      for (const definition of claimOrder) {
        const candidate = definition.changeRequestUrlFromReferenceAutolink(url);
        if (candidate !== null) return candidate;
      }
      return null;
    },
    repositoryUrlFromPage: (value) => {
      const url = httpUrl(value);
      if (url === null) return null;
      // A recognized host's paths are its own, so another host's any-host route never rewrites them.
      const remote = parseGitRemoteHost(value);
      const owner = remote === null ? undefined : remoteOwner(remote);
      if (owner) return owner.repositoryUrlFromPage?.(url, true) ?? null;
      // Elsewhere a path ending in `.git` is already a clone URL, whatever routes it contains.
      if (url.pathname.replace(/\/$/u, "").endsWith(".git")) return null;
      // On an unrecognized host, only rewrite when every route that matches agrees. A route that
      // answers with the page itself says it may already be the clone URL.
      const [repositoryUrl, ...others] = new Set(
        claimOrder.flatMap((definition) => definition.repositoryUrlFromPage?.(url, false) ?? []),
      );
      return repositoryUrl !== undefined && repositoryUrl !== url.href && others.length === 0
        ? repositoryUrl
        : null;
    },
    recognizeRemote: (remoteUrl) => {
      const remote = parseGitRemoteHost(remoteUrl);
      if (remote === null) return null;
      for (const definition of recognitionOrder) {
        const provider = definition.recognizeRemote(remote);
        if (provider !== null) return provider;
      }
      return unknownRemoteProvider(remote);
    },
    repositoryKeyFromRemote: (remoteUrl) => {
      const key = normalizeGitRemoteUrl(remoteUrl);
      const written = parseGitRemoteRepository(remoteUrl, { keepGitSuffix: true });
      if (written === null) return key;
      for (const definition of definitions) {
        const spelled = definition.repositoryKeyFromRemote?.(`${written.host}/${written.path}`);
        if (spelled != null) return spelled;
      }
      return key;
    },
    canonicalRepositoryKey: (key) => repositoryKeyOwner(key)?.canonical ?? canonicalKeyPath(key),
    findByRepositoryKey: (key) => repositoryKeyOwner(key)?.definition,
    repositorySelector,
    issueScope,
    issueBindings,
    changeRequestHost,
    mediaUrl: (value) => {
      const url = httpUrl(value);
      if (url === null) return null;
      for (const definition of definitions) {
        const media = definition.mediaUrl?.(url);
        if (media != null) return { ...media, definition };
      }
      return null;
    },
  };
}

export function readSourceControlHostSettings<S extends SourceControlHostSettingsSchema>(
  schema: S,
  saved: unknown,
): S["Type"] {
  const decode = Schema.decodeUnknownOption(schema as Schema.Decoder<S["Type"]>);
  const decoded = decode(saved ?? {});
  if (decoded._tag === "Some") return decoded.value;
  const fallback = decode({});
  if (fallback._tag === "Some") return fallback.value;
  throw new Error("A source control host settings schema must decode an empty object.");
}
