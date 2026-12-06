import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import * as Dialog from "../../components/ui/Dialog";
import {
  StackActions,
  type NavigationState,
  type PartialState,
  type StackActionType,
} from "@react-navigation/native";
import {
  availableScratchWorkspaceRoot,
  getCloneDirectoryName,
} from "@t3tools/client-runtime/operations/projects";
import {
  findPromptLinkProjects,
  findPromptLinkPullRequestThread,
  parseNewThreadLink,
  resolvePromptLinkModelSelection,
} from "@t3tools/client-runtime/prompt-links";
import {
  executeAtomQuery,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  type LinkedPrompt,
  type PromptLinkPullRequest,
  type PromptLinkRepository,
  promptLinkRepositoryName,
} from "@t3tools/shared/promptLinks";
import { Atom, type AsyncResult } from "effect/reactivity";
import { msg } from "gt-react-native";

import { m } from "../../i18n/messages";
import { findLinkedRoute, findStackRoute, updateLinkedRoute } from "../../lib/appLinking";
import { isAppWindowClosed, type AppWindowId } from "../../lib/appWindows";
import {
  rootNavigationRef,
  rootNavigationForWindow,
  rootNavigationWindowId,
  rootNavigationWindowStatus,
} from "../../lib/rootNavigation";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentProjects, projectEnvironment } from "../../state/projects";
import { composerPullRequests } from "../../state/pull-requests";
import { environmentServerConfigsAtom } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import {
  createNewTaskDraft,
  setComposerDraftText,
  updateComposerDraftSettings,
  waitForComposerDraftsLoaded,
} from "../../state/use-composer-drafts";
import { workspaceConnections, workspaceStateAtom } from "../../state/workspace";
import { applyLinkedPromptToThreadDraft, showPromptLinkNotice } from "./prompt-link-actions";
import {
  latestThreadEnvironmentIds,
  promptLinkNotice,
  promptLinkScratchEnvironmentId,
  promptLinkSearchFromParams,
  stepPendingPromptLink,
  withoutPromptLinkParams,
} from "./prompt-link-model";

// Found at any depth, both in the parsed link and on the live stack, so the two never disagree on
// whether the link has landed.
const NEW_TASK_ROUTE = "NewTaskProject";
const NEW_TASK_ROUTES = [NEW_TASK_ROUTE];

type LinkedDraftRequest = {
  readonly windowId: AppWindowId;
  readonly prompt: LinkedPrompt | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly pullRequest: PromptLinkPullRequest | null;
};

// A cold launch from a link has no projects or threads yet. Matching then would offer to clone a
// repository the user already has.
const shellsSettledAtom = Atom.make((get) => {
  const workspace = get(workspaceStateAtom);
  return !(
    workspace.isLoadingConnections ||
    workspace.hasPendingShellSnapshot ||
    // A machine still connecting may hold the repository or thread. One that keeps failing to
    // reconnect has settled offline, and must not hold every link.
    workspace.connectingEnvironments.some(
      (environment) =>
        environment.connectionState === "connecting" || environment.connectionError === null,
    )
  );
}).pipe(Atom.withLabel("mobile:prompt-link-shells-settled"));

type PendingNewTaskLink = {
  search: string;
  readonly windowId: AppWindowId | null;
  stopWaitingForShells: (() => void) | null;
};

// Keyed by window so a link in one window cannot replace or drop another window's waiting link.
const pendingLinks = new Map<AppWindowId | null, PendingNewTaskLink>();

/**
 * `new?prompt=…&repo=…` drops its params as it arrives, so the screen never sees them and each
 * opening resolves once. It resolves when its screen is on the navigation state that follows and
 * the shells have settled; a newer link replaces one still waiting in that same window.
 */
export function takeNewTaskPromptLink(
  state: PartialState<NavigationState> | undefined,
  windowId = rootNavigationWindowId(),
): PartialState<NavigationState> | undefined {
  const route = findLinkedRoute(state, NEW_TASK_ROUTES);
  const search = promptLinkSearchFromParams(
    route?.params as Readonly<Record<string, unknown>> | undefined,
  );
  if (search === null) return state;
  dropPendingLink(windowId);
  pendingLinks.set(windowId, { search, windowId, stopWaitingForShells: null });
  return updateLinkedRoute(state, NEW_TASK_ROUTES, (linked) => ({
    ...linked,
    params: withoutPromptLinkParams(linked.params),
  }));
}

/** Wired to the navigation container's state changes. */
export function resolvePendingNewTaskPromptLink(
  state: NavigationState | undefined,
  windowId: AppWindowId | null = rootNavigationWindowId(),
): void {
  for (const ownerId of pendingLinks.keys()) {
    if (rootNavigationWindowStatus(ownerId) === "closed") dropPendingLink(ownerId);
  }
  const entry = pendingLinks.get(windowId);
  if (entry === undefined) return;
  const owner = rootNavigationWindowStatus(entry.windowId);
  if (owner === "closed") dropPendingLink(entry.windowId);
  if (owner !== "current") return;
  const step = stepPendingPromptLink(entry.search, {
    // A screen pushed above New task (such as Add project) drops the link, so it never lands
    // over the wrong screen.
    screenOnStack: findStackRoute(state, NEW_TASK_ROUTE)?.focused === true,
    ready: appAtomRegistry.get(shellsSettledAtom),
  });
  if (step.pending === null) dropPendingLink(entry.windowId);
  else entry.search = step.pending;
  if (step.resolve !== null) resolveLink(step.resolve, entry.windowId ?? rootNavigationWindowId());
  else if (step.pending !== null) {
    entry.stopWaitingForShells ??= appAtomRegistry.subscribe(shellsSettledAtom, (settled) => {
      if (settled) {
        resolvePendingNewTaskPromptLink(rootNavigationRef.getRootState(), entry.windowId);
      }
    });
  }
}

function dropPendingLink(windowId: AppWindowId | null): void {
  const entry = pendingLinks.get(windowId);
  if (!entry) return;
  pendingLinks.delete(windowId);
  entry.stopWaitingForShells?.();
}

function newTaskScreenStillOpen(windowId: AppWindowId): boolean {
  if (isAppWindowClosed(windowId)) return false;
  const navigation = rootNavigationForWindow(windowId);
  if (!navigation?.isReady()) return false;
  return findStackRoute(navigation.getRootState(), NEW_TASK_ROUTE) !== undefined;
}

/** Dispatches as the new-task screen would, so `replace` swaps that screen out. */
function dispatchFromNewTask(windowId: AppWindowId, action: StackActionType): boolean {
  if (isAppWindowClosed(windowId)) return false;
  const navigation = rootNavigationForWindow(windowId);
  if (!navigation?.isReady()) return false;
  const root = navigation.getRootState();
  const screen = findStackRoute(root, NEW_TASK_ROUTE);
  if (!screen) return false;
  const target = screen.navigatorKey ?? root?.key;
  navigation.dispatch({
    ...action,
    ...(target ? { target } : {}),
    source: screen.routeKey,
  });
  return true;
}

function runQuery<A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) {
  return executeAtomQuery(appAtomRegistry, atom, {
    label: atom.label?.[0] ?? "atom query",
    reportFailure: false,
  });
}

function writeDraft(
  draftKey: string,
  environmentId: EnvironmentId,
  request: LinkedDraftRequest,
): boolean {
  if (request.prompt) setComposerDraftText(draftKey, request.prompt.text);
  if (request.provider === null) return false;
  const resolved = resolvePromptLinkModelSelection(
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.providers ?? [],
    { provider: request.provider, model: request.model },
  );
  if (resolved) updateComposerDraftSettings(draftKey, { modelSelection: resolved.selection });
  return resolved?.exact !== true;
}

function openThread(
  windowId: AppWindowId,
  thread: { readonly environmentId: EnvironmentId; readonly id: ThreadId },
  prompt: LinkedDraftRequest["prompt"],
) {
  const opened = dispatchFromNewTask(
    windowId,
    StackActions.replace("Thread", {
      environmentId: String(thread.environmentId),
      threadId: String(thread.id),
    }),
  );
  if (!opened) return;
  if (prompt) {
    void applyLinkedPromptToThreadDraft(
      scopedThreadKey(thread.environmentId, thread.id),
      prompt,
      promptLinkNotice({ hiddenCharacters: prompt.hiddenCharacters }),
    );
  }
}

// A pull request's thread can be an older settled thread no shell holds, so ask every
// connected environment with the repository. A lookup on another one would wait forever.
async function findServerPullRequestThread(
  projects: ReadonlyArray<EnvironmentProject>,
  pullRequest: PromptLinkPullRequest,
) {
  const connected = new Set(
    appAtomRegistry
      .get(workspaceConnections.environmentsAtom)
      .filter((environment) => environment.connectionState === "connected")
      .map((environment) => environment.environmentId),
  );
  const lookups = projects
    .filter((project) => connected.has(project.environmentId))
    .map(async (project) => {
      const linked = await runQuery(
        composerPullRequests.linkedThreadsUncached({
          environmentId: project.environmentId,
          input: {
            projectId: project.id,
            repository: pullRequest.repository.path,
            number: pullRequest.number,
          },
        }),
      );
      const thread =
        linked._tag === "Success"
          ? linked.value.threads.find((candidate) => candidate.archivedAt === null)
          : undefined;
      return thread && { environmentId: project.environmentId, id: thread.id };
    });
  // The most recent project wins without waiting for the lookups after it.
  for (const lookup of lookups) {
    const thread = await lookup;
    if (thread) return thread;
  }
  return undefined;
}

async function openProjectDraft(project: EnvironmentProject, request: LinkedDraftRequest) {
  try {
    await waitForComposerDraftsLoaded();
  } catch {
    if (!isAppWindowClosed(request.windowId)) {
      Dialog.alert(
        m(msg("Could not open link")),
        m(msg("Drafts could not be loaded, so the prompt was not added.")),
      );
    }
    return;
  }
  if (!newTaskScreenStillOpen(request.windowId)) return;
  let pullRequestUnavailable: number | null = null;
  let workspaceSelection:
    | {
        readonly mode: "worktree";
        readonly branch: string;
        readonly worktreePath: null;
        readonly startFromOrigin: false;
        readonly pullRequestReference: string;
      }
    | undefined;
  if (request.pullRequest) {
    const detail = await runQuery(
      composerPullRequests.detail({
        environmentId: project.environmentId,
        input: {
          projectId: project.id,
          // A GitHub link can match a checkout of its git.cafe mirror, on another host, so only
          // other hosts name theirs; Azure needs it to match a repository by its full path.
          ...(request.pullRequest.repository.host === "github.com"
            ? {}
            : { host: request.pullRequest.repository.host }),
          repository: request.pullRequest.repository.path,
          number: request.pullRequest.number,
        },
      }),
    );
    if (detail._tag === "Success") {
      workspaceSelection = {
        mode: "worktree",
        branch: detail.value.headBranch,
        worktreePath: null,
        startFromOrigin: false,
        pullRequestReference: detail.value.url,
      };
    } else {
      pullRequestUnavailable = request.pullRequest.number;
    }
  }
  // Verify the originating window and New Task screen still own this request before mutating drafts.
  if (!newTaskScreenStillOpen(request.windowId)) return;
  const draftKey = createNewTaskDraft({
    environmentId: project.environmentId,
    projectId: project.id,
  });
  if (workspaceSelection) updateComposerDraftSettings(draftKey, { workspaceSelection });
  const modelUnavailable = writeDraft(draftKey, project.environmentId, request);
  const opened = dispatchFromNewTask(
    request.windowId,
    StackActions.push("Thread", {
      draft: {
        draftId: draftKey,
        title: request.pullRequest
          ? m(msg`PR #${{ number: request.pullRequest.number }}`)
          : project.title,
      },
    }),
  );
  if (!opened) return;
  if (request.prompt || pullRequestUnavailable !== null || modelUnavailable) {
    showPromptLinkNotice(
      promptLinkNotice({
        hiddenCharacters: request.prompt?.hiddenCharacters ?? 0,
        modelUnavailable,
        pullRequestUnavailable,
      }),
    );
  }
}

async function openScratchDraft(request: LinkedDraftRequest) {
  const serverConfigs = appAtomRegistry.get(environmentServerConfigsAtom);
  const environmentId = promptLinkScratchEnvironmentId(
    latestThreadEnvironmentIds(appAtomRegistry.get(environmentThreadShells.threadShellsAtom)),
    appAtomRegistry
      .get(workspaceConnections.environmentsAtom)
      .filter(
        (environment) =>
          availableScratchWorkspaceRoot(
            environment.connectionState,
            serverConfigs.get(environment.environmentId),
          ) !== null,
      )
      .map((environment) => environment.environmentId),
  );
  if (environmentId === null) {
    Dialog.alert(
      m(msg("Could not start without a project")),
      m(msg("No connected environment offers threads without a project.")),
    );
    return;
  }
  const result = await runAtomCommand(
    appAtomRegistry,
    projectEnvironment.openScratch,
    { environmentId, input: {} },
    { reportFailure: false },
  );
  if (result._tag === "Failure") {
    if (!isAtomCommandInterrupted(result) && !isAppWindowClosed(request.windowId)) {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        m(msg("Could not start without a project")),
        error instanceof Error
          ? (errorDisplayMessage(error, m) ?? error.message)
          : m(msg("The folder for threads without a project could not be created.")),
      );
    }
    return;
  }
  if (!newTaskScreenStillOpen(request.windowId)) return;
  await openProjectDraft(result.value, { ...request, pullRequest: null });
}

function cloneRepository(repository: PromptLinkRepository, request: LinkedDraftRequest) {
  // The clone screen lets the user pick another environment before cloning.
  const environmentId =
    appAtomRegistry.get(environmentProjects.projectsAtom)[0]?.environmentId ??
    appAtomRegistry.get(workspaceConnections.environmentsAtom)[0]?.environmentId ??
    null;
  if (environmentId === null) {
    Dialog.alert(m(msg("Could not clone")), m(msg("Connect an environment first.")));
    return;
  }
  const prompt =
    request.pullRequest === null &&
    appAtomRegistry.get(environmentServerConfigsAtom).has(environmentId)
      ? request.prompt
      : null;
  const opened = dispatchFromNewTask(
    request.windowId,
    StackActions.push("AddProjectDestination", {
      environmentId,
      remoteUrl: repository.url,
      repositoryTitle: promptLinkRepositoryName(repository),
      repositoryName: getCloneDirectoryName(repository.url),
      ...(prompt ? { prompt: prompt.text } : {}),
    }),
  );
  if (!opened || !request.prompt) return;
  showPromptLinkNotice(
    [
      promptLinkNotice({
        hiddenCharacters: request.prompt.hiddenCharacters,
        modelUnavailable: prompt !== null && request.provider !== null,
      }),
      prompt
        ? m(msg("The prompt opens in a new task once the clone starts."))
        : m(msg("Open the link again after the clone to get the prompt.")),
    ].join("\n\n"),
  );
}

function resolveLink(linkSearch: string, windowId: AppWindowId | null) {
  if (windowId === null) return;
  const threads = appAtomRegistry.get(environmentThreadShells.threadShellsAtom);
  const parsed = parseNewThreadLink(linkSearch, m);
  if (!parsed.ok) {
    Dialog.alert(m(msg("Could not open link")), parsed.error);
    return;
  }
  const link = parsed.value;
  const request: LinkedDraftRequest =
    link.kind === "new"
      ? {
          windowId,
          prompt: link.prompt,
          provider: link.provider,
          model: link.model,
          pullRequest: null,
        }
      : {
          windowId,
          prompt: link.prompt,
          provider: null,
          model: null,
          pullRequest: link.pullRequest,
        };

  if (link.kind === "pull-request") {
    const thread = findPromptLinkPullRequestThread(threads, link.pullRequest);
    if (thread) {
      openThread(windowId, thread, link.prompt);
      return;
    }
  }

  const repository = link.kind === "new" ? link.repository : link.pullRequest.repository;
  if (repository === null) {
    void openScratchDraft(request);
    return;
  }
  const lastActivity = new Map<string, string>();
  for (const thread of threads) {
    const key = `${thread.environmentId}:${thread.projectId}`;
    if (thread.updatedAt > (lastActivity.get(key) ?? "")) lastActivity.set(key, thread.updatedAt);
  }
  const activityOf = (project: EnvironmentProject) =>
    lastActivity.get(`${project.environmentId}:${project.id}`) ?? "";
  const projects = findPromptLinkProjects(
    [...appAtomRegistry.get(environmentProjects.projectsAtom)].sort((left, right) =>
      activityOf(right).localeCompare(activityOf(left)),
    ),
    repository,
  );
  const project = projects[0];
  if (project) {
    const { pullRequest } = request;
    void (async () => {
      const thread = pullRequest && (await findServerPullRequestThread(projects, pullRequest));
      if (!newTaskScreenStillOpen(windowId)) return;
      if (thread) openThread(windowId, thread, request.prompt);
      else await openProjectDraft(project, request);
    })();
    return;
  }
  Dialog.alert(
    m(msg`You don't have ${{ repository: promptLinkRepositoryName(repository) }}`),
    undefined,
    [
      { text: m(msg("Cancel")), style: "cancel" },
      ...(request.prompt
        ? [{ text: m(msg("Use without project")), onPress: () => void openScratchDraft(request) }]
        : []),
      {
        text: m(msg({ context: "verb, clones the repository" })`Clone`),
        onPress: () => cloneRepository(repository, request),
      },
    ],
  );
}
