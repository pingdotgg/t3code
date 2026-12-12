import { useAtomValue } from "@effect/atom-react";
import {
  StackActions,
  useNavigation,
  useNavigationState,
  useRoute,
} from "@react-navigation/native";
import type { MenuAction } from "@react-native-menu/menu";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  appendIssueWorkPrompt,
  draftLinkedIssueFromDetail,
  issueAgentThread,
} from "@t3tools/client-runtime/issue-agent-tasks";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { visibleLinkedThreads } from "@t3tools/client-runtime/state/threads";
import {
  AuthOrchestrationOperateScope,
  type IssueDetail,
  type IssueLinkedThreadsResult,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { useEnvironmentServerConfig } from "../../state/entities";
import { issueEnvironment } from "../../state/issues";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadShells } from "../../state/threads";
import {
  createNewTaskDraft,
  setComposerDraftText,
  updateComposerDraftSettings,
  waitForComposerDraftsLoaded,
} from "../../state/use-composer-drafts";
import { usePullRequestConnected } from "../pull-requests/usePullRequestConnected";
import { useOpenThread } from "../threads/thread-inspector-navigation";
import { issueTarget, type IssueParams } from "./issueParams";

type LinkedThread = IssueLinkedThreadsResult["threads"][number];

export function useIssueAgentActions(params: IssueParams, detail: IssueDetail | null) {
  const target = issueTarget(params);
  const listsThreads =
    useEnvironmentServerConfig(target.environmentId)?.environment.capabilities
      .issueLinkedThreads === true;
  const host = params.host ?? detail?.host ?? null;
  const reference =
    detail && host !== null
      ? {
          environmentId: target.environmentId,
          input: {
            tracker: target.input.tracker,
            host,
            scope: target.input.scope,
            key: target.input.key,
          },
        }
      : null;
  const key = reference ? JSON.stringify(reference) : "";
  const route = useRoute();
  // The iOS synthetic workspace parent's focus differs from the visible detail's focus.
  const focused = useNavigationState((state) => state.routes[state.index]?.key === route.key);
  const relations = useEnvironmentQuery(
    reference && listsThreads && focused ? issueEnvironment.linkedThreads(reference) : null,
  );
  const [lastRelations, setLastRelations] = useState({ key, data: relations.data });
  if (
    relations.data !== null &&
    (lastRelations.key !== key || relations.data !== lastRelations.data)
  ) {
    setLastRelations({ key, data: relations.data });
  }
  const hasLoadedRelations =
    relations.isSuccess || (lastRelations.key === key && lastRelations.data !== null);
  const hiddenKeys = useAtomValue(environmentThreadShells.hiddenThreadKeysAtom);
  const hidingAnywhere = useAtomValue(environmentThreadShells.anyEnvironmentHidingAtom);
  const loadedThreadRefs = useAtomValue(
    environmentThreadShells.environmentThreadRefsAtom(target.environmentId),
  );
  const threads = visibleLinkedThreads(
    (relations.data ?? (lastRelations.key === key ? lastRelations.data : null))?.threads ?? [],
    target.environmentId,
    loadedThreadRefs,
    hiddenKeys,
    hidingAnywhere,
  );
  const connected = usePullRequestConnected(params.environmentId);
  const canOperate = useEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);
  // A read-only issue is read through another project's credentials; a new thread there would
  // work in that project's checkout.
  const canAsk = (!connected || canOperate) && detail?.writable !== false;
  const navigation = useNavigation();
  const gt = useGT();
  const resolve = useMessages();
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const openExistingThread = useOpenThread();

  const openThread = (thread: LinkedThread) => {
    openExistingThread({ environmentId: params.environmentId, threadId: thread.id });
  };

  const startNewThread = async () => {
    if (!detail || !canAsk || pending.current) return;
    pending.current = true;
    setBusy(true);
    const result = await settlePromise(async () => {
      await waitForComposerDraftsLoaded();
      const draftKey = createNewTaskDraft({
        environmentId: target.environmentId,
        projectId: target.input.projectId,
      });
      updateComposerDraftSettings(draftKey, {
        linkedIssue: draftLinkedIssueFromDetail(
          { ...target.input, host: target.input.host ?? detail.host },
          detail,
        ),
      });
      setComposerDraftText(draftKey, appendIssueWorkPrompt("", detail));
      navigation.dispatch(
        StackActions.push("Thread", {
          draft: {
            draftId: draftKey,
            title: gt`Work on ${{ issue: detail.displayKey }}`,
          },
        }),
      );
    });
    pending.current = false;
    setBusy(false);
    if (AsyncResult.isFailure(result)) {
      const cause = squashAtomCommandFailure(result);
      Dialog.alert(
        gt`Couldn't open a thread`,
        cause instanceof Error ? (errorDisplayMessage(cause, m) ?? cause.message) : gt`Try again.`,
      );
    }
  };

  const disabled =
    busy || !detail || (connected && listsThreads && relations.isPending && !hasLoadedRelations);

  const start = (threadId?: string) => {
    if (disabled) return;
    const thread = issueAgentThread(threads, threadId);
    if (threadId && threadId !== "new" && !thread) return;
    if (thread) {
      openThread(thread);
      return;
    }
    if (!canAsk) return;
    void startNewThread();
  };

  const hasActiveThread = threads.some((thread) => !thread.settled && thread.archivedAt === null);
  const chooseThread =
    threads.length > 1 || threads.some((thread) => thread.settled || thread.archivedAt !== null);

  const active: MenuAction[] = [];
  const settled: MenuAction[] = [];
  for (const thread of threads) {
    const action: MenuAction = {
      id: `thread:${thread.id}`,
      title: thread.title || resolve(msg("Untitled thread")),
      subtitle: thread.archivedAt
        ? resolve(msg("Archived thread"))
        : thread.settled
          ? resolve(msg("Settled thread"))
          : resolve(msg("Continue thread")),
      image: "bubble.left.and.bubble.right",
    };
    (thread.settled || thread.archivedAt !== null ? settled : active).push(action);
  }
  const threadActions: MenuAction[] = [
    ...(canAsk ? [{ id: "new", title: resolve(msg("Start a new thread")), image: "plus" }] : []),
    ...active,
    ...(settled.length > 0
      ? [{ id: "settled", title: resolve(msg("Settled threads")), subactions: settled }]
      : []),
  ];

  const select = (event: string) => {
    if (event === "new") {
      start("new");
      return;
    }
    if (event.startsWith("thread:")) {
      start(event.slice("thread:".length));
    }
  };

  return {
    threads,
    canAsk,
    busy,
    disabled,
    hasActiveThread,
    chooseThread,
    threadActions,
    start,
    select,
    openThread,
  };
}
