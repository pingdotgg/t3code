import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type {
  RepositoryIdentity,
  ChangeRequest,
  ChangeRequestState,
  SourceControlProviderError,
  SourceControlProviderInfo,
  SourceControlProviderKind,
  SourceControlRepositoryCloneUrls,
  SourceControlRepositoryVisibility,
  BranchIssue,
  BranchIssueRef,
  BranchIssueDetail,
  Issue,
  IssueSource,
  RequirementIssueDetail,
  IssueOption,
  RequirementIssueError,
  IssueMetadataInput,
  IssueMetadata,
  RequirementIssueCreateInput,
} from "@t3tools/contracts";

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

export const privateCompanionConfigKey = (remoteName: string) =>
  `remote.${remoteName}.t3-private-pr-companion`;

export const privatePullRequestPushConfigKey = (branch: string) =>
  `branch.${branch}.t3-private-pr-companion`;

export type ChangeRequestForCheckout = ChangeRequest & {
  /** Null means the provider reported a private request without a head repository. */
  readonly privateHeadRepository?: string | null;
};

type IssueContext = { readonly cwd: string; readonly source: IssueSource };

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

function parseSourceControlOwnerRef(headSelector: string): SourceControlRefSelector | undefined {
  const match = /^([^:/\s]+):(.+)$/u.exec(headSelector.trim());
  const owner = match?.[1]?.trim();
  const refName = match?.[2]?.trim();
  return owner && refName ? { owner, refName } : undefined;
}

function normalizeSourceBranch(headSelector: string): string {
  return parseSourceControlOwnerRef(headSelector)?.refName ?? headSelector.trim();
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
  const remote = url?.trim() ?? "";
  const trimmed = /^(?:ssh|https?|git):\/\//iu.test(remote) ? remote.split(/[?#]/u, 1)[0]! : remote;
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

export class SourceControlProvider extends Context.Service<
  SourceControlProvider,
  {
    readonly kind: SourceControlProviderKind;
    readonly discoverIssueSources?: (input: {
      readonly cwd: string;
      readonly context: SourceControlProviderContext;
    }) => Effect.Effect<ReadonlyArray<IssueSource>, SourceControlProviderError>;
    readonly issueBoard?: {
      readonly search: (
        input: IssueContext & {
          readonly assignee: string;
          readonly query: string;
          readonly page: number;
        },
      ) => Effect.Effect<
        { readonly issues: ReadonlyArray<Issue>; readonly hasMore: boolean },
        RequirementIssueError
      >;
      readonly read: (
        input: IssueContext & {
          readonly id: string;
          /** Defaults to true. Set false when the caller does not need workflow transitions. */
          readonly includeTransitions?: boolean;
        },
      ) => Effect.Effect<RequirementIssueDetail, RequirementIssueError>;
      readonly people: (
        input: IssueContext & { readonly query: string },
      ) => Effect.Effect<ReadonlyArray<IssueOption>, RequirementIssueError>;
      readonly metadata: (
        input: typeof IssueMetadataInput.Type & IssueContext,
      ) => Effect.Effect<typeof IssueMetadata.Type, RequirementIssueError>;
      readonly create: (
        input: typeof RequirementIssueCreateInput.Type & IssueContext,
      ) => Effect.Effect<Issue, RequirementIssueError>;
      readonly setState: (
        input: IssueContext & { readonly id: string; readonly state: string },
      ) => Effect.Effect<void, RequirementIssueError>;
    };
    readonly issues?: {
      readonly branches?: (input: {
        readonly cwd: string;
        readonly issue: BranchIssueRef;
        readonly context: SourceControlProviderContext;
      }) => Effect.Effect<ReadonlyArray<string>, SourceControlProviderError>;
      readonly read: (input: {
        readonly cwd: string;
        readonly issue: BranchIssueRef;
      }) => Effect.Effect<BranchIssueDetail, SourceControlProviderError>;
      readonly list?: (input: {
        readonly cwd: string;
        readonly branch: string;
        readonly context: SourceControlProviderContext;
      }) => Effect.Effect<ReadonlyArray<BranchIssue>, SourceControlProviderError>;
      readonly update?: (input: {
        readonly cwd: string;
        readonly branch: string;
        readonly context: SourceControlProviderContext;
        readonly issue: BranchIssueRef;
        readonly action: "associate" | "disassociate";
      }) => Effect.Effect<void, SourceControlProviderError>;
    };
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
    readonly getChangeRequest: (input: {
      readonly cwd: string;
      readonly context?: SourceControlProviderContext;
      readonly reference: string;
    }) => Effect.Effect<ChangeRequestForCheckout, SourceControlProviderError>;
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
    }) => Effect.Effect<
      Pick<ChangeRequest, "number" | "title" | "url" | "baseRefName" | "headRefName"> | void,
      SourceControlProviderError
    >;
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
