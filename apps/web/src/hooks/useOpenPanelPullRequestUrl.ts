import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, type ScopedThreadRef } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { AsyncResult, type AtomRegistry } from "effect/reactivity";

import {
  pullRequestReferenceHostTarget,
  readPullRequestDetailSnapshot,
  resolvePullRequestReferenceHost,
} from "../components/pullRequest/pullRequestDetail.logic";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { selectActiveRightPanelSurface, useRightPanelStore } from "../rightPanelStore";
import { useProject, useQuietThreadShell } from "../state/entities";
import { environmentProjects } from "../state/projects";
import { pullRequestEnvironment } from "../state/pullRequests";
import { useEnvironmentQuery } from "../state/query";
import { environmentServerConfigsAtom } from "../state/server";
import { environmentThreadShells } from "../state/threads";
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

function threadMatchedPullRequestUrl(
  requestedReference: PanelPullRequestSurface | null,
  threadShell: EnvironmentThreadShell | null,
): string | null {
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
  const threadMatchedUrl = threadMatchedPullRequestUrl(requestedReference, threadShell);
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

export function readOpenPanelPullRequestUrl(
  threadRef: ScopedThreadRef | null,
  registry: AtomRegistry.AtomRegistry = appAtomRegistry,
) {
  const surface = selectActiveRightPanelSurface(
    useRightPanelStore.getState().byThreadKey,
    threadRef,
  );
  const requestedReference = surface?.kind === "pull-request" ? surface : null;
  const environmentId = requestedReference?.environmentId
    ? EnvironmentId.make(requestedReference.environmentId)
    : threadRef?.environmentId;
  if (!requestedReference || !environmentId) return undefined;
  const supportsMultiplePullRequests = registry
    .get(environmentServerConfigsAtom)
    .has(environmentId);
  const project = registry.get(
    environmentProjects.projectAtom(
      scopeProjectRef(environmentId, ProjectId.make(requestedReference.projectId)),
    ),
  );
  const reference = panelPullRequestReference(
    requestedReference,
    supportsMultiplePullRequests,
    project?.repositoryIdentity,
  );
  if (!reference) return undefined;
  const cachedDetail = readPullRequestDetailSnapshot(
    typeof window === "undefined" ? undefined : window.localStorage,
    environmentId,
    reference,
  );
  const threadShell =
    threadRef === null
      ? null
      : registry.get(environmentThreadShells.quietThreadShellAtom(threadRef));
  const fallbackUrl =
    requestedReference.url ??
    pullRequestReferenceHostTarget(reference, project?.repositoryIdentity).url ??
    threadMatchedPullRequestUrl(requestedReference, threadShell);
  const detail = AsyncResult.getOrElse(
    registry.get(
      pullRequestEnvironment.detail({
        environmentId,
        input: { ...reference, allowStale: false },
      }),
    ),
    () => null,
  );
  return (detail ?? cachedDetail)?.url ?? fallbackUrl;
}
