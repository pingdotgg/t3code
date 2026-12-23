// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, t3code/no-global-process-runtime -- Pi runs this extension in its own Node process without Effect.
import {
  stripFrontmatter,
  type AgentToolResult,
  type CompactionResult,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { Type } from "typebox";
import { piMcpConfig } from "./mcpExtensionSource.ts";

const ANTHROPIC_FAST_MODE_MODELS = new Set<string>(piMcpConfig.ANTHROPIC_FAST_MODE_MODELS);
const PI_SKILL_MENTION_PATTERN = new RegExp(piMcpConfig.SKILL_MENTION_PATTERN, "gu");
const PI_SKILL_TRAILING_PUNCTUATION = new Set(piMcpConfig.SKILL_TRAILING_PUNCTUATION);
const PI_CURRENCY_NAME_PATTERN = /^[0-9][0-9_]*(?:[kKmMbBtT]|[eE][0-9]+)?$/;
const PROTOCOL = "2025-06-18";
const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);
const FILE_CHANGE_TOOLS = new Set<string>(piMcpConfig.FILE_CHANGE_TOOLS);

type RuntimeMode = "approval-required" | "auto-accept-edits" | "auto" | "full-access";

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

type JsonRpcResponse = {
  readonly id?: number | string;
  readonly result?: JsonValue;
  readonly error?: { readonly message?: string };
};

type McpTool = {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: Record<string, unknown>;
  readonly annotations?: { readonly readOnlyHint?: boolean };
  readonly outputSchema?: Record<string, unknown>;
};

function env(name: string): string | undefined {
  const value = process.env[name];
  return value && value.length > 0 ? value : undefined;
}

function runtimeMode(): RuntimeMode {
  const value = env(piMcpConfig.RUNTIME_MODE_ENV);
  return value === "approval-required" ||
    value === "auto-accept-edits" ||
    value === "auto" ||
    value === "full-access"
    ? value
    : "full-access";
}

function isInside(root: string, target: string): boolean {
  return (
    target.startsWith(root.endsWith(NodePath.sep) ? root : root + NodePath.sep) && target !== root
  );
}

// Pi's built-in edit/write normalize these forms before resolving against cwd.
// Leave Windows shell aliases, device paths, and ambiguous names for confirmation.
function resolveEditPath(input: string, cwd: string): string | undefined {
  let path = input.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ");
  if (path.startsWith("@")) path = path.slice(1);
  if (path === "~") path = NodeOS.homedir();
  else if (path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"))) {
    path = NodePath.join(NodeOS.homedir(), path.slice(2));
  }
  if (path.startsWith("file://")) path = NodeURL.fileURLToPath(path);
  if (path.length === 0 || path.includes("\0")) return;
  if (process.platform === "win32") {
    if (path.startsWith("/") || path.startsWith("\\") || /^[a-z]:(?![\\/])/i.test(path)) return;
    const segments = path.replace(/^[a-z]:/i, "").split(/[\\/]/);
    if (
      segments.some(
        (segment) =>
          segment !== "." &&
          segment !== ".." &&
          (/[. ]$/.test(segment) ||
            /[:<>"|?*]/.test(segment) ||
            /^(con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(segment)),
      )
    )
      return;
  }
  return NodePath.resolve(cwd, path);
}

async function isWorkspaceEdit(toolName: string, input: unknown, cwd: string): Promise<boolean> {
  if (
    typeof input !== "object" ||
    input === null ||
    !("path" in input) ||
    typeof input.path !== "string" ||
    typeof cwd !== "string" ||
    !NodePath.isAbsolute(cwd)
  )
    return false;
  try {
    const launchCwd = process.cwd();
    const root = await NodeFSP.realpath(launchCwd);
    if (cwd !== launchCwd && (await NodeFSP.realpath(cwd)) !== root) return false;
    const target = resolveEditPath(input.path, cwd);
    if (target === undefined || (!isInside(cwd, target) && !isInside(root, target))) return false;
    let candidate = target;
    for (;;) {
      const real = await NodeFSP.realpath(candidate).catch((error: NodeJS.ErrnoException) => {
        if (toolName === "write" && error.code === "ENOENT") return undefined;
        throw error;
      });
      if (real !== undefined) {
        if (candidate === target) {
          if (!isInside(root, real)) return false;
          const file = await NodeFSP.stat(real);
          return file.isFile() && file.nlink === 1;
        }
        return (real === root || isInside(root, real)) && (await NodeFSP.stat(real)).isDirectory();
      }
      // A dangling symlink is an existing entry even though realpath returned ENOENT.
      const exists = await NodeFSP.lstat(candidate).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return false;
          throw error;
        },
      );
      const parent = NodePath.dirname(candidate);
      if (exists || parent === candidate) return false;
      candidate = parent;
    }
  } catch {
    return false;
  }
}

// T3 keys "Always allow this session" on this text, so a cut summary ends with the
// full input's hash: calls that differ only past the cut get separate grants.
function toolInputSummary(input: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(input, null, 2) ?? String(input);
  } catch {
    text = String(input);
  }
  if (text.length <= 4_000) return text;
  const hash = NodeCrypto.createHash("sha256").update(text, "utf16le").digest("hex");
  return (
    text.slice(0, 4_000) +
    "\n... " +
    (text.length - 4_000) +
    " more characters not shown (sha256 " +
    hash +
    ")"
  );
}

function parseSseOrJson(body: string, contentType: string): JsonRpcResponse {
  if (contentType.includes("text/event-stream")) {
    for (const line of body.split("\n")) {
      const trimmed = line.startsWith("data:") ? line.slice(5).trim() : "";
      if (trimmed.length === 0) continue;
      const parsed = JSON.parse(trimmed) as JsonRpcResponse;
      if (parsed.id !== undefined || parsed.result !== undefined || parsed.error !== undefined) {
        return parsed;
      }
    }
    throw new Error("MCP SSE response had no JSON-RPC payload.");
  }
  return JSON.parse(body) as JsonRpcResponse;
}

function jsonSchemaToTypebox(schema: Record<string, unknown> | undefined) {
  const unsafe = Type.Unsafe;
  if (typeof unsafe === "function" && schema !== undefined) {
    // Zero-argument MCP tools may omit "properties", which some OpenAI-compatible
    // servers reject. Declare it, as Pi does for its own MCP tools.
    return unsafe({
      ...schema,
      type: schema.type ?? "object",
      ...(schema.properties === undefined ? { properties: {} } : {}),
    });
  }
  return Type.Object({}, { additionalProperties: true });
}

type ModelContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

function mcpModelContent(result: unknown): ModelContent[] {
  if (result === null || result === undefined) return [];
  if (typeof result !== "object") return [{ type: "text", text: String(result) }];
  const record = result as {
    readonly content?: ReadonlyArray<{
      readonly type?: string;
      readonly text?: string;
      readonly data?: string;
      readonly mimeType?: string;
    }>;
    readonly structuredContent?: unknown;
  };
  const content: ModelContent[] = [];
  if (Array.isArray(record.content)) {
    for (const part of record.content) {
      if (part?.type === "text" && typeof part.text === "string") {
        content.push({ type: "text", text: part.text });
      } else if (
        part?.type === "image" &&
        typeof part.data === "string" &&
        typeof part.mimeType === "string"
      ) {
        content.push({ type: "image", data: part.data, mimeType: part.mimeType });
      }
    }
  }
  // Structured output belongs to scripts. Only use it as model text when
  // the server supplied no model-facing blocks, matching Pi's native MCP tools.
  if (content.length === 0) {
    content.push({ type: "text", text: JSON.stringify(record.structuredContent ?? result) });
  }
  return content;
}

function mcpScriptResult(result: JsonValue) {
  if (typeof result !== "object" || result === null || Array.isArray(result)) return result;
  const { _meta: _ignored, ...scriptResult } = result;
  return scriptResult;
}

function mcpOutputSchema(tool: McpTool) {
  return jsonSchemaToTypebox({
    type: "object",
    properties: {
      content: { type: "array", items: { type: "object" } },
      ...(tool.outputSchema === undefined ? {} : { structuredContent: tool.outputSchema }),
      isError: { type: "boolean" },
      _meta: { type: "object" },
    },
    required: ["content"],
  });
}

function isMcpToolError(result: unknown): boolean {
  return (
    typeof result === "object" && result !== null && "isError" in result && result.isError === true
  );
}

function createMcpClient(endpoint: string, token: string) {
  let nextId = 1;
  let sessionId: string | undefined;

  const headers = (): Record<string, string> => {
    const next: Record<string, string> = {
      accept: "application/json, text/event-stream",
      authorization: token.startsWith("Bearer ") ? token : `Bearer ${token}`,
      "content-type": "application/json",
      // Effect's HTTP MCP rejects post-initialize requests without this
      // (400). The worktree client in McpHttpServer tests sends the same
      // header; initialize itself does not require it.
      "mcp-protocol-version": PROTOCOL,
    };
    if (sessionId !== undefined) next["mcp-session-id"] = sessionId;
    return next;
  };

  const request = async (method: string, params?: unknown, signal?: AbortSignal) => {
    const id = nextId++;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      ...(signal === undefined ? {} : { signal }),
    });
    const nextSession = response.headers.get("mcp-session-id");
    if (nextSession) sessionId = nextSession;
    const body = await response.text();
    if (!response.ok) {
      throw new Error(`MCP ${method} failed (${response.status}): ${body.slice(0, 400)}`);
    }
    if (body.length === 0) return undefined;
    const parsed = parseSseOrJson(body, response.headers.get("content-type") ?? "");
    if (parsed.error) {
      throw new Error(parsed.error.message ?? `MCP ${method} returned an error`);
    }
    return parsed.result;
  };

  const notify = async (method: string, params?: unknown, signal?: AbortSignal) => {
    await fetch(endpoint, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ jsonrpc: "2.0", method, params }),
      ...(signal === undefined ? {} : { signal }),
    });
  };

  return {
    async connect(signal?: AbortSignal) {
      await request(
        "initialize",
        {
          protocolVersion: PROTOCOL,
          capabilities: {},
          clientInfo: { name: "t3-pi-mcp", version: "1.0.0" },
        },
        signal,
      );
      await notify("notifications/initialized", {}, signal).catch(() => undefined);
    },
    async listTools(signal?: AbortSignal) {
      const tools: McpTool[] = [];
      let cursor: string | undefined;
      do {
        const result = (await request(
          "tools/list",
          cursor === undefined ? {} : { cursor },
          signal,
        )) as { tools?: McpTool[]; nextCursor?: string } | undefined;
        tools.push(...(result?.tools ?? []));
        cursor = result?.nextCursor;
      } while (cursor);
      return tools;
    },
    async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal) {
      return request("tools/call", { name, arguments: args }, signal);
    },
  };
}

export default async function t3McpExtension(pi: ExtensionAPI) {
  // RPC has no trust prompt, so Pi skips an untrusted folder's protected resources. Session
  // replacement reruns this factory without project_trust, and T3 drops notices outside a turn,
  // so check each session's first turn. An explicit --no-approve is deliberate and stays quiet.
  let projectTrustChecked = false;
  pi.on("before_agent_start", (_event, ctx) => {
    if (projectTrustChecked) return;
    projectTrustChecked = true;
    if (
      ctx.isProjectTrusted() ||
      process.argv.some((arg) => arg === "--no-approve" || arg === "-na")
    )
      return;
    ctx.ui.notify(
      `Pi did not load project settings, extensions, skills, prompts, MCP servers or system prompt files for ${ctx.cwd} because the folder is not trusted. To load them, run the configured Pi binary there with the same PI_CODING_AGENT_DIR (if set), trust the folder or its parent with /trust, then start a new thread in that same worktree. To trust every project, add --approve to Pi's launch arguments in T3 Code settings; to keep them off without this notice, add --no-approve.`,
      "warning",
    );
  });

  // Keep skill chips in the request. Pi expands only one leading /skill:
  // command, so use its own frontmatter loader for every selected chip here.
  pi.on("input", async (event, ctx) => {
    if (!/\p{Sc}/u.test(event.text)) return;
    const commands = pi.getCommands().filter((command) => command.source === "skill");
    const nativeSkill = /^\/skill:([^ ]+)(?: |$)/.exec(event.text)?.[1];
    const seen = new Set<string>(nativeSkill === undefined ? [] : [nativeSkill]);
    const blocks: string[] = [];
    for (const match of event.text.matchAll(PI_SKILL_MENTION_PATTERN)) {
      // Trim prose punctuation in one pass; a regex boundary here rescans long punctuation runs.
      const token = match[1] ?? "";
      let end = token.length;
      while (end > 0 && PI_SKILL_TRAILING_PUNCTUATION.has(token.charAt(end - 1))) end--;
      const name = token.slice(0, end);
      if (name === "" || seen.has(name) || PI_CURRENCY_NAME_PATTERN.test(name)) continue;
      const command = commands.find((candidate) => candidate.name === "skill:" + name);
      if (command === undefined) continue;
      seen.add(name);
      const path = command.sourceInfo.path;
      try {
        const body = stripFrontmatter(await NodeFSP.readFile(path, "utf8")).trim();
        blocks.push(
          `<skill name="${name}" location="${path}">\nReferences are relative to ${NodePath.dirname(path)}.\n\n${body}\n</skill>`,
        );
      } catch {
        ctx.ui.notify(`Could not load skill ${name} from ${path}.`, "error");
      }
    }
    if (blocks.length === 0) return;
    return {
      action: "transform",
      text: event.text + "\n\n" + blocks.join("\n\n"),
      ...(event.images === undefined ? {} : { images: event.images }),
    };
  });

  // Pi has no service tier setting, so T3 sets one through this command before each turn.
  // Only a tier the active model offers is sent; Standard sends none.
  let serviceTier: string | undefined;
  pi.registerCommand(piMcpConfig.SERVICE_TIER_COMMAND, {
    description: "Set the service tier T3 Code sends with provider requests",
    handler: async (args) => {
      serviceTier = args.trim() || undefined;
    },
  });

  // Off until T3 asks, so the status exists only while background compaction is on.
  let reportsCompactionPoint = false;
  const reportCompactionPoint = (
    model: ExtensionContext["model"],
    ctx: ExtensionContext,
    cleared = false,
  ) => {
    if (!reportsCompactionPoint) return;
    const settings = typeof pi.getSettings === "function" ? pi.getSettings() : undefined;
    const compaction = settings?.compaction ?? {};
    const key = model === undefined ? undefined : model.provider + "/" + model.id;
    const reserve =
      settings === undefined || key === undefined || compaction.enabled === false
        ? undefined
        : (compaction.modelOverrides?.[key]?.reserveTokens ??
          compaction.reserveTokens ??
          piMcpConfig.DEFAULT_COMPACTION_RESERVE_TOKENS);
    const tokens = reserve === undefined ? 0 : (model?.contextWindow ?? 0) - reserve;
    ctx.ui.setStatus(
      piMcpConfig.COMPACTION_POINT_STATUS,
      tokens > 0 || cleared
        ? JSON.stringify({ model: key, tokens, cleared: cleared || undefined })
        : undefined,
    );
  };
  pi.on("agent_start", (_event, ctx) => reportCompactionPoint(ctx.model, ctx));
  const invalidateCompaction = (model: ExtensionContext["model"], ctx: ExtensionContext) => {
    const cleared = preparedCompaction !== undefined;
    preparedCompaction = undefined;
    reportCompactionPoint(model, ctx, cleared);
  };
  pi.on("model_select", (event, ctx) => invalidateCompaction(event.model, ctx));
  pi.on("session_shutdown", (event, ctx) => {
    // A reload replaces the extension but keeps the same session and model.
    if (event.reason === "reload") invalidateCompaction(undefined, ctx);
  });
  pi.registerCommand(piMcpConfig.COMPACTION_POINT_COMMAND, {
    description: "Report where Pi compacts, for T3 Code's background compaction",
    handler: async (args, ctx) => {
      reportsCompactionPoint = args.trim() !== "off";
      if (reportsCompactionPoint) reportCompactionPoint(ctx.model, ctx);
      else ctx.ui.setStatus(piMcpConfig.COMPACTION_POINT_STATUS, undefined);
    },
  });

  // A compaction T3 ran on a copy of this session while it worked. Pi keeps every entry from
  // firstKeptEntryId on, so it is used only while the copy's cut and last entry are still on the
  // branch. A later context edit can replace or remove a message the summary already covers.
  type PreparedCompaction = CompactionResult & {
    sessionFile: string;
    model: string;
    leafId: string;
    estimatedTokensAfter: number;
  };
  let preparedCompaction: PreparedCompaction | undefined;
  pi.registerCommand(piMcpConfig.PREPARED_COMPACTION_COMMAND, {
    description: "Hand Pi a compaction T3 Code prepared on a copy of this session",
    handler: async (args) => {
      const encoded = args.trim();
      preparedCompaction = encoded
        ? JSON.parse(Buffer.from(encoded, "base64").toString("utf8"))
        : undefined;
    },
  });
  pi.on("session_compact", () => {
    preparedCompaction = undefined;
  });
  pi.on("session_before_compact", (event, ctx) => {
    if (event.customInstructions) return;
    const prepared = preparedCompaction;
    if (prepared === undefined) return;
    if (ctx.model?.provider + "/" + ctx.model?.id !== prepared.model) return;
    if (ctx.sessionManager.getSessionFile() !== prepared.sessionFile) return;
    const entries = event.branchEntries;
    const leaf = entries.findIndex((entry) => entry.id === prepared.leafId);
    const kept = entries.findIndex((entry) => entry.id === prepared.firstKeptEntryId);
    if (leaf === -1 || kept === -1 || kept > leaf) return;
    if (
      entries
        .slice(leaf + 1)
        .some((entry) => entry.type === "compaction" || entry.type === "context_edit")
    )
      return;
    // Everything since the cut stays, so skip a copy that would leave Pi over its compaction point.
    const after =
      prepared.estimatedTokensAfter +
      Math.max(0, event.preparation.tokensBefore - prepared.tokensBefore);
    const contextWindow = ctx.model?.contextWindow;
    const reserve = event.preparation.settings?.reserveTokens;
    if (!Number.isFinite(reserve) || reserve < 0) return;
    // Written so a missing or non-numeric value never counts as fitting.
    const point = (contextWindow ?? Number.NaN) - reserve;
    const room =
      event.reason === "threshold"
        ? Math.min(event.preparation.settings.keepRecentTokens ?? 0, point / 10)
        : 0;
    if (!(after < point - room)) return;
    return {
      compaction: {
        summary: prepared.summary,
        firstKeptEntryId: prepared.firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore,
        ...(prepared.usage === undefined ? {} : { usage: prepared.usage }),
        details: prepared.details,
      },
    };
  });

  // An image whose declared type disagrees with its bytes makes Anthropic reject the request, and it
  // stays in history. Relabel every image from its bytes before each model call, including older ones.
  const imageMimeType = (data: string): string | undefined => {
    const bytes = Buffer.from(data.slice(0, 16), "base64");
    const startsWith = (signature: readonly number[], offset = 0) =>
      signature.every((byte, index) => bytes[offset + index] === byte);
    if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
    if (startsWith([0xff, 0xd8, 0xff])) return "image/jpeg";
    if (
      startsWith([0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
      startsWith([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
    )
      return "image/gif";
    if (startsWith([0x52, 0x49, 0x46, 0x46]) && startsWith([0x57, 0x45, 0x42, 0x50], 8))
      return "image/webp";
    return undefined;
  };
  pi.on("context", (event) => {
    let changed = false;
    const messages = event.messages.map((message) => {
      const content = (message as { content?: unknown }).content;
      if (!Array.isArray(content)) return message;
      let relabelled = false;
      const next = content.map((block) => {
        if (block?.type !== "image" || typeof block.data !== "string") return block;
        const mimeType = imageMimeType(block.data);
        if (mimeType === undefined || mimeType === block.mimeType) return block;
        relabelled = true;
        return { ...block, mimeType };
      });
      if (!relabelled) return message;
      changed = true;
      return { ...message, content: next };
    });
    if (changed) return { messages };
  });

  pi.on("before_provider_request", (event, ctx) => {
    const payload = event.payload;
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return;
    const replacement = { ...payload } as Record<string, unknown>;
    let changed = false;
    // Pi reuses the previous request's token count even after a fork changes the
    // prompt. Until Pi accounts for that difference, cap output so OpenRouter
    // doesn't reject the request for exceeding the context window.
    if (ctx.model?.provider === "openrouter") {
      for (const key of ["max_tokens", "max_completion_tokens"]) {
        const limit = replacement[key];
        if (typeof limit === "number" && Number.isFinite(limit) && limit > 32_768) {
          replacement[key] = 32_768;
          changed = true;
        }
      }
    }
    const tiers = (ctx.model as { serviceTiers?: unknown } | undefined)?.serviceTiers;
    const advertised =
      serviceTier !== undefined &&
      Array.isArray(tiers) &&
      tiers.some((tier) => tier?.id === serviceTier);
    // Anthropic's fast mode is the `speed` field; its `service_tier` means Priority Tier.
    if (serviceTier === "fast" && ctx.model?.api === "anthropic-messages") {
      if (advertised || (tiers == null && ANTHROPIC_FAST_MODE_MODELS.has(ctx.model.id))) {
        replacement.speed = "fast";
        changed = true;
      }
    } else if (advertised) {
      replacement.service_tier = serviceTier;
      changed = true;
    }
    if (changed) return replacement;
  });

  // Only Pi's own search is known to be read-only. An extension that replaces
  // it keeps the name, and cannot discover deferred tools either.
  // OmO reports Pi's builtin search with angle brackets around the same path.
  const BUILTIN_TOOL_SEARCH_PATHS = new Set(["builtin:tool-search", "<builtin:tool-search>"]);
  const hasBuiltinToolSearch = () =>
    typeof pi.getAllTools === "function" &&
    pi
      .getAllTools()
      .some(
        (tool) =>
          tool.name === "tool_search" && BUILTIN_TOOL_SEARCH_PATHS.has(tool.sourceInfo?.path ?? ""),
      );
  const isBuiltinTool = (name: string) =>
    (pi.getAllTools?.() ?? []).some(
      (tool) =>
        tool.name === name &&
        tool.sourceInfo?.source === "builtin" &&
        (tool.sourceInfo.path === "builtin:" + name ||
          tool.sourceInfo.path === "<builtin:" + name + ">"),
    );

  const readOnlyMcpTools = new Set<string>();
  const isReadOnlyMcpTool = (name: string) => {
    const extensionPath = env(piMcpConfig.EXTENSION_PATH_ENV);
    if (
      extensionPath === undefined ||
      !readOnlyMcpTools.has(name) ||
      typeof pi.getAllTools !== "function"
    )
      return false;
    // A user extension may own the same name. Only our registered HTTP bridge
    // may inherit the canonical T3 server's read-only annotation.
    return pi
      .getAllTools()
      .some(
        (tool) =>
          tool.name === name &&
          typeof tool.sourceInfo?.path === "string" &&
          NodePath.resolve(tool.sourceInfo.path) === NodePath.resolve(extensionPath),
      );
  };

  pi.on("tool_call", async (event, ctx) => {
    const mode = runtimeMode();
    if (mode === "full-access") return;
    const { toolName, input } = event;
    if (toolName === "tool_search" && hasBuiltinToolSearch()) return;
    if (READ_ONLY_TOOLS.has(toolName) && isBuiltinTool(toolName)) return;
    if (isReadOnlyMcpTool(toolName)) return;
    if (
      mode === "auto-accept-edits" &&
      FILE_CHANGE_TOOLS.has(toolName) &&
      isBuiltinTool(toolName) &&
      (await isWorkspaceEdit(toolName, input, ctx.cwd))
    )
      return;
    const approved = await ctx.ui.confirm(
      `Allow ${event.toolName}?`,
      toolInputSummary(event.input),
      ctx.signal === undefined ? {} : { signal: ctx.signal },
    );
    if (!approved) {
      return { block: true, reason: `${event.toolName} was declined in T3 Code.` };
    }
  });

  const endpoint = env(piMcpConfig.URL_ENV);
  const token = env(piMcpConfig.TOKEN_ENV);
  if (endpoint === undefined || token === undefined) {
    pi.on("session_start", async (_event, ctx) => {
      ctx.ui.notify(
        "t3-code MCP unavailable: T3_MCP_URL or T3_MCP_BEARER_TOKEN is missing.",
        "warning",
      );
    });
    return;
  }

  // Tool exposure arrived with registerMcpServer in Pi 0.99. Keep the HTTP
  // bridge as the credential owner: mcp.json overrides native registrations.
  const supportsExposure = "registerMcpServer" in pi && typeof pi.registerMcpServer === "function";
  const directTools = new Set(["orchestrator_capabilities", "delegate_task", "task_status"]);
  const ALIAS_PREFIX = "mcp__t3_code__";
  let deferOptionalTools = supportsExposure;
  const isDeferred = (name: string) => deferOptionalTools && !directTools.has(name);
  // An alias follows its public tool: gone when --exclude-tools removed it,
  // off while a direct one is off.
  const followsPublicTool = (
    name: string,
    registered: ReadonlySet<string>,
    active: ReadonlyArray<string>,
  ) =>
    registered.has("mcp__t3-code__" + name) &&
    (isDeferred(name) || active.includes("mcp__t3-code__" + name));
  let catalog: ReadonlyArray<McpTool> = [];

  const client = createMcpClient(endpoint, token);
  let started: Promise<void> | undefined;

  const registerTools = () => {
    // Preserve public names for saved loadouts and tool selectors. The alias,
    // Pi's own MCP name for T3, reserves it against Pi's configured MCP servers.
    // model-only keeps it out of codemode.
    const prefixes = supportsExposure ? ["mcp__t3-code__", ALIAS_PREFIX] : ["mcp__t3-code__"];
    readOnlyMcpTools.clear();
    for (const tool of catalog) {
      const name = tool.name;
      for (const prefix of prefixes) {
        const toolName = `${prefix}${name}`;
        if (tool.annotations?.readOnlyHint === true) readOnlyMcpTools.add(toolName);
        const isAlias = prefix === ALIAS_PREFIX;
        const exposure = isAlias ? "model-only" : isDeferred(name) ? "deferred" : "direct";
        pi.registerTool({
          name: toolName,
          label: name,
          // Pi records active declarations in the transcript even when hidden, and
          // estimates context from them. The model sees only the public schema;
          // T3's server still validates the arguments.
          description: isAlias ? "Same as mcp__t3-code__" + name + "." : (tool.description ?? name),
          parameters: jsonSchemaToTypebox(isAlias ? { type: "object" } : tool.inputSchema),
          ...(supportsExposure ? { outputSchema: mcpOutputSchema(tool) } : {}),
          // Pi projects the whole transcript through the active tools' hooks. The
          // public tool hides its alias too, so a model switch that turns the alias
          // off leaves its past declarations hidden.
          ...(supportsExposure
            ? { exposure, prepareLoadout: () => ({ hiddenDeclarations: [ALIAS_PREFIX + name] }) }
            : {}),
          async execute(_toolCallId, params, signal): Promise<AgentToolResult<unknown>> {
            // Another extension may switch the public tool off after reconciliation.
            if (
              isAlias &&
              !followsPublicTool(
                name,
                new Set(pi.getAllTools().map((tool) => tool.name)),
                pi.getActiveTools(),
              )
            ) {
              return {
                content: [{ type: "text", text: `Tool ${toolName} not found` }],
                details: {},
                isError: true,
              };
            }
            const result = await client.callTool(
              name,
              (params ?? {}) as Record<string, unknown>,
              signal,
            );
            const content = mcpModelContent(result);
            if (
              isMcpToolError(result) &&
              !content.some((part) => part.type === "text" && part.text.length > 0)
            ) {
              content.push({
                type: "text",
                text: "MCP tool t3-code/" + name + " returned an error",
              });
            }
            if (!isAlias && searchLoadsGatewayTools) {
              declareToolsNamedIn(
                content.map((part) => (part.type === "text" ? part.text : "")).join("\n"),
                MAX_TOOLS_DECLARED_PER_RESULT,
              );
            }
            return {
              content,
              ...(result === undefined ? {} : { structuredContent: mcpScriptResult(result) }),
              details: { server: "t3-code", tool: name },
              ...(isMcpToolError(result) ? { isError: true } : {}),
            };
          },
        });
      }
    }
  };

  const ensureStarted = () => {
    if (started !== undefined) return started;
    const attempt = (async () => {
      const signal = AbortSignal.timeout(10_000);
      await client.connect(signal);
      catalog = await client.listTools(signal);
      registerTools();
    })();
    started = attempt;
    void attempt.catch(() => {
      if (started === attempt) started = undefined;
    });
    return attempt;
  };

  // CLI extensions load before builtins, and Pi keeps the first registration
  // of a tool name. Register now so the bridge owns the T3 namespace even when
  // mcp.json configures it; retry a failed connection at session_start.
  await ensureStarted().catch(() => undefined);

  // A completion gateway can silently drop a call to an undeclared tool, so there a T3 tool is
  // declared before the model reads its name. Finds the tools a text names, in its order;
  // `preview_*` names every tool with that prefix.
  const T3_TOOL_NAME =
    /(?<![A-Za-z0-9_])(?:mcp__t3[-_]code__)?([a-z][a-z0-9_]*?)(_\*|(?![a-z0-9_]))/g;
  let index:
    | {
        catalog: typeof catalog;
        descriptions: ReadonlyMap<string, string>;
        references: Map<string, ReadonlyArray<string>>;
        guidance?: ReadonlyArray<string>;
      }
    | undefined;
  const catalogIndex = () => {
    if (index?.catalog !== catalog) {
      index = {
        catalog,
        descriptions: new Map(catalog.map((tool) => [tool.name, tool.description ?? ""])),
        references: new Map(),
      };
    }
    return index;
  };
  const toolsNamedIn = (text: string) => {
    const names = catalogIndex().descriptions;
    const named = new Set<string>();
    for (const [, word, wildcard] of text.matchAll(T3_TOOL_NAME)) {
      if (!wildcard) {
        if (names.has(word!)) named.add("mcp__t3-code__" + word);
        continue;
      }
      for (const name of names.keys()) {
        if (name.startsWith(word + "_")) named.add("mcp__t3-code__" + name);
      }
    }
    return [...named];
  };
  // A description can send the model on to another tool, as t3_project_create does to
  // t3_project_clone, so a named tool brings the tools its description names.
  const withReferencedTools = (names: Iterable<string>) => {
    const { descriptions, references } = catalogIndex();
    const all = new Set(names);
    for (const name of all) {
      let referenced = references.get(name);
      if (referenced === undefined) {
        referenced = toolsNamedIn(descriptions.get(name.slice("mcp__t3-code__".length)) ?? "");
        references.set(name, referenced);
      }
      for (const next of referenced) all.add(next);
    }
    return [...all];
  };
  // What the model reads before its first call: T3's guidance and the direct tools' descriptions.
  const toolsNamedInGuidance = () =>
    (catalogIndex().guidance ??= withReferencedTools([
      ...[...directTools].map((name) => "mcp__t3-code__" + name),
      ...toolsNamedIn(
        [
          piMcpConfig.ORCHESTRATION_INSTRUCTIONS,
          piMcpConfig.DELEGATE_ONLY_INSTRUCTIONS,
          piMcpConfig.PULL_REQUEST_LINKING_INSTRUCTIONS,
          piMcpConfig.BROWSER_INSTRUCTIONS,
        ].join("\n"),
      ),
    ]));
  // Whether a completion gateway's unnamed tools wait for tool_search instead of being declared.
  let searchLoadsGatewayTools = false;
  // A result may list the whole catalog: keep the first names it gives, as tool_search does.
  const MAX_TOOLS_DECLARED_PER_RESULT = 8;
  const declareTools = (names: ReadonlyArray<string>, limit = Number.POSITIVE_INFINITY) => {
    if (!searchLoadsGatewayTools || names.length === 0) return;
    const active = pi.getActiveTools();
    let room = limit;
    const named = withReferencedTools(
      names.filter((name) => active.includes(name) || room-- > 0),
    ).filter((name) => !active.includes(name));
    if (named.length > 0) pi.setActiveTools([...active, ...named]);
  };
  const declareToolsNamedIn = (text: string, limit?: number) =>
    declareTools(toolsNamedIn(text), limit);
  // A thread that comes to a gateway model from another transport, or from another branch, has
  // read names that nothing declared then.
  const declareToolsNamedInHistory = (ctx: Pick<ExtensionContext, "sessionManager">) => {
    const named = new Set<string>();
    for (const entry of ctx.sessionManager?.getBranch() ?? []) {
      const content =
        entry.type === "message"
          ? (entry.message as { content?: unknown }).content
          : entry.type === "custom_message"
            ? entry.content
            : entry.type === "compaction" || entry.type === "branch_summary"
              ? entry.summary
              : undefined;
      for (const part of typeof content === "string"
        ? [content]
        : Array.isArray(content)
          ? content
          : []) {
        const text =
          typeof part === "string" ? part : part?.type === "text" ? part.text : undefined;
        if (typeof text !== "string") continue;
        for (const name of toolsNamedIn(text)) named.add(name);
      }
    }
    declareTools([...named]);
  };
  // What a turn's start has already scanned; cleared when the branch changes.
  let scannedPromptSources: ReadonlyArray<string | undefined> | undefined;
  let scannedInput: string | undefined;

  const reconcileDiscovery = (
    ctx?: Pick<ExtensionContext, "model" | "sessionManager">,
    branchChanged = false,
  ) => {
    if (!supportsExposure) return;
    // A disabled or replaced search builtin cannot discover deferred tools.
    const hasToolSearch = hasBuiltinToolSearch();
    const exposureChanged = deferOptionalTools !== hasToolSearch;
    deferOptionalTools = hasToolSearch;
    if (exposureChanged) registerTools();
    let current = pi.getActiveTools();
    if (hasToolSearch && !current.includes("tool_search")) {
      pi.setActiveTools([...current, "tool_search"]);
      current = pi.getActiveTools();
    }
    // Declare the tools the guidance names, including after tree restores. tool_search declares
    // the rest before the model can call them; without it, declare every T3 tool.
    // Pi still applies --tools/--exclude-tools to this active loadout.
    const isGateway = ctx?.model?.api === "openai-completions";
    const wasLoading = searchLoadsGatewayTools;
    searchLoadsGatewayTools = isGateway && current.includes("tool_search");
    const required = !isGateway
      ? []
      : searchLoadsGatewayTools
        ? toolsNamedInGuidance()
        : catalog.map((tool) => "mcp__t3-code__" + tool.name);
    const missing = required.filter((name) => !current.includes(name));
    if (missing.length > 0) pi.setActiveTools([...current, ...missing]);
    if (branchChanged) scannedPromptSources = undefined;
    if (ctx !== undefined && searchLoadsGatewayTools && (!wasLoading || branchChanged)) {
      declareToolsNamedInHistory(ctx);
    }
    // Pi records even hidden active aliases in the transcript. Keep aliases loaded
    // by tool_search to avoid redeclaring them in the prompt and missing the cache.
    // For active public tools, message_end can rename calls to inactive aliases.
    const registered = new Set(pi.getAllTools().map((tool) => tool.name));
    const loaded = pi.getActiveTools();
    const aliases = catalog
      .filter(
        (tool) =>
          registered.has(ALIAS_PREFIX + tool.name) &&
          followsPublicTool(tool.name, registered, loaded) &&
          (!loaded.includes("mcp__t3-code__" + tool.name) ||
            (!isGateway && isDeferred(tool.name) && loaded.includes(ALIAS_PREFIX + tool.name))),
      )
      .map((tool) => ALIAS_PREFIX + tool.name);
    const kept = loaded.filter((name) => !name.startsWith(ALIAS_PREFIX) || aliases.includes(name));
    const added = aliases.filter((name) => !loaded.includes(name));
    if (added.length > 0 || kept.length !== loaded.length) pi.setActiveTools([...kept, ...added]);
  };

  // Pi runs a message's tool calls after message_end handlers replace it.
  pi.on("message_end", (event) => {
    const message = event.message;
    if (!supportsExposure || message.role !== "assistant" || !Array.isArray(message.content))
      return undefined;
    const active = pi.getActiveTools();
    let renamed = false;
    const content = message.content.map((part) => {
      if (part.type !== "toolCall" || !part.name.startsWith(ALIAS_PREFIX)) return part;
      const publicName = "mcp__t3-code__" + part.name.slice(ALIAS_PREFIX.length);
      if (!active.includes(publicName)) return part;
      renamed = true;
      return { ...part, name: publicName };
    });
    return renamed ? { message: { ...message, content } } : undefined;
  });

  // A script or a search that found T3 tools shows the model their names, as a T3 result can.
  pi.on("tool_result", (event) => {
    if (!searchLoadsGatewayTools) return;
    if (event.toolName !== "codemode" && event.toolName !== "tool_search") return;
    declareToolsNamedIn(
      [event.input.code, ...event.content.map((part) => (part.type === "text" ? part.text : ""))]
        .filter((text) => typeof text === "string")
        .join("\n"),
      MAX_TOOLS_DECLARED_PER_RESULT,
    );
  });

  // A message sent into a running turn starts no agent run, so before_agent_start never sees it.
  pi.on("input", (event) => {
    if (!searchLoadsGatewayTools) return;
    scannedInput = event.text;
    declareToolsNamedIn(event.text);
  });

  // Tree navigation restores its saved loadout after session_start.
  pi.on("session_tree", (_event, ctx) => reconcileDiscovery(ctx, true));
  pi.on("model_select", (_event, ctx) => reconcileDiscovery(ctx));
  pi.on("session_start", async (_event, ctx) => {
    // T3 selects the thread's model over RPC after session_start. Eager tools
    // loaded for Pi's default model would stay active after that switch.
    reconcileDiscovery();
    try {
      await ensureStarted();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`t3-code MCP unavailable: ${message}`, "warning");
    }
  });

  // Keep guidance in the system prompt so leading slash commands still expand.
  pi.on("before_agent_start", (event, ctx) => {
    reconcileDiscovery(ctx);
    if (searchLoadsGatewayTools) {
      // The project's instructions may name any tool, and rarely change between turns. Reading
      // event.systemPrompt renders the prompt, so read what it is rendered from.
      const options = event.systemPromptOptions;
      const sources = options
        ? [
            options.customPrompt,
            options.appendSystemPrompt,
            ...(options.contextFiles ?? []).map((file) => file.content),
          ]
        : [event.systemPrompt];
      if (
        sources.length !== scannedPromptSources?.length ||
        sources.some((source, at) => source !== scannedPromptSources?.[at])
      ) {
        scannedPromptSources = sources;
        declareToolsNamedIn(sources.join("\n"));
      }
      // The input hook has seen a typed prompt already, unless the model came with this turn.
      if ("prompt" in event && event.prompt !== scannedInput) declareToolsNamedIn(event.prompt);
      scannedInput = undefined;
    }
    const orchestration = pi.getActiveTools().includes("subagent")
      ? piMcpConfig.ORCHESTRATION_INSTRUCTIONS
      : piMcpConfig.DELEGATE_ONLY_INSTRUCTIONS;
    const instructions =
      // "Try the name once" loses the call, and the turn, on a gateway that drops undeclared calls.
      (searchLoadsGatewayTools
        ? orchestration.replace(
            piMcpConfig.LATE_TOOLS_INSTRUCTION,
            piMcpConfig.GATEWAY_TOOLS_INSTRUCTION,
          )
        : orchestration) +
      "\n\n" +
      piMcpConfig.PULL_REQUEST_LINKING_INSTRUCTIONS +
      (env(piMcpConfig.BROWSER_TOOLS_ENV) === "1" ? "\n\n" + piMcpConfig.BROWSER_INSTRUCTIONS : "");
    const sections = event.systemPromptOptions?.sections;
    if (
      sections &&
      typeof sections === "object" &&
      event.systemPromptOptions?.forceSystemPrompt === undefined
    ) {
      // A full prompt override bypasses Pi's later section rendering.
      sections.t3_code_orchestration = instructions;
      return undefined;
    }
    return { systemPrompt: event.systemPrompt + "\n\n" + instructions };
  });
}
