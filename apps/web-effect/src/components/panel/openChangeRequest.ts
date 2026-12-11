import { Command, UiSchema } from "effect/ui";
import { resolveChangeRequestLinkTarget } from "@t3tools/client-runtime/change-request-links";
import { isStandaloneIssueLink, resolveIssueLinkTarget } from "@t3tools/client-runtime/issue-links";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { EnvironmentShells } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  ThreadId,
  WS_METHODS,
  type IssueTrackerConnectionList,
  type OrchestrationProjectShell,
  ProjectId,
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
import * as T3Rpc from "../../services/T3Rpc.ts";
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
  /** The environment's standalone trackers and bindings, for Linear-style links. */
  readonly trackers?: IssueTrackerConnectionList | undefined;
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
    trackers: input.trackers,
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

/**
 * What a followed link does. `Commit` waits on a workspace lookup; until it answers, the panel
 * keeps what it shows, and any panel action meanwhile cancels the open (apps/web markUserAction).
 */
export const LinkResolution = UiSchema.TaggedEnum({
  Ask: { ask: PanelAsk },
  Commit: {
    sha: Schema.String,
    url: Schema.String,
    cwd: Schema.String,
    /** The pull request a commit link inside one opens when the commit is not in the workspace. */
    fallback: Schema.NullOr(PanelAsk),
  },
  /** Opened in the browser, or nothing to open. */
  Done: {},
});
export type LinkResolution = typeof LinkResolution.Type;

/** The pending commit link a view tracks: only its newest one may apply. */
export const PendingCommitLink = Schema.Struct({
  token: Schema.String,
  sha: Schema.String,
  url: Schema.String,
  fallback: Schema.NullOr(PanelAsk),
  /** Whether the right panel showed when the link was followed. */
  panelOpen: Schema.Boolean,
});
export type PendingCommitLink = typeof PendingCommitLink.Type;

// Every link open that waits on a lookup takes a place here; only the newest may apply its result,
// across the thread and its side chats as apps/web's takeLatestDeferredLinkOpen.
let latestDeferredLinkOpen = 0;

/**
 * Resolves a followed link against the thread's environment. A pull request or issue reads the
 * shell already in memory, so the click's activation still allows the browser fallback's popup.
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
      /** A draft's project, for a thread the shell does not list yet. */
      projectId: Schema.optional(ProjectId),
    },
    success: LinkResolution,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      // Optional so a client without the shell sync (play tests) opens links in the browser.
      const shells = yield* Effect.serviceOption(EnvironmentShells.EnvironmentShells);
      const rpc = yield* Effect.serviceOption(T3Rpc.T3Rpc);
      return ({ url, environmentId, threadId, pullRequestsInApp, issuesSupported, projectId }) =>
        Effect.gen(function* () {
          const snapshot = Option.isNone(shells)
            ? Option.none()
            : Option.flatMap(
                yield* Stream.runHead(shells.value.changes(environmentId)),
                (state) => state.snapshot,
              );
          if (Option.isNone(snapshot)) {
            openInBrowser(url);
            return LinkResolution.Done();
          }
          const shell = snapshot.value;
          // apps/web reads tracker bindings only for links that name a standalone tracker.
          const trackers =
            issuesSupported && isStandaloneIssueLink(url) && Option.isSome(rpc)
              ? yield* rpc.value.client.pipe(
                  Effect.flatMap((client) => client[WS_METHODS.issueTrackersList]({})),
                  Effect.option,
                  Effect.map(Option.getOrUndefined),
                )
              : undefined;
          const { clicked, host } = panelHostThread(shell.threads, threadId);
          const ask = changeRequestLinkAsk({
            url,
            environmentId,
            projectId: clicked?.projectId ?? host?.projectId ?? projectId,
            projects: shell.projects,
            pullRequestsInApp,
            issuesSupported,
            trackers,
          });
          const project = shell.projects.find((entry) => entry.id === host?.projectId);
          const sha = pullRequestsInApp ? workspaceCommitOf(url, project) : null;
          const anchor = parsePullRequestAnchor(url);
          const pullRequestFirst =
            ask?._tag === "OpenPullRequest" && anchor !== null && anchor.kind !== "code";
          if (sha === null || pullRequestFirst || host === undefined || project === undefined) {
            if (ask !== null) return LinkResolution.Ask({ ask });
            openInBrowser(url);
            return LinkResolution.Done();
          }
          return LinkResolution.Commit({
            sha,
            url,
            cwd: host.worktreePath ?? project.workspaceRoot,
            fallback: ask,
          });
        });
    }),
  );
}

/**
 * Whether the commit is in the workspace, or null when a newer link open replaced this one. The
 * caller checks its own cancellation before acting on the answer.
 */
export class LookupCommitLink extends Command.Service<LookupCommitLink>()(
  "t3/panel/LookupCommitLink",
  {
    args: { cwd: Schema.String, sha: Schema.String },
    success: Schema.NullOr(Schema.Boolean),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const files = yield* Effect.serviceOption(FilesApi.FilesApi);
      return ({ cwd, sha }) =>
        Effect.gen(function* () {
          const open = ++latestDeferredLinkOpen;
          const found = Option.isNone(files)
            ? false
            : yield* files.value
                .getGitDiff({ cwd, source: "commit", ignoreWhitespace: false, commitSha: sha })
                .pipe(
                  Effect.map((diff) => diff.headRef === sha),
                  Effect.orElseSucceed(() => false),
                );
          return open === latestDeferredLinkOpen ? found : null;
        });
    }),
  );
}

/**
 * A commit link that is neither in the workspace nor a pull request's: the browser on desktop; on
 * the web the lookup cost the click's activation, so a toast offers "Open link", as apps/web's.
 */
export class OpenUnavailableCommitLink extends Command.Service<OpenUnavailableCommitLink>()(
  "t3/panel/OpenUnavailableCommitLink",
  { args: { url: Schema.String, locale: Schema.String } },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const toaster = yield* Effect.serviceOption(Toaster);
      return ({ url, locale }) =>
        isElectron || Option.isNone(toaster)
          ? Effect.sync(() => openInBrowser(url))
          : toaster.value.add({
              id: `${OPEN_LINK_TOAST_PREFIX}${url}`,
              type: "info",
              title: messagesFor(locale)(msg("This commit is not in the thread's workspace")),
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

/** The panel ask a finished commit lookup makes, or null when the view must fall back. */
export const commitLinkAsk = (pending: PendingCommitLink, found: boolean): PanelAsk | null =>
  found ? PanelAsk.RevealCommit({ sha: pending.sha, token: pending.token }) : pending.fallback;
