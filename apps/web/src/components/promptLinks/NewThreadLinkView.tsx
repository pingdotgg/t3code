import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  canCreateProjectInEnvironment,
  getAddProjectInitialQuery,
  getCloneDestinationPath,
  getCloneDirectoryName,
  getCloneDirectoryPath,
} from "@t3tools/client-runtime/operations/projects";
import {
  findPromptLinkProjects,
  findPromptLinkPullRequestThread,
  pickPromptLinkPullRequestThread,
  resolvePromptLinkModelSelection,
} from "@t3tools/client-runtime/prompt-links";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { SCRATCH_BLOCKED_HELP_URL } from "@t3tools/contracts/server";
import {
  type NewThreadLink,
  type PromptLinkRepository,
  promptLinkRepositoryName,
} from "@t3tools/shared/promptLinks";
import { useAtomValue } from "@effect/atom-react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import * as Atom from "effect/reactivity/Atom";
import { useMessages, T, useGT } from "gt-react";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";

import { useComposerDraftStore } from "~/composerDraftStore";
import { isElectron } from "~/env";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { scratchBlockedCopy, useScratchProject } from "~/hooks/useScratchProject";
import { readNewThreadProject } from "~/lib/newThreadProject";
import { newProjectId } from "~/lib/utils";
import { readThreadShells, useProjects, waitForProject } from "~/state/entities";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import { environmentPresentations } from "~/state/presentation";
import { allReachableShellsLiveAtom, environmentShell } from "~/state/shell";
import { sourceControlEnvironment } from "~/state/sourceControl";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useAtomCommand } from "~/state/use-atom-command";

import { usePullRequestHandoffs } from "../pullRequest/usePullRequestActions";
import { sortScopedProjectsForSidebar } from "../Sidebar.logic";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { SidebarInset } from "../ui/sidebar";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { suggestAppAccessForRemote } from "../sourceControlAppAccessToast";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { placeLinkedPrompt, warnAboutHiddenCharacters } from "./linkedPrompt";

type LinkState =
  | { readonly status: "opening" }
  | { readonly status: "opened" }
  | { readonly status: "failed"; readonly message: string; readonly title?: string }
  // No machine offered a scratch root; the reason is read at render, so a late config can supply it.
  | { readonly status: "no-scratch"; readonly lastActive: EnvironmentId | null }
  | { readonly status: "missing-repository"; readonly repository: PromptLinkRepository }
  | {
      readonly status: "pull-request-checkout";
      readonly project: EnvironmentProject;
    };

type LinkLaunch =
  | {
      readonly kind: "thread";
      readonly thread: Pick<EnvironmentThreadShell, "environmentId" | "id">;
    }
  | { readonly kind: "draft"; readonly project: EnvironmentProject }
  | { readonly kind: "scratch" };

const openedLinkKeys = new Set<string>();

type PullRequestThreadLookup = {
  readonly targets: ReadonlyArray<readonly [environmentId: EnvironmentId, projectId: ProjectId]>;
  readonly repository: string;
  readonly number: number;
};

// A pull request's thread can be an older settled thread no shell holds, so ask every
// environment with the repository.
const pullRequestThreadLookupAtom = Atom.family((key: string) => {
  const { targets, repository, number } = JSON.parse(key) as PullRequestThreadLookup;
  return Atom.make((get) =>
    pickPromptLinkPullRequestThread(
      targets
        // A shell that is not live cannot answer, and its lookup would wait forever.
        .filter(([environmentId]) => get(environmentShell.statusAtom(environmentId)) === "live")
        .map(([environmentId, projectId]) => ({
          environmentId,
          result: get(
            pullRequestEnvironment.linkedThreadsUncached({
              environmentId,
              input: { projectId, repository, number },
            }),
          ),
        })),
    ),
  ).pipe(Atom.withLabel(`web-prompt-link-pull-request-thread:${key}`));
});

const NO_PULL_REQUEST_THREAD_LOOKUP = Atom.make(null);

export function NewThreadLinkView({ link }: { readonly link: NewThreadLink }) {
  const m = useMessages();
  const locationKey = useLocation({ select: (location) => location.state.__TSR_key ?? "" });
  const gt = useGT();
  const navigate = useNavigate();
  const ready = useAtomValue(allReachableShellsLiveAtom);
  const projects = useProjects();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const handleNewThread = useNewThreadHandler();
  const { scratchEnvironmentId, scratchBlocked, openScratchProject } = useScratchProject();
  const startProjectClone = useAtomCommand(sourceControlEnvironment.startProjectClone, {
    reportFailure: false,
  });
  const [state, setState] = useState<LinkState>(() =>
    openedLinkKeys.has(locationKey) ? { status: "opened" } : { status: "opening" },
  );
  const [started, setStarted] = useState(false);
  const [launch, setLaunch] = useState<LinkLaunch | null>(null);
  const launchedRef = useRef<LinkLaunch | null>(null);

  const recentProjects = (threads: ReadonlyArray<EnvironmentThreadShell>) =>
    sortScopedProjectsForSidebar(
      projects.filter((project) => project.isScratch !== true),
      threads,
      "updated_at",
    );

  const lastActiveEnvironmentId = () => {
    let latest: EnvironmentThreadShell | undefined;
    for (const thread of readThreadShells()) {
      if (latest === undefined || thread.updatedAt > latest.updatedAt) latest = thread;
    }
    return latest?.environmentId ?? primaryEnvironmentId;
  };

  const openDraft = async (project: EnvironmentProject, extraPrompt?: string) => {
    const opened = await handleNewThread(scopeProjectRef(project.environmentId, project.id), {
      replace: true,
    }).catch(() => null);
    if (opened === null) {
      openedLinkKeys.delete(locationKey);
      setState({ status: "failed", message: gt`T3 Code could not open a new thread.` });
      return;
    }
    setState({ status: "opened" });
    const notes: Array<string> = [];
    if (link.kind === "new" && link.provider !== null) {
      const providers =
        appAtomRegistry
          .get(environmentPresentations.providersByEnvironmentAtom)
          .get(project.environmentId) ?? [];
      const resolved = resolvePromptLinkModelSelection(providers, {
        provider: link.provider,
        model: link.model,
      });
      if (resolved !== null) {
        useComposerDraftStore.getState().setModelSelection(opened.draftId, resolved.selection, {
          explicit: true,
          replaceOptions: true,
        });
      }
      if (resolved === null || !resolved.exact) {
        notes.push(
          resolved === null
            ? gt`The link asked for ${{ provider: link.provider }}, which is not set up here, so your default model is used.`
            : gt`The link asked for ${{ model: link.model }}, which ${{ provider: link.provider }} does not offer here, so its default model is used.`,
        );
      }
    }
    const text = [link.prompt?.text, extraPrompt].filter(Boolean).join("\n\n");
    if (text.length === 0) return;
    placeLinkedPrompt(
      opened.draftId,
      { text, hiddenCharacters: link.prompt?.hiddenCharacters ?? 0 },
      notes,
      m,
    );
  };

  const openScratchDraft = async () => {
    const lastActive = lastActiveEnvironmentId();
    const environmentId = scratchEnvironmentId(lastActive);
    const project = environmentId === null ? null : await openScratchProject(environmentId);
    if (project === null) {
      openedLinkKeys.delete(locationKey);
      setState(
        environmentId === null
          ? { status: "no-scratch", lastActive }
          : {
              status: "failed",
              message: gt`None of your machines can start a thread without a project right now.`,
            },
      );
      return;
    }
    await openDraft(project, link.kind === "pull-request" ? link.pullRequest.url : undefined);
  };

  const openWithoutProject = () => {
    setState({ status: "opening" });
    void openScratchDraft();
  };

  const cloneRepository = async (repository: PromptLinkRepository) => {
    const canClone = (entry: (typeof environments)[number]) =>
      canCreateProjectInEnvironment(entry.connection.phase) &&
      entry.serverConfig?.newProjectsRoot != null;
    const lastActiveId = lastActiveEnvironmentId();
    const lastActive = environments.find((entry) => entry.environmentId === lastActiveId);
    // Without thread history or a local server, the only machine that can clone is the clear choice.
    const cloneable = environments.filter(canClone);
    const environment =
      lastActive !== undefined && canClone(lastActive)
        ? lastActive
        : cloneable.length === 1
          ? cloneable[0]
          : undefined;
    const environmentId = environment?.environmentId ?? null;
    const serverConfig = environment?.serverConfig ?? null;
    const newProjectsRoot = serverConfig?.newProjectsRoot ?? null;
    if (environmentId === null || serverConfig === null || newProjectsRoot === null) {
      setState({
        status: "failed",
        message: gt`This machine cannot clone from a link. Update T3 Code on it, or clone the repository from the command palette.`,
      });
      return;
    }
    setState({ status: "opening" });
    const remoteUrl = repository.url;
    const settings = serverConfig.settings;
    const result = await startProjectClone({
      environmentId,
      input: {
        projectId: newProjectId(),
        title: getCloneDirectoryName(remoteUrl),
        createdAt: new Date().toISOString(),
        remoteUrl,
        destinationPath: getCloneDestinationPath(
          settings.ghqCloneLayout
            ? getAddProjectInitialQuery(settings.addProjectBaseDirectory)
            : newProjectsRoot,
          getCloneDirectoryPath(remoteUrl, settings.ghqCloneLayout === true),
        ),
      },
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Clone failed`,
            description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
          }),
        );
      }
      setState({ status: "missing-repository", repository });
      return;
    }
    void suggestAppAccessForRemote(environmentId, remoteUrl);
    const project = await waitForProject(
      scopeProjectRef(environmentId, result.value.projectId),
      5_000,
    ).catch(() => null);
    if (project === null) {
      setState({
        status: "failed",
        message: gt`The clone started, but its project did not appear.`,
      });
      return;
    }
    if (link.kind === "pull-request") {
      setState({
        status: "failed",
        title: gt`Cloning ${{ repository: promptLinkRepositoryName(repository) }}`,
        message: gt`Open this link again when the clone finishes.`,
      });
      return;
    }
    await openDraft(project);
  };

  const deciding = ready && state.status === "opening" && !started;
  const decisionThreads = deciding ? readThreadShells() : [];
  const localPullRequestThread =
    deciding && link.kind === "pull-request"
      ? findPromptLinkPullRequestThread(decisionThreads, link.pullRequest)
      : undefined;
  // Mounted only while deciding, so "Open it again" asks the server again.
  const lookupProjects =
    deciding && link.kind === "pull-request" && localPullRequestThread === undefined
      ? findPromptLinkProjects(recentProjects(decisionThreads), link.pullRequest.repository)
      : [];
  const serverPullRequestThread = useAtomValue(
    link.kind === "pull-request" && lookupProjects.length > 0
      ? pullRequestThreadLookupAtom(
          JSON.stringify({
            targets: lookupProjects.map((project) => [project.environmentId, project.id]),
            repository: link.pullRequest.repository.path,
            number: link.pullRequest.number,
          } satisfies PullRequestThreadLookup),
        )
      : NO_PULL_REQUEST_THREAD_LOOKUP,
  );

  if (deciding && serverPullRequestThread !== undefined) {
    setStarted(true);
    const pullRequestThread = localPullRequestThread ?? serverPullRequestThread ?? undefined;
    const repository = link.kind === "new" ? link.repository : link.pullRequest.repository;
    const recentProject =
      repository === null
        ? undefined
        : findPromptLinkProjects(recentProjects(decisionThreads), repository)[0];
    const project = recentProject && readNewThreadProject(recentProject);
    if (pullRequestThread !== undefined) {
      setState({ status: "opened" });
      setLaunch({ kind: "thread", thread: pullRequestThread });
    } else if (repository === null) {
      setLaunch({ kind: "scratch" });
    } else if (project === undefined) {
      setState({ status: "missing-repository", repository });
    } else if (link.kind === "pull-request") {
      setState({ status: "pull-request-checkout", project });
    } else {
      setLaunch({ kind: "draft", project });
    }
  }

  const runLaunch = useEffectEvent((next: LinkLaunch) => {
    openedLinkKeys.add(locationKey);
    switch (next.kind) {
      case "thread": {
        const threadRef = scopeThreadRef(next.thread.environmentId, next.thread.id);
        if (link.prompt !== null) placeLinkedPrompt(threadRef, link.prompt, undefined, m);
        void navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId: next.thread.environmentId, threadId: next.thread.id },
          replace: true,
        });
        return;
      }
      case "scratch":
        void openScratchDraft();
        return;
      case "draft":
        void openDraft(next.project);
        return;
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs each launch decision once: navigates to the thread or opens a draft
  useEffect(() => {
    if (launch === null || launchedRef.current === launch) return;
    launchedRef.current = launch;
    runLaunch(launch);
  }, [launch]);

  switch (state.status) {
    case "opening":
      return <LinkPage title={gt`Opening the link...`} />;
    case "opened":
      return (
        <LinkPage title={gt`This link is open`}>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              openedLinkKeys.delete(locationKey);
              setStarted(false);
              setState({ status: "opening" });
            }}
          >
            <T>Open it again</T>
          </Button>
        </LinkPage>
      );
    case "failed":
      return (
        <LinkPage title={state.title ?? gt`Could not open the link`} description={state.message} />
      );
    case "no-scratch": {
      const blocked = scratchBlocked(state.lastActive);
      return (
        <LinkPage
          title={gt`Could not open the link`}
          description={
            blocked === null
              ? gt`None of your machines can start a thread without a project right now.`
              : scratchBlockedCopy(blocked, m)
          }
        >
          {blocked === null ? null : (
            <Button
              size="sm"
              variant="outline"
              render={
                <a href={SCRATCH_BLOCKED_HELP_URL} target="_blank" rel="noopener noreferrer" />
              }
            >
              <T>How to fix</T>
            </Button>
          )}
        </LinkPage>
      );
    }
    case "missing-repository": {
      const name = promptLinkRepositoryName(state.repository);
      return (
        <LinkPage
          title={gt`You don't have ${{ repository: name }}`}
          description={gt`Clone it to work on it here, or start without a project.`}
        >
          <Button size="sm" onClick={() => void cloneRepository(state.repository)}>
            {gt`Clone ${{ repository: name }}`}
          </Button>
          <Button size="sm" variant="outline" onClick={openWithoutProject}>
            <T>Use without project</T>
          </Button>
        </LinkPage>
      );
    }
    case "pull-request-checkout":
      return link.kind === "pull-request" ? (
        <PullRequestLinkCheckout link={link} project={state.project} />
      ) : null;
  }
}

/** Checkout runs setup from PR code, so links alone must not start it. */
function PullRequestLinkCheckout({
  link,
  project,
}: {
  readonly link: Extract<NewThreadLink, { kind: "pull-request" }>;
  readonly project: EnvironmentProject;
}) {
  const m = useMessages();
  const locationKey = useLocation({ select: (location) => location.state.__TSR_key ?? "" });
  const { handoff, startHandoff } = usePullRequestHandoffs({
    environmentId: project.environmentId,
    detail: {
      projectId: project.id,
      workspaceRoot: project.workspaceRoot,
      url: link.pullRequest.url,
    },
  });
  const gt = useGT();
  const warnedRef = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- shows the hidden-characters warning toast once per linked prompt
  useEffect(() => {
    if (warnedRef.current || link.prompt === null) return;
    warnedRef.current = true;
    warnAboutHiddenCharacters(link.prompt, m);
  }, [link.prompt, m]);
  const { repository, number } = link.pullRequest;
  return (
    <LinkPage
      title={gt`Check out ${{ pullRequest: `${promptLinkRepositoryName(repository)}#${number}` }}?`}
      description={gt`This puts the pull request's code in a new worktree and runs your project's setup script on it.`}
    >
      <Button
        size="sm"
        disabled={handoff !== null}
        onClick={async () => {
          openedLinkKeys.add(locationKey);
          const result = await startHandoff(
            "prompt-link",
            link.prompt === null ? null : { prompt: link.prompt.text },
          );
          if (result === "failed") openedLinkKeys.delete(locationKey);
        }}
      >
        {handoff !== null ? gt`Checking out...` : gt`Check out`}
      </Button>
    </LinkPage>
  );
}

function LinkPage({
  title,
  description,
  children,
}: {
  readonly title: string;
  readonly description?: string;
  readonly children?: ReactNode;
}) {
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      {isElectron ? <WorkspacePageHeader electron /> : null}
      <Empty className="flex-1">
        <EmptyHeader className="max-w-md">
          <EmptyTitle>{title}</EmptyTitle>
          {description ? <EmptyDescription>{description}</EmptyDescription> : null}
          {children ? <div className="mt-5 flex justify-center gap-2">{children}</div> : null}
        </EmptyHeader>
      </Empty>
    </SidebarInset>
  );
}
