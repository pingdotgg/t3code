// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Node boundary code with no Effect platform service for it; timers outside an Effect runtime
import type { ComputerUseSettings } from "@t3tools/computer-use-contracts/settings";
import * as NodeChildProcess from "node:child_process";
import * as NodeReadline from "node:readline";
import { assertCoordinateClickSupported } from "./ComputerUseBackendArgs.ts";

const MCP_PROTOCOL_VERSION = "2025-06-18";
const REQUEST_TIMEOUT_MS = 60_000;

interface McpTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: unknown;
}

export type McpToolContent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType?: string }
  | Record<string, unknown>;

export interface McpToolCallResult {
  readonly content?: ReadonlyArray<McpToolContent>;
  readonly isError?: boolean;
  readonly [key: string]: unknown;
}

export interface ComputerUseDoctorCommandResult {
  readonly exitCode?: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type ComputerUseDoctorRunner = (
  settings: ComputerUseSettings,
) => Promise<ComputerUseDoctorCommandResult>;

interface PendingRequest {
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * The sidecar's MCP session over stdio: newline-delimited JSON-RPC with only
 * initialize, tools/list and tools/call. Hand-rolled because the SDK would
 * have to ship on disk, with its HTTP server stack, beside the bundled server.
 */
class StdioMcpSession {
  private readonly child: NodeChildProcess.ChildProcess;
  private readonly onClose: () => void;
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private closed = false;

  constructor(settings: ComputerUseSettings, onClose: () => void) {
    this.onClose = onClose;
    this.child = NodeChildProcess.spawn(settings.binaryPath, [...settings.mcpArgs], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    NodeReadline.createInterface({ input: this.child.stdout! }).on("line", (line) =>
      this.receive(line),
    );
    this.child.stdin!.on("error", () => this.close(new Error("Computer-use sidecar closed.")));
    this.child.on("error", (error) => this.close(error));
    this.child.on("exit", (code, signal) =>
      this.close(new Error(`Computer-use sidecar exited (${signal ?? code}).`)),
    );
  }

  async initialize(): Promise<void> {
    await this.request("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "cue-computer-use", version: "0.0.0" },
    });
    this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  }

  request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("Computer-use sidecar is not running."));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Computer-use sidecar did not answer ${method} in time.`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  close(error: Error = new Error("Computer-use sidecar stopped.")): void {
    if (this.closed) return;
    this.closed = true;
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
    this.child.kill();
    this.onClose();
  }

  private send(message: Record<string, unknown>): void {
    this.child.stdin!.write(`${JSON.stringify(message)}\n`);
  }

  private receive(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(message)) return;
    // Server-to-client requests (ping, roots/list, ...): answer so the server never waits.
    if (typeof message.method === "string") {
      if (message.id !== undefined) {
        this.send(
          message.method === "ping"
            ? { jsonrpc: "2.0", id: message.id, result: {} }
            : {
                jsonrpc: "2.0",
                id: message.id,
                error: { code: -32601, message: "Method not found" },
              },
        );
      }
      return;
    }
    const request = typeof message.id === "number" ? this.pending.get(message.id) : undefined;
    if (!request || typeof message.id !== "number") return;
    this.pending.delete(message.id);
    clearTimeout(request.timer);
    if (isRecord(message.error)) {
      request.reject(new Error(String(message.error.message ?? "Computer-use sidecar error.")));
    } else {
      request.resolve(message.result);
    }
  }
}

export class McpComputerUseClient {
  private readonly doctorRunner: ComputerUseDoctorRunner;
  private session: StdioMcpSession | null = null;
  private starting: Promise<void> | null = null;
  private cachedTools: ReadonlyArray<McpTool> | null = null;
  private lastCommandKey = "";

  constructor(options?: { readonly doctorRunner?: ComputerUseDoctorRunner }) {
    this.doctorRunner =
      options?.doctorRunner ??
      (async () => ({
        exitCode: 1,
        stdout: "",
        stderr: "Computer-use doctor runner is unavailable.",
      }));
  }

  async start(settings: ComputerUseSettings): Promise<void> {
    const commandKey = JSON.stringify([settings.binaryPath, settings.mcpArgs]);
    if (this.session && this.lastCommandKey === commandKey) {
      return;
    }
    if (this.starting) {
      return this.starting;
    }

    this.starting = (async () => {
      await this.stop();
      // If the sidecar exits or crashes, forget it so the next call starts a
      // fresh one. The failed call itself is not retried: it may already have
      // clicked or typed.
      const session: StdioMcpSession = new StdioMcpSession(settings, () => {
        if (this.session !== session) return;
        this.session = null;
        this.cachedTools = null;
        this.lastCommandKey = "";
      });
      try {
        await session.initialize();
      } catch (error) {
        session.close();
        throw error;
      }
      this.session = session;
      this.cachedTools = null;
      this.lastCommandKey = commandKey;
    })().finally(() => {
      this.starting = null;
    });

    return this.starting;
  }

  async stop(): Promise<void> {
    const session = this.session;
    this.session = null;
    this.cachedTools = null;
    this.lastCommandKey = "";
    session?.close();
  }

  async restart(settings: ComputerUseSettings): Promise<void> {
    await this.stop();
    await this.start(settings);
  }

  async listTools(settings: ComputerUseSettings, options?: { readonly refresh?: boolean }) {
    await this.start(settings);
    if (this.cachedTools && !options?.refresh) {
      return this.cachedTools;
    }

    const response = await this.requireSession().request("tools/list", {});
    const tools =
      isRecord(response) && Array.isArray(response.tools)
        ? (response.tools as ReadonlyArray<McpTool>)
        : [];
    this.cachedTools = tools;
    return tools;
  }

  async callTool(input: {
    readonly settings: ComputerUseSettings;
    readonly backendName: string;
    readonly args: Record<string, unknown>;
  }): Promise<McpToolCallResult> {
    await this.start(input.settings);
    if (input.backendName === "click" && typeof input.args.click_method === "string") {
      const tools = await this.listTools(input.settings);
      assertCoordinateClickSupported(
        tools.find((tool) => tool.name === "click")?.inputSchema,
        input.args.click_method,
      );
    }
    const result = await this.requireSession().request("tools/call", {
      name: input.backendName,
      arguments: input.args,
    });
    return isRecord(result) ? result : {};
  }

  async doctor(settings: ComputerUseSettings): Promise<ComputerUseDoctorCommandResult> {
    return this.doctorRunner(settings);
  }

  private requireSession(): StdioMcpSession {
    if (!this.session) {
      throw new Error("Computer-use MCP client is not running.");
    }
    return this.session;
  }
}
