import { pullRequestReferenceHostTarget } from "@t3tools/client-runtime/change-request-links";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  readPullRequestDetailSnapshot,
  resolvePullRequestReferenceHost,
} from "../components/pullRequest/pullRequestDetail.logic";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { selectActiveRightPanelSurface, useRightPanelStore } from "../rightPanelStore";
import { useProject } from "../state/entities";
import { environmentProjects } from "../state/projects";
import { pullRequestEnvironment } from "../state/pullRequests";
import { useEnvironmentQuery } from "../state/query";
import { environmentServerConfigsAtom } from "../state/server";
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
  const fallbackUrl = reference
    ? (requestedReference?.url ??
      pullRequestReferenceHostTarget(reference, project?.repositoryIdentity).url)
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
  const fallbackUrl =
    requestedReference.url ??
    pullRequestReferenceHostTarget(reference, project?.repositoryIdentity).url;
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
