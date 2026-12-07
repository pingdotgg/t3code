import {
  applyTerminalAttachStreamEvent,
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  nextTerminalAttachSeedState,
  type TerminalBufferState,
} from "@t3tools/client-runtime/state/terminal";
import { DEFAULT_TERMINAL_ID } from "@t3tools/contracts";

export interface TermuxBridgeHealthResponse {
  readonly ok: true;
  readonly pid: number;
  readonly version: number;
  readonly sessions?: number;
}

export type TermuxServerMessage =
  | { readonly type: "ready"; readonly pid: number; readonly cols: number; readonly rows: number }
  | { readonly type: "output"; readonly data: string }
  | { readonly type: "exit"; readonly code: number | null }
  | { readonly type: "pong" };

export function createTermuxBridgeToken(): string {
  const bytes = new Uint8Array(24);
  const cryptoApi = globalThis.crypto;
  if (typeof cryptoApi?.getRandomValues === "function") {
    cryptoApi.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

export function buildTermuxBridgeHealthUrl(port: number, token: string): string {
  return `http://127.0.0.1:${port}/health?token=${encodeURIComponent(token)}`;
}

export function buildTermuxBridgeShutdownUrl(port: number, token: string): string {
  return `http://127.0.0.1:${port}/shutdown?token=${encodeURIComponent(token)}`;
}

export function buildTermuxBridgeWsUrl(input: {
  readonly port: number;
  readonly token: string;
  readonly cols: number;
  readonly rows: number;
  readonly cwd?: string;
}): string {
  const params = new URLSearchParams({
    token: input.token,
    cols: String(Math.max(10, Math.min(400, Math.round(input.cols)))),
    rows: String(Math.max(4, Math.min(200, Math.round(input.rows)))),
  });
  if (input.cwd && input.cwd.trim().length > 0) {
    params.set("cwd", input.cwd.trim());
  }
  return `ws://127.0.0.1:${input.port}/ws?${params.toString()}`;
}

export function encodeTermuxInputMessage(data: string): string {
  return JSON.stringify({ type: "input", data });
}

export function encodeTermuxResizeMessage(cols: number, rows: number): string {
  return JSON.stringify({
    type: "resize",
    cols: Math.max(10, Math.min(400, Math.round(cols))),
    rows: Math.max(4, Math.min(200, Math.round(rows))),
  });
}

export function parseTermuxServerMessage(raw: unknown): TermuxServerMessage | null {
  if (typeof raw !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    switch (record.type) {
      case "ready":
        if (
          typeof record.pid === "number" &&
          typeof record.cols === "number" &&
          typeof record.rows === "number"
        ) {
          return { type: "ready", pid: record.pid, cols: record.cols, rows: record.rows };
        }
        return null;
      case "output":
        return typeof record.data === "string" ? { type: "output", data: record.data } : null;
      case "exit":
        return typeof record.code === "number" || record.code === null
          ? { type: "exit", code: record.code }
          : null;
      case "pong":
        return { type: "pong" };
      default:
        return null;
    }
  } catch {
    return null;
  }
}

export async function probeTermuxBridgeHealth(
  port: number,
  token: string,
  timeoutMs = 700,
): Promise<TermuxBridgeHealthResponse | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(buildTermuxBridgeHealthUrl(port, token), {
      method: "GET",
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const parsed: unknown = await response.json();
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      (parsed as Record<string, unknown>).ok === true &&
      typeof (parsed as Record<string, unknown>).pid === "number" &&
      typeof (parsed as Record<string, unknown>).version === "number"
    ) {
      return parsed as TermuxBridgeHealthResponse;
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const LOCAL_TERMUX_THREAD_ID = "local-termux-shell";

export function createLocalTermuxBufferState(): TerminalBufferState {
  return nextTerminalAttachSeedState();
}

export function appendLocalTermuxOutput(
  current: TerminalBufferState,
  data: string,
): TerminalBufferState {
  return applyTerminalAttachStreamEvent(
    current,
    {
      type: "output",
      threadId: LOCAL_TERMUX_THREAD_ID,
      terminalId: DEFAULT_TERMINAL_ID,
      createdAt: new Date().toISOString(),
      data,
    },
    DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  );
}

export function clearLocalTermuxOutput(current: TerminalBufferState): TerminalBufferState {
  return applyTerminalAttachStreamEvent(
    current,
    {
      type: "cleared",
      threadId: LOCAL_TERMUX_THREAD_ID,
      terminalId: DEFAULT_TERMINAL_ID,
      createdAt: new Date().toISOString(),
    },
    DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  );
}
