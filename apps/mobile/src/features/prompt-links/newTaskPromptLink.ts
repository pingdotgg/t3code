import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { openProjectDraftLink } from "@t3tools/client-runtime/project-draft-link";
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

import { environmentCatalog } from "../../connection/catalog";
import { findLinkedRoute, findStackRoute, updateLinkedRoute } from "../../lib/appLinking";
import { rootNavigationRef } from "../../lib/rootNavigation";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { readNewThreadProject } from "../../state/new-thread-project";
import { environmentProjects, projectEnvironment } from "../../state/projects";
import { composerPullRequests } from "../../state/pull-requests";
import { environmentServerConfigsAtom } from "../../state/server";
import { environmentSession } from "../../state/session";
import { environmentShell } from "../../state/shell";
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
  readonly signal: AbortSignal;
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

let resolving: AbortController | undefined;
let pendingLink: string | null = null;
let stopWaitingForShells: (() => void) | null = null;
let projectLink: { search: string; routeKey?: string; cancel?: () => void } | null = null;

export function takeProjectDraftLink(search: string): void {
  dropPendingLink();
  projectLink = { search };
}

function resolveProjectDraftLink(
  state: NavigationState | undefined,
  link: NonNullable<typeof projectLink>,
) {
  const screen = findStackRoute(state, NEW_TASK_ROUTE);
  if (!screen?.focused || (link.routeKey && link.routeKey !== screen.routeKey)) {
    dropPendingLink();
    return;
  }
  if (link.routeKey) return;
  link.routeKey = screen.routeKey;
  void getMessages().then((m) => {
    if (projectLink !== link) return;
    link.cancel = openProjectDraftLink({
      search: link.search,
      registry: appAtomRegistry,
      resolve: m,
      environmentCatalog,
      environmentShell,
      environmentSession,
      waitForDrafts: waitForComposerDraftsLoaded,
      fail: (message) => {
        dropPendingLink();
        Dialog.alert(m(msg("Could not open link")), message);
      },
      open: ({ target, prompt }, title) => {
        const current = findStackRoute(rootNavigationRef.getRootState(), NEW_TASK_ROUTE);
        dropPendingLink();
        if (!current?.focused || current.routeKey !== link.routeKey) return;
        const draftId = createNewTaskDraft(target);
        if (prompt) setComposerDraftText(draftId, prompt.text);
        dispatchFromNewTask(StackActions.replace("Thread", { draft: { draftId, title } }));
        if (prompt) showPromptLinkNotice(m, promptLinkNotice(prompt, m));
      },
    });
  });
}

/**
 * `new?prompt=…&repo=…` drops its params as it arrives, so the screen never sees them and each
 * opening resolves once. It resolves when its screen is on the navigation state that follows and
 * the shells have settled; a newer link replaces one still waiting.
 */
export function takeNewTaskPromptLink(
  state: PartialState<NavigationState> | undefined,
): PartialState<NavigationState> | undefined {
  const route = findLinkedRoute(state, NEW_TASK_ROUTES);
  const search = promptLinkSearchFromParams(
    route?.params as Readonly<Record<string, unknown>> | undefined,
  );
  if (search === null) return state;
  dropPendingLink();
  pendingLink = search;
  return updateLinkedRoute(state, NEW_TASK_ROUTES, (linked) => ({
    ...linked,
    params: withoutPromptLinkParams(linked.params),
  }));
}

/** Wired to the navigation container's state changes. */
export function resolvePendingNewTaskPromptLink(state: NavigationState | undefined): void {
  if (projectLink) return resolveProjectDraftLink(state, projectLink);
  if (pendingLink === null) return;
  const step = stepPendingPromptLink(pendingLink, {
    // A screen pushed above New task (such as Add project) drops the link, so it never lands
    // over the wrong screen.
    screenOnStack: findStackRoute(state, NEW_TASK_ROUTE)?.focused === true,
    ready: appAtomRegistry.get(shellsSettledAtom),
  });
  if (step.pending === null) dropPendingLink();
  else pendingLink = step.pending;
  if (step.resolve !== null) {
    resolving = new AbortController();
    void resolveLink(step.resolve, resolving.signal);
  } else if (step.pending !== null) {
    stopWaitingForShells ??= appAtomRegistry.subscribe(shellsSettledAtom, (settled) => {
      if (settled) resolvePendingNewTaskPromptLink(rootNavigationRef.getRootState());
    });
  }
}

function dropPendingLink(): void {
  resolving?.abort();
  resolving = undefined;
  projectLink?.cancel?.();
  projectLink = null;
  pendingLink = null;
  stopWaitingForShells?.();
  stopWaitingForShells = null;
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
  { prompt, signal }: LinkedDraftRequest,
) {
  dispatchFromNewTask(
    StackActions.replace("Thread", {
      environmentId: String(thread.environmentId),
      threadId: String(thread.id),
    }),
  );
  if (prompt) {
    void applyLinkedPromptToThreadDraft(
      scopedThreadKey(thread.environmentId, thread.id),
      prompt,
      signal,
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
  const m = await getMessages();
  if (request.signal.aborted) return;
  try {
    await waitForComposerDraftsLoaded();
  } catch {
    if (request.signal.aborted) return;
    Dialog.alert(
      m(msg("Could not open link")),
      m(msg("Drafts could not be loaded, so the prompt was not added.")),
    );
    return;
  }
  if (request.signal.aborted) return;
  const detail = request.pullRequest
    ? await runQuery(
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
      )
    : null;
  if (request.signal.aborted) return;
  const draftKey = createNewTaskDraft({
    environmentId: project.environmentId,
    projectId: project.id,
  });
  const pullRequestUnavailable =
    detail?._tag === "Failure" ? (request.pullRequest?.number ?? null) : null;
  if (detail?._tag === "Success") {
    updateComposerDraftSettings(draftKey, {
      workspaceSelection: {
        mode: "worktree",
        branch: detail.value.headBranch,
        worktreePath: null,
        startFromOrigin: false,
        pullRequestReference: detail.value.url,
      },
    });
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

async function openScratchDraft(request: LinkedDraftRequest) {
  const m = await getMessages();
  if (request.signal.aborted) return;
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
  if (request.signal.aborted) return;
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
  if (request.signal.aborted) return;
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

async function resolveLink(linkSearch: string, signal: AbortSignal) {
  const m = await getMessages();
  if (signal.aborted || !findStackRoute(rootNavigationRef.getRootState(), NEW_TASK_ROUTE)?.focused)
    return;
  const threads = appAtomRegistry.get(environmentThreadShells.threadShellsAtom);
  const parsed = parseNewThreadLink(linkSearch, m);
  if (!parsed.ok) {
    Dialog.alert(m(msg("Could not open link")), parsed.error);
    return;
  }
  const link = parsed.value;
  const { prompt } = link;
  const request: LinkedDraftRequest =
    link.kind === "new"
      ? { signal, prompt, provider: link.provider, model: link.model, pullRequest: null }
      : { signal, prompt, provider: null, model: null, pullRequest: link.pullRequest };

  if (link.kind === "pull-request") {
    const thread = findPromptLinkPullRequestThread(threads, link.pullRequest);
    if (thread) {
      openThread(thread, request);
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
  const project = projects[0] && readNewThreadProject(projects[0]);
  if (project) {
    const { pullRequest } = request;
    const thread = pullRequest && (await findServerPullRequestThread(projects, pullRequest));
    if (signal.aborted) return;
    if (thread) openThread(thread, request);
    else await openProjectDraft(project, request);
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
        onPress: () => cloneRepository(repository, request, m),
      },
    ],
  );
}
