import type { PullRequestDetail } from "@t3tools/contracts";
import { View } from "react-nitro-renderer";

import { usePullRequestAgent } from "./pullRequestAgent.ts";
import type { PullRequestParams } from "./pullRequestDiff.ts";
import { CardGroup, CardRow, SectionHeading } from "./PullRequestUI.tsx";

/**
 * apps/mobile's PullRequestControls agent tools, as an overview card: work on the pull request in
 * a thread, run a helper, or open a thread already linked to it.
 */
export function PullRequestAgentCard(props: {
  readonly params: PullRequestParams;
  readonly pr: PullRequestDetail;
}) {
  const agent = usePullRequestAgent(props.params, props.pr);
  if (!agent.canAsk && agent.threads.length === 0) return null;
  const helpers = agent.actions.filter((action) => action.task !== "ask" && !action.disabled);
  return (
    <View layout={{ gap: 12, paddingLeft: 16, paddingRight: 16, paddingBottom: 20 }}>
      <SectionHeading title="Agent" />
      {agent.canAsk ? (
        <CardGroup>
          <CardRow
            key="ask"
            title={agent.threads.length > 0 ? "Continue thread" : "Work on this in a thread"}
            icon="bubble.left.and.text.bubble.right"
            {...(agent.disabled ? { detail: "Loading linked threads…" } : {})}
            onPress={() => void agent.choose("ask")}
          />
          {helpers.map((action) => (
            <CardRow
              key={action.task}
              title={action.title}
              icon={action.icon}
              onPress={() => void agent.choose(action.task)}
            />
          ))}
        </CardGroup>
      ) : null}
      {agent.threads.length > 0 ? (
        <CardGroup>
          {agent.threads.map((thread) => (
            <CardRow
              key={thread.id}
              title={thread.title || "Untitled thread"}
              icon="bubble.left.and.bubble.right"
              detail={
                thread.archivedAt
                  ? "Archived thread"
                  : thread.settled
                    ? "Settled thread"
                    : "Linked thread"
              }
              onPress={() => agent.openThread(thread)}
            />
          ))}
        </CardGroup>
      ) : null}
    </View>
  );
}
