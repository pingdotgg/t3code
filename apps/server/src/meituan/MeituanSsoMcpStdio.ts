// oxlint-disable t3code/no-global-process-runtime -- The standalone stdio MCP entrypoint reads process streams, environment and platform at the CLI boundary.
import * as NodeOS from "node:os";

import { MEITUAN_SSO_MCP_CLI_COMMAND } from "./meituanSsoMcpConstants.ts";
import { terminateActiveSsoSubprocesses } from "./meituanSsoEnv.ts";
import { redactSensitiveText, sanitizeStructuredValue } from "./meituanSsoRedaction.ts";
import {
  ssoDoctor,
  ssoRefresh,
  ssoStatus,
  type MeituanSsoContext,
  type SsoRefreshTarget,
  type SsoStatusTarget,
} from "./meituanSsoTools.ts";

const MEITUAN_SSO_MCP_VERSION = "1.0.0";

const STATUS_TARGETS: ReadonlyArray<SsoStatusTarget> = [
  "all",
  "plus",
  "talos",
  "mtcurl",
  "cargo",
  "ones2",
  "catpaw",
  "oidc_root",
];
const REFRESH_TARGETS: ReadonlyArray<SsoRefreshTarget> = [
  "plus",
  "talos",
  "mtcurl",
  "ones2",
  "cargo",
  "all",
];

class InvalidParamsError {
  readonly message: string;

  constructor(message: string) {
    this.message = message;
  }
}

const TOOL_DEFINITIONS = [
  {
    name: "sso_status",
    description:
      "Inspect local Meituan SSO credentials across plus-cli, talos, mtcurl, cargo-cli, ones2, catpaw and the shared OIDC root session without returning any token or cookie.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        target: {
          type: "string",
          enum: STATUS_TARGETS,
          default: "all",
          description: "Credential store to inspect; omit or use all for every store.",
        },
      },
    },
    annotations: {
      title: "Meituan SSO Status",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "sso_refresh",
    description:
      "Refresh local Meituan SSO credentials for plus/talos, mtcurl, ones2 or cargo-cli, with fail-fast diagnostics and redacted output.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["target"],
      properties: {
        target: {
          type: "string",
          enum: REFRESH_TARGETS,
          description: "Credential store to refresh, or all for plus, mtcurl, ones2 and cargo.",
        },
        timeout_seconds: {
          type: "integer",
          minimum: 15,
          maximum: 300,
          default: 120,
          description: "Maximum seconds to wait for each refresh command.",
        },
      },
    },
    annotations: {
      title: "Refresh Meituan SSO",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "sso_doctor",
    description:
      "Diagnose Meituan SSO prerequisites: OIDC SDK lookup, NODE_PATH, callback ports, official mtsso tooling and local CLI availability.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        ports: {
          type: "array",
          items: { type: "integer", minimum: 1, maximum: 65535 },
          maxItems: 32,
          description: "Callback ports to probe; defaults to 8080, 9152 and 27890.",
        },
      },
    },
    annotations: {
      title: "Meituan SSO Doctor",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
] as const;

export interface SsoToolRuntime {
  readonly status: typeof ssoStatus;
  readonly refresh: typeof ssoRefresh;
  readonly doctor: typeof ssoDoctor;
}

const defaultTools: SsoToolRuntime = {
  status: ssoStatus,
  refresh: ssoRefresh,
  doctor: ssoDoctor,
};

export interface MeituanSsoMcpHandlerOptions {
  readonly context?: MeituanSsoContext | undefined;
  readonly version?: string | undefined;
  readonly tools?: Partial<SsoToolRuntime> | undefined;
}

export interface MeituanSsoMcpHandler {
  readonly handleLine: (line: string) => Promise<string | null>;
  readonly handleMessage: (message: unknown) => Promise<string | undefined>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function defaultContext(): MeituanSsoContext {
  let homeDir = "";
  try {
    homeDir = NodeOS.homedir();
  } catch {
    homeDir = process.env.HOME ?? "";
  }
  return {
    env: process.env,
    homeDir,
    platform: process.platform,
  };
}

function jsonRpcResult(id: unknown, result: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id: id ?? null, result });
}

function jsonRpcError(id: unknown, code: number, message: string): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message: redactSensitiveText(message, 500) },
  });
}

function ensureOnlyKeys(args: Record<string, unknown>, allowed: ReadonlyArray<string>): void {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw new InvalidParamsError("Invalid tool arguments.");
  }
}

function toolResult(id: unknown, result: unknown, isError: boolean): string {
  const sanitized = sanitizeStructuredValue(result);
  return jsonRpcResult(id, {
    content: [{ type: "text", text: JSON.stringify(sanitized, null, 2) }],
    structuredContent: sanitized,
    isError,
  });
}

function parseToolCallParams(params: unknown): {
  readonly name: string;
  readonly args: Record<string, unknown>;
} {
  if (!isRecord(params)) throw new InvalidParamsError("Invalid tools/call params.");
  if (typeof params.name !== "string" || params.name.length === 0) {
    throw new InvalidParamsError("Missing tool name.");
  }
  const rawArgs = params.arguments;
  if (rawArgs !== undefined && !isRecord(rawArgs)) {
    throw new InvalidParamsError("Tool arguments must be an object.");
  }
  return { name: params.name, args: rawArgs ?? {} };
}

export function createMeituanSsoMcpHandler(
  options: MeituanSsoMcpHandlerOptions = {},
): MeituanSsoMcpHandler {
  const context = options.context ?? defaultContext();
  const version = options.version ?? MEITUAN_SSO_MCP_VERSION;
  const tools: SsoToolRuntime = {
    status: options.tools?.status ?? defaultTools.status,
    refresh: options.tools?.refresh ?? defaultTools.refresh,
    doctor: options.tools?.doctor ?? defaultTools.doctor,
  };

  const handleMessage = async (message: unknown): Promise<string | undefined> => {
    if (!isRecord(message)) return jsonRpcError(null, -32600, "Invalid Request");
    const hasId = Object.hasOwn(message, "id");
    const id = hasId ? message.id : undefined;
    if (message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return jsonRpcError(hasId ? id : null, -32600, "Invalid Request");
    }
    const method = message.method;
    if (method === "notifications/initialized" || method.startsWith("notifications/")) {
      return undefined;
    }
    if (!hasId) return undefined;
    try {
      if (method === "initialize") {
        const params = isRecord(message.params) ? message.params : {};
        const requested = params.protocolVersion;
        const protocolVersion =
          typeof requested === "string" && requested.trim().length > 0
            ? requested.trim()
            : "2025-06-18";
        return jsonRpcResult(id, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: MEITUAN_SSO_MCP_CLI_COMMAND, version },
        });
      }
      if (method === "ping") return jsonRpcResult(id, {});
      if (method === "tools/list") return jsonRpcResult(id, { tools: TOOL_DEFINITIONS });
      if (method === "tools/call") {
        const { name, args } = parseToolCallParams(message.params);
        if (name === "sso_status") {
          ensureOnlyKeys(args, ["target"]);
          const rawTarget = args.target;
          if (
            rawTarget !== undefined &&
            (typeof rawTarget !== "string" ||
              !STATUS_TARGETS.includes(rawTarget as SsoStatusTarget))
          ) {
            throw new InvalidParamsError("Invalid sso_status target.");
          }
          const target = rawTarget as SsoStatusTarget | undefined;
          const result = await tools.status(target === undefined ? {} : { target }, context);
          return toolResult(id, result, false);
        }
        if (name === "sso_refresh") {
          ensureOnlyKeys(args, ["target", "timeout_seconds"]);
          const rawTarget = args.target;
          if (
            typeof rawTarget !== "string" ||
            !REFRESH_TARGETS.includes(rawTarget as SsoRefreshTarget)
          ) {
            throw new InvalidParamsError("Invalid sso_refresh target.");
          }
          const rawTimeout = args.timeout_seconds;
          if (
            rawTimeout !== undefined &&
            (typeof rawTimeout !== "number" ||
              !Number.isInteger(rawTimeout) ||
              rawTimeout < 15 ||
              rawTimeout > 300)
          ) {
            throw new InvalidParamsError("Invalid sso_refresh timeout_seconds.");
          }
          const timeoutSeconds = rawTimeout as number | undefined;
          const result = await tools.refresh(
            {
              target: rawTarget as SsoRefreshTarget,
              ...(timeoutSeconds === undefined ? {} : { timeout_seconds: timeoutSeconds }),
            },
            context,
          );
          return toolResult(id, result, !result.ok);
        }
        if (name === "sso_doctor") {
          ensureOnlyKeys(args, ["ports"]);
          const rawPorts = args.ports;
          if (rawPorts !== undefined) {
            if (!Array.isArray(rawPorts) || rawPorts.length > 32) {
              throw new InvalidParamsError("Invalid sso_doctor ports.");
            }
            for (const port of rawPorts) {
              if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
                throw new InvalidParamsError("Invalid sso_doctor ports.");
              }
            }
          }
          const ports = rawPorts as ReadonlyArray<number> | undefined;
          const result = await tools.doctor(ports === undefined ? {} : { ports }, context);
          return toolResult(id, result, false);
        }
        return jsonRpcError(id, -32602, "Unknown tool.");
      }
      return jsonRpcError(id, -32601, "Method not found");
    } catch (error) {
      const message = redactSensitiveText(
        error instanceof Error
          ? error.message
          : error instanceof InvalidParamsError
            ? error.message
            : String(error),
        500,
      );
      if (error instanceof InvalidParamsError) return jsonRpcError(id, -32602, message);
      if (method === "tools/call") {
        const sanitized = sanitizeStructuredValue({ error: message });
        return jsonRpcResult(id, {
          content: [{ type: "text", text: JSON.stringify(sanitized, null, 2) }],
          structuredContent: sanitized,
          isError: true,
        });
      }
      return jsonRpcError(id, -32603, message);
    }
  };

  return {
    handleMessage,
    handleLine: async (line: string): Promise<string | null> => {
      if (line.trim().length === 0) return null;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return jsonRpcError(null, -32700, "Parse error");
      }
      const response = await handleMessage(parsed);
      return response ?? null;
    },
  };
}

export interface MeituanSsoMcpStdioOptions extends MeituanSsoMcpHandlerOptions {
  readonly input?: NodeJS.ReadableStream | undefined;
  readonly output?: NodeJS.WritableStream | undefined;
}

export async function runMeituanSsoMcpStdio(
  options: MeituanSsoMcpStdioOptions = {},
): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const handler = createMeituanSsoMcpHandler(options);
  let buffer = "";
  let outputClosed = false;
  const isOutputClosed = () => {
    const stream = output as NodeJS.WritableStream & {
      readonly destroyed?: boolean;
      readonly writableEnded?: boolean;
    };
    return outputClosed || stream.destroyed === true || stream.writableEnded === true;
  };
  output.on("error", (error: NodeJS.ErrnoException) => {
    outputClosed = true;
    if (error?.code === "EPIPE") terminateActiveSsoSubprocesses();
  });
  output.on("close", () => {
    outputClosed = true;
  });

  try {
    let writeChain: Promise<void> = Promise.resolve();
    const writeLine = (line: string): Promise<void> => {
      writeChain = writeChain
        .then(
          () =>
            new Promise<void>((resolve) => {
              if (isOutputClosed()) {
                resolve();
                return;
              }
              const payload = line.endsWith("\n") ? line : `${line}\n`;
              let settled = false;
              const finish = (closed = false) => {
                if (settled) return;
                settled = true;
                output.off("drain", onDrain);
                output.off("close", onClose);
                output.off("error", onClose);
                if (closed) outputClosed = true;
                resolve();
              };
              const onDrain = () => finish();
              const onClose = () => finish(true);
              output.once("drain", onDrain);
              output.once("close", onClose);
              output.once("error", onClose);
              try {
                const flushed = output.write(payload);
                if (flushed) finish();
                else if (isOutputClosed()) finish(true);
              } catch {
                finish(true);
              }
            }),
        )
        .catch(() => {});
      return writeChain;
    };

    const inFlight = new Set<Promise<void>>();
    const processLine = (line: string) => {
      if (line.trim().length === 0) return;
      const task = (async () => {
        try {
          const response = await handler.handleLine(line);
          if (response !== null) await writeLine(response);
        } catch {
          // A request failure must not take down the stdio server or block later requests.
        }
      })();
      inFlight.add(task);
      void task.then(() => {
        inFlight.delete(task);
      });
    };
    input.setEncoding?.("utf8");
    for await (const chunk of input as AsyncIterable<Buffer | string>) {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      while (true) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        let line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        processLine(line);
      }
    }
    if (buffer.trim().length > 0) processLine(buffer);
    while (inFlight.size > 0) {
      await Promise.allSettled(inFlight);
    }
    await writeChain;
  } finally {
    terminateActiveSsoSubprocesses();
  }
}
