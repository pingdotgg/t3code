import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, type ScopedThreadRef } from "@t3tools/contracts";

import {
  pullRequestReferenceHostTarget,
  readPullRequestDetailSnapshot,
  resolvePullRequestReferenceHost,
} from "../components/pullRequest/pullRequestDetail.logic";
import { selectActiveRightPanelSurface, useRightPanelStore } from "../rightPanelStore";
import { useProject, useQuietThreadShell } from "../state/entities";
import { pullRequestEnvironment } from "../state/pullRequests";
import { useEnvironmentQuery } from "../state/query";
import { useSupportsMultiplePullRequests } from "./useSupportsMultiplePullRequests";

type PanelPullRequestSurface = Extract<
  NonNullable<ReturnType<typeof selectActiveRightPanelSurface>>,
  { kind: "pull-request" }
>;

function panelPullRequestReference(
  requestedReference: PanelPullRequestSurface | null,
  supportsMultiplePullRequests: boolean,
  repositoryIdentity: Parameters<typeof resolvePullRequestReferenceHost>[1],
) {
  if (requestedReference === null) return null;
  const input = {
    projectId: ProjectId.make(requestedReference.projectId),
    repository: requestedReference.repository,
    number: requestedReference.number,
  };
  return supportsMultiplePullRequests
    ? resolvePullRequestReferenceHost(
        {
          ...input,
          ...(requestedReference.host === undefined ? {} : { host: requestedReference.host }),
        },
        repositoryIdentity,
      )
    : input;
}

export function useOpenPanelPullRequestUrl(threadRef: ScopedThreadRef | null) {
  const surface = useRightPanelStore((state) =>
    selectActiveRightPanelSurface(state.byThreadKey, threadRef),
  );
  const requestedReference = surface?.kind === "pull-request" ? surface : null;
  const environmentId = requestedReference?.environmentId
    ? EnvironmentId.make(requestedReference.environmentId)
    : threadRef?.environmentId;
  const supportsMultiplePullRequests = useSupportsMultiplePullRequests(environmentId ?? null);
  const project = useProject(
    requestedReference && environmentId
      ? scopeProjectRef(environmentId, ProjectId.make(requestedReference.projectId))
      : null,
  );
  const reference = panelPullRequestReference(
    requestedReference,
    supportsMultiplePullRequests,
    project?.repositoryIdentity,
  );
  // Keep all reference/project reads before the query hook to preserve caching of reference and its detail atom.
  const cachedDetail =
    reference && environmentId
      ? readPullRequestDetailSnapshot(
          typeof window === "undefined" ? undefined : window.localStorage,
          environmentId,
          reference,
        )
      : null;
  const threadShell = useQuietThreadShell(requestedReference ? threadRef : null);
  const threadMatchedUrl = (() => {
    if (!requestedReference || !threadShell) return null;
    const repoLower = requestedReference.repository.toLowerCase();
    const matches = (
      entry: { readonly repository: string; readonly number: number } | null | undefined,
    ) =>
      entry != null &&
      entry.number === requestedReference.number &&
      entry.repository.toLowerCase() === repoLower;
    return (
      threadShell.pullRequests?.find(matches)?.url ??
      (matches(threadShell.linkedPullRequest) ? threadShell.linkedPullRequest?.url : null) ??
      (matches(threadShell.branchPullRequest) ? threadShell.branchPullRequest?.url : null) ??
      null
    );
  })();
  const fallbackUrl = reference
    ? (requestedReference?.url ??
      pullRequestReferenceHostTarget(reference, project?.repositoryIdentity).url ??
      threadMatchedUrl)
    : undefined;
  const detail = useEnvironmentQuery(
    reference && environmentId
      ? pullRequestEnvironment.detail({
          environmentId,
          input: { ...reference, allowStale: false },
        })
      : null,
  ).data;
  return reference ? ((detail ?? cachedDetail)?.url ?? fallbackUrl) : undefined;
}
