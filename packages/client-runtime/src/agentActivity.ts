import type {
  RelayAgentActivityAggregateState,
  RelayAgentActivityText,
} from "@t3tools/contracts/relay";
import { msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";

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

export interface AgentActivityProps {
  /**
   * Copy for the widget extension, which runs without the app's catalogs. Relay pushes replace the
   * props, so the relay sends its own translation. Pushes from older relays have none: English.
   */
  readonly text?: RelayAgentActivityText;
  readonly title: string;
  readonly subtitle: string;
  readonly activeCount: number;
  readonly updatedAt: string;
  readonly activities: ReadonlyArray<AgentActivityRowProps>;
}

function countTable(maxCount: number, format: (count: number) => string) {
  return Object.fromEntries(
    Array.from({ length: maxCount }, (_, index) => [String(index + 1), format(index + 1)]),
  );
}

/** Translated widget and Live Activity copy, with count tables for counts up to `maxCount`. */
export function agentActivityText(maxCount: number, resolve: M): RelayAgentActivityText {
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
function agentActivityStatus(phase: AgentActivityPhase, resolve: M): string {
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
  resolve: M,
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
