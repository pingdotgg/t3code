import type { RelayAgentActivityAggregateState } from "@t3tools/contracts/relay";
import { msg, part, plural } from "gt-i18n";

import { m, type MessageResolver } from "../i18n/messages.ts";

export const AGENT_ACTIVITY_WIDGET_STALE_AFTER_MS = 10 * 60_000;

export type AgentActivityPhase =
  | "starting"
  | "running"
  | "waiting_for_approval"
  | "waiting_for_input"
  | "completed"
  | "failed"
  | "stale";

export interface AgentActivityRowProps {
  readonly environmentId: string;
  readonly threadId: string;
  readonly projectTitle: string;
  readonly threadTitle: string;
  readonly modelTitle: string;
  readonly phase: AgentActivityPhase;
  readonly status: string;
  readonly updatedAt: string;
  readonly deepLink: string;
}

export interface AgentActivityText {
  readonly outOfDate: string;
  readonly failed: string;
  readonly done: string;
  readonly workFailed: string;
  readonly workCompleted: string;
  readonly statusOutOfDate: string;
  readonly approval: string;
  readonly input: string;
  readonly noActiveAgents: string;
  readonly activeAgents: Readonly<Record<string, string>>;
  readonly active: Readonly<Record<string, string>>;
  readonly needAttention: Readonly<Record<string, string>>;
  readonly needYou: Readonly<Record<string, string>>;
}

export interface AgentActivityProps {
  readonly text?: AgentActivityText;
  readonly title: string;
  readonly subtitle: string;
  readonly activeCount: number;
  readonly updatedAt: string;
  readonly activities: ReadonlyArray<AgentActivityRowProps>;
}

export type AgentActivityWidgetSource =
  | { readonly kind: "signed-out" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "loading" }
  | { readonly kind: "snapshot"; readonly aggregate: RelayAgentActivityAggregateState | null };

function countTable(maxCount: number, format: (count: number) => string) {
  return Object.fromEntries(
    Array.from({ length: maxCount }, (_, index) => [String(index + 1), format(index + 1)]),
  );
}

/** Translated widget and Live Activity copy, with count tables up to `maxCount`. */
export function agentActivityText(
  maxCount: number,
  resolve: MessageResolver = m,
): AgentActivityText {
  return {
    outOfDate: resolve(msg("Out of date")),
    failed: resolve(msg({ context: "agent work status" })`Failed`),
    done: resolve(msg({ context: "agent work status" })`Done`),
    workFailed: resolve(msg("Agent work failed")),
    workCompleted: resolve(msg("Agent work completed")),
    statusOutOfDate: resolve(msg("Agent status out of date")),
    approval: resolve(msg({ context: "agent waits for an approval" })`Approval`),
    input: resolve(msg({ context: "agent waits for user input" })`Input`),
    noActiveAgents: resolve(msg("No active agents")),
    activeAgents: countTable(maxCount, (count) =>
      resolve(
        msg`${plural(
          { count },
          {
            one: part`${{ count }} active agent`,
            other: part`${{ count }} active agents`,
          },
        )}`,
      ),
    ),
    active: countTable(maxCount, (count) =>
      resolve(
        msg({ context: "number of agents working" })`${plural(
          { count },
          {
            one: part`${{ count }} active`,
            other: part`${{ count }} active`,
          },
        )}`,
      ),
    ),
    needAttention: countTable(maxCount, (count) =>
      resolve(
        msg`${plural(
          { count },
          {
            one: part`${{ count }} needs attention`,
            other: part`${{ count }} need attention`,
          },
        )}`,
      ),
    ),
    needYou: countTable(maxCount, (count) =>
      resolve(
        msg`${plural(
          { count },
          {
            one: part`${{ count }} needs you`,
            other: part`${{ count }} need you`,
          },
        )}`,
      ),
    ),
  };
}

/** The relay's snapshot statuses are English; the widget shows the app's language instead. */
function agentActivityStatus(phase: AgentActivityPhase, resolve: MessageResolver): string {
  switch (phase) {
    case "starting":
      return resolve(msg({ context: "agent status" })`Connecting`);
    case "running":
      return resolve(msg({ context: "agent status" })`Working`);
    case "waiting_for_approval":
      return resolve(msg({ context: "agent waits for an approval" })`Approval`);
    case "waiting_for_input":
      return resolve(msg({ context: "agent waits for user input" })`Input`);
    case "completed":
      return resolve(msg({ context: "agent work status" })`Done`);
    case "failed":
      return resolve(msg({ context: "agent work status" })`Failed`);
    case "stale":
      return resolve(msg({ context: "agent status" })`Waiting`);
  }
}

/** Card and widget props for a relay snapshot, in the app's language. */
export function agentActivityProps(
  aggregate: RelayAgentActivityAggregateState,
  resolve: MessageResolver = m,
): AgentActivityProps {
  return {
    text: agentActivityText(Math.max(aggregate.activeCount, aggregate.activities.length), resolve),
    title: aggregate.title,
    subtitle:
      aggregate.activeCount > 0
        ? resolve(msg("Agent work in progress"))
        : aggregate.activities[0]?.phase === "failed"
          ? resolve(msg("Agent work failed"))
          : resolve(msg("Agent work completed")),
    activeCount: aggregate.activeCount,
    updatedAt: aggregate.updatedAt,
    activities: aggregate.activities.map((row) => ({
      ...row,
      status: agentActivityStatus(row.phase, resolve),
    })),
  };
}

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
