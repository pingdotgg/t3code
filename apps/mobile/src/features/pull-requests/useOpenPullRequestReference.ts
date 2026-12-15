import { resolveChangeRequestLinkTarget } from "@t3tools/client-runtime/change-request-links";
import { parsePullRequestReference } from "@t3tools/client-runtime/pull-request-link-input";
import { parsePullRequestAnchor } from "@t3tools/shared/pullRequestAnchor";
import { Keyboard } from "react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import { useProjects } from "../../state/entities";
import { environmentServerConfigsAtom } from "../../state/server";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";

/** A pull request URL submitted in the list search opens it, as a tap on that link would. */
export function useOpenPullRequestReference() {
  const projects = useProjects();
  const selectDetail = useSelectWorkspaceDetail();
  return (query: string) => {
    const reference = parsePullRequestReference(query);
    if (reference === null) return false;
    const serverConfigs = appAtomRegistry.get(environmentServerConfigsAtom);
    const target = resolveChangeRequestLinkTarget({
      url: reference,
      projects,
      configLoaded: (environmentId) => serverConfigs.has(environmentId),
      lendHostProject: true,
    });
    if (target === null) return false;
    Keyboard.dismiss();
    selectDetail({
      name: "PullRequest",
      params: {
        environmentId: String(target.project.environmentId),
        projectId: String(target.project.id),
        repository: target.repository,
        number: target.number,
        ...(target.host === undefined ? {} : { host: target.host }),
        ...(parsePullRequestAnchor(reference) === null
          ? {}
          : { navigationUrl: reference, navigationId: Date.now() }),
      },
    });
    return true;
  };
}
