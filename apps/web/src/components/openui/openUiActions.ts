import { sanitizeOpenUiUrl } from "./openUiUrl";
import { isRecord, stripInvisible } from "./openUiProps";

/** What a drafted reply may hold. A reviewer reads all of it, so there is no hidden payload. */
export const OPENUI_MAX_DRAFT_LENGTH = 4_000;
const MAX_FIELD_VALUE_LENGTH = 1_000;
const MAX_CONTEXT_LENGTH = 1_000;
const TRUNCATION_MARK = "…";

export interface OpenUiDraftField {
  readonly label: string;
  readonly value: string | boolean;
}

interface OpenUiDraft {
  readonly message: string;
  readonly context?: unknown;
  readonly formName?: string | undefined;
  readonly fields?: ReadonlyArray<OpenUiDraftField>;
}

/**
 * The only things a click can do. Whatever the model wrote is reduced to one of these, and
 * `draft` only ever lands in the composer for the user to review.
 */
export type OpenUiActionStep =
  | { readonly type: "draft"; readonly draft: OpenUiDraft }
  | { readonly type: "open_url"; readonly url: string }
  | { readonly type: "inert"; readonly reason: "blocked-link" | "unsupported" };

const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

function stepFrom(value: unknown, label: string): OpenUiActionStep | null {
  if (!isRecord(value)) return null;
  switch (value.type) {
    case "continue_conversation": {
      const params = isRecord(value.params) ? value.params : value;
      return {
        type: "draft",
        draft: { message: textOf(value.message) || label, context: params.context },
      };
    }
    case "open_url": {
      const params = isRecord(value.params) ? value.params : value;
      const url = sanitizeOpenUiUrl(params.url);
      return url === null ? { type: "inert", reason: "blocked-link" } : { type: "open_url", url };
    }
    default:
      return null;
  }
}

/**
 * Reduces a button's action to the one step it may take. No action drafts the label. Of several
 * steps only the first allowed one counts, so one click has one effect; `@Run`, `@Set`,
 * `@Reset` and library actions are never forwarded.
 */
export function reduceOpenUiAction(action: unknown, label: string): OpenUiActionStep {
  if (action === undefined || action === null) {
    return { type: "draft", draft: { message: label } };
  }
  if (!isRecord(action)) return { type: "inert", reason: "unsupported" };
  const steps = Array.isArray(action.steps) ? action.steps : [action];
  for (const step of steps) {
    const reduced = stepFrom(step, label);
    if (reduced !== null) return reduced;
  }
  return { type: "inert", reason: "unsupported" };
}

const truncate = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - TRUNCATION_MARK.length)}${TRUNCATION_MARK}`;

function renderFieldValue(value: string | boolean): string {
  if (typeof value === "boolean") return value ? "yes" : "no";
  const text = truncate(stripInvisible(value).trim(), MAX_FIELD_VALUE_LENGTH);
  if (text.length === 0) return "(empty)";
  // Continuation lines stay inside their list item.
  return text.replace(/\r?\n/g, "\n  ");
}

function jsonOf(context: unknown): string | null {
  if (context === undefined) return null;
  try {
    const json = JSON.stringify(context, null, 2);
    return json === undefined ? null : stripInvisible(json);
  } catch {
    return null;
  }
}

function fencedJson(json: string): string {
  const longestRun = Math.max(0, ...(json.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `${fence}json\n${truncate(json, MAX_CONTEXT_LENGTH)}\n${fence}`;
}

/**
 * The reply text a draft puts in the composer: the message, the form's answers as a list, and any
 * `@ToAssistant` context as a visible JSON block. The user reads and edits it before sending.
 */
export function formatOpenUiDraft(draft: OpenUiDraft): string {
  const parts = [stripInvisible(draft.message).trim()];
  if (draft.fields !== undefined && draft.fields.length > 0) {
    const heading =
      draft.formName === undefined ? "Form" : `Form: ${stripInvisible(draft.formName)}`;
    const rows = draft.fields.map(
      (field) => `- ${stripInvisible(field.label)}: ${renderFieldValue(field.value)}`,
    );
    parts.push([heading, ...rows].join("\n"));
  }
  const json = jsonOf(draft.context);
  if (json !== null) parts.push(`Context:\n${fencedJson(json)}`);
  return truncate(parts.filter((part) => part.length > 0).join("\n\n"), OPENUI_MAX_DRAFT_LENGTH);
}
