import type { PullRequestAgentTask } from "@t3tools/client-runtime/pull-request-agent-tasks";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type { MenuAction } from "@react-native-menu/menu";
import type { PullRequestDetail, PullRequestLinkedThreadsResult } from "@t3tools/contracts";
import { mSource, msg, select } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";
import { changeRequestTermKind } from "../../lib/changeRequestTerm";

export function pullRequestAgentThread(
  threads: PullRequestLinkedThreadsResult["threads"],
  threadId?: string,
) {
  if (threadId) return threads.find((thread) => thread.id === threadId);
  return threads.length === 1 && !threads[0]?.settled && !threads[0]?.archivedAt
    ? threads[0]
    : undefined;
}

export function pullRequestAgentThreadActions(
  threads: PullRequestLinkedThreadsResult["threads"],
  task: PullRequestAgentTask,
  canAsk: boolean,
  resolve: MessageResolver = mSource,
): MenuAction[] {
  const active: MenuAction[] = [];
  const settled: MenuAction[] = [];
  for (const thread of threads) {
    const action = {
      id: `${task}:${thread.id}`,
      title: thread.title,
      subtitle: thread.archivedAt
        ? resolve(msg`Archived thread`)
        : thread.settled
          ? resolve(msg`Settled thread`)
          : resolve(msg`Continue thread`),
      image: "bubble.left.and.bubble.right",
      attributes: { disabled: task !== "ask" && Boolean(thread.archivedAt) },
    };
    (thread.settled ? settled : active).push(action);
  }
  return [
    ...(canAsk
      ? [{ id: `${task}:new`, title: resolve(msg`Start a new thread`), image: "plus" }]
      : []),
    ...active,
    ...(settled.length
      ? [{ id: `${task}:settled`, title: resolve(msg`Settled threads`), subactions: settled }]
      : []),
  ];
}

export function pullRequestAgentActions(
  pr: PullRequestDetail,
  canWatch: boolean,
  resolve: MessageResolver = mSource,
) {
  const term = changeRequestTermKind(sourceControlClients.get(pr.provider).changeRequest);
  return [
    {
      task: "ask",
      title: resolve(msg`Ask a question`),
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
      title: resolve(msg`Address feedback`),
      icon: "wrench.and.screwdriver",
      disabled: pr.state !== "open",
    },
    {
      task: "conflicts",
      title: resolve(msg`Resolve conflicts`),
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
