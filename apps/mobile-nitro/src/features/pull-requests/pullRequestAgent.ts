import { useAtomValue } from "@effect/atom-react";
import {
  appendPullRequestAgentPrompt,
  pullRequestAgentThread,
  pullRequestCheckoutProject,
  pullRequestComposerContext,
  type PullRequestAgentTask,
} from "@t3tools/client-runtime/pull-request-agent-tasks";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { visibleLinkedThreads } from "@t3tools/client-runtime/state/threads";
import { threadPullRequestLinkMode } from "@t3tools/client-runtime/thread-pull-request-compatibility";
import { normalizeThreadPullRequestKey } from "@t3tools/client-runtime/thread-pull-requests";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  type PullRequestDetail,
  type PullRequestLinkedThreadsResult,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg, select } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";

import { m as mNow, type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { pullRequests } from "../../state/forge.ts";
import { beginNewChatFromPullRequest } from "../../state/newChat.ts";
import { addPullRequestContext } from "../../state/reviewComments.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { environmentProjects, environmentThreadShells } from "../../state/threads.ts";
import { alert, chooseOption } from "../../ui/uikit.ts";
import { queueComposerDraft } from "../thread/Composer.tsx";
import { changeRequestTerm, changeRequestTermKind } from "./pullRequestActions.ts";
import { pullRequestTarget, type PullRequestParams } from "./pullRequestDiff.ts";
import { usePullRequestConnected } from "./pullRequestPermissions.ts";

export type LinkedThread = PullRequestLinkedThreadsResult["threads"][number];

const NO_THREADS = Atom.make(AsyncResult.initial<PullRequestLinkedThreadsResult, never>(false));

/** apps/mobile's pullRequestAgentActions. */
export function pullRequestAgentActions(
  pr: PullRequestDetail,
  canWatch: boolean,
  resolve: MessageResolver,
) {
  const term = changeRequestTermKind(changeRequestTerm(pr.provider));
  return [
    {
      task: "ask",
      title: resolve(msg("Ask a question")),
      icon: "bubble.left.and.text.bubble.right",
      disabled: false,
    },
    {
      task: "explain",
      title: resolve(
        msg`Explain this ${select({ term }, { mr: "MR", cr: "change request", other: "PR" })}`,
      ),
      icon: "book",
      disabled: false,
    },
    {
      task: "feedback",
      title: resolve(msg("Address feedback")),
      icon: "wrench.and.screwdriver",
      disabled: pr.state !== "open",
    },
    {
      task: "conflicts",
      title: resolve(msg("Resolve conflicts")),
      icon: "arrow.triangle.branch",
      disabled: pr.state !== "open" || pr.mergeability !== "conflicting",
    },
    {
      task: "watch",
      title: resolve(
        msg`Watch ${select({ term }, { mr: "MR", cr: "change request", other: "PR" })}`,
      ),
      icon: "eye",
      disabled: pr.state !== "open" || !canWatch,
    },
  ] as const;
}

/**
 * apps/mobile's usePullRequestThreads and usePullRequestAgentActions: the threads linked to the
 * pull request, and helpers that open one of them (or a new thread in the PR's worktree) with the
 * PR as context and the helper's prompt in the composer.
 */
export function usePullRequestAgent(params: PullRequestParams, pr: PullRequestDetail | null) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const m = useMessages();
  const target = pullRequestTarget(params);
  const config = useAtomValue(serverEnvironment.configValueAtom(params.environmentId));
  const capabilities = config?.environment.capabilities;
  const supported = threadPullRequestLinkMode(capabilities) === "multiple";
  const parsed = pr ? sourceControlClients.parseChangeRequestUrl(pr.url)?.link : undefined;
  const relations = useAtomValue(
    pr && supported
      ? pullRequests.linkedThreads({
          ...target,
          input: { ...target.input, ...(parsed ? normalizeThreadPullRequestKey(parsed) : {}) },
        })
      : NO_THREADS,
  );
  const hiddenKeys = useAtomValue(environmentThreadShells.hiddenThreadKeysAtom);
  const hidingAnywhere = useAtomValue(environmentThreadShells.anyEnvironmentHidingAtom);
  const loadedThreadRefs = useAtomValue(
    environmentThreadShells.environmentThreadRefsAtom(params.environmentId),
  );
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const threads = visibleLinkedThreads(
    AsyncResult.getOrElse(relations, () => null)?.threads ?? [],
    params.environmentId,
    loadedThreadRefs,
    hiddenKeys,
    hidingAnywhere,
  );
  const connected = usePullRequestConnected(params.environmentId);
  const canOperate = useEnvironmentScope(params.environmentId, AuthOrchestrationOperateScope);
  const canCheckout = useEnvironmentScope(params.environmentId, AuthSourceControlWriteScope);
  const canAsk = !connected || canOperate;
  const canWatch = capabilities?.threadPullRequestWatch === true;
  const loading = connected && relations.waiting && threads.length === 0;
  const disabled = pr === null || loading;
  const actions = pr ? pullRequestAgentActions(pr, canWatch, m) : [];

  const openThread = (thread: LinkedThread) =>
    navigation.push("Thread", {
      environmentId: params.environmentId,
      threadId: thread.id,
      title: thread.title || mNow(msg("Untitled thread")),
      subtitle:
        projects.find(
          (project) =>
            project.environmentId === params.environmentId && project.id === thread.projectId,
        )?.title ?? mNow(msg("Project")),
    });

  const ask = (thread: LinkedThread | undefined, task: PullRequestAgentTask) => {
    if (pr === null || !canAsk) return;
    const terminology = sourceControlClients.get(pr.provider).changeRequest;
    if (connected && thread === undefined && !canCheckout) {
      alert(
        mNow(msg("Couldn't open a thread")),
        mNow(
          msg`Starting work from this ${select({ term: changeRequestTermKind(changeRequestTerm(pr.provider)) }, { mr: "MR", cr: "change request", other: "PR" })} requires source control write access.`,
        ),
      );
      return;
    }
    const place =
      thread === undefined ? pullRequestCheckoutProject(pr, params.projectId) : undefined;
    if (place !== undefined && "refused" in place) {
      alert(mNow(msg("Couldn't open a thread")), mNow(place.refused));
      return;
    }
    const ref =
      thread === undefined
        ? {
            environmentId: params.environmentId,
            threadId: beginNewChatFromPullRequest({
              environmentId: params.environmentId,
              projectId: place?.projectId ?? params.projectId,
              pullRequestReference: pr.url,
            }).threadId,
          }
        : { environmentId: params.environmentId, threadId: thread.id };
    const context = pullRequestComposerContext(
      {
        number: pr.number,
        title: pr.title,
        url: pr.url,
        headBranch: pr.headBranch,
        baseBranch: pr.baseBranch,
        state: pr.state,
        isDraft: pr.isDraft,
      },
      randomUUID(),
    );
    if (!addPullRequestContext(ref, context)) {
      alert(
        mNow(msg("Couldn't open a thread")),
        mNow(msg("Remove some context from this thread's draft, then try again.")),
      );
      return;
    }
    const prompt = appendPullRequestAgentPrompt("", task, terminology);
    if (prompt !== "") queueComposerDraft(ref, prompt);
    if (thread === undefined) navigation.push("NewChat");
    else openThread(thread);
  };

  /** Runs `task` in the picked thread (`"new"` for a new one), or the only one there is. */
  const start = (task: PullRequestAgentTask, threadId?: string) => {
    if (disabled) return;
    const thread = pullRequestAgentThread(threads, threadId);
    if (threadId && threadId !== "new" && !thread) return;
    if (task === "ask" && thread && (!canAsk || thread.archivedAt)) {
      openThread(thread);
      return;
    }
    if (!canAsk || actions.find((action) => action.task === task)?.disabled) return;
    ask(thread?.archivedAt ? undefined : thread, task);
  };

  const chooseThread =
    threads.length > 1 || threads.some((thread) => thread.settled || thread.archivedAt);

  /** Asks which thread to run `task` in when there is a choice, as apps/mobile's submenu does. */
  const choose = async (task: PullRequestAgentTask) => {
    if (disabled) return;
    if (!chooseThread) {
      start(task);
      return;
    }
    const options = [
      ...(canAsk ? [{ id: "new", title: mNow(msg("Start a new thread")) }] : []),
      ...threads
        .filter((thread) => task === "ask" || !thread.archivedAt)
        .map((thread) => {
          const title = thread.title || mNow(msg("Untitled thread"));
          return {
            id: thread.id as string,
            title: thread.archivedAt
              ? mNow(msg`${{ title }} · Archived`)
              : thread.settled
                ? mNow(msg`${{ title }} · Settled`)
                : title,
          };
        }),
    ];
    const index = await chooseOption(
      mNow(msg("Open thread")),
      options.map((option) => ({ title: option.title, selected: false })),
    );
    const picked = options[index];
    if (picked) start(task, picked.id);
  };

  return { threads, canAsk, canWatch, disabled, actions, chooseThread, start, choose, openThread };
}
