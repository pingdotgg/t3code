import {
  agentActivityProps,
  agentActivityText,
  type AgentActivityProps,
} from "@t3tools/client-runtime/agent-activity";
import type { RelayAgentActivityAggregateState } from "@t3tools/contracts/relay";
import { msg } from "gt-i18n";

import { m, type MessageResolver } from "../i18n/messages.ts";

export const AGENT_ACTIVITY_WIDGET_STALE_AFTER_MS = 10 * 60_000;

export type AgentActivityWidgetSource =
  | { readonly kind: "signed-out" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "loading" }
  | { readonly kind: "snapshot"; readonly aggregate: RelayAgentActivityAggregateState | null };

export function buildAgentActivityWidgetPayload(
  source: AgentActivityWidgetSource,
  now: number,
  resolve: MessageResolver = m,
): { readonly props: AgentActivityProps; readonly expiries: number[] } {
  const updatedAt = new Date(now).toISOString();
  if (source.kind !== "snapshot" || !source.aggregate) {
    return {
      props: {
        text: agentActivityText(0, resolve),
        title: "T3 Code",
        subtitle:
          source.kind === "signed-out"
            ? resolve(msg`Sign in to ${{ product: "T3 Connect" }} to see agents`)
            : source.kind === "unavailable"
              ? resolve(msg`Couldn't reach ${{ product: "T3 Connect" }}`)
              : source.kind === "loading"
                ? resolve(msg("Loading agents…"))
                : resolve(msg("No active agents")),
        activeCount: 0,
        updatedAt,
        activities: [],
      },
      expiries: [],
    };
  }

  const props = agentActivityProps(source.aggregate, resolve);
  const hasInFlight = props.activities.some(
    (row) => row.phase !== "completed" && row.phase !== "failed",
  );
  return {
    props,
    expiries: hasInFlight ? [now + AGENT_ACTIVITY_WIDGET_STALE_AFTER_MS] : [],
  };
}
