// What each analytics event may carry at each tier. Every other property is dropped here, on the
// device, before the event is queued. Ingest (`/v2/events`) keeps the same lists and drops what it
// does not know, so a new event or property needs an entry in both before it is stored.

import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { DESKTOP_RENDERER_GONE_REASONS } from "@t3tools/contracts/resourceTelemetry";
import { CLIENT_LABS_SETTING_KEYS } from "@t3tools/contracts/settings";

import { TOOL_NAME_KEYS } from "./toolNames.ts";

/** The turn items that are tool calls, and the Full field that counts each kind per turn. */
export const TOOL_COUNT_FIELDS = {
  command_execution: "commandExecutionCount",
  file_change: "fileChangeCount",
  file_search: "fileSearchCount",
  web_search: "webSearchCount",
  subagent: "subagentCount",
  dynamic_tool: "dynamicToolCount",
} as const satisfies Partial<Record<OrchestrationV2TurnItem["type"], string>>;
export type ToolCountField = (typeof TOOL_COUNT_FIELDS)[keyof typeof TOOL_COUNT_FIELDS];

const RENDERER_GONE_REASONS: ReadonlyArray<string> = DESKTOP_RENDERER_GONE_REASONS;

type Check = (value: unknown) => unknown;
type Fields = Readonly<Record<string, Check>>;

interface EventSpec {
  /** Kept at Minimal and Full. */
  readonly fields: Fields;
  /** Kept at Full only. */
  readonly full?: Fields;
  /** Not sent at Minimal. */
  readonly fullOnly?: true;
  /** Sent alone, without the install ID or host context. */
  readonly omitInstallId?: true;
}

// Identifiers: no spaces, so no sentence or message fits.
const TOKEN = /^[A-Za-z0-9_$][A-Za-z0-9_.:/+@-]{0,127}$/;
// Product names from closed client reports, like a browser or a phone model.
const LABEL = /^[A-Za-z0-9][A-Za-z0-9 ._()+,-]{0,79}$/;
const SAFE_MODEL =
  /^(?:custom:[A-Za-z0-9._-]{1,64}|[A-Za-z0-9][A-Za-z0-9._:-]{0,63}(?:\/[A-Za-z0-9][A-Za-z0-9._:-]{0,63})?)$/;
const APP_FRAME =
  /^(?:(?:apps|packages)\/[a-z0-9-]{1,40}\/src\/[A-Za-z0-9_./-]{1,160}|(?:dist|assets)\/[A-Za-z0-9._-]{1,120})(?::\d{1,7})?$/;
const FEEDBACK_SUBJECT = /^[A-Za-z0-9_.:-]{1,64}(?: [A-Za-z0-9_-]{1,32}){0,3}$/;

const matches =
  (shape: RegExp): Check =>
  (value) =>
    typeof value === "string" && shape.test(value) && !value.includes("..") ? value : undefined;
const token = matches(TOKEN);
const version = matches(/^\d{1,5}(?:\.\d{1,5}){1,3}(?:[-+][0-9A-Za-z.]{1,32})?$/);
const label = matches(LABEL);
const bool: Check = (value) => (typeof value === "boolean" ? value : undefined);
const count: Check = (value) =>
  Number.isSafeInteger(value) && (value as number) >= 0 ? value : undefined;
const amount: Check = (value) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const oneOf = (...values: ReadonlyArray<string>): Check => {
  const allowed = new Set(values);
  return (value) => (typeof value === "string" && allowed.has(value) ? value : undefined);
};
// A model outside the catalog shape could name a private deployment, so it is replaced.
const model: Check = (value) =>
  value === undefined
    ? undefined
    : typeof value === "string" && SAFE_MODEL.test(value)
      ? value
      : "custom:unknown";
// One slow operation: a name from the code, never an argument, a path or a branch.
export const OPERATION_NAME = /^[A-Za-z][A-Za-z0-9-]{0,63}(?:\.[A-Za-z][A-Za-z0-9-]{0,63}){0,5}$/;
const slowOperation: Check = (value) => {
  if (typeof value !== "object" || value === null) return undefined;
  const { name, count: calls, p50Ms, p95Ms, maxMs } = value as Readonly<Record<string, unknown>>;
  const kept = {
    name: matches(OPERATION_NAME)(name),
    count: count(calls),
    p50Ms: amount(p50Ms),
    p95Ms: amount(p95Ms),
    maxMs: amount(maxMs),
  };
  return Object.values(kept).includes(undefined) ? undefined : kept;
};
// Counts under keys from a closed list. Any other key is dropped.
const counts =
  (keys: ReadonlySet<string>): Check =>
  (value) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    const kept = Object.entries(value).filter(
      ([key, entry]) => keys.has(key) && count(entry) !== undefined,
    );
    return kept.length > 0 ? Object.fromEntries(kept) : undefined;
  };
const list =
  (item: Check, max: number): Check =>
  (value) => {
    if (!Array.isArray(value)) return undefined;
    const kept = value
      .slice(0, max)
      .map(item)
      .filter((entry) => entry !== undefined);
    return kept.length > 0 ? kept : undefined;
  };
// Feedback text and its trace: FeedbackService scrubs and bounds them, and only a report the
// user approved carries them.
const approved: Check = (value) => value;

const CLIENT: Fields = {
  surface: oneOf("web", "desktop", "mobile", "cli"),
  appVersion: token,
  clientAppVersion: token,
  clientOs: token,
  os: token,
  clientDeviceType: token,
  webDeployment: token,
  clientBrowser: label,
  osMajorVersion: count,
  clientOsMajorVersion: count,
  deviceModel: label,
  clientDeviceModel: label,
  connectionMethod: token,
};

// Labs toggles a client keeps on the device. The server's own are in `nonDefaultSettingKeys`.
const CLIENT_FULL: Fields = { clientLabs: list(oneOf(...CLIENT_LABS_SETTING_KEYS), 8) };

const SELECTION: Fields = {
  reportVersion: count,
  provider: token,
  terminalStatus: token,
  usageStatus: token,
  localCommand: bool,
  model,
  effort: token,
  serviceTier: token,
  runtimeMode: token,
  interactionMode: token,
  createdBy: token,
  creationSource: token,
  scheduled: bool,
  subagent: bool,
  mixedModels: bool,
  observedModel: model,
  durationMs: amount,
  inputTokens: count,
  cachedInputTokens: count,
  cacheCreationTokens: count,
  outputTokens: count,
  reasoningTokens: count,
  otherInputTokens: count,
  otherOutputTokens: count,
};

const PROVIDER_FULL: Fields = {
  rawModel: token,
  observedRawModel: token,
  providerAuthKind: token,
  // A custom CLI build can report any text, so only a plain version passes.
  providerCliVersion: version,
  ttftMs: amount,
};

// How many tool calls of each kind a provider turn made, and how many generic tool calls by a
// name from the closed list. Never an MCP server name, a custom tool name or an argument.
const TOOL_COUNTS: Fields = {
  ...Object.fromEntries(Object.values(TOOL_COUNT_FIELDS).map((field) => [field, count])),
  toolNameCounts: counts(TOOL_NAME_KEYS),
};

const CHATGPT: Fields = {
  flow: token,
  intent: token,
  callbackMode: oneOf("server", "client"),
  outcome: token,
  durationMs: amount,
  failureStage: token,
  accountCountScope: token,
  connectedAccountCount: count,
  connectedConnectionCount: count,
  savedConnectionCount: count,
  unidentifiedConnectedConnectionCount: count,
};

const RAW_MODELS: Fields = { callerRawModel: token, targetRawModel: token };

const EVENTS: Readonly<Record<string, EventSpec>> = {
  "server.boot.heartbeat": {
    fields: { threadCount: count, projectCount: count },
    full: {
      providerInstanceCount: count,
      enabledDrivers: list(token, 32),
      nonDefaultSettingKeys: list(token, 64),
      dbSetupMs: amount,
      dbMigrated: bool,
    },
  },
  "client.turn.requested": { fields: CLIENT, full: CLIENT_FULL },
  "client.thread.started": { fields: { ...CLIENT, workspaceStrategy: token }, full: CLIENT_FULL },
  "feature.used": { fields: { feature: token, variant: token, surface: CLIENT.surface! } },
  "install.owner_observed": {
    fields: {
      ownerSource: token,
      ownerId: matches(/^[0-9a-f]{64}$/),
      observedBy: oneOf("server", "client"),
    },
  },
  "provider.turn.completed": {
    fields: {
      ...SELECTION,
      usageScope: token,
      usageReported: bool,
      hasSubagents: bool,
      segment: token,
      childKind: token,
    },
    full: { ...PROVIDER_FULL, ...TOOL_COUNTS },
  },
  "provider.request.completed": {
    fields: {
      ...SELECTION,
      requestKind: token,
      restartContinuation: bool,
      lifecycleObserved: bool,
      providerTurns: count,
      continuations: count,
      steeringRestarts: count,
      nativeChildTurns: count,
      childUsageStatus: token,
      childInputTokens: count,
      childOutputTokens: count,
      childrenRunning: bool,
    },
    full: PROVIDER_FULL,
  },
  "mcp.tool.invoked": {
    fields: {
      tool: token,
      outcome: oneOf("ok", "error"),
      errorCode: token,
      callerProvider: token,
      callerModel: model,
      callerOrigin: token,
      callerDepth: count,
      durationMs: amount,
      targetProvider: token,
      targetModel: model,
      targetRuntimeMode: token,
      targetInteractionMode: token,
      crossProvider: bool,
      targetChosen: bool,
      mode: token,
      waitTimedOut: bool,
      batchSize: count,
      workspace: token,
      delivery: token,
      bindToCurrentThread: bool,
    },
    full: RAW_MODELS,
  },
  "mcp.delegated_task.finished": {
    fields: {
      status: token,
      callerProvider: token,
      callerModel: model,
      targetProvider: token,
      targetModel: model,
      crossProvider: bool,
      completionWake: token,
      durationSeconds: amount,
    },
    full: RAW_MODELS,
  },
  "chatgpt.auth.started": { fields: CHATGPT },
  "chatgpt.auth.completed": { fields: CHATGPT },
  "chatgpt.transfer.started": { fields: CHATGPT },
  "chatgpt.transfer.completed": { fields: CHATGPT },
  "agent.feedback": {
    omitInstallId: true,
    fields: {
      kind: token,
      subject: matches(FEEDBACK_SUBJECT),
      errorCode: token,
      userRequested: bool,
      source: oneOf("mcp", "cli"),
      provider: token,
      model,
      expected: approved,
      actual: approved,
      workaround: approved,
      trace: approved,
    },
  },
  // Automatic reports: codes, app frames and counts. Never a message or a stack.
  "error.reported": {
    fullOnly: true,
    fields: {},
    full: {
      runtime: oneOf("server", "web", "desktop"),
      source: token,
      errorTag: token,
      fingerprint: matches(/^[0-9a-f]{16}$/),
      appFrames: list(matches(APP_FRAME), 8),
      provider: token,
      rawModel: token,
      suppressedCount: count,
    },
  },
  // A run that failed because its provider process ended by itself.
  "provider.session.crashed": { fullOnly: true, fields: {}, full: { provider: token } },
  // At most one an hour for each surface. `count` holds the crashes since the event before.
  "app.crashed": {
    fullOnly: true,
    fields: {},
    full: {
      surface: oneOf("server", "desktop_window"),
      reason: oneOf("unclean_exit", ...RENDERER_GONE_REASONS),
      count,
    },
  },
  "server.update.settled": {
    fullOnly: true,
    fields: {},
    full: {
      status: oneOf("committed", "rolled-back", "failed"),
      fromVersion: version,
      toVersion: version,
    },
  },
  // At most one every six hours, from timers the server keeps in fixed buckets.
  "server.perf.summary": {
    fullOnly: true,
    fields: {},
    full: {
      windowMinutes: count,
      databaseBytes: count,
      ...Object.fromEntries(
        ["rpc", "git"].flatMap((timer) => [
          [`${timer}Count`, count],
          [`${timer}P50Ms`, amount],
          [`${timer}P95Ms`, amount],
          [`${timer}MaxMs`, amount],
          [`${timer}Slowest`, list(slowOperation, 10)],
        ]),
      ),
    },
  },
  "perf.signal": {
    fullOnly: true,
    fields: {},
    full: {
      kind: oneOf("event_loop_stall"),
      delayMaxMs: amount,
      utilization: amount,
      rssMb: amount,
    },
  },
};

export interface ProjectedEvent {
  readonly properties: Readonly<Record<string, unknown>>;
  readonly omitInstallId: boolean;
}

/**
 * The properties `event` may send at `tier`, or undefined when the event has no field list or is
 * not sent at that tier. Projecting a Full event again at `minimal` gives its Minimal form.
 */
export function projectEvent(
  tier: "minimal" | "full",
  event: string,
  properties: Readonly<Record<string, unknown>> = {},
): ProjectedEvent | undefined {
  const spec = Object.hasOwn(EVENTS, event) ? EVENTS[event] : undefined;
  if (spec === undefined || (spec.fullOnly && tier !== "full")) return undefined;
  // Minimal keeps individual failures only. A queued Full count cannot survive a downgrade.
  const threadRead = event === "mcp.tool.invoked" && properties.tool === "t3_thread_read";
  if (
    threadRead &&
    tier === "minimal" &&
    (properties.outcome === "ok" || properties.batchSize !== undefined)
  )
    return undefined;
  const fields = tier === "full" ? { ...spec.fields, ...spec.full } : spec.fields;
  const kept: Record<string, unknown> = {};
  for (const [key, check] of Object.entries(fields)) {
    if (!Object.hasOwn(properties, key)) continue;
    const value = check(properties[key]);
    if (value !== undefined) kept[key] = value;
  }
  if (threadRead && tier === "full" && kept.delivery !== "inbound") {
    kept.batchSize = 1;
    delete kept.durationMs;
  }
  // Feedback text and its trace leave only in a report the user approved.
  if (event === "agent.feedback" && kept.userRequested !== true) {
    delete kept.expected;
    delete kept.actual;
    delete kept.workaround;
    if ("trace" in kept) kept.trace = null;
  }
  return { properties: kept, omitInstallId: spec.omitInstallId === true };
}
