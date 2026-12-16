/**
 * Pure: what the Jira issue's comments should say about a session, given what was already posted.
 * The effects layer (`JiraAgentMirror`) reads the thread or run, calls these and enqueues the
 * result; nothing here touches a clock, a database or Jira.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A comment's body is compared by hash.
import * as NodeCrypto from "node:crypto";
import type { JiraAgentSessionState, PipelineRun } from "@t3tools/contracts";

import { pipelineSummary } from "../linearAgent/activityMapping.ts";
import type { MirrorOp } from "../linearAgent/threadMirror.ts";

export const HEADER = "**J4 Code**";
/** The longest final answer or summary a comment carries. */
export const FINAL_LIMIT = 8_000;
/** One status comment is edited at most this often. */
export const STATUS_MIN_GAP_MS = 30_000;
const TRUNCATION_NOTE = "… (truncated, full text in J4 Code)";

export type PlanStatus = "pending" | "inProgress" | "completed" | "canceled";
export interface PlanItem {
  readonly content: string;
  readonly status: PlanStatus;
}

export type SpecKind = "status" | "question" | "final" | "summary" | "error" | "stopped" | "info";

/** A comment before it is written for a site: markdown, and whether it names the starter. */
export interface CommentSpec {
  readonly kind: SpecKind;
  /** Starts with the header line. */
  readonly markdown: string;
  /** Mention the person who started the work, right after the header. */
  readonly mention: boolean;
}

const truncate = (text: string, max: number) =>
  text.length <= max
    ? text
    : `${text.slice(0, Math.max(0, max - TRUNCATION_NOTE.length)).trimEnd()}${TRUNCATION_NOTE}`;

const openLink = (openUrl: string | null) =>
  openUrl === null ? null : `[Open in J4 Code](${openUrl})`;

const compose = (parts: ReadonlyArray<string | null>) =>
  parts.filter((part): part is string => part !== null && part !== "").join("\n\n");

export const numberedOptions = (options: ReadonlyArray<{ readonly label: string }>) =>
  options.map((option, index) => `${index + 1}. ${option.label}`).join("\n");

const MARK: Record<PlanStatus, string> = {
  pending: "○",
  inProgress: "▶",
  completed: "✓",
  canceled: "✗",
};

const HEADLINE: Record<JiraAgentSessionState, (issueKey: string) => string> = {
  working: (key) => `Working on ${key}.`,
  "awaiting-input": (key) => `Waiting for your answer on ${key}.`,
  done: (key) => `Finished ${key}.`,
  error: (key) => `Stopped with an error on ${key}.`,
  stopped: (key) => `Stopped work on ${key}.`,
  ended: (key) => `Ended work on ${key}.`,
};

export function statusSpec(input: {
  readonly issueKey: string;
  readonly state: JiraAgentSessionState;
  readonly kind: "thread" | "pipeline";
  readonly openUrl: string | null;
  readonly plan: ReadonlyArray<PlanItem>;
  readonly prUrls: ReadonlyArray<string>;
}): CommentSpec {
  const headline = [HEADLINE[input.state](input.issueKey), openLink(input.openUrl)]
    .filter((part) => part !== null)
    .join(" ");
  const list = input.plan.map((item) =>
    item.status === "inProgress"
      ? `- ${MARK.inProgress} **${item.content}**`
      : `- ${MARK[item.status]} ${item.content}`,
  );
  return {
    kind: "status",
    markdown: compose([
      HEADER,
      headline,
      list.length === 0
        ? null
        : `${input.kind === "pipeline" ? "Steps" : "Plan"}\n\n${list.join("\n")}`,
      input.prUrls.length === 0
        ? null
        : input.prUrls.map((url) => `Pull request: ${url}`).join("\n\n"),
    ]),
    mention: false,
  };
}

/** A question, approval, gate or escalation with numbered options, for the person who started the work. */
export function questionSpec(input: {
  readonly body: string;
  readonly options: ReadonlyArray<{ readonly label: string }>;
  readonly openUrl: string | null;
}): CommentSpec {
  const options = input.options;
  return {
    kind: "question",
    markdown: compose([
      HEADER,
      truncate(input.body, FINAL_LIMIT),
      options.length === 0 ? null : numberedOptions(options),
      options.length === 0
        ? "Reply to this comment with your answer."
        : "Reply with the number or the name of an option.",
      openLink(input.openUrl),
    ]),
    mention: true,
  };
}

export const finalSpec = (answer: string, openUrl: string | null): CommentSpec => ({
  kind: "final",
  markdown: compose([HEADER, truncate(answer, FINAL_LIMIT), openLink(openUrl)]),
  mention: false,
});

export const summarySpec = (
  run: PipelineRun,
  prUrls: ReadonlyArray<string>,
  openUrl: string | null,
): CommentSpec => ({
  kind: "summary",
  markdown: compose([
    HEADER,
    truncate(pipelineSummary(run, prUrls), FINAL_LIMIT),
    openLink(openUrl),
  ]),
  mention: false,
});

export const errorSpec = (message: string, openUrl: string | null): CommentSpec => ({
  kind: "error",
  markdown: compose([HEADER, truncate(message, FINAL_LIMIT), openLink(openUrl)]),
  mention: false,
});

export const stoppedSpec = (text: string): CommentSpec => ({
  kind: "stopped",
  markdown: compose([HEADER, text]),
  mention: false,
});

export const infoSpec = (
  text: string,
  options: { readonly mention?: boolean } = {},
): CommentSpec => ({
  kind: "info",
  markdown: compose([HEADER, text]),
  mention: options.mention === true,
});

export const hashSpec = (spec: CommentSpec): string =>
  NodeCrypto.createHash("sha256")
    .update(`${spec.mention ? "@" : ""}${spec.markdown}`)
    .digest("hex")
    .slice(0, 16);

/** A thread-mirror op turned into what Jira shows: a comment, or only a state change. */
export interface AdaptedOp {
  readonly key: string;
  readonly spec: CommentSpec | null;
  readonly op: MirrorOp;
}

/**
 * Keeps the thread-mirror ops that matter on an issue: questions, final answers, errors and
 * stops become comments; plans feed the status comment; state changes pass through. Reasoning and
 * tool calls are not mirrored to Jira.
 */
export function adaptOps(
  ops: ReadonlyArray<MirrorOp>,
  openUrl: string | null,
): { readonly items: ReadonlyArray<AdaptedOp>; readonly plan: ReadonlyArray<PlanItem> | null } {
  const items: Array<AdaptedOp> = [];
  let plan: ReadonlyArray<PlanItem> | null = null;
  for (const op of ops) {
    if (op.plan !== undefined) {
      plan = op.plan as ReadonlyArray<PlanItem>;
      items.push({ key: op.key, spec: null, op });
      continue;
    }
    const content = op.activity?.content;
    const type = content?.["type"];
    const body = typeof content?.["body"] === "string" ? content["body"] : "";
    let spec: CommentSpec | null = null;
    if (type === "elicitation") {
      spec = questionSpec({ body, options: op.pending?.options ?? [], openUrl });
    } else if (type === "error") {
      spec = errorSpec(body, openUrl);
    } else if (type === "response") {
      spec = op.key.startsWith("stopped:")
        ? stoppedSpec(body)
        : op.key.startsWith("settle:")
          ? finalSpec(body, openUrl)
          : infoSpec(body);
    }
    const sideEffect =
      op.pending !== undefined ||
      op.clearPending !== undefined ||
      op.state !== undefined ||
      op.activity === undefined;
    // A thought or a tool call with nothing else to do is not worth a row.
    if (spec !== null || sideEffect) items.push({ key: op.key, spec, op });
  }
  return { items, plan };
}

export type CommentOp =
  | { readonly op: "create"; readonly key: string; readonly spec: CommentSpec }
  | {
      readonly op: "edit";
      readonly key: string;
      readonly spec: CommentSpec;
      readonly hash: string;
    }
  | {
      readonly op: "skip";
      readonly key: string;
      readonly reason: "unchanged" | "throttled";
      /** When a throttled edit is due. */
      readonly retryAt: number | null;
    };

export interface StatusRow {
  readonly lastEditedAt: number | null;
  readonly lastBodyHash: string | null;
}

/**
 * The status comment: created when there is none, then edited when its text changed, at most once
 * per `STATUS_MIN_GAP_MS`. `final` flushes the last state whatever the gap.
 */
export function planStatus(input: {
  readonly key: string;
  readonly spec: CommentSpec;
  readonly row: StatusRow | null;
  readonly now: number;
  readonly final: boolean;
}): CommentOp {
  if (input.row === null) return { op: "create", key: input.key, spec: input.spec };
  const hash = hashSpec(input.spec);
  if (hash === input.row.lastBodyHash) {
    return { op: "skip", key: input.key, reason: "unchanged", retryAt: null };
  }
  const dueAt = (input.row.lastEditedAt ?? 0) + STATUS_MIN_GAP_MS;
  if (input.final || input.now >= dueAt) {
    return { op: "edit", key: input.key, spec: input.spec, hash };
  }
  return { op: "skip", key: input.key, reason: "throttled", retryAt: dueAt };
}

export interface PlanMirrorInput {
  readonly now: number;
  readonly final: boolean;
  readonly statusKey: string;
  readonly status: CommentSpec;
  readonly statusRow: StatusRow | null;
  /** Comments the thread or run owes, each under its mirror key. */
  readonly items: ReadonlyArray<{ readonly key: string; readonly spec: CommentSpec }>;
  readonly mirrored: (key: string) => boolean;
}

/** The status comment first, then every owed comment that was not posted yet. */
export function planMirror(input: PlanMirrorInput): ReadonlyArray<CommentOp> {
  const ops: Array<CommentOp> = [
    planStatus({
      key: input.statusKey,
      spec: input.status,
      row: input.statusRow,
      now: input.now,
      final: input.final,
    }),
  ];
  for (const item of input.items) {
    if (!input.mirrored(item.key)) ops.push({ op: "create", key: item.key, spec: item.spec });
  }
  return ops;
}
