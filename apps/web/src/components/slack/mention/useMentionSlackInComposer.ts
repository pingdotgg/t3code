import { RegistryContext } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type {
  EnvironmentId,
  SlackConversationRef,
  SlackConversationSummary,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useContext } from "react";

import { activeQueuedRunEditDraftId } from "~/components/chat/useQueuedRunEdit";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { toastManager } from "~/components/ui/toast";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useClientSettings } from "~/hooks/useSettings";
import { useThreadRouteTarget } from "~/hooks/useThreadRouteTarget";
import { slackContextRecord } from "~/lib/composerContextRecords";
import { readThreadShell } from "~/state/entities";
import { environmentThreadDetails, environmentThreadShells } from "~/state/threads";
import { buildThreadRouteParams } from "~/threadRoutes";

import {
  isAnsweringQuestion,
  latestMentionTargetThread,
  mentionComposerTarget,
  mentionRouteTargetOnEnvironment,
  slackMentionLabel,
} from "./slackMention.logic";

interface SlackMentionInput {
  readonly environmentId: EnvironmentId;
  readonly conversation: SlackConversationRef;
  readonly summary: SlackConversationSummary;
  readonly permalink: string | null;
}

export function useMentionSlackInComposer(): (input: SlackMentionInput) => void {
  const openRouteTarget = useThreadRouteTarget();
  const registry = useContext(RegistryContext);
  const sortOrder = useClientSettings((settings) => settings.sidebarThreadSortOrder);
  const addSlackContexts = useComposerDraftStore((store) => store.addSlackContexts);
  const gt = useGT();
  const navigate = useNavigate();

  return ({ environmentId, conversation, summary, permalink }) => {
    const routeTarget = mentionRouteTargetOnEnvironment(openRouteTarget, environmentId);
    const label = slackMentionLabel({
      summary,
      ref: conversation,
      copy: {
        thread: gt("thread"),
        directMessage: gt("Direct message"),
        groupMessage: gt("Group message"),
      },
    });
    const record = slackContextRecord({ ref: conversation, label, permalink });
    const refuseWhileAnswering = (
      threadRef: ReturnType<typeof scopeThreadRef>,
      shell: Pick<EnvironmentThreadShell, "hasPendingUserInput"> | null,
    ) => {
      if (
        !isAnsweringQuestion(
          appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(threadRef))?.projection ??
            null,
          shell,
        )
      ) {
        return false;
      }
      toastManager.add({
        type: "warning",
        title: gt("Answer the agent's question before mentioning a Slack conversation"),
      });
      return true;
    };
    if (routeTarget !== null) {
      if (
        routeTarget.kind === "server" &&
        refuseWhileAnswering(routeTarget.threadRef, readThreadShell(routeTarget.threadRef))
      ) {
        return;
      }
      addSlackContexts(
        mentionComposerTarget(
          routeTarget,
          routeTarget.kind === "server" ? activeQueuedRunEditDraftId(routeTarget.threadRef) : null,
        ),
        [record],
      );
      return;
    }

    const thread = latestMentionTargetThread(
      registry.get(environmentThreadShells.visibleThreadShellsAtom),
      environmentId,
      sortOrder,
      new Date().toISOString(),
    );
    if (thread === null) {
      toastManager.add({
        type: "warning",
        title: gt("Start a thread on this machine to mention this conversation"),
      });
      return;
    }

    const target = scopeThreadRef(thread.environmentId, thread.id);
    if (refuseWhileAnswering(target, thread)) return;
    addSlackContexts(
      mentionComposerTarget(
        { kind: "server", threadRef: target },
        activeQueuedRunEditDraftId(target),
      ),
      [record],
    );
    const toastId = toastManager.add({
      id: `slack-mention:${target.environmentId}:${target.threadId}`,
      type: "success",
      title: gt("Added to composer in {thread}", { thread: thread.title }),
      data: { actionVariant: "outline" },
      actionProps: {
        children: gt("Open thread"),
        onClick: () => {
          toastManager.close(toastId);
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(target),
          });
        },
      },
    });
  };
}
