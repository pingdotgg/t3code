import { pullRequestCandidateForIssueLink } from "@t3tools/client-runtime/change-request-links";
import { isStandaloneIssueLink, resolveIssueLinkTarget } from "@t3tools/client-runtime/issue-links";
import { executeAtomQuery, isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { StackNavigationProp } from "nitro-ui-navigation";

import { t3Platform } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { pullRequests } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { issueTrackerEnvironment } from "../../state/sourceControl.ts";
import {
  environmentProjects,
  environmentThreadDetails,
  environmentThreadShells,
} from "../../state/threads.ts";
import { tryOpenThreadPullRequest } from "./git/threadGit.ts";

/** Open a web link in the thread's environment while its originating screen remains focused. */
export function openThreadWebLink(
  navigation: StackNavigationProp<DetailRoutes>,
  threadRef: ScopedThreadRef,
  url: string,
  isCurrent: () => boolean,
): Promise<boolean> {
  let leftScreen = false;
  const stopWatchingFocus = navigation.addListener("blur", () => {
    leftScreen = true;
  });
  return resolveAndOpenThreadWebLink(
    navigation,
    threadRef,
    url,
    () => !leftScreen && navigation.isFocused() && isCurrent(),
  ).finally(stopWatchingFocus);
}

async function resolveAndOpenThreadWebLink(
  navigation: StackNavigationProp<DetailRoutes>,
  threadRef: ScopedThreadRef,
  url: string,
  isCurrent: () => boolean,
): Promise<boolean> {
  if (!isCurrent()) return false;
  const { environmentId } = threadRef;
  const projectId =
    appAtomRegistry.get(environmentThreadDetails.threadAtom(threadRef))?.projection.thread
      .projectId ??
    appAtomRegistry.get(environmentThreadShells.threadShellAtom(threadRef))?.projectId;
  if (
    projectId !== undefined &&
    tryOpenThreadPullRequest(navigation, { environmentId, projectId }, url)
  ) {
    return true;
  }

  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  if (config?.environment.capabilities.issues !== true) {
    return t3Platform().openURL(url);
  }

  const connections = isStandaloneIssueLink(url)
    ? await executeAtomQuery(
        appAtomRegistry,
        issueTrackerEnvironment.connections({ environmentId, input: {} }),
        { reportFailure: false, reportDefect: false },
      )
    : null;
  if (!isCurrent()) return false;

  const issue = resolveIssueLinkTarget({
    url,
    projects: appAtomRegistry
      .get(environmentProjects.projectsAtom)
      .filter((project) => project.environmentId === environmentId),
    preferredProjectId: projectId,
    trackers: connections?._tag === "Success" ? connections.value : undefined,
  });
  if (issue === null) {
    return t3Platform().openURL(url);
  }

  const candidate = pullRequestCandidateForIssueLink(url, issue.ref);
  if (candidate !== null) {
    const preview = await executeAtomQuery(
      appAtomRegistry,
      pullRequests.preview({ environmentId, input: candidate.target }),
      { reportFailure: false, reportDefect: false },
    );
    if (!isCurrent()) return false;
    if (preview._tag === "Success") {
      navigation.push("PullRequest", {
        environmentId,
        ...candidate.target,
        title: preview.value.title,
      });
      return true;
    }
    if (isAtomCommandInterrupted(preview)) return t3Platform().openURL(url);
  }

  navigation.push("Issue", {
    environmentId,
    projectId: issue.ref.projectId,
    tracker: issue.ref.tracker,
    ...(issue.ref.host === undefined ? {} : { host: issue.ref.host }),
    scope: issue.ref.scope,
    issueKey: issue.ref.key,
    title: issue.ref.key,
  });
  return true;
}
