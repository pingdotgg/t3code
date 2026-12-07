// @effect-diagnostics globalTimers:off - The bridge runs in the client, outside an Effect runtime.
import { MCP_APP_PROTOCOL_VERSION, type McpAppReference } from "@t3tools/shared/mcpApp";
import * as Base64 from "effect/encoding/Base64";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

const MAX_MESSAGE_BYTES = 256 * 1024;
const MAX_PENDING_REQUESTS = 16;
const TEARDOWN_TIMEOUT_MS = 2000;
const encoder = new TextEncoder();

type JsonRpcId = string | number;

export type McpAppDisplayMode = "inline" | "fullscreen" | "pip";

export interface McpAppHostContext {
  readonly theme: "light" | "dark";
  readonly styles: {
    readonly variables: Readonly<Record<string, string>>;
    readonly css?: {
      readonly fonts?: string;
      readonly controls?: string;
    };
  };
  readonly displayMode: McpAppDisplayMode;
  readonly availableDisplayModes: ReadonlyArray<McpAppDisplayMode>;
  /**
   * `maxHeight` when the host sizes the frame to the app's reported height,
   * `height` when the frame is a fixed box the app must fit (spec
   * "Container Dimensions").
   */
  readonly containerDimensions:
    | { readonly width: number; readonly maxHeight: number }
    | { readonly width: number; readonly height: number };
  readonly platform: "web" | "desktop" | "mobile";
  readonly locale?: string;
  readonly timeZone?: string;
  readonly userAgent?: string;
  readonly deviceCapabilities?: { readonly touch?: boolean; readonly hover?: boolean };
  readonly safeAreaInsets?: {
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
    readonly left: number;
  };
  readonly toolInfo?: { readonly tool: unknown };
}

export type McpAppDownload =
  | {
      readonly _tag: "embedded";
      readonly name: string;
      readonly mimeType: string;
      readonly bytes: Uint8Array;
    }
  | {
      readonly _tag: "link";
      readonly name: string;
      readonly uri: string;
      readonly mimeType?: string;
    };

export function mcpResourceBytes(content: unknown): Uint8Array | undefined {
  if (!Predicate.isObject(content)) return undefined;
  if (typeof content.text === "string") return encoder.encode(content.text);
  if (typeof content.blob === "string") {
    const decoded = Base64.decode(content.blob);
    return Result.isSuccess(decoded) ? decoded.success : undefined;
  }
  return undefined;
}

export interface McpAppCallToolResult {
  readonly content: ReadonlyArray<unknown>;
  readonly structuredContent?: unknown;
  readonly isError?: boolean | undefined;
  readonly _meta?: unknown;
}

export class McpAppHostRefusal extends Schema.TaggedError<McpAppHostRefusal>()(
  "McpAppHostRefusal",
  { message: Schema.String },
) {}

const isMcpAppHostRefusal = Schema.is(McpAppHostRefusal);

export interface McpAppHostOptions {
  readonly app: McpAppReference;
  readonly hostVersion: string;
  readonly post: (message: unknown) => void;
  readonly hostContext: () => McpAppHostContext;

  readonly callTool: (input: {
    readonly name: string;
    readonly arguments: Record<string, unknown>;
  }) => Promise<McpAppCallToolResult>;
  readonly readResource: (input: { readonly uri: string }) => Promise<unknown>;
  readonly openLink: (url: string) => Promise<void>;
  readonly sendMessage: (text: string) => Promise<void>;
  /** Replaces what this app tells the agent on its next turn; undefined content clears it. */
  readonly updateModelContext: (context: {
    readonly content?: ReadonlyArray<unknown>;
    readonly structuredContent?: Record<string, unknown>;
  }) => Promise<void>;
  readonly requestDisplayMode: (mode: McpAppDisplayMode) => Promise<McpAppDisplayMode>;
  readonly downloadFile: (files: ReadonlyArray<McpAppDownload>) => Promise<void>;
  readonly onRequestTeardown: () => void;
  readonly onSizeChanged: (size: { readonly width?: number; readonly height?: number }) => void;
}

export interface McpAppHost {
  /** Handles one message the app posted; the caller has already checked its source. */
  readonly receive: (data: unknown) => void;
  readonly setToolCall: (call: {
    readonly arguments: unknown;
    readonly result: McpAppCallToolResult | undefined;
  }) => void;
  /** Starts another finished call in the same document, as when a page opens a different row. */
  readonly replaceToolCall: (call: {
    readonly arguments: unknown;
    readonly result: McpAppCallToolResult;
  }) => void;
  readonly updateHostContext: () => void;
  /**
   * Asks the app to wrap up before its document goes away (`ui/resource-teardown`),
   * resolving once it answers or after a short timeout, then disposes the host.
   */
  readonly teardown: () => Promise<void>;
  readonly dispose: () => void;
}

function stringifyJson(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

function isId(value: unknown): value is JsonRpcId {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

const MCP_CONTENT_BLOCK_STRING_FIELDS: ReadonlyMap<string, ReadonlyArray<string>> = new Map([
  ["text", ["text"]],
  ["image", ["data", "mimeType"]],
  ["audio", ["data", "mimeType"]],
  ["resource_link", ["uri", "name"]],
]);

function isMcpContentBlock(block: unknown): boolean {
  if (!Predicate.isObject(block) || typeof block.type !== "string") return false;
  if (block.type === "resource") {
    const resource = block.resource;
    return (
      Predicate.isObject(resource) &&
      typeof resource.uri === "string" &&
      (typeof resource.text === "string" || typeof resource.blob === "string")
    );
  }
  const fields = MCP_CONTENT_BLOCK_STRING_FIELDS.get(block.type);
  return fields !== undefined && fields.every((field) => typeof block[field] === "string");
}

/**
 * The MCP Apps SDK rejects the whole notification or response over one field it
 * does not accept: null for an absent field (Codex sends `_meta: null`), or a
 * content block MCP does not define, such as an image whose bytes storage stripped.
 */
function normalizeMcpAppToolResult(result: McpAppCallToolResult): McpAppCallToolResult {
  return {
    content: Array.isArray(result.content) ? result.content.filter(isMcpContentBlock) : [],
    ...(Predicate.isObject(result.structuredContent)
      ? { structuredContent: result.structuredContent }
      : {}),
    ...(result.isError === true ? { isError: true } : {}),
    ...(Predicate.isObject(result._meta) ? { _meta: result._meta } : {}),
  };
}

const errorMessage = (error: unknown) =>
  isMcpAppHostRefusal(error)
    ? error.message
    : error instanceof Error && error.message.trim() !== ""
      ? error.message
      : "Request failed.";

export function makeMcpAppHost(options: McpAppHostOptions): McpAppHost {
  let initialized = false;
  let disposed = false;
  let toolCall:
    | { readonly arguments: unknown; readonly result: McpAppCallToolResult | undefined }
    | undefined;
  let toolCallSent = false;
  let pending = 0;
  let sentContext: McpAppHostContext | undefined;
  let appDisplayModes: ReadonlyArray<string> | undefined;
  let nextHostRequestId = 0;
  const hostRequests = new Map<string, () => void>();

  const post = (message: unknown) => {
    if (!disposed) options.post(message);
  };
  const notify = (method: string, params: unknown) => post({ jsonrpc: "2.0", method, params });
  const respond = (id: JsonRpcId, result: unknown) => post({ jsonrpc: "2.0", id, result });
  const fail = (id: JsonRpcId, code: number, message: string) =>
    post({ jsonrpc: "2.0", id, error: { code, message } });

  const sendToolCall = () => {
    if (!initialized || toolCall === undefined || toolCallSent) return;
    toolCallSent = true;
    notify("ui/notifications/tool-input", {
      arguments: Predicate.isObject(toolCall.arguments) ? toolCall.arguments : {},
    });
    if (toolCall.result !== undefined) {
      notify("ui/notifications/tool-result", normalizeMcpAppToolResult(toolCall.result));
    }
  };

  const answer = (id: JsonRpcId, run: () => Promise<unknown>) => {
    if (pending >= MAX_PENDING_REQUESTS) {
      fail(id, -32000, "Too many requests in flight.");
      return;
    }
    pending += 1;
    void run().then(
      (result) => {
        pending -= 1;
        respond(id, result);
      },
      (error: unknown) => {
        pending -= 1;
        fail(id, -32000, errorMessage(error));
      },
    );
  };

  const handleRequest = (id: JsonRpcId, method: string, params: Record<PropertyKey, unknown>) => {
    switch (method) {
      case "ui/initialize": {
        const requested = params.protocolVersion;
        const declared = Predicate.isObject(params.appCapabilities)
          ? params.appCapabilities.availableDisplayModes
          : undefined;
        appDisplayModes = Array.isArray(declared)
          ? declared.filter((mode): mode is string => typeof mode === "string")
          : undefined;
        sentContext = options.hostContext();
        respond(id, {
          protocolVersion:
            requested === MCP_APP_PROTOCOL_VERSION ? requested : MCP_APP_PROTOCOL_VERSION,
          hostInfo: { name: "t3-code", version: options.hostVersion },
          hostCapabilities: {
            openLinks: {},
            serverTools: {},
            serverResources: {},
            logging: {},
            message: { text: {} },
            updateModelContext: { text: {}, structuredContent: {} },
            downloadFile: {},
            sandbox: {
              ...(options.app.csp === undefined ? {} : { csp: options.app.csp }),
              ...(options.app.permissions === undefined
                ? {}
                : { permissions: options.app.permissions }),
            },
          },
          hostContext: sentContext,
        });
        return;
      }
      case "ping":
        respond(id, {});
        return;
      case "tools/call": {
        const name = params.name;
        const args = params.arguments ?? {};
        if (typeof name !== "string" || name.trim() === "" || !Predicate.isObject(args)) {
          fail(id, -32602, "tools/call needs a tool name and object arguments.");
          return;
        }
        answer(id, () =>
          options
            .callTool({ name, arguments: args as Record<string, unknown> })
            .then(normalizeMcpAppToolResult),
        );
        return;
      }
      case "resources/read": {
        const uri = params.uri;
        if (typeof uri !== "string" || uri.trim() === "") {
          fail(id, -32602, "resources/read needs a uri.");
          return;
        }
        answer(id, () => options.readResource({ uri }));
        return;
      }
      case "ui/open-link": {
        const url = params.url;
        if (typeof url !== "string" || !/^(?:https?|ui):\/\//i.test(url)) {
          fail(id, -32602, "Only http(s) or ui:// links can be opened.");
          return;
        }
        answer(id, () => options.openLink(url).then(() => ({})));
        return;
      }
      case "ui/message": {
        // The SDK sends an array of content blocks; the spec text shows one block.
        const blocks = Array.isArray(params.content) ? params.content : [params.content];
        const texts = blocks.map((block) =>
          Predicate.isObject(block) && block.type === "text" && typeof block.text === "string"
            ? block.text
            : undefined,
        );
        if (params.role !== "user" || texts.length === 0 || texts.includes(undefined)) {
          fail(id, -32602, "Only text messages from the user role are supported.");
          return;
        }
        const text = texts.join("\n").trim();
        if (text === "") {
          fail(id, -32602, "ui/message needs non-empty text.");
          return;
        }
        answer(id, () => options.sendMessage(text).then(() => ({})));
        return;
      }
      case "ui/request-display-mode": {
        const current = options.hostContext().displayMode;
        const mode = params.mode;
        // A mode the host lacks, or the app did not declare, leaves the
        // current one; the spec has the host answer with whichever applies.
        const allowed =
          typeof mode === "string" &&
          options.hostContext().availableDisplayModes.includes(mode as McpAppDisplayMode) &&
          (appDisplayModes === undefined || appDisplayModes.includes(mode));
        if (!allowed || mode === current) {
          respond(id, { mode: current });
          return;
        }
        answer(id, () =>
          options
            .requestDisplayMode(mode as McpAppDisplayMode)
            .then((result) => ({ mode: result })),
        );
        return;
      }
      case "ui/update-model-context": {
        const content = params.content;
        const structured = params.structuredContent;
        if (
          (content !== undefined && !Array.isArray(content)) ||
          (structured !== undefined && !Predicate.isObject(structured))
        ) {
          fail(
            id,
            -32602,
            "Model context needs content blocks or an object of structured content.",
          );
          return;
        }
        answer(id, () =>
          options
            .updateModelContext({
              ...(content === undefined ? {} : { content }),
              ...(structured === undefined
                ? {}
                : { structuredContent: structured as Record<string, unknown> }),
            })
            .then(() => ({})),
        );
        return;
      }
      case "ui/download-file": {
        const files = readDownloads(params.contents);
        if (files === undefined) {
          fail(id, -32602, "ui/download-file needs embedded resources or resource links.");
          return;
        }
        answer(id, () =>
          options.downloadFile(files).then(
            () => ({}),
            (error: unknown) =>
              isMcpAppHostRefusal(error) ? { isError: true } : Promise.reject(error),
          ),
        );
        return;
      }
      default:
        fail(id, -32601, `Method not found: ${method}`);
    }
  };

  const handleNotification = (method: string, params: Record<PropertyKey, unknown>) => {
    switch (method) {
      case "ui/notifications/initialized": {
        if (initialized) return;
        initialized = true;
        sendToolCall();
        hostHandle.updateHostContext();
        return;
      }
      case "ui/notifications/size-changed": {
        const width = typeof params.width === "number" ? params.width : undefined;
        const height = typeof params.height === "number" ? params.height : undefined;
        if (width !== undefined || height !== undefined) {
          options.onSizeChanged({
            ...(width === undefined ? {} : { width }),
            ...(height === undefined ? {} : { height }),
          });
        }
        return;
      }
      case "ui/notifications/request-teardown":
        options.onRequestTeardown();
        return;
      default:
    }
  };

  const handleResponse = (id: JsonRpcId) => {
    const settle = hostRequests.get(String(id));
    if (settle === undefined) return;
    hostRequests.delete(String(id));
    settle();
  };

  const hostHandle: McpAppHost = {
    receive: (data) => {
      if (disposed || !Predicate.isObject(data) || data.jsonrpc !== "2.0") return;
      const requestId = isId(data.id) && typeof data.method === "string" ? data.id : undefined;
      const json = stringifyJson(data);
      if (json === undefined) {
        if (requestId !== undefined) fail(requestId, -32602, "Params must be JSON.");
        return;
      }
      if (encoder.encode(json).byteLength > MAX_MESSAGE_BYTES) {
        if (requestId !== undefined) fail(requestId, -32600, "Message too large.");
        return;
      }
      const method = data.method;
      if (typeof method !== "string") {
        if (isId(data.id) && ("result" in data || "error" in data)) handleResponse(data.id);
        return;
      }
      // postMessage keeps undefined, which the RPC's JSON codec rejects; pass on the JSON form.
      const { params: jsonParams }: { params?: unknown } = JSON.parse(json);
      const params = Predicate.isObject(jsonParams) ? jsonParams : {};
      if (isId(data.id)) handleRequest(data.id, method, params);
      else handleNotification(method, params);
    },
    setToolCall: (call) => {
      // A running call has no result yet; only its completion may replace it.
      if (toolCall === undefined || !toolCallSent) {
        if (toolCall?.result === undefined) toolCall = call;
        sendToolCall();
        return;
      }
      if (toolCall.result !== undefined || call.result === undefined) return;
      // The app already has this call's input; it only needs the result.
      toolCall = { arguments: toolCall.arguments, result: call.result };
      notify("ui/notifications/tool-result", normalizeMcpAppToolResult(call.result));
    },
    replaceToolCall: (call) => {
      toolCall = call;
      toolCallSent = false;
      sendToolCall();
    },
    updateHostContext: () => {
      // The spec forbids messages before the app finishes initializing; it
      // reads the then-current context from the initialize response anyway.
      if (!initialized || sentContext === undefined) return;
      const next = options.hostContext();
      const changes: Record<string, unknown> = {};
      for (const key of Object.keys(next) as Array<keyof McpAppHostContext>) {
        if (JSON.stringify(next[key]) !== JSON.stringify(sentContext[key])) {
          changes[key] = next[key];
        }
      }
      sentContext = next;
      if (Object.keys(changes).length > 0) {
        notify("ui/notifications/host-context-changed", changes);
      }
    },
    teardown: () =>
      new Promise<void>((resolve) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = () => {
          clearTimeout(timer);
          disposed = true;
          resolve();
        };
        // Before initialization the app has nothing to save and may not be
        // listening; the spec only asks for teardown after it.
        if (disposed || !initialized) {
          finish();
          return;
        }
        const id = `t3-host-${nextHostRequestId++}`;
        hostRequests.set(id, finish);
        timer = setTimeout(() => {
          hostRequests.delete(id);
          finish();
        }, TEARDOWN_TIMEOUT_MS);
        post({ jsonrpc: "2.0", id, method: "ui/resource-teardown", params: {} });
      }),
    dispose: () => {
      disposed = true;
      for (const finish of hostRequests.values()) finish();
      hostRequests.clear();
    },
  };
  return hostHandle;
}

const MAX_DOWNLOAD_NAME = 200;

function downloadName(uri: unknown, name: unknown): string {
  const raw =
    typeof name === "string" && name.trim() !== ""
      ? name
      : typeof uri === "string"
        ? (uri.split(/[?#]/, 1)[0]?.split("/").findLast(Boolean) ?? "download")
        : "download";
  let safe = "";
  for (const char of raw) {
    const next = /[\\/:*?"<>|]/.test(char) || char.charCodeAt(0) < 32 ? "-" : char;
    if (safe.length + next.length > MAX_DOWNLOAD_NAME) break;
    safe += next;
  }
  return safe || "download";
}

function readDownloads(contents: unknown): ReadonlyArray<McpAppDownload> | undefined {
  if (!Array.isArray(contents) || contents.length === 0) return undefined;
  const files: Array<McpAppDownload> = [];
  for (const entry of contents) {
    if (!Predicate.isObject(entry)) return undefined;
    if (entry.type === "resource" && Predicate.isObject(entry.resource)) {
      const resource = entry.resource;
      const bytes = mcpResourceBytes(resource);
      if (bytes === undefined) return undefined;
      files.push({
        _tag: "embedded",
        name: downloadName(resource.uri, resource.name),
        mimeType:
          typeof resource.mimeType === "string" ? resource.mimeType : "application/octet-stream",
        bytes,
      });
    } else if (entry.type === "resource_link" && typeof entry.uri === "string") {
      files.push({
        _tag: "link",
        name: downloadName(entry.uri, entry.name),
        uri: entry.uri,
        ...(typeof entry.mimeType === "string" ? { mimeType: entry.mimeType } : {}),
      });
    } else {
      return undefined;
    }
  }
  return files;
}

export function mcpAppStyleVariables(
  theme: Readonly<Record<string, string>>,
): Record<string, string> {
  const pick = (name: string) => theme[name];
  const radius = pick("--radius") ?? "0.625rem";
  const pairs: ReadonlyArray<readonly [string, string | undefined]> = [
    ["--color-background-primary", pick("--background")],
    ["--color-background-secondary", pick("--card")],
    ["--color-background-tertiary", pick("--muted")],
    ["--color-background-inverse", pick("--foreground")],
    ["--color-background-info", pick("--info-surface")],
    ["--color-background-danger", pick("--destructive-surface")],
    ["--color-background-success", pick("--success-surface")],
    ["--color-background-warning", pick("--warning-surface")],
    ["--color-text-primary", pick("--foreground")],
    ["--color-text-secondary", pick("--muted-foreground")],
    ["--color-text-tertiary", pick("--muted-foreground")],
    ["--color-text-inverse", pick("--background")],
    ["--color-text-info", pick("--info-foreground")],
    ["--color-text-danger", pick("--destructive-foreground")],
    ["--color-text-success", pick("--success-foreground")],
    ["--color-text-warning", pick("--warning-foreground")],
    ["--color-border-primary", pick("--border")],
    ["--color-border-secondary", pick("--input")],
    ["--color-border-info", pick("--info")],
    ["--color-border-danger", pick("--destructive")],
    ["--color-border-success", pick("--success")],
    ["--color-border-warning", pick("--warning")],
    ["--color-ring-primary", pick("--ring")],
    ["--font-sans", pick("--font-sans")],
    ["--font-mono", pick("--font-mono")],
    ["--font-text-sm-size", "0.8125rem"],
    ["--font-text-xs-size", "0.75rem"],
    ["--border-radius-xs", `calc(${radius} - 6px)`],
    ["--border-radius-sm", `calc(${radius} - 4px)`],
    ["--border-radius-md", `calc(${radius} - 2px)`],
    ["--border-radius-lg", radius],
    ["--border-radius-full", "9999px"],
    ["--shadow-hairline", "0 1px 2px 0 rgb(0 0 0 / 0.04)"],
    ["--shadow-sm", "0 1px 2px 0 rgb(0 0 0 / 0.06), 0 1px 1px 0 rgb(0 0 0 / 0.03)"],
    ["--shadow-md", "0 4px 12px -2px rgb(0 0 0 / 0.12)"],
  ];
  const variables: Record<string, string> = {};
  for (const [name, value] of pairs) {
    if (value !== undefined && value !== "") variables[name] = value;
  }
  return variables;
}

/**
 * Host-owned control stylesheet sent over SEP-1865 `hostContext.styles.css.controls`.
 * Apps stay host-agnostic (semantic HTML + `data-variant` / `data-slot`), while T3 aligns
 * buttons, inputs, tabs, cards, and badges to the active theme variables.
 */
export const MCP_APP_HOST_CONTROLS_CSS = `
html, body {
  -webkit-font-smoothing: antialiased;
  font-size: var(--font-text-sm-size, 13px);
  line-height: 1.45;
}
button[data-variant],
input[data-slot="input"],
select[data-slot="select"] {
  font-family: inherit;
  font-size: var(--font-text-sm-size, 13px);
  line-height: 1.25;
  border-radius: var(--border-radius-md, 8px);
  transition: background-color 120ms ease, border-color 120ms ease, box-shadow 120ms ease, transform 100ms ease, opacity 120ms ease;
}
button[data-variant] {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  padding: 0 11px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  user-select: none;
  border: 1px solid transparent;
}
button[data-variant]:active:not(:disabled) {
  transform: scale(0.97);
}
button[data-variant]:disabled {
  opacity: 0.6;
  pointer-events: none;
}
button[data-variant]:focus-visible,
input[data-slot="input"]:focus-visible,
select[data-slot="select"]:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--color-ring-primary);
}
button[data-variant="primary"] {
  background: var(--color-background-inverse);
  color: var(--color-text-inverse);
  border-color: var(--color-background-inverse);
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.16), var(--shadow-sm);
}
button[data-variant="primary"]:hover:not(:disabled) {
  opacity: 0.9;
}
button[data-variant="outline"] {
  background: var(--color-background-primary);
  color: var(--color-text-primary);
  border-color: var(--color-border-secondary);
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.08), 0 1px 2px rgb(0 0 0 / 0.05);
}
button[data-variant="outline"]:hover:not(:disabled) {
  background: var(--color-background-secondary);
}
button[data-variant="ghost"] {
  background: transparent;
  color: var(--color-text-secondary);
  border-color: transparent;
}
button[data-variant="ghost"]:hover:not(:disabled) {
  background: var(--color-background-tertiary);
  color: var(--color-text-primary);
}
button[data-size="sm"] {
  height: 28px;
  padding: 0 9px;
  font-size: var(--font-text-xs-size, 12px);
}
input[data-slot="input"],
select[data-slot="select"] {
  height: 32px;
  padding: 0 10px;
  background: var(--color-background-primary);
  color: var(--color-text-primary);
  border: 1px solid var(--color-border-secondary);
  box-shadow: var(--shadow-hairline);
  outline: none;
}
input[data-slot="input"]::placeholder {
  color: var(--color-text-secondary);
}
[data-slot="card"] {
  background: var(--color-background-secondary);
  border: 1px solid var(--color-border-primary);
  border-radius: var(--border-radius-lg, 10px);
  box-shadow: var(--shadow-hairline);
  transition: border-color 120ms ease, background-color 120ms ease, box-shadow 120ms ease;
}
[data-slot="card"][data-selected="true"] {
  border-color: var(--color-ring-primary);
  box-shadow: 0 0 0 1px var(--color-ring-primary), var(--shadow-sm);
}
[data-slot="tabs"] {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  background: var(--color-background-tertiary);
  border-radius: var(--border-radius-md, 8px);
}
[data-slot="tab"] {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 26px;
  padding: 0 10px;
  font-size: var(--font-text-xs-size, 12px);
  font-weight: 500;
  color: var(--color-text-secondary);
  background: transparent;
  border: 0;
  border-radius: var(--border-radius-sm, 6px);
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease, box-shadow 120ms ease;
}
[data-slot="tab"]:hover {
  color: var(--color-text-primary);
}
[data-slot="tab"][data-active="true"] {
  background: var(--color-background-primary);
  color: var(--color-text-primary);
  box-shadow: var(--shadow-sm);
}
[data-slot="badge"] {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 7px;
  font-size: 11px;
  font-weight: 500;
  color: var(--color-text-secondary);
  background: var(--color-background-tertiary);
  border: 1px solid var(--color-border-primary);
  border-radius: var(--border-radius-full, 9999px);
}
`.trim();
