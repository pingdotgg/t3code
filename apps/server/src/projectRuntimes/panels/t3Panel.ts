import {
  RuntimePanelState,
  type RuntimePanelResult,
  type RuntimePanelRow,
  type RuntimePanelSection,
  type RuntimePanelSummaryItem,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const MAX_SUMMARY_ITEMS = 8;
const MAX_SECTIONS = 8;
const MAX_ROWS_PER_SECTION = 100;
const MAX_TEXT_CHARS = 200;
const MAX_TITLE_CHARS = 100;

export type T3PanelDecode =
  | { readonly _tag: "Ok"; readonly result: RuntimePanelResult }
  | { readonly _tag: "Invalid"; readonly message: string };

const isPanelState = Schema.is(RuntimePanelState);

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const cut = (text: string, limit = MAX_TEXT_CHARS) => text.slice(0, limit);

const textOf = (value: unknown, limit = MAX_TEXT_CHARS): string | undefined =>
  typeof value === "string" && value.length > 0 ? cut(value, limit) : undefined;

const stateOf = (value: unknown): RuntimePanelState => (isPanelState(value) ? value : "info");

const finiteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const listOf = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

function decodeSummaryItem(raw: unknown): RuntimePanelSummaryItem | undefined {
  if (!isRecord(raw)) return undefined;
  const label = textOf(raw.label);
  const value = typeof raw.value === "string" ? cut(raw.value) : finiteNumber(raw.value);
  if (label === undefined || value === undefined) return undefined;
  const max = finiteNumber(raw.max);
  const unit = textOf(raw.unit);
  return {
    label,
    value,
    ...(max === undefined ? {} : { max }),
    ...(unit === undefined ? {} : { unit }),
    state: stateOf(raw.state),
  };
}

function decodeRow(raw: unknown): RuntimePanelRow | undefined {
  if (!isRecord(raw)) return undefined;
  const id = textOf(raw.id);
  const label = textOf(raw.label);
  if (id === undefined || label === undefined) return undefined;
  const state = stateOf(raw.state);
  const detail = typeof raw.detail === "string" ? cut(raw.detail) : undefined;
  const startedAt = typeof raw.startedAt === "string" ? cut(raw.startedAt) : undefined;
  const endedAt = typeof raw.endedAt === "string" ? cut(raw.endedAt) : undefined;
  const estimate = finiteNumber(raw.estimateSeconds);
  const threadId = textOf(raw.threadId);
  const actions = listOf(raw.actions)
    .filter((action): action is string => typeof action === "string")
    .map((action) => cut(action));
  return {
    id,
    label,
    state,
    ...(detail === undefined || detail === "" ? {} : { detail }),
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(endedAt === undefined ? {} : { endedAt }),
    ...(state === "queued" && estimate !== undefined && estimate >= 0
      ? { estimateSeconds: estimate }
      : {}),
    ...(threadId === undefined ? {} : { threadId }),
    ...(actions.length === 0 ? {} : { actions }),
  };
}

function decodeSection(raw: unknown): RuntimePanelSection | undefined {
  if (!isRecord(raw)) return undefined;
  const id = textOf(raw.id);
  if (id === undefined) return undefined;
  return {
    id,
    title: cut(typeof raw.title === "string" ? raw.title : "", MAX_TITLE_CHARS),
    rows: listOf(raw.rows)
      .flatMap((row) => decodeRow(row) ?? [])
      .slice(0, MAX_ROWS_PER_SECTION),
  };
}

/** Lenient on purpose: a tool may add fields or states without breaking the panel. */
export function decodeT3PanelV1(stdout: string): T3PanelDecode {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { _tag: "Invalid", message: "Panel output is not JSON" };
  }
  if (!isRecord(parsed)) return { _tag: "Invalid", message: "Panel output is not JSON" };
  if (parsed.version !== 1) {
    return { _tag: "Invalid", message: `Unsupported t3-panel version ${String(parsed.version)}` };
  }
  return {
    _tag: "Ok",
    result: {
      summary: listOf(parsed.summary)
        .flatMap((item) => decodeSummaryItem(item) ?? [])
        .slice(0, MAX_SUMMARY_ITEMS),
      sections: listOf(parsed.sections)
        .flatMap((section) => decodeSection(section) ?? [])
        .slice(0, MAX_SECTIONS),
    },
  };
}
