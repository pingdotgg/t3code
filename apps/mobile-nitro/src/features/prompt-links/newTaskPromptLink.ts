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
  createCloudAdoptionStateAtom,
  createEmptyCatalogCloudDiscoveryAtom,
} from "@t3tools/client-runtime/state/relay";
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
import { msg } from "gt-i18n";

import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { m } from "../../i18n/messages.ts";
import { environmentCatalog } from "../../state/environmentCatalog.ts";
import { waitForComposerDraftsLoaded } from "../../state/composerDrafts.ts";
import { pullRequests } from "../../state/forge.ts";
import {
  beginNewChat,
  beginNewChatFromPullRequest,
  newChatDraftAtom,
  selectNewChatProject,
  updateNewChat,
} from "../../state/newChat.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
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

const cloudAdoptionStateAtom = createCloudAdoptionStateAtom(connectionAtomRuntime);
const emptyCatalogCloudDiscoveryAtom = createEmptyCatalogCloudDiscoveryAtom(
  cloudAdoptionStateAtom,
  {
    hasCloudConfig: () => true,
    label: "nitro:empty-catalog-cloud-discovery",
  },
);

const shellsSettledAtom = Atom.make((get) => {
  const workspace = get(workspaceStateAtom);
  if (
    workspace.isLoadingConnections ||
    workspace.hasPendingShellSnapshot ||
    workspace.connectingEnvironments.some(
      (environment) =>
        environment.connectionState === "connecting" || environment.connectionError === null,
    )
  ) {
    return false;
  }
  if (get(environmentCatalog.catalogValueAtom).entries.size > 0) return true;
  return get(emptyCatalogCloudDiscoveryAtom) !== "pending";
}).pipe(Atom.withLabel("nitro:prompt-link-shells-settled"));

let pendingLink: string | null = null;
let stopWaitingForShells: (() => void) | null = null;

function dropPendingLink(): void {
  pendingLink = null;
  stopWaitingForShells?.();
  stopWaitingForShells = null;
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
    resolveLink(step.resolve, nav);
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
  prompt: LinkedDraftRequest["prompt"],
) {
  nav.openThread(thread.environmentId, thread.id);
  if (prompt) {
    void applyLinkedPromptToThreadDraft(
      { environmentId: thread.environmentId, threadId: thread.id },
      prompt,
      promptLinkNotice({ hiddenCharacters: prompt.hiddenCharacters }),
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
    alert(
      m(msg("Could not open link")),
      m(msg("Drafts could not be loaded, so the prompt was not added.")),
    );
    return;
  }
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

function resolveLink(linkSearch: string, nav: NewTaskPromptLinkNavigation) {
  const threads = appAtomRegistry.get(environmentThreadShells.threadShellsAtom);
  const parsed = parseNewThreadLink(linkSearch, m);
  if (!parsed.ok) {
    alert(m(msg("Could not open link")), parsed.error);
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
      openExistingThread(nav, thread, link.prompt);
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
      if (thread) openExistingThread(nav, thread, request.prompt);
      else await openProjectDraft(project, request);
    })();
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
    if (request.prompt) {
      if (index === 1) void openScratchDraft(request);
      else if (index === 2) cloneRepository(nav, repository, request);
    } else if (index === 1) {
      cloneRepository(nav, repository, request);
    }
  });
}
