import {
  decisionWaitsOnPerson,
  PluginCardError,
  type DispatchDecisionCard,
  type DispatchDecisionCardData,
  type PluginThreadCards,
  type ThreadId,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { msg } from "gt-react";

import { m, type MessageResolver } from "~/i18n/messages";

const NO_DECISIONS: ReadonlyArray<DispatchDecisionCard> = [];

export function openDecisionsForThread(
  snapshot: PluginThreadCards | null,
  threadId: ThreadId,
): ReadonlyArray<DispatchDecisionCard> {
  if (snapshot === null) return NO_DECISIONS;
  const open = snapshot.cards.filter(
    (card): card is DispatchDecisionCard =>
      card.kind === "dispatch.decision" && card.data.state === "open" && card.threadId === threadId,
  );
  return open.length === 0 ? NO_DECISIONS : open;
}

/** This client's own answer request, kept apart from the progress the server reports on the card. */
export type DecisionAnswerAttempt =
  | { readonly status: "sending"; readonly optionKey: string }
  | {
      readonly status: "sent";
      readonly optionKey: string;
      readonly cardAtSend: DispatchDecisionCard;
      readonly reusedRetryDeadline: number | null;
    }
  | { readonly status: "reported"; readonly optionKey: string }
  | {
      readonly status: "failed";
      readonly optionKey: string;
      readonly message: string;
      readonly cardAtSend: DispatchDecisionCard;
    };

export type DecisionAnswerView =
  | { readonly status: "idle" }
  | { readonly status: "posting" | "recording"; readonly optionKey: string }
  | { readonly status: "failed"; readonly optionKey: string; readonly message: string };

export function decisionAnswerView(
  card: DispatchDecisionCard,
  attempt: DecisionAnswerAttempt | null,
  reusedRetryDeadlinePassed = false,
  resolve: MessageResolver = m,
): DecisionAnswerView {
  if (card.data.state !== "open") return { status: "idle" };
  const progress = card.data.answer;
  if (progress !== null && progress.status !== "failed") {
    return { status: progress.status, optionKey: progress.optionKey };
  }
  if (attempt?.status === "sending") return { status: "posting", optionKey: attempt.optionKey };
  if (attempt?.status === "failed" && Equal.equals(card, attempt.cardAtSend)) {
    return { status: "failed", optionKey: attempt.optionKey, message: attempt.message };
  }
  if (
    attempt?.status === "sent" &&
    Equal.equals(card, attempt.cardAtSend) &&
    !(progress?.status === "failed" && reusedRetryDeadlinePassed)
  ) {
    return { status: "recording", optionKey: attempt.optionKey };
  }
  if (progress?.status === "failed") {
    return {
      status: "failed",
      optionKey: progress.optionKey,
      message:
        progress.reason === null
          ? resolve(msg("Couldn't record your answer."))
          : new PluginCardError({ reason: progress.reason }).message,
    };
  }
  if (attempt?.status === "sent" || attempt?.status === "reported") {
    return {
      status: "failed",
      optionKey: attempt.optionKey,
      message: resolve(msg("The server is no longer recording this answer.")),
    };
  }
  return attempt?.status === "failed"
    ? { status: "failed", optionKey: attempt.optionKey, message: attempt.message }
    : { status: "idle" };
}

const SHELL_SAFE = /^[\w@%+=:,./-]+$/;
const shellQuote = (value: string) =>
  SHELL_SAFE.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;

export function decisionAnswerCommand(data: DispatchDecisionCardData, optionKey: string): string {
  return `dp decision answer ${shellQuote(data.decisionId)} ${shellQuote(optionKey)} --dir ${shellQuote(data.dir)} --actor person`;
}

export function decisionContextLabel(
  data: DispatchDecisionCardData,
  resolve: MessageResolver = m,
): string {
  return data.initiative === null
    ? resolve(msg("wave {wave}", { wave: data.wave }))
    : resolve(msg("{initiative} · wave {wave}", { initiative: data.initiative, wave: data.wave }));
}

function optionLabel(data: DispatchDecisionCardData, key: string): string {
  return data.options.find((option) => option.key === key)?.label ?? key;
}

export type DecisionCourse =
  | {
      readonly type: "default";
      readonly optionLabel: string;
      readonly at: string;
      readonly protectedStop: boolean;
    }
  | { readonly type: "overdue"; readonly optionLabel: string }
  | { readonly type: "recommended"; readonly optionLabel: string }
  | { readonly type: "choose" };

// `dp decision wait` applies the default at applyAfter; a minute's grace covers its polling.
const OVERDUE_GRACE_MS = 60_000;

/** `nowMinute` is a UTC `YYYY-MM-DDTHH:mm`, as `useNowMinute` returns. */
export function decisionCourse(data: DispatchDecisionCardData, nowMinute: string): DecisionCourse {
  if (data.needsPerson || data.defaultKey === null || data.applyAfter === null) {
    const recommended = data.options.find((option) => option.recommended);
    return recommended === undefined
      ? { type: "choose" }
      : { type: "recommended", optionLabel: recommended.label };
  }
  const label = optionLabel(data, data.defaultKey);
  const dueMs = Date.parse(data.applyAfter);
  if (Date.parse(`${nowMinute}Z`) >= dueMs + OVERDUE_GRACE_MS) {
    return { type: "overdue", optionLabel: label };
  }
  return {
    type: "default",
    optionLabel: label,
    at: data.applyAfter,
    protectedStop: data.protection !== null,
  };
}

function isoMs(iso: string | null): number {
  const ms = iso === null ? Number.NaN : Date.parse(iso);
  return Number.isNaN(ms) ? Number.POSITIVE_INFINITY : ms;
}

const compareNumbers = (a: number, b: number) => (a < b ? -1 : a > b ? 1 : 0);

export type DrawerDecisionFields = Pick<
  DispatchDecisionCardData,
  "needsPerson" | "protection" | "defaultKey" | "applyAfter" | "raisedAt"
>;

/** Drawer order: waiting on the person first, then the soonest default, then the oldest. */
export function compareDrawerDecisions(a: DrawerDecisionFields, b: DrawerDecisionFields): number {
  return (
    compareNumbers(Number(!decisionWaitsOnPerson(a)), Number(!decisionWaitsOnPerson(b))) ||
    compareNumbers(isoMs(a.applyAfter), isoMs(b.applyAfter)) ||
    // Parsed, not compared as text: dp writes nanosecond fractions, so text order misplaces whole seconds.
    compareNumbers(isoMs(a.raisedAt), isoMs(b.raisedAt))
  );
}

export const DECISION_LABEL = msg("Decision", { $context: "noun, a choice an agent asks for" });

/** The decision's one timeline line; `formatTime` renders a clock time such as "11:52". */
export function decisionLine(
  data: DispatchDecisionCardData,
  formatTime: (iso: string) => string,
  resolve: MessageResolver = m,
): string {
  const prefix = `${resolve(DECISION_LABEL)} · ${decisionContextLabel(data, resolve)}`;
  const time = data.applyAfter === null ? null : formatTime(data.applyAfter);
  switch (data.state) {
    case "open": {
      if (data.protection !== null && !data.needsPerson) {
        const holding =
          time === null
            ? resolve(msg("Holding off unless you approve"))
            : resolve(msg("Holding off at {time} unless you approve", { time }));
        return `${prefix} · ${holding}`;
      }
      if (data.defaultKey === null || decisionWaitsOnPerson(data)) return prefix;
      const option = optionLabel(data, data.defaultKey);
      const planned = time === null ? option : resolve(msg("{option} at {time}", { option, time }));
      return `${prefix} · ${planned}`;
    }
    case "answered":
    case "defaulted": {
      const outcome = decisionOutcome(data, resolve);
      const who = outcome?.who ?? null;
      const chosen =
        data.choice === null
          ? (outcome?.headline ?? resolve(msg("Answered", { $context: "a decision's outcome" })))
          : optionLabel(data, data.choice);
      return who === null ? `${prefix} · ${chosen}` : `${prefix} · ${chosen} · ${who}`;
    }
    case "superseded":
      return `${prefix} · ${resolve(msg("Superseded", { $context: "a decision's outcome" }))}`;
  }
}

const DEFAULT_CHOOSER = msg("Default", { $context: "who chose: the decision's default option" });

const CHOOSER_LABELS: Record<string, string> = {
  person: msg("You", { $context: "who chose: the person using the app" }),
  agent: msg("Agent", { $context: "who chose: the coding agent" }),
  jarvis: "Jarvis",
  default: DEFAULT_CHOOSER,
};

export function decisionOutcome(
  data: DispatchDecisionCardData,
  resolve: MessageResolver = m,
): {
  readonly headline: string;
  readonly who: string | null;
  readonly at: string | null;
} | null {
  const optionLabel =
    data.choice === null
      ? null
      : (data.options.find((option) => option.key === data.choice)?.label ?? data.choice);
  const chooser = data.chosenBy === null ? undefined : CHOOSER_LABELS[data.chosenBy];
  const who = chooser === undefined ? data.chosenBy : resolve(chooser);
  switch (data.state) {
    case "open":
      return null;
    case "answered":
      return {
        headline: optionLabel ?? resolve(msg("Answered", { $context: "a decision's outcome" })),
        who,
        at: data.resolvedAt,
      };
    case "defaulted":
      return {
        headline:
          optionLabel === null
            ? resolve(msg("Defaulted", { $context: "a decision's outcome" }))
            : resolve(msg("Defaulted to {option}", { option: optionLabel })),
        who: who ?? resolve(DEFAULT_CHOOSER),
        at: data.resolvedAt,
      };
    case "superseded":
      return {
        headline:
          data.chosenBy === null
            ? resolve(msg("Superseded", { $context: "a decision's outcome" }))
            : resolve(msg("Superseded by {chooser}", { chooser: data.chosenBy })),
        who: null,
        at: data.resolvedAt,
      };
  }
}
