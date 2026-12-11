import { clipUtf16, type SpacePropertyType } from "@t2code/contracts/spaces";
import { type Json, isObject } from "./Json.ts";

const MAX_LINES = 30;
const MAX_VALUE_UNITS = 300;
const MAX_TOTAL_UNITS = 4000;

export interface RowTextProperty {
  readonly id: string;
  readonly name: string;
  readonly type: SpacePropertyType;
  readonly options: readonly { readonly option_id: string; readonly name: string }[];
}

export interface RowTextInput {
  readonly properties: readonly RowTextProperty[];
  readonly cells: { readonly [propertyId: string]: Json };
  readonly related: { readonly [pageId: string]: { readonly title: string } };
}

const flat = (text: string) => text.replace(/\s+/g, " ").trim();
const strings = (value: Json | undefined): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

const dateText = (value: Json | undefined) => {
  if (!isObject(value) || typeof value.start !== "string") return "";
  return typeof value.end === "string" ? `${value.start} → ${value.end}` : value.start;
};

const computedText = (value: Json | undefined) => {
  if (!isObject(value)) return "";
  switch (value.type) {
    case "string":
    case "number":
    case "boolean":
      return value.value === null || typeof value.value === "object" ? "" : String(value.value);
    case "date":
      return dateText(value.value);
    default:
      return "";
  }
};

const valueText = (
  property: RowTextProperty,
  value: Json | undefined,
  related: RowTextInput["related"],
): string => {
  if (value === undefined || value === null) return "";
  const optionName = (id: string) => property.options.find((o) => o.option_id === id)?.name ?? "";
  switch (property.type) {
    case "text":
      return Array.isArray(value)
        ? value
            .map((run) => (isObject(run) && typeof run.text === "string" ? run.text : ""))
            .join("")
        : "";
    case "number":
      return typeof value === "number" ? String(value) : "";
    case "select":
    case "status":
      return typeof value === "string" ? optionName(value) : "";
    case "multi_select":
      return strings(value).map(optionName).filter(Boolean).join(", ");
    case "date":
      return dateText(value);
    case "checkbox":
      return typeof value === "boolean" ? (value ? "Yes" : "No") : "";
    case "url":
    case "email":
    case "phone":
    case "created_time":
    case "last_edited_time":
      return typeof value === "string" ? value : "";
    case "relation":
      return strings(value)
        .map((id) => related[id]?.title || id)
        .join(", ");
    case "files":
      return Array.isArray(value)
        ? value
            .map((file) => (isObject(file) && typeof file.name === "string" ? file.name : ""))
            .filter(Boolean)
            .join(", ")
        : "";
    case "unique_id":
      if (!isObject(value) || typeof value.number !== "number") return "";
      return typeof value.prefix === "string" && value.prefix !== ""
        ? `${value.prefix}-${value.number}`
        : String(value.number);
    case "formula":
    case "rollup":
      return computedText(value);
    default:
      return "";
  }
};

/** One `- name: value` line per filled property in schema order; bounded so a wide row cannot flood the prompt. */
export const rowPropertyLines = (input: RowTextInput): readonly string[] => {
  const lines: string[] = [];
  let total = 0;
  for (const property of input.properties) {
    if (lines.length === MAX_LINES) break;
    if (property.type === "title" || property.type === "agent_button") continue;
    const text = clipUtf16(
      flat(valueText(property, input.cells[property.id], input.related)),
      MAX_VALUE_UNITS,
    );
    if (text === "") continue;
    const line = `- ${flat(property.name)}: ${text}`;
    if (total + line.length > MAX_TOTAL_UNITS) break;
    total += line.length;
    lines.push(line);
  }
  return lines;
};
