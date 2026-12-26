// oxlint-disable-next-line effecttsgo/node-builtin-import -- Unbundled Node loads the extension as text in dev and tests.
import * as NodeFS from "node:fs";
import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3CodeOrchestrationSections,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { PULL_REQUEST_LINKING_INSTRUCTIONS } from "@t3tools/provider-core/server/runtimeInstructions";
import { SKILL_TRAILING_PUNCTUATION } from "@t3tools/shared/composerInlineTokens";
import { SCRIPT_PUNCTUATION } from "@t3tools/shared/markdownLinks";

export const PI_T3_MCP_EXTENSION_FILENAME = "pi-t3-mcp-extension.ts";

export const T3_MCP_BROWSER_TOOLS_ENV = "T3_MCP_BROWSER_TOOLS";

export const T3_MCP_URL_ENV = "T3_MCP_URL";
export const T3_MCP_BEARER_ENV = "T3_MCP_BEARER_TOKEN";
export const T3_PI_RUNTIME_MODE_ENV = "T3_PI_RUNTIME_MODE";
export const T3_PI_MCP_EXTENSION_PATH_ENV = "T3_PI_MCP_EXTENSION_PATH";
/**
 * File holding the user's "all chats" instructions block, appended to Pi's
 * system prompt. The extension reads it on every prompt, since a Pi process
 * outlives a change to the instructions; the adapter rewrites it before each turn.
 */
export const T3_PI_USER_INSTRUCTIONS_PATH_ENV = "T3_PI_USER_INSTRUCTIONS_PATH";
/** Per-session file holding one-turn instructions, consumed once on before_agent_start. */
export const T3_PI_TURN_INSTRUCTIONS_PATH_ENV = "T3_PI_TURN_INSTRUCTIONS_PATH";
/** Set to "omit" when the session's agent should not get the orchestration block. */
export const T3_PI_ORCHESTRATION_INSTRUCTIONS_ENV = "T3_PI_ORCHESTRATION_INSTRUCTIONS";
export const PI_T3_SERVICE_TIER_COMMAND = "t3-service-tier";
export const PI_T3_PREPARED_COMPACTION_COMMAND = "t3-prepared-compaction";
// Pi reports no compaction settings over RPC, so the extension reports its model's compaction
// point as this status whenever a turn starts or the model changes.
export const PI_T3_COMPACTION_POINT_STATUS = "t3-compaction-point";
// Turns that status on; T3 sends it before each turn while background compaction is on.
export const PI_T3_COMPACTION_POINT_COMMAND = "t3-compaction-point";
// Pi's built-in compaction.reserveTokens.
const PI_DEFAULT_COMPACTION_RESERVE_TOKENS = 16_384;
// Anthropic models with fast mode (the \`speed\` field, no beta header); Pi's catalog lists no tiers for them.
export const PI_ANTHROPIC_FAST_MODE_MODELS = [
  "claude-fable-5-2",
  "claude-mythos-5-2",
  "claude-opus-5-5",
] as const;

// These tools trigger file-change approvals, bypassed by Auto-accept edits.
export const PI_FILE_CHANGE_TOOLS = ["edit", "write"] as const;

// Pi serializes the first 2,000 characters of a tool result. Keep that prefix intact
// and show a bounded continuation only to the summarizer on the copy.
export const T3_PI_CACHE_SESSION_ID_ENV = "T3_PI_CACHE_SESSION_ID";

/**
 * Loaded into a prompt-suggestion copy of a session: nothing the prediction asks for may run,
 * and requests carry the live session's id, which providers like OpenAI key their cache on.
 */
export const PI_T3_SUGGESTION_GUARD_EXTENSION_SOURCE = `\
const LIVE_SESSION_ID = process.env[${JSON.stringify("T3_PI_CACHE_SESSION_ID")}];

export default function t3SuggestionGuard(pi) {
  pi.on("tool_call", () => ({
    block: true,
    reason: "Tools are unavailable while predicting the next prompt.",
  }));
  if (!LIVE_SESSION_ID) return;
  const own = (ctx) => ctx.sessionManager.getSessionId();
  pi.on("before_provider_request", (event, ctx) =>
    event.payload?.prompt_cache_key === own(ctx)
      ? { ...event.payload, prompt_cache_key: LIVE_SESSION_ID }
      : undefined,
  );
  pi.on("before_provider_headers", (event, ctx) => {
    for (const [name, value] of Object.entries(event.headers)) {
      if (value === own(ctx)) event.headers[name] = LIVE_SESSION_ID;
    }
  });
}
`;

export const PI_T3_COMPACTION_EXTENSION_SOURCE = `\
import * as Pi from "@earendil-works/pi-coding-agent";

function preserveToolOutput(preparation) {
  const withTail = (message) => {
    if (message.role !== "toolResult" || !Array.isArray(message.content) ||
        !message.content.every((part) => part?.type === "text" && typeof part.text === "string")) return [message];
    const output = message.content.map((part) => part.text).join("");
    if (output.length <= 2000 || Pi.serializeConversation?.([message])?.includes(output)) return [message];
    const tail = output.slice(Math.max(2000, output.length - 750)).toWellFormed();
    const text = "[end of preceding tool result]\\n" + tail;
    return [message, { ...message, content: [{ type: "text", text }] }];
  };
  preparation.messagesToSummarize = preparation.messagesToSummarize.flatMap(withTail);
  preparation.turnPrefixMessages = preparation.turnPrefixMessages.flatMap(withTail);
}

export default function t3Compaction(pi: Pi.ExtensionAPI) {
  pi.on("session_before_compact", ({ preparation }) => {
    const { messagesToSummarize, turnPrefixMessages, settings, tokensBefore } = preparation;
    const messages = [...messagesToSummarize, ...turnPrefixMessages];
    // With a large new prompt Pi may only be summarizing a tiny preceding turn.
    // Wait until the cut advances past enough history to leave space for another step.
    const minimum = Math.min(settings?.keepRecentTokens ?? 0, tokensBefore / 10);
    if (Pi.estimateTokens && messages.reduce((sum, message) => sum + Pi.estimateTokens(message), 0) < minimum) {
      return { cancel: true };
    }
    preserveToolOutput(preparation);
  });
}
`;

export const piMcpConfig = {
  URL_ENV: T3_MCP_URL_ENV,
  TOKEN_ENV: T3_MCP_BEARER_ENV,
  RUNTIME_MODE_ENV: T3_PI_RUNTIME_MODE_ENV,
  EXTENSION_PATH_ENV: T3_PI_MCP_EXTENSION_PATH_ENV,
  USER_INSTRUCTIONS_PATH_ENV: T3_PI_USER_INSTRUCTIONS_PATH_ENV,
  TURN_INSTRUCTIONS_PATH_ENV: T3_PI_TURN_INSTRUCTIONS_PATH_ENV,
  ORCHESTRATION_INSTRUCTIONS_ENV: T3_PI_ORCHESTRATION_INSTRUCTIONS_ENV,
  BROWSER_TOOLS_ENV: T3_MCP_BROWSER_TOOLS_ENV,
  BROWSER_INSTRUCTIONS: T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim(),
  ORCHESTRATION_INSTRUCTIONS: T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim(),
  DELEGATE_ONLY_INSTRUCTIONS: t3CodeOrchestrationSections(false).join("\n\n"),
  PULL_REQUEST_LINKING_INSTRUCTIONS,
  SERVICE_TIER_COMMAND: PI_T3_SERVICE_TIER_COMMAND,
  PREPARED_COMPACTION_COMMAND: PI_T3_PREPARED_COMPACTION_COMMAND,
  COMPACTION_POINT_STATUS: PI_T3_COMPACTION_POINT_STATUS,
  COMPACTION_POINT_COMMAND: PI_T3_COMPACTION_POINT_COMMAND,
  DEFAULT_COMPACTION_RESERVE_TOKENS: PI_DEFAULT_COMPACTION_RESERVE_TOKENS,
  ANTHROPIC_FAST_MODE_MODELS: PI_ANTHROPIC_FAST_MODE_MODELS,
  SKILL_MENTION_PATTERN: String.raw`(?<=(?:^|\s|${SCRIPT_PUNCTUATION.source})[*~]*)\p{Sc}((?:(?!${SCRIPT_PUNCTUATION.source})\S)+)`,
  SKILL_TRAILING_PUNCTUATION: [...SKILL_TRAILING_PUNCTUATION],
  FILE_CHANGE_TOOLS: PI_FILE_CHANGE_TOOLS,
};

declare const __T3CODE_PI_MCP_EXTENSION__: string;

const extension =
  typeof __T3CODE_PI_MCP_EXTENSION__ === "string"
    ? __T3CODE_PI_MCP_EXTENSION__
    : NodeFS.readFileSync(new URL("./mcpExtension.ts", import.meta.url), "utf8");

const CUE_INSTRUCTIONS_BEFORE_AGENT_START = `
  // The user's instructions are read on every prompt, so a running session
  // follows a change or a clear. Missing file means no instructions.
  const userInstructions = async () => {
    const path = env(piMcpConfig.USER_INSTRUCTIONS_PATH_ENV);
    if (path === undefined) return "";
    try {
      return (await NodeFSP.readFile(path, "utf8")).trim();
    } catch {
      return "";
    }
  };

  const turnInstructions = async () => {
    const path = env(piMcpConfig.TURN_INSTRUCTIONS_PATH_ENV);
    if (path === undefined) return "";
    try {
      const text = (await NodeFSP.readFile(path, "utf8")).trim();
      await NodeFSP.unlink(path).catch(() => undefined);
      return text;
    } catch {
      return "";
    }
  };

  // Deliver guidance through pi's real system-prompt channel. Registered before
  // the MCP check: user instructions apply without MCP; orchestration needs it.
  let reconcileOnPrompt: ((ctx: Pick<ExtensionContext, "model">) => void) | undefined;
  pi.on("before_agent_start", async (event, ctx) => {
    reconcileOnPrompt?.(ctx);
    const instructions = await userInstructions();
    const perTurnInstructions = await turnInstructions();
    const wantsOrchestration =
      endpoint !== undefined &&
      token !== undefined &&
      env(piMcpConfig.ORCHESTRATION_INSTRUCTIONS_ENV) !== "omit";
    const orchestrationBody = pi.getActiveTools().includes("subagent")
      ? piMcpConfig.ORCHESTRATION_INSTRUCTIONS
      : piMcpConfig.DELEGATE_ONLY_INSTRUCTIONS;
    const orchestrationInstructions =
      orchestrationBody +
      "\\n\\n" +
      piMcpConfig.PULL_REQUEST_LINKING_INSTRUCTIONS +
      (env(piMcpConfig.BROWSER_TOOLS_ENV) === "1"
        ? "\\n\\n" + piMcpConfig.BROWSER_INSTRUCTIONS
        : "");
    const sections = event.systemPromptOptions?.sections;
    if (
      sections &&
      typeof sections === "object" &&
      event.systemPromptOptions?.forceSystemPrompt === undefined
    ) {
      if (wantsOrchestration) sections.t3_code_orchestration = orchestrationInstructions;
      if (instructions !== "") sections.t3_code_user_instructions = instructions;
      if (perTurnInstructions !== "") sections.t3_code_turn_instructions = perTurnInstructions;
      else delete sections.t3_code_turn_instructions;
      return undefined;
    }
    const orchestration = wantsOrchestration ? "\\n\\n" + orchestrationInstructions : "";
    return {
      systemPrompt:
        event.systemPrompt +
        orchestration +
        (instructions === "" ? "" : "\\n\\n" + instructions) +
        (perTurnInstructions === "" ? "" : "\\n\\n" + perTurnInstructions),
    };
  });
`;

function withCueInstructions(source: string): string {
  const branded = source.replaceAll(["T3", "Code"].join(" "), "Cue");
  if (branded.includes("piMcpConfig.USER_INSTRUCTIONS_PATH_ENV")) return branded;
  return branded
    .replace(
      "  const endpoint = env(piMcpConfig.URL_ENV);\n  const token = env(piMcpConfig.TOKEN_ENV);",
      `  const endpoint = env(piMcpConfig.URL_ENV);\n  const token = env(piMcpConfig.TOKEN_ENV);\n${CUE_INSTRUCTIONS_BEFORE_AGENT_START}`,
    )
    .replace(
      "    if (added.length > 0 || kept.length !== loaded.length) pi.setActiveTools([...kept, ...added]);\n  };",
      "    if (added.length > 0 || kept.length !== loaded.length) pi.setActiveTools([...kept, ...added]);\n  };\n  reconcileOnPrompt = reconcileDiscovery;",
    )
    .replace(
      /\n  \/\/ Keep guidance in the system prompt so leading slash commands still expand\.\n  pi\.on\("before_agent_start",[\s\S]*?\n  \}\);\n\}/,
      "\n}",
    );
}

// Pi loads this file from its cache and resolves its own dependencies.
export const PI_T3_MCP_EXTENSION_SOURCE = withCueInstructions(
  extension.replace(
    'import { piMcpConfig } from "./mcpExtensionSource.ts";',
    () => `const piMcpConfig = ${JSON.stringify(piMcpConfig)};`,
  ),
);
