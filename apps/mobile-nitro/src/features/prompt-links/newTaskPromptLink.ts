import { openProjectDraftLink } from "@t3tools/client-runtime/project-draft-link";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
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
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import { waitForComposerDraftsLoaded } from "../../state/composerDrafts.ts";
import { pullRequests } from "../../state/forge.ts";
import {
  beginNewChat,
  beginNewChatInProject,
  beginNewChatFromPullRequest,
  newChatDraftAtom,
  selectNewChatProject,
  updateNewChat,
} from "../../state/newChat.ts";
import { readNewThreadProject } from "../../state/newThreadProject.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentCatalog, environmentShell } from "../../state/environments.ts";
import { environmentSession, serverEnvironment } from "../../state/server.ts";
import { workspaceConnections, workspaceStateAtom } from "../../state/threadList.ts";
import {
  environmentProjects,
  environmentThreadShells,
  selectThreadModel,
} from "../../state/threads.ts";
import { alert, showAlert } from "../../ui/uikit.ts";
import { queueComposerDraft } from "../thread/Composer.tsx";
import { applyLinkedPromptToThreadDraft, showPromptLinkNotice } from "./prompt-link-actions.ts";
import {
  latestThreadEnvironmentIds,
  promptLinkNotice,
  promptLinkScratchEnvironmentId,
  stepPendingPromptLink,
} from "./prompt-link-model.ts";

type LinkedDraftRequest = {
  readonly signal: AbortSignal;
  readonly prompt: LinkedPrompt | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly pullRequest: PromptLinkPullRequest | null;
};

export interface NewTaskPromptLinkNavigation {
  readonly isNewChatFocused: () => boolean;
  readonly openThread: (environmentId: EnvironmentId, threadId: ThreadId) => void;
  readonly openCloneDestination: (params: {
    readonly environmentId: EnvironmentId;
    readonly remoteUrl: string;
    readonly repositoryTitle: string;
    readonly repositoryName: string;
    readonly prompt?: string;
  }) => void;
}

const shellsSettledAtom = Atom.make((get) => {
  const workspace = get(workspaceStateAtom);
  return !(
    workspace.isLoadingConnections ||
    workspace.hasPendingShellSnapshot ||
    workspace.connectingEnvironments.some(
      (environment) =>
        environment.connectionState === "connecting" || environment.connectionError === null,
    )
  );
}).pipe(Atom.withLabel("nitro:prompt-link-shells-settled"));

let resolving: AbortController | undefined;
let pendingLink: string | null = null;
let stopWaitingForShells: (() => void) | null = null;

function dropPendingLink(): void {
  resolving?.abort();
  resolving = undefined;
  pendingLink = null;
  stopWaitingForShells?.();
  stopWaitingForShells = null;
}

export function takeProjectDraftLink(search: string, showDraft: () => void) {
  dropPendingLink();
  return openProjectDraftLink({
    search,
    registry: appAtomRegistry,
    resolve: m,
    environmentCatalog,
    environmentShell,
    environmentSession,
    waitForDrafts: waitForComposerDraftsLoaded,
    fail: (message) => alert(m(msg("Could not open link")), message),
    open: ({ target, prompt }) => {
      const { threadId } = beginNewChatInProject(target);
      if (prompt)
        queueComposerDraft({ environmentId: target.environmentId, threadId }, prompt.text);
      showDraft();
      if (prompt) showPromptLinkNotice(promptLinkNotice(prompt));
    },
  });
}

export function takeNewTaskPromptLink(search: string): void {
  dropPendingLink();
  pendingLink = search;
}

export function resolvePendingNewTaskPromptLink(nav: NewTaskPromptLinkNavigation): void {
  if (pendingLink === null) return;
  const step = stepPendingPromptLink(pendingLink, {
    screenOnStack: nav.isNewChatFocused(),
    ready: appAtomRegistry.get(shellsSettledAtom),
  });
  if (step.pending === null) dropPendingLink();
  else pendingLink = step.pending;
  if (step.resolve !== null) {
    resolving = new AbortController();
    void resolveLink(step.resolve, nav, resolving.signal);
  } else if (step.pending !== null) {
    stopWaitingForShells ??= appAtomRegistry.subscribe(shellsSettledAtom, (settled) => {
      if (settled) resolvePendingNewTaskPromptLink(nav);
    });
  }
}

function runQuery<A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) {
  return executeAtomQuery(appAtomRegistry, atom, {
    label: atom.label?.[0] ?? "atom query",
    reportFailure: false,
  });
}

function writeDraft(
  ref: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
  request: LinkedDraftRequest,
): boolean {
  if (request.prompt) queueComposerDraft(ref, request.prompt.text);
  if (request.provider === null) return false;
  const providers =
    appAtomRegistry.get(serverEnvironment.configValueAtom(ref.environmentId))?.providers ?? [];
  const resolved = resolvePromptLinkModelSelection(providers, {
    provider: request.provider,
    model: request.model,
  });
  if (resolved) selectThreadModel(ref, resolved.selection);
  return resolved?.exact !== true;
}

function openExistingThread(
  nav: NewTaskPromptLinkNavigation,
  thread: { readonly environmentId: EnvironmentId; readonly id: ThreadId },
  { prompt, signal }: LinkedDraftRequest,
) {
  nav.openThread(thread.environmentId, thread.id);
  if (prompt) {
    void applyLinkedPromptToThreadDraft(
      { environmentId: thread.environmentId, threadId: thread.id },
      prompt,
      promptLinkNotice({ hiddenCharacters: prompt.hiddenCharacters }),
      signal,
    );
  }
}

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
        pullRequests.linkedThreadsUncached({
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
    if (request.signal.aborted) return;
    alert(
      m(msg("Could not open link")),
      m(msg("Drafts could not be loaded, so the prompt was not added.")),
    );
    return;
  }
  if (request.signal.aborted) return;
  let pullRequestUnavailable: number | null = null;
  let draft = appAtomRegistry.get(newChatDraftAtom);
  if (request.pullRequest) {
    const detail = await runQuery(
      pullRequests.detail({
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
    if (request.signal.aborted) return;
    if (detail._tag === "Success") {
      draft = beginNewChatFromPullRequest({
        environmentId: project.environmentId,
        projectId: project.id,
        pullRequestReference: detail.value.url,
      });
      updateNewChat({ baseBranch: detail.value.headBranch, startFromOrigin: false });
    } else {
      pullRequestUnavailable = request.pullRequest.number;
      beginNewChat();
      selectNewChatProject(project.environmentId, project.id);
      draft = appAtomRegistry.get(newChatDraftAtom);
    }
  } else {
    beginNewChat();
    selectNewChatProject(project.environmentId, project.id);
    draft = appAtomRegistry.get(newChatDraftAtom);
  }
  if (draft === null) return;
  const modelUnavailable = writeDraft(
    { environmentId: project.environmentId, threadId: draft.threadId },
    request,
  );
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
  const environments = appAtomRegistry.get(workspaceConnections.environmentsAtom);
  const environmentId = promptLinkScratchEnvironmentId(
    latestThreadEnvironmentIds(appAtomRegistry.get(environmentThreadShells.threadShellsAtom)),
    environments
      .filter(
        (environment) =>
          availableScratchWorkspaceRoot(
            environment.connectionState,
            appAtomRegistry.get(serverEnvironment.configValueAtom(environment.environmentId)),
          ) !== null,
      )
      .map((environment) => environment.environmentId),
  );
  if (environmentId === null) {
    alert(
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
      alert(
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

function cloneRepository(
  nav: NewTaskPromptLinkNavigation,
  repository: PromptLinkRepository,
  request: LinkedDraftRequest,
) {
  const environmentId =
    appAtomRegistry.get(environmentProjects.projectsAtom)[0]?.environmentId ??
    appAtomRegistry.get(workspaceConnections.environmentsAtom)[0]?.environmentId ??
    null;
  if (environmentId === null) {
    alert(m(msg("Could not clone")), m(msg("Connect an environment first.")));
    return;
  }
  const hasConfig = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)) !== null;
  const prompt = request.pullRequest === null && hasConfig ? request.prompt : null;
  nav.openCloneDestination({
    environmentId,
    remoteUrl: repository.url,
    repositoryTitle: promptLinkRepositoryName(repository),
    repositoryName: getCloneDirectoryName(repository.url),
    ...(prompt ? { prompt: prompt.text } : {}),
  });
  if (!request.prompt) return;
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

async function resolveLink(
  linkSearch: string,
  nav: NewTaskPromptLinkNavigation,
  signal: AbortSignal,
) {
  const threads = appAtomRegistry.get(environmentThreadShells.threadShellsAtom);
  const parsed = parseNewThreadLink(linkSearch, m);
  if (!parsed.ok) {
    alert(m(msg("Could not open link")), parsed.error);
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
      openExistingThread(nav, thread, request);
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
    if (thread) openExistingThread(nav, thread, request);
    else await openProjectDraft(project, request);
    return;
  }

  const buttons = [
    { title: m(msg("Cancel")), style: "cancel" as const },
    ...(request.prompt
      ? [{ title: m(msg("Use without project")), style: "default" as const }]
      : []),
    { title: m(msg({ context: "verb, clones the repository" })`Clone`), style: "default" as const },
  ];
  void showAlert(
    m(msg`You don't have ${{ repository: promptLinkRepositoryName(repository) }}`),
    "",
    buttons,
  ).then((index) => {
    if (signal.aborted) return;
    if (request.prompt) {
      if (index === 1) void openScratchDraft(request);
      else if (index === 2) cloneRepository(nav, repository, request);
    } else if (index === 1) {
      cloneRepository(nav, repository, request);
    }
  });
}
