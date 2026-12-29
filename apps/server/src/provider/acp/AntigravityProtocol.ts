import type {
  ProviderApprovalOption,
  ProviderUserInputAnswers,
} from "@t3tools/contracts/providerPolicy";
import type { UserInputQuestion } from "@t3tools/contracts/providerRuntime";
import { isWorkspaceImagePreviewPath } from "@t3tools/shared/filePreview";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import {
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
  MAX_TOOL_OUTPUT_IMAGES,
} from "@t3tools/shared/toolOutput";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as AcpWireSchema from "effect-acp/schema-v1";

import {
  ACP_RAW_INPUT_PATH_KEYS,
  acpChangedPathsOfToolCall,
} from "@t3tools/provider-acp/server/clientPolicy";
import type {
  AcpAdapterFlavor,
  AcpApprovalPresentation,
  AcpPromptSteerBoundary,
} from "@t3tools/provider-acp/server/adapter";
import { parseElicitationForm } from "@t3tools/provider-acp/server/elicitationForm";
import {
  extractMcpToolCallIdentity,
  extractPermissionFilePaths,
  type AcpPermissionRequest,
  type AcpToolCallState,
} from "@t3tools/provider-acp/server/runtimeModel";

import {
  ANTIGRAVITY_EDIT_DIFF_OMITTED,
  antigravityEditPatch,
  isAntigravitySnippetPatch,
  readAntigravityPreEditFile,
} from "./AntigravityEditLocation.ts";

const TOOL_TEXT_LIMIT = 8_000;
const TOOL_TEXT_TRUNCATED = "[Earlier output truncated]\n\n";
const COMMAND_LINE_TRUNCATED = "\n\n[Command truncated]";
const QUESTION_LABEL_LIMIT = 512;

const NativeToolFields = Schema.Struct({
  command: Schema.optional(Schema.String),
  CommandLine: Schema.optional(Schema.String),
  command_line: Schema.optional(Schema.String),
  commandLine: Schema.optional(Schema.String),
  cwd: Schema.optional(Schema.String),
  Cwd: Schema.optional(Schema.String),
  WorkingDirectory: Schema.optional(Schema.String),
  working_dir: Schema.optional(Schema.String),
  workingDir: Schema.optional(Schema.String),
  combinedOutput: Schema.optional(Schema.String),
  combined_output: Schema.optional(Schema.String),
  exitCode: Schema.optional(Schema.Int),
  exit_code: Schema.optional(Schema.Int),
  imagePath: Schema.optional(Schema.String),
});
const decodeNativeToolFields = Schema.decodeUnknownOption(NativeToolFields);
const decodeSingleAnswer = Schema.decodeUnknownOption(
  Schema.Union([Schema.String, Schema.Tuple([Schema.String])]),
);
const decodeToolCallContent = Schema.decodeUnknownOption(AcpWireSchema.ToolCallContent);

// agy keeps its own `schedule` call in progress until the wake fires, then replies by itself.
const ANTIGRAVITY_SCHEDULE_TITLES = new Set(["Run schedule", "Running schedule"]);

/**
 * The agent goes on running a command or a scheduled wake after its prompt ends, and replies by
 * itself when it finishes. A daemon may never finish.
 */
export function antigravityToolOutlivesPrompt(toolCall: AcpToolCallState): boolean {
  if (toolCall.title !== undefined && ANTIGRAVITY_SCHEDULE_TITLES.has(toolCall.title)) return true;
  return antigravityCommandOutlivesPrompt(toolCall);
}

/** A non-daemon command the agent awaits; unlike a schedule, it reports progress while it runs. */
export function antigravityCommandOutlivesPrompt(toolCall: AcpToolCallState): boolean {
  if (toolCall.title !== undefined && ANTIGRAVITY_SCHEDULE_TITLES.has(toolCall.title)) return false;
  const input = toolCall.data.rawInput;
  return toolCall.kind === "execute" && !(Predicate.isObject(input) && input.IsDaemon === true);
}

/** Native questions share the permission method, but their choices are not approvals. */
export function isAntigravityUserInputRequest(
  request: EffectAcpSchema.RequestPermissionRequest,
): boolean {
  return request.toolCall.toolCallId.startsWith("interaction_");
}

/** Copy truncated text so V8 cannot retain the original large string. */
const SECURITY_WARNING_META_KEY = "agy.security.warning";
const WARNING_TEXT_LIMIT = 512;
const decodeSecurityWarning = Schema.decodeUnknownOption(
  Schema.Struct({
    title: Schema.optional(Schema.String),
    message: Schema.optional(Schema.String),
  }),
);

/** Expose shell/web Allow Always _meta warnings as option text for both clients. */
function antigravitySecurityWarning(option: EffectAcpSchema.PermissionOption): string | undefined {
  const meta = option._meta;
  if (!Predicate.isObject(meta)) return undefined;
  const warning = Option.getOrUndefined(decodeSecurityWarning(meta[SECURITY_WARNING_META_KEY]));
  const text = warning?.message?.trim() || warning?.title?.trim();
  if (!text) return undefined;
  return text.length > WARNING_TEXT_LIMIT
    ? copyBoundedText(`${text.slice(0, WARNING_TEXT_LIMIT - 3)}...`)
    : text;
}

export function antigravityApprovalOptions(
  request: EffectAcpSchema.RequestPermissionRequest,
): ReadonlyArray<ProviderApprovalOption> {
  if (isAntigravityUserInputRequest(request)) return [];
  const options: ProviderApprovalOption[] = [];
  const optionWithKind = (kind: EffectAcpSchema.PermissionOption["kind"]) =>
    request.options.find((entry) => entry.kind === kind && entry.optionId.trim());
  const once = optionWithKind("allow_once");
  if (once) {
    options.push({ decision: "accept", label: "Allow once" });
  }
  const always = optionWithKind("allow_always");
  if (always) {
    const warning = antigravitySecurityWarning(always);
    options.push({
      decision: "acceptForSession",
      label: "Allow for this thread",
      ...(warning ? { warning } : {}),
    });
  }
  if (optionWithKind("reject_once")) {
    options.push({ decision: "decline", label: "Deny" });
  }
  options.push({ decision: "cancel", label: "Cancel" });
  return options;
}

function copyBoundedText(text: string): string {
  return Buffer.from(text, "utf16le").toString("utf16le");
}

function boundQuestionText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const prefix = text.slice(0, limit - 3).replace(/[\uD800-\uDBFF]$/u, "");
  return copyBoundedText(`${prefix}...`);
}

function questionLabel(option: EffectAcpSchema.PermissionOption): string {
  return boundQuestionText(option.name.trim() || option.optionId, QUESTION_LABEL_LIMIT);
}

export function extractAntigravityUserInputQuestion(
  request: EffectAcpSchema.RequestPermissionRequest,
): UserInputQuestion | undefined {
  if (!isAntigravityUserInputRequest(request) || request.options.length === 0) {
    return undefined;
  }
  const ids = new Set<string>();
  for (const option of request.options) {
    if (!option.optionId.trim() || ids.has(option.optionId)) {
      return undefined;
    }
    ids.add(option.optionId);
  }
  const question = request.toolCall.title?.trim() || "Choose an option.";
  return {
    id: request.toolCall.toolCallId,
    header: "Question",
    question: boundQuestionText(question, TOOL_TEXT_LIMIT),
    multiSelect: false,
    allowCustomAnswer: false,
    options: request.options.map((option) => ({
      value: option.optionId,
      label: questionLabel(option),
      description: questionLabel(option),
    })),
  };
}

const isAskQuestionForm = Schema.is(
  Schema.Struct({ properties: Schema.Record(Schema.String, Schema.Unknown) }),
);
const isAskQuestionField = Schema.is(
  Schema.Struct({ title: Schema.String, description: Schema.optional(Schema.String) }),
);
const isOtherField = Schema.is(
  Schema.Struct({ type: Schema.Literal("string"), title: Schema.Literal("Other") }),
);
const isAskQuestionChoiceEntry = Schema.is(
  Schema.Struct({
    const: Schema.String,
    title: Schema.optional(Schema.String),
    description: Schema.optional(Schema.String),
  }),
);
const ASK_QUESTION_ID = /^q\d+$/;

function rawAskQuestionChoiceEntries(property: unknown):
  | ReadonlyArray<{
      readonly const: string;
      readonly title?: string;
      readonly description?: string;
    }>
  | undefined {
  if (!Predicate.isObject(property)) return undefined;
  // Selection limits stay with the shared parser, which enforces them.
  if (property.minItems !== undefined || property.maxItems !== undefined) return undefined;
  const entries =
    property.type === "string"
      ? property.oneOf
      : property.type === "array" && Predicate.isObject(property.items)
        ? property.items.anyOf
        : undefined;
  if (!Array.isArray(entries) || entries.length === 0) return undefined;
  return entries.every(isAskQuestionChoiceEntry) ? entries : undefined;
}

/** Disambiguate colliding ask_question labels while keeping their text readable. */
function buildAskQuestionOptions(
  entries: ReadonlyArray<{
    readonly const: string;
    readonly title?: string;
    readonly description?: string;
  }>,
): {
  readonly options: Array<UserInputQuestion["options"][number]>;
  readonly labelToConst: ReadonlyMap<string, string>;
} {
  const baseLabels = entries.map((entry) => {
    const titled = entry.title?.trim();
    if (titled) return titled;
    const raw = entry.const.trim();
    return raw || JSON.stringify(entry.const);
  });
  const counts = new Map<string, number>();
  for (const label of baseLabels) counts.set(label, (counts.get(label) ?? 0) + 1);
  const used = new Set<string>();
  for (const label of baseLabels) {
    if (counts.get(label) === 1) used.add(label);
  }
  const labelToConst = new Map<string, string>();
  const options = entries.map((entry, index) => {
    const base = baseLabels[index]!;
    let label = base;
    if ((counts.get(base) ?? 0) > 1) {
      let suffix = index + 1;
      label = `${base} (${suffix})`;
      while (used.has(label)) {
        suffix += 1;
        label = `${base} (${suffix})`;
      }
    }
    used.add(label);
    labelToConst.set(label, entry.const);
    const description = entry.description?.trim() || label;
    return { label, description };
  });
  return { options, labelToConst };
}

const ATTACHMENT_REFERENCE_LINE =
  /^Attached (?:file|image) "(?:\\.|[^"\\])*": "(?:\\.|[^"\\])*"(?: \(text extracted to: "(?:\\.|[^"\\])*"\))?$/;

function isAttachmentReferenceBlock(value: string): boolean {
  return (
    value.length > 0 && value.split("\n").every((line) => ATTACHMENT_REFERENCE_LINE.test(line))
  );
}

function splitSingleSelectAttachmentAnswer(
  answer: string,
  labelToConst: ReadonlyMap<string, string>,
): { readonly constValue: string; readonly attachments: string } | undefined {
  let best:
    | { readonly length: number; readonly constValue: string; readonly attachments: string }
    | undefined;
  for (const [label, constValue] of labelToConst) {
    if (best !== undefined && label.length <= best.length) continue;
    const prefix = `${label}\n\n`;
    if (!answer.startsWith(prefix)) continue;
    const attachments = answer.slice(prefix.length);
    if (isAttachmentReferenceBlock(attachments)) {
      best = { length: label.length, constValue, attachments };
    }
  }
  return best === undefined
    ? undefined
    : { constValue: best.constValue, attachments: best.attachments };
}

/**
 * agy's ask_question sends each question as choice `qN` with an "Other" text field `qN_other`,
 * 1-based string option indices (`"1"`, `"2"`, ...), the question in the field's title, keys in
 * lexical order (q1, q10, q2), and a count in the message.
 */
export const extractAntigravityElicitationForm: NonNullable<
  AcpAdapterFlavor["extractElicitationForm"]
> = (request) => {
  if (request.mode !== "form" || !isAskQuestionForm(request.requestedSchema)) return undefined;
  const form = parseElicitationForm(request.requestedSchema, request.message);
  if (form === undefined) return undefined;
  const { properties } = request.requestedSchema;
  // The shared parser folds a single choice's `qN_other`; fold a multi-select's here too.
  const multiSelectValues = new Map(
    form.questions.flatMap((question) =>
      question.multiSelect && isOtherField(properties[`${question.id}_other`])
        ? [[question.id, new Set(question.options.map((option) => option.value ?? option.label))]]
        : [],
    ),
  );
  const folded = new Set([...multiSelectValues.keys()].map((id) => `${id}_other`));
  const visible = form.questions.filter((question) => !folded.has(question.id));
  const isAskQuestion =
    visible.length > 0 &&
    visible.every(
      (question) =>
        ASK_QUESTION_ID.test(question.id) &&
        question.options.length > 0 &&
        isOtherField(properties[`${question.id}_other`]),
    );
  const ordered = visible.every((question) => ASK_QUESTION_ID.test(question.id))
    ? visible.toSorted((left, right) => Number(left.id.slice(1)) - Number(right.id.slice(1)))
    : visible;
  // Options are answered by label only when every question's choices can be: a form that mixes
  // label-keyed and value-keyed options would misroute the value-keyed answers.
  const builtOptions = isAskQuestion
    ? ordered.map((question) => {
        const entries = rawAskQuestionChoiceEntries(properties[question.id]);
        return entries === undefined ? undefined : buildAskQuestionOptions(entries);
      })
    : [];
  const labelToConstByQuestion = new Map<string, ReadonlyMap<string, string>>();
  const answerByLabel = isAskQuestion && builtOptions.every((built) => built !== undefined);
  const questions = ordered.map((parsed, index) => {
    let question = multiSelectValues.has(parsed.id)
      ? { ...parsed, allowCustomAnswer: true }
      : parsed;
    const field = properties[question.id];
    const built = answerByLabel ? builtOptions[index] : undefined;
    if (built !== undefined) {
      labelToConstByQuestion.set(question.id, built.labelToConst);
      question = { ...question, options: built.options };
    }
    if (!isAskQuestionField(field) || field.description?.trim() || !field.title.trim()) {
      return question;
    }
    return { ...question, header: `Question ${index + 1}`, question: field.title.trim() };
  });
  if (answerByLabel) {
    const rawRequired = (request.requestedSchema as { readonly required?: unknown }).required;
    const required = new Set(
      Array.isArray(rawRequired)
        ? rawRequired.filter((id): id is string => typeof id === "string")
        : [],
    );
    return {
      questions,
      respond: (answers) => {
        const content: Record<string, EffectAcpSchema.ElicitationContentValue> = {};
        for (const question of questions) {
          const answer = Object.hasOwn(answers, question.id) ? answers[question.id] : undefined;
          const labelToConst = labelToConstByQuestion.get(question.id);
          const otherId = `${question.id}_other`;
          if (answer === undefined || labelToConst === undefined) {
            if (required.has(question.id) || required.has(otherId)) return { action: "cancel" };
            continue;
          }
          if (question.multiSelect) {
            if (typeof answer === "string") {
              if (answer.length > 0) content[otherId] = answer;
            } else if (Array.isArray(answer)) {
              const selected: string[] = [];
              const extra: string[] = [];
              for (const item of answer) {
                if (typeof item !== "string") continue;
                const mapped = labelToConst.get(item);
                if (mapped !== undefined) {
                  if (!selected.includes(mapped)) selected.push(mapped);
                } else if (item.length > 0) {
                  extra.push(item);
                }
              }
              if (selected.length > 0 || answer.length === 0) content[question.id] = selected;
              if (extra.length > 0) content[otherId] = extra.join("\n");
            }
            if (required.has(question.id) && !Object.hasOwn(content, question.id)) {
              return { action: "cancel" };
            }
          } else if (typeof answer === "string") {
            const mapped = labelToConst.get(answer);
            if (mapped !== undefined) {
              content[question.id] = mapped;
            } else {
              const split = splitSingleSelectAttachmentAnswer(answer, labelToConst);
              if (split !== undefined) {
                content[question.id] = split.constValue;
                content[otherId] = split.attachments;
              } else if (answer.length > 0) {
                content[otherId] = answer;
              }
            }
            if (
              required.has(question.id) &&
              !Object.hasOwn(content, question.id) &&
              !Object.hasOwn(content, otherId)
            ) {
              return { action: "cancel" };
            }
          } else if (required.has(question.id)) {
            return { action: "cancel" };
          }
          if (required.has(otherId) && !Object.hasOwn(content, otherId)) {
            return { action: "cancel" };
          }
        }
        return { action: "accept", content };
      },
    };
  }
  return {
    questions,
    respond: (answers) => {
      // Typed text and attachment references (appended to the selection) go to `qN_other`.
      const prepared: Record<string, unknown> = { ...answers };
      for (const [id, values] of multiSelectValues) {
        const answer = answers[id];
        const extra =
          typeof answer === "string"
            ? [answer]
            : Array.isArray(answer)
              ? answer.filter((item) => !values.has(item))
              : [];
        if (extra.length === 0) continue;
        const selected = Array.isArray(answer) ? answer.filter((item) => values.has(item)) : [];
        prepared[id] = selected.length > 0 ? selected : undefined;
        prepared[`${id}_other`] = extra.join("\n");
      }
      const content = form.content(prepared);
      return content === undefined ? { action: "cancel" } : { action: "accept", content };
    },
  };
};

export function makeAntigravityUserInputResponse(
  request: EffectAcpSchema.RequestPermissionRequest,
  answers: ProviderUserInputAnswers,
): EffectAcpSchema.RequestPermissionResponse | undefined {
  if (extractAntigravityUserInputQuestion(request) === undefined) {
    return undefined;
  }
  const answer = Option.getOrUndefined(decodeSingleAnswer(answers[request.toolCall.toolCallId]));
  const value = typeof answer === "string" ? answer : answer?.[0];
  if (value === undefined) {
    return undefined;
  }
  const exact = request.options.find((option) => option.optionId === value);
  if (exact) {
    return { outcome: { outcome: "selected", optionId: exact.optionId } };
  }
  const matchingLabels = request.options.filter((option) => questionLabel(option) === value);
  const option = matchingLabels.length === 1 ? matchingLabels[0] : undefined;
  return option ? { outcome: { outcome: "selected", optionId: option.optionId } } : undefined;
}

function boundText(text: string, limit = TOOL_TEXT_LIMIT): string {
  return text.length <= limit
    ? text
    : copyBoundedText(`${TOOL_TEXT_TRUNCATED}${text.slice(-limit)}`);
}

function boundCommandText(text: string, limit = TOOL_TEXT_LIMIT): string {
  if (
    text.length <= limit ||
    (text.length <= limit + TOOL_TEXT_TRUNCATED.length && text.startsWith(TOOL_TEXT_TRUNCATED))
  ) {
    return text;
  }
  const tail = text.slice(-limit).replace(/^[\uDC00-\uDFFF]/u, "");
  return copyBoundedText(`${TOOL_TEXT_TRUNCATED}${tail}`);
}

// A command line's program and target are at its start, so it keeps its head.
function boundCommandLine(text: string, limit = TOOL_TEXT_LIMIT): string {
  if (
    text.length <= limit ||
    (text.length <= limit + COMMAND_LINE_TRUNCATED.length && text.endsWith(COMMAND_LINE_TRUNCATED))
  ) {
    return text;
  }
  const head = text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");
  return copyBoundedText(`${head}${COMMAND_LINE_TRUNCATED}`);
}

const COMMAND_LINE_FIELDS = new Set(["CommandLine", "command_line", "commandLine", "command"]);

const COMMAND_TEXT_FIELDS = new Set([
  "aggregatedOutput",
  "combinedOutput",
  "combined_output",
  "output",
  "text",
]);

/** Keeps the tail of long tool text, as every bounded tool payload does. */
export { boundText as boundAntigravityToolText };

/** True when bounding cut some of this text. */
export const isCutAntigravityToolText = (text: string) => text.includes(TOOL_TEXT_TRUNCATED);

interface ToolPayloadBudget {
  nodes: number;
  text: number;
  images: number;
}

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

const isKeptImageData = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH &&
  value.length % 4 === 0 &&
  BASE64_PATTERN.test(value);

function sanitizeToolValue(
  value: unknown,
  budget: ToolPayloadBudget,
  depth: number,
  field?: string,
): unknown {
  if (depth > 12 || budget.nodes-- <= 0) {
    return undefined;
  }
  if (typeof value === "string") {
    if (/^data:image\//i.test(value) || budget.text <= 0) {
      return undefined;
    }
    const bound =
      field === undefined
        ? boundText
        : COMMAND_LINE_FIELDS.has(field)
          ? boundCommandLine
          : COMMAND_TEXT_FIELDS.has(field)
            ? boundCommandText
            : boundText;
    const text = bound(value, Math.min(TOOL_TEXT_LIMIT, budget.text));
    budget.text -= text.length;
    return text;
  }
  if (Array.isArray(value)) {
    const result: unknown[] = [];
    for (const entry of value) {
      if (budget.nodes <= 0) break;
      const sanitized = sanitizeToolValue(entry, budget, depth + 1);
      if (sanitized !== undefined) result.push(sanitized);
    }
    return result;
  }
  if (!Predicate.isObject(value)) {
    return value;
  }
  const entries: Array<readonly [string, unknown]> = [];
  for (const [key, entry] of Object.entries(value)) {
    if (budget.nodes <= 0) break;
    // Screenshot tools return their result as image bytes; keep them outside the text budget.
    if (value.type === "image" && key === "data" && budget.images > 0 && isKeptImageData(entry)) {
      budget.images -= 1;
      entries.push([key, entry]);
      continue;
    }
    if (
      (value.type === "image" && (key === "data" || key === "blob")) ||
      (key === "blob" &&
        typeof value.mimeType === "string" &&
        value.mimeType.startsWith("image/")) ||
      ((key === "formatted_output" || key === "formattedOutput") &&
        (entry === value.combinedOutput || entry === value.combined_output))
    ) {
      continue;
    }
    const sanitized = sanitizeToolValue(entry, budget, depth + 1, key);
    if (sanitized !== undefined) entries.push([key, sanitized]);
  }
  return Object.fromEntries(entries);
}

export function sanitizeAntigravityToolPayload(payload: unknown): unknown {
  return sanitizeToolValue(
    payload,
    { nodes: 512, text: 64_000, images: MAX_TOOL_OUTPUT_IMAGES },
    0,
  );
}
const isJsonRecord = Schema.is(Schema.Record(Schema.String, Schema.Json));

const ANTIGRAVITY_CLIENT_READ_TITLES = new Set([
  "Running client_view_file",
  "Run client_view_file?",
]);

function antigravityClientReadPath(update: {
  readonly title?: string | null;
  readonly locations?: ReadonlyArray<{ readonly path: string }> | null;
  readonly rawInput?: unknown;
}): string | undefined {
  if (!update.title || !ANTIGRAVITY_CLIENT_READ_TITLES.has(update.title)) return undefined;
  const target =
    update.locations?.[0]?.path ??
    (Predicate.isObject(update.rawInput) ? update.rawInput.absolute_path : undefined);
  return typeof target === "string" && target ? target : undefined;
}

/**
 * The agent never completes a subagent's `client_view_file` call, then fails every open call
 * with the next unrelated step error. Report reads T3 served as completed instead.
 */
export function makeAntigravityReadRepair() {
  type Outcome = "served" | "refused";
  const openReads = new Map<
    string,
    { readonly path: string; readonly sessionId: string; outcome?: Outcome }
  >();
  // The agent runs a client tool in a background task, so its request can precede the announcement.
  const earlyOutcomes: Array<{ readonly path: string; readonly outcome: Outcome }> = [];
  return {
    /** Earlier turns' rows are already settled, and their unanswered reads must not take credit. */
    reset: () => {
      openReads.clear();
      earlyOutcomes.length = 0;
    },
    /**
     * Each `fs/read_text_file` request answers the oldest open read of its path, in order.
     * Returns the call a served read completes, so T3 can report it without waiting.
     */
    attempted: (path: string, served: boolean) => {
      const outcome = served ? "served" : "refused";
      for (const [toolCallId, read] of openReads) {
        if (read.path !== path || read.outcome !== undefined) continue;
        read.outcome = outcome;
        return served ? { sessionId: read.sessionId, toolCallId } : undefined;
      }
      earlyOutcomes.push({ path, outcome });
      return undefined;
    },
    repair: (
      notification: EffectAcpSchema.SessionNotification,
    ): EffectAcpSchema.SessionNotification => {
      const update = notification.update;
      if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
        return notification;
      }
      const path = antigravityClientReadPath(update);
      if (path !== undefined && !openReads.has(update.toolCallId)) {
        const early = earlyOutcomes.findIndex((entry) => entry.path === path);
        const outcome = early === -1 ? undefined : earlyOutcomes.splice(early, 1)[0]?.outcome;
        const sessionId = notification.sessionId;
        openReads.set(
          update.toolCallId,
          outcome === undefined ? { path, sessionId } : { path, sessionId, outcome },
        );
      }
      const read = openReads.get(update.toolCallId);
      if (update.status === "pending" || update.status === "in_progress") {
        return read?.outcome === "served"
          ? { ...notification, update: { ...update, status: "completed" } }
          : notification;
      }
      if (update.status !== "completed" && update.status !== "failed") return notification;
      openReads.delete(update.toolCallId);
      if (update.status === "completed" || read?.outcome !== "served") return notification;
      const { rawOutput: _stepError, ...rest } = update;
      return { ...notification, update: { ...rest, status: "completed" } };
    },
  };
}

const omitToolSummary = (record: Record<string, unknown>): Record<string, unknown> => {
  if (!("toolSummary" in record)) return record;
  const { toolSummary: _toolSummary, ...rest } = record;
  return rest;
};

const stripProxyArgumentsToolSummary = (
  record: Record<string, unknown>,
): Record<string, unknown> => {
  let next = omitToolSummary(record);
  if (
    typeof next.name === "string" &&
    Predicate.isObject(next.arguments) &&
    !Array.isArray(next.arguments) &&
    "toolSummary" in next.arguments
  ) {
    next = {
      ...next,
      arguments: omitToolSummary(next.arguments as Record<string, unknown>),
    };
  }
  return next;
};

function stripAntigravityToolSummary(value: unknown): unknown {
  if (!Predicate.isObject(value) || Array.isArray(value)) return value;
  let next = stripProxyArgumentsToolSummary(value as Record<string, unknown>);
  if (Predicate.isObject(next.Arguments) && !Array.isArray(next.Arguments)) {
    const strippedArgs = stripProxyArgumentsToolSummary(next.Arguments as Record<string, unknown>);
    if (strippedArgs !== next.Arguments) {
      next = { ...next, Arguments: strippedArgs };
    }
  }
  return next;
}

/**
 * agy adds its own `toolSummary` to MCP call arguments. T3 records its MCP results under the
 * arguments it received, so the summary is dropped before the shared adapter matches them.
 * Untitled updates cannot be identified and are stripped too; titled non-T3 calls keep it.
 */
function withoutT3McpToolSummary(
  update: Extract<
    EffectAcpSchema.SessionNotification["update"],
    { readonly sessionUpdate: "tool_call" | "tool_call_update" }
  >,
): unknown {
  const rawInput = update.rawInput;
  if (!Predicate.isObject(rawInput) || Array.isArray(rawInput)) return rawInput;
  if (typeof update.title === "string") {
    const identity = extractMcpToolCallIdentity({
      toolCallId: update.toolCallId,
      title: update.title,
      data: {
        title: update.title,
        rawInput,
        ...(Predicate.isObject(update._meta) ? { meta: update._meta } : {}),
      },
    });
    if (
      identity === undefined ||
      resolveT3McpToolId(`${identity.server}.${identity.tool}`) === null
    ) {
      return rawInput;
    }
  }
  return stripAntigravityToolSummary(rawInput);
}

/** Stands in for a content entry the size limits removed or cut, so its paths read as unknown. */
const UNREAD_TOOL_CONTENT = { type: "_t3_unknown", originalType: "unread", raw: null } as const;

function namesSamePaths(
  sent: { readonly content: ReadonlyArray<unknown> },
  kept: { readonly content: ReadonlyArray<unknown> },
): boolean {
  const sentPaths = acpChangedPathsOfToolCall(sent);
  const keptPaths = acpChangedPathsOfToolCall(kept);
  if (sentPaths === "unknown" || keptPaths === "unknown") return sentPaths === keptPaths;
  return (
    sentPaths.length === keptPaths.length &&
    sentPaths.every((path, index) => path === keptPaths[index])
  );
}

/** The bounded raw input with each path the agent sent put back, or blanked when it is too long. */
function withSentRawInputPaths(sent: unknown, bounded: unknown): unknown {
  if (!Predicate.isObject(sent) || !Predicate.isObject(bounded)) return bounded;
  const paths: Record<string, string> = {};
  for (const key of ACP_RAW_INPUT_PATH_KEYS) {
    const path = sent[key];
    if (path === undefined || path === null || path === bounded[key]) continue;
    paths[key] = typeof path === "string" && path.length <= TOOL_TEXT_LIMIT ? path : "";
  }
  return { ...bounded, ...paths };
}

/** Keeps an in-flight command untruncated until `normalizeAntigravityToolCall` saves it for approval cards. */
function withSentPendingCommand(
  sent: unknown,
  bounded: unknown,
  status: EffectAcpSchema.ToolCallStatus | null | undefined,
): unknown {
  if (
    status === "completed" ||
    status === "failed" ||
    !Predicate.isObject(sent) ||
    !Predicate.isObject(bounded)
  ) {
    return bounded;
  }
  const command = firstNonBlankString(sent, ANTIGRAVITY_COMMAND_INPUT_KEYS);
  if (command === undefined) return bounded;
  for (const key of ANTIGRAVITY_COMMAND_INPUT_KEYS) {
    if (sent[key] === command) {
      return bounded[key] === command ? bounded : { ...bounded, [key]: command };
    }
  }
  return bounded;
}

export function normalizeAntigravitySessionUpdate(
  notification: EffectAcpSchema.SessionNotification,
): EffectAcpSchema.SessionNotification {
  const update = notification.update;
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
    return notification;
  }
  const contentBudget = { nodes: 512, text: 32_000, images: MAX_TOOL_OUTPUT_IMAGES };
  const content = update.content?.flatMap((entry) => {
    const decoded = Option.getOrUndefined(
      decodeToolCallContent(sanitizeToolValue(entry, contentBudget, 0)),
    );
    // ACP v1 subagent `session` content has no compat shape; drop it as before v1.35.
    const kept = decoded === undefined || decoded.type === "session" ? [] : [decoded];
    // The size limits may drop an entry or cut its path; what is left is not the whole change.
    return namesSamePaths({ content: [entry] }, { content: kept })
      ? kept
      : [...kept, UNREAD_TOOL_CONTENT];
  });
  const meta = sanitizeAntigravityToolPayload(update._meta);
  return {
    ...notification,
    update: {
      ...update,
      ...(typeof update.title === "string" ? { title: boundText(update.title) } : {}),
      ...(update.rawInput !== undefined
        ? {
            rawInput: withSentPendingCommand(
              update.rawInput,
              withSentRawInputPaths(
                update.rawInput,
                sanitizeAntigravityToolPayload(withoutT3McpToolSummary(update)),
              ),
              update.status,
            ),
          }
        : {}),
      ...(update.rawOutput !== undefined
        ? { rawOutput: sanitizeAntigravityToolPayload(update.rawOutput) }
        : {}),
      ...(update.content !== undefined ? { content: content ?? [] } : {}),
      ...(update._meta !== undefined ? { _meta: isJsonRecord(meta) ? meta : null } : {}),
    },
  };
}

function antigravityUpdateSteps(
  rawInput: unknown,
):
  | Extract<EffectAcpSchema.SessionUpdate, { readonly sessionUpdate: "plan" }>["entries"]
  | undefined {
  if (!Predicate.isObject(rawInput) || !Array.isArray(rawInput.steps)) return undefined;
  const steps: ReadonlyArray<unknown> = rawInput.steps;
  return steps.flatMap((step) =>
    Predicate.isObject(step) && typeof step.title === "string"
      ? [
          {
            content: step.title,
            priority: "medium",
            status:
              step.status === "done"
                ? "completed"
                : typeof step.status === "string"
                  ? step.status
                  : "pending",
          },
        ]
      : [],
  );
}

const isAntigravityConversationId = Schema.is(Schema.String.check(Schema.isUUID()));

/**
 * `agy acp` forwards concurrent child subagent tool calls onto the root session with
 * `toolCallId = "<childConversationId>:<toolCallId>"`. Returns the child conversation ID when
 * the prefix is a conversation UUID distinct from `sessionId` and followed by a non-empty call ID.
 */
export function antigravityChildToolSessionId(
  toolCallId: string,
  sessionId: string,
): string | undefined {
  const separator = toolCallId.indexOf(":");
  if (separator <= 0) return undefined;
  const suffix = toolCallId.slice(separator + 1);
  if (suffix.trim().length === 0) return undefined;
  const prefix = toolCallId.slice(0, separator);
  if (!isAntigravityConversationId(prefix)) return undefined;
  if (prefix.toLowerCase() === sessionId.trim().toLowerCase()) return undefined;
  return prefix;
}

/**
 * True when an ACP session update carries a forwarded child-conversation tool call
 * (`tool_call`, `tool_call_update`, or `tool_call_content_chunk`). The child's own transcript
 * projects its work into the subagent thread, so parent-stream delivery should ignore these.
 */
export function isAntigravityForwardedChildToolUpdate(
  notification: EffectAcpSchema.SessionNotification,
): boolean {
  const update = notification.update;
  if (
    update.sessionUpdate !== "tool_call" &&
    update.sessionUpdate !== "tool_call_update" &&
    update.sessionUpdate !== "tool_call_content_chunk"
  ) {
    return false;
  }
  return antigravityChildToolSessionId(update.toolCallId, notification.sessionId) !== undefined;
}

/**
 * agy reports its update_steps checklist only as tool calls, never as ACP `plan` updates. Each
 * call carrying steps becomes a plan update; its other updates name it by id only and are dropped.
 */
export function makeAntigravityUpdateStepsPlans() {
  const calls = new Set<string>();
  return (
    notification: EffectAcpSchema.SessionNotification,
  ): EffectAcpSchema.SessionNotification | undefined => {
    const update = notification.update;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
      return notification;
    }
    if (isAntigravityForwardedChildToolUpdate(notification)) {
      return notification;
    }
    const key = `${notification.sessionId}\u0000${update.toolCallId}`;
    if (
      update.title === "Run update_steps" &&
      (update.kind === undefined || update.kind === null || update.kind === "other")
    ) {
      calls.add(key);
    }
    if (!calls.has(key)) return notification;
    if (update.status === "completed" || update.status === "failed") calls.delete(key);
    const entries = antigravityUpdateSteps(update.rawInput);
    return entries === undefined
      ? undefined
      : { ...notification, update: { sessionUpdate: "plan", entries } };
  };
}

const SYSTEM_MESSAGE_PREAMBLE_HEAD =
  "The following is a <SYSTEM_MESSAGE> not actually sent by the user.";
const SYSTEM_MESSAGE_PREAMBLE_TAIL =
  " It is provided by the system as important information to pay attention to.";
const SYSTEM_MESSAGE_OPEN = "<SYSTEM_MESSAGE>";
const SYSTEM_MESSAGE_CLOSE = "</SYSTEM_MESSAGE>";
const SYSTEM_MESSAGE_INLINE_BODY = "[Message] ";
const SYSTEM_MESSAGE_MAX_TRAILING_SPACES = 8;
const SYSTEM_MESSAGE_BOUNDARIES = new Set<string>([
  "usage_update",
  "state_update",
  "user_message_chunk",
  "user_message",
  "agent_message",
]);

function consumeLiteral(
  text: string,
  pos: number,
  literal: string,
): number | "prefix" | "mismatch" {
  const remaining = text.length - pos;
  if (remaining === 0) return "prefix";
  if (remaining < literal.length) {
    return literal.startsWith(text.slice(pos)) ? "prefix" : "mismatch";
  }
  return text.startsWith(literal, pos) ? pos + literal.length : "mismatch";
}

function consumeNewline(text: string, pos: number): number | "prefix" | "mismatch" {
  if (pos === text.length) return "prefix";
  const ch = text[pos];
  if (ch === "\n") return pos + 1;
  if (ch === "\r") {
    if (pos + 1 === text.length) return "prefix";
    return text[pos + 1] === "\n" ? pos + 2 : "mismatch";
  }
  return "mismatch";
}

function skipHorizontalSpaces(text: string, pos: number): number {
  let cursor = pos;
  const limit = Math.min(text.length, pos + SYSTEM_MESSAGE_MAX_TRAILING_SPACES);
  while (cursor < limit && (text[cursor] === " " || text[cursor] === "\t")) {
    cursor += 1;
  }
  return cursor;
}

/**
 * Matches the full Antigravity `<SYSTEM_MESSAGE>` harness opener at index 0 (with optional
 * `user\n` role delimiter, verbatim preamble, and opening `<SYSTEM_MESSAGE>` tag), or reports
 * whether `text` is still a valid prefix that needs more chunks before deciding.
 */
function matchSystemMessageOpener(
  text: string,
  atLineStart: boolean,
): { readonly kind: "match"; readonly end: number } | { readonly kind: "prefix" | "mismatch" } {
  let pos = 0;
  let newlines = 0;
  while (newlines < 2 && pos < text.length && (text[pos] === "\n" || text[pos] === "\r")) {
    const nl = consumeNewline(text, pos);
    if (typeof nl !== "number") return { kind: nl };
    pos = nl;
    newlines += 1;
  }
  if (pos === text.length) return { kind: "prefix" };
  if (!atLineStart && newlines === 0) return { kind: "mismatch" };

  if (text[pos] === "u") {
    const user = consumeLiteral(text, pos, "user");
    if (typeof user !== "number") return { kind: user };
    const nl = consumeNewline(text, user);
    if (typeof nl !== "number") return { kind: nl };
    pos = nl;
  }

  const head = consumeLiteral(text, pos, SYSTEM_MESSAGE_PREAMBLE_HEAD);
  if (typeof head !== "number") return { kind: head };
  pos = head;

  if (pos === text.length) return { kind: "prefix" };
  if (text[pos] === " ") {
    const tail = consumeLiteral(text, pos, SYSTEM_MESSAGE_PREAMBLE_TAIL);
    if (tail === "prefix") return { kind: "prefix" };
    if (typeof tail === "number") pos = tail;
  }
  pos = skipHorizontalSpaces(text, pos);
  if (pos === text.length) return { kind: "prefix" };

  const gap1 = consumeNewline(text, pos);
  if (typeof gap1 !== "number") return { kind: gap1 };
  pos = gap1;
  if (pos === text.length) return { kind: "prefix" };
  if (text[pos] === "\n" || text[pos] === "\r") {
    const gap2 = consumeNewline(text, pos);
    if (typeof gap2 !== "number") return { kind: gap2 };
    pos = gap2;
    if (pos === text.length) return { kind: "prefix" };
  }

  const open = consumeLiteral(text, pos, SYSTEM_MESSAGE_OPEN);
  if (typeof open !== "number") return { kind: open };
  pos = open;
  pos = skipHorizontalSpaces(text, pos);
  if (pos === text.length) return { kind: "prefix" };

  if (text[pos] === "\n" || text[pos] === "\r") {
    const nl = consumeNewline(text, pos);
    return typeof nl === "number" ? { kind: "match", end: nl } : { kind: nl };
  }
  const inlineBody = consumeLiteral(text, pos, SYSTEM_MESSAGE_INLINE_BODY);
  return typeof inlineBody === "number" ? { kind: "match", end: inlineBody } : { kind: inlineBody };
}

function createSystemMessageTextFilter() {
  let pending = "";
  let inBlock = false;
  let emittedAny = false;
  let trimLeadingNewlines = false;

  // CommonMark fenced code block tracker (O(1) state, fed only emitted text so an
  // unclosed fence inside a stripped block never suppresses later filtering).
  let fence: { readonly char: "`" | "~"; readonly len: number } | null = null;
  let linePhase: "indent" | "marker" | "info" | "close_tail" | "ignore" = "indent";
  let indentCount = 0;
  let markerChar: "`" | "~" | null = null;
  let markerLen = 0;
  let atLineStart = true;

  const endsOpeningFenceLine = () =>
    fence === null &&
    (linePhase === "marker" || linePhase === "info") &&
    markerChar !== null &&
    markerLen >= 3;

  const feedFenceChar = (ch: string) => {
    if (ch === "\n") {
      if (fence === null) {
        if (
          (linePhase === "marker" || linePhase === "info") &&
          markerChar !== null &&
          markerLen >= 3
        ) {
          fence = { char: markerChar, len: markerLen };
        }
      } else if (
        (linePhase === "marker" || linePhase === "close_tail") &&
        markerChar === fence.char &&
        markerLen >= fence.len
      ) {
        fence = null;
      }
      linePhase = "indent";
      indentCount = 0;
      markerChar = null;
      markerLen = 0;
      atLineStart = true;
      return;
    }
    atLineStart = false;
    if (linePhase === "ignore") return;
    if (linePhase === "indent") {
      if (ch === " " && indentCount < 3) {
        indentCount += 1;
      } else if (ch === "`" || ch === "~") {
        markerChar = ch;
        markerLen = 1;
        linePhase = "marker";
      } else {
        linePhase = "ignore";
      }
      return;
    }
    if (linePhase === "marker") {
      if (ch === markerChar) {
        markerLen += 1;
      } else if (fence === null) {
        linePhase = markerLen < 3 || (markerChar === "`" && ch === "`") ? "ignore" : "info";
      } else {
        linePhase =
          markerChar === fence.char &&
          markerLen >= fence.len &&
          (ch === " " || ch === "\t" || ch === "\r")
            ? "close_tail"
            : "ignore";
      }
      return;
    }
    if (linePhase === "info") {
      if (markerChar === "`" && ch === "`") linePhase = "ignore";
      return;
    }
    if (ch !== " " && ch !== "\t" && ch !== "\r") {
      linePhase = "ignore";
    }
  };

  const emit = (slice: string, out: Array<string>) => {
    if (slice.length === 0) return;
    out.push(slice);
    emittedAny = true;
    for (let i = 0; i < slice.length; i += 1) {
      feedFenceChar(slice[i]!);
    }
  };

  const push = (chunk: string): string => {
    let text = pending + chunk;
    pending = "";
    const out: Array<string> = [];
    while (text.length > 0) {
      if (inBlock) {
        const close = text.indexOf(SYSTEM_MESSAGE_CLOSE);
        if (close === -1) {
          const tail = SYSTEM_MESSAGE_CLOSE.length - 1;
          pending = text.length <= tail ? text : text.slice(-tail);
          break;
        }
        inBlock = false;
        text = text.slice(close + SYSTEM_MESSAGE_CLOSE.length);
        continue;
      }

      if (trimLeadingNewlines) {
        let i = 0;
        while (i < text.length && (text[i] === "\n" || text[i] === "\r")) i += 1;
        if (i > 0) text = text.slice(i);
        if (text.length === 0) break;
        trimLeadingNewlines = false;
      }

      if (fence !== null) {
        const nl = text.indexOf("\n");
        if (nl === -1) {
          emit(text, out);
          break;
        }
        emit(text.slice(0, nl + 1), out);
        text = text.slice(nl + 1);
        continue;
      }

      if (endsOpeningFenceLine() && (text[0] === "\r" || text[0] === "\n")) {
        emit(text[0], out);
        text = text.slice(1);
        continue;
      }

      const first = text[0]!;
      const canStartHere =
        first === "\n" || first === "\r" || (atLineStart && (first === "u" || first === "T"));

      if (canStartHere) {
        const match = matchSystemMessageOpener(text, atLineStart);
        if (match.kind === "match") {
          inBlock = true;
          if (!emittedAny) trimLeadingNewlines = true;
          text = text.slice(match.end);
          continue;
        }
        if (match.kind === "prefix") {
          pending = text;
          break;
        }
        emit(first, out);
        text = text.slice(1);
        continue;
      }

      let nextBreak = -1;
      for (let i = 1; i < text.length; i += 1) {
        const ch = text[i];
        if (ch === "\n" || ch === "\r") {
          nextBreak = i;
          break;
        }
      }
      if (nextBreak === -1) {
        emit(text, out);
        break;
      }
      emit(text.slice(0, nextBreak), out);
      text = text.slice(nextBreak);
    }
    return out.join("");
  };

  const flush = (): string => {
    const held = pending;
    pending = "";
    if (inBlock) {
      inBlock = false;
      return "";
    }
    if (held.length === 0) return "";
    const out: Array<string> = [];
    emit(held, out);
    return out.join("");
  };

  return { push, flush };
}

/**
 * Strips model-fabricated `<SYSTEM_MESSAGE>` envelopes from Antigravity reply text outside
 * Markdown code fences. These spans are hallucinated in `PLANNER_RESPONSE` text while real
 * background tasks are still running, so they are dropped rather than promoted to notices.
 */
export function stripAntigravitySystemMessages(text: string): string {
  if (!text.includes(SYSTEM_MESSAGE_PREAMBLE_HEAD)) return text;
  const filter = createSystemMessageTextFilter();
  return filter.push(text) + filter.flush();
}

/**
 * Streaming filter for Antigravity `agent_message_chunk` / `agent_message` updates that silently
 * drops fabricated `<SYSTEM_MESSAGE>` envelopes outside Markdown code fences. `flush` releases
 * held non-matching prefix text (and discards any unclosed block) once a session's reply ends,
 * and `flushAll` releases every session on process exit or session replacement.
 */
export function makeAntigravitySystemMessageFilter() {
  type AgentMessageChunk = EffectAcpSchema.SessionNotification & {
    readonly update: Extract<
      EffectAcpSchema.SessionUpdate,
      { readonly sessionUpdate: "agent_message_chunk" }
    >;
  };
  const sessions = new Map<
    string,
    {
      readonly filter: ReturnType<typeof createSystemMessageTextFilter>;
      chunk: AgentMessageChunk;
    }
  >();
  const withText = (
    chunk: AgentMessageChunk,
    text: string,
  ): EffectAcpSchema.SessionNotification => ({
    ...chunk,
    update: { ...chunk.update, content: { type: "text", text } },
  });
  const flush = (sessionId: string): Array<EffectAcpSchema.SessionNotification> => {
    const state = sessions.get(sessionId);
    if (state === undefined) return [];
    sessions.delete(sessionId);
    const released = state.filter.flush();
    return released.length === 0 ? [] : [withText(state.chunk, released)];
  };
  const transform = (
    notification: EffectAcpSchema.SessionNotification,
  ): ReadonlyArray<EffectAcpSchema.SessionNotification> => {
    const { sessionId, update } = notification;
    if (update.sessionUpdate === "agent_message") {
      const flushed = flush(sessionId);
      const content = update.content;
      if (content === undefined || content === null) return [...flushed, notification];
      let changed = false;
      const nextContent: Array<(typeof content)[number]> = [];
      for (const block of content) {
        if (block.type !== "text") {
          nextContent.push(block);
          continue;
        }
        const stripped = stripAntigravitySystemMessages(block.text);
        if (stripped === block.text) {
          nextContent.push(block);
          continue;
        }
        changed = true;
        if (stripped.length > 0) {
          nextContent.push({ ...block, text: stripped });
        }
      }
      if (!changed) return [...flushed, notification];
      return nextContent.length === 0
        ? flushed
        : [...flushed, { ...notification, update: { ...update, content: nextContent } }];
    }
    if (update.sessionUpdate !== "agent_message_chunk" || update.content.type !== "text") {
      // Tool and read updates can land inside a split opener or open block; only reply
      // boundaries release held prefix text or discard an unclosed block.
      return SYSTEM_MESSAGE_BOUNDARIES.has(update.sessionUpdate)
        ? [...flush(sessionId), notification]
        : [notification];
    }
    const chunk = { ...notification, update };
    const previous = sessions.get(sessionId);
    const out =
      previous !== undefined &&
      ((previous.chunk.update.messageId ?? null) !== (update.messageId ?? null) ||
        Boolean(previous.chunk._meta?.isReplay) !== Boolean(chunk._meta?.isReplay))
        ? flush(sessionId)
        : [];
    let state = sessions.get(sessionId);
    if (state === undefined) {
      state = { filter: createSystemMessageTextFilter(), chunk };
      sessions.set(sessionId, state);
    } else {
      state.chunk = chunk;
    }
    const emitted = state.filter.push(update.content.text);
    if (emitted.length > 0) out.push(withText(chunk, emitted));
    return out;
  };
  // Process exit leaves no later update to release child sessions either.
  const flushAll = () => [...sessions.keys()].flatMap(flush);
  return Object.assign(transform, { flush, flushAll });
}

function localImagePath(imagePath: string | undefined): string | undefined {
  if (!imagePath || imagePath.length > TOOL_TEXT_LIMIT) {
    return undefined;
  }
  const path = imagePath.trim();
  if (!isWorkspaceImagePreviewPath(path)) {
    return undefined;
  }
  if (/^file:\/\//i.test(path)) {
    try {
      const url = new URL(path);
      if (url.hostname && url.hostname !== "localhost") return undefined;
      const pathname = decodeURIComponent(url.pathname);
      return /^\/[a-z]:\//i.test(pathname) ? pathname.slice(1) : pathname;
    } catch {
      return undefined;
    }
  }
  return /^[a-z][a-z\d+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path) ? undefined : path;
}

function hasTruncatedText(value: unknown): boolean {
  if (typeof value === "string") return value.startsWith(TOOL_TEXT_TRUNCATED);
  return Predicate.isObject(value) && Object.values(value).some(hasTruncatedText);
}

/** The ACP adapter renders a diff's `patch.text` ahead of its bare old/new snippets. */
function withAntigravityEditPatches(
  content: ReadonlyArray<unknown>,
  data: Record<string, unknown>,
  readPreEditFile: ((path: string) => string | undefined) | undefined,
) {
  return content.map((entry) => {
    if (!Predicate.isObject(entry) || entry.type !== "diff" || typeof entry.path !== "string")
      return entry;
    // Keep the first patch: once the edit runs, the file no longer holds the old text. A later
    // update's shared text budget can cut or drop it, and a cut patch would misplace the hunk.
    if (entry.patch !== undefined) {
      const patch: unknown = entry.patch;
      const cut =
        Predicate.isObject(patch) &&
        patch.format !== "omitted" &&
        (typeof patch.text !== "string" || patch.text.startsWith(TOOL_TEXT_TRUNCATED));
      return cut ? { ...entry, patch: { format: "omitted" } } : entry;
    }
    // Bounding keeps only the tail of long text, so a cut snippet cannot be located and a cut
    // old or new text would render the cut as file content.
    if ([data.rawInput, entry.oldText, entry.newText].some(hasTruncatedText))
      return { ...entry, patch: { format: "omitted" } };
    const text = antigravityEditPatch({
      path: entry.path,
      rawInput: data.rawInput,
      locations: data.locations,
      readPreEditFile,
    });
    // A truncated patch would no longer parse, and bare snippets would render at line 1.
    if (
      text === ANTIGRAVITY_EDIT_DIFF_OMITTED ||
      (text !== undefined && text.length > TOOL_TEXT_LIMIT)
    )
      return { ...entry, patch: { format: "omitted" } };
    if (text === undefined) return entry;
    return {
      ...entry,
      patch: isAntigravitySnippetPatch(text) ? { format: "snippet", text } : { text },
    };
  });
}

const ANTIGRAVITY_COMMAND_INPUT_KEYS = [
  "CommandLine",
  "command_line",
  "commandLine",
  "command",
] as const;
const ANTIGRAVITY_COMMAND_OUTPUT_KEYS = ["commandLine", "command_line"] as const;
const ANTIGRAVITY_EDIT_PATH_KEYS = [
  "TargetFile",
  "target_file",
  "AbsolutePath",
  "absolute_path",
  "Path",
] as const;
const ANTIGRAVITY_READ_PATH_KEYS = [
  "AbsolutePath",
  "absolute_path",
  "Path",
  "File",
  "DirectoryPath",
] as const;

function firstNonBlankString(record: unknown, keys: ReadonlyArray<string>): string | undefined {
  if (!Predicate.isObject(record) || Array.isArray(record)) return undefined;
  for (const key of keys) {
    const value = (record as Record<string, unknown>)[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

/** Extracts Antigravity's native command string verbatim, skipping blank aliases. */
export function extractAntigravityCommand(
  toolCall: Pick<AcpToolCallState, "command"> & {
    readonly data: { readonly rawInput?: unknown; readonly rawOutput?: unknown };
  },
): string | undefined {
  return (
    firstNonBlankString(toolCall.data.rawInput, ANTIGRAVITY_COMMAND_INPUT_KEYS) ??
    firstNonBlankString(toolCall.data.rawOutput, ANTIGRAVITY_COMMAND_OUTPUT_KEYS) ??
    (typeof toolCall.command === "string" && toolCall.command.trim().length > 0
      ? toolCall.command
      : undefined)
  );
}

function isTruncatedPrefixOf(candidate: string, full: string): boolean {
  if (!candidate.endsWith(COMMAND_LINE_TRUNCATED)) return false;
  const head = candidate.slice(0, -COMMAND_LINE_TRUNCATED.length);
  return head.length > 0 && full.startsWith(head);
}

function isEmptyRecord(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === 0
  );
}

/** Surfaces Antigravity's native command and file-path fields in approval cards without truncation. */
export function antigravityApprovalPresentation(
  request: EffectAcpSchema.RequestPermissionRequest,
  parsed: AcpPermissionRequest,
  tracked?: AcpToolCallState,
): AcpApprovalPresentation | undefined {
  if (
    request.subject?.type === "command" &&
    typeof request.subject.command === "string" &&
    request.subject.command.trim().length > 0
  ) {
    return undefined;
  }
  const requestCommand = extractAntigravityCommand({
    data: { rawInput: request.toolCall.rawInput, rawOutput: request.toolCall.rawOutput },
  });
  const requestHasExplicitRawInput =
    request.toolCall.rawInput !== undefined && !isEmptyRecord(request.toolCall.rawInput);
  const command =
    tracked?.approvalCommand !== undefined &&
    (requestCommand !== undefined
      ? isTruncatedPrefixOf(requestCommand, tracked.approvalCommand)
      : !requestHasExplicitRawInput)
      ? tracked.approvalCommand
      : requestCommand;
  if (command !== undefined) {
    return { prompt: command };
  }
  if (
    (parsed.kind === "edit" || parsed.kind === "delete" || parsed.kind === "move") &&
    extractPermissionFilePaths(request.toolCall).length === 0
  ) {
    const path = firstNonBlankString(request.toolCall.rawInput, ANTIGRAVITY_EDIT_PATH_KEYS);
    if (path !== undefined) {
      return { prompt: path };
    }
  }
  if (parsed.kind === "read" && extractPermissionFilePaths(request.toolCall).length === 0) {
    const path = firstNonBlankString(request.toolCall.rawInput, ANTIGRAVITY_READ_PATH_KEYS);
    if (path !== undefined) {
      return { prompt: `Read ${path}` };
    }
  }
  return undefined;
}

export function normalizeAntigravityToolCall(
  toolCall: AcpToolCallState,
  readPreEditFile = readAntigravityPreEditFile,
): AcpToolCallState {
  const { approvalCommand: previousApprovalCommand, ...baseToolCall } = toolCall;
  const input = Option.getOrUndefined(decodeNativeToolFields(toolCall.data.rawInput));
  const output = Option.getOrUndefined(decodeNativeToolFields(toolCall.data.rawOutput));
  const rawCommand =
    firstNonBlankString(toolCall.data.rawInput, ANTIGRAVITY_COMMAND_INPUT_KEYS) ??
    firstNonBlankString(toolCall.data.rawOutput, ANTIGRAVITY_COMMAND_OUTPUT_KEYS);
  const nativeCommand =
    rawCommand ??
    (typeof toolCall.command === "string" && toolCall.command.trim().length > 0
      ? toolCall.command
      : undefined);
  const command = nativeCommand ? boundCommandLine(nativeCommand.trim()) : undefined;
  const nativeCwd =
    input?.Cwd ??
    input?.WorkingDirectory ??
    input?.working_dir ??
    input?.workingDir ??
    input?.cwd ??
    output?.workingDir ??
    output?.working_dir;
  const cwd = nativeCwd?.trim() ? boundText(nativeCwd.trim()) : undefined;
  const nativeOutput = output?.combinedOutput ?? output?.combined_output;
  const aggregatedOutput = nativeOutput === undefined ? undefined : boundCommandText(nativeOutput);
  const exitCode = output?.exitCode ?? output?.exit_code;
  const imagePath = localImagePath(output?.imagePath);
  const sanitizedData = sanitizeAntigravityToolPayload(toolCall.data);
  const data: Record<string, unknown> = Predicate.isObject(sanitizedData) ? sanitizedData : {};
  const kind = toolCall.kind ?? (command !== undefined ? "execute" : undefined);
  if (kind !== undefined) data.kind = kind;
  if (command !== undefined) data.command = command;
  if (cwd !== undefined) data.cwd = cwd;
  if (imagePath !== undefined) data.imagePath = imagePath;
  if (kind === "edit") {
    const failed = toolCall.status === "failed";
    // A failed edit changed nothing, and an omitted marker (possibly merged from an earlier
    // frame) would hide its error text.
    const content = (Array.isArray(data.content) ? data.content : []).filter(
      (entry) =>
        !failed ||
        !(
          Predicate.isObject(entry) &&
          Predicate.isObject(entry.patch) &&
          entry.patch.format === "omitted"
        ),
    );
    // Full-access edits report only a path; without a hunk the checkpoint diff is the review.
    data.content = content.some((entry) => Predicate.isObject(entry) && entry.type === "diff")
      ? withAntigravityEditPatches(
          content,
          data,
          toolCall.status === "pending" ? readPreEditFile : undefined,
        )
      : failed
        ? content
        : [...content, { type: "diff", patch: { format: "omitted" } }];
  }
  if (kind === "execute") {
    data.item = {
      ...(Predicate.isObject(data.item) ? data.item : {}),
      ...(command !== undefined ? { command } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(aggregatedOutput !== undefined ? { aggregatedOutput } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
    };
  }
  // agy reports run_command as completed even when the shell exits non-zero.
  const status =
    kind === "execute" &&
    toolCall.status === "completed" &&
    exitCode !== undefined &&
    exitCode !== 0
      ? "failed"
      : toolCall.status;
  const approvalCommand =
    status === "completed" || status === "failed"
      ? undefined
      : rawCommand !== undefined &&
          (previousApprovalCommand === undefined ||
            !isTruncatedPrefixOf(rawCommand, previousApprovalCommand))
        ? rawCommand
        : rawCommand === undefined &&
            toolCall.data.rawInput !== undefined &&
            !isEmptyRecord(toolCall.data.rawInput)
          ? undefined
          : previousApprovalCommand;
  const normalized: AcpToolCallState = {
    ...baseToolCall,
    ...(status !== undefined ? { status } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(command !== undefined ? { command } : {}),
    ...(approvalCommand !== undefined ? { approvalCommand } : {}),
    ...(toolCall.title !== undefined ? { title: boundText(toolCall.title) } : {}),
    ...(command !== undefined
      ? { detail: command }
      : toolCall.detail !== undefined
        ? { detail: boundText(toolCall.detail) }
        : {}),
    data,
  };
  return normalizeAntigravitySwarmToolPresentation(normalized);
}

const ANTIGRAVITY_SUBAGENT_TITLES = new Set([
  "Running start_subagent",
  "Run start_subagent?",
  "Running invoke_subagent",
  "Run invoke_subagent?",
  // agy 1.5 auto-approved calls.
  "Run invoke_subagent",
]);

const ANTIGRAVITY_SWARM_TOOLS = new Set([
  "swarm",
  "post_message",
  "read_board",
  "swarm_wait",
] as const);

export type AntigravitySwarmToolName = "swarm" | "post_message" | "read_board" | "swarm_wait";

const LEGACY_SWARM_TITLE_TO_TOOL = new Map<string, AntigravitySwarmToolName>([
  ["Running swarm", "swarm"],
  ["Run swarm?", "swarm"],
  ["Run swarm", "swarm"],
  ["Running post_message", "post_message"],
  ["Run post_message?", "post_message"],
  ["Run post_message", "post_message"],
  ["Running read_board", "read_board"],
  ["Run read_board?", "read_board"],
  ["Run read_board", "read_board"],
  ["Running swarm_wait", "swarm_wait"],
  ["Run swarm_wait?", "swarm_wait"],
  ["Run swarm_wait", "swarm_wait"],
]);

function readToolMeta(toolCall: AcpToolCallState, rawPayload?: unknown): unknown {
  const update = Predicate.isObject(rawPayload) ? rawPayload.update : undefined;
  if (Predicate.isObject(update) && update._meta !== undefined) return update._meta;
  return toolCall.data.meta ?? toolCall.data._meta;
}

function isSwarmToolName(value: unknown): value is AntigravitySwarmToolName {
  return (
    typeof value === "string" && ANTIGRAVITY_SWARM_TOOLS.has(value as AntigravitySwarmToolName)
  );
}

function identifyAntigravitySwarmToolCall(
  toolCall: AcpToolCallState,
  rawPayload?: unknown,
):
  | {
      readonly tool: AntigravitySwarmToolName;
      readonly action?: string | undefined;
      readonly mcp: boolean;
    }
  | undefined {
  const meta = readToolMeta(toolCall, rawPayload);
  const mcp = Predicate.isObject(meta) && meta.is_mcp_tool_call === true;
  const antigravity = Predicate.isObject(meta) ? meta.antigravity : undefined;
  const swarmMeta = Predicate.isObject(antigravity) ? antigravity.swarm : undefined;
  const metaTool = Predicate.isObject(swarmMeta) ? swarmMeta.tool : undefined;
  const tool = isSwarmToolName(metaTool)
    ? metaTool
    : toolCall.title === undefined
      ? undefined
      : LEGACY_SWARM_TITLE_TO_TOOL.get(toolCall.title.trim());
  if (tool === undefined) return undefined;
  if (
    (tool === "swarm" || tool === "post_message") &&
    toolCall.kind !== undefined &&
    toolCall.kind !== "other"
  ) {
    return undefined;
  }
  if (
    tool === "read_board" &&
    toolCall.kind !== undefined &&
    toolCall.kind !== "other" &&
    toolCall.kind !== "read"
  ) {
    return undefined;
  }
  if (
    tool === "swarm_wait" &&
    toolCall.kind !== undefined &&
    toolCall.kind !== "other" &&
    toolCall.kind !== "think"
  ) {
    return undefined;
  }
  const metaAction =
    Predicate.isObject(swarmMeta) && typeof swarmMeta.action === "string"
      ? swarmMeta.action.trim()
      : undefined;
  const rawInput = toolCall.data.rawInput;
  const inputAction =
    Predicate.isObject(rawInput) && typeof rawInput.action === "string"
      ? rawInput.action.trim()
      : undefined;
  const action = metaAction || inputAction;
  return { tool, ...(action === undefined ? {} : { action }), mcp };
}

function formatSwarmToolPresentation(
  tool: AntigravitySwarmToolName,
  action: string | undefined,
  rawInput: unknown,
): { readonly kind: NonNullable<AcpToolCallState["kind"]>; readonly title: string } {
  const input = Predicate.isObject(rawInput) ? rawInput : undefined;
  const cleanHandle = (value: unknown) =>
    typeof value === "string" ? value.trim().replace(/^@/, "") : "";
  const cleanChannel = (value: unknown) =>
    typeof value === "string" ? value.trim().replace(/^#/, "") : "";

  switch (tool) {
    case "swarm": {
      const name = cleanHandle(input?.name);
      switch (action?.toLowerCase()) {
        case "add": {
          const tasks = Array.isArray(input?.tasks) ? input.tasks.length : 0;
          const n =
            typeof input?.n === "number" && Number.isFinite(input.n) ? Math.trunc(input.n) : 0;
          const count = Math.max(tasks, n);
          if (count > 1 && name.length > 0) {
            return { kind: "other", title: `Add ${count} swarm workers (@${name}-1..${count})` };
          }
          if (count > 1) return { kind: "other", title: `Add ${count} swarm workers` };
          return {
            kind: "other",
            title: name.length > 0 ? `Add swarm worker @${name}` : "Add swarm worker",
          };
        }
        case "kill":
          return {
            kind: "other",
            title: name.length > 0 ? `Stop swarm worker @${name}` : "Stop swarm worker",
          };
        case "status":
          return { kind: "other", title: "Check swarm status" };
        case "models":
          return { kind: "other", title: "List swarm models" };
        case "model": {
          const model = typeof input?.model === "string" ? input.model.trim() : "";
          if (name.length > 0 && model.length > 0) {
            return { kind: "other", title: `Switch @${name} model to ${model}` };
          }
          if (name.length > 0) return { kind: "other", title: `Switch swarm model for @${name}` };
          if (model.length > 0) return { kind: "other", title: `Switch swarm model to ${model}` };
          return { kind: "other", title: "Switch swarm model" };
        }
        case "title": {
          const title = typeof input?.title === "string" ? input.title.trim() : "";
          return {
            kind: "other",
            title: title.length > 0 ? `Set swarm title "${title}"` : "Set swarm title",
          };
        }
        case "channel": {
          const op = typeof input?.op === "string" ? input.op.trim() : "";
          const channel = cleanChannel(input?.channel);
          if (op.length > 0 && channel.length > 0) {
            return { kind: "other", title: `Swarm channel ${op} #${channel}` };
          }
          return {
            kind: "other",
            title: op.length > 0 ? `Swarm channel ${op}` : "Manage swarm channels",
          };
        }
        case "join": {
          const swarm = typeof input?.swarm === "string" ? input.swarm.trim() : "";
          return {
            kind: "other",
            title: swarm.length > 0 ? `Join swarm ${swarm}` : "Join swarm",
          };
        }
        default:
          return { kind: "other", title: "Run swarm" };
      }
    }
    case "post_message": {
      const channel = cleanChannel(input?.channel);
      return {
        kind: "other",
        title:
          channel.length > 0 && channel !== "main" ? `Post to #${channel}` : "Post to swarm board",
      };
    }
    case "read_board": {
      if (input?.status === true) return { kind: "other", title: "Read swarm status" };
      const channel = cleanChannel(input?.channel);
      return {
        kind: "other",
        title:
          channel.length > 0 && channel !== "main" && channel !== "*"
            ? `Read #${channel}`
            : "Read swarm board",
      };
    }
    case "swarm_wait":
      return { kind: "think", title: "Wait for swarm board" };
  }
}

function normalizeAntigravitySwarmToolPresentation(toolCall: AcpToolCallState): AcpToolCallState {
  const swarm = identifyAntigravitySwarmToolCall(toolCall);
  if (swarm === undefined || swarm.mcp) return toolCall;
  const legacyTool =
    toolCall.title === undefined
      ? undefined
      : LEGACY_SWARM_TITLE_TO_TOOL.get(toolCall.title.trim());
  if (legacyTool === undefined) return toolCall;
  const presentation = formatSwarmToolPresentation(
    swarm.tool,
    swarm.action,
    toolCall.data.rawInput,
  );
  const existingMeta = Predicate.isObject(toolCall.data.meta) ? toolCall.data.meta : {};
  const existingAntigravity = Predicate.isObject(existingMeta.antigravity)
    ? existingMeta.antigravity
    : {};
  return {
    ...toolCall,
    kind: presentation.kind,
    title: boundText(presentation.title),
    data: {
      ...toolCall.data,
      meta: {
        ...existingMeta,
        antigravity: {
          ...existingAntigravity,
          swarm: {
            tool: swarm.tool,
            ...(swarm.action === undefined ? {} : { action: swarm.action }),
          },
        },
      },
    },
  };
}

export function antigravitySwarmAddChildSessionId(toolCall: AcpToolCallState): string | null {
  const output = toolCall.data.rawOutput;
  if (!Predicate.isObject(output) || typeof output.conversation_id !== "string") return null;
  const id = output.conversation_id.trim();
  return id.length > 0 ? id : null;
}

export function antigravitySwarmAddModel(toolCall: AcpToolCallState): string | null {
  const output = toolCall.data.rawOutput;
  if (Predicate.isObject(output) && typeof output.model === "string" && output.model.trim()) {
    return output.model.trim();
  }
  const input = toolCall.data.rawInput;
  if (Predicate.isObject(input) && typeof input.model === "string" && input.model.trim()) {
    return input.model.trim();
  }
  return null;
}

/** Classifies native Antigravity subagent and `swarm` worker launch tool calls. */
export function classifyAntigravitySubagentToolCall(
  toolCall: AcpToolCallState,
  rawPayload?: unknown,
): "subagent" | "mcp" | undefined {
  if (toolCall.kind !== undefined && toolCall.kind !== "other") return undefined;
  const swarm = identifyAntigravitySwarmToolCall(toolCall, rawPayload);
  if (swarm !== undefined) {
    if (swarm.tool !== "swarm") return undefined;
    if (swarm.mcp) return "mcp";
    return swarm.action?.toLowerCase() === "add" ? "subagent" : undefined;
  }
  if (toolCall.title === undefined || !ANTIGRAVITY_SUBAGENT_TITLES.has(toolCall.title)) {
    return undefined;
  }
  const meta = readToolMeta(toolCall, rawPayload);
  return Predicate.isObject(meta) && meta.is_mcp_tool_call === true ? "mcp" : "subagent";
}

const ANTIGRAVITY_DETACHED_SUBAGENT_CONTROL_TITLES = new Set([
  "Run send_message",
  "Running send_message",
  "Run send_message?",
  "Run manage_subagents",
  "Running manage_subagents",
  "Run manage_subagents?",
]);

/** Native swarm and subagent coordination tools that can wake, park, or kill detached children. */
export function antigravityToolMayChangeOutlivingSubagents(toolCall: AcpToolCallState): boolean {
  const swarm = identifyAntigravitySwarmToolCall(toolCall);
  if (swarm !== undefined) return !swarm.mcp;
  if (
    toolCall.title === undefined ||
    !ANTIGRAVITY_DETACHED_SUBAGENT_CONTROL_TITLES.has(toolCall.title.trim())
  ) {
    return false;
  }
  const meta = readToolMeta(toolCall);
  return !(Predicate.isObject(meta) && meta.is_mcp_tool_call === true);
}

export function antigravitySubagentOutput(toolCall: AcpToolCallState): string | undefined {
  const output = toolCall.data.rawOutput;
  return typeof output === "string" && output.trim() ? boundText(output.trim()) : undefined;
}

/**
 * Antigravity ends each model reply with `usage_update`. When a prompt-steer arrives while a
 * reply is in flight, `agy acp` can finish that reply first and then handle the steer in a
 * follow-up reply within the same turn.
 */
export function createAntigravityPromptSteerBoundary(): AcpPromptSteerBoundary {
  let replyOpen = false;
  // The first reply after a steer that ends in text answers it; later tool calls must not fold it.
  let answeringSteer = false;
  let replyEndsInText = false;
  // That answer is final, so the adapter no longer reports it as a reply a new steer follows.
  let answeredSteer = false;
  // `usage_update` precedes the tool calls of its own model step, so a reply that ended in text is
  // complete only once the next step starts without one.
  let awaitingOwnToolCall = false;
  return {
    onSteerQueued: ({ previousPromptSettled, hasPendingSteers, hasAssistantReply }) => {
      if (!replyOpen && !hasPendingSteers && (hasAssistantReply || answeredSteer)) {
        answeringSteer = true;
        return "finalize_prior_reply";
      }
      if (replyOpen || hasPendingSteers || !previousPromptSettled) {
        return "defer";
      }
      answeringSteer = true;
      return "none";
    },
    onSessionUpdate: ({
      notification,
      ingestsOutput,
      hasPendingSteers,
      hasCompletedPreSteerReply,
      isKnownToolCall,
    }) => {
      const update = notification.update;
      if (update.sessionUpdate === "usage_update") {
        replyOpen = false;
        const answered = replyEndsInText;
        replyEndsInText = false;
        const previousReplyComplete = awaitingOwnToolCall && !answered;
        awaitingOwnToolCall = answered;
        if (hasPendingSteers) return "mark_reply_complete";
        if (previousReplyComplete) return "finalize_substantive_reply";
        if (!answeringSteer || !answered) return "none";
        answeringSteer = false;
        answeredSteer = true;
        return "finalize_reply";
      }
      if (
        !ingestsOutput ||
        isAntigravityForwardedChildToolUpdate(notification) ||
        ((update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") &&
          isKnownToolCall)
      ) {
        return "none";
      }
      replyOpen = true;
      answeredSteer = false;
      if (update.sessionUpdate === "agent_message_chunk") replyEndsInText = true;
      if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
        replyEndsInText = false;
      }
      const previousReplyComplete =
        awaitingOwnToolCall &&
        (update.sessionUpdate === "agent_message_chunk" ||
          update.sessionUpdate === "agent_thought_chunk");
      awaitingOwnToolCall = false;
      if (!hasCompletedPreSteerReply || !hasPendingSteers) {
        return previousReplyComplete ? "finalize_substantive_reply" : "none";
      }
      answeringSteer = true;
      return "release_deferred";
    },
    onPermissionRequest: ({
      request,
      hasPendingSteers,
      hasCompletedPreSteerReply,
      isKnownToolCall,
    }) => {
      if (
        isKnownToolCall ||
        antigravityChildToolSessionId(request.toolCall.toolCallId, request.sessionId) !== undefined
      ) {
        return "none";
      }
      replyOpen = true;
      answeredSteer = false;
      awaitingOwnToolCall = false;
      if (!hasCompletedPreSteerReply || !hasPendingSteers) return "none";
      answeringSteer = true;
      return "release_deferred";
    },
    onUserInputRequest: ({ hasPendingSteers, hasCompletedPreSteerReply }) => {
      replyOpen = true;
      answeredSteer = false;
      awaitingOwnToolCall = false;
      if (!hasCompletedPreSteerReply || !hasPendingSteers) return "none";
      answeringSteer = true;
      return "release_deferred";
    },
    onReplyResumed: (answeredRequest) => {
      // Answering a background subagent's request resumes that subagent, not this reply.
      if (
        answeredRequest !== undefined &&
        antigravityChildToolSessionId(
          answeredRequest.toolCall.toolCallId,
          answeredRequest.sessionId,
        ) !== undefined
      ) {
        return;
      }
      replyOpen = true;
      answeredSteer = false;
    },
  };
}
