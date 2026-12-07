import type { EnvironmentRpcStreamValue } from "@t3tools/client-runtime/rpc";
import type {
  ComposerContextRecord,
  SlackContextRecord,
  ThreadPullRequestLink,
  WS_METHODS,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import { m } from "../../i18n/messages";

type ReviewAskRecord = EnvironmentRpcStreamValue<typeof WS_METHODS.reviewAskSubscribe>;
type ReviewAskAsk = NonNullable<ReviewAskRecord["ask"]>;
type ReviewAskReviewer = ReviewAskAsk["reviewer"];
type ReviewAskWhere = ReviewAskAsk["where"];

export type ReviewAskView =
  | { kind: "hidden" }
  | { kind: "offered"; prefill: { reviewer: ReviewAskReviewer; where: ReviewAskWhere } | null }
  | { kind: "editing" }
  | { kind: "draft-saved"; ask: ReviewAskAsk }
  | { kind: "waiting"; ask: ReviewAskAsk }
  | { kind: "approved"; ask: ReviewAskAsk }
  | { kind: "dismissed" };

export function deriveReviewAskView(input: {
  enabled: boolean;
  link: ThreadPullRequestLink | undefined;
  record: ReviewAskRecord | undefined;
  editing: boolean;
}): ReviewAskView {
  const { enabled, link, record, editing } = input;
  if (!enabled || link?.snapshot?.state !== "open") return { kind: "hidden" };
  if (editing) return { kind: "editing" };

  const { checksState, reviewDecision } = link.snapshot;
  const ask = record?.ask;
  if (!ask) {
    if (record?.dismissed) return { kind: "dismissed" };
    return checksState === "passing" && reviewDecision !== "approved"
      ? { kind: "offered", prefill: null }
      : { kind: "hidden" };
  }

  if (reviewDecision === "approved") return { kind: "approved", ask };
  if (ask.state === "waiting") {
    if (reviewDecision === "changes-requested" && checksState === "passing") {
      const head = currentHeadOf(link);
      if (head !== null && head !== ask.askedHeadSha) {
        return { kind: "offered", prefill: { reviewer: ask.reviewer, where: ask.where } };
      }
    }
  }

  return { kind: ask.state, ask };
}

export function currentHeadOf(link: ThreadPullRequestLink): string | null {
  return link.watch?.headSha ?? link.endedWatch?.headSha ?? null;
}

export function slackOriginOf(
  messages: ReadonlyArray<{
    role: string;
    contextRecords?: ReadonlyArray<ComposerContextRecord> | undefined;
  }>,
): SlackContextRecord | null {
  for (const message of messages) {
    if (message.role !== "user" || !message.contextRecords) continue;
    for (const record of message.contextRecords) {
      if (record.kind === "slack" && "threadTs" in record && record.threadTs) return record;
    }
  }
  return null;
}

export function defaultReviewAskMessage(input: {
  prRef: string;
  title: string;
  prUrl: string;
  reviewerSlackId: string;
}): string {
  const { prRef, title, prUrl, reviewerSlackId } = input;
  const request = m(
    msg("{reviewer} could you review {prRef} when you have a moment? {title}", {
      reviewer: `<@${reviewerSlackId}>`,
      prRef,
      title,
    }),
  );
  return `${request}\n${prUrl}`;
}

export function askEntryAvailable(input: {
  enabled: boolean;
  link: ThreadPullRequestLink | undefined;
}): boolean {
  return input.enabled && input.link?.snapshot?.state === "open";
}
