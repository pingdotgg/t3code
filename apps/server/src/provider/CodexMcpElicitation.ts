import type { ProviderApprovalDecision, ProviderApprovalOption } from "@t3tools/contracts";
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
      toMcpElicitationResponse(payload, "acceptForSession").action === "accept"
        ? [
            {
              decision: "acceptForSession" as const,
              label: persistenceOptions.get("acceptForSession") || "Always allow this session",
            },
          ]
        : []),
      ...(persistenceOptions.has("acceptAlways") &&
      toMcpElicitationResponse(payload, "acceptAlways").action === "accept"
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

const ONE_TIME_APPROVAL_CHOICE =
  /^(?:once|accept|approve|allow)(?:[_\s-]*(?:once(?:[_\s-]*only)?|this[_\s-]*time))?$/i;
const ONE_TIME_CONFIRMATION_CHOICE = /^(?:yes|confirm|proceed|continue|ok(?:ay)?)$/i;
const REMEMBER_CHOICE_HINT = /remember|future|persist|ask(?:[_\s-]+me)?[_\s-]*again/i;
const CONFIRMATION_QUESTION = /confirm/i;

// A bare "Yes" carries no scope of its own, so neither the field nor the label may ask to persist it.
// The card shows only the message, so it may answer one required question that asks for confirmation,
// never several, optional or other questions.
function isOneTimeConfirmationChoice(
  key: string,
  field: typeof McpElicitationFormField.Type,
  option: ReturnType<typeof mcpElicitationFieldOptions>[number],
): boolean {
  return (
    ONE_TIME_CONFIRMATION_CHOICE.test(option.value.trim()) &&
    [key, field.title, field.description].some(
      (text) => typeof text === "string" && CONFIRMATION_QUESTION.test(text),
    ) &&
    mcpElicitationPersistenceDecision(option.label ?? "") === null &&
    !isMcpElicitationPersistenceField(key, field) &&
    ![key, field.title, field.description, option.label].some(
      (text) => typeof text === "string" && REMEMBER_CHOICE_HINT.test(text),
    )
  );
}

export function toMcpElicitationResponse(
  payload: McpElicitationResponseInput,
  decision: ProviderApprovalDecision,
  responseOptions?: { readonly acceptConfirmationChoices?: boolean },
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
  const content: Record<string, Schema.Json> = {};

  const fields = Object.entries(form?.properties ?? {});
  const isSoleRequiredField =
    fields.length === 1 && form?.required?.includes(fields[0]?.[0] ?? "") === true;
  for (const [key, field] of fields) {
    const options = mcpElicitationFieldOptions(field);
    const chosenOption = persist
      ? options.find((option) => mcpElicitationPersistenceDecision(option.value) === decision)
      : (options.find(
          (option) =>
            ONE_TIME_APPROVAL_CHOICE.test(option.value.trim()) &&
            mcpElicitationPersistenceDecision(option.value) === null,
        ) ??
        (responseOptions?.acceptConfirmationChoices === true && isSoleRequiredField
          ? options.find(
              (option) =>
                isOneTimeConfirmationChoice(key, field, option) &&
                mcpElicitationPersistenceDecision(option.value) === null,
            )
          : undefined));
    if (chosenOption) {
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
