import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import { trimAsciiWhitespace } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type {
  ChangeRequest,
  ChangeRequestState,
  SourceControlProviderError,
  SourceControlProviderInfo,
  SourceControlProviderKind,
  SourceControlRepositoryCloneUrls,
  SourceControlRepositoryVisibility,
} from "@t3tools/contracts/sourceControl";
import { decodeGitRemotePathSeparators } from "@t3tools/shared/git";

export interface SourceControlLinkSubject {
  readonly title: string;
  readonly body: string | null;
}

/** Return undefined synchronously for unsupported URLs, without starting a lookup. */
export type ResolveSourceControlLink = (input: {
  readonly cwd: string;
  readonly url: URL;
}) => Effect.Effect<SourceControlLinkSubject, SourceControlProviderError> | undefined;

export interface SourceControlProviderContext {
  readonly provider: SourceControlProviderInfo;
  readonly remoteName: string;
  readonly remoteUrl: string;
  readonly requestedHost?: string;
}

export interface SourceControlRefSelector {
  readonly refName: string;
  readonly owner?: string;
  readonly repository?: string;
}

const MAX_ERROR_TRANSPORT_VALUE_LENGTH = 256;

/**
 * The fixed product text a provider failure carries for the user, if it has one. Any other
 * detail may be upstream response text, so callers show a generic message instead.
 */
export function userFacingSourceControlDetail(cause: unknown): string | undefined {
  return typeof cause === "object" &&
    cause !== null &&
    "userFacingDetail" in cause &&
    typeof cause.userFacingDetail === "string"
    ? cause.userFacingDetail
    : undefined;
}

export function repositoryNotFoundDetail(repository: string): string {
  return `Repository ${transportSafeSourceControlErrorValue(repository)} was not found. Check the owner and name and try again.`;
}

export function transportSafeSourceControlErrorValue(value: string): string {
  let printable = "";
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    printable += codePoint !== undefined && (codePoint < 32 || codePoint === 127) ? " " : character;
  }
  const normalized = printable.trim().replace(/\s+/gu, " ");

  let safe = normalized;
  try {
    const url = new URL(normalized);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    safe = url.toString();
  } catch {}

  if (safe.length <= MAX_ERROR_TRANSPORT_VALUE_LENGTH) {
    return safe;
  }

  let end = MAX_ERROR_TRANSPORT_VALUE_LENGTH;
  const before = safe.charCodeAt(end - 1);
  const after = safe.charCodeAt(end);
  if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) {
    end -= 1;
  }
  return safe.slice(0, end);
}

export function parseSourceControlOwnerRef(
  headSelector: string,
): SourceControlRefSelector | undefined {
  const match = /^([^:/\s]+):([^\r\n]+)$/u.exec(trimAsciiWhitespace(headSelector));
  const owner = match?.[1];
  const refName = trimAsciiWhitespace(match?.[2] ?? "");
  return owner && refName ? { owner, refName } : undefined;
}

function normalizeSourceBranch(headSelector: string): string {
  return parseSourceControlOwnerRef(headSelector)?.refName ?? trimAsciiWhitespace(headSelector);
}

export function sourceBranch(input: {
  readonly headSelector: string;
  readonly source?: SourceControlRefSelector;
}): string {
  return input.source?.refName ?? normalizeSourceBranch(input.headSelector);
}

export function sourceControlRefFromInput(input: {
  readonly headSelector: string;
  readonly source?: SourceControlRefSelector;
}): SourceControlRefSelector | undefined {
  return input.source ?? parseSourceControlOwnerRef(input.headSelector);
}

export function repositoryPathFromRemoteUrl(url: string | null): string | null {
  const remote = decodeGitRemotePathSeparators(url?.trim() ?? "");
  const trimmed = /^(?:ssh|git):\/\//iu.test(remote)
    ? remote.split("?", 1)[0]!
    : /^https?:\/\//iu.test(remote)
      ? remote.split(/[?#]/u, 1)[0]!
      : remote;
  if (trimmed.length === 0) {
    return null;
  }

  const match =
    /^(?:[^@/:\s]+@[^:/\s]+:\/?|[^@:/\\\s]{2,}:(?!:)\/?|(?:ssh|https?|git):\/\/[^/\s]+\/)((?:[^/\s]+(?: +[^/\s]+)*\/)+[^/\s]+?(?: +[^/\s]+?)*)(?:\.git)?\/?$/iu.exec(
      trimmed,
    );
  const path = match?.[1]?.trim() ?? "";
  return path.length > 0 ? path : null;
}

/** Only match the exact HTTPS destination. Leave embedded passwords to Git. */
export function httpsCredentialRepository(url: string, host: string): string | null {
  const match =
    /^https:\/\/(?:[\w.-]+@)?([\w.-]+)(?::443)?\/([\w-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(url);
  const repository = match?.[2]?.toLowerCase();
  return match?.[1]?.toLowerCase() === host && repository && !/\/\.{1,2}$/.test(repository)
    ? repository
    : null;
}

export interface CreatedChangeRequest extends ChangeRequest {
  /** Whether the base is the repository's default branch; absent when the reply does not say. */
  readonly intoDefaultBranch?: boolean;
}

export class GitCredentialLookupError extends Schema.TaggedError<GitCredentialLookupError>()(
  "GitCredentialLookupError",
  { cause: Schema.optional(Schema.Defect()), account: Schema.optional(Schema.String) },
) {}

export interface ChangeRequestLookup {
  readonly cwd: string;
  readonly context?: SourceControlProviderContext;
  readonly reference: string;
}

/** A command-scoped login for an effective Git URL. Never contains a token. */
interface GitCredential {
  readonly command: string;
  readonly account: string;
  /** Other exact URLs of the same repository after a rename, known before Git follows a redirect. */
  readonly redirectUrls?: readonly string[];
}

export type GitCredentialHelper = (
  url: string,
  push?: boolean,
) => Effect.Effect<GitCredential | null, GitCredentialLookupError>;

export const FetchCredentialHelper = Context.Reference<GitCredentialHelper | undefined>(
  "t3/sourceControl/FetchCredentialHelper",
  { defaultValue: () => undefined },
);

/**
 * Identifies one branch lookup. A provider may hand what `createsChangeRequestsIn` read from git to
 * the listing that follows in the same lookup; null means every call reads git itself.
 */
export const BranchLookup = Context.Reference<object | null>(
  "@t3tools/source-control-core/server/SourceControlProvider/BranchLookup",
  { defaultValue: () => null },
);

export class SourceControlProvider extends Context.Service<
  SourceControlProvider,
  {
    readonly kind: SourceControlProviderKind;
    readonly gitCredentialHelper?: GitCredentialHelper;
    /** Keep fork reads and fetches under the account that can see the change request. */
    readonly withChangeRequestCheckout?: <A, E, R>(
      input: ChangeRequestLookup,
      checkout: (request: ChangeRequest) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | SourceControlProviderError, R>;
    /** The caller verifies owners, so hosts may drop unsupported `owner:branch` selectors. */
    readonly headBranchProbe?: (input: {
      readonly headSelectors: ReadonlyArray<string>;
      readonly state: "open" | "all";
      /** `owner:branch` to read instead of bare names, when the caller knows the head's owner. */
      readonly ownerHeadSelector?: string | undefined;
    }) => {
      readonly headSelectors: ReadonlyArray<string>;
      readonly limit: number;
      /** Concurrent listings for these selectors can share a host request. */
      readonly batches?: boolean;
    };
    readonly readChangeRequestTemplate?: (input: {
      readonly cwd: string;
      readonly treeish: string;
    }) => Effect.Effect<Option.Option<string>>;
    /** Strip installation mounts from remote paths; absent means use the whole path. */
    readonly repositoryNameFromRemoteUrl?: (url: string) => string | null;
    readonly refineRepositoryIdentity?: (input: {
      readonly identity: RepositoryIdentity;
      readonly resolveContext: (input: {
        readonly cwd: string;
        readonly context: SourceControlProviderContext;
      }) => Effect.Effect<SourceControlProviderContext | null, SourceControlProviderError>;
    }) => Effect.Effect<RepositoryIdentity, SourceControlProviderError>;
    /**
     * The web host serving a remote, for a host whose remote URL may not name it (an SSH alias
     * for one of several servers). It answers for the context's `requestedHost` when the caller
     * narrows to one. Absent, or null, means the remote's own host is the web host.
     */
    readonly resolveRemoteWebHost?: (input: {
      readonly cwd: string;
      readonly context: SourceControlProviderContext;
      readonly resolveContext: (input: {
        readonly cwd: string;
        readonly context: SourceControlProviderContext;
      }) => Effect.Effect<SourceControlProviderContext | null, SourceControlProviderError>;
    }) => Effect.Effect<string | null, SourceControlProviderError>;
    readonly resolveLink?: ResolveSourceControlLink;
    /**
     * Whether `createChangeRequest` from `cwd` targets `repository`, the `owner/name` of the
     * context's remote, for a host whose tools let configuration outside the remotes name another
     * repository. Absent means it does.
     */
    readonly createsChangeRequestsIn?: (input: {
      readonly cwd: string;
      readonly context: SourceControlProviderContext;
      readonly repository: string | null;
    }) => Effect.Effect<boolean>;
    /**
     * Told when T3 records `baseBranch`, a branch name on the host, as the base `branch` was cut
     * from, for a host whose own tools keep that in git config of their own.
     */
    readonly recordBranchBase?: (input: {
      readonly cwd: string;
      readonly branch: string;
      readonly baseBranch: string;
    }) => Effect.Effect<void>;
    /** True when `createChangeRequest` opens the change request as a draft when asked. */
    readonly createsDraftChangeRequests?: boolean;
    /**
     * True when `createChangeRequest` fails and opens nothing while a change request from the same
     * head into the same base is open, so a caller need not look for one first.
     */
    readonly refusesDuplicateChangeRequests?: boolean;
    /**
     * The private companion of the checkout's repository, made when it has none. The branch of
     * a private change request is pushed to `url` and never to the repository itself, which
     * everyone can read. Absent on a host without private change requests.
     */
    readonly privateChangeRequestRemote?: (input: {
      readonly cwd: string;
      readonly context?: SourceControlProviderContext;
    }) => Effect.Effect<
      { readonly url: string; readonly repository: string },
      SourceControlProviderError
    >;
    readonly listChangeRequests: (input: {
      readonly cwd: string;
      readonly context?: SourceControlProviderContext;
      readonly source?: SourceControlRefSelector;
      readonly headSelector: string;
      readonly state: ChangeRequestState | "all";
      readonly limit?: number;
      /**
       * `owner/name` to search instead of the repository `createChangeRequest` targets. Only a
       * host with `createsChangeRequestsIn` can target another repository, so others ignore it.
       */
      readonly repository?: string;
    }) => Effect.Effect<ReadonlyArray<ChangeRequest>, SourceControlProviderError>;
    readonly getChangeRequest: (
      input: ChangeRequestLookup,
    ) => Effect.Effect<ChangeRequest, SourceControlProviderError>;
    /** Returns the change request as the host's reply describes it, or void when the reply lacks it. */
    readonly createChangeRequest: (input: {
      readonly cwd: string;
      readonly context?: SourceControlProviderContext;
      readonly source?: SourceControlRefSelector;
      readonly target?: SourceControlRefSelector;
      readonly baseRefName: string;
      readonly headSelector: string;
      readonly title: string;
      readonly bodyFile: string;
      /** Honored only by a provider with `createsDraftChangeRequests`. */
      readonly draft?: boolean;
      /** Asked only of a provider with `privateChangeRequestRemote`, which holds the head. */
      readonly private?: boolean;
    }) => Effect.Effect<CreatedChangeRequest | void, SourceControlProviderError>;
    readonly getRepositoryCloneUrls: (input: {
      readonly cwd: string;
      readonly context?: SourceControlProviderContext;
      readonly repository: string;
      /** The host the repository is on. Without it, the checkout's host. */
      readonly host?: string;
    }) => Effect.Effect<SourceControlRepositoryCloneUrls, SourceControlProviderError>;
    readonly createRepository: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly visibility: SourceControlRepositoryVisibility;
      readonly expectedHost?: string;
    }) => Effect.Effect<SourceControlRepositoryCloneUrls, SourceControlProviderError>;
    /** Where `createRepository` would create from `cwd`; absent when the definition knows. */
    readonly publishHost?: (input: { readonly cwd: string }) => Effect.Effect<string | null>;
    readonly getDefaultBranch: (input: {
      readonly cwd: string;
      readonly context?: SourceControlProviderContext;
    }) => Effect.Effect<string | null, SourceControlProviderError>;
    readonly checkoutChangeRequest: (input: {
      readonly cwd: string;
      readonly context?: SourceControlProviderContext;
      readonly reference: string;
      readonly force?: boolean;
    }) => Effect.Effect<void, SourceControlProviderError>;
  }
>()("@t3tools/source-control-core/server/SourceControlProvider") {}
