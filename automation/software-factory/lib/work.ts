// What the factory reads from and writes to TruSphere Work, as plain data.

export const PROJECT_KEY = "HUB";
export const LABEL = "problem-report";
/** Event types (workEventTypes.ts) that can mean a new or changed problem report. */
export const EVENT_TYPES: ReadonlyArray<string> = ["item.created", "item.commented"];

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown) => (typeof value === "string" ? value : undefined);

/** A Work webhook delivery (WorkWebhookService.ts `WorkWebhookPayload`), or why it is not one. */
export type WorkEvent =
  | {
      readonly ok: true;
      readonly id: string;
      readonly type: string;
      readonly projectKey: string | null;
      readonly itemKey: string | null;
    }
  | { readonly ok: false; readonly reason: string };

export const parseWorkEvent = (rawBody: string): WorkEvent => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return { ok: false, reason: "body is not JSON" };
  }
  if (!isObject(parsed)) return { ok: false, reason: "body is not an event" };
  const id = text(parsed["id"]);
  const type = text(parsed["type"]);
  if (id === undefined || type === undefined)
    return { ok: false, reason: "event has no id or type" };
  const project = isObject(parsed["project"]) ? parsed["project"] : undefined;
  const item = isObject(parsed["item"]) ? parsed["item"] : undefined;
  return {
    ok: true,
    id,
    type,
    projectKey: text(project?.["key"]) ?? null,
    itemKey: text(item?.["key"]) ?? null,
  };
};

/** Why the hook ignores an event before reading the item, or `null` when the item is worth a look. */
export const eventSkipReason = (event: WorkEvent): string | null => {
  if (!event.ok) return event.reason;
  if (!EVENT_TYPES.includes(event.type)) return `event ${event.type} is not watched`;
  if (event.projectKey !== PROJECT_KEY) return `event is not in project ${PROJECT_KEY}`;
  if (event.itemKey === null) return "event names no item";
  return null;
};

/**
 * Whether an item row carries the label. Rows name labels in several shapes (names, `{ id, name }`,
 * `{ labelId }`, `{ label: { … } }`), so any of them matches by name or by the label's id.
 */
export const hasLabel = (item: unknown, label: { readonly name: string; readonly id?: string }) => {
  if (!isObject(item)) return false;
  const lists = [item["labels"], item["labelIds"], item["labelNames"]];
  const values = lists.flatMap((list) =>
    Array.isArray(list) ? list : isObject(list) ? Object.values(list) : [],
  );
  return values.some((entry) => {
    const candidates = isObject(entry)
      ? [
          entry["name"],
          entry["id"],
          entry["labelId"],
          ...(isObject(entry["label"]) ? [entry["label"]["name"], entry["label"]["id"]] : []),
        ]
      : [entry];
    return candidates.some(
      (candidate) =>
        typeof candidate === "string" &&
        (candidate.toLowerCase() === label.name.toLowerCase() || candidate === label.id),
    );
  });
};

/** An item row's human key (HUB-12): `key` when the row has one, else project key and sequence. */
export const itemKeyOf = (row: unknown, projectKey: string): string | null => {
  if (!isObject(row)) return null;
  const key = text(row["key"]);
  if (key !== undefined) return key;
  const sequence = row["sequence"] ?? row["number"];
  return typeof sequence === "number" ? `${projectKey}-${sequence}` : null;
};

/** Whether a row's state is still open (not completed, cancelled or archived). */
export const isOpen = (row: unknown) => {
  if (!isObject(row)) return false;
  if (row["archivedAt"] !== undefined && row["archivedAt"] !== null) return false;
  const state = isObject(row["state"]) ? row["state"] : undefined;
  const group = text(row["stateGroup"]) ?? text(state?.["stateGroup"]) ?? text(state?.["group"]);
  return group !== "COMPLETED" && group !== "CANCELLED";
};

export const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

/**
 * The marker that ends every factory comment. Work sanitises comment HTML with an allow-list
 * that drops HTML comments, so `<!-- … -->` would never come back: the marker is a visible
 * `<code>` line instead, and matching looks for its text in either HTML or plain bodies.
 */
export const marker = (step: string) => `factory-step:${step}`;

/** One factory comment: a bold headline, plain lines, then the step marker. Everything is escaped. */
export const renderComment = (step: string, headline: string, lines: ReadonlyArray<string> = []) =>
  [
    `<p><strong>Software Factory: ${escapeHtml(headline)}</strong></p>`,
    ...lines.map((line) => `<p>${escapeHtml(line)}</p>`),
    `<p><code>${escapeHtml(marker(step))}</code></p>`,
  ].join("");

/** Whether one of the comments already carries the step's marker (a retried step posts nothing). */
export const hasStepComment = (comments: ReadonlyArray<unknown>, step: string) => {
  const pattern = new RegExp(
    `factory-step:${step.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w/-])`,
  );
  return comments.some((comment) => {
    if (!isObject(comment)) return false;
    return [comment["body"], comment["bodyHtml"], comment["bodyText"]].some(
      (body) => typeof body === "string" && pattern.test(body),
    );
  });
};

/** Report attachments the intake writes: `report-<reportId>.ndjson`. */
export const reportIdOf = (fileName: string) =>
  /^report-([A-Za-z0-9-]{1,80})\.ndjson$/.exec(fileName)?.[1] ?? null;
