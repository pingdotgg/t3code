import { useAtomValue } from "@effect/atom-react";
import {
  appendIssueWorkPrompt,
  draftLinkedIssueFromDetail,
  issueAgentThread,
} from "@t3tools/client-runtime/issue-agent-tasks";
import { visibleLinkedThreads } from "@t3tools/client-runtime/state/threads";
import {
  AuthOrchestrationOperateScope,
  type IssueDetail,
  type IssueLinkedThreadsResult,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { useState } from "react";

import { m as mNow } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { forgeEnvironmentsAtom, issues } from "../../state/forge.ts";
import { beginNewChatFromIssue } from "../../state/newChat.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { environmentProjects, environmentThreadShells } from "../../state/threads.ts";
import { chooseOption } from "../../ui/uikit.ts";
import { queueComposerDraft } from "../thread/Composer.tsx";
import { issueTarget, type IssueParams, useIssueConnected } from "./issueAccess.ts";

type LinkedThread = IssueLinkedThreadsResult["threads"][number];

const NO_THREADS = Atom.make(AsyncResult.initial<IssueLinkedThreadsResult, never>(false));

/**
 * apps/mobile's useIssueAgentActions: the threads linked to the issue, and helpers that open one
 * of them or start a new draft thread with the issue prompt and automatic issue linking on send.
 */
export function useIssueAgent(params: IssueParams, detail: IssueDetail | null) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const target = issueTarget(params);
  const listsThreads =
    useAtomValue(forgeEnvironmentsAtom).find(
      (environment) => environment.environmentId === params.environmentId,
    )?.issueLinkedThreads === true;
  const host = params.host ?? detail?.host ?? null;
  const reference =
    detail && listsThreads && host !== null
      ? {
          environmentId: params.environmentId,
          input: {
            tracker: target.input.tracker,
            host,
            scope: target.input.scope,
            key: target.input.key,
          },
        }
      : null;
  const key = reference ? JSON.stringify(reference) : "";
  const relations = useAtomValue(reference ? issues.linkedThreads(reference) : NO_THREADS);
  const relationsData = AsyncResult.getOrElse(relations, () => null);
  const [lastRelations, setLastRelations] = useState({ key, data: relationsData });
  if (
    relationsData !== null &&
    (lastRelations.key !== key || relationsData !== lastRelations.data)
  ) {
    setLastRelations({ key, data: relationsData });
  }
  const hasLoadedRelations =
    AsyncResult.isSuccess(relations) || (lastRelations.key === key && lastRelations.data !== null);
  const hiddenKeys = useAtomValue(environmentThreadShells.hiddenThreadKeysAtom);
  const hidingAnywhere = useAtomValue(environmentThreadShells.anyEnvironmentHidingAtom);
  const loadedThreadRefs = useAtomValue(
    environmentThreadShells.environmentThreadRefsAtom(params.environmentId),
  );
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const threads = visibleLinkedThreads(
    (relationsData ?? (lastRelations.key === key ? lastRelations.data : null))?.threads ?? [],
    params.environmentId,
    loadedThreadRefs,
    hiddenKeys,
    hidingAnywhere,
  );
  const connected = useIssueConnected(params.environmentId);
  const canOperate = useEnvironmentScope(params.environmentId, AuthOrchestrationOperateScope);
  // A read-only issue is read through another project's credentials; a new thread there would
  // work in that project's checkout.
  const canAsk = (!connected || canOperate) && detail?.writable !== false;
  const loading = connected && listsThreads && relations.waiting && !hasLoadedRelations;
  const disabled = detail === null || loading;
  const hasActiveThread = threads.some((thread) => !thread.settled && thread.archivedAt === null);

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

  const startNewThread = () => {
    if (detail === null || !canAsk) return;
    const draft = beginNewChatFromIssue({
      environmentId: params.environmentId,
      projectId: params.projectId,
      linkedIssue: draftLinkedIssueFromDetail(
        { ...target.input, host: target.input.host ?? detail.host },
        detail,
      ),
    });
    queueComposerDraft(
      { environmentId: params.environmentId, threadId: draft.threadId },
      appendIssueWorkPrompt("", detail),
    );
    navigation.push("NewChat");
  };

  /** Continues the picked thread (`"new"` for a new one), or the only active linked thread. */
  const start = (threadId?: string) => {
    if (disabled) return;
    const thread = issueAgentThread(threads, threadId);
    if (threadId && threadId !== "new" && !thread) return;
    if (thread) {
      openThread(thread);
      return;
    }
    if (!canAsk) return;
    startNewThread();
  };

  const chooseThread =
    threads.length > 1 || threads.some((thread) => thread.settled || thread.archivedAt !== null);

  /** Asks which thread to open when there is a choice, as apps/mobile's menu does. */
  const choose = async () => {
    if (disabled) return;
    if (!chooseThread) {
      start();
      return;
    }
    const options = [
      ...(canAsk ? [{ id: "new", title: mNow(msg("Start a new thread")) }] : []),
      ...threads.map((thread) => {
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
    if (picked) start(picked.id);
  };

  return { threads, canAsk, disabled, hasActiveThread, chooseThread, start, choose, openThread };
}
