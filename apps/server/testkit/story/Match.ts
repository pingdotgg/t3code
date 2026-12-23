import * as DateTime from "effect/DateTime";

export const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Drops `raw` adapter inputs and renders dates as ISO strings so values compare and print stably. */
const normalize = (value: unknown): unknown => {
  if (value instanceof RegExp) return value;
  if (DateTime.isDateTime(value)) return DateTime.formatIso(value);
  if (Array.isArray(value)) return value.map(normalize);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(value)) {
      if (key !== "raw") out[key] = normalize(field);
    }
    return out;
  }
  return value;
};

const show = (value: unknown): string =>
  JSON.stringify(normalize(value), (_key, field) =>
    field instanceof RegExp ? String(field) : field,
  );

/** Object fields match partially, arrays element-wise, regexes test strings, the rest by value. */
export const partial = (expected: unknown, actual: unknown): boolean => {
  if (expected instanceof RegExp) return typeof actual === "string" && expected.test(actual);
  const e = normalize(expected);
  const a = normalize(actual);
  if (Array.isArray(e)) {
    return Array.isArray(a) && a.length === e.length && e.every((item, i) => partial(item, a[i]));
  }
  if (isRecord(e)) {
    return isRecord(a) && Object.entries(e).every(([key, field]) => partial(field, a[key]));
  }
  return show(e) === show(a);
};

export const clip = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

const brief = (value: unknown, depth = 0): string => {
  if (value instanceof RegExp) return String(value);
  if (DateTime.isDateTime(value)) return DateTime.formatIso(value);
  if (typeof value === "string") return JSON.stringify(clip(value, 32));
  if (Array.isArray(value)) {
    return depth > 0 ? `[${value.length}]` : `[${value.map((v) => brief(v, 1)).join(", ")}]`;
  }
  if (!isRecord(value)) return String(value);
  if (depth > 1) return "{…}";
  const fields = Object.entries(value)
    .filter(([key, field]) => key !== "raw" && field !== undefined)
    .map(([key, field]) => `${key}: ${brief(field, depth + 1)}`);
  return fields.length > 0 ? `{ ${fields.join(", ")} }` : "{}";
};

export const summarize = (value: unknown): string => clip(brief(value), 84);
