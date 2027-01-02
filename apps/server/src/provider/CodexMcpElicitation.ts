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
const CodexMcpToolApproval = Schema.Struct({
  codex_approval_kind: Schema.Literal("mcp_tool_call"),
});
const isCodexMcpToolApproval = Schema.is(CodexMcpToolApproval);
const CodexMcpToolApprovalMetadata = Schema.Struct({
  ...CodexMcpToolApproval.fields,
  tool_name: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,128}$/)),
  persist: Schema.Array(Schema.String),
});
const isCodexMcpToolApprovalMetadata = Schema.is(CodexMcpToolApprovalMetadata);
const McpTitledChoices = Schema.Array(
  Schema.Struct({ const: Schema.String, title: Schema.optionalKey(NullableMcpElicitationString) }),
);
const McpElicitationFormField = Schema.Struct({
  type: Schema.optionalKey(NullableMcpElicitationString),
  title: Schema.optionalKey(NullableMcpElicitationString),
  description: Schema.optionalKey(NullableMcpElicitationString),
  default: Schema.optionalKey(Schema.Json),
  enum: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  enumNames: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  oneOf: Schema.optionalKey(Schema.NullOr(McpTitledChoices)),
  items: Schema.optionalKey(Schema.Struct({ anyOf: Schema.optionalKey(McpTitledChoices) })),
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

const defaultPersistenceLabels = {
  acceptForSession: "Always allow this session",
  acceptAlways: "Always allow",
};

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
  readonly _meta?: unknown;
};

function mcpElicitationFormFields(payload: McpElicitationResponseInput) {
  if (payload.mode === "url" || !isMcpElicitationForm(payload.requestedSchema)) {
    return undefined;
  }
  return payload.requestedSchema;
}

function mcpElicitationFieldOptions(field: typeof McpElicitationFormField.Type) {
  const choice = (value: string, label?: string | null) => ({
    value,
    label,
    decision: choiceDecision(value, label),
  });
  return field.oneOf
    ? field.oneOf.map((option) => choice(option.const, option.title))
    : (field.enum ?? []).map((value, index) => choice(value, field.enumNames?.[index]));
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
  const persistenceOptions = new Set<McpElicitationPersistenceDecision>();
  const persist = metadata?.persist;
  for (const value of typeof persist === "string" ? [persist] : (persist ?? [])) {
    const decision = mcpElicitationPersistenceDecision(value);
    if (decision) persistenceOptions.add(decision);
  }
  if (metadata?.allowPersistentApproval) {
    persistenceOptions.add("acceptAlways");
  }

  const grants: Record<McpElicitationPersistenceDecision, GrantLabel[]> = {
    acceptForSession: [],
    acceptAlways: [],
  };
  const form = mcpElicitationFormFields(payload);
  for (const [key, field] of Object.entries(form?.properties ?? {})) {
    const choices = mcpElicitationFieldOptions(field);
    for (const { decision, label } of choices) {
      if (decision === "acceptForSession" || decision === "acceptAlways") {
        persistenceOptions.add(decision);
        grants[decision].push({ key, label: label?.trim() || defaultPersistenceLabels[decision] });
      }
    }
    if (field.type === "boolean" && isMcpElicitationPersistenceField(key, field)) {
      persistenceOptions.add("acceptAlways");
      grants.acceptAlways.push({
        key,
        label: field.title?.trim() || defaultPersistenceLabels.acceptAlways,
      });
      continue;
    }
    // A default can be sent with a scope offered by metadata or a later field.
    // Collect its title independently of whether it can offer that scope itself.
    if (choices.length === 0 && typeof field.default === "string") {
      const grant = defaultGrant(key, field);
      if (!grant) continue;
      const title = field.title?.trim();
      if (!isRefusingChoice(field.default)) {
        grants[grant.scope].push({
          key,
          label: title || defaultPersistenceLabels[grant.scope],
          needsScope: !!title && choiceDecision(title) !== grant.scope,
        });
      }
      if (
        grant.offer &&
        field.type === "string" &&
        !field.enum &&
        !field.oneOf &&
        persist == null &&
        (grant.scope !== "acceptAlways" || metadata?.allowPersistentApproval !== false)
      ) {
        persistenceOptions.add(grant.scope);
      }
    }
  }

  const options: ProviderApprovalOption[] = [
    { decision: "cancel", label: "Cancel" },
    { decision: "decline", label: "Decline" },
  ];
  for (const decision of ["acceptForSession", "acceptAlways"] as const) {
    if (
      persistenceOptions.has(decision) &&
      toMcpElicitationResponse(payload, decision).action === "accept"
    ) {
      options.push({ decision, label: grantButtonLabel(decision, grants[decision]) });
    }
  }
  if (toMcpElicitationResponse(payload, "accept").action === "accept") {
    options.push({ decision: "accept", label: "Approve" });
  }
  return { appName, options };
}

type GrantLabel = { key: string; label: string; needsScope?: boolean };

function grantButtonLabel(decision: McpElicitationPersistenceDecision, grants: GrantLabel[]) {
  const fallback = defaultPersistenceLabels[decision];
  const labels: string[] = [];
  const titles: string[] = [];
  // One button submits every matching field. A shared label alone hides which ones.
  for (const [label, fields] of Map.groupBy(grants, (grant) => grant.label)) {
    const keys = fields.map((field) => field.key).join(", ");
    if (label === fallback && grants.length > 1) {
      titles.push(keys);
    } else if (fields.some((field) => field.needsScope)) {
      titles.push(fields.length > 1 ? `${label} (${keys})` : label);
    } else {
      labels.push(fields.length > 1 ? `${label}: ${keys}` : label);
    }
  }
  if (titles.length > 0) labels.push(`${fallback}: ${titles.join(" + ")}`);
  return labels.join(" + ") || fallback;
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
  "abort",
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
function choiceWords(value: string): ReadonlyArray<string> {
  return value
    .replace(/['’]/g, "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((word) => word.length > 0);
}

// "Always allow, don't ask again" grants: its negation is about asking, not about the action.
function isRefusingChoice(value: string): boolean {
  return choiceWords(value)
    .join(" ")
    .replace(/\b(?:dont|do not|never|no|not|stop) (?:ask|asking|prompt|prompting)\b/g, "")
    .split(" ")
    .some((word) => NEGATED_CHOICE_WORDS.has(word));
}

// An affirmative label can describe a destructive action or warn that it cannot be undone.
// Keep explicit refusals, including a second answer such as "Approve? No".
function isOneTimeLabel(label: string): boolean {
  const words = choiceWords(label);
  const text = words.join(" ");
  if (mcpElicitationPersistenceDecision(label)) {
    return /^(?:(?:accept|allow|approve|yes) )?(?:just |only )?(?:once|this time) (?:not|never) (?:always|permanent(?:ly)?|forever|persistent)$/.test(
      text,
    );
  }
  // With an explicit one-time value, "Revoke token" names the requested action.
  const action = /^(ban|block|disable|dismiss|prevent|revoke|skip|stop) .+/.test(text);
  if (!action && words[0] !== "once" && !APPROVING_CHOICE_WORDS.has(words[0] ?? "")) return false;
  return words.every((word, index) => {
    if (action && index === 0) return true;
    if (!NEGATED_CHOICE_WORDS.has(word)) return true;
    const next = words[index + 1];
    if (!next) return false;
    if (words[index - 1] === "and") return true;
    return (
      ["not", "dont", "never", "cannot", "cant"].includes(word) &&
      (!APPROVING_CHOICE_WORDS.has(next) || next === "remember")
    );
  });
}

function choiceDecision(
  value: string,
  label?: string | null,
): ProviderApprovalDecision | undefined {
  const once =
    /^(?:once|accept|approve|allow)(?:[_\s-]*(?:once(?:[_\s-]*only)?|this[_\s-]*time))?$/i.test(
      value.trim(),
    );
  const scope = mcpElicitationPersistenceDecision(value);
  const labelled = mcpElicitationPersistenceDecision(label ?? "");
  const persistent = scope ?? labelled;
  if (isRefusingChoice(value)) return "decline";
  if (label && isRefusingChoice(label)) {
    return once && isOneTimeLabel(label) ? "accept" : "decline";
  }
  if (persistent) {
    const words = choiceWords(`${value} ${label ?? ""}`);
    if ((scope && labelled && scope !== labelled) || /\b(once|this time)\b/.test(words.join(" "))) {
      return "cancel";
    }
    // "session_only" can be an ordinary cookie setting. Require a bare scope or a grant.
    const bareScope = /^(session|always|permanent|forever|persistent)$/i;
    if (
      bareScope.test(value.trim()) ||
      bareScope.test(label?.trim() ?? "") ||
      words.some((word) => APPROVING_CHOICE_WORDS.has(word))
    ) {
      return persistent;
    }
  }
  return once ? "accept" : undefined;
}

function defaultGrant(key: string, field: typeof McpElicitationFormField.Type) {
  const value = field.default;
  if (typeof value !== "string") return null;
  const scope = mcpElicitationPersistenceDecision(value);
  if (!scope) return null;
  if (choiceDecision(value) !== scope) {
    return /^(persist|persistence|remember)$/i.test(key) ? { scope, offer: false } : null;
  }
  const permission = choiceWords(`${key} ${field.title ?? ""}`).some((word) =>
    /^(approval|approve|choice|consent|decision|grant|permission|persist|persistence|remember)$/.test(
      word,
    ),
  );
  if (permission) return { scope, offer: true };

  // A grant ID or an explicitly scoped directive can block a narrower answer,
  // but only a permission field can introduce a new button.
  const words = choiceWords(value);
  const standalone = words.every(
    (word) =>
      APPROVING_CHOICE_WORDS.has(word) ||
      SESSION_SCOPE_WORDS.has(word) ||
      mcpElicitationPersistenceDecision(word) !== null ||
      /^(and|do|dont|not|ask|again)$/.test(word),
  );
  const directive =
    words.slice(0, 2).some((word) => APPROVING_CHOICE_WORDS.has(word)) &&
    words.some((word) => /^(access|action|permission|tool)$/.test(word));
  return /^[\w-]+$/.test(value.trim()) || standalone || directive ? { scope, offer: false } : null;
}

function isApprovingSessionChoice(value: string): boolean {
  if (mcpElicitationPersistenceDecision(value) !== "acceptForSession") return false;
  const words = choiceWords(value);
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

function isPlainRefusal(value: string, label?: string | null): boolean {
  if (!/^(no|deny|decline|reject|refuse)$/i.test(value.trim())) return false;
  if (!label?.trim()) return true;
  // "Do not notify" describes an opt-out. "Approve? No" gives conflicting signals.
  const words = choiceWords(label);
  return (
    isRefusingChoice(label) &&
    /^(?:no|deny|decline|reject|refuse|do not|dont|never|not)\b/.test(words.join(" ")) &&
    !words.some((word) => APPROVING_CHOICE_WORDS.has(word) || word === "once") &&
    !mcpElicitationPersistenceDecision(label)
  );
}

export function toMcpElicitationResponse(
  payload: McpElicitationResponseInput,
  decision: ProviderApprovalDecision,
): EffectCodexSchema.McpServerElicitationRequestResponse {
  if (decision === "decline" || decision === "cancel") {
    return { action: decision };
  }

  // Cancel URL and unreadable forms. Codex's browser plugin saves a decline as a site denial.
  const form = mcpElicitationFormFields(payload);
  if (!form) {
    return { action: "cancel" };
  }

  const persist =
    decision === "acceptForSession"
      ? "session"
      : decision === "acceptAlways"
        ? "always"
        : undefined;
  const content: Record<string, Schema.Json> = {};

  for (const [key, field] of Object.entries(form.properties ?? {})) {
    const options = mcpElicitationFieldOptions(field);
    const matchingOptions = options.filter((option) => option.decision === decision);
    // One button cannot identify which of several matching grants the user meant.
    if (matchingOptions.length > 1) return { action: "cancel" };
    if (matchingOptions[0]) {
      content[key] = matchingOptions[0].value;
    } else if (field.type === "boolean" && isMcpElicitationPersistenceField(key, field)) {
      content[key] = decision === "acceptAlways";
    } else if (field.default !== undefined && field.default !== null) {
      // Preserve opt-outs like notify=no, but never substitute a denial for a missing grant.
      const fallback = options.find((option) => option.value === field.default && option.decision);
      if (
        fallback &&
        (!isPlainRefusal(fallback.value, fallback.label) ||
          options.some((option) => option.decision && option.decision !== "decline"))
      ) {
        return { action: "cancel" };
      }
      const grant = defaultGrant(key, field);
      if (grant && grant.scope !== decision) return { action: "cancel" };
      if (Array.isArray(field.default)) {
        for (const value of field.default) {
          const label = field.items?.anyOf?.find((item) => item.const === value)?.title;
          if (
            typeof value === "string" &&
            choiceDecision(value, label) &&
            !isPlainRefusal(value, label)
          ) {
            return { action: "cancel" };
          }
        }
      }
      content[key] = field.default;
    }
  }

  if (form.required?.some((key) => !Object.hasOwn(content, key))) {
    return { action: "cancel" };
  }

  return {
    action: "accept",
    ...(persist ? { _meta: { persist } } : {}),
    content,
  };
}

function isConfirmationField(key: string, field: typeof McpElicitationFormField.Type) {
  const name = choiceWords(key);
  const title = choiceWords(field.title ?? "");
  const consent = /^(confirm|confirmed|confirmation|consent)$/;
  const approval = /^(approve|approved|approval)$/;
  if (name.some((word) => consent.test(word))) return true;
  // "Always allow" selects the scope. "Confirm permanent deletion" asks for consent.
  if (
    field.type === "boolean" &&
    isMcpElicitationPersistenceField(key, field) &&
    (/^(always|session|permanent|persist|remember)$/.test(name[0] ?? "") ||
      /^(always|remember)$/.test(title[0] ?? ""))
  )
    return false;
  return (
    /^(accept|allow)$/i.test(key.trim()) ||
    name.some((word) => approval.test(word)) ||
    title.some(
      (word) => consent.test(word) || approval.test(word) || word === "accept" || word === "allow",
    )
  );
}

export function mcpElicitationRoute(
  payload: McpElicitationResponseInput,
  acceptance: EffectCodexSchema.McpServerElicitationRequestResponse,
  options: ReadonlyArray<ProviderApprovalOption>,
): "auto" | "confirm" | "form" {
  const form = mcpElicitationFormFields(payload);
  if (!form) return "form";
  const once = acceptance.action === "accept";
  const grants = options.filter(
    ({ decision }) => decision === "acceptForSession" || decision === "acceptAlways",
  );
  if (!once && !grants.length) return "form";
  // On an empty form the answer is the action itself. Codex marks its own tool approvals.
  const fields = Object.entries(form.properties ?? {});
  if (fields.length === 0) return isCodexMcpToolApproval(payload._meta) ? "auto" : "confirm";
  const answers = new Map(Object.entries(acceptance.content ?? {}));
  let confirm = !once;
  for (const [key, field] of fields) {
    const answer = answers.get(key);
    if (field.type === "boolean") {
      if (isConfirmationField(key, field)) {
        if (field.default !== true || isMcpElicitationPersistenceField(key, field)) return "form";
        confirm = true;
      }
      continue;
    }
    const choices = mcpElicitationFieldOptions(field);
    // A persistent-only card must represent every alternative, including other scopes.
    if (!once) {
      if (
        choices.some(
          ({ decision }) =>
            decision !== "decline" && !grants.some((grant) => grant.decision === decision),
        )
      ) {
        return "form";
      }
    } else if (choices.some(({ decision }) => decision === "decline")) {
      if (typeof answer !== "string") return "form";
      if (!isRefusingChoice(answer)) confirm = true;
      else if (isConfirmationField(key, field)) return "form";
    }
  }
  return confirm ? "confirm" : "auto";
}
