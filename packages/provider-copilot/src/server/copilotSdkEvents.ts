import type {
  MCPServerConfig,
  Model,
  PermissionRequest,
  PermissionRequestResult,
  SessionEvent,
} from "@microsoft/copilot-sdk";
import * as Schema from "effect/Schema";
import type * as AcpSchema from "effect-acp/compat";

import { unknownRecord } from "@t3tools/provider-acp/server/clientPolicy";
import { matchInlineSkills } from "@t3tools/shared/inlineSkills";

import {
  ACP_MODES,
  type CopilotSdkAutoTier,
  type CopilotSdkCommandResult,
  type CopilotSdkModelCatalog,
  type CopilotSdkSkill,
} from "./copilotSdkClient.ts";

export const COPILOT_META_KEY = "github.com/copilot";
export const COPILOT_SESSION_EVENT = "github.com/copilot/sessionEvent";
export const PLAN_TOOL_CALL_PREFIX = "copilot-plan:";
export const PLAN_DECLINED_FEEDBACK =
  "T3 Code is showing this plan to the user. Stop now and wait for their decision.";
export const FORK_EVENT_META_KEY = "copilotForkEventId";

export const FORWARDED_SESSION_EVENTS: ReadonlySet<string> = new Set([
  "assistant.message_delta",
  "assistant.reasoning_delta",
  "subagent.started",
  "subagent.completed",
  "subagent.failed",
]);

const REASONING_DESCRIPTIONS: ReadonlyMap<string, string> = new Map([
  ["low", "Minimal reasoning before responding."],
  ["medium", "Balanced reasoning and speed."],
  ["high", "More thorough reasoning; slower responses."],
]);

const INITIALIZE_RESULT = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: true,
    mcpCapabilities: { http: true, sse: true },
    promptCapabilities: { image: true, audio: false, embeddedContext: true },
    sessionCapabilities: { close: {}, fork: {}, list: {} },
  },
  agentInfo: { name: "Copilot", title: "Copilot", version: "sdk" },
  authMethods: [],
} satisfies AcpSchema.InitializeResponse;

const TOOL_KINDS: ReadonlyMap<string, AcpSchema.ToolKind> = new Map<string, AcpSchema.ToolKind>([
  ["bash", "execute"],
  ["create", "edit"],
  ["edit", "edit"],
  ["fetch_copilot_cli_documentation", "fetch"],
  ["glob", "search"],
  ["grep", "search"],
  ["list_bash", "execute"],
  ["list_powershell", "execute"],
  ["powershell", "execute"],
  ["read_bash", "execute"],
  ["read_powershell", "execute"],
  ["stop_bash", "execute"],
  ["stop_powershell", "execute"],
  ["str_replace_editor", "edit"],
  ["view", "read"],
  ["web_fetch", "fetch"],
  ["write_bash", "execute"],
]);

export const PERMISSION_OPTIONS = [
  { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
  { optionId: "allow_always", kind: "allow_always", name: "Always allow" },
  { optionId: "reject_once", kind: "reject_once", name: "Deny" },
] satisfies AcpSchema.RequestPermissionRequest["options"];

export const stringField = (value: Record<string, unknown> | undefined, key: string) =>
  typeof value?.[key] === "string" ? value[key] : undefined;

export const isCopilotAutoModel = (modelId: string) => modelId === "auto" || modelId === "fusion";

export const visibleCopilotAutoTiers = (
  auto: CopilotSdkModelCatalog["auto"],
): ReadonlyArray<CopilotSdkAutoTier> =>
  (auto?.tiers ?? []).filter((tier) => tier.status.enabled && tier.status.pickerVisible !== false);

const formatTokens = (tokens: number) =>
  tokens >= 1_000_000
    ? `${Number((tokens / 1_000_000).toFixed(1))}M`
    : `${Math.round(tokens / 1_000)}K`;

/** The context windows a model can be pinned to; empty when Copilot offers only one. */
export const copilotContextTiers = (
  model: Pick<Model, "billing" | "supportedContextTiers"> | undefined,
): ReadonlyArray<{ readonly id: "default" | "long_context"; readonly label: string }> => {
  const prices = model?.billing?.tokenPrices;
  if (
    prices?.longContext === undefined &&
    model?.supportedContextTiers?.includes("long_context") !== true
  ) {
    return [];
  }
  const label = (name: string, tokens: number | undefined) =>
    tokens === undefined ? name : `${name} (${formatTokens(tokens)})`;
  return [
    { id: "default", label: label("Default", prices?.maxPromptTokens) },
    { id: "long_context", label: label("Long", prices?.longContext?.maxPromptTokens) },
  ];
};

export const currentAutoTier = (
  current: { readonly autoTier?: string; readonly pendingAutoTier?: string | null },
  auto: CopilotSdkModelCatalog["auto"],
) =>
  current.pendingAutoTier === null
    ? auto?.defaultTier
    : (current.pendingAutoTier ?? current.autoTier ?? auto?.defaultTier);

export const makeInitializeResult = (
  carriesSystemInstructions: boolean,
): AcpSchema.InitializeResponse => ({
  ...INITIALIZE_RESULT,
  ...(carriesSystemInstructions
    ? { _meta: { [COPILOT_META_KEY]: { carriesSystemInstructions: true } } }
    : {}),
});

export function copilotSdkCarriesSystemInstructions(
  initializeResult: AcpSchema.InitializeResponse,
): boolean {
  return (
    unknownRecord(unknownRecord(initializeResult._meta)?.[COPILOT_META_KEY])
      ?.carriesSystemInstructions === true
  );
}

interface ToolIdentity {
  readonly serverId?: string;
  readonly toolName?: string;
}

/** `serverId` and `toolName` are the top-level keys ACP tool parsing reads an MCP identity from. */
function toolMeta(
  agentId: string | undefined,
  identity: ToolIdentity | undefined,
  uiResource?: unknown,
) {
  const copilot = {
    ...(agentId === undefined ? {} : { agentId }),
    ...(uiResource === undefined ? {} : { uiResource }),
  };
  const meta = {
    ...identity,
    ...(Object.keys(copilot).length === 0 ? {} : { [COPILOT_META_KEY]: copilot }),
  } as Record<string, Schema.Json>;
  return Object.keys(meta).length === 0 ? {} : { _meta: meta };
}

/** Remembers each tool's input so a completed edit can report the same diff ACP does. */
export function makeCopilotSdkEventTranslator() {
  const toolInputs = new Map<string, Record<string, unknown>>();
  const openMainTools = new Set<string>();
  const toolIdentities = new Map<string, ToolIdentity>();

  return (event: SessionEvent): ReadonlyArray<AcpSchema.SessionUpdate> => {
    switch (event.type) {
      case "assistant.message_delta":
        return [
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: event.data.deltaContent },
          },
        ];
      case "assistant.reasoning_delta":
        return [
          {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: event.data.deltaContent },
          },
        ];
      case "tool.execution_start": {
        const input = unknownRecord(event.data.arguments) ?? {};
        toolInputs.set(event.data.toolCallId, input);
        if (
          event.agentId === undefined &&
          stringField(unknownRecord(event.data), "parentToolCallId") === undefined
        ) {
          openMainTools.add(event.data.toolCallId);
        }
        const path = stringField(input, "path");
        const identity =
          event.data.mcpServerName === undefined || event.data.mcpToolName === undefined
            ? undefined
            : { serverId: event.data.mcpServerName, toolName: event.data.mcpToolName };
        if (identity !== undefined) toolIdentities.set(event.data.toolCallId, identity);
        return [
          {
            sessionUpdate: "tool_call",
            toolCallId: event.data.toolCallId,
            title: stringField(input, "description") ?? event.data.toolTitle ?? event.data.toolName,
            kind: TOOL_KINDS.get(event.data.toolName) ?? "other",
            status: "pending",
            rawInput: input,
            ...(path === undefined ? {} : { locations: [{ path }] }),
            ...toolMeta(event.agentId, identity),
          },
        ];
      }
      case "tool.shell_output":
        return [
          {
            sessionUpdate: "tool_call_update",
            toolCallId: event.data.toolCallId,
            content: [{ type: "content", content: { type: "text", text: event.data.text } }],
            ...toolMeta(event.agentId, toolIdentities.get(event.data.toolCallId)),
          },
        ];
      case "tool.execution_complete": {
        const input = toolInputs.get(event.data.toolCallId);
        toolInputs.delete(event.data.toolCallId);
        openMainTools.delete(event.data.toolCallId);
        const path = stringField(input, "path");
        const newText = stringField(input, "new_str");
        const identity = toolIdentities.get(event.data.toolCallId);
        toolIdentities.delete(event.data.toolCallId);
        // The UI document travels in `_meta` so it never lands in the stored tool output.
        const { uiResource, ...result } = event.data.result ?? {};
        const text = event.data.result?.content ?? event.data.error?.message;
        const content: ReadonlyArray<AcpSchema.ToolCallContent> =
          event.data.success && path !== undefined && newText !== undefined
            ? [
                {
                  type: "diff",
                  path,
                  oldText: stringField(input, "old_str") ?? null,
                  newText,
                },
              ]
            : text === undefined
              ? []
              : [{ type: "content", content: { type: "text", text } }];
        return [
          {
            sessionUpdate: "tool_call_update",
            toolCallId: event.data.toolCallId,
            status: event.data.success ? "completed" : "failed",
            ...(content.length === 0 ? {} : { content: [...content] }),
            rawOutput: event.data.result === undefined ? (event.data.error ?? null) : result,
            ...toolMeta(event.agentId, identity, uiResource),
          },
        ];
      }
      case "exit_plan_mode.requested":
        return [
          {
            sessionUpdate: "tool_call",
            toolCallId: `${PLAN_TOOL_CALL_PREFIX}${event.data.requestId}`,
            title: "Plan",
            kind: "switch_mode",
            status: "completed",
            rawInput: { planContent: event.data.planContent, summary: event.data.summary },
          },
        ];
      case "abort": {
        // Copilot kills the main agent's running tools here and never reports them again.
        const interrupted = [...openMainTools];
        openMainTools.clear();
        return interrupted.map((toolCallId) => {
          toolInputs.delete(toolCallId);
          const identity = toolIdentities.get(toolCallId);
          toolIdentities.delete(toolCallId);
          return {
            sessionUpdate: "tool_call_update",
            toolCallId,
            status: "failed",
            ...toolMeta(undefined, identity),
          } as const;
        });
      }
      case "session.usage_info":
        return [
          {
            sessionUpdate: "usage_update",
            used: event.data.currentTokens,
            size: event.data.tokenLimit,
          },
        ];
      case "session.title_changed":
        return [{ sessionUpdate: "session_info_update", title: event.data.title }];
      case "assistant.message":
        return event.agentId === undefined &&
          stringField(unknownRecord(event.data), "parentToolCallId") === undefined
          ? [
              {
                sessionUpdate: "session_info_update",
                _meta: { [COPILOT_META_KEY]: { assistantMessageComplete: true } },
              },
            ]
          : [];
      case "user.message":
        return event.data.messageId === undefined
          ? []
          : [
              {
                sessionUpdate: "session_info_update",
                _meta: {
                  [COPILOT_META_KEY]: { userMessageId: event.data.messageId, eventId: event.id },
                },
              },
            ];
      default: {
        // Persisted sessions from older Copilot CLIs may still replay `tool.execution_partial_result`.
        const raw = unknownRecord(event);
        if (raw?.type === "tool.execution_partial_result") {
          const data = unknownRecord(raw.data);
          const toolCallId = stringField(data, "toolCallId");
          const partialOutput = stringField(data, "partialOutput");
          if (toolCallId !== undefined && partialOutput !== undefined) {
            return [
              {
                sessionUpdate: "tool_call_update",
                toolCallId,
                content: [{ type: "content", content: { type: "text", text: partialOutput } }],
                ...toolMeta(stringField(raw, "agentId"), toolIdentities.get(toolCallId)),
              },
            ];
          }
        }
        return [];
      }
    }
  };
}

const T3_INSTRUCTIONS_PREFIX = /^<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>\s*/;
const USER_REQUEST_ENVELOPE =
  /^(<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>\s*<user_request>\r?\n)([\s\S]*?)(\r?\n<\/user_request>(?:\r?\n\r?\n<runtime_info>[\s\S]*)?)$/;
const RUNTIME_INFO_SUFFIX = /\r?\n\r?\n<runtime_info>[\s\S]*$/;
const SKILL_MENTION_TOKEN =
  /(?:^|\s)\p{Sc}(?![0-9][0-9_]*(?:[kKmMbBtT]|[eE][0-9]+)?(?:\s|$))(?=[a-zA-Z0-9:_-]*[a-zA-Z])([a-zA-Z0-9][a-zA-Z0-9:_-]*)(?=\s|$)/gu;

/** Splits T3's instruction envelope and trailing runtime info from the user's own prompt text. */
export function splitT3PromptEnvelope(prompt: string): {
  readonly before: string;
  readonly userText: string;
  readonly after: string;
} {
  const wrapped = USER_REQUEST_ENVELOPE.exec(prompt);
  if (wrapped !== null) {
    return { before: wrapped[1]!, userText: wrapped[2]!, after: wrapped[3]! };
  }
  const prefixMatch = T3_INSTRUCTIONS_PREFIX.exec(prompt);
  const before = prefixMatch === null ? "" : prefixMatch[0];
  const withoutPrefix = prompt.slice(before.length);
  const suffixMatch = RUNTIME_INFO_SUFFIX.exec(withoutPrefix);
  const after = suffixMatch === null ? "" : suffixMatch[0];
  const userText = withoutPrefix.slice(0, withoutPrefix.length - after.length);
  return { before, userText, after };
}

const withoutT3Instructions = (prompt: string) => splitT3PromptEnvelope(prompt).userText;

function parentDirectory(filePath: string): string | undefined {
  const trimmed = filePath.replace(/[\\/]+$/, "");
  const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (index <= 0) return undefined;
  return trimmed.slice(0, index);
}

/** Extracts explicit skill and plugin root directories so sessions load skills without broad config discovery. */
export function copilotSkillSessionRoots(skills: ReadonlyArray<CopilotSdkSkill>): {
  readonly skillDirectories: ReadonlyArray<string>;
  readonly pluginDirectories: ReadonlyArray<string>;
} {
  const skillDirs = new Set<string>();
  const pluginDirs = new Set<string>();
  for (const skill of skills) {
    const filePath = skill.path?.trim();
    if (!filePath || skill.source === "builtin") continue;
    const skillDir = parentDirectory(filePath);
    const skillsRoot = skillDir === undefined ? undefined : parentDirectory(skillDir);
    if (skillsRoot === undefined) continue;
    if (skill.source === "plugin" && /[\\/]skills$/i.test(skillsRoot)) {
      const pluginRoot = parentDirectory(skillsRoot);
      if (pluginRoot !== undefined) {
        pluginDirs.add(pluginRoot);
        continue;
      }
    }
    skillDirs.add(skillsRoot);
  }
  return {
    skillDirectories: [...skillDirs],
    pluginDirectories: [...pluginDirs],
  };
}

/** History leaves out streaming deltas, so a replay renders each complete message instead. */
export function copilotSdkHistoryMessage(event: SessionEvent): AcpSchema.SessionUpdate | undefined {
  if (event.agentId !== undefined) return undefined;
  const content = { type: "text", text: "" } as const;
  switch (event.type) {
    case "user.message":
      return {
        sessionUpdate: "user_message_chunk",
        content: { ...content, text: withoutT3Instructions(event.data.content) },
        ...(event.data.messageId === undefined ? {} : { messageId: event.data.messageId }),
      };
    case "assistant.message":
      return stringField(unknownRecord(event.data), "parentToolCallId") === undefined &&
        event.data.content.length > 0
        ? {
            sessionUpdate: "agent_message_chunk",
            content: { ...content, text: event.data.content },
            messageId: event.data.messageId,
          }
        : undefined;
    case "assistant.reasoning":
      return {
        sessionUpdate: "agent_thought_chunk",
        content: { ...content, text: event.data.content },
        messageId: event.data.reasoningId,
      };
    default:
      return undefined;
  }
}

const decodeUserMessageMeta = Schema.decodeUnknownOption(
  Schema.Struct({
    [COPILOT_META_KEY]: Schema.Struct({ userMessageId: Schema.String }),
  }),
);

export function copilotSdkInjectedSteerId(
  notification: AcpSchema.SessionNotification,
): string | undefined {
  if (notification.update.sessionUpdate !== "session_info_update") return undefined;
  const decoded = decodeUserMessageMeta(notification.update._meta);
  return decoded._tag === "Some" ? decoded.value[COPILOT_META_KEY].userMessageId : undefined;
}

const decodeUserMessageEventMeta = Schema.decodeUnknownOption(
  Schema.Struct({ [COPILOT_META_KEY]: Schema.Struct({ eventId: Schema.String }) }),
);

/** `toEventId` is exclusive, so a fork through a turn ends at the following user message. */
export function copilotSdkForkBoundary(
  history: ReadonlyArray<Pick<SessionEvent, "id" | "type">>,
  turnEventId: string,
): string | undefined {
  const start = history.findIndex((event) => event.id === turnEventId);
  if (start < 0) return undefined;
  return history.slice(start + 1).find((event) => event.type === "user.message")?.id;
}

export const copilotSdkForkFromTurn = {
  supported: () => true,
  nativeTurnId: (notification: AcpSchema.SessionNotification) => {
    if (notification.update.sessionUpdate !== "session_info_update") return undefined;
    const decoded = decodeUserMessageEventMeta(notification.update._meta);
    return decoded._tag === "Some" ? decoded.value[COPILOT_META_KEY].eventId : undefined;
  },
  forkMeta: (eventId: string) => ({ [FORK_EVENT_META_KEY]: eventId }),
};

export function copilotSdkProposedPlan(
  notification: AcpSchema.SessionNotification,
): string | undefined {
  const { update } = notification;
  return update.sessionUpdate === "tool_call" && update.toolCallId.startsWith(PLAN_TOOL_CALL_PREFIX)
    ? stringField(unknownRecord(update.rawInput), "planContent")
    : undefined;
}

/** The UI document a finished MCP tool returned, shaped for T3's app snapshot. */
export function copilotSdkMcpAppDocument(meta: unknown, rawOutput: unknown) {
  const resource = unknownRecord(
    unknownRecord(unknownRecord(meta)?.[COPILOT_META_KEY])?.uiResource,
  );
  const resourceUri = stringField(resource, "uri");
  if (resource === undefined || resourceUri === undefined) return undefined;
  const output = unknownRecord(rawOutput);
  const text = stringField(output, "content");
  return {
    resourceUri,
    contents: [resource],
    result: {
      content: text === undefined ? [] : [{ type: "text", text }],
      ...(output?.structuredContent === undefined
        ? {}
        : { structuredContent: output.structuredContent }),
    },
  };
}

const decodeAssistantMessageMeta = Schema.decodeUnknownOption(
  Schema.Struct({
    [COPILOT_META_KEY]: Schema.Struct({ assistantMessageComplete: Schema.Literal(true) }),
  }),
);

export function copilotSdkClosesAssistantMessage(notification: AcpSchema.SessionNotification) {
  return (
    notification.update.sessionUpdate === "session_info_update" &&
    decodeAssistantMessageMeta(notification.update._meta)._tag === "Some"
  );
}

export function copilotPermissionToolCall(
  request: PermissionRequest,
): AcpSchema.RequestPermissionRequest["toolCall"] {
  const input = unknownRecord(request) ?? {};
  const toolCallId = stringField(input, "toolCallId") ?? `permission:${request.kind}`;
  const title = stringField(input, "intention") ?? request.kind;
  const kind: AcpSchema.ToolKind =
    request.kind === "shell"
      ? "execute"
      : request.kind === "write"
        ? "edit"
        : request.kind === "read"
          ? "read"
          : request.kind === "url"
            ? "fetch"
            : "other";
  return { toolCallId, title, kind, status: "pending", rawInput: input };
}

export function copilotPermissionDecision(
  response: AcpSchema.RequestPermissionResponse,
): PermissionRequestResult {
  if (response.outcome.outcome !== "selected") return { kind: "reject" };
  switch (response.outcome.optionId) {
    case "allow_once":
      return { kind: "approve-once" };
    case "allow_always":
      return { kind: "approve-for-session" };
    default: {
      const feedback = stringField(unknownRecord(response._meta), "feedback");
      return { kind: "reject", ...(feedback === undefined ? {} : { feedback }) };
    }
  }
}

export function copilotSdkConfigOptions(input: {
  readonly models: ReadonlyArray<Model>;
  readonly auto: CopilotSdkModelCatalog["auto"];
  readonly modeId: string;
  readonly modelId: string;
  readonly reasoningEffort: string | undefined;
  readonly autoTier: string | undefined;
  readonly contextTier: string | undefined;
  readonly allowAll: boolean;
}): ReadonlyArray<AcpSchema.SessionConfigOption> {
  const model = input.models.find((candidate) => candidate.id === input.modelId);
  const efforts = model?.supportedReasoningEfforts ?? [];
  const contextTiers = copilotContextTiers(model);
  const autoTiers = isCopilotAutoModel(input.modelId) ? visibleCopilotAutoTiers(input.auto) : [];
  return [
    {
      type: "select",
      id: "mode",
      name: "Mode",
      category: "mode",
      description:
        "Controls how Copilot responds: a conversational agent, planning multi-step work, or autonomous autopilot.",
      currentValue: input.modeId,
      options: ACP_MODES.map((mode) => ({
        value: mode.id,
        name: mode.name,
        description: mode.description,
      })),
    },
    {
      type: "select",
      id: "model",
      name: "Model",
      category: "model",
      description: "The AI model Copilot uses to generate responses.",
      currentValue: input.modelId,
      options: input.models.map((model) => ({ value: model.id, name: model.name })),
    },
    ...(efforts.length === 0
      ? []
      : [
          {
            type: "select" as const,
            id: "reasoning_effort",
            name: "Reasoning Effort",
            category: "thought_level",
            description:
              "How much reasoning the model performs before responding. Higher effort can improve quality at the cost of speed.",
            // Copilot often reports no level; an empty value still lets one be chosen.
            currentValue: input.reasoningEffort ?? "",
            options: efforts.map((effort) => {
              const description = REASONING_DESCRIPTIONS.get(effort);
              return {
                value: effort,
                name: effort,
                ...(description === undefined ? {} : { description }),
              };
            }),
          },
        ]),
    ...(autoTiers.length === 0
      ? []
      : [
          {
            type: "select" as const,
            id: "auto_tier",
            name: "Tier",
            description: "Routing preference advertised by the model provider.",
            currentValue: input.autoTier ?? input.auto?.defaultTier ?? "",
            options: autoTiers.map((tier) => ({
              value: tier.id,
              name: tier.displayName,
              ...(tier.description ? { description: tier.description } : {}),
            })),
          },
        ]),
    ...(contextTiers.length === 0
      ? []
      : [
          {
            type: "select" as const,
            id: "context_tier",
            name: "Context",
            description:
              "The context window to use. Long context accepts larger inputs and is billed at its own rate.",
            currentValue: input.contextTier ?? "default",
            options: contextTiers.map((tier) => ({ value: tier.id, name: tier.label })),
          },
        ]),
    {
      type: "select",
      id: "allow_all",
      name: "Allow All",
      category: "permissions",
      description:
        "Controls whether Copilot prompts for approval before using tools, accessing paths, or fetching URLs.",
      currentValue: input.allowAll ? "on" : "off",
      options: [
        {
          value: "on",
          name: "On",
          description: "Automatically approve all tool, path, and URL requests",
        },
        {
          value: "off",
          name: "Off",
          description: "Require approval for tool, path, and URL requests",
        },
      ],
    },
  ];
}

function namedPairRecord(entries: unknown): Record<string, string> {
  if (!Array.isArray(entries)) return {};
  return Object.fromEntries(
    entries.flatMap((entry) => {
      const pair = unknownRecord(entry);
      const name = stringField(pair, "name");
      const value = stringField(pair, "value");
      return name === undefined || value === undefined ? [] : [[name, value]];
    }),
  );
}

export function copilotSdkMcpServers(
  servers: ReadonlyArray<AcpSchema.McpServer>,
): Record<string, MCPServerConfig> {
  const entries = servers.flatMap((server): ReadonlyArray<[string, MCPServerConfig]> => {
    const fields = unknownRecord(server);
    const name = stringField(fields, "name");
    if (name === undefined) return [];
    const type = fields?.type;
    if (type === "http" || type === "sse") {
      const url = stringField(fields, "url");
      if (url === undefined) return [];
      return [[name, { type, url, headers: namedPairRecord(fields?.headers), tools: ["*"] }]];
    }
    if (type === undefined || type === "stdio") {
      const command = stringField(fields, "command");
      if (command === undefined) return [];
      const args = Array.isArray(fields?.args)
        ? fields.args.filter((arg): arg is string => typeof arg === "string")
        : [];
      const env = namedPairRecord(fields?.env);
      return [
        [
          name,
          {
            type: "stdio",
            command,
            args,
            ...(Object.keys(env).length === 0 ? {} : { env }),
            tools: ["*"],
          },
        ],
      ];
    }
    return [];
  });
  return Object.fromEntries(entries);
}

export function copilotSdkPrompt(prompt: ReadonlyArray<AcpSchema.ContentBlock>) {
  const text: Array<string> = [];
  const attachments: Array<{
    readonly type: "blob";
    readonly data: string;
    readonly mimeType: string;
  }> = [];
  for (const block of prompt) {
    if (block.type === "text") text.push(block.text);
    if (block.type === "image") {
      attachments.push({ type: "blob", data: block.data, mimeType: block.mimeType });
    }
    if (block.type === "resource_link") text.push(block.uri);
  }
  return {
    prompt: text.join("\n\n"),
    ...(attachments.length === 0 ? {} : { attachments }),
  };
}

/** T3 prepends its instructions to a session's first prompt; a command is what follows them. */
export function copilotSlashCommand(prompt: string) {
  const text = withoutT3Instructions(prompt);
  const match = /^\/([\w:-]+)(?:\s+([\s\S]*\S))?\s*$/.exec(text);
  return match === null ? undefined : { name: match[1]!, input: match[2] };
}

export function copilotSkillMentionTokens(prompt: string): ReadonlyArray<string> {
  const text = withoutT3Instructions(prompt);
  const tokens = new Set<string>();
  for (const match of text.matchAll(SKILL_MENTION_TOKEN)) {
    const token = match[1];
    if (token !== undefined) tokens.add(token);
  }
  return [...tokens];
}

export function copilotSkillMentionCommand(
  prompt: string,
  skills: ReadonlyArray<{ readonly name: string }>,
):
  | { readonly kind: "leading"; readonly name: string; readonly input: string | undefined }
  | { readonly kind: "inline"; readonly names: ReadonlyArray<string> }
  | undefined {
  if (skills.length === 0) return undefined;
  const text = withoutT3Instructions(prompt);
  const matches = [...matchInlineSkills(text, skills)];
  if (matches.length === 0) return undefined;
  const uniqueNames = [...new Set(matches.map((match) => match.skill.name))];
  if (uniqueNames.length === 1 && text.slice(0, matches[0]!.start).trim() === "") {
    const rest = text.slice(matches[0]!.end).trim();
    return {
      kind: "leading",
      name: uniqueNames[0]!,
      input: rest.length > 0 ? rest : undefined,
    };
  }
  return {
    kind: "inline",
    names: uniqueNames,
  };
}

export function copilotCommandResultText(result: CopilotSdkCommandResult): string | undefined {
  switch (result.kind) {
    case "text":
      return result.text;
    case "completed":
      return result.message;
    case "set-plan-model":
      return result.message;
    case "select-subcommand":
      return [result.title, ...result.options.map((option) => `- ${option.name}`)].join("\n");
    case "show-dialog":
      return "Choose a model with T3 Code's model picker.";
    default:
      return undefined;
  }
}
