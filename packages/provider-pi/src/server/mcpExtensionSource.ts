// No T3 imports inside the string; resolve Pi and typebox from the user's Pi install.
import { T3_CODE_ORCHESTRATION_INSTRUCTIONS } from "@t3tools/provider-core/server/orchestrationInstructions";
import {
  COMPUTER_USE_INSTRUCTIONS,
  PULL_REQUEST_LINKING_INSTRUCTIONS,
} from "@t3tools/provider-core/server/runtimeInstructions";
import { browserTabsInstructions } from "@t3tools/provider-core/server/mcpSession";

export const PI_T3_MCP_EXTENSION_FILENAME = "pi-t3-mcp-extension.ts";

export const T3_MCP_URL_ENV = "T3_MCP_URL";
export const T3_MCP_BEARER_ENV = "T3_MCP_BEARER_TOKEN";
export const T3_PI_RUNTIME_MODE_ENV = "T3_PI_RUNTIME_MODE";
export const T3_PI_MCP_EXTENSION_PATH_ENV = "T3_PI_MCP_EXTENSION_PATH";
export const PI_T3_SERVICE_TIER_COMMAND = "t3-service-tier";
/** The managed Cua Driver's stdio MCP command, as JSON `{ command, args, env }`. */
export const T3_CUA_MCP_ENV = "T3_CUA_MCP";
/** Browser tabs' stdio MCP command, as JSON `{ command, args, env, browserName }`. */
export const T3_BROWSER_TABS_MCP_ENV = "T3_BROWSER_TABS_MCP";

// These tools trigger file-change approvals, bypassed by Auto-accept edits.
export const PI_FILE_CHANGE_TOOLS = ["edit", "write"] as const;

export const PI_T3_MCP_EXTENSION_SOURCE = `\
import { stripFrontmatter, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import type { ChildProcess } from "node:child_process";
import { Type } from "typebox";

const URL_ENV = ${JSON.stringify(T3_MCP_URL_ENV)};
const TOKEN_ENV = ${JSON.stringify(T3_MCP_BEARER_ENV)};
const RUNTIME_MODE_ENV = ${JSON.stringify(T3_PI_RUNTIME_MODE_ENV)};
const EXTENSION_PATH_ENV = ${JSON.stringify(T3_PI_MCP_EXTENSION_PATH_ENV)};
const CUA_ENV = ${JSON.stringify(T3_CUA_MCP_ENV)};
const BROWSER_TABS_ENV = ${JSON.stringify(T3_BROWSER_TABS_MCP_ENV)};
const ORCHESTRATION_INSTRUCTIONS = ${JSON.stringify(T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim())};
const PULL_REQUEST_LINKING_INSTRUCTIONS = ${JSON.stringify(PULL_REQUEST_LINKING_INSTRUCTIONS)};
const SERVICE_TIER_COMMAND = ${JSON.stringify(PI_T3_SERVICE_TIER_COMMAND)};
const COMPUTER_USE_INSTRUCTIONS = ${JSON.stringify(COMPUTER_USE_INSTRUCTIONS)};
const BROWSER_TABS_INSTRUCTIONS = (browserName: string) =>
  ${JSON.stringify(browserTabsInstructions("BROWSER_NAME"))}.replace("BROWSER_NAME", browserName);
const PROTOCOL = "2025-06-18";
const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);
const FILE_CHANGE_TOOLS = new Set(${JSON.stringify(PI_FILE_CHANGE_TOOLS)});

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
  const value = env(RUNTIME_MODE_ENV);
  return value === "approval-required" ||
    value === "auto-accept-edits" ||
    value === "auto" ||
    value === "full-access"
    ? value
    : "full-access";
}

function isInside(root: string, target: string): boolean {
  return target.startsWith(root.endsWith(NodePath.sep) ? root : root + NodePath.sep) &&
    target !== root;
}

// Pi's built-in edit/write normalize these forms before resolving against cwd.
// Leave Windows shell aliases, device paths, and ambiguous names for confirmation.
function resolveEditPath(input: string, cwd: string): string | undefined {
  let path = input.replace(/[\\u00A0\\u2000-\\u200A\\u202F\\u205F\\u3000]/g, " ");
  if (path.startsWith("@")) path = path.slice(1);
  if (path === "~") path = NodeOS.homedir();
  else if (path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\\\"))) {
    path = NodePath.join(NodeOS.homedir(), path.slice(2));
  }
  if (path.startsWith("file://")) path = NodeURL.fileURLToPath(path);
  if (path.length === 0 || path.includes("\\0")) return;
  if (process.platform === "win32") {
    if (path.startsWith("/") || path.startsWith("\\\\") || /^[a-z]:(?![\\\\/])/i.test(path)) return;
    const segments = path.replace(/^[a-z]:/i, "").split(/[\\\\/]/);
    if (segments.some((segment) => segment !== "." && segment !== ".." &&
      (/[. ]$/.test(segment) || /[:<>"|?*]/.test(segment) ||
        /^(con|conin\\$|conout\\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\\.|$)/i.test(segment)))) return;
  }
  return NodePath.resolve(cwd, path);
}

async function isWorkspaceEdit(toolName: string, input: unknown, cwd: string): Promise<boolean> {
  if (typeof input !== "object" || input === null || !("path" in input) ||
    typeof input.path !== "string" || typeof cwd !== "string" || !NodePath.isAbsolute(cwd)) return false;
  try {
    const launchCwd = process.cwd();
    const root = await NodeFSP.realpath(launchCwd);
    if (cwd !== launchCwd && await NodeFSP.realpath(cwd) !== root) return false;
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
      const exists = await NodeFSP.lstat(candidate).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      });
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
  return text.slice(0, 4_000) + "\\n... " + (text.length - 4_000) +
    " more characters not shown (sha256 " + hash + ")";
}

function parseSseOrJson(body: string, contentType: string): JsonRpcResponse {
  if (contentType.includes("text/event-stream")) {
    for (const line of body.split("\\n")) {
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
  const unsafe = (Type as { Unsafe?: (value: unknown) => unknown }).Unsafe;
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
      } else if (part?.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string") {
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

function mcpScriptResult(result: JsonValue | undefined) {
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
    typeof result === "object" &&
    result !== null &&
    "isError" in result &&
    result.isError === true
  );
}

function createMcpClient(endpoint: string, token: string) {
  let nextId = 1;
  let sessionId: string | undefined;

  const headers = (): Record<string, string> => {
    const next: Record<string, string> = {
      accept: "application/json, text/event-stream",
      authorization: token.startsWith("Bearer ") ? token : \`Bearer \${token}\`,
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
      signal,
    });
    const nextSession = response.headers.get("mcp-session-id");
    if (nextSession) sessionId = nextSession;
    const body = await response.text();
    if (!response.ok) {
      throw new Error(\`MCP \${method} failed (\${response.status}): \${body.slice(0, 400)}\`);
    }
    if (body.length === 0) return undefined;
    const parsed = parseSseOrJson(body, response.headers.get("content-type") ?? "");
    if (parsed.error) {
      throw new Error(parsed.error.message ?? \`MCP \${method} returned an error\`);
    }
    return parsed.result;
  };

  const notify = async (method: string, params?: unknown, signal?: AbortSignal) => {
    await fetch(endpoint, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ jsonrpc: "2.0", method, params }),
      signal,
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

/** A newline-delimited JSON-RPC client for a stdio MCP server, started on first use. */
function createStdioMcpClient(spec: { command: string; args: string[]; env: Record<string, string> }) {
  let nextId = 1;
  let child: ChildProcess | undefined;
  // Calls that find the driver stopped share one start and handshake.
  let ready: Promise<void> | undefined;
  const waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

  const failAll = (error: Error) => {
    for (const pending of waiting.values()) pending.reject(error);
    waiting.clear();
  };
  const start = async () => {
    // Loaded on first use, so sessions without computer use never touch it.
    const { spawn } = await import("node:child_process");
    const current = spawn(spec.command, spec.args, {
      env: { ...process.env, ...spec.env },
      stdio: ["pipe", "pipe", "ignore"],
    });
    child = current;
    let buffer = "";
    current.stdout?.setEncoding("utf8");
    current.stdout?.on("data", (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split("\\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        let message: JsonRpcResponse;
        try {
          message = JSON.parse(line) as JsonRpcResponse;
        } catch {
          continue;
        }
        const pending = typeof message.id === "number" ? waiting.get(message.id) : undefined;
        if (pending === undefined) continue;
        waiting.delete(message.id as number);
        if (message.error) pending.reject(new Error(message.error.message ?? "MCP error"));
        else pending.resolve(message.result);
      }
    });
    // Only the current driver's exit fails calls: a replaced one's late exit
    // must not fail the calls already waiting on its replacement.
    const stopped = () => {
      if (child !== current) return;
      child = undefined;
      ready = undefined;
      failAll(new Error("Cua Driver stopped. Call the tool again to start a new session."));
    };
    current.on("exit", stopped);
    current.on("error", stopped);
    // A write racing the driver's exit fails with EPIPE on stdin, not on the child.
    current.stdin?.on("error", stopped);
  };
  const request = async (method: string, params?: unknown, signal?: AbortSignal) => {
    if (child === undefined) await start();
    // Starting the driver yields, so a stop can arrive before the abort listener exists.
    signal?.throwIfAborted();
    return new Promise<unknown>((resolve, reject) => {
      const id = nextId++;
      waiting.set(id, { resolve, reject });
      signal?.addEventListener("abort", () => {
        if (waiting.delete(id)) reject(new Error("Aborted"));
      });
      child?.stdin?.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n");
    });
  };
  const notify = (method: string, params?: unknown) => {
    child?.stdin?.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\\n");
  };

  const connect = (signal?: AbortSignal) => {
    const handshake = (ready ??= (async () => {
      await request(
        "initialize",
        { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "t3-pi-mcp", version: "1.0.0" } },
        signal,
      );
      notify("notifications/initialized", {});
    })());
    handshake.catch(() => {
      if (ready === handshake) ready = undefined;
    });
    return handshake;
  };

  return {
    connect,
    async listTools(signal?: AbortSignal) {
      const result = (await request("tools/list", {}, signal)) as { tools?: McpTool[] } | undefined;
      return result?.tools ?? [];
    },
    async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal) {
      // A driver that exited (the session ended) starts again and needs a handshake.
      await connect(signal);
      return request("tools/call", { name, arguments: args }, signal);
    },
    close() {
      const current = child;
      child = undefined;
      ready = undefined;
      current?.kill();
      failAll(new Error("Cua Driver stopped. Call the tool again to start a new session."));
    },
  };
}

type StdioSpec = {
  command: string;
  args: string[];
  env: Record<string, string>;
  browserName?: string;
};

function stdioSpec(variable: string): StdioSpec | undefined {
  const raw = env(variable);
  if (raw === undefined) return undefined;
  try {
    const parsed = JSON.parse(raw) as {
      command?: unknown;
      args?: unknown;
      env?: unknown;
      browserName?: unknown;
    };
    if (typeof parsed.command !== "string" || !Array.isArray(parsed.args)) return undefined;
    return {
      command: parsed.command,
      args: parsed.args.map(String),
      env: (parsed.env ?? {}) as Record<string, string>,
      ...(typeof parsed.browserName === "string" ? { browserName: parsed.browserName } : {}),
    };
  } catch {
    return undefined;
  }
}

export default async function t3McpExtension(pi: ExtensionAPI) {
  // RPC has no trust prompt, so Pi skips an untrusted folder's protected resources. Session
  // replacement reruns this factory without project_trust, and T3 drops notices outside a turn,
  // so check each session's first turn. An explicit --no-approve is deliberate and stays quiet.
  let projectTrustChecked = false;
  pi.on("before_agent_start", (_event, ctx) => {
    if (projectTrustChecked) return;
    projectTrustChecked = true;
    if (ctx.isProjectTrusted() || process.argv.some((arg) => arg === "--no-approve" || arg === "-na")) return;
    ctx.ui.notify(
      \`Pi did not load project settings, extensions, skills, prompts, MCP servers or system prompt files for \${ctx.cwd} because the folder is not trusted. To load them, run the configured Pi binary there with the same PI_CODING_AGENT_DIR (if set), trust the folder or its parent with /trust, then start a new thread in that same worktree. To trust every project, add --approve to Pi's launch arguments in T3 Code settings; to keep them off without this notice, add --no-approve.\`,
      "warning",
    );
  });

  // Keep skill chips in the request. Pi expands only one leading /skill:
  // command, so use its own frontmatter loader for every selected chip here.
  pi.on("input", async (event, ctx) => {
    if (!event.text.includes("$")) return;
    const commands = pi.getCommands().filter((command) => command.source === "skill");
    const nativeSkill = /^\\/skill:([^ ]+)(?: |$)/.exec(event.text)?.[1];
    const seen = new Set<string>(nativeSkill === undefined ? [] : [nativeSkill]);
    const blocks: string[] = [];
    for (const match of event.text.matchAll(/(^|\\s)\\$([^\\s]+)(?=\\s|$)/g)) {
      const name = match[2];
      if (name === undefined || seen.has(name)) continue;
      const command = commands.find((candidate) => candidate.name === "skill:" + name);
      if (command === undefined) continue;
      seen.add(name);
      const path = command.sourceInfo.path;
      try {
        const body = stripFrontmatter(await NodeFSP.readFile(path, "utf8")).trim();
        blocks.push(
          \`<skill name="\${name}" location="\${path}">\\nReferences are relative to \${NodePath.dirname(path)}.\\n\\n\${body}\\n</skill>\`,
        );
      } catch {
        ctx.ui.notify(\`Could not load skill \${name} from \${path}.\`, "error");
      }
    }
    if (blocks.length === 0) return;
    return {
      action: "transform",
      text: event.text + "\\n\\n" + blocks.join("\\n\\n"),
      images: event.images,
    };
  });

  // Pi has no service tier setting, so T3 sets one through this command before each turn.
  // Only a tier the active model advertises is sent; Standard sends none.
  let serviceTier: string | undefined;
  pi.registerCommand(SERVICE_TIER_COMMAND, {
    description: "Set the service tier T3 Code sends with provider requests",
    handler: async (args) => {
      serviceTier = args.trim() || undefined;
    },
  });

  // An image whose declared type disagrees with its bytes makes Anthropic reject the request, and it
  // stays in history. Relabel every image from its bytes before each model call, including older ones.
  const imageMimeType = (data: string): string | undefined => {
    const bytes = Buffer.from(data.slice(0, 16), "base64");
    const startsWith = (signature: readonly number[], offset = 0) =>
      signature.every((byte, index) => bytes[offset + index] === byte);
    if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
    if (startsWith([0xff, 0xd8, 0xff])) return "image/jpeg";
    if (startsWith([0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || startsWith([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))
      return "image/gif";
    if (startsWith([0x52, 0x49, 0x46, 0x46]) && startsWith([0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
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
    // Workaround for an upstream Pi context-budgeting bug: pi-ai reuses the
    // previous response's usage even when a fork's instructions/tools differ,
    // then reserves almost all remaining context for output. OpenRouter can
    // reject even a short conversation. Remove this cap when Pi accounts for
    // the current request prefix reliably (api/simple-options + utils/estimate).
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
    if (
      serviceTier !== undefined &&
      Array.isArray(tiers) &&
      tiers.some((tier) => tier?.id === serviceTier)
    ) {
      replacement.service_tier = serviceTier;
      changed = true;
    }
    if (changed) return replacement;
  });

  // Pi deliberately leaves permission policy to extensions. T3's injected
  // bridge uses Pi's public blocking tool hook so the shared runtime modes
  // keep their normal meaning without replacing or shadowing Pi's runtime.
  // Only Pi's own search is known to be read-only. An extension that replaces
  // it keeps the name, and cannot discover deferred tools either.
  // OmO reports Pi's builtin search with angle brackets around the same path.
  const BUILTIN_TOOL_SEARCH_PATHS = new Set(["builtin:tool-search", "<builtin:tool-search>"]);
  const hasBuiltinToolSearch = () =>
    typeof pi.getAllTools === "function" &&
    pi.getAllTools().some((tool) => tool.name === "tool_search" && BUILTIN_TOOL_SEARCH_PATHS.has(tool.sourceInfo?.path ?? ""));
  const isBuiltinTool = (name: string) =>
    (pi.getAllTools?.() ?? []).some((tool) => tool.name === name && tool.sourceInfo?.source === "builtin" &&
      (tool.sourceInfo.path === "builtin:" + name || tool.sourceInfo.path === "<builtin:" + name + ">"));

  const readOnlyMcpTools = new Set<string>();
  const isReadOnlyMcpTool = (name: string) => {
    const extensionPath = env(EXTENSION_PATH_ENV);
    if (extensionPath === undefined || !readOnlyMcpTools.has(name) || typeof pi.getAllTools !== "function") return false;
    // A user extension may own the same name. Only our registered HTTP bridge
    // may inherit the canonical T3 server's read-only annotation.
    return pi.getAllTools().some((tool) => tool.name === name &&
      typeof tool.sourceInfo?.path === "string" &&
      NodePath.resolve(tool.sourceInfo.path) === NodePath.resolve(extensionPath));
  };

  pi.on("tool_call", async (event, ctx) => {
    const mode = runtimeMode();
    if (mode === "full-access") return;
    const { toolName, input } = event;
    if (toolName === "tool_search" && hasBuiltinToolSearch()) return;
    if (READ_ONLY_TOOLS.has(toolName) && isBuiltinTool(toolName)) return;
    if (isReadOnlyMcpTool(toolName)) return;
    if (
      mode === "auto-accept-edits" && FILE_CHANGE_TOOLS.has(toolName) &&
      isBuiltinTool(toolName) && await isWorkspaceEdit(toolName, input, ctx.cwd)
    ) return;
    const approved = await ctx.ui.confirm(
      \`Allow \${event.toolName}?\`,
      toolInputSummary(event.input),
      { signal: ctx.signal },
    );
    if (!approved) {
      return { block: true, reason: \`\${event.toolName} was declined in T3 Code.\` };
    }
  });

  const endpoint = env(URL_ENV);
  const token = env(TOKEN_ENV);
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
    // model-only keeps it out of codemode; it hides its own declaration.
    const prefixes = supportsExposure ? ["mcp__t3-code__", ALIAS_PREFIX] : ["mcp__t3-code__"];
    readOnlyMcpTools.clear();
    for (const tool of catalog) {
      const name = tool.name;
      for (const prefix of prefixes) {
        const toolName = \`\${prefix}\${name}\`;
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
          ...(supportsExposure ? { exposure } : {}),
          ...(isAlias ? { prepareLoadout: () => ({ hiddenDeclarations: [toolName] }) } : {}),
          async execute(_toolCallId, params, signal) {
            // Another extension may switch the public tool off after reconciliation.
            if (
              isAlias &&
              !followsPublicTool(name, new Set(pi.getAllTools().map((tool) => tool.name)), pi.getActiveTools())
            ) {
              return { content: [{ type: "text", text: \`Tool \${toolName} not found\` }], details: {}, isError: true };
            }
            const result = await client.callTool(
              name,
              (params ?? {}) as Record<string, unknown>,
              signal,
            );
            const content = mcpModelContent(result);
            if (isMcpToolError(result) && !content.some((part) => part.type === "text" && part.text.length > 0)) {
              content.push({ type: "text", text: "MCP tool t3-code/" + name + " returned an error" });
            }
            return {
              content,
              structuredContent: mcpScriptResult(result),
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

  const reconcileDiscovery = (ctx: Pick<ExtensionContext, "model">) => {
    if (!supportsExposure) return;
    // A disabled or replaced search builtin cannot discover deferred tools.
    const hasToolSearch = hasBuiltinToolSearch();
    const exposureChanged = deferOptionalTools !== hasToolSearch;
    deferOptionalTools = hasToolSearch;
    if (exposureChanged) registerTools();
    // Completion gateways can silently drop calls to undeclared tools named
    // in history or guidance. Eagerly load T3 schemas, including after tree
    // restores, while retaining deferred exposure for Pi's allowlist rules.
    // Pi still applies --tools/--exclude-tools to this active loadout.
    const eagerSchemas = ctx.model?.api === "openai-completions";
    const required = [
      ...(hasToolSearch ? ["tool_search"] : []),
      ...(eagerSchemas ? catalog.map((tool) => "mcp__t3-code__" + tool.name) : []),
    ];
    const current = pi.getActiveTools();
    const missing = required.filter((name) => !current.includes(name));
    if (missing.length > 0) pi.setActiveTools([...current, ...missing]);
    // An alias is callable only while active, and Pi records every active
    // declaration in the transcript, hidden or not. Calls to the alias of an
    // active public tool are renamed at message_end instead. Once tool_search
    // loads a deferred tool, its alias is already in the transcript: dropping it
    // re-declares it in the prompt head, so the next request misses the cache.
    const registered = new Set(pi.getAllTools().map((tool) => tool.name));
    const loaded = pi.getActiveTools();
    const aliases = catalog
      .filter((tool) => registered.has(ALIAS_PREFIX + tool.name) &&
        followsPublicTool(tool.name, registered, loaded) &&
        (!loaded.includes("mcp__t3-code__" + tool.name) ||
          (!eagerSchemas && isDeferred(tool.name) && loaded.includes(ALIAS_PREFIX + tool.name))))
      .map((tool) => ALIAS_PREFIX + tool.name);
    const kept = loaded.filter((name) => !name.startsWith(ALIAS_PREFIX) || aliases.includes(name));
    const added = aliases.filter((name) => !loaded.includes(name));
    if (added.length > 0 || kept.length !== loaded.length) pi.setActiveTools([...kept, ...added]);
  };

  // Pi runs a message's tool calls after message_end handlers replace it.
  pi.on("message_end", (event) => {
    const message = event.message;
    if (!supportsExposure || message.role !== "assistant" || !Array.isArray(message.content)) return undefined;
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

  // Tree navigation restores its saved loadout after session_start.
  pi.on("session_tree", (_event, ctx) => reconcileDiscovery(ctx));
  pi.on("model_select", (_event, ctx) => reconcileDiscovery(ctx));
  pi.on("session_start", async (_event, ctx) => {
    reconcileDiscovery(ctx);
    try {
      await ensureStarted();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(\`t3-code MCP unavailable: \${message}\`, "warning");
    }
  });

  // Cua Driver and browser tabs, registered as mcp__<server>__<tool> like
  // other harnesses name them. Screenshots pass through as image content.
  const attach = async (server: string, spec: StdioSpec | undefined) => {
    if (spec === undefined) return false;
    const client = createStdioMcpClient(spec);
    pi.on("session_shutdown", () => client.close());
    try {
      const signal = AbortSignal.timeout(20_000);
      await client.connect(signal);
      for (const tool of await client.listTools(signal)) {
        const name = tool.name;
        const description = tool.description ?? name;
        pi.registerTool({
          name: \`mcp__\${server}__\${name}\`,
          label: name,
          description,
          promptSnippet: description.split("\\n")[0] ?? name,
          parameters: jsonSchemaToTypebox(tool.inputSchema),
          async execute(_toolCallId, params, signal) {
            const result = await client.callTool(
              name,
              (params ?? {}) as Record<string, unknown>,
              signal,
            );
            return {
              content: mcpModelContent(result),
              details: { server, tool: name },
              ...(isMcpToolError(result) ? { isError: true } : {}),
            };
          },
        });
      }
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      pi.on("session_start", async (_event, ctx) => {
        ctx.ui.notify(\`\${server} unavailable: \${message}\`, "warning");
      });
      return false;
    }
  };
  const computerUse = await attach("cua-driver", stdioSpec(CUA_ENV));
  const tabs = stdioSpec(BROWSER_TABS_ENV);
  const browserTabs = (await attach("chrome-devtools", tabs)) ? tabs?.browserName : undefined;

  // Keep guidance in the system prompt so leading slash commands still expand.
  pi.on("before_agent_start", (event, ctx) => {
    reconcileDiscovery(ctx);
    const instructions =
      ORCHESTRATION_INSTRUCTIONS +
      "\\n\\n" +
      PULL_REQUEST_LINKING_INSTRUCTIONS +
      (computerUse ? "\\n\\n" + COMPUTER_USE_INSTRUCTIONS : "") +
      (browserTabs ? "\\n\\n" + BROWSER_TABS_INSTRUCTIONS(browserTabs) : "");
    const sections = event.systemPromptOptions?.sections;
    if (sections && typeof sections === "object" && event.systemPromptOptions?.forceSystemPrompt === undefined) {
      // A full prompt override bypasses Pi's later section rendering.
      sections.t3_code_orchestration = instructions;
      return undefined;
    }
    return { systemPrompt: event.systemPrompt + "\\n\\n" + instructions };
  });
}
`;
