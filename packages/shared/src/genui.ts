// GenUI fences contain data only. Invalid entries are skipped without executing code.
export const GENUI_FENCE = "genui";

export const GENUI_VERSION = 1;

export const GENUI_MAX_BLOCKS = 8;
export const GENUI_MAX_ITEMS = 12;
const GENUI_MAX_ID_LENGTH = 100;
export const GENUI_MAX_LABEL_LENGTH = 200;
const GENUI_MAX_TEXT_LENGTH = 2000;
export const GENUI_MAX_CODE_LENGTH = 32_000;

export interface GenUiProgressItem {
  readonly label: string;
  /** Percent complete, 0 to 100. */
  readonly value: number;
  readonly hint?: string;
}

export interface GenUiProgressBlock {
  readonly type: "progress";
  readonly title?: string;
  readonly items: ReadonlyArray<GenUiProgressItem>;
}

export interface GenUiChecklistOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
}

export interface GenUiChecklistBlock {
  readonly type: "checklist";
  readonly title?: string;
  /** Single-select when false. Defaults to true. */
  readonly multiple?: boolean;
  /** Numbered steps with a progress count when true. */
  readonly ordered?: boolean;
  readonly options: ReadonlyArray<GenUiChecklistOption>;
}

export type GenUiResultStatus = "success" | "failure" | "info";

export interface GenUiResultBlock {
  readonly type: "result";
  readonly status: GenUiResultStatus;
  readonly title: string;
  readonly summary?: string;
  readonly details?: string;
}

export interface GenUiActionButton {
  readonly id: string;
  readonly label: string;
  /** Plain text copied to the clipboard when the button is pressed. */
  readonly text: string;
}

export interface GenUiActionsBlock {
  readonly type: "actions";
  readonly title?: string;
  readonly buttons: ReadonlyArray<GenUiActionButton>;
}

export type GenUiBlock =
  | GenUiProgressBlock
  | GenUiChecklistBlock
  | GenUiActionsBlock
  | GenUiResultBlock;

export interface GenUiDocument {
  readonly version: typeof GENUI_VERSION;
  readonly blocks: ReadonlyArray<GenUiBlock>;
}

type RecordLike = Record<string, unknown>;

function isRecord(value: unknown): value is RecordLike {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readText(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text.length > 0 && text.length <= maxLength ? text : null;
}

function readOptionalText(value: unknown, maxLength: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  return readText(value, maxLength) ?? undefined;
}

function readItems(value: unknown): ReadonlyArray<unknown> | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > GENUI_MAX_ITEMS) return null;
  return value;
}

function readProgressItem(value: unknown): GenUiProgressItem | null {
  if (!isRecord(value)) return null;
  const label = readText(value.label, GENUI_MAX_LABEL_LENGTH);
  const itemValue = value.value;
  if (
    label === null ||
    typeof itemValue !== "number" ||
    !Number.isFinite(itemValue) ||
    itemValue < 0 ||
    itemValue > 100
  ) {
    return null;
  }
  const hint = readOptionalText(value.hint, GENUI_MAX_LABEL_LENGTH);
  return hint === undefined ? { label, value: itemValue } : { label, value: itemValue, hint };
}

function readProgressBlock(value: RecordLike): GenUiProgressBlock | null {
  const rawItems = readItems(value.items);
  if (rawItems === null) return null;
  const items = rawItems
    .map(readProgressItem)
    .filter((item): item is GenUiProgressItem => item !== null);
  if (items.length === 0) return null;
  const title = readOptionalText(value.title, GENUI_MAX_LABEL_LENGTH);
  return title === undefined ? { type: "progress", items } : { type: "progress", title, items };
}

function readChecklistOption(value: unknown, index: number): GenUiChecklistOption | null {
  if (!isRecord(value)) return null;
  const label = readText(value.label, GENUI_MAX_LABEL_LENGTH);
  if (label === null) return null;
  const rawId = readOptionalText(value.id, GENUI_MAX_ID_LENGTH);
  const description = readOptionalText(value.description, GENUI_MAX_LABEL_LENGTH);
  const option: GenUiChecklistOption = { id: rawId ?? `option-${index}`, label };
  return description === undefined ? option : { ...option, description };
}

function readChecklistBlock(value: RecordLike): GenUiChecklistBlock | null {
  const rawOptions = readItems(value.options);
  if (rawOptions === null) return null;
  const seen = new Set<string>();
  const options: GenUiChecklistOption[] = [];
  rawOptions.forEach((raw, index) => {
    const option = readChecklistOption(raw, index);
    if (option === null || seen.has(option.id)) return;
    seen.add(option.id);
    options.push(option);
  });
  if (options.length === 0) return null;
  const title = readOptionalText(value.title, GENUI_MAX_LABEL_LENGTH);
  const multiple = value.multiple === false ? false : undefined;
  const ordered = value.ordered === true ? true : undefined;
  return {
    type: "checklist",
    ...(title === undefined ? {} : { title }),
    ...(multiple === undefined ? {} : { multiple }),
    ...(ordered === undefined ? {} : { ordered }),
    options,
  };
}

function readResultBlock(value: RecordLike): GenUiResultBlock | null {
  const title = readText(value.title, GENUI_MAX_LABEL_LENGTH);
  if (title === null) return null;
  const status: GenUiResultStatus =
    value.status === "success" || value.status === "failure" ? value.status : "info";
  const summary = readOptionalText(value.summary, GENUI_MAX_TEXT_LENGTH);
  const details = readOptionalText(value.details, GENUI_MAX_TEXT_LENGTH);
  return {
    type: "result",
    status,
    title,
    ...(summary === undefined ? {} : { summary }),
    ...(details === undefined ? {} : { details }),
  };
}

function readActionButton(value: unknown, index: number): GenUiActionButton | null {
  if (!isRecord(value)) return null;
  const label = readText(value.label, GENUI_MAX_LABEL_LENGTH);
  const text = readText(value.text, GENUI_MAX_TEXT_LENGTH);
  if (label === null || text === null) return null;
  const rawId = readOptionalText(value.id, GENUI_MAX_ID_LENGTH);
  return { id: rawId ?? `action-${index}`, label, text };
}

function readActionsBlock(value: RecordLike): GenUiActionsBlock | null {
  const rawButtons = readItems(value.buttons);
  if (rawButtons === null) return null;
  const seen = new Set<string>();
  const buttons: GenUiActionButton[] = [];
  rawButtons.forEach((raw, index) => {
    const button = readActionButton(raw, index);
    if (button === null || seen.has(button.id)) return;
    seen.add(button.id);
    buttons.push(button);
  });
  if (buttons.length === 0) return null;
  const title = readOptionalText(value.title, GENUI_MAX_LABEL_LENGTH);
  return title === undefined ? { type: "actions", buttons } : { type: "actions", title, buttons };
}

function readBlock(value: unknown): GenUiBlock | null {
  if (!isRecord(value)) return null;
  switch (value.type) {
    case "progress":
      return readProgressBlock(value);
    case "checklist":
      return readChecklistBlock(value);
    case "actions":
      return readActionsBlock(value);
    case "result":
      return readResultBlock(value);
    default:
      return null;
  }
}

export function parseGenUiDocument(value: unknown): GenUiDocument | null {
  if (!isRecord(value) || value.version !== GENUI_VERSION) return null;
  const rawBlocks = value.blocks;
  if (!Array.isArray(rawBlocks) || rawBlocks.length === 0 || rawBlocks.length > GENUI_MAX_BLOCKS) {
    return null;
  }
  const blocks = rawBlocks.map(readBlock).filter((block): block is GenUiBlock => block !== null);
  return blocks.length > 0 ? { version: GENUI_VERSION, blocks } : null;
}

/** Parses a `genui` fence body. Returns null for invalid JSON or an invalid document. */
export function parseGenUiCode(code: string): GenUiDocument | null {
  if (typeof code !== "string" || code.length > GENUI_MAX_CODE_LENGTH) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(code) as unknown;
  } catch {
    return null;
  }
  return parseGenUiDocument(parsed);
}

/**
 * Stable persistence key for a block's interactive state (e.g. checklist
 * selections). State is keyed by exact fence content: edited blocks start fresh.
 */
export function genUiStateKey(source: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < source.length; index++) {
    hash ^= source.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `t3.genui.v1.${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

/**
 * Persistence key for one checklist block in a scoped message fence.
 */
export function genUiChecklistStateKey(scope: string, code: string, index: number): string {
  return genUiStateKey(JSON.stringify(["message", scope, index, code]));
}

/** Checklist selections as Markdown task list, for copy/export. */
export function genUiSelectionMarkdown(
  block: GenUiChecklistBlock,
  selected: ReadonlySet<string>,
): string {
  return block.options
    .map((option) => `- [${selected.has(option.id) ? "x" : " "}] ${singleLine(option.label)}`)
    .join("\n");
}

/** Labels render inline, so exports must stay on one line to keep the task-list shape. */
function singleLine(text: string): string {
  return text.replace(/[\r\n]+/g, " ");
}
