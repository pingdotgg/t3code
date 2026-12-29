#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";

interface ReplayEntry {
  readonly type: "emit_inbound" | "expect_outbound" | "runtime_exit";
  readonly label?: string;
  readonly frame?: unknown;
  readonly status?: "success" | "error" | "cancelled";
  readonly error?: unknown;
}

interface ReplayTranscript {
  readonly scenario: string;
  readonly entries: ReadonlyArray<ReplayEntry>;
}

interface LogicalFrame {
  readonly kind: "notification" | "request" | "response";
  readonly method: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: unknown;
}

interface JsonRpcMessage {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: unknown;
  readonly headers?: ReadonlyArray<unknown>;
}

const encodedTranscript = process.env.T3_ACP_REPLAY_TRANSCRIPT;
const transcriptPath = process.env.T3_ACP_REPLAY_TRANSCRIPT_PATH;
const statusPath = process.env.T3_ACP_REPLAY_STATUS_PATH;
const replayWorkspace = process.env.T3_ACP_REPLAY_WORKSPACE ?? process.cwd();

if ((encodedTranscript === undefined && transcriptPath === undefined) || statusPath === undefined) {
  process.stderr.write("ACP replay requires transcript and status environment variables.\n");
  process.exit(2);
}

const replayStatusPath = statusPath;
const transcript = JSON.parse(
  transcriptPath === undefined
    ? Buffer.from(encodedTranscript ?? "", "base64").toString("utf8")
    : NodeFS.readFileSync(transcriptPath, "utf8"),
) as ReplayTranscript;
/**
 * A recording can span processes: a `runtime_exit` mid-transcript marks where
 * one agent process ended, and a respawned replay agent continues from the
 * cursor the previous one left in the status file.
 */
function resumedCursor(): number {
  try {
    const previous = JSON.parse(NodeFS.readFileSync(statusPath ?? "", "utf8")) as {
      readonly cursor?: unknown;
      readonly failure?: unknown;
    };
    const resumeAt = typeof previous.cursor === "number" ? previous.cursor : 0;
    return previous.failure === undefined &&
      transcript.entries[resumeAt - 1]?.type === "runtime_exit"
      ? resumeAt
      : 0;
  } catch {
    return 0;
  }
}
let cursor = resumedCursor();
let stopped = false;
let nextAgentRequestId = 1;
// Several requests of one method can be open at once (a prompt steer is a second
// session/prompt while the first runs), so responses pair first-in-first-out per method.
const pendingClientRequestIds = new Map<string, Array<string | number>>();
const pendingAgentRequestMethods = new Map<string, string>();

// The test reads status while this agent may still be running; rename makes each
// write atomic so a reader never sees a truncated file.
function writeStatus(failure?: unknown): void {
  const temporaryStatusPath = `${replayStatusPath}.${process.pid}.tmp`;
  NodeFS.writeFileSync(
    temporaryStatusPath,
    JSON.stringify({
      scenario: transcript.scenario,
      cursor,
      total: transcript.entries.length,
      ...(failure === undefined ? {} : { failure }),
    }),
    "utf8",
  );
  NodeFS.renameSync(temporaryStatusPath, replayStatusPath);
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .toSorted()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function expandExpectedString(value: string): string {
  return value.replaceAll("<workspace>", () => replayWorkspace);
}

function normalizeReplayBrand(value: string): string {
  return value.replaceAll("T3 Code", "Pipeline").replace(/\bT3\b/g, "Pipeline");
}

function matchesExpected(expected: unknown, actual: unknown): boolean {
  if (expected === "<any>") return true;
  if (typeof expected === "string" && typeof actual === "string") {
    const expanded = normalizeReplayBrand(expandExpectedString(expected));
    const normalizedActual = normalizeReplayBrand(actual);
    if (!expanded.includes("<any>")) return expanded === normalizedActual;
    const parts = expanded.split("<any>");
    let offset = 0;
    for (const part of parts) {
      const index = normalizedActual.indexOf(part, offset);
      if (index === -1) return false;
      offset = index + part.length;
    }
    return true;
  }
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      expected.length === actual.length &&
      expected.every((entry, index) => matchesExpected(entry, actual[index]))
    );
  }
  if (typeof expected === "object" && expected !== null) {
    if (typeof actual !== "object" || actual === null || Array.isArray(actual)) return false;
    const expectedRecord = expected as Record<string, unknown>;
    const actualRecord = actual as Record<string, unknown>;
    const expectedKeys = Object.keys(expectedRecord).toSorted();
    const actualKeys = Object.keys(actualRecord).toSorted();
    return (
      stableStringify(expectedKeys) === stableStringify(actualKeys) &&
      expectedKeys.every((key) => matchesExpected(expectedRecord[key], actualRecord[key]))
    );
  }
  return Object.is(expected, actual);
}

function stopWithFailure(detail: string, actual?: unknown): void {
  if (stopped) return;
  stopped = true;
  const entry = transcript.entries[cursor];
  const failure = {
    detail,
    cursor,
    expected: entry,
    ...(actual === undefined ? {} : { actual }),
  };
  writeStatus(failure);
  process.stderr.write(`ACP replay mismatch: ${JSON.stringify(failure)}\n`);
  process.exitCode = 1;
  process.stdin.pause();
}

function send(message: JsonRpcMessage): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function pendingClientRequestId(method: string): string | number | undefined {
  const ids = pendingClientRequestIds.get(method);
  const id = ids?.shift();
  if (ids !== undefined && ids.length === 0) pendingClientRequestIds.delete(method);
  return id;
}

function logicalIncoming(message: JsonRpcMessage): LogicalFrame | undefined {
  if (typeof message.method === "string") {
    return {
      kind:
        message.id === undefined || message.id === null || message.id === ""
          ? "notification"
          : "request",
      method: message.method,
      ...(message.params === undefined ? {} : { params: message.params }),
    };
  }
  if (message.id === undefined || message.id === null) return undefined;
  const method = pendingAgentRequestMethods.get(String(message.id));
  if (method === undefined) return undefined;
  return {
    kind: "response",
    method,
    ...(message.result === undefined ? {} : { result: message.result }),
    ...(message.error === undefined ? {} : { error: message.error }),
  };
}

function materializeInbound(value: unknown): unknown {
  if (typeof value === "string") return expandExpectedString(value);
  if (Array.isArray(value)) return value.map(materializeInbound);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, materializeInbound(entry)]),
  );
}

function inboundMessage(recorded: LogicalFrame): JsonRpcMessage | undefined {
  const frame = materializeInbound(recorded) as LogicalFrame;
  switch (frame.kind) {
    case "notification":
      return {
        jsonrpc: "2.0",
        method: frame.method,
        ...(frame.params === undefined ? {} : { params: frame.params }),
      };
    case "request": {
      const id = nextAgentRequestId;
      nextAgentRequestId += 1;
      pendingAgentRequestMethods.set(String(id), frame.method);
      return {
        jsonrpc: "2.0",
        id,
        method: frame.method,
        ...(frame.params === undefined ? {} : { params: frame.params }),
        headers: [],
      };
    }
    case "response": {
      const id = pendingClientRequestId(frame.method);
      if (id === undefined) {
        stopWithFailure(`No pending client request for ${frame.method}`, frame);
        return undefined;
      }
      return {
        jsonrpc: "2.0",
        id,
        ...(frame.result === undefined ? {} : { result: frame.result }),
        ...(frame.error === undefined ? {} : { error: frame.error }),
      };
    }
  }
}

// T3 may kill the agent after its last reply. Record the batch, including trailing
// runtime exits, before publishing any frames.
function flushInbound(): void {
  const messages: Array<JsonRpcMessage> = [];
  while (!stopped) {
    const entry = transcript.entries[cursor];
    if (entry === undefined || entry.type === "expect_outbound") break;
    if (entry.type === "runtime_exit") {
      if (entry.status !== "success" && entry.status !== "cancelled") {
        stopWithFailure(`Recorded runtime exit was ${entry.status ?? "unknown"}`, entry.error);
        break;
      }
      cursor += 1;
      // Frames after a mid-transcript exit belong to the next process.
      if (cursor < transcript.entries.length) break;
      continue;
    }
    const frame = entry.frame as LogicalFrame;
    if (
      typeof frame !== "object" ||
      frame === null ||
      !["notification", "request", "response"].includes(frame.kind) ||
      typeof frame.method !== "string"
    ) {
      stopWithFailure("Invalid emit_inbound logical ACP frame", entry.frame);
      break;
    }
    const message = inboundMessage(frame);
    if (message === undefined) break;
    messages.push(message);
    cursor += 1;
  }
  if (!stopped) writeStatus();
  messages.forEach(send);
}

function handleMessage(message: JsonRpcMessage): void {
  if (stopped) return;
  const actual = logicalIncoming(message);
  if (actual === undefined) {
    stopWithFailure("Could not identify outbound ACP frame", message);
    return;
  }
  const entry = transcript.entries[cursor];
  if (entry?.type !== "expect_outbound" || !matchesExpected(entry.frame, actual)) {
    stopWithFailure("Unexpected outbound ACP frame", actual);
    if (actual.kind === "request" && message.id !== undefined && message.id !== null) {
      send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32603, message: "ACP replay frame mismatch" },
      });
    }
    return;
  }
  if (actual.kind === "request" && message.id !== undefined && message.id !== null) {
    const pending = pendingClientRequestIds.get(actual.method) ?? [];
    pending.push(message.id);
    pendingClientRequestIds.set(actual.method, pending);
  } else if (actual.kind === "response" && message.id !== undefined && message.id !== null) {
    pendingAgentRequestMethods.delete(String(message.id));
  }
  cursor += 1;
  flushInbound();
}

flushInbound();

const input = NodeReadline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", (line) => {
  if (stopped || line.trim().length === 0) return;
  try {
    handleMessage(JSON.parse(line) as JsonRpcMessage);
  } catch (cause) {
    stopWithFailure("Failed to decode outbound ACP JSON-RPC", String(cause));
  }
});

input.on("close", () => {
  const processEnded = transcript.entries[cursor - 1]?.type === "runtime_exit";
  if (!stopped && cursor !== transcript.entries.length && !processEnded) {
    stopWithFailure("ACP replay input closed before transcript completion");
  }
});
