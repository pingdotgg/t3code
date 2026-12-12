import {
  decisionWaitsOnPerson,
  type DispatchRunProgressCardData,
  type PluginCard,
  type PluginCheckState,
} from "@t3tools/contracts";
import { msg, plural, part } from "gt-react";

import { m, type MessageResolver } from "~/i18n/messages";
import {
  hasPlanFooter,
  isDraftPlan,
  outcomeLabel,
  outcomeTone,
  phaseStatus,
  planSummary,
  runSummary,
  tierLabel,
  type CardTone,
} from "../cards/dispatchCards.logic";
import { isPageOpenedCard, pipelineLabel, pushSummary } from "../cards/iter8GittyCards.logic";
import { progressMeta, verdictPresentation } from "../cards/livecheckCards.logic";
import { decisionLine } from "../decision/decisionPanel.logic";

export type CardPresence = "needs-you" | "failed" | "background";

function startedMs(data: Pick<DispatchRunProgressCardData, "startedAt">): number {
  const ms = Date.parse(data.startedAt);
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
}

function passedLater(run: DispatchRunProgressCardData, cards: ReadonlyArray<PluginCard>): boolean {
  return cards.some(
    (other) =>
      other.kind === "dispatch.runProgress" &&
      other.data.outcome === "passed" &&
      other.data.initiative === run.initiative &&
      other.data.part === run.part &&
      other.data.wave >= run.wave &&
      startedMs(other.data) > startedMs(run),
  );
}

/** `cards` is the chat's whole snapshot, so a failed run a later run of its part passed reads settled. */
export function cardPresence(card: PluginCard, cards: ReadonlyArray<PluginCard>): CardPresence {
  switch (card.kind) {
    case "dispatch.decision":
      return card.data.state === "open" && decisionWaitsOnPerson(card.data)
        ? "needs-you"
        : "background";
    case "dispatch.plan":
      return hasPlanFooter(card) ? "needs-you" : "background";
    case "gitty.conflict":
      return card.data.resolutions.length > 0 ? "needs-you" : "background";
    case "jarvis.proposal":
      return "needs-you";
    case "reviewdesk.queue":
      if (card.data.status === "failed") return "failed";
      return card.data.rows.length > 0 ? "needs-you" : "background";
    case "dispatch.runProgress":
      return card.data.outcome !== "running" &&
        card.data.outcome !== "passed" &&
        !passedLater(card.data, cards)
        ? "failed"
        : "background";
    case "dispatch.verify":
      return card.data.checks.some((check) => check.state === "fail") ? "failed" : "background";
    case "livecheck.result":
      return card.data.verdict === "pass" ? "background" : "failed";
    case "gitty.push":
      return card.data.batches.some((batch) => batch.state === "failed") ||
        card.data.mergeRequest?.pipeline === "failed"
        ? "failed"
        : "background";
    case "livecheck.progress":
    case "iter8.round":
      return "background";
  }
}

/**
 * Decisions are always a line: the drawer is where they are answered. A page-opened card never is,
 * because it opens the review when it mounts and a collapsed row does not mount it.
 */
export function cardRendersAsLine(card: PluginCard, presence: CardPresence): boolean {
  if (isPageOpenedCard(card)) return false;
  return card.kind === "dispatch.decision" || presence === "background";
}

interface CardOutcome {
  readonly label: string;
  readonly tone: CardTone;
}

interface CardSummary {
  readonly label: string;
  readonly outcome: CardOutcome | null;
}

function verifyOutcome(
  checks: ReadonlyArray<{ readonly state: PluginCheckState }>,
  resolve: MessageResolver,
): CardOutcome | null {
  if (checks.length === 0) return null;
  const states = new Set(checks.map((check) => check.state));
  if (states.has("fail"))
    return {
      label: resolve(msg({ context: "status of a check, phase or run" })`Failed`),
      tone: "destructive",
    };
  if (states.has("running") || states.has("pending")) {
    return {
      label: resolve(msg({ context: "status of a check, phase or run" })`Running`),
      tone: "muted",
    };
  }
  if (states.has("stale"))
    return {
      label: resolve(msg({ context: "status of a check, phase or run" })`Stale`),
      tone: "warning",
    };
  return {
    label: resolve(msg({ context: "status of a check, phase or run" })`Passed`),
    tone: "success",
  };
}

/** `formatTime` renders a clock time such as "11:52" for decision deadlines. */
export function cardSummary(
  card: PluginCard,
  formatTime: (iso: string) => string,
  resolve: MessageResolver = m,
): CardSummary {
  switch (card.kind) {
    case "dispatch.decision":
      return {
        label: decisionLine(card.data, formatTime, resolve),
        outcome:
          card.data.state === "open" && decisionWaitsOnPerson(card.data)
            ? {
                label: resolve(msg({ context: "status of a check, phase or run" })`Waiting`),
                tone: "warning",
              }
            : null,
      };
    case "dispatch.plan": {
      const status = phaseStatus(card.data.status, resolve);
      return {
        label: `${resolve(msg({ context: "noun, an agent's work plan" })`Plan`)} · ${card.data.task} · ${planSummary(card.data, resolve)}`,
        outcome: isDraftPlan(card.data)
          ? null
          : { label: tierLabel(status.label), tone: status.tone },
      };
    }
    case "dispatch.runProgress":
      return {
        label: [
          resolve(msg({ context: "noun, one agent run of a plan part" })`Run`),
          card.data.part,
          resolve(msg`wave ${{ wave: card.data.wave }}`),
          runSummary(card.data, resolve),
        ].join(" · "),
        outcome: {
          label: outcomeLabel(card.data.outcome, resolve),
          tone: outcomeTone(card.data.outcome),
        },
      };
    case "dispatch.verify":
      return {
        label: [
          resolve(msg({ context: "noun, a verification run" })`Verify`),
          card.data.task,
          resolve(
            msg`${plural({ count: card.data.checks.length }, { one: part`${{ count: card.data.checks.length }} check`, other: part`${{ count: card.data.checks.length }} checks` })}`,
          ),
        ].join(" · "),
        outcome: verifyOutcome(card.data.checks, resolve),
      };
    case "livecheck.result": {
      const verdict = verdictPresentation(card.data.verdict, resolve);
      return {
        label: `${resolve(msg("Live check"))} · ${card.data.target}`,
        outcome: { label: verdict.label, tone: verdict.tone },
      };
    }
    case "livecheck.progress": {
      const meta = progressMeta(card.data, resolve);
      const checking = resolve(msg`Checking ${{ target: card.data.target }}`);
      return {
        label: meta === null ? checking : `${checking} · ${meta}`,
        outcome: {
          label: resolve(msg({ context: "status of a check, phase or run" })`Running`),
          tone: "muted",
        },
      };
    }
    case "iter8.round":
      return {
        label: `${resolve(msg`Round ${{ round: card.data.round }}`)} · ${
          card.data.notes.length === 0
            ? resolve(msg("No notes yet"))
            : resolve(
                msg`${plural({ count: card.data.notes.length }, { one: part`${{ count: card.data.notes.length }} note`, other: part`${{ count: card.data.notes.length }} notes` })}`,
              )
        }`,
        outcome: null,
      };
    case "gitty.push": {
      const summary = pushSummary(card.data, resolve);
      const pipeline = card.data.mergeRequest?.pipeline ?? "none";
      const failedBatch = card.data.batches.some((batch) => batch.state === "failed");
      const pipelineText = pipelineLabel(pipeline, resolve);
      return {
        label: `${summary.verb} ${card.data.branch} · ${summary.label}`,
        outcome: failedBatch
          ? {
              label: resolve(msg({ context: "status of a check, phase or run" })`Failed`),
              tone: "destructive",
            }
          : pipelineText === null
            ? null
            : {
                label: pipelineText,
                tone:
                  pipeline === "failed"
                    ? "destructive"
                    : pipeline === "passed"
                      ? "success"
                      : "muted",
              },
      };
    }
    case "gitty.conflict":
      return { label: `${resolve(msg("Merge conflict"))} · ${card.data.file}`, outcome: null };
    case "jarvis.proposal":
      return { label: card.data.card.title, outcome: null };
    case "reviewdesk.queue":
      if (card.data.status === "failed") {
        return { label: resolve(msg("Could not read reviewdesk")), outcome: null };
      }
      return {
        label:
          card.data.total > 0
            ? `${resolve(msg("Your turn"))} · ${card.data.total}`
            : resolve(msg("Nothing waiting on you")),
        outcome: null,
      };
  }
}
