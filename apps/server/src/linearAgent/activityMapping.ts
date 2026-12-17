/** Pure mapping from J4 thread and pipeline state to Linear agent activities. */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A stable activity id is a hash of session and sequence.
import * as NodeCrypto from "node:crypto";
import type {
  OrchestrationV2PlanStep,
  OrchestrationV2TurnItem,
  PipelineRun,
  ProviderApprovalOption,
} from "@t3tools/contracts";
import type { AgentPlanItem } from "@t3tools/issue-tracker-linear/server/LinearAgentApi";

import type { PendingElicitation } from "./LinearAgentStore.ts";

// oxlint-disable-next-line t3code/no-em-dash-copy -- The brief fixes this exact text for Linear.
const TRUNCATION_NOTE = "… (truncated — full transcript in J4 Code)";
const LIMITS = { parameter: 300, result: 2_000, thought: 2_000, response: 20_000 } as const;

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - TRUNCATION_NOTE.length)).trimEnd()}${TRUNCATION_NOTE}`;
}

/** A UUID derived from session and sequence, so a retried write names the same activity. */
export function activityId(sessionId: string, seq: number): string {
  const hex = NodeCrypto.createHash("sha256").update(`${sessionId}:${seq}`).digest("hex");
  const variant = ((Number.parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export type MappedActivity = {
  readonly content: Readonly<Record<string, unknown>>;
  readonly ephemeral?: boolean;
  readonly signal?: "select";
  readonly signalMetadata?: Readonly<Record<string, unknown>>;
};

export const thought = (body: string, ephemeral = false): MappedActivity => ({
  content: { type: "thought", body: truncate(body, LIMITS.thought) },
  ...(ephemeral ? { ephemeral: true } : {}),
});
export const response = (body: string): MappedActivity => ({
  content: { type: "response", body: truncate(body, LIMITS.response) },
});
export const errorActivity = (body: string): MappedActivity => ({
  content: { type: "error", body: truncate(body, LIMITS.response) },
});

export function selectActivity(
  body: string,
  options: ReadonlyArray<{ readonly label: string; readonly value: string }>,
): MappedActivity {
  return {
    content: { type: "elicitation", body: truncate(body, LIMITS.thought) },
    signal: "select",
    // Linear posts the picked value back as the user's reply, so it shows the label, not an id;
    // `matchOption` maps the label back to the value kept on the pending question.
    signalMetadata: {
      options: options.map((option) => ({ label: option.label, value: option.label })),
    },
  };
}

/**
 * Linear sends the picked label back as the reply, so no two labels may match, ignoring case.
 * A repeated label takes its detail, then a number; `reserved` labels are taken already.
 */
export function distinctLabels(
  options: ReadonlyArray<{
    readonly label: string;
    readonly value: string;
    readonly detail?: string;
  }>,
  reserved: ReadonlyArray<string> = [],
): Array<{ label: string; value: string }> {
  const key = (label: string) => label.trim().toLowerCase();
  const counts = new Map<string, number>();
  for (const option of options) {
    counts.set(key(option.label), (counts.get(key(option.label)) ?? 0) + 1);
  }
  const taken = new Set(reserved.map(key));
  return options.map(({ label, value, detail }) => {
    const repeated = (counts.get(key(label)) ?? 0) > 1 || taken.has(key(label));
    let unique = repeated && detail !== undefined ? `${label} (${detail})` : label;
    for (let n = 2; taken.has(key(unique)); n += 1) unique = `${label} (${n})`;
    taken.add(key(unique));
    return { label: unique, value };
  });
}

/** A short label is cut with a plain ellipsis; the long note would swamp it. */
function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

const oneLine = (text: string) => text.replace(/\s+/gu, " ").trim();

/** The reasoning of a finished thought item, as an ephemeral thought. */
export function thoughtFromReasoning(
  item: Extract<OrchestrationV2TurnItem, { type: "reasoning" }>,
): MappedActivity | null {
  const body = item.text.trim();
  return body === "" || item.streaming ? null : thought(body, true);
}

const TOOL_TYPES = new Set([
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
]);
const FINISHED = new Set(["completed", "failed", "cancelled", "interrupted"]);

const isToolItem = (item: OrchestrationV2TurnItem) => TOOL_TYPES.has(item.type);
const isFinished = (item: OrchestrationV2TurnItem) => FINISHED.has(item.status);

function stringify(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** Tool output arrives as ACP content blocks; show their text rather than the JSON envelope. */
function toolOutputText(value: unknown): string {
  let parsed = value;
  if (typeof value === "string" && value.startsWith("[")) {
    try {
      parsed = JSON.parse(value);
    } catch {
      return value;
    }
  }
  if (Array.isArray(parsed)) {
    const texts = parsed.flatMap((block: unknown) => {
      const inner =
        typeof block === "object" && block !== null ? Reflect.get(block, "content") : null;
      const text = typeof inner === "object" && inner !== null ? Reflect.get(inner, "text") : null;
      return typeof text === "string" ? [text] : [];
    });
    if (texts.length > 0) return texts.join("\n");
  }
  return stringify(value);
}

/** A finished tool call: its title as a present-tense verb, a short input and the truncated result. */
export function actionFromItem(item: OrchestrationV2TurnItem): MappedActivity | null {
  if (!isToolItem(item) || !isFinished(item)) return null;
  let action: string;
  let parameter = "";
  let result = "";
  switch (item.type) {
    case "command_execution":
      action = item.title?.trim() || "Running command";
      parameter = item.input;
      result = item.output ?? "";
      if (item.exitCode !== undefined && item.exitCode !== 0) {
        result = `Exit code ${item.exitCode}\n${result}`.trim();
      }
      break;
    case "file_change":
      action = item.title?.trim() || "Editing file";
      parameter = item.fileName;
      result =
        item.additions !== undefined || item.deletions !== undefined
          ? `+${item.additions ?? 0} −${item.deletions ?? 0}`
          : "";
      break;
    case "file_search":
      action = item.title?.trim() || "Searching files";
      parameter = item.pattern ?? "";
      result = (item.results ?? [])
        .slice(0, 20)
        .map((entry) => entry.fileName + (entry.line === undefined ? "" : `:${entry.line}`))
        .join("\n");
      break;
    case "web_search":
      action = item.title?.trim() || "Searching the web";
      parameter = (item.patterns ?? []).join(", ");
      result = (item.results ?? [])
        .slice(0, 10)
        .map((entry) => entry.title ?? entry.url ?? "")
        .filter((line) => line !== "")
        .join("\n");
      break;
    case "dynamic_tool":
      action = item.title?.trim() || item.toolName?.trim() || "Using a tool";
      parameter = stringify(item.input);
      result = toolOutputText(item.output);
      break;
    default:
      return null;
  }
  const failed = item.status !== "completed";
  const body = failed && result === "" ? `(${item.status})` : result;
  return {
    content: {
      type: "action",
      action: clip(oneLine(action), 100),
      parameter: truncate(oneLine(parameter), LIMITS.parameter),
      ...(body === "" ? {} : { result: truncate(body, LIMITS.result) }),
    },
  };
}

const TODO_STATUS: Record<OrchestrationV2PlanStep["status"], AgentPlanItem["status"]> = {
  pending: "pending",
  running: "inProgress",
  completed: "completed",
};

export function planFromTodos(steps: ReadonlyArray<OrchestrationV2PlanStep>): AgentPlanItem[] {
  return steps.map((step) => ({
    content: truncate(step.text, 300),
    status: TODO_STATUS[step.status],
  }));
}

/** The list items of a proposed plan; the whole text as one item when it has no list. */
export function planFromMarkdown(markdown: string): AgentPlanItem[] {
  const items = markdown
    .split("\n")
    .map((line) => /^\s*(?:[-*]|\d+[.)])\s+(.*\S)\s*$/u.exec(line)?.[1])
    .filter((line): line is string => line !== undefined);
  const content = items.length > 0 ? items : [oneLine(markdown).slice(0, 300)];
  return content
    .filter((entry) => entry !== "")
    .map((entry) => ({ content: truncate(entry, 300), status: "pending" }));
}

const APPROVE: Record<string, string> = {
  accept: "Approve",
  acceptForSession: "Approve for session",
  acceptAlways: "Always approve",
  decline: "Decline",
  cancel: "Cancel",
};

/** Approve / Decline, plus "Approve for session" when the provider offers it. */
export function approvalOptions(
  options: ReadonlyArray<ProviderApprovalOption> | undefined,
): Array<{ label: string; value: string }> {
  const offered = new Set((options ?? []).map((option) => option.decision));
  const result = [{ label: APPROVE["accept"]!, value: "accept" }];
  if (offered.has("acceptForSession")) {
    result.push({ label: APPROVE["acceptForSession"]!, value: "acceptForSession" });
  }
  result.push({ label: APPROVE["decline"]!, value: "decline" });
  return result;
}

export const GATE_OPTIONS = [
  { label: "Continue", value: "continue" },
  { label: "Skip step", value: "skip" },
  { label: "Cancel run", value: "cancel" },
] as const;
export const ESCALATION_OPTIONS = [
  { label: "Retry", value: "retry" },
  { label: "Skip", value: "skip" },
  { label: "Cancel", value: "cancel" },
] as const;

/** Which option a reply picked: by value, or by label ignoring case. Null for free text. */
export function matchOption(
  pending: Pick<PendingElicitation, "options">,
  reply: string,
): string | null {
  const text = reply.trim().toLowerCase();
  if (text === "") return null;
  const hit = pending.options.find(
    (option) => option.value.toLowerCase() === text || option.label.toLowerCase() === text,
  );
  return hit?.value ?? null;
}

export function repeatQuestion(options: ReadonlyArray<{ readonly label: string }>): string {
  return `Please pick one of: ${options.map((option) => option.label).join(", ")}.`;
}

const STEP_STATUS: Record<string, AgentPlanItem["status"]> = {
  pending: "pending",
  running: "inProgress",
  completed: "completed",
  failed: "inProgress",
  stopped: "inProgress",
  skipped: "canceled",
  cancelled: "canceled",
};

export function planFromPipelineRun(run: PipelineRun): AgentPlanItem[] {
  return run.steps.map((step) => ({
    content: truncate(run.definition.steps[step.index]?.name ?? step.stepId, 300),
    // A cancelled run never reaches its remaining steps.
    status:
      run.status === "cancelled" && step.status === "pending"
        ? "canceled"
        : (STEP_STATUS[step.status] ?? "pending"),
  }));
}

export const stepHeader = (index: number, total: number, name: string) =>
  `▶ Step ${index + 1}/${total}: ${name}`;

export function pipelineSummary(run: PipelineRun, prUrls: ReadonlyArray<string>): string {
  const lines = run.steps.map((step) => {
    const name = run.definition.steps[step.index]?.name ?? step.stepId;
    const mark = step.status === "completed" ? "✓" : step.status === "skipped" ? "↷" : "•";
    const output = step.outputPreview?.trim();
    return `${mark} **${name}**${output ? `\n${truncate(output, 1_200)}` : ""}`;
  });
  const links = prUrls.map((url) => `Pull request: ${url}`);
  return [`Pipeline **${run.definition.name}** finished.`, ...lines, ...links].join("\n\n");
}

const PIPELINE_LABEL = /^j4:pipeline\/(.+)$/iu;
const RUN_PIPELINE_TEXT = /\brun[ \t]+pipeline[ \t]+([^\n]+)/iu;
const RUN_TEXT = /\brun\s+([^\n.,;:!?]+)/iu;
const WORD_CHARACTER = /[\p{L}\p{N}_]/u;

export type ModeChoice =
  | { readonly kind: "chat" }
  | { readonly kind: "pipeline"; readonly pipelineId: string }
  | { readonly kind: "unknown"; readonly name: string };

/**
 * `j4:chat` label, then a `j4:pipeline/<name>` label, then "run <name>" text, then the default of
 * the issue's Linear project, then the team default, then chat. Names match ignoring case:
 * exactly, except that "run pipeline <name>" takes the longest name the rest of its line starts with.
 */
export function chooseMode(input: {
  readonly labels: ReadonlyArray<string>;
  readonly text: string;
  readonly pipelines: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  /** The default of the Linear project the issue belongs to, if it has one. */
  readonly projectPipelineId?: string | null | undefined;
  readonly defaultPipelineId: string | null;
}): ModeChoice {
  const byName = (name: string) =>
    input.pipelines.find((pipeline) => pipeline.name.toLowerCase() === name.trim().toLowerCase());
  if (input.labels.some((label) => label.trim().toLowerCase() === "j4:chat")) {
    return { kind: "chat" };
  }
  for (const label of input.labels) {
    const name = PIPELINE_LABEL.exec(label.trim())?.[1];
    if (name === undefined) continue;
    const found = byName(name);
    return found === undefined
      ? { kind: "unknown", name: name.trim() }
      : { kind: "pipeline", pipelineId: found.id };
  }
  // Only "run pipeline <name>" is unambiguous enough to ask about an unknown name; "run the tests" is chat.
  const rest = RUN_PIPELINE_TEXT.exec(input.text)?.[1]?.trim();
  if (rest !== undefined && rest !== "") {
    const lower = rest.toLowerCase();
    const found = input.pipelines
      .filter((pipeline) => {
        const name = pipeline.name.trim().toLowerCase();
        const next = lower.charAt(name.length);
        return name !== "" && lower.startsWith(name) && !WORD_CHARACTER.test(next);
      })
      .toSorted((a, b) => b.name.trim().length - a.name.trim().length)[0];
    if (found !== undefined) return { kind: "pipeline", pipelineId: found.id };
    const name = rest.split(/[.,;:!?]/u)[0]?.trim() ?? "";
    if (name !== "") return { kind: "unknown", name };
  }
  const requested = RUN_TEXT.exec(input.text)?.[1]?.trim();
  if (requested !== undefined && requested !== "") {
    const found = byName(requested);
    if (found !== undefined) return { kind: "pipeline", pipelineId: found.id };
  }
  const fallback = input.projectPipelineId ?? input.defaultPipelineId;
  if (fallback !== null) return { kind: "pipeline", pipelineId: fallback };
  return { kind: "chat" };
}
