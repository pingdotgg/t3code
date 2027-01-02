import { resolveChangeRequestLinkTarget } from "@t3tools/client-runtime/change-request-links";
import { parsePullRequestReference } from "@t3tools/client-runtime/pull-request-link-input";
import { parsePullRequestAnchor } from "@t3tools/shared/pullRequestAnchor";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { msg, select } from "gt-i18n";
import type { StackNavigationProp } from "nitro-ui-navigation";

import { m as mNow, type MessageResolver } from "../../i18n/messages.ts";
import { selectSplitDetail, type SplitRole } from "../../navigation/splitView.ts";
import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { commandError, forgeEnvironmentsAtom, pullRequests } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentProjects } from "../../state/threads.ts";
import type { MenuEntry } from "../../ui/ContextMenu.tsx";
import { confirmAlert, copyText, shareUrl, showAlert } from "../../ui/uikit.ts";
import {
  changeRequestTerm,
  changeRequestTermKind,
  pullRequestActionLabel,
} from "./pullRequestActions.ts";
import { pullRequestTarget } from "./pullRequestDiff.ts";
import type { EnvironmentPullRequestListEntry } from "./pullRequestList.ts";
import { canPerformPullRequestAction } from "@t3tools/client-runtime/pull-request-actions";

function entryParams(entry: EnvironmentPullRequestListEntry): DetailRoutes["PullRequest"] {
  return {
    environmentId: entry.environmentId,
    projectId: entry.projectId,
    host: entry.host,
    repository: entry.repository,
    number: entry.number,
    title: `#${entry.number}`,
    initialSummary: entry,
  };
}

/**
 * apps/mobile's useOpenPullRequestReference: a pull request URL submitted in the list search opens
 * that pull request, through any project on its host. False leaves the text to search as typed.
 */
export function openPullRequestReference(
  navigation: StackNavigationProp<DetailRoutes>,
  query: string,
  splitRole: SplitRole | null,
): boolean {
  const reference = parsePullRequestReference(query);
  if (reference === null) return false;
  // Server configs are cached, so a loaded one says nothing about the machine being reachable.
  const environments = appAtomRegistry.get(forgeEnvironmentsAtom);
  const target = resolveChangeRequestLinkTarget({
    url: reference,
    projects: appAtomRegistry.get(environmentProjects.projectsAtom),
    configLoaded: (environmentId) =>
      environments.some(
        (environment) =>
          environment.environmentId === environmentId &&
          environment.connected &&
          environment.pullRequests,
      ),
    lendHostProject: true,
  });
  if (target === null) return false;
  selectSplitDetail<DetailRoutes, "PullRequest">(navigation, splitRole, "PullRequest", {
    environmentId: target.project.environmentId,
    projectId: target.project.id,
    repository: target.repository,
    number: target.number,
    title: `#${target.number}`,
    ...(target.host === undefined ? {} : { host: target.host }),
    ...(parsePullRequestAnchor(reference) === null ? {} : { navigationUrl: reference }),
  });
  return true;
}

/** Whether rows of the environment offer state changes; one boolean, so rows rarely re-render. */
export const pullRequestRowsWritableAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(pullRequests.runAction.permissionAtom(environmentId)) &&
      get(forgeEnvironmentsAtom).some(
        (environment) => environment.environmentId === environmentId && environment.connected,
      ),
  ),
);

/** apps/mobile's PR row long-press menu; `writable` when this session may act on the PR. */
export function pullRequestRowMenu(
  entry: EnvironmentPullRequestListEntry,
  writable: boolean,
  resolve: MessageResolver,
): ReadonlyArray<MenuEntry> {
  const term = changeRequestTerm(entry.provider);
  return [
    {
      id: "open",
      title: resolve(
        msg`Open ${select({ term: changeRequestTermKind(term) }, { mr: "merge request", cr: "change request", other: "pull request" })}`,
      ),
      systemImage: "arrow.up.right",
    },
    ...(writable && entry.state === "open"
      ? [
          {
            id: "request-review",
            title: resolve(msg("Request review")),
            systemImage: "person.badge.plus",
          },
          {
            id: entry.isDraft ? "ready" : "draft",
            title: entry.isDraft
              ? resolve(msg("Mark ready for review"))
              : resolve(msg("Convert to draft")),
            systemImage: "pencil",
          },
          {
            id: "close",
            title: pullRequestActionLabel("close", term, resolve),
            systemImage: "xmark",
            destructive: true,
          },
        ]
      : writable && entry.state === "closed"
        ? [
            {
              id: "reopen",
              title: pullRequestActionLabel("reopen", term, resolve),
              systemImage: "arrow.clockwise",
            },
          ]
        : []),
    { id: "share", title: resolve(msg("Share…")), systemImage: "square.and.arrow.up" },
    { id: "copy", title: resolve(msg("Copy link")), systemImage: "link" },
    {
      id: "provider",
      title: resolve(msg`Open on ${{ provider: sourceControlClients.get(entry.provider).label }}`),
      systemImage: "safari",
    },
  ];
}

let pending = false;

/** Reads the PR fresh, so a row's stale summary never decides what the host is asked to do. */
async function act(
  navigation: StackNavigationProp<DetailRoutes>,
  entry: EnvironmentPullRequestListEntry,
  action: "request-review" | "ready" | "draft" | "close" | "reopen",
  splitRole: SplitRole | null = null,
) {
  if (pending) return;
  pending = true;
  const term = changeRequestTermKind(changeRequestTerm(entry.provider));
  const target = pullRequestTarget(entryParams(entry));
  const failure = await (async () => {
    const response = await executeAtomQuery(appAtomRegistry, pullRequests.detail(target), {
      refresh: true,
      reportFailure: false,
    });
    if (response._tag === "Failure") return commandError(response);
    const pr = response.value;
    if (action === "request-review") {
      if (
        !appAtomRegistry.get(pullRequests.requestReviewers.permissionAtom(entry.environmentId)) ||
        pr.state !== "open" ||
        !pr.capabilities.reviewers.request ||
        !pr.viewerPermissions.requestReviewers
      )
        return mNow(
          msg`Review requests aren't available for this ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })}.`,
        );
      selectSplitDetail<DetailRoutes, "PullRequest">(
        navigation,
        splitRole,
        "PullRequest",
        entryParams(entry),
      );
      navigation.push("PullRequestReviewers", entryParams(entry));
      return null;
    }
    if (
      !appAtomRegistry.get(pullRequests.runAction.permissionAtom(entry.environmentId)) ||
      !canPerformPullRequestAction(pr, action)
    )
      return mNow(
        msg`This action isn't available for this ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })}.`,
      );
    return commandError(
      await runAtomCommand(
        appAtomRegistry,
        pullRequests.runAction,
        { ...target, input: { ...target.input, action } },
        { reportFailure: false },
      ),
    );
  })();
  pending = false;
  if (failure !== null)
    void showAlert(
      mNow(
        msg`Couldn't update this ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })}`,
      ),
      failure,
    );
}

export function selectPullRequestRowAction(
  navigation: StackNavigationProp<DetailRoutes>,
  entry: EnvironmentPullRequestListEntry,
  id: string,
  splitRole: SplitRole | null = null,
) {
  switch (id) {
    case "open":
      selectSplitDetail<DetailRoutes, "PullRequest">(
        navigation,
        splitRole,
        "PullRequest",
        entryParams(entry),
      );
      return;
    case "request-review":
      void act(navigation, entry, id, splitRole);
      return;
    case "copy":
      copyText(entry.url);
      return;
    case "share":
      shareUrl(entry.url);
      return;
    case "provider":
      openUrl(entry.url);
      return;
    case "close":
    case "reopen":
    case "ready":
    case "draft": {
      const label = pullRequestActionLabel(id, changeRequestTerm(entry.provider), mNow);
      void confirmAlert({
        title: mNow(msg`${{ action: label }}?`),
        message: `#${entry.number} · ${entry.title}`,
        confirmTitle: label,
        destructive: id === "close",
      }).then((confirmed) => {
        if (confirmed) void act(navigation, entry, id);
      });
    }
  }
}
