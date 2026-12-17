import type {
  MCPServerConfig,
  Model,
  ModelBillingTokenPrices,
  PermissionHandler,
  PermissionRequest,
  PermissionRequestResult,
  SessionEvent,
} from "@microsoft/copilot-sdk";
import * as Schema from "effect/Schema";
import type * as AcpSchema from "effect-acp/compat";

import { ProviderRequestKind } from "@t3tools/contracts";
import { unknownRecord } from "@t3tools/provider-acp/server/clientPolicy";

import {
  ACP_MODES,
  type CopilotSdkAutoTier,
  type CopilotSdkCommandResult,
  type CopilotSdkModelCatalog,
  type CopilotSdkTodo,
} from "./copilotSdkClient.ts";

export const COPILOT_META_KEY = "github.com/copilot";
export const COPILOT_SESSION_EVENT = "github.com/copilot/sessionEvent";
export const PLAN_TOOL_CALL_PREFIX = "copilot-plan:";
export const PLAN_DECLINED_FEEDBACK =
  "T3 Code is showing this plan to the user. Stop now and wait for their decision.";
export const FORK_EVENT_META_KEY = "copilotForkEventId";
/** Marks a steer in Copilot's history; how it was delivered depends on what the CLI was doing. */
export const COPILOT_STEER_TURN_ID = "t3-code-steer";

export const FORWARDED_SESSION_EVENTS: ReadonlySet<string> = new Set([
  "assistant.message_delta",
  "assistant.reasoning_delta",
  "subagent.started",
  "subagent.completed",
  "subagent.failed",
  "session.compaction_complete",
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
  ["apply_patch", "edit"],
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
  ["write_powershell", "execute"],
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

const priceRatio = (long: number | undefined, base: number | undefined) =>
  long === undefined || base === undefined || base <= 0
    ? undefined
    : Number((long / base).toFixed(2));

const longContextCost = (prices: ModelBillingTokenPrices | undefined): string | undefined => {
  const input = priceRatio(prices?.longContext?.inputPrice, prices?.inputPrice);
  const output = priceRatio(prices?.longContext?.outputPrice, prices?.outputPrice);
  if (input === undefined || output === undefined) return undefined;
  if (input <= 1 && output <= 1) return undefined;
  const rate = input === output ? `${input}x` : `${input}x in, ${output}x out`;
  // GitHub's pricing table applies the long rate only to requests larger than the default window.
  const window = prices?.maxPromptTokens;
  return window === undefined ? `${rate} past Default` : `${rate} above ${formatTokens(window)}`;
};

/** The context windows a model can be pinned to; empty when Copilot offers only one. */
export const copilotContextTiers = (
  model: Pick<Model, "billing" | "supportedContextTiers"> | undefined,
): ReadonlyArray<{
  readonly id: "default" | "long_context";
  readonly label: string;
  readonly description?: string;
}> => {
  const prices = model?.billing?.tokenPrices;
  if (
    prices?.longContext === undefined &&
    model?.supportedContextTiers?.includes("long_context") !== true
  ) {
    return [];
  }
  const label = (name: string, tokens: number | undefined) =>
    tokens === undefined ? name : `${name} (${formatTokens(tokens)})`;
  const cost = longContextCost(prices);
  return [
    { id: "default", label: label("Default", prices?.maxPromptTokens) },
    {
      id: "long_context",
      label: label("Long", prices?.longContext?.maxPromptTokens),
      ...(cost === undefined ? {} : { description: cost }),
    },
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

/** Copilot closes a command's output with this line, at times followed by notes on the sandbox. */
const withoutExitMarker = (text: string, exitCode: number) =>
  text.replace(
    new RegExp(
      `(?:^|\\r?\\n)<(?:detached command with )?shellId: [^>\\n]* completed with exit code ${exitCode}>(?:\\s*$|(?=\\r?\\n<[^\\n]*sandbox))`,
    ),
    "",
  );

/** What T3 Code keeps of a tool's output. */
const SHOWN_OUTPUT = 8_000;

/** Copilot swaps long output for a note and its first lines, while errors tend to come last. */
function withOutputTail(text: string, tail: string | undefined) {
  if (!tail || !text.startsWith("Output too large to read at once")) return text;
  const sandboxNotes = /(?:\r?\n<[^\n]*sandbox[^\n]*>)+\s*$/.exec(text)?.[0] ?? "";
  const head = `${text.split("\n", 1)[0]}${sandboxNotes.trimEnd()}\n\n…`;
  return head + tail.slice(-Math.max(SHOWN_OUTPUT - head.length, 1));
}

interface FileDiff {
  readonly change: Extract<
    AcpSchema.ToolCallContent,
    { readonly changes: unknown }
  >["changes"][number];
  readonly movedFrom: string | undefined;
  /** The hunks alone; undefined when the file only moved. */
  readonly hunks: string | undefined;
}

// The CLI may or may not repeat the leading `/` of a POSIX path after `a/`.
const slashed = (path: string) => path.replaceAll("\\", "/").replace(/^\//, "");

/**
 * Reads Copilot's own diff format: one `diff --git` section per file, with `/`-separated paths, a
 * missing side written as `a/dev/null`, and at times a private line ahead of the hunks.
 */
function copilotFileDiffs(diff: string, paths: ReadonlyArray<string>): ReadonlyArray<FileDiff> {
  const nativePath = (path: string) => paths.find((known) => slashed(known) === path) ?? path;
  return diff.split(/^(?=diff --git )/m).flatMap((section) => {
    const firstHunk = section.search(/^@@ /m);
    const header = firstHunk < 0 ? section : section.slice(0, firstHunk);
    const side = (pattern: RegExp) => {
      const found = pattern.exec(header)?.[1];
      const path = found === undefined ? undefined : slashed(found);
      return path === undefined || path === "dev/null" ? undefined : nativePath(path);
    };
    const before = side(/^--- a\/(.*)$/m);
    const after = side(/^\+\+\+ b\/(.*)$/m);
    const path = after ?? before;
    if (path === undefined) return [];
    const hunks = firstHunk < 0 ? "" : section.slice(firstHunk);
    return [
      {
        change:
          before === undefined
            ? { operation: "add", path }
            : after === undefined
              ? { operation: "delete", path }
              : before === after
                ? { operation: "modify", path }
                : { operation: "move", path, oldPath: before },
        movedFrom: before !== after && after !== undefined ? before : undefined,
        // Blank lines pad the sections; a line of the file always carries its own prefix.
        hunks: /^[+-]/m.test(hunks) ? hunks.replace(/\n+$/, "\n") : undefined,
      },
    ];
  });
}

/** Copilot cuts a long diff anywhere, so later files are missing and the last hunk is broken. */
const CUT_DIFF = /\n\[Truncated — full output \([^\n]*\) temporarily saved to [^\n]*\]\s*$/;

/** A rename needs its own header lines: the ones T3 Code writes for hunks name only one file. */
function movePatch(oldPath: string, path: string, hunks: string | undefined) {
  const [before, after] = [JSON.stringify(`a/${oldPath}`), JSON.stringify(`b/${path}`)];
  return [
    `diff --git ${before} ${after}`,
    `similarity index ${hunks === undefined ? 100 : 99}%`,
    `rename from ${JSON.stringify(oldPath)}`,
    `rename to ${JSON.stringify(path)}`,
    ...(hunks === undefined ? [""] : [`--- ${before}`, `+++ ${after}`, hunks]),
  ].join("\n");
}

function copilotEditContent(
  detailedContent: string | undefined,
  fileEdits: ReadonlyArray<{ readonly kind: string; readonly path: string }> | undefined,
): ReadonlyArray<AcpSchema.ToolCallContent> {
  if (detailedContent === undefined || !fileEdits?.length) return [];
  if (CUT_DIFF.test(detailedContent)) {
    // The checkpoint diff still shows these in full.
    return fileEdits.map(({ kind, path }) => ({
      type: "diff",
      changes: [
        {
          operation: kind === "create" ? "add" : kind === "delete" ? "delete" : "modify",
          path,
        },
      ],
      patch: { format: "omitted", text: "" },
    }));
  }
  return copilotFileDiffs(
    detailedContent,
    fileEdits.map(({ path }) => path),
  ).map(({ change, movedFrom, hunks }) => {
    const text = movedFrom === undefined ? hunks : movePatch(movedFrom, String(change.path), hunks);
    return {
      type: "diff",
      changes: [change],
      ...(text === undefined ? {} : { patch: { format: "git_patch", text } }),
    };
  });
}

const isMainAgent = (event: SessionEvent) =>
  event.agentId === undefined &&
  stringField(unknownRecord(event.data), "parentToolCallId") === undefined;

const textBlock = (text: string) => ({ type: "text", text }) as const;

/** Remembers each tool's input so a completed edit can report the same diff ACP does. */
export function makeCopilotSdkEventTranslator(options: { readonly replay?: boolean } = {}) {
  const toolInputs = new Map<string, Record<string, unknown>>();
  /** The main agent's running tools, each with the end of its live output. */
  const openMainTools = new Map<string, string>();
  const toolIdentities = new Map<string, ToolIdentity>();
  /** Where the message the main agent is streaming shows its text; a thought splits it. */
  let shownReplies: Array<string> = [];
  let replyOpen = false;
  let replies = 0;
  /** A retried message starts over: what it showed so far goes once its new output arrives. */
  let retried = false;
  let restarting = false;
  const endMessage = () => {
    shownReplies = [];
    replyOpen = false;
    retried = false;
    restarting = false;
  };
  const withdrawRetried = (): ReadonlyArray<AcpSchema.SessionUpdate> => {
    if (!restarting) return [];
    const withdrawn = shownReplies;
    shownReplies = [];
    replyOpen = false;
    restarting = false;
    return withdrawn.map((messageId) => ({
      sessionUpdate: "agent_message",
      messageId,
      content: [],
    }));
  };
  const replyText = (text: string): AcpSchema.SessionUpdate => {
    if (!replyOpen) shownReplies.push(`copilot-reply-${replies++}`);
    replyOpen = true;
    return {
      sessionUpdate: "agent_message_chunk",
      messageId: shownReplies.at(-1)!,
      content: textBlock(text),
    };
  };

  return (event: SessionEvent): ReadonlyArray<AcpSchema.SessionUpdate> => {
    switch (event.type) {
      case "assistant.message_delta": {
        const content = textBlock(event.data.deltaContent);
        if (!isMainAgent(event)) return [{ sessionUpdate: "agent_message_chunk", content }];
        if (content.text === "") return [];
        return [...withdrawRetried(), replyText(content.text)];
      }
      case "assistant.reasoning_delta": {
        const main = isMainAgent(event);
        const withdrawn = main ? withdrawRetried() : [];
        // Text after this thought is shown below it, not added to the text above.
        if (main) replyOpen = false;
        return [
          ...withdrawn,
          {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: event.data.deltaContent },
          },
        ];
      }
      case "tool.execution_start": {
        const input = unknownRecord(event.data.arguments) ?? {};
        toolInputs.set(event.data.toolCallId, input);
        if (
          event.agentId === undefined &&
          stringField(unknownRecord(event.data), "parentToolCallId") === undefined
        ) {
          openMainTools.set(event.data.toolCallId, "");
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
      case "tool.shell_output": {
        const { toolCallId } = event.data;
        // Output can trail in after the tool ended. An agent's rows have no live view, so each
        // piece would be stored; its result brings the output.
        const shown = openMainTools.get(toolCallId);
        if (shown === undefined) return [];
        openMainTools.set(toolCallId, (shown + event.data.text).slice(-SHOWN_OUTPUT));
        return [
          {
            sessionUpdate: "tool_call_content_chunk",
            toolCallId,
            content: { type: "content", content: { type: "text", text: event.data.text } },
          },
        ];
      }
      case "tool.execution_complete": {
        const input = toolInputs.get(event.data.toolCallId);
        toolInputs.delete(event.data.toolCallId);
        const liveTail = openMainTools.get(event.data.toolCallId);
        openMainTools.delete(event.data.toolCallId);
        const path = stringField(input, "path");
        const newText = stringField(input, "new_str") ?? stringField(input, "file_text");
        const identity = toolIdentities.get(event.data.toolCallId);
        toolIdentities.delete(event.data.toolCallId);
        // The UI document travels in `_meta` so it never lands in the stored tool output.
        const { uiResource, ...result } = event.data.result ?? { content: "" };
        const exitCode = event.data.shellExecution?.exitCode;
        const output =
          exitCode === undefined
            ? result
            : {
                ...result,
                content: withOutputTail(withoutExitMarker(result.content, exitCode), liveTail),
                ...(result.detailedContent === undefined
                  ? {}
                  : { detailedContent: withoutExitMarker(result.detailedContent, exitCode) }),
                exitCode,
              };
        const text = event.data.result === undefined ? event.data.error?.message : output.content;
        const replaced = path !== undefined && newText !== undefined;
        const editContent =
          // A cut diff is worth less than the texts the tool was given.
          event.data.success && !(replaced && CUT_DIFF.test(output.detailedContent ?? ""))
            ? copilotEditContent(output.detailedContent, event.data.fileEdits)
            : [];
        const { detailedContent: _shownAsDiff, ...withoutDiff } = output;
        const rawOutput = editContent.length > 0 ? withoutDiff : output;
        const content: ReadonlyArray<AcpSchema.ToolCallContent> =
          editContent.length > 0
            ? editContent
            : event.data.success && path !== undefined && newText !== undefined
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
            ...(event.data.success && event.data.fileEdits?.length
              ? { locations: event.data.fileEdits.map(({ path }) => ({ path })) }
              : {}),
            ...(content.length === 0 ? {} : { content: [...content] }),
            rawOutput:
              event.data.result !== undefined
                ? rawOutput
                : exitCode === undefined
                  ? (event.data.error ?? null)
                  : { ...event.data.error, exitCode },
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
      // Copilot can go idle just before it reports the abort, and the turn ends there.
      case "assistant.idle":
      case "abort": {
        // One subagent stopping leaves the main agent's tools running.
        if (event.agentId !== undefined) return [];
        endMessage();
        if (event.type === "assistant.idle" && event.data.aborted !== true) return [];
        // Copilot kills the main agent's running tools here and never reports them again.
        const interrupted = [...openMainTools.keys()];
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
        // A sub-agent reports its own, separate context window.
        return event.agentId === undefined
          ? [
              {
                sessionUpdate: "usage_update",
                used: event.data.currentTokens,
                size: event.data.tokenLimit,
              },
            ]
          : [];
      case "session.title_changed":
        return [{ sessionUpdate: "session_info_update", title: event.data.title }];
      case "assistant.message": {
        if (!isMainAgent(event)) return [];
        const { content } = event.data;
        const withdrawn = withdrawRetried();
        // A retry can answer without streaming its text.
        const unstreamed = retried && shownReplies.length === 0 && content.trim() !== "";
        const reply = unstreamed ? [replyText(content)] : [];
        endMessage();
        return [
          ...withdrawn,
          ...reply,
          {
            sessionUpdate: "session_info_update",
            _meta: { [COPILOT_META_KEY]: { assistantMessageComplete: true } },
          },
        ];
      }
      case "assistant.turn_start":
        if (event.agentId === undefined) endMessage();
        return [];
      case "user.message":
        if (event.agentId === undefined) endMessage();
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
        // The SDK's types leave this event out. Copilot streams the reply again from its start.
        if (raw?.type === "assistant.turn_retry") {
          // Replayed messages are shown whole as they are.
          if (
            options.replay !== true &&
            isMainAgent(event) &&
            stringField(unknownRecord(raw.data), "reason") === "streaming_error"
          ) {
            retried = true;
            restarting = true;
          }
          return [];
        }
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

/** Calls that come with an answer without being more work. */
const BOOKKEEPING_TOOLS = new Set(["task_complete", "report_intent"]);

/** Autopilot reports what it did in a summary, which is shown only when no reply says so. */
export function makeCopilotAutopilotSummary() {
  let answered = false;
  let summary: string | undefined;
  return {
    observe: (event: SessionEvent) => {
      if (!isMainAgent(event)) return;
      switch (event.type) {
        case "assistant.message":
          if (event.data.content.trim() !== "") {
            answered = true;
            summary = undefined;
          }
          // Text ahead of more work is progress, not the answer.
          if (
            event.data.toolRequests?.some(
              (call) =>
                !BOOKKEEPING_TOOLS.has(call.name) &&
                todoWrite(call.name, call.arguments) === undefined,
            )
          ) {
            answered = false;
          }
          return;
        case "user.message":
          summary = undefined;
          // Autopilot's own nudge to finish leaves the answer standing.
          if (event.data.source !== "autopilot") answered = false;
          return;
        case "session.task_complete":
          summary =
            event.data.success === true && !answered
              ? event.data.summary?.trim() || undefined
              : undefined;
          return;
        case "abort":
          summary = undefined;
      }
    },
    take: (): ReadonlyArray<AcpSchema.SessionUpdate> => {
      const text = summary;
      summary = undefined;
      return text === undefined
        ? []
        : [{ sessionUpdate: "agent_message_chunk", content: textBlock(text) }];
    },
  };
}

export const withoutT3Instructions = (prompt: string) =>
  prompt.replace(/^<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>\s*/, "");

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

/**
 * The SDK's exclusive boundary must keep messages sent into the retained turn. Copilot names the
 * `source` of the ones it injects; `parentAgentTaskId` is no sign, every user message carries it.
 */
export function copilotSdkForkBoundary(
  history: ReadonlyArray<SessionEvent>,
  turnEventId: string,
): string | undefined {
  const start = history.findIndex((event) => event.id === turnEventId);
  if (start < 0) return undefined;
  return history
    .slice(start + 1)
    .find(
      (event) =>
        event.type === "user.message" &&
        event.agentId === undefined &&
        event.data?.delivery !== "steering" &&
        event.data?.clientTurnId !== COPILOT_STEER_TURN_ID &&
        event.data?.isAutopilotContinuation !== true &&
        (event.data?.source === undefined || event.data.source === "user"),
    )?.id;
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
  if (
    update.sessionUpdate !== "tool_call" ||
    !update.toolCallId.startsWith(PLAN_TOOL_CALL_PREFIX)
  ) {
    return undefined;
  }
  const input = unknownRecord(update.rawInput);
  // Copilot can finish planning without writing a plan file.
  return (
    stringField(input, "planContent")?.trim() || stringField(input, "summary")?.trim() || undefined
  );
}

export const mcpSignInNotice = (server: string) =>
  ({
    sessionUpdate: "notice",
    severity: "warning",
    title: `MCP server "${server}" needs you to sign in`,
    description: "Its tools are unavailable in this thread until you do.",
    _meta: { [COPILOT_META_KEY]: { mcpSignIn: server } },
  }) as const;

export const copilotSdkMcpSignInServer = ({ update }: AcpSchema.SessionNotification) =>
  update.sessionUpdate === "notice"
    ? stringField(unknownRecord(update._meta?.[COPILOT_META_KEY]), "mcpSignIn")
    : undefined;

/** The model's todo table as a task list. Its columns are only a convention, so any may be absent. */
export function copilotSdkTodoPlan(todos: ReadonlyArray<CopilotSdkTodo>): AcpSchema.SessionUpdate {
  return {
    // Not `plan_update`, which would rewrite an earlier turn's list that a rewind goes back to.
    sessionUpdate: "plan",
    entries: todos.map(({ id, title, status }) => {
      const name = title?.trim() || id || "Task";
      return {
        content: status === "blocked" ? `${name} (blocked)` : name,
        priority: "medium",
        status:
          status === "done" || status === "completed"
            ? "completed"
            : status === "in_progress"
              ? "in_progress"
              : "pending",
      };
    }),
  };
}

/**
 * The query of a call that changes the todo table; other SQL is work like any other. Copilot tells
 * them apart by the same words when it reports a change.
 */
const todoWrite = (toolName: string, input: unknown) => {
  if (toolName !== "sql") return undefined;
  const query = stringField(unknownRecord(input), "query") ?? "";
  return /\b(todos|todo_deps)\b/i.test(query) &&
    /\b(insert|update|delete|replace|create|alter|drop)\b/i.test(query)
    ? query
    : undefined;
};

/**
 * Which todos belong to the conversation. A rewind or fork cuts Copilot's history but not its todo
 * table, so a row from before `since` counts only when a call still in the history wrote it: one
 * that names its id, or one that ran in the second the row was made.
 */
export function makeCopilotTodoScope(history: ReadonlyArray<SessionEvent> = [], since = 0) {
  const writes = new Map<string, { readonly query: string; readonly from: number; to: number }>();
  const observe = (event: SessionEvent) => {
    // Compaction drops `tool.execution_start` from the open session's history, not these.
    if (event.type === "assistant.message") {
      const at = Date.parse(event.timestamp);
      for (const call of event.data.toolRequests ?? []) {
        const query = todoWrite(call.name, call.arguments);
        if (query !== undefined) writes.set(call.toolCallId, { query, from: at, to: at });
      }
    } else if (event.type === "tool.execution_complete") {
      const write = writes.get(event.data.toolCallId);
      if (write !== undefined) write.to = Date.parse(event.timestamp);
    }
  };
  history.forEach(observe);
  const includes = ({ id, createdAt }: CopilotSdkTodo) => {
    const second = Date.parse(`${createdAt?.replace(" ", "T")}Z`);
    if (Number.isNaN(second) || second >= since) return true;
    return [...writes.values()].some(
      ({ query, from, to }) =>
        (from < Math.min(second + 1000, since) && to >= second) ||
        (id !== undefined && (query.includes(`'${id}'`) || query.includes(`"${id}"`))),
    );
  };
  return { observe, includes };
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

type PermissionPromptRequest = NonNullable<Parameters<PermissionHandler>[1]["promptRequest"]>;

/** The files a write touches and the change itself, which the request's title does not show. */
function writeApproval(request: PermissionRequest): ApprovalPresentation {
  if (request.kind !== "write") return {};
  const paths = (request.fileEdits ?? []).flatMap(({ before, after }) =>
    [before?.path, after?.path].filter((path) => path !== undefined),
  );
  const diffs = copilotFileDiffs(request.diff ?? "", paths);
  if (diffs.length === 0) return {};
  return {
    prompt: diffs
      .map(({ change, hunks }) => {
        const title =
          change.operation === "move" ? `${change.oldPath}\n→ ${change.path}` : change.path;
        const verb = change.operation === "delete" ? "Delete " : "";
        return `${verb}${title}${hunks === undefined ? "" : `\n\n${shortened(hunks.replace(/\n$/, ""))}`}`;
      })
      .join("\n\n"),
  };
}

const SECRET_KEY =
  /token|secret|passw|passphrase|authorization|cookie|credential|(?:api|private|access)key/i;
const MAX_SHOWN_ARGUMENTS = 4_000;

const withoutSecrets = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(withoutSecrets);
  const fields = unknownRecord(value);
  return fields === undefined
    ? value
    : Object.fromEntries(
        Object.entries(fields).map(([key, entry]) => [
          key,
          SECRET_KEY.test(key.replace(/[^a-z]/gi, "")) ? "[hidden]" : withoutSecrets(entry),
        ]),
      );
};

function shownArguments(args: unknown): string {
  const text = args === undefined ? undefined : JSON.stringify(withoutSecrets(args), null, 2);
  return text === undefined ? "" : `\n${shortened(text)}`;
}

const shortened = (text: string) =>
  text.length <= MAX_SHOWN_ARGUMENTS
    ? text
    : `${text.slice(0, MAX_SHOWN_ARGUMENTS)}\n… ${text.length - MAX_SHOWN_ARGUMENTS} more characters`;

/**
 * What an approval card shows: the action itself, because Copilot's `intention` is the model's own
 * description of it. `prompt` is the narrower question the CLI asks when it derives one.
 */
export function copilotApprovalPresentation(
  request: PermissionRequest,
  prompt: PermissionPromptRequest | undefined,
): ApprovalPresentation {
  const presentation = approvalAction(request, prompt);
  // The narrower prompt can leave these out, so they come from the request itself.
  const escalation = unknownRecord(request);
  if (escalation?.requestSandboxBypass !== true) return presentation;
  const reason = stringField(escalation, "requestSandboxBypassReason");
  const command = request.kind === "shell" ? request.fullCommandText : undefined;
  const showsCommand = command !== undefined && `\n${presentation.prompt}`.endsWith(`\n${command}`);
  return {
    ...presentation,
    prompt: [
      escalation.requestSandboxPermissive === true
        ? "Run with the sandbox's file and process limits lifted."
        : "Run outside the sandbox.",
      "",
      ...(command === undefined || showsCommand ? [] : [command, ""]),
      presentation.prompt ??
        stringField(escalation, "fileName") ??
        stringField(escalation, "path") ??
        request.kind,
      // Copilot's explanation can fill the card on its own, so what will run comes first.
      ...(reason === undefined ? [] : ["", reason]),
    ].join("\n"),
  };
}

type ApprovalPresentation = {
  readonly requestKind?: ProviderRequestKind;
  readonly prompt?: string;
};

function approvalAction(
  request: PermissionRequest,
  prompt: PermissionPromptRequest | undefined,
): ApprovalPresentation {
  const asked = prompt ?? request;
  const permission = (text: string) => ({ requestKind: "permission" as const, prompt: text });
  switch (asked.kind) {
    case "shell":
    case "commands":
      return { requestKind: "command", prompt: asked.fullCommandText };
    case "path":
      return permission(
        [
          `Allow ${asked.accessKind} access to:`,
          ...asked.paths,
          ...(asked.fullCommandText === undefined ? [] : ["", asked.fullCommandText]),
        ].join("\n"),
      );
    // The shared adapter already names the file.
    case "read":
      return {};
    case "write":
      return writeApproval(request);
    case "url":
      return permission(
        asked.redirectedFrom === undefined
          ? asked.url
          : `${asked.url}\nRedirected from ${asked.redirectedFrom}`,
      );
    case "mcp":
      return permission(`${asked.serverName}: ${asked.toolName}${shownArguments(asked.args)}`);
    case "custom-tool":
      return permission(`${asked.toolName}${shownArguments(asked.args)}`);
    case "hook":
      return permission(
        `${asked.hookMessage ?? "A hook asks for approval"}\n${asked.toolName}${shownArguments(asked.toolArgs)}`,
      );
    case "memory":
      return permission(`Memory: ${asked.fact}`);
    case "workflow":
      return permission(`Workflow ${asked.operation}: ${asked.name}`);
    case "extension-management":
      return permission(`Extension ${asked.operation}: ${asked.extensionName ?? "all"}`);
    case "extension-launch":
      return permission(`Start extension ${asked.extensionName}`);
    case "extension-env-access":
      return permission(
        `Extension ${asked.extensionName} reads: ${asked.environmentVariables.join(", ")}`,
      );
  }
}

const decodeApprovalPresentation = Schema.decodeUnknownOption(
  Schema.Struct({
    [COPILOT_META_KEY]: Schema.Struct({
      presentation: Schema.Struct({
        requestKind: Schema.optionalKey(ProviderRequestKind),
        prompt: Schema.optionalKey(Schema.String),
      }),
    }),
  }),
);

export function copilotSdkApprovalPresentation(request: AcpSchema.RequestPermissionRequest) {
  const decoded = decodeApprovalPresentation(request._meta);
  return decoded._tag === "Some" ? decoded.value[COPILOT_META_KEY].presentation : undefined;
}

const urlOrigin = (url: string) => {
  if (!URL.canParse(url)) return undefined;
  const { origin, protocol } = new URL(url);
  return protocol === "https:" || protocol === "http:" ? origin : undefined;
};

/**
 * The narrowest rule "Always allow" can stand for, or undefined when only this one request can be
 * approved. Copilot remembers nothing without a rule, and refuses a URL approval without one.
 */
export function copilotSessionApproval(
  request: PermissionRequest,
  prompt: PermissionPromptRequest | undefined,
): { readonly label: string; readonly decision: PermissionRequestResult } | undefined {
  const remember = (
    scope: string,
    rule: Omit<Extract<PermissionRequestResult, { kind: "approve-for-session" }>, "kind">,
  ) => ({
    label: `Always allow ${scope}`,
    decision: { kind: "approve-for-session" as const, ...rule },
  });
  if (request.kind === "shell" && prompt?.kind === "commands") {
    const [identifier, ...others] = prompt.commandIdentifiers;
    // Copilot can name one command of a longer line, which the rule would then cover in part.
    if (
      identifier === undefined ||
      others.length > 0 ||
      request.commandSegments?.length !== 1 ||
      request.hasWriteFileRedirection ||
      !request.canOfferSessionApproval ||
      !prompt.canOfferSessionApproval
    ) {
      return undefined;
    }
    return remember(`"${identifier}" commands`, {
      approval: { kind: "commands", commandIdentifiers: [identifier] },
    });
  }
  if (request.kind === "write" && prompt?.kind === "write") {
    return request.canOfferSessionApproval && prompt.canOfferSessionApproval
      ? remember("all file writes", { approval: { kind: "write" } })
      : undefined;
  }
  // The request names the tool `server-tool`; the rule needs the server's own name for it.
  if (prompt?.kind === "mcp") {
    return remember(`${prompt.toolName} from ${prompt.serverName}`, {
      approval: { kind: "mcp", serverName: prompt.serverName, toolName: prompt.toolName },
    });
  }
  if (prompt?.kind === "url") {
    if (request.kind === "shell" && !request.canOfferSessionApproval) return undefined;
    const origin = urlOrigin(prompt.url);
    return origin === undefined ? undefined : remember(origin, { domain: origin });
  }
  return undefined;
}

export function copilotPermissionDecision(
  response: AcpSchema.RequestPermissionResponse,
  sessionApproval?: PermissionRequestResult,
): PermissionRequestResult {
  if (response.outcome.outcome !== "selected") return { kind: "reject" };
  switch (response.outcome.optionId) {
    case "allow_once":
      return { kind: "approve-once" };
    case "allow_always":
      return sessionApproval ?? { kind: "approve-once" };
    case "reject_once":
      // Without a reason Copilot ends the whole turn instead of carrying on.
      return {
        kind: "reject",
        feedback:
          stringField(unknownRecord(response._meta), "feedback") ?? "Permission was denied.",
      };
    default:
      return { kind: "reject" };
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
  readonly permissionMode: "assisted" | "manual";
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
            options: contextTiers.map((tier) => ({
              value: tier.id,
              name: tier.label,
              ...(tier.description === undefined ? {} : { description: tier.description }),
            })),
          },
        ]),
    {
      type: "select",
      id: "permission_mode",
      name: "Permissions",
      category: "permissions",
      currentValue: input.permissionMode,
      options: [
        { value: "manual", name: "Manual" },
        { value: "assisted", name: "Assisted" },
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

// T3's own tools stay loaded when Copilot defers MCP tools: deferring them halved how often
// models found the right one.
const pinned = (serverName: string) =>
  serverName === "t3-code" ? { deferTools: "never" as const } : {};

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
      return [
        [
          name,
          { type, url, headers: namedPairRecord(fields?.headers), tools: ["*"], ...pinned(name) },
        ],
      ];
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
            ...pinned(name),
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
  const text = withoutT3Instructions(prompt).trimStart();
  // Plugin skills are named `plugin:skill`.
  const match = /^\/([\w:-]+)(?:\s+([\s\S]*\S))?\s*$/.exec(text);
  return match === null ? undefined : { name: match[1]!, input: match[2] };
}

/** Commands T3 Code answers itself, by their native names and aliases. */
const T3_OWNED_COMMANDS: ReadonlyMap<
  string,
  "permissions" | "reset-approvals" | "plan" | "fleet" | "schedule"
> = new Map([
  ["allow-all", "permissions"],
  ["yolo", "permissions"],
  ["permissions", "permissions"],
  ["reset-allowed-tools", "reset-approvals"],
  ["plan", "plan"],
  ["fleet", "fleet"],
  ["after", "schedule"],
  ["every", "schedule"],
  ["loop", "schedule"],
]);

/**
 * Copilot would change the thread's permissions or plan behind T3 Code, or go on working after the
 * turn ended. A skill with one of these names cannot run: Copilot runs its command instead.
 */
export const t3OwnedCopilotCommand = (name: string) => T3_OWNED_COMMANDS.get(name.toLowerCase());

/**
 * The names a session runs as skills. Copilot matches a command by name or alias in any case, so
 * a skill that shares one with another command would run that command and is left out.
 */
export const copilotSkillCommandNames = (
  commands: ReadonlyArray<{
    readonly name: string;
    readonly kind?: string;
    readonly aliases?: ReadonlyArray<string>;
  }>,
): ReadonlySet<string> => {
  const taken = new Set(
    commands
      .flatMap((command) =>
        command.kind === "skill" ? [] : [command.name, ...(command.aliases ?? [])],
      )
      .map((name) => name.toLowerCase()),
  );
  return new Set(
    commands
      .filter((command) => command.kind === "skill" && !taken.has(command.name.toLowerCase()))
      .map((command) => command.name),
  );
};

/** The composer writes a picked skill as `$name`; Copilot runs one as `/name`. */
export function copilotSkillCommandText(text: string, isSkill: (name: string) => boolean) {
  const match = /^(\s*)\p{Sc}([\w:-]+)(?=\s|$)/u.exec(text);
  return match !== null && isSkill(match[2]!)
    ? `${match[1]}/${match[2]}${text.slice(match[0].length)}`
    : text;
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
