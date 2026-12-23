import { useCallback } from "react";
import { useNavigation, useRoute, StackActions } from "@react-navigation/native";
import { isStandaloneIssueLink, resolveIssueLinkTarget } from "@t3tools/client-runtime/issue-links";
import {
  nativePullRequestDestination,
  pullRequestCandidateForIssueLink,
} from "../lib/pullRequestNavigation";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { Platform } from "react-native";
import { useSelectWorkspaceDetail } from "../features/layout/workspace/useSelectWorkspaceDetail";
import type { WorkspaceDetail } from "../features/layout/workspace/workspace-detail-selection";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PULL_REQUEST_LINK_TARGET,
  type BrowserLinkTarget,
} from "@t3tools/contracts/settings";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { mSource, msg } from "gt-react-native";
import type { MessageResolver } from "../i18n/messages";
import { useProjects, useThreadShell } from "../state/entities";
import { tryOpenWebLink } from "../lib/openExternalUrl";
import { mobilePreferencesAtom } from "../state/preferences";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { copyTextWithHaptic } from "../lib/copyTextWithHaptic";
import { appAtomRegistry } from "../state/atom-registry";
import { environmentServerConfigsAtom } from "../state/server";
import { issueTrackerEnvironment } from "../state/issueTrackers";
import { composerPullRequests } from "../state/pull-requests";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";
import { withKnownPullRequestSummary } from "../state/use-thread-pr";

let linkNavigationId = 0;
const nextLinkNavigationId = () => ++linkNavigationId;

// Only the newest press may navigate once its lookups return, so a slow older one cannot cover it.
let latestPress = 0;
function takeLatestPress(): () => boolean {
  const press = ++latestPress;
  return () => press === latestPress;
}

type PullRequestContext = { readonly environmentId: string; readonly projectId: string };
type PullRequestParams = Extract<WorkspaceDetail, { readonly name: "PullRequest" }>["params"];

// Avoid useRoute so layouts without route context can open any thread's pull requests.
export function useNavigateToPullRequest(options?: { readonly replace?: boolean }) {
  const navigation = useNavigation();
  const projects = useProjects();
  const replace = options?.replace;
  const readPreview = useAtomQueryRunner(composerPullRequests.preview, {
    reportFailure: false,
    reportDefect: false,
  });
  const readTrackerConnections = useAtomQueryRunner(issueTrackerEnvironment.connections, {
    reportFailure: false,
    reportDefect: false,
  });
  const selectDetail = useSelectWorkspaceDetail();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const linkTarget = AsyncResult.isSuccess(preferences)
    ? (preferences.value.pullRequestLinkTarget ?? DEFAULT_PULL_REQUEST_LINK_TARGET)
    : DEFAULT_PULL_REQUEST_LINK_TARGET;
  // Android shows one page at a time; iOS opens it over the current page, so Back returns.
  const openPullRequestPage = (params: PullRequestParams) => {
    if (Platform.OS === "android") selectDetail({ name: "PullRequest", params });
    else if (replace) navigation.dispatch(StackActions.replace("PullRequest", params));
    else navigation.dispatch(StackActions.push("PullRequest", params));
  };
  return async (
    url: string,
    context: PullRequestContext | null,
    target: BrowserLinkTarget = linkTarget,
  ) => {
    const isLatestPress = takeLatestPress();
    if (target === "system") return tryOpenWebLink(url, "pull-request");
    // Read at press time so a config push does not hand every link a new handler.
    const serverConfigs = appAtomRegistry.get(environmentServerConfigsAtom);
    const destination = nativePullRequestDestination(url, context, projects, (environmentId) =>
      serverConfigs.has(environmentId),
    );
    if (!destination) {
      // An issue link from the same text opens the issue; anything else leaves for the browser.
      const environmentId = context && EnvironmentId.make(context.environmentId);
      const issuesEnabled =
        environmentId !== null &&
        serverConfigs.get(environmentId)?.environment.capabilities.issues === true;
      // Only a standalone tracker's link needs the bindings, whose read probes the tracker.
      const connections =
        issuesEnabled && isStandaloneIssueLink(url)
          ? await readTrackerConnections({ environmentId, input: {} })
          : null;
      if (!isLatestPress()) return true;
      const issue =
        issuesEnabled && context !== null
          ? resolveIssueLinkTarget({
              url,
              projects: projects.filter((project) => project.environmentId === environmentId),
              preferredProjectId: context.projectId,
              trackers: connections?._tag === "Success" ? connections.value : undefined,
            })
          : null;
      if (!issue || !environmentId) return tryOpenWebLink(url, "pull-request");
      const candidate = pullRequestCandidateForIssueLink(url, issue.ref);
      if (candidate) {
        const preview = await readPreview({ environmentId, input: candidate.target });
        if (!isLatestPress()) return true;
        if (preview._tag === "Success") {
          const params = withKnownPullRequestSummary({
            ...candidate.target,
            environmentId,
            ...(candidate.navigationUrl
              ? { navigationUrl: candidate.navigationUrl, navigationId: nextLinkNavigationId() }
              : {}),
          });
          openPullRequestPage(params);
          return true;
        }
        // A dropped connection says nothing about what the link names; the browser knows.
        if (isAtomCommandInterrupted(preview)) return tryOpenWebLink(url, "pull-request");
      }
      const issueParams = {
        environmentId,
        projectId: issue.ref.projectId,
        tracker: issue.ref.tracker,
        ...(issue.ref.host === undefined ? {} : { host: issue.ref.host }),
        scope: issue.ref.scope,
        issueKey: issue.ref.key,
        url,
      };
      if (replace) navigation.dispatch(StackActions.replace("Issue", issueParams));
      else navigation.dispatch(StackActions.push("Issue", issueParams));
      return true;
    }
    const params = withKnownPullRequestSummary({
      ...destination,
      ...(destination.navigationUrl ? { navigationId: nextLinkNavigationId() } : {}),
    });
    openPullRequestPage(params);
    return true;
  };
}

export function useOpenPullRequest(options?: {
  readonly replace?: boolean;
  readonly context?: PullRequestContext;
}) {
  const route = useRoute();
  const routeContext = route.params as
    | {
        environmentId?: string | string[];
        projectId?: string | string[];
        threadId?: string | string[];
      }
    | undefined;
  const first = (value: string | string[] | undefined) => {
    const text = Array.isArray(value) ? value[0] : value;
    return text?.trim() ? text : undefined;
  };
  const environmentId = options?.context?.environmentId ?? first(routeContext?.environmentId);
  const threadId = first(routeContext?.threadId);
  const thread = useThreadShell(
    environmentId && threadId
      ? { environmentId: EnvironmentId.make(environmentId), threadId: ThreadId.make(threadId) }
      : null,
  );
  const projectId =
    options?.context?.projectId ?? first(routeContext?.projectId) ?? thread?.projectId;
  const navigateToPullRequest = useNavigateToPullRequest({ replace: options?.replace });
  return useCallback(
    (url: string, target?: BrowserLinkTarget) =>
      navigateToPullRequest(
        url,
        environmentId && projectId
          ? { environmentId: String(environmentId), projectId: String(projectId) }
          : null,
        target,
      ),
    [environmentId, projectId, navigateToPullRequest],
  );
}

export function pullRequestLinkContextMenu(
  open: ReturnType<typeof useOpenPullRequest>,
  resolve: MessageResolver = mSource,
) {
  return {
    fileContextMenu: (url: string) =>
      sourceControlClients.parseChangeRequestUrl(url)
        ? {
            title: url,
            actions: [
              {
                id: "pr-open-app",
                title: resolve(msg`Open in ${{ product: "T3 Code" }}`),
              },
              { id: "pr-open-system", title: resolve(msg("Open in system browser")) },
              { id: "pr-copy-link", title: resolve(msg("Copy link")) },
            ],
          }
        : undefined,
    onFileContextMenuAction: (url: string, action: string) => {
      if (action === "pr-open-app") void open(url, "app");
      else if (action === "pr-open-system") void open(url, "system");
      else if (action === "pr-copy-link") copyTextWithHaptic(url, { target: "pull request link" });
    },
  };
}
