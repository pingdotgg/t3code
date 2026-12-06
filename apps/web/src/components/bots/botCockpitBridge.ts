import {
  type BotCockpitAppSnapshot,
  type BotDecision,
  type BotDecisionActionKind,
  type BotDecisionId,
  type BotDecisionRisk,
  type BotDecisionState,
  type BotId,
} from "@t3tools/contracts";

export const COCKPIT_BRIDGE_MAX_PROMPT_CHARS = 8_000;
export const COCKPIT_BRIDGE_MAX_ID_CHARS = 128;
export const COCKPIT_BRIDGE_MAX_PAYLOAD_BYTES = 16 * 1024;
export const COCKPIT_BRIDGE_MIN_ACTION_INTERVAL_MS = 2_000;

const COCKPIT_CSP_DIRECTIVES = [
  "default-src 'none'",
  "script-src 'unsafe-inline' blob:",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "media-src data: blob:",
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

const COCKPIT_CSP_META = `<meta http-equiv="Content-Security-Policy" content="${COCKPIT_CSP_DIRECTIVES}">`;
const DOCTYPE_PREFIX = /^\s*<!doctype\s+html[^>]*>/i;

// Decisions can never be resolved through iframe postMessage; only trusted host chrome resolves them.
export type CockpitHostBoundMessage =
  | { readonly type: "t3bot:ready" }
  | { readonly type: "t3bot:sendPrompt"; readonly prompt: string }
  | { readonly type: "t3bot:triggerRun"; readonly triggerId?: string };

export interface CockpitBridgeDecision {
  readonly id: BotDecisionId;
  readonly actionClass: string;
  readonly actionKind: BotDecisionActionKind;
  readonly title: string;
  readonly summary: string;
  readonly evidence: ReadonlyArray<string>;
  readonly proposedAction: unknown;
  readonly proposedActionJson: string;
  readonly risk: BotDecisionRisk;
  readonly state: BotDecisionState;
  readonly resolutionNote: string | null;
  readonly createdAt: string;
  readonly expiresAt: string | null;
  readonly resolvedAt: string | null;
}

export interface CockpitStateMessage {
  readonly type: "t3bot:state";
  readonly botId: BotId;
  readonly versionHash: string | null;
  readonly state: Readonly<Record<string, unknown>>;
  readonly decisions: ReadonlyArray<CockpitBridgeDecision>;
}

const FORBIDDEN_RECORD_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

const utf8Encoder = new TextEncoder();

const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const hasOnlyAllowedKeys = (
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): boolean => {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) return false;
  }
  return true;
};

const byteLength = (value: string): number => utf8Encoder.encode(value).byteLength;

const parseTrimmedString = (value: unknown, maxChars: number): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxChars) return null;
  return trimmed;
};

const parseJsonOrRaw = (json: string): unknown => {
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return json;
  }
};

const READY_KEYS: ReadonlySet<string> = new Set(["type"]);
const SEND_PROMPT_KEYS: ReadonlySet<string> = new Set(["type", "prompt"]);
const TRIGGER_RUN_KEYS: ReadonlySet<string> = new Set(["type", "triggerId"]);

/** Prepends an air-gapped CSP before any bot-authored tags or scripts run inside srcDoc. */
export function injectCockpitCsp(html: string): string {
  const withoutBom = html.startsWith("\uFEFF") ? html.slice(1) : html;
  const doctype = DOCTYPE_PREFIX.exec(withoutBom);
  if (doctype === null) {
    return `${COCKPIT_CSP_META}\n${withoutBom}`;
  }
  return `${doctype[0]}\n${COCKPIT_CSP_META}\n${withoutBom.slice(doctype[0].length)}`;
}

export function parseCockpitBridgeMessage(raw: unknown): CockpitHostBoundMessage | null {
  if (!isPlainRecord(raw)) return null;
  const type = raw.type;
  if (typeof type !== "string") return null;

  switch (type) {
    case "t3bot:ready": {
      if (!hasOnlyAllowedKeys(raw, READY_KEYS)) return null;
      return { type: "t3bot:ready" };
    }
    case "t3bot:sendPrompt": {
      if (!hasOnlyAllowedKeys(raw, SEND_PROMPT_KEYS)) return null;
      const prompt = parseTrimmedString(raw.prompt, COCKPIT_BRIDGE_MAX_PROMPT_CHARS);
      if (prompt === null) return null;
      if (byteLength(prompt) > COCKPIT_BRIDGE_MAX_PAYLOAD_BYTES) return null;
      return { type: "t3bot:sendPrompt", prompt };
    }
    case "t3bot:triggerRun": {
      if (!hasOnlyAllowedKeys(raw, TRIGGER_RUN_KEYS)) return null;
      if (raw.triggerId === undefined) return { type: "t3bot:triggerRun" };
      const triggerId = parseTrimmedString(raw.triggerId, COCKPIT_BRIDGE_MAX_ID_CHARS);
      if (triggerId === null) return null;
      if (byteLength(triggerId) > COCKPIT_BRIDGE_MAX_PAYLOAD_BYTES) return null;
      return { type: "t3bot:triggerRun", triggerId };
    }
    default:
      return null;
  }
}

export function buildCockpitStateMessage(
  snapshot: BotCockpitAppSnapshot,
  decisions: ReadonlyArray<BotDecision>,
): CockpitStateMessage {
  const state: Record<string, unknown> = {};
  for (const entry of snapshot.state) {
    if (FORBIDDEN_RECORD_KEYS.has(entry.key)) continue;
    state[entry.key] = parseJsonOrRaw(entry.valueJson);
  }

  const scopedDecisions: CockpitBridgeDecision[] = [];
  for (const decision of decisions) {
    if (decision.botId !== snapshot.botId) continue;
    scopedDecisions.push({
      id: decision.id,
      actionClass: decision.actionClass,
      actionKind: decision.actionKind,
      title: decision.title,
      summary: decision.summary,
      evidence: [...decision.evidence],
      proposedAction: parseJsonOrRaw(decision.proposedActionJson),
      proposedActionJson: decision.proposedActionJson,
      risk: decision.risk,
      state: decision.state,
      resolutionNote: decision.resolutionNote,
      createdAt: decision.createdAt,
      expiresAt: decision.expiresAt,
      resolvedAt: decision.resolvedAt,
    });
  }

  return {
    type: "t3bot:state",
    botId: snapshot.botId,
    versionHash: snapshot.versionHash,
    state,
    decisions: scopedDecisions,
  };
}
