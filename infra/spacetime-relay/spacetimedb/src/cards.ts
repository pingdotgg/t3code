// Lock-screen card content and delivery rules. Pure: `deliver_card` in
// index.ts feeds it rows and sends what it returns.

// Mirrors RelayAgentActivityAggregateState in packages/contracts/src/relay.ts,
// which the phone decodes.
export type Phase =
  | "starting"
  | "running"
  | "waiting_for_approval"
  | "waiting_for_input"
  | "completed"
  | "failed"
  | "stale";

export type ActivityState = {
  environmentId: string;
  threadId: string;
  projectTitle: string;
  threadTitle: string;
  modelTitle: string;
  phase: Phase;
  updatedAt: string; // ISO 8601
  deepLink: string;
};

export type AggregateRow = ActivityState & { status: string };

export type Aggregate = {
  title: string;
  subtitle: string;
  activeCount: number;
  updatedAt: string;
  activities: AggregateRow[];
};

// The Live Activity banner renders up to five rows; the expanded Dynamic
// Island shows the top three.
const MAX_ACTIVITY_ROWS = 5;
// Finished threads keep a Done/Failed row this long.
const TERMINAL_DISPLAY_TTL_MS = 15 * 60 * 1_000;
// An environment that dies mid-run never publishes a terminal state, so rows
// expire. Waiting phases can sit for hours on an ignored approval prompt.
const RUNNING_TTL_MS = 2 * 60 * 60 * 1_000;
const WAITING_TTL_MS = 24 * 60 * 60 * 1_000;

// Matches the web sidebar's pill wording so a thread reads the same everywhere.
export const STATUS: Record<Phase, string> = {
  waiting_for_approval: "Approval",
  waiting_for_input: "Input",
  completed: "Done",
  failed: "Failed",
  starting: "Connecting",
  running: "Working",
  stale: "Waiting",
};

export const TERMINAL_PHASES = ["completed", "failed"] as const;
export const isTerminal = (phase: string) => (TERMINAL_PHASES as readonly string[]).includes(phase);
export const needsAttention = (phase: string) =>
  phase === "waiting_for_approval" || phase === "waiting_for_input";

function phasePriority(phase: Phase) {
  if (needsAttention(phase)) return 0;
  if (phase === "failed") return 1;
  if (phase === "starting" || phase === "running") return 2;
  return 3;
}

const byPriority = (a: AggregateRow, b: AggregateRow) =>
  phasePriority(a.phase) - phasePriority(b.phase);

function expiresAt(state: Pick<ActivityState, "phase" | "updatedAt">) {
  const ttl =
    state.phase === "running" || state.phase === "starting" ? RUNNING_TTL_MS : WAITING_TTL_MS;
  return Date.parse(state.updatedAt) + ttl;
}

export function truncate(value: string, max: number) {
  const trimmed = value.trim();
  if (trimmed.length <= max) return trimmed;
  // A cut between a surrogate pair would leave half an emoji.
  return (
    trimmed
      .slice(0, max - 3)
      .replace(/[\uD800-\uDBFF]$/u, "")
      .trimEnd() + "..."
  );
}

/** A same-app path the phone may open, or "/". */
export function appPath(value: string) {
  const path = value.trim();
  return path.startsWith("/") && !path.startsWith("//") ? truncate(path, 512) : "/";
}

function row(state: ActivityState): AggregateRow {
  return {
    environmentId: state.environmentId,
    threadId: state.threadId,
    projectTitle: truncate(state.projectTitle, 120),
    threadTitle: truncate(state.threadTitle, 120),
    modelTitle: truncate(state.modelTitle, 120),
    phase: state.phase,
    status: STATUS[state.phase],
    updatedAt: state.updatedAt,
    deepLink: appPath(state.deepLink),
  };
}

/** The card content for one account's agents, or null when there is nothing to show. */
export function makeAggregate(states: readonly ActivityState[], nowMs: number): Aggregate | null {
  const active = states.filter((s) => !isTerminal(s.phase) && nowMs <= expiresAt(s));
  // Recently finished threads ride along after the active ones, so a
  // completion shows as Done/Failed instead of the row vanishing.
  const finished = states
    .filter(
      (s) => isTerminal(s.phase) && nowMs - Date.parse(s.updatedAt) <= TERMINAL_DISPLAY_TTL_MS,
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const newest = finished[0];
  if (active.length === 0 && !newest) return null;
  const updatedAt = [...active, ...finished]
    .map((s) => s.updatedAt)
    .sort()
    .pop()!;
  return {
    title: "T3 Code",
    subtitle:
      active.length > 0
        ? "Agent work in progress"
        : newest?.phase === "failed"
          ? "Agent work failed"
          : "Agent work completed",
    activeCount: active.length,
    updatedAt,
    activities: [...active.map(row).sort(byPriority), ...finished.map(row)].slice(
      0,
      MAX_ACTIVITY_ROWS,
    ),
  };
}

const MIN_CARD_INTERVAL_MS = 15_000;
// The app arms a card as the user starts work, which can be before the
// environment's first publish for it lands.
const FRESHLY_ARMED_GRACE_MS = 2 * 60 * 1_000;
const FRESH_TERMINAL_MS = 2 * 60 * 1_000;

const rowKey = (r: AggregateRow) => JSON.stringify([r.environmentId, r.threadId]);

function newlyWaiting(previous: Aggregate, next: Aggregate) {
  const waiting = new Set(previous.activities.filter((r) => needsAttention(r.phase)).map(rowKey));
  return next.activities.filter((r) => needsAttention(r.phase) && !waiting.has(rowKey(r)));
}

// Includes threads whose running state the phone never saw.
function newlyFinished(previous: Aggregate, next: Aggregate) {
  const phases = new Map(previous.activities.map((r) => [rowKey(r), r.phase]));
  return next.activities.filter(
    (r) => isTerminal(r.phase) && !isTerminal(phases.get(rowKey(r)) ?? "running"),
  );
}

export type CardPlan =
  | { send: "update"; priority: "5" | "10"; alerting: AggregateRow[] }
  | { send: "end" }
  | { waitUntilMs: number }
  | null;

/**
 * `sent` is the JSON of the aggregate last sent to this phone; "" (unknown)
 * always sends, since a re-registered Android phone may show a card whose
 * clearing push was lost.
 */
export function planCard(input: {
  ios: boolean;
  enabled: boolean;
  next: Aggregate | null;
  sent: string;
  sentAtMs: number;
  armedAtMs: number;
  nowMs: number;
}): CardPlan {
  const { next, nowMs } = input;
  if (!input.enabled) return input.ios ? { send: "end" } : null;
  if (input.ios && next === null) {
    const graceEndsMs = input.armedAtMs + FRESHLY_ARMED_GRACE_MS;
    return nowMs < graceEndsMs ? { waitUntilMs: graceEndsMs } : { send: "end" };
  }
  if (JSON.stringify(next) === input.sent) return null;
  const previous = input.sent ? (JSON.parse(input.sent) as Aggregate | null) : null;
  const waiting = previous && next ? newlyWaiting(previous, next) : [];
  const finished = previous && next ? newlyFinished(previous, next) : [];
  const retryAtMs = input.sentAtMs + MIN_CARD_INTERVAL_MS;
  // A count change, a new wait, or a finish is never throttled. Otherwise the
  // update waits out the interval rather than being dropped.
  if (
    previous &&
    next &&
    previous.activeCount === next.activeCount &&
    waiting.length === 0 &&
    finished.length === 0 &&
    nowMs < retryAtMs
  ) {
    return { waitUntilMs: retryAtMs };
  }
  // New waits outrank finishes; older completions (a restarted server
  // republishing) are not news.
  const alerting =
    waiting.length > 0
      ? waiting
      : finished.filter((r) => nowMs - Date.parse(r.updatedAt) <= FRESH_TERMINAL_MS);
  return { send: "update", priority: alerting.length > 0 ? "10" : "5", alerting };
}

// Updates only follow events, so a healthy agent can be quiet for minutes;
// ten minutes still bounds how long a dead environment looks alive.
const STALE_AFTER_SECONDS = 10 * 60;
// An end carries no content, so get the frozen card off the lock screen fast.
const END_DISMISS_AFTER_SECONDS = 15;

// APNs rejects a Live Activity payload over 4 KB, which would freeze the card.
const LIVE_ACTIVITY_MAX_BYTES = 4096;
const MAX_TEXT_LENGTH = 120;
const MIN_FITTED_TEXT_LENGTH = 8;

/**
 * The APNs `liveactivity` payload: `null` ends the card; an `alert` wakes the
 * screen. Multibyte text can overflow 4 KB, so text shrinks to fit, then the
 * lowest-priority rows go, since links and ids can't shrink.
 */
export function liveActivityPayload(
  aggregate: Aggregate | null,
  nowMs: number,
  alert?: { title: string; body: string },
) {
  let payload = buildLiveActivityPayload(aggregate, nowMs, alert);
  if (!aggregate) return payload;
  const encoder = new TextEncoder();
  let rowCount = aggregate.activities.length;
  let maxLength = MAX_TEXT_LENGTH;
  while (
    encoder.encode(JSON.stringify(payload)).length > LIVE_ACTIVITY_MAX_BYTES &&
    (rowCount > 0 || maxLength > MIN_FITTED_TEXT_LENGTH)
  ) {
    if (maxLength > MIN_FITTED_TEXT_LENGTH) {
      maxLength = Math.floor(maxLength * 0.8);
    } else {
      rowCount -= 1;
      maxLength = MAX_TEXT_LENGTH;
    }
    payload = buildLiveActivityPayload(
      {
        ...aggregate,
        activities: aggregate.activities.slice(0, rowCount).map((r) => ({
          ...r,
          projectTitle: truncate(r.projectTitle, maxLength),
          threadTitle: truncate(r.threadTitle, maxLength),
          modelTitle: truncate(r.modelTitle, maxLength),
        })),
      },
      nowMs,
      alert && { title: truncate(alert.title, maxLength), body: truncate(alert.body, maxLength) },
    );
  }
  return payload;
}

function buildLiveActivityPayload(
  aggregate: Aggregate | null,
  nowMs: number,
  alert?: { title: string; body: string },
) {
  const timestamp = Math.floor(nowMs / 1000);
  return {
    aps: aggregate
      ? {
          timestamp,
          event: "update",
          "content-state": { name: "AgentActivity", props: JSON.stringify(aggregate) },
          "stale-date": timestamp + STALE_AFTER_SECONDS,
          ...(alert ? { alert: { ...alert, sound: "default" } } : {}),
        }
      : { timestamp, event: "end", "dismissal-date": timestamp + END_DISMISS_AFTER_SECONDS },
  };
}

/** When every row of the card has aged off it, so the card has nothing left to show. */
export function aggregateExpiresAtMs(aggregate: Aggregate | null) {
  return Math.max(
    0,
    ...(aggregate?.activities ?? []).map((r) =>
      isTerminal(r.phase) ? Date.parse(r.updatedAt) + TERMINAL_DISPLAY_TTL_MS : expiresAt(r),
    ),
  );
}

/** When the card last sent (`sent`, as `push_card` keeps it) has nothing left to show. */
export function sentCardExpiresAtMs(sent: string) {
  try {
    const aggregate = sent ? (JSON.parse(sent) as Aggregate | null) : null;
    return aggregate ? aggregateExpiresAtMs(aggregate) : Infinity;
  } catch {
    return Infinity;
  }
}

/**
 * The Android ongoing card's FCM data keys (AgentNotifications.kt renders
 * them). Android focuses the priority thread; `null` clears the card.
 */
export function androidCardData(aggregate: Aggregate | null) {
  const rows = [...(aggregate?.activities ?? [])].sort(byPriority);
  const activeCount = aggregate?.activeCount ?? 0;
  const attentionCount = rows.filter((r) => needsAttention(r.phase)).length;
  const clean = (value: string) => value.replace(/\s+/g, " ").trim();
  const hero = rows[0];
  const title =
    activeCount > 0
      ? `${activeCount} active agent${activeCount === 1 ? "" : "s"}${attentionCount ? ` · ${attentionCount} need${attentionCount === 1 ? "s" : ""} attention` : ""}`
      : rows.some((r) => r.phase === "failed")
        ? "Agent work failed"
        : "Agent work completed";
  const expiresAtMs = aggregateExpiresAtMs(aggregate);
  return {
    active: String(activeCount > 0),
    // Short enough for the status bar chip beside the app icon.
    activity_chip: activeCount > 0 ? (attentionCount > 0 ? "Review" : "Active") : "",
    activity_title: title,
    activity_phase: hero?.phase ?? "",
    activity_active_count: String(activeCount),
    activity_attention_count: String(attentionCount),
    activity_body: hero
      ? `${hero.status}: ${clean(hero.threadTitle)} · ${clean(hero.projectTitle)}`
      : "",
    // One key per row avoids double JSON encoding and lets the fitter trim rows.
    ...Object.fromEntries(
      rows.map((r, i) => [
        `activity_line_${i}`,
        [r.status, clean(r.threadTitle), clean(r.projectTitle)].join("\t"),
      ]),
    ),
    activity_path: hero?.deepLink ?? "/",
    activity_expires_at: String(expiresAtMs),
  };
}

/** Keeps Unicode, escaping and long rows within FCM's 4 KB data budget. */
export function fitFcmData(input: Readonly<Record<string, string>>): Record<string, string> {
  const data = { ...input };
  const encoder = new TextEncoder();
  const textKeys = Object.keys(data).filter(
    (key) => key.endsWith("_body") || key.endsWith("_title") || key.startsWith("activity_line_"),
  );
  while (encoder.encode(JSON.stringify(data)).length > 3800) {
    const key = textKeys.sort(
      (a, b) => encoder.encode(data[b]!).length - encoder.encode(data[a]!).length,
    )[0];
    if (!key) break;
    const parts = key.startsWith("activity_line_") ? data[key]!.split("\t") : [data[key]!];
    const part = parts.length === 3 ? (parts[1]!.length > parts[2]!.length ? 1 : 2) : 0;
    const characters = Array.from(parts[part]!);
    // Five characters would become four plus the ellipsis and never shrink.
    if (characters.length <= 5) {
      textKeys.splice(textKeys.indexOf(key), 1);
      continue;
    }
    parts[part] =
      characters
        .slice(0, Math.floor(characters.length * 0.8))
        .join("")
        .trimEnd() + "…";
    data[key] = parts.join("\t");
  }
  return data;
}
