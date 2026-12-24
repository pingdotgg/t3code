import type { DecisionItem, DecisionKind, DecisionStatus } from "@t3tools/contracts/decisionQueue";
import { msg, type Msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";
import { m } from "~/t4/messages";

export type DecisionGroupBy = "company" | "kind" | "agent";

export const ALL_FILTER_VALUE = "__all__";
export const PERSONAL_COMPANY_KEY = "__personal__";

export const DECISION_KIND_LABELS: Record<DecisionKind, string | Msg> = {
  "agent-reply-review": msg("Agent reply review"),
  "website-action": msg("Website action"),
  "channel-send": msg("Channel send"),
  "connector-mutation": msg("Connector mutation"),
  "file-transfer": msg("File transfer"),
  "release-approval": msg("Release approval"),
};

export const DECISION_STATUS_LABELS: Record<DecisionStatus, string | Msg> = {
  pending: msg({ context: "decision queue status" })`Pending`,
  approved: msg({ context: "decision queue status" })`Approved`,
  declined: msg({ context: "decision queue status" })`Declined`,
  quarantined: msg({ context: "decision queue status" })`Quarantined`,
  expired: msg({ context: "decision queue status" })`Expired`,
  executed: msg({ context: "decision queue status" })`Executed`,
};

const PERSONAL_LABEL = msg({ context: "policy scope" })`Personal`;

export interface DecisionFilterState {
  readonly companyKey: string;
  readonly kind: string;
  readonly actorAgent: string;
  readonly includeResolved: boolean;
}

export interface DecisionGroup {
  readonly key: string;
  readonly label: string;
  readonly items: ReadonlyArray<DecisionItem>;
}

export function companyKeyForDecision(item: Pick<DecisionItem, "companyId">): string {
  return item.companyId ?? PERSONAL_COMPANY_KEY;
}

export function companyLabelForKey(
  companyKey: string,
  companyLabels?: Readonly<Record<string, string>>,
  resolve: MessageResolver = m,
): string {
  if (companyKey === PERSONAL_COMPANY_KEY) return resolve(PERSONAL_LABEL);
  return companyLabels?.[companyKey] ?? companyKey;
}

export function isOwnerReviewHeldReply(
  item: Pick<DecisionItem, "kind" | "privateContent">,
): boolean {
  return item.kind === "agent-reply-review" || item.privateContent !== undefined;
}

export function filterDecisions(
  decisions: ReadonlyArray<DecisionItem>,
  filters: DecisionFilterState,
): ReadonlyArray<DecisionItem> {
  return decisions.filter((item) => {
    if (!filters.includeResolved && item.status !== "pending" && item.status !== "quarantined") {
      return false;
    }
    if (
      filters.companyKey !== ALL_FILTER_VALUE &&
      companyKeyForDecision(item) !== filters.companyKey
    ) {
      return false;
    }
    if (filters.kind !== ALL_FILTER_VALUE && item.kind !== filters.kind) {
      return false;
    }
    if (filters.actorAgent !== ALL_FILTER_VALUE && item.actorAgent !== filters.actorAgent) {
      return false;
    }
    return true;
  });
}

export function groupDecisions(
  decisions: ReadonlyArray<DecisionItem>,
  groupBy: DecisionGroupBy,
  companyLabels?: Readonly<Record<string, string>>,
  resolve: MessageResolver = m,
): ReadonlyArray<DecisionGroup> {
  const buckets = new Map<
    string,
    { readonly label: string; readonly items: Array<DecisionItem> }
  >();

  for (const item of decisions) {
    let key: string;
    let label: string;
    if (groupBy === "company") {
      key = companyKeyForDecision(item);
      label = companyLabelForKey(key, companyLabels, resolve);
    } else if (groupBy === "kind") {
      key = item.kind;
      label = resolve(DECISION_KIND_LABELS[item.kind]);
    } else {
      key = item.actorAgent;
      label = item.actorAgent;
    }
    const existing = buckets.get(key);
    if (existing) {
      existing.items.push(item);
    } else {
      buckets.set(key, { label, items: [item] });
    }
  }

  return Array.from(buckets.entries())
    .map(([key, bucket]) => ({
      key,
      label: bucket.label,
      items: bucket.items,
    }))
    .toSorted((left, right) => left.label.localeCompare(right.label));
}

export function collectDistinctCompanies(
  decisions: ReadonlyArray<DecisionItem>,
  companyLabels?: Readonly<Record<string, string>>,
  resolve: MessageResolver = m,
): ReadonlyArray<{ readonly key: string; readonly label: string }> {
  const keys = new Set<string>();
  for (const item of decisions) {
    keys.add(companyKeyForDecision(item));
  }
  return Array.from(keys)
    .map((key) => ({ key, label: companyLabelForKey(key, companyLabels, resolve) }))
    .toSorted((left, right) => left.label.localeCompare(right.label));
}

export function collectDistinctAgents(
  decisions: ReadonlyArray<DecisionItem>,
): ReadonlyArray<string> {
  const agents = new Set<string>();
  for (const item of decisions) {
    agents.add(item.actorAgent);
  }
  return Array.from(agents).toSorted((left, right) => left.localeCompare(right));
}
