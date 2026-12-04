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
import { parsePullRequestAnchor } from "@t3tools/shared/pullRequestAnchor";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";

import { messagesFor } from "../../i18n/messages.ts";
import { isElectron } from "../../lib/desktop.ts";
import * as FilesApi from "../../services/FilesApi.ts";
import { Toaster } from "../../ui/Toaster.ts";
import { PanelAsk } from "./panelRequest.ts";

// apps/web useOpenChangeRequestLink and useOpenIssueLink: a pull request, issue or commit link a
// reader follows in the thread opens beside it, in the thread's right panel. A side chat has no
// panel of its own, so its links open in its parent's (apps/web rightPanelHostRef).

const parsesAsCommit = (url: string) => sourceControlClients.parseCommitUrl(url) !== null;

// A self-hosted forge's issue link parses only as its provider's; the resolver then needs a
// project bound to that host, as apps/web's resolveIssueLinkTarget.
const SELF_HOSTED_ISSUE_KINDS = ["github", "gitlab", "forgejo", "bitbucket", "azure-devops"];
const parsesAsIssue = (url: string) =>
  sourceControlClients.parseIssueUrl(url) !== null ||
  SELF_HOSTED_ISSUE_KINDS.some(
    (kind) =>
      sourceControlClients.find(kind) !== undefined &&
      sourceControlClients.parseIssueUrl(
        url,
        kind as Parameters<typeof sourceControlClients.parseIssueUrl>[1],
      ) !== null,
  );

/** Whether a link could open in the panel, judged by its shape alone; the click then waits for it. */
export const mayOpenInPanel = (url: string): boolean => {
  try {
    return (
      sourceControlClients.parseChangeRequestUrl(url) !== null ||
      parsesAsIssue(url) ||
      isStandaloneIssueLink(url) ||
      parsesAsCommit(url)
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
 * The commit a link names when it is in `project`'s own repository, else null. apps/web: a plain
 * commit link stays a workspace commit; one naming a file or line of a pull request opens the PR.
 */
export function workspaceCommitOf(
  url: string,
  project: Pick<OrchestrationProjectShell, "repositoryIdentity"> | undefined,
): string | null {
  const identity = project?.repositoryIdentity;
  if (!identity) return null;
  const parsed = sourceControlClients.parseCommitUrl(url, identity.provider);
  if (parsed === null || parsed.definition.kind !== identity.provider) return null;
  return parsed.definition.isChangeRequestInRepository(identity, parsed.link)
    ? parsed.link.sha
    : null;
}

/** The thread whose panel shows `threadId`'s links: a side chat's parent, else itself. */
export function panelHostThread<
  T extends {
    readonly id: ThreadId;
    readonly lineage: {
      readonly parentThreadId: ThreadId | null;
      readonly sideChat?: boolean | undefined;
    };
  },
>(threads: ReadonlyArray<T>, threadId: ThreadId): { clicked?: T; host?: T } {
  const clicked = threads.find((thread) => thread.id === threadId);
  const parentId = clicked?.lineage.sideChat === true ? clicked.lineage.parentThreadId : null;
  const host =
    parentId === null ? clicked : (threads.find((thread) => thread.id === parentId) ?? clicked);
  return { ...(clicked ? { clicked } : {}), ...(host ? { host } : {}) };
}

/** A toast whose "Open link" opens the URL its id carries (apps/web's commit fallback toast). */
export const OPEN_LINK_TOAST_PREFIX = "t3-open-link:";
export const parseOpenLinkToastId = (id: string) =>
  id.startsWith(OPEN_LINK_TOAST_PREFIX) ? id.slice(OPEN_LINK_TOAST_PREFIX.length) : null;

const openInBrowser = (url: string) => {
  if (typeof window !== "undefined") window.open(url, "_blank", "noopener,noreferrer");
};

// Every link open that waits on a lookup takes a place here; only the newest may apply its result.
let latestDeferredLinkOpen = 0;

/**
 * Resolves a followed link against the thread's environment: the panel ask it makes, or null after
 * opening the browser. A pull request or issue reads the shell already in memory, so the click's
 * activation still allows the fallback's popup; a commit link waits on the workspace lookup, so
 * on the web its fallback is a toast with "Open link", as apps/web's.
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
      locale: Schema.String,
    },
    success: Schema.NullOr(PanelAsk),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      // Optional so a client without the shell sync (play tests) opens links in the browser.
      const shells = yield* Effect.serviceOption(EnvironmentShells.EnvironmentShells);
      const files = yield* Effect.serviceOption(FilesApi.FilesApi);
      const toaster = yield* Effect.serviceOption(Toaster);
      return ({ url, environmentId, threadId, pullRequestsInApp, issuesSupported, locale }) =>
        Effect.gen(function* () {
          const snapshot = Option.isNone(shells)
            ? Option.none()
            : Option.flatMap(
                yield* Stream.runHead(shells.value.changes(environmentId)),
                (state) => state.snapshot,
              );
          if (Option.isNone(snapshot)) {
            openInBrowser(url);
            return null;
          }
          const shell = snapshot.value;
          const { clicked, host } = panelHostThread(shell.threads, threadId);
          const ask = changeRequestLinkAsk({
            url,
            environmentId,
            projectId: clicked?.projectId ?? host?.projectId,
            projects: shell.projects,
            pullRequestsInApp,
            issuesSupported,
          });
          const project = shell.projects.find((entry) => entry.id === host?.projectId);
          const sha = pullRequestsInApp ? workspaceCommitOf(url, project) : null;
          const anchor = parsePullRequestAnchor(url);
          const pullRequestFirst =
            ask?._tag === "OpenPullRequest" && anchor !== null && anchor.kind !== "code";
          if (sha === null || pullRequestFirst || host === undefined || project === undefined) {
            if (ask === null) openInBrowser(url);
            return ask;
          }
          const open = ++latestDeferredLinkOpen;
          const found = Option.isNone(files)
            ? false
            : yield* files.value
                .getGitDiff({
                  cwd: host.worktreePath ?? project.workspaceRoot,
                  source: "commit",
                  ignoreWhitespace: false,
                  commitSha: sha,
                })
                .pipe(
                  Effect.map((diff) => diff.headRef === sha),
                  Effect.orElseSucceed(() => false),
                );
          if (open !== latestDeferredLinkOpen) return null;
          if (found) return PanelAsk.RevealDiff({ path: "", scope: `commit:${sha}` });
          if (ask !== null) return ask;
          // A popup opened after the lookup has lost the click's activation, so browsers block it.
          if (isElectron || Option.isNone(toaster)) {
            openInBrowser(url);
            return null;
          }
          yield* toaster.value.add({
            id: `${OPEN_LINK_TOAST_PREFIX}${url}`,
            type: "info",
            title: messagesFor(locale)(msg("This commit is not in the thread's workspace")),
          });
          return null;
        });
    }),
  );
}

/** apps/web's "Open link" on that toast: the browser, then the toast closes. */
export class OpenToastLink extends Command.Service<OpenToastLink>()("t3/panel/OpenToastLink", {
  args: { toastId: Schema.String },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const toaster = yield* Toaster;
      return ({ toastId }) =>
        Effect.gen(function* () {
          const url = parseOpenLinkToastId(toastId);
          if (url !== null) openInBrowser(url);
          yield* toaster.close(toastId);
        });
    }),
  );
}
