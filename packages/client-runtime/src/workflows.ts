import { mSource, msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";
import {
  type IssueRef,
  type PullRequestRef,
  WorkflowIssueAddress,
  WorkflowPullRequestAddress,
  WorkflowReferenceKind,
  type WorkflowQuestion,
  type WorkflowRun,
  type WorkflowRunDetail,
  type WorkflowRunReference,
  type WorkflowRunsAboutInput,
  type WorkflowRunsSnapshot,
  type WorkflowRunSubject,
  type WorkflowStep,
  type WorkflowSummary,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { markdownLinkDestinationScanner } from "@t3tools/shared/markdownLinks";
import { graphemeCutIndex } from "@t3tools/shared/String";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import { parseUrl } from "@t3tools/shared/url";

export interface WorkflowQuestionChoice {
  readonly value: string;
  /** What picking it does. */
  readonly description: string | null;
  /** The server refuses it without a reason. */
  readonly requireReason: boolean;
}

export interface WorkflowQuestionLink {
  readonly label: string;
  readonly url: string;
}

export interface WorkflowQuestionView {
  readonly title: string;
  readonly choices: ReadonlyArray<WorkflowQuestionChoice>;
  readonly body: string | null;
  readonly html: string | null;
  readonly links: ReadonlyArray<WorkflowQuestionLink>;
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)[key]
    : undefined;
}

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value : null;

const isWebUrl = (url: string) => {
  const protocol = parseUrl(url)?.protocol;
  return protocol === "https:" || protocol === "http:";
};

/**
 * What a question shows. `request` is whatever the workflow handed `ask`, so a part that is
 * missing or of another shape is left out instead of failing the whole list.
 */
export function readWorkflowQuestion(question: WorkflowQuestion): WorkflowQuestionView {
  const choices = field(question.request, "choices");
  const details = field(question.request, "choiceDetails");
  const links = field(question.request, "links");
  const detailOf = (value: string) =>
    Array.isArray(details) ? details.find((detail) => field(detail, "value") === value) : undefined;
  const data = field(question.request, "data");
  return {
    title: text(field(question.request, "title")) ?? question.name,
    choices: Array.isArray(choices)
      ? choices
          .filter((choice): choice is string => typeof choice === "string")
          .map((value) => {
            const detail = detailOf(value);
            return {
              value,
              description: text(field(detail, "description")),
              requireReason: field(detail, "requireReason") === true,
            };
          })
      : [],
    body:
      text(field(data, "body")) ??
      text(field(data, "markdown")) ??
      text(field(question.request, "body")),
    html: text(field(data, "html")) ?? text(field(question.request, "html")),
    links: Array.isArray(links)
      ? links.flatMap((link) => {
          const label = text(field(link, "label"));
          const url = field(link, "url");
          return label !== null && typeof url === "string" && isWebUrl(url) ? [{ label, url }] : [];
        })
      : [],
  };
}

/**
 * What a run's detail is read again on, out of the live list: the run's last change once it has
 * ended. Steps do not move a run's `updatedAt`, so one under way is read again on any change.
 */
export function workflowRunRefreshKey(
  snapshot: WorkflowRunsSnapshot | undefined,
  runId: string,
): unknown {
  const run = snapshot?.runs.find((candidate) => candidate.runId === runId);
  return run === undefined || run.endedAt === null ? snapshot : run.updatedAt;
}

/**
 * The list with a run it leaves out, as read on its own, so a link to an old run still opens on
 * it and its questions can be answered.
 */
export function withWorkflowRun(
  snapshot: WorkflowRunsSnapshot,
  detail: WorkflowRunDetail | null,
): WorkflowRunsSnapshot {
  if (detail === null || snapshot.runs.some((run) => run.runId === detail.run.runId)) {
    return snapshot;
  }
  return {
    ...snapshot,
    runs: [...snapshot.runs, detail.run],
    questions: [...snapshot.questions, ...(detail.questions ?? [])],
  };
}

/** The runs `node` invoked: the detail reaches past the list's window, and the list's copies are live. */
export function workflowRunChildren(
  node: WorkflowRunNode,
  detail: Pick<WorkflowRunDetail, "children"> | null | undefined,
): ReadonlyArray<WorkflowRun> {
  const children = new Map((detail?.children ?? []).map((child) => [child.runId, child]));
  for (const { run } of node.children) children.set(run.runId, run);
  return [...children.values()];
}

export interface WorkflowRunNode {
  readonly run: WorkflowRun;
  /** The runs it invoked, in the order they started. */
  readonly children: ReadonlyArray<WorkflowRunNode>;
  /** Questions open on this run. */
  readonly questions: ReadonlyArray<WorkflowQuestion>;
}

/** One workflow and the runs of it that nobody has to act on. */
export interface WorkflowSection {
  readonly name: string;
  /** What starts it, in words. Null for a workflow this server no longer has registered. */
  readonly triggers: ReadonlyArray<string> | null;
  readonly active: ReadonlyArray<WorkflowRunNode>;
  readonly finished: ReadonlyArray<WorkflowRunNode>;
  /** It has runs, and every one was invoked by a run of another workflow. */
  readonly invokedOnly: boolean;
  /** It has never run here, as far as the list goes back. */
  readonly neverRan: boolean;
}

export interface WorkflowRunGroups {
  /**
   * Runs a person has to act on: one has a question open or is paused until resumed, itself or
   * below it. A run that will try again by itself is not among them.
   */
  readonly needsYou: ReadonlyArray<WorkflowRunNode>;
  /** Every workflow there is, busiest first, each with its other runs. */
  readonly workflows: ReadonlyArray<WorkflowSection>;
}

/** Paused until a person resumes it: held, or out of the tries its workflow gives it. */
const workflowRunHeld = (run: Pick<WorkflowRun, "status" | "resumesAt">): boolean =>
  run.status === "paused" && run.resumesAt === null;

/** Paused after a failure, to be tried again by itself at `resumesAt`. */
const workflowRunRetrying = (run: Pick<WorkflowRun, "status" | "resumesAt">): boolean =>
  run.status === "paused" && run.resumesAt !== null;

const waitsOnPerson = (node: WorkflowRunNode): boolean =>
  node.questions.length > 0 || workflowRunHeld(node.run);

/** A question or a held pause on the run, or on a run it invoked: what Needs you lists. */
export const workflowRunNeedsPerson = (node: WorkflowRunNode): boolean =>
  waitsOnPerson(node) || node.children.some(workflowRunNeedsPerson);

/**
 * The list a person reads: what waits on them first, then each workflow with its runs. A run
 * that another invoked sits under that one, so a piece of work is one entry, and a workflow that
 * has not run yet is still listed, since the list is also how one learns what exists. `runs` is
 * newest first and that order is kept.
 */
/**
 * The runs a list shows: without those a workflow skipped as not its to do, unless asked for
 * them. A skipped run that another run invoked stays, as a step of that one.
 */
export function listedWorkflowRuns(
  runs: ReadonlyArray<WorkflowRun>,
  showSkipped: boolean,
): { readonly runs: ReadonlyArray<WorkflowRun>; readonly skipped: number } {
  const hidden = (run: WorkflowRun) => run.status === "skipped" && run.parentRunId === null;
  const skipped = runs.filter(hidden).length;
  return { runs: showSkipped ? runs : runs.filter((run) => !hidden(run)), skipped };
}

export function groupWorkflowRuns(
  workflows: ReadonlyArray<WorkflowSummary>,
  runs: ReadonlyArray<WorkflowRun>,
  questions: ReadonlyArray<WorkflowQuestion>,
): WorkflowRunGroups {
  const listed = new Set(runs.map((run) => run.runId));
  const childrenOf = new Map<string, WorkflowRun[]>();
  const roots: WorkflowRun[] = [];
  for (const run of runs) {
    if (run.parentRunId === null || !listed.has(run.parentRunId)) {
      roots.push(run);
      continue;
    }
    const siblings = childrenOf.get(run.parentRunId);
    if (siblings) siblings.push(run);
    else childrenOf.set(run.parentRunId, [run]);
  }
  const node = (run: WorkflowRun): WorkflowRunNode => ({
    run,
    questions: questions.filter((question) => question.runId === run.runId),
    children: (childrenOf.get(run.runId) ?? [])
      .slice()
      .sort((left, right) => left.startedAt.localeCompare(right.startedAt))
      .map(node),
  });
  const needsYou: WorkflowRunNode[] = [];
  const sections = new Map<string, { active: WorkflowRunNode[]; finished: WorkflowRunNode[] }>();
  const sectionOf = (name: string) => {
    const known = sections.get(name);
    if (known) return known;
    const made = { active: [], finished: [] };
    sections.set(name, made);
    return made;
  };
  for (const root of roots.map(node)) {
    if (workflowRunNeedsPerson(root)) needsYou.push(root);
    else if (root.run.endedAt === null) sectionOf(root.run.workflow).active.push(root);
    else sectionOf(root.run.workflow).finished.push(root);
  }
  const registered = new Map(workflows.map((workflow) => [workflow.name, workflow] as const));
  const hasRuns = new Set(runs.map((run) => run.workflow));
  const hasRootRuns = new Set(roots.map((run) => run.workflow));
  const names = [...new Set([...sections.keys(), ...registered.keys(), ...hasRuns])];
  const rank = (name: string) => {
    const section = sections.get(name);
    if (section !== undefined && section.active.length > 0) return 0;
    return section !== undefined && section.finished.length > 0 ? 1 : 2;
  };
  return {
    needsYou,
    workflows: names
      .map((name) => ({
        name,
        triggers: registered.get(name)?.triggers ?? null,
        active: sections.get(name)?.active ?? [],
        finished: sections.get(name)?.finished ?? [],
        invokedOnly: hasRuns.has(name) && !hasRootRuns.has(name),
        neverRan: !hasRuns.has(name),
      }))
      .slice()
      .sort(
        (left, right) => rank(left.name) - rank(right.name) || left.name.localeCompare(right.name),
      ),
  };
}

/** Every run of these, parents before the runs they invoked. */
function flattenWorkflowRunNodes(
  nodes: ReadonlyArray<WorkflowRunNode>,
): ReadonlyArray<WorkflowRunNode> {
  return nodes.flatMap((node) => [node, ...flattenWorkflowRunNodes(node.children)]);
}

/** Every run in the list, in the order it is listed. */
export function allWorkflowRunNodes(groups: WorkflowRunGroups): ReadonlyArray<WorkflowRunNode> {
  return flattenWorkflowRunNodes([
    ...groups.needsYou,
    ...groups.workflows.flatMap((section) => [...section.active, ...section.finished]),
  ]);
}

/** The run to show when none was picked: the first that waits on a person, else one under way. */
export function defaultWorkflowRunId(groups: WorkflowRunGroups): string | null {
  const waiting = flattenWorkflowRunNodes(groups.needsYou).find(waitsOnPerson);
  const rest = groups.workflows;
  return (
    waiting?.run.runId ??
    rest.find((section) => section.active.length > 0)?.active[0]?.run.runId ??
    rest
      .flatMap((section) => section.finished)
      .slice()
      .sort((left, right) => right.run.updatedAt.localeCompare(left.run.updatedAt))[0]?.run.runId ??
    null
  );
}

/** What starts a workflow, in words. */
export function workflowTriggerLine(section: WorkflowSection, resolve: M = mSource): string {
  if (section.triggers === null) return resolve(msg("No longer registered on this server"));
  if (section.invokedOnly) return resolve(msg("Runs as part of other workflows"));
  return section.triggers.length === 0
    ? resolve(msg("Started by hand"))
    : resolve(msg`Starts on ${{ triggers: section.triggers.join(", ") }}`);
}

export type WorkflowListTab = "needs-you" | "running" | "all";

/**
 * The three lists a person switches between. Each is whole pieces of work, newest change first: a
 * run that another invoked is reached through that one.
 */
export function workflowRunLists(
  groups: WorkflowRunGroups,
): Readonly<Record<WorkflowListTab, ReadonlyArray<WorkflowRunNode>>> {
  const byChange = (nodes: ReadonlyArray<WorkflowRunNode>) =>
    [...nodes].sort((left, right) => right.run.updatedAt.localeCompare(left.run.updatedAt));
  const running = groups.workflows.flatMap((section) => section.active);
  const finished = groups.workflows.flatMap((section) => section.finished);
  return {
    "needs-you": byChange(groups.needsYou),
    running: byChange(running),
    all: [...byChange(groups.needsYou), ...byChange(running), ...byChange(finished)],
  };
}

/** Whether a run is of this workflow or invoked one, so a workflow that only runs inside others is found. */
export function workflowRunInvolves(node: WorkflowRunNode, workflow: string): boolean {
  return (
    node.run.workflow === workflow ||
    node.children.some((child) => workflowRunInvolves(child, workflow))
  );
}

/**
 * The filter value for the questions listed as Other: asked with no kind, or with one their
 * workflow does not declare. A workflow cannot declare a blank kind.
 */
const WORKFLOW_OTHER_KIND = "";

export interface WorkflowQuestionKind {
  /** The kind as its workflow declares it, or `WORKFLOW_OTHER_KIND`. */
  readonly kind: string;
  /** What its workflow calls it. Null for Other, which the caller words. */
  readonly label: string | null;
  /** How many open questions in these runs are listed under it. */
  readonly count: number;
}

/**
 * The kind a question of this run is listed under: its own when the run's workflow declares it,
 * else `WORKFLOW_OTHER_KIND`. The question keeps the kind it was asked with either way.
 */
function workflowListedKind(
  workflows: ReadonlyArray<WorkflowSummary>,
  node: WorkflowRunNode,
  question: WorkflowQuestion,
): string {
  const declared = workflows.find((workflow) => workflow.name === node.run.workflow)?.asks ?? [];
  return question.kind !== undefined && declared.some(({ kind }) => kind === question.kind)
    ? question.kind
    : WORKFLOW_OTHER_KIND;
}

/** The first run among these, or the runs they invoked, that itself asks a question listed under this kind. */
function workflowRunAskingKind(
  workflows: ReadonlyArray<WorkflowSummary>,
  nodes: ReadonlyArray<WorkflowRunNode>,
  kind: string,
): WorkflowRunNode | null {
  return (
    flattenWorkflowRunNodes(nodes).find((node) =>
      node.questions.some((question) => workflowListedKind(workflows, node, question) === kind),
    ) ?? null
  );
}

/**
 * The declared kinds of the open questions, in declared order, then Other. `sources` is one per
 * environment, counted together. `picked` stays listed at zero, so a filter with nothing left
 * can be undone. Empty when no question is of a declared kind and none is picked.
 */
export function workflowQuestionKinds(
  sources: ReadonlyArray<{
    readonly workflows: ReadonlyArray<WorkflowSummary>;
    readonly nodes: ReadonlyArray<WorkflowRunNode>;
  }>,
  picked: string | null = null,
): ReadonlyArray<WorkflowQuestionKind> {
  const counts = new Map<string, number>();
  const labels = new Map<string, string>();
  for (const { workflows, nodes } of sources) {
    for (const node of flattenWorkflowRunNodes(nodes)) {
      for (const question of node.questions) {
        const kind = workflowListedKind(workflows, node, question);
        counts.set(kind, (counts.get(kind) ?? 0) + 1);
      }
    }
    for (const workflow of workflows) {
      for (const { kind, label } of workflow.asks ?? []) {
        if (!labels.has(kind)) labels.set(kind, label);
      }
    }
  }
  if (picked !== null && !counts.has(picked)) counts.set(picked, 0);
  const other = counts.get(WORKFLOW_OTHER_KIND);
  counts.delete(WORKFLOW_OTHER_KIND);
  if (counts.size === 0 && picked === null) return [];
  const order = [...new Set([...labels.keys(), ...counts.keys()])];
  return [
    ...order.flatMap((kind) => {
      const count = counts.get(kind);
      return count === undefined ? [] : [{ kind, label: labels.get(kind) ?? kind, count }];
    }),
    ...(other === undefined ? [] : [{ kind: WORKFLOW_OTHER_KIND, label: null, count: other }]),
  ];
}

/** Whether a run, or one it invoked, has an open question listed under this kind. */
export function workflowRunAsksKind(
  workflows: ReadonlyArray<WorkflowSummary>,
  node: WorkflowRunNode,
  kind: string,
): boolean {
  return workflowRunAskingKind(workflows, [node], kind) !== null;
}

/** The list to open on: what waits on a person, else what is under way, else everything. */
export function defaultWorkflowListTab(groups: WorkflowRunGroups): WorkflowListTab {
  if (groups.needsYou.length > 0) return "needs-you";
  return groups.workflows.some((section) => section.active.length > 0) ? "running" : "all";
}

const CHIP_TONES = 5;
const CHIP_WORDS = /[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu;

// graphemeCutIndex walks back over a cluster on every call, so scan a bounded prefix: a chip shows at
// most two graphemes, and real ones (ZWJ families with skin tones) stay well under this many code points.
const CHIP_SCAN_CODE_POINTS = 32;

function firstGraphemes(value: string, count: number): string {
  const characters = [...value].slice(0, CHIP_SCAN_CODE_POINTS);
  let end = 0;
  for (let taken = 0; taken < count && end < characters.length; taken += 1) {
    end += 1;
    while (end < characters.length && graphemeCutIndex(characters, end) !== end) {
      end += 1;
    }
  }
  return characters.slice(0, end).join("");
}

/** A workflow's mark in the list: two letters and one of a few colours, the same every time. */
export function workflowChip(name: string): { readonly letters: string; readonly tone: number } {
  const parts = name.match(CHIP_WORDS) ?? [];
  const letters =
    parts.length > 1
      ? `${firstGraphemes(parts[0]!, 1)}${firstGraphemes(parts[1]!, 1)}`
      : firstGraphemes(parts[0] ?? name, 2);
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.codePointAt(0)!) % 9973;
  return { letters: letters.toUpperCase(), tone: hash % CHIP_TONES };
}

export type WorkflowRunTone = "input" | "failed" | "working" | "quiet" | "done";

/** A run's state as the one word the thread list would use for it. */
export function workflowRunState(
  node: WorkflowRunNode,
  resolve: M = mSource,
): {
  readonly word: string;
  readonly tone: WorkflowRunTone;
} {
  const { run } = node;
  const input = {
    word: resolve(msg({ context: "workflow run status: it waits on a person" })`Needs you`),
    tone: "input",
  } as const;
  const working = {
    word: resolve(msg({ context: "workflow run status" })`Working`),
    tone: "working",
  } as const;
  const retrying = {
    word: resolve(msg({ context: "workflow run status: it tries a failed step again" })`Retrying`),
    tone: "quiet",
  } as const;
  if (node.questions.length > 0) return input;
  switch (run.status) {
    case "paused":
      if (workflowRunRetrying(run)) return retrying;
      return {
        word: resolve(msg({ context: "workflow run status" })`Paused`),
        tone: "failed",
      };
    case "running":
    case "waiting": {
      // Something below it holds it up; say that before what one parallel branch last did, as
      // `workflowRunNow` does.
      if (node.children.some(workflowRunNeedsPerson)) return input;
      if (flattenWorkflowRunNodes(node.children).some((child) => workflowRunRetrying(child.run))) {
        return retrying;
      }
      if (run.status === "running") return working;
      const detail = run.detail ?? "";
      if (detail.startsWith("agent ")) return working;
      if (detail.startsWith("sleep ")) {
        return {
          word: resolve(msg({ context: "workflow run status" })`Sleeping`),
          tone: "quiet",
        };
      }
      if (detail.startsWith("queue ")) {
        return {
          word: resolve(msg({ context: "workflow run status: it waits for a free place" })`Queued`),
          tone: "quiet",
        };
      }
      return { word: resolve(msg({ context: "workflow run status" })`Waiting`), tone: "quiet" };
    }
    case "completed":
      return { word: resolve(msg({ context: "workflow run status" })`Done`), tone: "done" };
    case "stopped":
      return { word: resolve(msg({ context: "workflow run status" })`Stopped`), tone: "quiet" };
    case "skipped":
      return { word: resolve(msg({ context: "workflow run status" })`Skipped`), tone: "quiet" };
    case "cancelled":
      return {
        word: resolve(msg({ context: "workflow run status" })`Cancelled`),
        tone: "quiet",
      };
  }
}

const firstLine = (text: string) => text.trim().split("\n", 1)[0]!.trim();

/** When a run that will try again by itself does, as words: `Retrying in 3m`. */
function workflowRetryIn(resumesAt: string, nowMs: number, resolve: M): string {
  const ms = Date.parse(resumesAt) - nowMs;
  if (!(ms > 0)) return resolve(msg("Retrying now"));
  const minutes = Math.ceil(ms / 60_000);
  return minutes < 60
    ? resolve(msg`Retrying in ${{ minutes }}m`)
    : resolve(msg`Retrying in ${{ hours: Math.round(minutes / 60) }}h`);
}

/** What a run is at right now, as the line under its title. A retry counts down on `nowMs`. */
export function workflowRunNow(
  node: WorkflowRunNode,
  resolve: M = mSource,
  nowMs?: number,
): string {
  const { run } = node;
  const detail = run.detail?.trim() ?? "";
  const asked = node.questions[0];
  if (asked !== undefined) {
    const more = node.questions.length - 1;
    const question = readWorkflowQuestion(asked).title;
    return more > 0
      ? resolve(msg`Asks: ${{ question }} and ${{ more }} more`)
      : resolve(msg`Asks: ${{ question }}`);
  }
  const below = flattenWorkflowRunNodes(node.children);
  const holding =
    below.find(waitsOnPerson) ?? below.find((child) => workflowRunRetrying(child.run));
  switch (run.status) {
    case "paused":
      if (run.resumesAt !== null) {
        return nowMs === undefined
          ? resolve(msg({ context: "workflow run status: it tries a failed step again" })`Retrying`)
          : workflowRetryIn(run.resumesAt, nowMs, resolve);
      }
      return detail === "" ? resolve(msg("A step failed")) : firstLine(detail);
    case "running":
    case "waiting":
      if (holding !== undefined) {
        return `${holding.run.title}: ${workflowRunNow(holding, resolve, nowMs)}`;
      }
      if (run.status === "running") return resolve(msg("Running its own steps"));
      if (detail.startsWith("agent ")) {
        return resolve(msg`${{ step: detail.slice(6) }} is working`);
      }
      if (detail.startsWith("sleep ")) {
        return resolve(msg`Sleeping at ${{ step: detail.slice(6) }}`);
      }
      if (detail.startsWith("queue ")) {
        return resolve(msg`Queued for ${{ pool: detail.slice(6) }}`);
      }
      if (below.some((child) => child.run.endedAt === null)) {
        const open = below.filter((child) => child.run.endedAt === null);
        return open.length === 1
          ? resolve(msg`Runs ${{ run: open[0]!.run.title }}`)
          : resolve(
              msg`${plural(
                { count: open.length },
                {
                  one: part`${{ count: open.length }} run under way`,
                  other: part`${{ count: open.length }} runs under way`,
                },
              )}`,
            );
      }
      return detail === ""
        ? resolve(msg({ context: "what a workflow run is doing now" })`Waiting`)
        : resolve(msg`Waiting for ${{ step: detail }}`);
    case "completed": {
      const line = workflowResultLines(run.result)[0];
      if (line === undefined) {
        return resolve(msg({ context: "what a workflow run is doing now" })`Finished`);
      }
      return firstLine(line.label === null ? line.value : `${line.label}: ${line.value}`);
    }
    case "stopped":
    case "skipped":
    case "cancelled":
      return detail === "" ? resolve(msg("Ended early")) : firstLine(detail);
  }
}

function parseJsonResult(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
}

const isQuietOutcome = (value: unknown) => value === "done" || value === "ok";

function unwrapResultEnvelope(value: unknown): unknown {
  let current = parseJsonResult(value);
  for (let depth = 0; depth < 3; depth++) {
    if (current === null || typeof current !== "object" || Array.isArray(current)) break;
    const record = current as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length === 1 && keys[0] === "outcome" && isQuietOutcome(record.outcome)) {
      return null;
    }
    if (
      "value" in record &&
      record.value !== undefined &&
      keys.every((key) => key === "outcome" || key === "value") &&
      (record.outcome === undefined || isQuietOutcome(record.outcome))
    ) {
      current = parseJsonResult(record.value);
      continue;
    }
    break;
  }
  return current;
}

export type WorkflowValue =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "prose"; readonly text: string }
  | { readonly kind: "html"; readonly html: string }
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "boolean"; readonly value: boolean }
  | { readonly kind: "link"; readonly url: string; readonly host: string; readonly path: string }
  | { readonly kind: "thread"; readonly threadId: string; readonly environmentId: string | null }
  | { readonly kind: "time"; readonly iso: string; readonly dateOnly: boolean }
  | { readonly kind: "id"; readonly text: string }
  | { readonly kind: "empty" }
  | { readonly kind: "list"; readonly items: ReadonlyArray<WorkflowValue>; readonly more: number }
  | {
      readonly kind: "table";
      readonly columns: ReadonlyArray<string>;
      readonly rows: ReadonlyArray<ReadonlyArray<WorkflowValue>>;
      readonly timeColumn: number | null;
      readonly more: number;
    }
  | { readonly kind: "group"; readonly fields: ReadonlyArray<WorkflowField> };

export interface WorkflowField {
  readonly key: string;
  readonly label: string;
  readonly value: WorkflowValue;
}

const MAX_ARRAY_ITEMS = 200;
const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_ID_RE = /^[0-9a-f]{12,}$/i;
const OPAQUE_TOKEN_RE = /^(?=.*[a-zA-Z])(?=.*\d)[a-zA-Z0-9._:-]{24,}$/;
const REAL_MARKDOWN_RE =
  /(?:^|\n)\s*(?:#{1,6}\s|[-*]\s|\d+\.\s|>\s)|\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\)/;
const HTML_DOC_RE = /^(?:<!doctype\s+html|<html[\s>]|<body[\s>])/i;

function humanizeFieldKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function classifyString(raw: string, fieldKey?: string): WorkflowValue {
  const trimmed = raw.trim();
  if (trimmed === "") return { kind: "empty" };
  if (fieldKey?.toLowerCase() === "html" || HTML_DOC_RE.test(trimmed)) {
    return { kind: "html", html: raw };
  }
  if (trimmed === "true") return { kind: "boolean", value: true };
  if (trimmed === "false") return { kind: "boolean", value: false };
  if (/^https?:\/\/\S+$/.test(trimmed)) {
    const parsed = parseUrl(trimmed);
    if (parsed !== null) {
      const path = `${parsed.pathname === "/" ? "" : parsed.pathname}${parsed.search}${parsed.hash}`;
      return { kind: "link", url: trimmed, host: parsed.host, path };
    }
  }
  if (trimmed.startsWith("t3-thread://")) {
    const parsed = parseThreadLinkHref(trimmed);
    if (parsed !== null) {
      return {
        kind: "thread",
        threadId: parsed.threadId,
        environmentId: parsed.environmentId,
      };
    }
  }
  if (ISO_DATE_ONLY_RE.test(trimmed) && Number.isFinite(Date.parse(trimmed))) {
    return { kind: "time", iso: trimmed, dateOnly: true };
  }
  if (ISO_DATETIME_RE.test(trimmed) && Number.isFinite(Date.parse(trimmed))) {
    return { kind: "time", iso: trimmed, dateOnly: false };
  }
  if (UUID_RE.test(trimmed) || HEX_ID_RE.test(trimmed) || OPAQUE_TOKEN_RE.test(trimmed)) {
    return { kind: "id", text: trimmed };
  }
  if (trimmed.includes("\n") || REAL_MARKDOWN_RE.test(trimmed) || trimmed.length > 120) {
    return { kind: "prose", text: raw };
  }
  return { kind: "text", text: trimmed };
}

const isScalarWorkflowValue = (value: WorkflowValue): boolean =>
  value.kind !== "group" &&
  value.kind !== "list" &&
  value.kind !== "table" &&
  value.kind !== "html";

function classifyValue(raw: unknown, fieldKey?: string): WorkflowValue {
  const value = parseJsonResult(raw);
  if (value === null || value === undefined) return { kind: "empty" };
  if (typeof value === "boolean") return { kind: "boolean", value };
  if (typeof value === "number") return { kind: "number", value };
  if (typeof value === "string") return classifyString(value, fieldKey);
  if (Array.isArray(value)) {
    if (value.length === 0) return { kind: "empty" };
    const capped = value.slice(0, MAX_ARRAY_ITEMS);
    const more = Math.max(0, value.length - capped.length);
    const allPlainObjects = capped.every(
      (item) => item !== null && typeof item === "object" && !Array.isArray(item),
    );
    if (allPlainObjects) {
      const records = capped as ReadonlyArray<Record<string, unknown>>;
      const columns = Object.keys(records[0]!);
      if (columns.length > 0 && columns.length <= 6) {
        const keySignature = columns.join("\0");
        const sameShape = records.every(
          (record) => Object.keys(record).join("\0") === keySignature,
        );
        if (sameShape) {
          const rows = records.map((record) =>
            columns.map((column) => classifyValue(record[column], column)),
          );
          const allScalar = rows.every((row) => row.every(isScalarWorkflowValue));
          if (allScalar) {
            const timeColumns = columns
              .map((_, index) => index)
              .filter((index) => rows.every((row) => row[index]?.kind === "time"));
            return {
              kind: "table",
              columns: columns.map(humanizeFieldKey),
              rows,
              timeColumn: timeColumns.length === 1 ? timeColumns[0]! : null,
              more,
            };
          }
        }
      }
    }
    return {
      kind: "list",
      items: capped.map((item) => classifyValue(item)),
      more,
    };
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    const fields: Array<WorkflowField> = [];
    for (const [key, entryValue] of entries) {
      if (entryValue === null || entryValue === undefined) continue;
      if (key === "outcome" && isQuietOutcome(entryValue)) continue;
      fields.push({
        key,
        label: humanizeFieldKey(key) || key,
        value: classifyValue(entryValue, key),
      });
    }
    if (fields.length === 0) return { kind: "empty" };
    return { kind: "group", fields };
  }
  return { kind: "text", text: String(value) };
}

/**
 * Classifies a step or run result into a typed value tree after unwrapping `{ outcome, value }`
 * envelopes and parsing JSON strings. Returns null when nothing meaningful remains.
 */
export function workflowResultValue(result: WorkflowRun["result"]): WorkflowValue | null {
  const unwrapped = unwrapResultEnvelope(result);
  if (unwrapped === null || unwrapped === undefined) return null;
  const classified = classifyValue(unwrapped);
  return classified.kind === "empty" ? null : classified;
}

/** A plain one-line representation of any `WorkflowValue`, for summaries and compact lists. */
export function workflowValueText(value: WorkflowValue): string {
  switch (value.kind) {
    case "text":
      return value.text;
    case "prose":
      return workflowOneLine(value.text) || value.text.trim();
    case "html":
      return "HTML";
    case "number":
      return String(value.value);
    case "boolean":
      return value.value ? "yes" : "no";
    case "link":
      return value.path ? `${value.host}${value.path}` : value.host;
    case "thread":
      return value.threadId;
    case "time":
      return value.iso;
    case "id":
      return value.text;
    case "empty":
      return "none";
    case "list": {
      const total = value.items.length + value.more;
      if (value.items.every(isScalarWorkflowValue) && value.more === 0 && value.items.length <= 4) {
        const joined = value.items.map(workflowValueText).join(", ");
        if (joined.length <= 60) return joined;
      }
      return total === 1 ? "1 item" : `${total} items`;
    }
    case "table": {
      const total = value.rows.length + value.more;
      return total === 1 ? "1 item" : `${total} items`;
    }
    case "group":
      return value.fields
        .slice(0, 3)
        .map((field) => `${field.label}: ${workflowValueText(field.value)}`)
        .join(" · ");
  }
}

/** A run's result as lines a person can read: a sentence, or the fields of an object. */
export function workflowResultLines(
  result: WorkflowRun["result"],
): ReadonlyArray<{ readonly label: string | null; readonly value: string }> {
  const value = workflowResultValue(result);
  if (value === null) return [];
  if (value.kind === "group") {
    return value.fields.map((field) => ({
      label: field.label,
      value: workflowValueText(field.value),
    }));
  }
  return [{ label: null, value: workflowValueText(value) }];
}

// A step this short is bookkeeping between the parts of a run that take time.
const QUICK_STEP_MS = 1_000;

export interface WorkflowBeat {
  readonly kind: WorkflowStep["kind"] | "run";
  readonly name: string;
  readonly status: WorkflowStep["status"];
  readonly attempts: number;
  /** A failure's reason, or when a sleep wakes. */
  readonly detail: string | null;
  /** What it produced: a value, an agent's data or reply, the answer to a question. */
  readonly result: WorkflowStep["result"];
  /** What an agent said in closing, when its result is data. */
  readonly said: string | null;
  /** For a step queued for a place in a pool, how many are ahead of it. */
  readonly ahead: number | undefined;
  readonly startMs: number;
  /** When it ended, or `nowMs` while it is under way. */
  readonly endMs: number;
  readonly thread: { readonly threadId: string; readonly environmentId: string | null } | null;
  /** The run this step invoked and waited for. */
  readonly childRun: WorkflowRun | null;
  /** Another beat was under way at the same time. */
  readonly parallel: boolean;
}

export interface WorkflowQuickSteps {
  readonly kind: "quick";
  readonly steps: ReadonlyArray<WorkflowStep>;
  readonly startMs: number;
  readonly endMs: number;
}

export type WorkflowTimelineRow = WorkflowBeat | WorkflowQuickSteps;

export interface WorkflowTimeline {
  readonly rows: ReadonlyArray<WorkflowTimelineRow>;
  readonly startMs: number;
  readonly endMs: number;
}

/**
 * A run's steps as the story of the run: what took time or involved someone is a beat, and the
 * quick steps between two beats fold into one row, since a journal of them hides where the run
 * is. An invoked run takes the place of the two steps that started and awaited it.
 */
export function buildWorkflowTimeline(input: {
  readonly run: Pick<WorkflowRun, "runId" | "startedAt" | "endedAt">;
  readonly steps: ReadonlyArray<WorkflowStep>;
  readonly children: ReadonlyArray<WorkflowRun>;
  readonly nowMs: number;
}): WorkflowTimeline {
  const childByStep = new Map(
    input.children
      .filter((child) => child.parentRunId === input.run.runId && child.parentStep !== null)
      .map((child) => [child.parentStep, child] as const),
  );
  const startMs = Date.parse(input.run.startedAt);
  // A caller's clock can be a minute old. Now is never before anything the run has done.
  const nowMs = Math.max(
    input.nowMs,
    startMs,
    ...input.steps.map((step) => Date.parse(step.endedAt ?? step.startedAt)),
  );
  const endMs = input.run.endedAt === null ? nowMs : Date.parse(input.run.endedAt);
  const rows: WorkflowTimelineRow[] = [];
  const beats: WorkflowBeat[] = [];
  let quick: WorkflowStep[] = [];
  const flush = () => {
    if (quick.length === 0) return;
    rows.push({
      kind: "quick",
      steps: quick,
      startMs: Date.parse(quick[0]!.startedAt),
      endMs: Date.parse(quick.at(-1)!.endedAt ?? quick.at(-1)!.startedAt),
    });
    quick = [];
  };
  for (const step of input.steps) {
    // The step that started an invoked run is told by the wait that follows it.
    if (step.kind === "step" && step.name.endsWith("/start")) {
      if (childByStep.has(step.name.slice(0, -"/start".length))) continue;
    }
    const stepStart = Date.parse(step.startedAt);
    const stepEnd = step.endedAt === null ? nowMs : Date.parse(step.endedAt);
    const childRun = step.kind === "wait" ? (childByStep.get(step.name) ?? null) : null;
    // A place given at once is bookkeeping too; a wait for one is a beat.
    const isBeat =
      (step.kind !== "step" && step.kind !== "queue") ||
      step.status !== "completed" ||
      step.attempts > 1 ||
      stepEnd - stepStart >= QUICK_STEP_MS;
    if (!isBeat) {
      quick.push(step);
      continue;
    }
    flush();
    const beat: WorkflowBeat = {
      kind: childRun === null ? step.kind : "run",
      name: step.name,
      status: step.status,
      attempts: step.attempts,
      detail: step.detail,
      result: step.result,
      said: step.said,
      ahead: step.ahead,
      startMs: stepStart,
      endMs: Math.max(stepStart, stepEnd),
      thread:
        step.threadId === null
          ? null
          : { threadId: step.threadId, environmentId: step.environmentId },
      childRun,
      parallel: false,
    };
    beats.push(beat);
    rows.push(beat);
  }
  flush();
  const overlaps = (left: WorkflowBeat, right: WorkflowBeat) =>
    left !== right && left.startMs < openEnd(right) && right.startMs < openEnd(left);
  return {
    rows: rows.map((row) =>
      row.kind === "quick"
        ? row
        : { ...row, parallel: beats.some((other) => overlaps(row, other)) },
    ),
    startMs,
    endMs: Math.max(endMs, ...beats.map((beat) => beat.endMs), startMs + 1),
  };
}

/** When a beat stops overlapping what starts after it: one still under way never does. */
const openEnd = (beat: WorkflowBeat) =>
  beat.status === "running" ? Number.POSITIVE_INFINITY : beat.endMs;

/** What a person answered a question with, when a step's result is such an answer. */
export function workflowAnswer(result: WorkflowStep["result"]): {
  readonly choice: string;
  readonly reason: string | null;
  /** The client, tool or agent thread that answered, by name; null on an answer kept before this. */
  readonly answeredBy: string | null;
  /** The client session that answered; null for a tool, an agent, or an answer kept before this. */
  readonly answeredBySession: string | null;
  readonly answeredAt: string | null;
} | null {
  const choice = field(result, "choice");
  return typeof choice === "string"
    ? {
        choice,
        reason: text(field(result, "reason")),
        answeredBy: text(field(result, "answeredBy")),
        answeredBySession: text(field(result, "answeredBySession")),
        answeredAt: text(field(result, "answeredAt")),
      }
    : null;
}

/** Who withdrew a question unanswered, and why, when a step's result says so. */
export function workflowWithdrawal(
  result: WorkflowStep["result"],
): { readonly by: string; readonly reason: string | null } | null {
  const withdrawn = field(result, "withdrawn");
  const by = field(withdrawn, "by");
  const reason = field(withdrawn, "reason");
  return typeof by === "string"
    ? { by, reason: typeof reason === "string" && reason.trim() !== "" ? reason : null }
    : null;
}

/**
 * Whether the client whose session on the run's environment is `sessionId` gave `answer`. Decided
 * by session, never by name: two browsers share "Chrome on Linux" and every phone its app's name.
 */
export const isOwnWorkflowAnswer = (
  answer: { readonly answeredBySession: string | null },
  sessionId: string | null | undefined,
): boolean => answer.answeredBySession !== null && answer.answeredBySession === sessionId;

/** Steps that were under way at the same time, shown side by side. */
export interface WorkflowTogether {
  readonly kind: "together";
  readonly beats: ReadonlyArray<WorkflowBeat>;
}

export type WorkflowFeedRow = WorkflowTimelineRow | WorkflowTogether;

/**
 * The timeline as it is read: beats that overlapped become one row, so two reviewers at once look
 * like two reviewers at once and not like one after the other.
 */
export function buildWorkflowFeed(timeline: WorkflowTimeline): ReadonlyArray<WorkflowFeedRow> {
  const rows: WorkflowFeedRow[] = [];
  let together: WorkflowBeat[] = [];
  let until = 0;
  const flush = () => {
    if (together.length === 1) rows.push(together[0]!);
    else if (together.length > 1) rows.push({ kind: "together", beats: together });
    together = [];
  };
  for (const row of timeline.rows) {
    if (row.kind === "quick") {
      flush();
      rows.push(row);
      continue;
    }
    if (together.length > 0 && row.parallel && row.startMs < until) {
      together.push(row);
      until = Math.max(until, openEnd(row));
      continue;
    }
    flush();
    together = [row];
    until = openEnd(row);
  }
  flush();
  return rows;
}

/** The steps of a feed that take a place in the run's flow: every beat, in order. */
const beatsOf = (rows: ReadonlyArray<WorkflowFeedRow>) =>
  rows.flatMap((row) => (row.kind === "quick" ? [] : row.kind === "together" ? row.beats : [row]));

/**
 * The step a paused run stopped at: the last that failed, unless the run went on after it, since
 * then the workflow caught that failure. Null when the run is not paused at a step.
 */
export function workflowPausedBeat(
  rows: ReadonlyArray<WorkflowFeedRow>,
  status: WorkflowRun["status"],
): WorkflowBeat | null {
  if (status !== "paused") return null;
  const failed = beatsOf(rows).findLast((beat) => beat.status === "failed");
  if (failed === undefined) return null;
  const wentOn = rows.some((row) =>
    row.kind === "together"
      ? row.beats.some((beat) => beat !== failed && beat.startMs >= failed.endMs)
      : row !== failed && row.startMs >= failed.endMs,
  );
  return wentOn ? null : failed;
}

/**
 * Which part of a run's flow to open on: what waits on a person, then where it failed, then how
 * it ended, then what is under way. Keys are `step:<name>`, `question:<name>`, `pause` and `end`.
 */
export function workflowFlowFocus(input: {
  readonly rows: ReadonlyArray<WorkflowFeedRow>;
  readonly status: WorkflowRun["status"];
  readonly ended: boolean;
  /** The names of the questions that wait on a person. */
  readonly questions: ReadonlyArray<string>;
}): string | null {
  const beats = beatsOf(input.rows);
  const asked = input.questions[0];
  if (asked !== undefined) {
    const at = beats.find(
      (beat) =>
        beat.kind === "ask" && beat.status === "running" && input.questions.includes(beat.name),
    );
    return at === undefined ? `question:${asked}` : `step:${at.name}`;
  }
  if (input.status === "paused") {
    const failed = workflowPausedBeat(input.rows, input.status);
    return failed === null ? "pause" : `step:${failed.name}`;
  }
  if (input.ended) return "end";
  const last = beats.findLast((beat) => beat.status === "running") ?? beats.at(-1);
  return last === undefined ? null : `step:${last.name}`;
}

const FACT_LENGTH = 48;
const FACTS_SHOWN = 6;
// A string this long is the agent talking, not a fact about its work.
const PROSE_LENGTH = 80;

const words = (key: string) =>
  key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .toLowerCase();

function factValue(value: unknown): string | null {
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") {
    const text = value.trim();
    return text !== "" && text.length <= FACT_LENGTH && !text.includes("\n") ? text : null;
  }
  if (Array.isArray(value) && value.length > 0 && value.length <= 4) {
    const parts = value.map(factValue);
    const joined = parts.join(", ");
    return parts.every((part) => part !== null) && joined.length <= FACT_LENGTH ? joined : null;
  }
  return null;
}

/**
 * What an agent step has to say for itself: its words, and the short facts of its result. With no
 * closing words kept, the longest piece of prose in the result stands in for them.
 */
export function workflowAgentSummary(beat: Pick<WorkflowBeat, "result" | "said">): {
  readonly said: string | null;
  readonly facts: ReadonlyArray<{ readonly label: string; readonly value: string }>;
} {
  const { result } = beat;
  const kept = beat.said?.trim() ?? "";
  if (typeof result === "string") {
    return { said: kept !== "" ? kept : result.trim() === "" ? null : result.trim(), facts: [] };
  }
  if (result === null || typeof result !== "object" || Array.isArray(result)) {
    return { said: kept === "" ? null : kept, facts: [] };
  }
  const entries = Object.entries(result);
  const prose =
    kept !== ""
      ? null
      : (entries
          .filter(
            (entry): entry is [string, string] =>
              typeof entry[1] === "string" && entry[1].trim().length >= PROSE_LENGTH,
          )
          .slice()
          .sort((left, right) => right[1].length - left[1].length)[0] ?? null);
  return {
    said: kept !== "" ? kept : (prose?.[1].trim() ?? null),
    facts: entries
      .flatMap(([key, value]) => {
        const text = factValue(value);
        return text === null ? [] : [{ label: words(key), value: text }];
      })
      .slice(0, FACTS_SHOWN),
  };
}

/**
 * The start of what an agent said, cut where a paragraph ends so no markup is left half open.
 * Null when all of it fits.
 */
export function workflowSaidStart(said: string, limit: number): string | null {
  const normalized = said.replace(/\r\n?/g, "\n");
  if (normalized.length <= limit) return null;
  // A blank line inside a fenced code block does not end a paragraph.
  const parts = normalized.split(/(\n{2,})/);
  const paragraphs: string[] = [];
  let fence: string | null = null;
  for (let index = 0; index < parts.length; index += 2) {
    const part = parts[index]!;
    if (fence === null) paragraphs.push(part);
    else paragraphs[paragraphs.length - 1] += `${parts[index - 1]}${part}`;
    for (const line of part.split("\n")) {
      const [, marker, rest = ""] = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line) ?? [];
      if (marker === undefined) continue;
      if (fence === null) {
        if (!(marker[0] === "`" && rest.includes("`"))) fence = marker;
      } else if (marker.startsWith(fence) && rest.trim() === "") {
        fence = null;
      }
    }
  }
  let kept = paragraphs[0]!;
  for (const paragraph of paragraphs.slice(1)) {
    if (kept.length + paragraph.length + 2 > limit) break;
    kept = `${kept}\n\n${paragraph}`;
  }
  // One paragraph that runs on is cut at a word, which can still split markup but not a word.
  // Text with no space before the limit, such as Chinese, is cut at the limit, never inside a
  // character such as a flag or joined emoji.
  if (kept.length > limit * 2) {
    const space = kept.lastIndexOf(" ", limit);
    if (space > 0) {
      kept = `${kept.slice(0, space)}…`;
    } else {
      const characters = Array.from(kept.slice(0, Math.max(0, Math.ceil(limit)) + 2));
      let end = 0;
      for (let units = 0; units + characters[end]!.length <= limit; end++) {
        units += characters[end]!.length;
      }
      kept = `${characters.slice(0, graphemeCutIndex(characters, end)).join("")}…`;
    }
  }
  return kept === normalized ? null : kept;
}

const decodeIssueAddress = Schema.decodeUnknownOption(WorkflowIssueAddress);
const decodePullRequestAddress = Schema.decodeUnknownOption(WorkflowPullRequestAddress);

/** A reference's issue, when it is one and its address reads as one. */
export function workflowReferenceIssue(reference: WorkflowRunSubject): IssueRef | null {
  return reference.kind === WorkflowReferenceKind.issue
    ? Option.getOrNull(decodeIssueAddress(reference.address))
    : null;
}

/** A reference's pull request, when it is one and its address reads as one. */
export function workflowReferencePullRequest(reference: WorkflowRunSubject): PullRequestRef | null {
  return reference.kind === WorkflowReferenceKind.pullRequest
    ? Option.getOrNull(decodePullRequestAddress(reference.address))
    : null;
}

/** A reference's thread, when it is one, in the run's own environment. */
export function workflowReferenceThreadId(reference: WorkflowRunSubject): string | null {
  const threadId = field(reference.address, "threadId");
  return reference.kind === WorkflowReferenceKind.thread && typeof threadId === "string"
    ? threadId
    : null;
}

/**
 * What a reference is called in a chip: `#412` for an issue or pull request on a git host, a
 * tracker's own key such as `ENG-12`, and otherwise the title, or the host of its web address.
 */
export function workflowReferenceLabel(reference: WorkflowRunSubject): string {
  const pullRequest = workflowReferencePullRequest(reference);
  if (pullRequest !== null) return `#${pullRequest.number}`;
  const issue = workflowReferenceIssue(reference);
  if (issue !== null) return /^\d+$/.test(issue.key) ? `#${issue.key}` : issue.key;
  if (reference.title !== "") return reference.title;
  const url = reference.url === null ? null : parseUrl(reference.url);
  return url?.host ?? reference.kind;
}

/** The references a step touched, in the order the run first touched them. */
export function workflowStepReferences(
  references: ReadonlyArray<WorkflowRunReference>,
  step: string,
): ReadonlyArray<WorkflowRunReference> {
  return references.filter((reference) => reference.steps.includes(step));
}

const tenthFormats = new Map<string | undefined, Intl.NumberFormat>();

/**
 * A step's time in one shape down a column: 0.3s, 9.7s, 12s, then minutes. `locale` is the app's
 * formatting locale; `undefined` follows the host's, like `Intl`.
 */
export function workflowStepTime(
  ms: number,
  resolve: M = mSource,
  locale: string | undefined,
): string {
  if (ms < 9_950 && ms % 1000 !== 0) {
    let format = tenthFormats.get(locale);
    if (!format) {
      format = new Intl.NumberFormat(locale, {
        minimumFractionDigits: 1,
        maximumFractionDigits: 1,
      });
      tenthFormats.set(locale, format);
    }
    // Round with toFixed first: Intl rounds 1.45 up to 1.5, where the column has always read 1.4.
    const seconds = format.format(Number((Math.max(ms, 100) / 1000).toFixed(1)));
    return resolve(msg`${{ seconds }}s`);
  }
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return resolve(msg`${{ seconds }}s`);
  const hours = Math.floor(seconds / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  const remSeconds = seconds % 60;
  if (hours > 0) {
    return minutes > 0 ? resolve(msg`${{ hours }}h ${{ minutes }}m`) : resolve(msg`${{ hours }}h`);
  }
  return remSeconds > 0
    ? resolve(msg`${{ minutes }}m ${{ seconds: remSeconds }}s`)
    : resolve(msg`${{ minutes }}m`);
}

function stripMarkdownLinks(text: string): string {
  const scan = markdownLinkDestinationScanner(text);
  const brackets = /\\[!\\[\]]|!\[|[[\]]/g;
  const openers: Array<{ index: number; image: boolean; linkGeneration: number }> = [];
  const matchedOpeners = new Set<number>();
  const destinationEnds = new Map<number, number>();
  let linkGeneration = 0;
  for (let match = brackets.exec(text); match; match = brackets.exec(text)) {
    if (match[0].endsWith("[") && !match[0].startsWith("\\")) {
      const image = match[0] === "![";
      openers.push({ index: match.index, image, linkGeneration });
      continue;
    }
    if (match[0] !== "]") continue;
    const opener = openers.pop();
    if (opener === undefined) continue;
    if (!opener.image && opener.linkGeneration !== linkGeneration) continue;
    const dest = scan(match.index + 1);
    if (dest === null) continue;
    // A link deactivates all earlier link openers, even across image boundaries.
    if (!opener.image) linkGeneration += 1;
    matchedOpeners.add(opener.index);
    destinationEnds.set(match.index, dest.end);
    brackets.lastIndex = dest.end;
  }
  if (matchedOpeners.size === 0) return text;

  let out = "";
  let cursor = 0;
  let labelDepth = 0;
  for (let match = brackets.exec(text); match; match = brackets.exec(text)) {
    const index = match.index;
    const end = destinationEnds.get(index);
    if (matchedOpeners.has(index)) {
      out += text.slice(cursor, index);
      cursor = brackets.lastIndex;
      labelDepth += 1;
    } else if (end !== undefined) {
      out += text.slice(cursor, index);
      cursor = end;
      brackets.lastIndex = end;
      labelDepth -= 1;
    } else if (labelDepth > 0 && match[0].startsWith("\\")) {
      out += text.slice(cursor, index) + match[0][1];
      cursor = brackets.lastIndex;
    }
  }
  return out + text.slice(cursor);
}

/**
 * The first prose sentence of a reply, as one line of plain text: headings, tables, and fenced
 * code blocks are skipped; indented text is a fallback. List marks, code, emphasis, and links read as words.
 * Code keeps its text, and an underscore inside a word, as in snake_case, is not emphasis.
 */
export function workflowOneLine(text: string): string {
  let fence: string | null = null;
  let fenceQuoteDepth = 0;
  let indented: string | undefined;
  const line =
    text
      .split(/\r\n?|\n/)
      .find((candidate) => {
        const quote = /^(?: {0,3}>[ \t]?)+/.exec(candidate)?.[0] ?? "";
        const quoteDepth = quote.replace(/[^>]/g, "").length;
        const content = candidate.slice(quote.length);
        const [, marker, rest] = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(content) ?? [];
        if (quoteDepth < fenceQuoteDepth) fence = null;
        if (fence !== null) {
          if (
            quoteDepth === fenceQuoteDepth &&
            marker?.startsWith(fence) &&
            /^[ \t]*$/.test(rest ?? "")
          ) {
            fence = null;
          }
          return false;
        }
        if (marker !== undefined && !(marker[0] === "`" && rest?.includes("`"))) {
          fence = marker;
          fenceQuoteDepth = quoteDepth;
          return false;
        }
        if (
          /^\s*$/.test(content) ||
          /^ {0,3}#{1,6}(?:[ \t]|$)/.test(content) ||
          /^[ \t]*\|/.test(candidate)
        )
          return false;
        if (!/^(?: {4}| {0,3}\t)/.test(content)) return true;
        indented ??= candidate;
        return false;
      })
      ?.trim() ??
    indented?.trim() ??
    "";
  const code: string[] = [];
  const stripped = line
    .replace(/^(?:>\s*)+/, "")
    .replace(/^([-*]|\d+\.)\s+/, "")
    .replace(/(`+)(.+?)\1(?!`)/g, (_, _ticks, inner: string) => `\0${code.push(inner) - 1}\0`);
  const plain = stripMarkdownLinks(stripped)
    .replace(/(?<![\p{L}\p{M}\p{N}_/])(__|_)(\S(?:.*?\S)?)\1(?![\p{L}\p{M}\p{N}_/])/gu, "$2")
    // A glob star is not an emphasis delimiter: none opens beside a path separator or as `*.ext`,
    // and none closes after a separator, so `src/**/*.ts` and `*.ts,*.tsx` stay as written.
    .replace(
      /(?<![/\\*])(?!\*\.[\p{L}\p{N}_{*])(\*{1,3})(?![*/])(\S(?:.*?\S)??)(?<![/\\*])\1(?!\*)/gu,
      "$2",
    );
  // CJK sentences end in full-width marks with no space after them, before any closing quote.
  // Code is still a placeholder here, so its punctuation never ends the sentence.
  const end = /(?<!(?:^|\s)["'“‘])[.!?]["'”’]?(?=\s|$)|[。！？]["'”’）」』]?/.exec(plain);
  const sentence = end === null ? plain : plain.slice(0, end.index + end[0].length);
  return sentence.replace(/\0(\d+)\0/g, (match, index: string) => code[Number(index)] ?? match);
}

/**
 * What asks a server for the runs about a pull request: its web address and its reference, with
 * the host that address names when the reference has none, as the server keeps subjects by host.
 */
export function workflowRunsAboutPullRequest(
  ref: Pick<PullRequestRef, "projectId" | "repository" | "number"> & {
    readonly host?: string | undefined;
  },
  url: string,
): WorkflowRunsAboutInput {
  const host = ref.host === undefined || ref.host === "" ? parseUrl(url)?.hostname : ref.host;
  return {
    subject: url,
    pullRequest: {
      projectId: ref.projectId,
      repository: ref.repository,
      number: ref.number,
      ...(host === undefined || host === "" ? {} : { host }),
    },
  };
}

/**
 * What asks a server for the runs about an issue: its web address and its reference, with the
 * host the issue was read from when the reference has none.
 */
export function workflowRunsAboutIssue(
  ref: Pick<IssueRef, "projectId" | "tracker" | "scope" | "key"> & {
    readonly host?: string | undefined;
  },
  detail: { readonly url: string; readonly host: string },
): WorkflowRunsAboutInput {
  const host = ref.host === undefined || ref.host === "" ? detail.host : ref.host;
  return {
    subject: detail.url,
    issue: {
      projectId: ref.projectId,
      tracker: ref.tracker,
      scope: ref.scope,
      key: ref.key,
      ...(host === "" ? {} : { host }),
    },
  };
}

export {
  buildWorkflowRunTree,
  workflowTreeAncestorsOf,
  workflowTreeLivePath,
  workflowTreeSummaryLine,
  type WorkflowJumpTarget,
  type WorkflowRunTree,
  type WorkflowTreeCycleNode,
  type WorkflowTreeCycleRound,
  type WorkflowTreeForkNode,
  type WorkflowTreeLane,
  type WorkflowTreeLivePath,
  type WorkflowTreeLoopIteration,
  type WorkflowTreeLoopNode,
  type WorkflowTreeNode,
  type WorkflowTreePoolWait,
  type WorkflowTreeQuickNode,
  type WorkflowTreeSectionNode,
  type WorkflowTreeStepNode,
  type WorkflowTreeSummary,
} from "./workflowTree.ts";
