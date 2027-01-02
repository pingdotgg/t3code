import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import * as Dialog from "../../components/ui/Dialog";
import {
  StackActions,
  type NavigationState,
  type PartialState,
  type StackActionType,
} from "@react-navigation/native";
import { getCloneDirectoryName } from "@t3tools/client-runtime/operations/projects";
import {
  createPendingNewTaskPromptLink,
  findPromptLinkProjects,
  findPromptLinkPullRequestThread,
  newThreadLinkNeedsScratchProject,
  parseNewThreadLink,
  resolvePromptLinkModelSelection,
} from "@t3tools/client-runtime/prompt-links";
import {
  executeAtomQuery,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  openScratchProjectOrCached,
  scratchEnvironments,
} from "@t3tools/client-runtime/state/scratch-project";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type LinkedPrompt,
  type PromptLinkPullRequest,
  type PromptLinkRepository,
  promptLinkRepositoryName,
} from "@t3tools/shared/promptLinks";
import * as Atom from "effect/reactivity/Atom";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import { getMessages, msg, type M } from "gt-react-native";

import { findLinkedRoute, findStackRoute, updateLinkedRoute } from "../../lib/appLinking";
import { rootNavigationRef } from "../../lib/rootNavigation";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { readNewThreadProject } from "../../state/new-thread-project";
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
  withoutPromptLinkParams,
} from "./prompt-link-model";

// Found at any depth, both in the parsed link and on the live stack, so the two never disagree on
// whether the link has landed.
const NEW_TASK_ROUTE = "NewTaskProject";
const NEW_TASK_ROUTES = [NEW_TASK_ROUTE];

type LinkedDraftRequest = {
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

const pendingNewTaskPromptLink = createPendingNewTaskPromptLink({
  registry: appAtomRegistry,
  shellsSettledAtom,
  offlineScratchReadyAtom: environmentProjects.offlineScratchProjectsReadyAtom,
  label: "mobile:prompt-link-scratch-ready",
});

/**
 * `new?prompt=…&repo=…` drops its params as it arrives, so the screen never sees them and each
 * opening resolves once. It resolves when its screen is on the navigation state that follows and
 * the shells (and cached configs for offline scratch links) have settled; a newer link replaces
 * one still waiting.
 */
export function takeNewTaskPromptLink(
  state: PartialState<NavigationState> | undefined,
): PartialState<NavigationState> | undefined {
  const route = findLinkedRoute(state, NEW_TASK_ROUTES);
  const search = promptLinkSearchFromParams(
    route?.params as Readonly<Record<string, unknown>> | undefined,
  );
  if (search === null) return state;
  pendingNewTaskPromptLink.take(search, { keepWaiting: true });
  return updateLinkedRoute(state, NEW_TASK_ROUTES, (linked) => ({
    ...linked,
    params: withoutPromptLinkParams(linked.params),
  }));
}

/** Wired to the navigation container's state changes. */
export function resolvePendingNewTaskPromptLink(state: NavigationState | undefined): void {
  const resolved = pendingNewTaskPromptLink.step(
    // A screen pushed above New task (such as Add project) drops the link, so it never lands
    // over the wrong screen.
    findStackRoute(state, NEW_TASK_ROUTE)?.focused === true,
    () => resolvePendingNewTaskPromptLink(rootNavigationRef.getRootState()),
  );
  if (resolved !== null) void resolveLink(resolved);
}

/** Dispatches as the new-task screen would, so `replace` swaps that screen out. */
function dispatchFromNewTask(action: StackActionType): void {
  const root = rootNavigationRef.getRootState();
  const screen = findStackRoute(root, NEW_TASK_ROUTE);
  const target = screen?.navigatorKey ?? root?.key;
  rootNavigationRef.dispatch({
    ...action,
    ...(target ? { target } : {}),
    ...(screen ? { source: screen.routeKey } : {}),
  });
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
  thread: { readonly environmentId: EnvironmentId; readonly id: ThreadId },
  prompt: LinkedDraftRequest["prompt"],
) {
  dispatchFromNewTask(
    StackActions.replace("Thread", {
      environmentId: String(thread.environmentId),
      threadId: String(thread.id),
    }),
  );
  if (prompt) {
    void applyLinkedPromptToThreadDraft(scopedThreadKey(thread.environmentId, thread.id), prompt);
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
  const m = await getMessages();
  try {
    await waitForComposerDraftsLoaded();
  } catch {
    Dialog.alert(
      m(msg("Could not open link")),
      m(msg("Drafts could not be loaded, so the prompt was not added.")),
    );
    return;
  }
  const draftKey = createNewTaskDraft({
    environmentId: project.environmentId,
    projectId: project.id,
  });
  let pullRequestUnavailable: number | null = null;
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
      updateComposerDraftSettings(draftKey, {
        workspaceSelection: {
          mode: "worktree",
          branch: detail.value.headBranch,
          worktreePath: null,
          startFromOrigin: false,
          pullRequestReference: detail.value.url,
        },
      });
    } else {
      pullRequestUnavailable = request.pullRequest.number;
    }
  }
  const modelUnavailable = writeDraft(draftKey, project.environmentId, request);
  dispatchFromNewTask(
    StackActions.push("Thread", {
      draft: {
        draftId: draftKey,
        title: request.pullRequest
          ? m(msg`PR #${{ number: request.pullRequest.number }}`)
          : project.title,
      },
    }),
  );
  if (request.prompt || pullRequestUnavailable !== null || modelUnavailable) {
    showPromptLinkNotice(
      m,
      promptLinkNotice(
        {
          hiddenCharacters: request.prompt?.hiddenCharacters ?? 0,
          modelUnavailable,
          pullRequestUnavailable,
        },
        m,
      ),
    );
  }
}

async function openScratchDraft(request: LinkedDraftRequest, resolvedMessages?: M) {
  const m = resolvedMessages ?? (await getMessages());
  const serverConfigs = appAtomRegistry.get(environmentServerConfigsAtom);
  const offlineProjects = appAtomRegistry.get(environmentProjects.offlineScratchProjectsAtom);
  const { ready } = scratchEnvironments(
    appAtomRegistry.get(workspaceConnections.environmentsAtom),
    (environmentId) => serverConfigs.get(environmentId),
    offlineProjects,
  );
  const environmentId = promptLinkScratchEnvironmentId(
    latestThreadEnvironmentIds(appAtomRegistry.get(environmentThreadShells.threadShellsAtom)),
    ready.map((environment) => environment.environmentId),
  );
  if (environmentId === null) {
    Dialog.alert(
      m(msg("Could not start without a project")),
      m(msg("No connected environment offers threads without a project.")),
    );
    return;
  }
  const result = await openScratchProjectOrCached({
    offlineProject: offlineProjects.get(environmentId),
    readCached: () =>
      appAtomRegistry.get(environmentProjects.cachedScratchProjectAtom(environmentId)),
    open: () =>
      runAtomCommand(
        appAtomRegistry,
        projectEnvironment.openScratch,
        { environmentId, input: {} },
        { reportFailure: false },
      ),
  });
  if (result._tag === "Failure") {
    if (!isAtomCommandInterrupted(result)) {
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
  await openProjectDraft(result.value, { ...request, pullRequest: null });
}

function cloneRepository(repository: PromptLinkRepository, request: LinkedDraftRequest, m: M) {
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
  dispatchFromNewTask(
    StackActions.push("AddProjectDestination", {
      environmentId,
      remoteUrl: repository.url,
      repositoryTitle: promptLinkRepositoryName(repository),
      repositoryName: getCloneDirectoryName(repository.url),
      ...(prompt ? { prompt: prompt.text } : {}),
    }),
  );
  if (!request.prompt) return;
  showPromptLinkNotice(
    m,
    [
      promptLinkNotice(
        {
          hiddenCharacters: request.prompt.hiddenCharacters,
          modelUnavailable: prompt !== null && request.provider !== null,
        },
        m,
      ),
      prompt
        ? m(msg("The prompt opens in a new task once the clone starts."))
        : m(msg("Open the link again after the clone to get the prompt.")),
    ].join("\n\n"),
  );
}

async function resolveLink(linkSearch: string) {
  const releaseScratchReady = newThreadLinkNeedsScratchProject(linkSearch)
    ? appAtomRegistry.mount(pendingNewTaskPromptLink.scratchReadyAtom)
    : null;
  try {
    const m = await getMessages();
    if (
      pendingNewTaskPromptLink.hasPending() ||
      !findStackRoute(rootNavigationRef.getRootState(), NEW_TASK_ROUTE)?.focused
    )
      return;
    const threads = appAtomRegistry.get(environmentThreadShells.threadShellsAtom);
    const parsed = parseNewThreadLink(linkSearch, m, {
      projects: appAtomRegistry.get(environmentProjects.projectsAtom),
    });
    if (!parsed.ok) {
      Dialog.alert(m(msg("Could not open link")), parsed.error);
      return;
    }
    const link = parsed.value;
    const request: LinkedDraftRequest =
      link.kind === "new"
        ? { prompt: link.prompt, provider: link.provider, model: link.model, pullRequest: null }
        : { prompt: link.prompt, provider: null, model: null, pullRequest: link.pullRequest };

    if (link.kind === "pull-request") {
      const thread = findPromptLinkPullRequestThread(threads, link.pullRequest);
      if (thread) {
        openThread(thread, link.prompt);
        return;
      }
    }

    const repository = link.kind === "new" ? link.repository : link.pullRequest.repository;
    if (repository === null) {
      await openScratchDraft(request, m);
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
    const project = projects[0] && readNewThreadProject(projects[0]);
    if (project) {
      const { pullRequest } = request;
      void (async () => {
        const thread = pullRequest && (await findServerPullRequestThread(projects, pullRequest));
        if (thread) openThread(thread, request.prompt);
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
          ? [
              {
                text: m(msg("Use without project")),
                onPress: () => void openScratchDraft(request, m),
              },
            ]
          : []),
        {
          text: m(msg({ context: "verb, clones the repository" })`Clone`),
          onPress: () => cloneRepository(repository, request, m),
        },
      ],
    );
  } finally {
    releaseScratchReady?.();
  }
}
