import type { PluginInitiativeOutcome, PluginRun } from "@t3tools/contracts";
import { msg, part, plural } from "gt-react";

import { m, type MessageResolver } from "~/i18n/messages";

import { agentModelFamily, groupByModel, type AgentModelCatalog } from "../agentModels.logic";
import type { BoardLaneCard } from "./boardList.logic";

export type BoardCardStatus =
  | { kind: "offline" }
  | { kind: "closed"; outcome: PluginInitiativeOutcome; atMs: number }
  | { kind: "decision" }
  | { kind: "input" }
  | { kind: "ceiling" }
  | { kind: "failed" }
  | { kind: "stuck" }
  | { kind: "working"; sinceMs: number | null }
  | { kind: "idle"; sinceMs: number }
  | { kind: "age"; sinceMs: number | null };

const DAY_MS = 24 * 60 * 60 * 1000;

function finiteTime(ms: number | null): number | null {
  return ms !== null && Number.isFinite(ms) ? ms : null;
}

function openRun(run: PluginRun | null): PluginRun | null {
  return run?.state === "closed" ? null : run;
}

function ceilingSpend(run: PluginRun | null): { usd: number; ceilingUsd: number } | null {
  if (run === null) return null;
  const { usd, ceilingUsd } = run.spend;
  return usd === null || ceilingUsd === null ? null : { usd, ceilingUsd };
}

export function boardCardStatus(
  card: BoardLaneCard,
  nowMs: number,
  idleAfterDays: number,
): BoardCardStatus {
  if (!card.online) return { kind: "offline" };
  const activityAt = finiteTime(card.activityAt);
  if (card.lane === "done") {
    const closedAt = finiteTime(card.closedAt);
    return closedAt !== null && card.outcome !== null
      ? { kind: "closed", outcome: card.outcome, atMs: closedAt }
      : { kind: "age", sinceMs: activityAt };
  }
  if (card.waitingDecisions > 0) return { kind: "decision" };

  const run = openRun(card.run);
  if (run !== null && run.needsPersonCount > 0) return { kind: "input" };
  const spend = ceilingSpend(run);
  if (spend !== null && spend.usd >= spend.ceilingUsd) return { kind: "ceiling" };
  if (run?.state === "degraded") return { kind: "failed" };
  if (
    run !== null &&
    ((card.partsFailing ?? 0) > 0 || run.flags.some(({ kind }) => kind === "status-stale"))
  ) {
    return { kind: "stuck" };
  }
  if (run?.state === "running" || run?.state === "maintenance") {
    return {
      kind: "working",
      sinceMs: run.stateAt === null ? null : finiteTime(Date.parse(run.stateAt)),
    };
  }
  if (
    (card.lane === "now" || card.lane === "next") &&
    activityAt !== null &&
    Number.isFinite(nowMs) &&
    Number.isFinite(idleAfterDays) &&
    idleAfterDays >= 0 &&
    nowMs - activityAt > idleAfterDays * DAY_MS
  ) {
    return { kind: "idle", sinceMs: activityAt };
  }
  return { kind: "age", sinceMs: activityAt };
}

export function boardCardWaitsOnYou(status: BoardCardStatus): boolean {
  return status.kind === "decision" || status.kind === "input" || status.kind === "ceiling";
}

export type BoardCardSpend =
  | { kind: "none" }
  | { kind: "total"; usd: number; estimated: boolean }
  | { kind: "of"; usd: number; ceilingUsd: number; near: boolean; estimated: boolean }
  | { kind: "ceiling-reached"; ceilingUsd: number };

export function boardCardSpend(card: BoardLaneCard): BoardCardSpend {
  const run = card.run?.spend;
  const capped = card.lane === "done" ? null : ceilingSpend(openRun(card.run));
  if (capped !== null) {
    const { usd, ceilingUsd } = capped;
    return usd >= ceilingUsd
      ? { kind: "ceiling-reached", ceilingUsd }
      : {
          kind: "of",
          usd,
          ceilingUsd,
          near: usd >= ceilingUsd * 0.9,
          estimated: run?.state !== "exact",
        };
  }
  if (run?.usd != null) return { kind: "total", usd: run.usd, estimated: run.state !== "exact" };
  return card.initiativeSpendUsd === null
    ? { kind: "none" }
    : {
        kind: "total",
        usd: card.initiativeSpendUsd,
        estimated: card.initiativeSpendState !== "exact",
      };
}

export function boardCardAgentsLine(
  card: Pick<BoardLaneCard, "agentsRunning">,
  catalog: AgentModelCatalog,
  resolve: MessageResolver = m,
): string | null {
  const { agentsRunning } = card;
  if (agentsRunning.length === 0) return null;
  const count = resolve(
    msg`${plural({ count: agentsRunning.length }, { one: part`${{ count: agentsRunning.length }} agent`, other: part`${{ count: agentsRunning.length }} agents` })}`,
  );
  const families = groupByModel(agentsRunning)
    .map(({ ref, items }) => {
      const family = agentModelFamily(ref, catalog, resolve);
      return items.length > 1 ? `${family} ×${items.length}` : family;
    })
    .join(", ");
  return `${count} · ${families}`;
}
