import { RegistryContext } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentId,
  SlackConversationRef,
  SlackConversationSummary,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useContext } from "react";

import { activeQueuedRunEditDraftId } from "~/components/chat/useQueuedRunEdit";
import { toastManager } from "~/components/ui/toast";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useClientSettings } from "~/hooks/useSettings";
import { useThreadRouteTarget } from "~/hooks/useThreadRouteTarget";
import { slackContextRecord } from "~/lib/composerContextRecords";
import { environmentThreadShells } from "~/state/threads";
import { buildThreadRouteParams } from "~/threadRoutes";

import {
  latestMentionTargetThread,
  mentionComposerTarget,
  slackMentionLabel,
} from "./slackMention.logic";

interface SlackMentionInput {
  readonly environmentId: EnvironmentId;
  readonly conversation: SlackConversationRef;
  readonly summary: SlackConversationSummary;
  readonly permalink: string | null;
}

export function useMentionSlackInComposer(): (input: SlackMentionInput) => void {
  const routeTarget = useThreadRouteTarget();
  const registry = useContext(RegistryContext);
  const sortOrder = useClientSettings((settings) => settings.sidebarThreadSortOrder);
  const addSlackContexts = useComposerDraftStore((store) => store.addSlackContexts);
  const gt = useGT();
  const navigate = useNavigate();

  return ({ environmentId, conversation, summary, permalink }) => {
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
    if (routeTarget !== null) {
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
    addSlackContexts(target, [record]);
    const toastId = toastManager.add({
      type: "success",
      title: gt("Added to composer in {thread}", { thread: thread.title }),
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
