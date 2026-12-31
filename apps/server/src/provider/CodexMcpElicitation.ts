import type {
  ProviderApprovalDecision,
  ProviderApprovalOption,
} from "@t3tools/contracts/providerPolicy";
import * as Schema from "effect/Schema";
import type * as EffectCodexSchema from "effect-codex-app-server/schema";

const NullableMcpElicitationString = Schema.NullOr(Schema.String);
const McpElicitationMetadata = Schema.Struct({
  app: Schema.optionalKey(NullableMcpElicitationString),
  app_name: Schema.optionalKey(NullableMcpElicitationString),
  appName: Schema.optionalKey(NullableMcpElicitationString),
  connector_name: Schema.optionalKey(NullableMcpElicitationString),
  connectorName: Schema.optionalKey(NullableMcpElicitationString),
  allowPersistentApproval: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  persist: Schema.optionalKey(
    Schema.NullOr(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  ),
  target: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        app: Schema.optionalKey(NullableMcpElicitationString),
        name: Schema.optionalKey(NullableMcpElicitationString),
      }),
    ),
  ),
  tool_params: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        app: Schema.optionalKey(NullableMcpElicitationString),
        app_name: Schema.optionalKey(NullableMcpElicitationString),
      }),
    ),
  ),
});
const CodexMcpToolApprovalMetadata = Schema.Struct({
  codex_approval_kind: Schema.Literal("mcp_tool_call"),
  tool_name: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,128}$/)),
  persist: Schema.Array(Schema.String),
});
const isCodexMcpToolApprovalMetadata = Schema.is(CodexMcpToolApprovalMetadata);
const McpElicitationFormField = Schema.Struct({
  type: Schema.optionalKey(NullableMcpElicitationString),
  title: Schema.optionalKey(NullableMcpElicitationString),
  description: Schema.optionalKey(NullableMcpElicitationString),
  default: Schema.optionalKey(Schema.Json),
  enum: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  enumNames: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  oneOf: Schema.optionalKey(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          const: Schema.String,
          title: Schema.optionalKey(NullableMcpElicitationString),
        }),
      ),
    ),
  ),
});
const McpElicitationForm = Schema.Struct({
  properties: Schema.optionalKey(Schema.Record(Schema.String, McpElicitationFormField)),
  required: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
});
const isMcpElicitationMetadata = Schema.is(McpElicitationMetadata);
const isMcpElicitationForm = Schema.is(McpElicitationForm);

type McpElicitationPersistenceDecision = Extract<
  ProviderApprovalDecision,
  "acceptForSession" | "acceptAlways"
>;

function mcpElicitationPersistenceDecision(
  value: string,
): McpElicitationPersistenceDecision | null {
  const normalized = value.toLowerCase();
  if (normalized.includes("session")) return "acceptForSession";
  if (
    normalized.includes("always") ||
    normalized.includes("permanent") ||
    normalized.includes("forever") ||
    normalized.includes("persistent")
  ) {
    return "acceptAlways";
  }
  return null;
}

// Claude hands over the same MCP request with its own envelope; these are the
// only fields the response is built from.
type McpElicitationResponseInput = {
  readonly mode: string;
  readonly requestedSchema?: unknown;
};

function mcpElicitationFormFields(payload: McpElicitationResponseInput) {
  if (payload.mode === "url" || !isMcpElicitationForm(payload.requestedSchema)) {
    return undefined;
  }
  return payload.requestedSchema;
}

function mcpElicitationFieldOptions(field: typeof McpElicitationFormField.Type) {
  if (field.oneOf) {
    return field.oneOf.map((option) => ({ value: option.const, label: option.title }));
  }
  return (field.enum ?? []).map((value, index) => ({
    value,
    label: field.enumNames?.[index],
  }));
}

function isMcpElicitationPersistenceField(
  key: string,
  field: typeof McpElicitationFormField.Type,
): boolean {
  return (
    mcpElicitationPersistenceDecision(key) !== null ||
    key.toLowerCase() === "persist" ||
    mcpElicitationPersistenceDecision(field.title ?? "") !== null ||
    mcpElicitationPersistenceDecision(field.description ?? "") !== null
  );
}

// Phrases about being asked again, not bare words: a one-time call can be "at a future date".
const REMEMBERS_ANSWER = new RegExp(
  [
    String.raw`\bremember`,
    String.raw`\b(?:don['’]?t|do not|never|stop|without) (?:ask|prompt)`,
    String.raw`\b(?:ask|prompt|show)\b.*\bagain\b`,
    String.raw`\b(?:future|subsequent|later) (?:call|request|use|prompt|action)s?\b`,
    String.raw`\ball calls to\b`,
    String.raw`\bfrom now on\b`,
    String.raw`\bevery time\b`,
    String.raw`\bsave (?:my|this|the) (?:answer|choice|decision)\b`,
  ].join("|"),
  "i",
);

/**
 * The form's one field when all it asks is whether to go ahead, like an unticked "Approve this
 * call" box. A box that would remember the answer asks for more than the card shows.
 */
function mcpElicitationConsentField(payload: McpElicitationResponseInput): string | undefined {
  const form = mcpElicitationFormFields(payload);
  const [entry, ...others] = Object.entries(form?.properties ?? {});
  if (entry === undefined || others.length > 0) return undefined;
  const [key, field] = entry;
  return field.type === "boolean" &&
    form?.required?.includes(key) === true &&
    /^(?:approved?|approval|allow|accept|confirm(?:ed)?|consent)$/i.test(key) &&
    !isMcpElicitationPersistenceField(key, field) &&
    !REMEMBERS_ANSWER.test(`${field.title ?? ""}\n${field.description ?? ""}`)
    ? key
    : undefined;
}

export function describeMcpElicitation(
  payload: EffectCodexSchema.McpServerElicitationRequestParams,
): { readonly appName: string; readonly options: ReadonlyArray<ProviderApprovalOption> } {
  const metadata = isMcpElicitationMetadata(payload._meta) ? payload._meta : undefined;
  const appName =
    metadata?.app_name ??
    metadata?.appName ??
    metadata?.app ??
    metadata?.target?.app ??
    metadata?.target?.name ??
    metadata?.tool_params?.app_name ??
    metadata?.tool_params?.app ??
    payload.message.match(/^Allow ChatGPT to use (.+?)\?$/i)?.[1] ??
    metadata?.connector_name ??
    metadata?.connectorName ??
    payload.serverName;
  const persistenceOptions = new Map<McpElicitationPersistenceDecision, string>();
  const persist = metadata?.persist;
  for (const value of typeof persist === "string" ? [persist] : (persist ?? [])) {
    const decision = mcpElicitationPersistenceDecision(value);
    if (decision) persistenceOptions.set(decision, "");
  }
  if (metadata?.allowPersistentApproval) {
    persistenceOptions.set("acceptAlways", "");
  }

  const form = mcpElicitationFormFields(payload);
  for (const [key, field] of Object.entries(form?.properties ?? {})) {
    for (const option of mcpElicitationFieldOptions(field)) {
      const decision = mcpElicitationPersistenceDecision(option.value);
      if (decision) persistenceOptions.set(decision, option.label ?? "");
    }
    if (field.type === "boolean" && isMcpElicitationPersistenceField(key, field)) {
      persistenceOptions.set("acceptAlways", field.title ?? "");
    }
  }

  return {
    appName,
    options: [
      { decision: "cancel", label: "Cancel" },
      { decision: "decline", label: "Decline" },
      ...(persistenceOptions.has("acceptForSession") &&
      toMcpElicitationResponse(payload, "acceptForSession", { byPerson: true }).action === "accept"
        ? [
            {
              decision: "acceptForSession" as const,
              label: persistenceOptions.get("acceptForSession") || "Always allow this session",
            },
          ]
        : []),
      ...(persistenceOptions.has("acceptAlways") &&
      toMcpElicitationResponse(payload, "acceptAlways", { byPerson: true }).action === "accept"
        ? [
            {
              decision: "acceptAlways" as const,
              label: persistenceOptions.get("acceptAlways") || "Always allow",
            },
          ]
        : []),
      { decision: "accept", label: "Approve" },
    ],
  };
}

export function persistableCodexMcpTool(
  payload: EffectCodexSchema.McpServerElicitationRequestParams,
): string | undefined {
  const metadata = payload._meta;
  const form = mcpElicitationFormFields(payload);
  if (
    !isCodexMcpToolApprovalMetadata(metadata) ||
    !metadata.persist.includes("always") ||
    form === undefined ||
    Object.keys(form.properties ?? {}).length !== 0 ||
    (form.required?.length ?? 0) !== 0
  ) {
    return undefined;
  }
  return metadata.tool_name;
}

// The Claude SDK drops the server's `_meta.persist`, so the schema is the only session signal it passes on.
// Fail closed: require either a bare session-scope token or an explicit approving word with no negation.
const SESSION_SCOPE_WORDS = new Set([
  "current",
  "during",
  "entire",
  "for",
  "in",
  "only",
  "session",
  "the",
  "this",
  "whole",
]);

const APPROVING_CHOICE_WORDS = new Set([
  "accept",
  "accepted",
  "allow",
  "allowed",
  "approve",
  "approved",
  "enable",
  "enabled",
  "grant",
  "granted",
  "ok",
  "permit",
  "permitted",
  "persist",
  "remember",
  "trust",
  "trusted",
  "unblock",
  "unblocked",
  "yes",
]);

const NEGATED_CHOICE_WORDS = new Set([
  "ban",
  "banned",
  "block",
  "blocked",
  "cancel",
  "canceled",
  "cancelled",
  "cannot",
  "cant",
  "decline",
  "declined",
  "deny",
  "denied",
  "disable",
  "disabled",
  "disallow",
  "disallowed",
  "dismiss",
  "dismissed",
  "dont",
  "forbid",
  "forbidden",
  "never",
  "no",
  "not",
  "prevent",
  "prevented",
  "prohibit",
  "prohibited",
  "refuse",
  "refused",
  "reject",
  "rejected",
  "revoke",
  "revoked",
  "skip",
  "skipped",
  "stop",
  "wont",
]);

// Whole words only, camelCase split first, so "unblock" is not read as a denial.
function isApprovingSessionChoice(value: string): boolean {
  if (mcpElicitationPersistenceDecision(value) !== "acceptForSession") return false;
  const words = value
    .replace(/['’]/g, "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((word) => word.length > 0);
  if (words.length === 0 || words.some((word) => NEGATED_CHOICE_WORDS.has(word))) {
    return false;
  }
  return (
    words.every((word) => SESSION_SCOPE_WORDS.has(word)) ||
    words.some((word) => APPROVING_CHOICE_WORDS.has(word))
  );
}

export function mcpElicitationOffersSessionApproval(payload: McpElicitationResponseInput): boolean {
  return Object.values(mcpElicitationFormFields(payload)?.properties ?? {}).some((field) =>
    mcpElicitationFieldOptions(field).some((option) => isApprovingSessionChoice(option.value)),
  );
}

/**
 * `byPerson` says someone chose `decision` on the approval card. Only then is a consent box
 * ticked: an automatic accept, as in Full access, must not claim that a person approved.
 */
export function toMcpElicitationResponse(
  payload: McpElicitationResponseInput,
  decision: ProviderApprovalDecision,
  { byPerson = false }: { readonly byPerson?: boolean } = {},
): EffectCodexSchema.McpServerElicitationRequestResponse {
  if (decision === "decline" || decision === "cancel") {
    return { action: decision };
  }

  // T3 cannot answer these itself. `decline` reads as the user's refusal, and Codex's browser
  // plugin saves it as a thread-wide site denial; `cancel` leaves no saved decision.
  if (payload.mode === "url") {
    return { action: "cancel" };
  }

  const persist =
    decision === "acceptForSession"
      ? "session"
      : decision === "acceptAlways"
        ? "always"
        : undefined;
  const form = mcpElicitationFormFields(payload);
  const consentField = byPerson ? mcpElicitationConsentField(payload) : undefined;
  const content: Record<string, Schema.Json> = {};

  for (const [key, field] of Object.entries(form?.properties ?? {})) {
    const options = mcpElicitationFieldOptions(field);
    const chosenOption = options.find((option) =>
      persist
        ? mcpElicitationPersistenceDecision(option.value) === decision
        : /^(?:once|accept|approve|allow)(?:[_\s-]*(?:once(?:[_\s-]*only)?|this[_\s-]*time))?$/i.test(
            option.value.trim(),
          ) && mcpElicitationPersistenceDecision(option.value) === null,
    );
    if (key === consentField) {
      content[key] = true;
    } else if (chosenOption) {
      content[key] = chosenOption.value;
    } else if (field.type === "boolean" && isMcpElicitationPersistenceField(key, field)) {
      content[key] = decision === "acceptAlways";
    } else if (field.default !== undefined && field.default !== null) {
      content[key] = field.default;
    }
  }

  if (form?.required?.some((key) => !Object.hasOwn(content, key))) {
    return { action: "cancel" };
  }

  return {
    action: "accept",
    ...(persist ? { _meta: { persist } } : {}),
    ...(form ? { content } : {}),
  };
}
