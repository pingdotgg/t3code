import {
  githubIssueScopeFromUrl,
  issueReferenceCompatible,
  issueReferenceHost,
} from "@t3tools/client-runtime/issue-links";
import type { RequirementTracker } from "@t3tools/client-runtime/work-item";
import {
  IssueTrackerKind,
  isMeituanServiceEnabled,
  type IssueRef,
  type IssueTarget,
  type ServerConfig,
} from "@t3tools/contracts";

export type RequirementIssueDetailConfig = Pick<ServerConfig, "environment" | "settings"> & {
  readonly requirementIssueTrackers?: boolean | undefined;
};

export interface RequirementIssueReferenceTarget {
  readonly projectId: IssueTarget["projectId"];
  readonly provider: RequirementTracker;
  readonly host?: string | undefined;
  readonly scope?: string | undefined;
  readonly url?: string | undefined;
  readonly id: string;
}

export type RequirementIssueLegacyDetailInput = IssueTarget & { readonly id: string };

export type RequirementIssueDetailQuery =
  | { readonly kind: "tracker"; readonly input: IssueRef }
  | { readonly kind: "legacy"; readonly input: RequirementIssueLegacyDetailInput };

export interface RequirementIssueDetailResolution {
  /** An incompatible GitHub reference, or a GitHub reference with no resolvable scope. */
  readonly unavailable: boolean;
  /** Reference for the unified tracker detail panel and `issueEnvironment.detail`. */
  readonly trackerReference: IssueRef | null;
  /** Legacy `sourceControlEnvironment.issueDetail` target for GitHub / MEP ONES. */
  readonly legacy: IssueTarget | null;
  /** The detail read the open panel performs; null when it renders unavailable or no query. */
  readonly detailQuery: RequirementIssueDetailQuery | null;
}

/**
 * Mirrors `RequirementIssueDetailPanel`'s branching so the panel and the copy-reference reader
 * build identical detail query inputs, and therefore share the same cache keys.
 */
export function resolveRequirementIssueDetail(
  target: RequirementIssueReferenceTarget,
  config: RequirementIssueDetailConfig | null | undefined,
): RequirementIssueDetailResolution {
  const { projectId, provider, host: rawHost, scope: savedScope, url, id } = target;
  const compatible = issueReferenceCompatible(
    { tracker: provider, host: rawHost, url },
    config?.environment.capabilities,
  );
  const scope =
    savedScope || (provider === "github" ? githubIssueScopeFromUrl(url, id) : undefined);
  const missingGithubScope = provider === "github" && !scope;
  const host = issueReferenceHost(provider, rawHost, url);
  const legacy =
    provider === "github" || provider === "meituan"
      ? ({
          projectId,
          ...(host === undefined ? {} : { host }),
          ...(scope ? { scope } : {}),
          provider,
        } satisfies IssueTarget)
      : null;
  const unavailable = !compatible || missingGithubScope;
  const trackerReference =
    !unavailable && scope && (config?.requirementIssueTrackers || !legacy)
      ? ({
          projectId,
          ...(host === undefined ? {} : { host }),
          scope,
          key: id,
          tracker: IssueTrackerKind.make(provider),
          ...(url ? { url } : {}),
        } satisfies IssueRef)
      : null;
  const detailQuery: RequirementIssueDetailQuery | null = unavailable
    ? null
    : trackerReference !== null
      ? config?.environment.capabilities.issues === true
        ? { kind: "tracker", input: trackerReference }
        : null
      : legacy !== null &&
          (legacy.provider !== "meituan" ||
            isMeituanServiceEnabled(config?.settings, "requirements"))
        ? { kind: "legacy", input: { ...legacy, id } }
        : null;
  return {
    unavailable,
    trackerReference,
    legacy: unavailable ? null : legacy,
    detailQuery,
  };
}
