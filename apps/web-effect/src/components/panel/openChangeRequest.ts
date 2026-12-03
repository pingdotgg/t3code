import { Command } from "effect/ui";
import { resolveChangeRequestLinkTarget } from "@t3tools/client-runtime/change-request-links";
import { isStandaloneIssueLink, resolveIssueLinkTarget } from "@t3tools/client-runtime/issue-links";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { EnvironmentShells } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  ThreadId,
  type OrchestrationProjectShell,
  type ProjectId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { PanelAsk } from "./panelRequest.ts";

// apps/web useOpenChangeRequestLink and useOpenIssueLink: a pull request or issue link a reader
// follows in the thread opens beside it, in the thread's right panel.

/** Whether a link could open in the panel, judged by its shape alone; the click then waits for it. */
export const mayOpenInPanel = (url: string): boolean => {
  try {
    return (
      sourceControlClients.parseChangeRequestUrl(url) !== null ||
      sourceControlClients.parseIssueUrl(url) !== null ||
      isStandaloneIssueLink(url)
    );
  } catch {
    return false;
  }
};

/** Where a pull request or issue link opens in the panel, or null for the browser. */
export function changeRequestLinkAsk(input: {
  readonly url: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | undefined;
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly pullRequestsInApp: boolean;
  readonly issuesSupported: boolean;
}): PanelAsk | null {
  const projects = input.projects.map((project) => ({
    ...project,
    environmentId: input.environmentId,
  }));
  if (input.pullRequestsInApp) {
    const target = resolveChangeRequestLinkTarget({
      url: input.url,
      projects,
      configLoaded: () => true,
      environmentId: input.environmentId,
      projectId: input.projectId,
      lendHostProject: true,
    });
    if (target !== null) {
      return PanelAsk.OpenPullRequest({
        host: target.host ?? "",
        repository: target.repository,
        number: target.number,
        ...(target.project.id === input.projectId ? {} : { projectId: target.project.id }),
      });
    }
  }
  if (!input.issuesSupported) return null;
  const issue = resolveIssueLinkTarget({
    url: input.url,
    projects,
    preferredProjectId: input.projectId,
  });
  return issue === null
    ? null
    : PanelAsk.OpenIssue({
        projectId: issue.ref.projectId,
        tracker: issue.ref.tracker,
        host: issue.ref.host ?? "",
        scope: issue.ref.scope,
        key: issue.ref.key,
      });
}

/**
 * Resolves a followed link against the thread's environment: the panel ask it makes, or null after
 * opening the browser. The lookup reads the shell already in memory, so the click's activation
 * still allows the fallback's popup.
 */
export class ResolveChangeRequestLink extends Command.Service<ResolveChangeRequestLink>()(
  "t3/panel/ResolveChangeRequestLink",
  {
    args: {
      url: Schema.String,
      environmentId: EnvironmentId,
      threadId: ThreadId,
      pullRequestsInApp: Schema.Boolean,
      issuesSupported: Schema.Boolean,
    },
    success: Schema.NullOr(PanelAsk),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      // Optional so a client without the shell sync (play tests) opens links in the browser.
      const shells = yield* Effect.serviceOption(EnvironmentShells.EnvironmentShells);
      return ({ url, environmentId, threadId, pullRequestsInApp, issuesSupported }) =>
        Effect.gen(function* () {
          const snapshot = Option.isNone(shells)
            ? Option.none()
            : Option.flatMap(
                yield* Stream.runHead(shells.value.changes(environmentId)),
                (state) => state.snapshot,
              );
          const ask = Option.match(snapshot, {
            onNone: () => null,
            onSome: (shell) =>
              changeRequestLinkAsk({
                url,
                environmentId,
                projectId: shell.threads.find((thread) => thread.id === threadId)?.projectId,
                projects: shell.projects,
                pullRequestsInApp,
                issuesSupported,
              }),
          });
          if (ask === null && typeof window !== "undefined") {
            window.open(url, "_blank", "noopener,noreferrer");
          }
          return ask;
        });
    }),
  );
}
