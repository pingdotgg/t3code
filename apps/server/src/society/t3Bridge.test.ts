import type { ApplicationProjectEvent } from "@t3tools/contracts/applicationEvent";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2ServerCommand,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import {
  t3AcpInstructions,
  t3AcpPromptWithInstructions,
  type T3AcpInstructionState,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { FakeT3Bridge } from "@t3tools/society/bridge";
import { createSocietyEngine, type SocietyEngine } from "@t3tools/society/core";
import {
  MCP_TOOLS,
  type SocietyNotification,
  type SocietyStateSnapshot,
  type Todo,
} from "@t3tools/society/protocol";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { it as effectIt } from "@effect/vitest";
import { describe, expect, it } from "vite-plus/test";

import type { ThreadLaunchInput } from "../orchestration-v2/ThreadLaunchService.ts";
import type { ThreadManagementSendInput } from "../orchestration-v2/ThreadManagementService.ts";
import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
  SOCIETY_INSTRUCTIONS_CHUNK_MAX_BYTES,
  splitUtf8Chunks,
} from "../provider/CodexDeveloperInstructions.ts";
import {
  handleSocietyApiHttp,
  handleSocietyMcpHttp,
  type SocietyHttpRequestInput,
} from "./societyHttp.ts";
import {
  createT3Bridge,
  createT3EventTranslatorState,
  translateT3DomainEvent,
  translateT3ProjectEvent,
  type T3BridgeRuntime,
  type T3BridgeServices,
} from "./t3Bridge.ts";

const utf8 = new TextEncoder();

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("Expected a value");
  return value;
}

function parseJson<T>(body: string): T {
  return JSON.parse(body) as T;
}

function longSocietyInstructions(): string {
  const line =
    "Society rule: keep the memory tree current, cite thread ids, and notify the human with one headline. 中文 émoji 🧠";
  return Array.from({ length: 60 }, (_, index) => `${index}: ${line}`).join("\n");
}

describe("Codex society instruction hook", () => {
  it("splits long society instructions into ordered application entries under the Codex cap", () => {
    const text = longSocietyInstructions();
    expect(utf8.encode(text).byteLength).toBeGreaterThan(4_500);
    expect(SOCIETY_INSTRUCTIONS_CHUNK_MAX_BYTES).toBe(3_600);
    expect(SOCIETY_INSTRUCTIONS_CHUNK_MAX_BYTES).toBeLessThan(
      CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
    );

    const entries = buildCodexAdditionalContext({ model: "gpt-5" }, false, text);
    const keys = Object.keys(entries);
    const societyKeys = keys.filter((key) => key.startsWith("society_"));
    expect(societyKeys.length).toBeGreaterThanOrEqual(2);
    expect(societyKeys).toEqual(
      societyKeys.map((_, index) => `society_${String(index + 1).padStart(2, "0")}`),
    );
    expect(keys.slice(-societyKeys.length)).toEqual(societyKeys);

    const chunks = societyKeys.map((key) => must(entries[key]));
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (const chunk of chunks) {
      expect(chunk.kind).toBe("application");
      const bytes = utf8.encode(chunk.value);
      expect(bytes.byteLength).toBeLessThanOrEqual(SOCIETY_INSTRUCTIONS_CHUNK_MAX_BYTES);
      expect(bytes.byteLength).toBeLessThanOrEqual(CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES);
      expect(decoder.decode(bytes)).toBe(chunk.value);
    }
    expect(chunks.map((chunk) => chunk.value).join("")).toBe(text);
  });

  it("adds no society entries when society instructions are absent or blank", () => {
    const absent = buildCodexAdditionalContext({ model: "gpt-5" }, true);
    const empty = buildCodexAdditionalContext({ model: "gpt-5" }, true, "");
    const blank = buildCodexAdditionalContext({ model: "gpt-5" }, true, "  \n\t  ");
    for (const entries of [absent, empty, blank]) {
      expect(Object.keys(entries).some((key) => key.startsWith("society_"))).toBe(false);
      expect(entries["t3_code_runtime"]).toBeDefined();
    }
  });

  it("never splits a multi-byte code point across chunks", () => {
    const text = "aé中🧠".repeat(500);
    const chunks = splitUtf8Chunks(text, 101);
    expect(chunks.length).toBeGreaterThan(1);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (const chunk of chunks) {
      const bytes = utf8.encode(chunk);
      expect(bytes.byteLength).toBeLessThanOrEqual(101);
      expect(decoder.decode(bytes)).toBe(chunk);
    }
    expect(chunks.join("")).toBe(text);
  });
});

const ACP_BASE_STATE: T3AcpInstructionState = {
  interactionMode: "default",
  hasT3Mcp: true,
  hasDeviceTools: false,
  hasBrowserTools: false,
};

describe("ACP society instruction hook", () => {
  it("includes society instructions in the instruction block", () => {
    const society = "SOCIETY OF AGENTS\nYou are the master agent.";
    const withSociety = t3AcpInstructions({
      ...ACP_BASE_STATE,
      societyInstructions: `\n${society}\n`,
    });
    expect(withSociety.endsWith(society)).toBe(true);
    expect(withSociety).toContain(society);

    const without = t3AcpInstructions(ACP_BASE_STATE);
    expect(without).not.toContain("SOCIETY OF AGENTS");
    expect(t3AcpInstructions({ ...ACP_BASE_STATE, societyInstructions: "  \n" })).toBe(without);
  });

  it("re-injects instructions when society instructions change and skips them when unchanged", () => {
    const prompt = "Do the task.";
    const stateA: T3AcpInstructionState = {
      ...ACP_BASE_STATE,
      societyInstructions: "MEMORY TREE: root",
    };
    const stateB: T3AcpInstructionState = {
      ...ACP_BASE_STATE,
      societyInstructions: "MEMORY TREE: root\nbranch added",
    };
    const noSociety: T3AcpInstructionState = { ...ACP_BASE_STATE };

    const first = t3AcpPromptWithInstructions({ prompt, state: stateA });
    expect(first).toContain("<user_request>\nDo the task.\n</user_request>");
    expect(first).toContain("MEMORY TREE: root");

    expect(t3AcpPromptWithInstructions({ prompt, state: stateA, previousState: stateA })).toBe(
      prompt,
    );
    expect(
      t3AcpPromptWithInstructions({ prompt, state: noSociety, previousState: noSociety }),
    ).toBe(prompt);

    const changed = t3AcpPromptWithInstructions({ prompt, state: stateB, previousState: stateA });
    expect(changed).not.toBe(prompt);
    expect(changed).toContain("MEMORY TREE: root\nbranch added");
    expect(changed).toContain("[T3 Code ");

    const added = t3AcpPromptWithInstructions({ prompt, state: stateA, previousState: noSociety });
    expect(added).toContain("MEMORY TREE: root");

    const removed = t3AcpPromptWithInstructions({
      prompt,
      state: noSociety,
      previousState: stateA,
    });
    expect(removed).not.toBe(prompt);
    expect(removed).not.toContain("MEMORY TREE: root");
  });
});

interface SocietyHarness {
  readonly engine: SocietyEngine;
  readonly masterId: string;
  readonly masterThreadId: string;
  readonly masterToken: string;
}

async function setupSociety(): Promise<SocietyHarness> {
  const bridge = new FakeT3Bridge({
    dataDir: "",
    mcpBaseUrl: "http://127.0.0.1:3773/mcp/base",
  });
  const engine = createSocietyEngine({
    bridge,
    dbPath: ":memory:",
    unassignedSweepIntervalMs: 0,
  });
  await engine.start();
  const master = must(engine.registry.findMaster());
  return {
    engine,
    masterId: master.id,
    masterThreadId: master.t3_thread_id,
    masterToken: engine.registry.ensureToken(master.id),
  };
}

function mcpRequest(input: {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string | undefined>>;
  readonly body?: unknown;
}): SocietyHttpRequestInput {
  return {
    method: input.method ?? "POST",
    pathname: "/mcp/base",
    searchParams: new URLSearchParams(),
    headers: input.headers ?? {},
    bodyText: input.body === undefined ? "" : JSON.stringify(input.body),
  };
}

function apiRequest(
  method: string,
  pathname: string,
  body?: unknown,
  headers: Readonly<Record<string, string | undefined>> = {},
): SocietyHttpRequestInput {
  return {
    method,
    pathname,
    searchParams: new URLSearchParams(),
    headers,
    bodyText: body === undefined ? "" : JSON.stringify(body),
  };
}

interface McpToolResult {
  readonly isError?: boolean;
  readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
  readonly structuredContent?: unknown;
}

interface McpToolDefinition {
  readonly name: string;
  readonly inputSchema: {
    readonly properties?: Readonly<Record<string, unknown>>;
  };
}

describe("society MCP HTTP handler", () => {
  it("rejects browser origins with 403", async () => {
    const { engine, masterToken } = await setupSociety();
    try {
      const response = await handleSocietyMcpHttp(
        engine,
        mcpRequest({
          headers: { origin: "https://example.test", authorization: `Bearer ${masterToken}` },
          body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
        }),
      );
      expect(response.status).toBe(403);
      expect(parseJson<{ error?: { code?: number } }>(response.body).error?.code).toBe(-32000);
    } finally {
      await engine.stop();
    }
  });

  it("rejects missing and invalid bearer tokens with 401 and WWW-Authenticate", async () => {
    const { engine } = await setupSociety();
    try {
      const body = { jsonrpc: "2.0", id: 1, method: "tools/list" };
      const missing = await handleSocietyMcpHttp(engine, mcpRequest({ body }));
      expect(missing.status).toBe(401);
      expect(missing.headers["www-authenticate"]).toBe("Bearer");
      expect(missing.headers["content-type"]).toBe("application/json; charset=utf-8");

      const invalid = await handleSocietyMcpHttp(
        engine,
        mcpRequest({ headers: { authorization: "Bearer not-a-real-token" }, body }),
      );
      expect(invalid.status).toBe(401);
      expect(invalid.headers["www-authenticate"]).toBe("Bearer");
      expect(parseJson<{ error?: { message?: string } }>(invalid.body).error?.message).toContain(
        "Unknown or revoked agent token",
      );
    } finally {
      await engine.stop();
    }
  });

  it("serves initialize, tools/list, notify_human and rejects send to human", async () => {
    const { engine, masterToken } = await setupSociety();
    try {
      const auth = { authorization: `Bearer ${masterToken}` };

      const init = await handleSocietyMcpHttp(
        engine,
        mcpRequest({
          headers: auth,
          body: {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "test", version: "1" },
            },
          },
        }),
      );
      expect(init.status).toBe(200);
      const initBody = parseJson<{
        result: {
          protocolVersion: string;
          capabilities: { tools: { listChanged: boolean } };
          serverInfo: { name: string; version: string };
        };
      }>(init.body);
      expect(initBody.result.protocolVersion).toBe("2025-06-18");
      expect(initBody.result.capabilities).toEqual({ tools: { listChanged: false } });
      expect(initBody.result.serverInfo).toEqual({ name: "base", version: "1.0.0" });

      const list = await handleSocietyMcpHttp(
        engine,
        mcpRequest({ headers: auth, body: { jsonrpc: "2.0", id: 2, method: "tools/list" } }),
      );
      expect(list.status).toBe(200);
      const tools = parseJson<{ result: { tools: ReadonlyArray<McpToolDefinition> } }>(list.body)
        .result.tools;
      expect(tools).toHaveLength(21);
      expect(tools.map((tool) => tool.name)).toEqual(MCP_TOOLS.map((tool) => tool.name));
      const notifyHuman = must(tools.find((tool) => tool.name === "notify_human"));
      expect(notifyHuman.inputSchema.properties?.["body"]).toBeUndefined();
      expect(Object.keys(notifyHuman.inputSchema.properties ?? {})).toEqual(["kind", "headline"]);

      const notify = await handleSocietyMcpHttp(
        engine,
        mcpRequest({
          headers: auth,
          body: {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "notify_human",
              arguments: { kind: "done", headline: "Regression suite is green" },
            },
          },
        }),
      );
      expect(notify.status).toBe(200);
      const notifyResult = parseJson<{ result: McpToolResult }>(notify.body).result;
      expect(notifyResult.isError).toBeUndefined();
      const notification = must(
        (notifyResult.structuredContent as { notification?: SocietyNotification } | undefined)
          ?.notification,
      );
      expect(notification.kind).toBe("done");
      expect(notification.headline).toBe("Regression suite is green");
      expect(notification.dismissed_at).toBeNull();
      expect(engine.notifications.listActive().map((active) => active.id)).toContain(
        notification.id,
      );

      const send = await handleSocietyMcpHttp(
        engine,
        mcpRequest({
          headers: auth,
          body: {
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "send", arguments: { to: "human", body: "hello" } },
          },
        }),
      );
      expect(send.status).toBe(200);
      const sendResult = parseJson<{ result: McpToolResult }>(send.body).result;
      expect(sendResult.isError).toBe(true);
      expect(sendResult.content?.[0]?.text).toContain("notify_human");
    } finally {
      await engine.stop();
    }
  });
});

describe("society API HTTP handler", () => {
  it("returns the state snapshot with a bootstrapped master", async () => {
    const { engine } = await setupSociety();
    try {
      const response = await handleSocietyApiHttp(engine, apiRequest("GET", "/api/society/state"));
      expect(response.status).toBe(200);
      expect(response.headers["content-type"]).toBe("application/json; charset=utf-8");
      const snapshot = parseJson<SocietyStateSnapshot>(response.body);
      expect(snapshot.master?.address).toBe("master");
      expect(snapshot.master?.kind).toBe("master");
      expect(snapshot.agents.map((agent) => agent.address)).toContain("master");
    } finally {
      await engine.stop();
    }
  });

  it("adds a to-do and dismisses notifications through POST routes", async () => {
    const { engine, masterId, masterThreadId } = await setupSociety();
    try {
      const add = await handleSocietyApiHttp(
        engine,
        apiRequest("POST", "/api/society/todos/add", {
          title: "Cover the upgrade",
          body: "Write regression tests for the society hooks",
        }),
      );
      expect(add.status).toBe(200);
      const todo = parseJson<{ todo: Todo }>(add.body).todo;
      expect(todo.title).toBe("Cover the upgrade");
      expect(todo.body).toBe("Write regression tests for the society hooks");
      expect(todo.state).toBe("open");
      expect(todo.created_by).toBe("human");

      const afterAdd = parseJson<SocietyStateSnapshot>(
        (await handleSocietyApiHttp(engine, apiRequest("GET", "/api/society/state"))).body,
      );
      expect(afterAdd.todos.map((row) => row.id)).toContain(todo.id);

      const notification = engine.notifications.notifyHuman(masterId, {
        kind: "fyi",
        headline: "Dismiss me",
      });
      expect(engine.notifications.listActive().map((row) => row.id)).toContain(notification.id);

      const dismiss = await handleSocietyApiHttp(
        engine,
        apiRequest("POST", "/api/society/notifications/dismiss", { id: notification.id }),
      );
      expect(dismiss.status).toBe(200);
      const dismissed = parseJson<{ notification: SocietyNotification }>(dismiss.body).notification;
      expect(dismissed.id).toBe(notification.id);
      expect(dismissed.dismissed_at).not.toBeNull();
      expect(engine.notifications.listActive().map((row) => row.id)).not.toContain(notification.id);

      const afterDismiss = parseJson<SocietyStateSnapshot>(
        (await handleSocietyApiHttp(engine, apiRequest("GET", "/api/society/state"))).body,
      );
      expect(afterDismiss.notifications.map((row) => row.id)).not.toContain(notification.id);

      const byThread = engine.notifications.notifyHuman(masterId, {
        kind: "blocked",
        headline: "Waiting on a decision",
      });
      const dismissThread = await handleSocietyApiHttp(
        engine,
        apiRequest("POST", "/api/society/notifications/dismiss", { threadId: masterThreadId }),
      );
      expect(dismissThread.status).toBe(200);
      expect(parseJson<{ dismissed: number }>(dismissThread.body).dismissed).toBe(1);
      expect(engine.notifications.listActive().map((row) => row.id)).not.toContain(byThread.id);
    } finally {
      await engine.stop();
    }
  });
});

const EVENT_TIME = DateTime.makeUnsafe("2026-01-01T12:00:00.000Z");
const EVENT_TIME_ISO = "2026-01-01T12:00:00.000Z";
const THREAD_ID = ThreadId.make("thr_bridge");
const RUN_ID = RunId.make("run_bridge");

function makeRun(status: OrchestrationV2Run["status"]): OrchestrationV2Run {
  return {
    id: RUN_ID,
    threadId: THREAD_ID,
    status,
  } as unknown as OrchestrationV2Run;
}

function makeEvent(
  type: OrchestrationV2DomainEvent["type"],
  payload: unknown,
  overrides: {
    readonly threadId?: ThreadId;
    readonly runId?: RunId;
    readonly occurredAt?: DateTime.Utc;
  } = {},
): OrchestrationV2DomainEvent {
  return {
    id: EventId.make("evt_bridge"),
    threadId: overrides.threadId ?? THREAD_ID,
    ...(overrides.runId === undefined ? {} : { runId: overrides.runId }),
    occurredAt: overrides.occurredAt ?? EVENT_TIME,
    type,
    payload,
  } as unknown as OrchestrationV2DomainEvent;
}

function makeTurnItem(
  type: "assistant_message" | "reasoning" | "user_message" | "error",
  fields: Readonly<Record<string, unknown>>,
): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make("item_bridge"),
    threadId: THREAD_ID,
    runId: RUN_ID,
    type,
    ...fields,
  } as unknown as OrchestrationV2TurnItem;
}

function pullRequestLink(
  options: {
    readonly url?: string;
    readonly state?: "open" | "closed" | "merged";
    readonly isDraft?: boolean;
    readonly snapshot?: "none";
  } = {},
): ThreadPullRequestLink {
  const snapshot =
    options.snapshot === "none"
      ? null
      : {
          state: options.state ?? "open",
          isDraft: options.isDraft ?? false,
        };
  return {
    host: "github.com",
    repository: "acme/alpha",
    number: 7,
    url: options.url ?? "https://github.com/acme/alpha/pull/7",
    source: "agent",
    linkedAt: EVENT_TIME_ISO,
    snapshot,
    stack: null,
  } as unknown as ThreadPullRequestLink;
}

describe("T3 event translation", () => {
  it("turns streaming turn items into deltas and run lifecycle into turn events", () => {
    const state = createT3EventTranslatorState();

    expect(translateT3DomainEvent(makeEvent("run.created", makeRun("running")), state)).toEqual([
      { type: "turn.started", threadId: THREAD_ID, turnId: RUN_ID, ts: EVENT_TIME_ISO },
    ]);
    expect(translateT3DomainEvent(makeEvent("run.updated", makeRun("running")), state)).toEqual([]);

    expect(
      translateT3DomainEvent(
        makeEvent("turn-item.updated", makeTurnItem("assistant_message", { text: "Hello" })),
        state,
      ),
    ).toEqual([
      {
        type: "turn.delta",
        threadId: THREAD_ID,
        turnId: RUN_ID,
        kind: "text",
        text: "Hello",
        ts: EVENT_TIME_ISO,
      },
    ]);
    expect(
      translateT3DomainEvent(
        makeEvent("turn-item.updated", makeTurnItem("assistant_message", { text: "Hello world" })),
        state,
      ),
    ).toEqual([
      {
        type: "turn.delta",
        threadId: THREAD_ID,
        turnId: RUN_ID,
        kind: "text",
        text: " world",
        ts: EVENT_TIME_ISO,
      },
    ]);
    expect(
      translateT3DomainEvent(
        makeEvent("turn-item.updated", makeTurnItem("assistant_message", { text: "Hello world" })),
        state,
      ),
    ).toEqual([]);

    expect(
      translateT3DomainEvent(
        makeEvent("turn-item.updated", makeTurnItem("reasoning", { text: "Plan" })),
        state,
      ),
    ).toEqual([
      {
        type: "turn.delta",
        threadId: THREAD_ID,
        turnId: RUN_ID,
        kind: "thought",
        text: "Plan",
        ts: EVENT_TIME_ISO,
      },
    ]);
    expect(
      translateT3DomainEvent(
        makeEvent("turn-item.updated", makeTurnItem("reasoning", { text: "Plan more" })),
        state,
      ),
    ).toEqual([
      {
        type: "turn.delta",
        threadId: THREAD_ID,
        turnId: RUN_ID,
        kind: "thought",
        text: " more",
        ts: EVENT_TIME_ISO,
      },
    ]);

    expect(
      translateT3DomainEvent(
        makeEvent(
          "turn-item.updated",
          makeTurnItem("user_message", {
            messageId: MessageId.make("msg_bridge"),
            text: "Please continue",
          }),
        ),
        state,
      ),
    ).toEqual([
      {
        type: "user.message",
        threadId: THREAD_ID,
        messageId: MessageId.make("msg_bridge"),
        text: "Please continue",
        ts: EVENT_TIME_ISO,
      },
    ]);

    expect(translateT3DomainEvent(makeEvent("run.updated", makeRun("completed")), state)).toEqual([
      {
        type: "turn.completed",
        threadId: THREAD_ID,
        turnId: RUN_ID,
        finalText: "Hello world",
        status: "completed",
        ts: EVENT_TIME_ISO,
      },
    ]);
    expect(translateT3DomainEvent(makeEvent("run.updated", makeRun("completed")), state)).toEqual(
      [],
    );
  });

  it("reports failed runs with the recorded provider error", () => {
    const state = createT3EventTranslatorState();
    translateT3DomainEvent(makeEvent("run.created", makeRun("running")), state);
    expect(
      translateT3DomainEvent(
        makeEvent(
          "turn-item.updated",
          makeTurnItem("error", {
            failure: {
              class: "provider_error",
              message: "Rate limited",
              code: null,
              retryable: true,
            },
          }),
        ),
        state,
      ),
    ).toEqual([]);
    expect(translateT3DomainEvent(makeEvent("run.updated", makeRun("failed")), state)).toEqual([
      {
        type: "turn.completed",
        threadId: THREAD_ID,
        turnId: RUN_ID,
        finalText: "",
        status: "failed",
        error: "Rate limited",
        ts: EVENT_TIME_ISO,
      },
    ]);
  });

  it("maps runtime requests, thread lifecycle and pull request events", () => {
    const pending = {
      id: RuntimeRequestId.make("req_bridge"),
      status: "pending",
      kind: "approval",
    } as unknown as OrchestrationV2RuntimeRequest;
    expect(translateT3DomainEvent(makeEvent("runtime-request.updated", pending))).toEqual([
      {
        type: "request.pending",
        threadId: THREAD_ID,
        requestId: RuntimeRequestId.make("req_bridge"),
        summary: "Waiting for a person: approval",
        ts: EVENT_TIME_ISO,
      },
    ]);
    const resolved = {
      ...pending,
      status: "resolved",
    } as unknown as OrchestrationV2RuntimeRequest;
    expect(translateT3DomainEvent(makeEvent("runtime-request.updated", resolved))).toEqual([
      {
        type: "request.resolved",
        threadId: THREAD_ID,
        requestId: RuntimeRequestId.make("req_bridge"),
        ts: EVENT_TIME_ISO,
      },
    ]);

    expect(translateT3DomainEvent(makeEvent("thread.settled", {}))).toEqual([
      { type: "thread.settled", threadId: THREAD_ID, settled: true, ts: EVENT_TIME_ISO },
    ]);
    expect(translateT3DomainEvent(makeEvent("thread.unsettled", {}))).toEqual([
      { type: "thread.settled", threadId: THREAD_ID, settled: false, ts: EVENT_TIME_ISO },
    ]);
    expect(translateT3DomainEvent(makeEvent("thread.deleted", {}))).toEqual([
      { type: "thread.deleted", threadId: THREAD_ID, ts: EVENT_TIME_ISO },
    ]);

    const mergedLink = pullRequestLink({ state: "merged" });
    expect(
      translateT3DomainEvent(makeEvent("thread.pull-request-link-updated", mergedLink)),
    ).toEqual([
      {
        type: "pr.updated",
        threadId: THREAD_ID,
        prUrl: mergedLink.url,
        prState: "merged",
        ts: EVENT_TIME_ISO,
      },
    ]);

    const draftLink = pullRequestLink({
      state: "open",
      isDraft: true,
      url: "https://github.com/acme/alpha/pull/8",
    });
    const syncedThread = {
      id: THREAD_ID,
      projectId: ProjectId.make("proj_bridge"),
      pullRequests: [mergedLink, draftLink, pullRequestLink({ snapshot: "none" })],
    } as unknown as OrchestrationV2AppThread;
    expect(translateT3DomainEvent(makeEvent("thread.pull-request-synced", syncedThread))).toEqual([
      {
        type: "pr.synced",
        threadId: THREAD_ID,
        pullRequests: [
          { url: mergedLink.url, state: "merged" },
          { url: draftLink.url, state: "draft" },
        ],
        ts: EVENT_TIME_ISO,
      },
    ]);

    expect(translateT3DomainEvent(makeEvent("thread.metadata-updated", {}))).toEqual([]);
  });

  it("translates project created, deleted and metadata events", () => {
    const created = {
      sequence: 1,
      eventId: EventId.make("evt_proj"),
      aggregateKind: "project",
      aggregateId: ProjectId.make("proj_bridge"),
      occurredAt: EVENT_TIME_ISO,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: ProjectId.make("proj_bridge"),
        title: "Alpha",
        workspaceRoot: "/tmp/alpha",
        repositoryIdentity: { canonicalKey: "github.com/acme/alpha" },
        defaultModelSelection: null,
        scripts: [],
        createdAt: EVENT_TIME_ISO,
        updatedAt: EVENT_TIME_ISO,
      },
    } as unknown as ApplicationProjectEvent;
    expect(translateT3ProjectEvent(created)).toEqual({
      type: "project.created",
      project: {
        id: ProjectId.make("proj_bridge"),
        title: "Alpha",
        workspaceRoot: "/tmp/alpha",
        isGit: true,
        createdAt: EVENT_TIME_ISO,
      },
      ts: EVENT_TIME_ISO,
    });

    const deleted = {
      ...created,
      type: "project.deleted",
      payload: { projectId: ProjectId.make("proj_bridge"), deletedAt: EVENT_TIME_ISO },
    } as unknown as ApplicationProjectEvent;
    expect(translateT3ProjectEvent(deleted)).toEqual({
      type: "project.deleted",
      projectId: ProjectId.make("proj_bridge"),
      ts: EVENT_TIME_ISO,
    });

    const metaUpdated = {
      ...created,
      type: "project.meta-updated",
    } as unknown as ApplicationProjectEvent;
    expect(translateT3ProjectEvent(metaUpdated)).toEqual({
      type: "project.updated",
      projectId: ProjectId.make("proj_bridge"),
      title: "Alpha",
      workspaceRoot: "/tmp/alpha",
      isGit: true,
      ts: EVENT_TIME_ISO,
    });

    const nonMutableMetaUpdated = {
      ...created,
      type: "project.meta-updated",
      payload: {
        projectId: ProjectId.make("proj_bridge"),
        updatedAt: EVENT_TIME_ISO,
      },
    } as unknown as ApplicationProjectEvent;
    expect(translateT3ProjectEvent(nonMutableMetaUpdated)).toBeNull();
  });
});

class TestBridgeFailure extends Schema.TaggedError<TestBridgeFailure>()("TestBridgeFailure", {
  message: Schema.String,
}) {}

interface BridgeHarness {
  readonly runtime: T3BridgeRuntime;
  readonly port: { current: number };
  readonly launched: ThreadLaunchInput[];
  readonly sent: ThreadManagementSendInput[];
  readonly dispatched: OrchestrationV2ServerCommand[];
  readonly projectShell: {
    readonly id: ProjectId;
    readonly title: string;
    readonly workspaceRoot: string;
    readonly repositoryIdentity: { readonly canonicalKey: string } | null;
    readonly createdAt: string;
  };
  readonly appThread: OrchestrationV2AppThread;
}

function setupBridge(
  host = "0.0.0.0",
  options: {
    readonly providers?: ReadonlyArray<ServerProvider>;
    readonly defaultModelSelection?: ModelSelection | null;
    readonly listShellsError?: TestBridgeFailure;
    readonly isNonGitProject?: (projectId: ProjectId) => Effect.Effect<boolean>;
    readonly fileSystem?: Pick<FileSystem.FileSystem, "stat" | "access">;
    readonly closeThread?: (input: {
      readonly action: "settle" | "archive";
      readonly threadId: ThreadId;
      readonly commandId: CommandId;
      readonly byOwnAgent: boolean;
    }) => Effect.Effect<
      { readonly sequence: number } | { readonly settlesWhenTurnEnds: true },
      TestBridgeFailure
    >;
    readonly latestThreadSequence?: number;
    readonly onThreadStream?: (input?: { readonly afterSequence?: number }) => void;
    readonly projectShellOverrides?: Partial<{
      readonly workspaceRoot: string;
      readonly repositoryIdentity: { readonly canonicalKey: string } | null;
    }>;
  } = {},
): BridgeHarness {
  const port = { current: 0 };
  const launched: ThreadLaunchInput[] = [];
  const sent: ThreadManagementSendInput[] = [];
  const dispatched: OrchestrationV2ServerCommand[] = [];
  const projectShell = {
    id: ProjectId.make("proj_bridge"),
    title: "Alpha",
    workspaceRoot: options.projectShellOverrides?.workspaceRoot ?? "/tmp/alpha",
    repositoryIdentity:
      options.projectShellOverrides?.repositoryIdentity !== undefined
        ? options.projectShellOverrides.repositoryIdentity
        : { canonicalKey: "github.com/acme/alpha" },
    createdAt: "2026-01-02T00:00:00.000Z",
  };
  const appThread = {
    id: ThreadId.make("thr_bridge"),
    projectId: ProjectId.make("proj_bridge"),
    title: "Specialist",
    branch: "society/specialist",
    worktreePath: "/tmp/alpha/.worktrees/thr_bridge",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5",
      options: [{ id: "effort", value: "high" }],
    },
    pullRequests: [],
    settledOverride: null,
    settledAt: null,
    updatedAt: DateTime.makeUnsafe("2026-01-03T00:00:00.000Z"),
  } as unknown as OrchestrationV2AppThread;

  const services = {
    context: Context.empty(),
    config: { stateDir: "/tmp/society-state", host, cwd: "/tmp/alpha" },
    managedProjectFolders: {
      ensureScratchProject: Effect.succeed({ projectId: ProjectId.make("proj_scratch") }),
    },
    projectService: {
      listShells: () =>
        options.listShellsError
          ? Effect.fail(options.listShellsError)
          : Effect.succeed([projectShell]),
      getShell: (projectId: ProjectId) =>
        Effect.succeed(projectId === projectShell.id ? Option.some(projectShell) : Option.none()),
    },
    projectionStore: {
      findThread: (threadId: ThreadId) =>
        Effect.succeed(threadId === appThread.id ? appThread : null),
    },
    threadLaunch: {
      launch: (input: ThreadLaunchInput) => {
        launched.push(input);
        return Effect.succeed({ projection: { thread: appThread } });
      },
      ...(options.isNonGitProject ? { isNonGitProject: options.isNonGitProject } : {}),
    },
    threadManagement: {
      dispatch: (command: OrchestrationV2ServerCommand) => {
        dispatched.push(command);
        return Effect.void;
      },
      ...(options.closeThread ? { closeThread: options.closeThread } : {}),
      sendToThread: (input: ThreadManagementSendInput) => {
        sent.push(input);
        return Effect.void;
      },
    },
    eventSink: {
      latestSequence: () => Effect.succeed(options.latestThreadSequence ?? 0),
      stream: (input?: { readonly afterSequence?: number }) => {
        options.onThreadStream?.(input);
        return Stream.empty;
      },
    },
    eventStore: {
      latestApplicationSequence: Effect.succeed(0),
      streamApplicationEvents: () => Stream.empty,
    },
    serverSettings: {
      getSettings: Effect.succeed({
        defaultModelSelection: options.defaultModelSelection ?? null,
      }),
    },
    providerRegistry: {
      getProviders: Effect.succeed(options.providers ?? []),
    },
    idAllocator: {
      allocate: {
        command: () => Effect.succeed(CommandId.make("cmd_bridge")),
        message: () => Effect.succeed(MessageId.make("msg_bridge")),
      },
    },
    ...(options.fileSystem === undefined
      ? {}
      : { fileSystem: options.fileSystem as unknown as FileSystem.FileSystem }),
    port,
  } as unknown as T3BridgeServices;

  return {
    runtime: createT3Bridge(services),
    port,
    launched,
    sent,
    dispatched,
    projectShell,
    appThread,
  };
}

describe("createT3Bridge", () => {
  it("publishes the bound port through mcpBaseUrl and maps projects", async () => {
    const { runtime, port, projectShell } = setupBridge();
    const { bridge } = runtime;
    expect(bridge.dataDir).toBe("/tmp/society-state");
    expect(port.current).toBe(0);
    expect(bridge.mcpBaseUrl()).toBeNull();

    runtime.setBoundPort(4321);
    expect(port.current).toBe(4321);
    expect(bridge.mcpBaseUrl()).toBe("http://127.0.0.1:4321/mcp/base");

    const projects = await bridge.listProjects();
    expect(projects).toEqual([
      {
        id: projectShell.id,
        title: "Alpha",
        workspaceRoot: "/tmp/alpha",
        isGit: true,
        createdAt: "2026-01-02T00:00:00.000Z",
      },
    ]);
    expect(await bridge.getProject(projectShell.id)).toEqual(must(projects[0]));
    expect(await bridge.getProject("proj_missing")).toBeNull();
  });

  it("normalizes wildcard and IPv6 bind hosts into the MCP URL", () => {
    const wildcard = setupBridge("::");
    wildcard.runtime.setBoundPort(4321);
    expect(wildcard.runtime.bridge.mcpBaseUrl()).toBe("http://127.0.0.1:4321/mcp/base");

    const ipv6 = setupBridge("::1");
    ipv6.runtime.setBoundPort(4321);
    expect(ipv6.runtime.bridge.mcpBaseUrl()).toBe("http://[::1]:4321/mcp/base");
  });

  it("launches a worktree thread with the requested model and strategy", async () => {
    const { runtime, launched, projectShell } = setupBridge();
    const thread = await runtime.bridge.launchThread({
      projectId: projectShell.id,
      title: "Specialist",
      modelSelection: {
        providerInstanceId: "codex",
        model: "gpt-5",
        options: { effort: "high" },
      },
      workspaceStrategy: { type: "worktree", branch: "society/specialist" },
      initialMessage: "Do the work",
    });

    const input = must(launched[0]);
    expect(input.commandId).toBe(CommandId.make("cmd_bridge"));
    expect(input.projectId).toBe(projectShell.id);
    expect(input.title).toBe("Specialist");
    expect(input.titleRenamed).toBe(true);
    expect(input.modelSelection).toEqual({
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5",
      options: [{ id: "effort", value: "high" }],
    });
    expect(input.runtimeMode).toBe("full-access");
    expect(input.interactionMode).toBe("default");
    expect(input.workspaceStrategy).toEqual({
      type: "worktree",
      baseRef: "HEAD",
      branch: "society/specialist",
      startFromOrigin: false,
    });
    expect(input.initialMessage).toEqual({ text: "Do the work", attachments: [] });
    expect(input.createdBy).toBe("system");
    expect(input.creationSource).toBe("server");

    expect(thread).toEqual({
      id: ThreadId.make("thr_bridge"),
      projectId: projectShell.id,
      title: "Specialist",
      cwd: "/tmp/alpha/.worktrees/thr_bridge",
      branch: "society/specialist",
      worktreePath: "/tmp/alpha/.worktrees/thr_bridge",
      settled: false,
      modelSelection: {
        providerInstanceId: "codex",
        model: "gpt-5",
        options: { effort: "high" },
      },
      prUrl: null,
      prState: null,
      updatedAt: "2026-01-03T00:00:00.000Z",
    });
  });

  it("sends queued and steered turns with the right attribution", async () => {
    const { runtime, sent, appThread } = setupBridge();
    const { bridge } = runtime;

    await bridge.sendTurn({ threadId: appThread.id, text: "Hello", delivery: "queue" });
    await bridge.sendTurn({
      threadId: appThread.id,
      text: "Steer it",
      delivery: "steer",
      senderThreadId: "thr_sender",
    });

    expect(sent).toHaveLength(2);
    expect(must(sent[0])).toEqual({
      projectId: appThread.projectId,
      commandId: CommandId.make("cmd_bridge"),
      threadId: appThread.id,
      messageId: MessageId.make("msg_bridge"),
      text: "Hello",
      attachments: [],
      mode: "queue",
      createdBy: "system",
      creationSource: "server",
    });
    const steered = must(sent[1]);
    expect(steered.mode).toBe("steer");
    expect(steered.senderThreadId).toBe(ThreadId.make("thr_sender"));
    expect(steered.createdBy).toBe("agent");
    expect(steered.text).toBe("Steer it");

    await expect(
      bridge.sendTurn({ threadId: "thr_missing", text: "Nope", delivery: "queue" }),
    ).rejects.toThrow("Thread thr_missing was not found.");
  });

  it("dispatches interrupt and settle commands to thread management", async () => {
    const { runtime, dispatched } = setupBridge();
    const { bridge } = runtime;
    const threadId = ThreadId.make("thr_bridge");

    await bridge.interruptThread(threadId);
    await bridge.settleThread(threadId, true);
    await bridge.settleThread(threadId, false);

    expect(dispatched).toHaveLength(3);
    expect(must(dispatched[0])).toEqual({
      type: "thread.stop",
      commandId: CommandId.make("cmd_bridge"),
      threadId,
      reason: "Stopped by the society",
    });
    expect(must(dispatched[1])).toEqual({
      type: "thread.settle",
      commandId: CommandId.make("cmd_bridge"),
      threadId,
    });
    expect(must(dispatched[2])).toEqual({
      type: "thread.unsettle",
      commandId: CommandId.make("cmd_bridge"),
      threadId,
      reason: "user",
    });
  });

  it("reads enriched models from ProviderRegistry including Antigravity Neon, option IDs, and prefers isDefault on fallback launch", async () => {
    const providers = [
      {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        driver: "claudeAgent",
        displayName: "Claude",
        enabled: true,
        installed: true,
        status: "error",
        auth: { status: "unauthenticated" },
        models: [
          {
            slug: "claude-sonnet-4-6",
            name: "Claude Sonnet 4.6",
            isCustom: false,
            isDefault: true,
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Effort",
                  type: "select",
                  currentValue: "high",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "high", label: "High", isDefault: true },
                  ],
                },
              ],
            },
          },
        ],
      },
      {
        instanceId: ProviderInstanceId.make("antigravity"),
        driver: "antigravity",
        displayName: "Antigravity",
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        models: [
          {
            slug: "gemini-4-carbon",
            name: "Gemini Carbon",
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "thought_level",
                  label: "Thinking Level",
                  type: "select",
                  role: "reasoning",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "high", label: "High", isDefault: true },
                  ],
                },
              ],
            },
          },
          {
            slug: "gemini-4-neon",
            name: "Gemini Neon",
            isCustom: false,
            isDefault: true,
            capabilities: {
              optionDescriptors: [
                {
                  id: "thought_level",
                  label: "Thinking Level",
                  type: "select",
                  role: "reasoning",
                  currentValue: "high",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High", isDefault: true },
                    { id: "xhigh", label: "Extra High" },
                  ],
                },
              ],
            },
          },
        ],
      },
      {
        instanceId: ProviderInstanceId.make("codex"),
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        status: "warning",
        modelsRetained: true,
        auth: { status: "authenticated" },
        models: [
          {
            slug: "gpt-5.4",
            name: "GPT-5.4",
            isCustom: false,
            isDefault: true,
            capabilities: {
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning",
                  type: "select",
                  currentValue: "high",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "high", label: "High", isDefault: true },
                    { id: "xhigh", label: "Extra High" },
                  ],
                },
              ],
            },
          },
        ],
      },
    ] as unknown as ReadonlyArray<ServerProvider>;

    const { runtime, launched, dispatched, projectShell } = setupBridge("0.0.0.0", { providers });
    const { bridge } = runtime;

    const available = await bridge.listAvailableModels();
    expect(available).toEqual([
      {
        providerInstanceId: "claudeAgent",
        driver: "claudeAgent",
        displayName: "Claude",
        available: false,
        models: [
          {
            slug: "claude-sonnet-4-6",
            label: "Claude Sonnet 4.6",
            isDefault: true,
            effortOptionId: "effort",
            defaultEffort: "high",
            efforts: ["low", "high"],
          },
        ],
      },
      {
        providerInstanceId: "antigravity",
        driver: "antigravity",
        displayName: "Antigravity",
        available: true,
        models: [
          {
            slug: "gemini-4-carbon",
            label: "Gemini Carbon",
            effortOptionId: "thought_level",
            defaultEffort: "high",
            efforts: ["low", "high"],
          },
          {
            slug: "gemini-4-neon",
            label: "Gemini Neon",
            isDefault: true,
            effortOptionId: "thought_level",
            defaultEffort: "high",
            efforts: ["low", "medium", "high", "xhigh"],
          },
        ],
      },
      {
        providerInstanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        available: true,
        models: [
          {
            slug: "gpt-5.4",
            label: "GPT-5.4",
            isDefault: true,
            effortOptionId: "reasoningEffort",
            defaultEffort: "high",
            efforts: ["low", "high", "xhigh"],
          },
        ],
      },
    ]);

    // Default fallback launch skips unauthenticated Claude and picks Antigravity's isDefault model
    // (gemini-4-neon) instead of models[0] (gemini-4-carbon).
    await bridge.launchThread({ projectId: projectShell.id, title: "Auto default" });
    expect(must(launched[0]).modelSelection).toEqual({
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "gemini-4-neon",
    });

    // Launching with Antigravity thought_level passes through unchanged.
    await bridge.launchThread({
      projectId: projectShell.id,
      title: "Neon xhigh",
      modelSelection: {
        providerInstanceId: "antigravity",
        model: "gemini-4-neon",
        options: { thought_level: "xhigh" },
      },
    });
    expect(must(launched[1]).modelSelection).toEqual({
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "gemini-4-neon",
      options: [{ id: "thought_level", value: "xhigh" }],
    });

    // Generic/legacy `effort` option is mapped to the target model's descriptor ID.
    await bridge.launchThread({
      projectId: projectShell.id,
      title: "Codex generic effort",
      modelSelection: {
        providerInstanceId: "codex",
        model: "gpt-5.4",
        options: { effort: "high" },
      },
    });
    expect(must(launched[2]).modelSelection).toEqual({
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
      options: [{ id: "reasoningEffort", value: "high" }],
    });

    await bridge.updateThreadModel(ThreadId.make("thr_bridge"), {
      providerInstanceId: "antigravity",
      model: "gemini-4-neon",
      options: { effort: "medium" },
    });
    expect(must(dispatched[0])).toEqual({
      type: "thread.model-selection.set",
      commandId: CommandId.make("cmd_bridge"),
      threadId: ThreadId.make("thr_bridge"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-neon",
        options: [{ id: "thought_level", value: "medium" }],
      },
    });
  });

  effectIt.effect(
    "subscribes from eventSink.latestSequence to avoid replaying historical turns",
    () =>
      Effect.gen(function* () {
        const seenAfter: Array<number | undefined> = [];
        const cursorHarness = setupBridge("0.0.0.0", {
          latestThreadSequence: 42,
          onThreadStream: (input) => seenAfter.push(input?.afterSequence),
        });
        yield* Effect.scoped(cursorHarness.runtime.start);
        expect(seenAfter).toEqual([42]);
      }),
  );

  it("propagates listProjects/settle failures, uses scratch project for null projectId, detects local Git repos, and translates pinned/cleared/provenance events", async () => {
    // #2 listProjects propagates failures instead of returning [] and wiping registry.
    const failingProjects = setupBridge("0.0.0.0", {
      listShellsError: new TestBridgeFailure({ message: "sqlite busy" }),
    });
    await expect(failingProjects.runtime.bridge.listProjects()).rejects.toThrow("sqlite busy");

    // #3 settleThread propagates T3 rejections and supports deferred self-settlement.
    const closeCalls: Array<{ byOwnAgent: boolean }> = [];
    const rejectingSettle = setupBridge("0.0.0.0", {
      closeThread: (input) => {
        closeCalls.push({ byOwnAgent: input.byOwnAgent });
        if (input.byOwnAgent) return Effect.succeed({ settlesWhenTurnEnds: true });
        return Effect.fail(
          new TestBridgeFailure({ message: "Thread thr_bridge is still running." }),
        );
      },
    });
    await expect(rejectingSettle.runtime.bridge.settleThread("thr_bridge", true)).rejects.toThrow(
      "still running",
    );
    expect(
      await rejectingSettle.runtime.bridge.settleThread("thr_bridge", true, { byOwnAgent: true }),
    ).toEqual({ deferred: true });
    expect(closeCalls).toEqual([{ byOwnAgent: false }, { byOwnAgent: true }]);

    // #7 Local Git repo without repositoryIdentity still reports isGit: true, while missing dirs do not.
    const existingDirs = new Set([process.cwd()]);
    const testFs = {
      stat: (dirPath: string) =>
        existingDirs.has(dirPath)
          ? Effect.succeed({ type: "Directory" } as unknown as FileSystem.File.Info)
          : Effect.fail(new TestBridgeFailure({ message: `ENOENT: ${dirPath}` })),
      access: (dirPath: string) =>
        existingDirs.has(dirPath)
          ? Effect.void
          : Effect.fail(new TestBridgeFailure({ message: `EACCES: ${dirPath}` })),
    } as unknown as Pick<FileSystem.FileSystem, "stat" | "access">;
    const localGit = setupBridge("0.0.0.0", {
      projectShellOverrides: { repositoryIdentity: null, workspaceRoot: process.cwd() },
      isNonGitProject: () => Effect.succeed(false),
      fileSystem: testFs,
    });
    const listedLocal = await localGit.runtime.bridge.listProjects();
    expect(listedLocal[0]?.isGit).toBe(true);

    const missingLocal = setupBridge("0.0.0.0", {
      projectShellOverrides: {
        repositoryIdentity: null,
        workspaceRoot: "/nonexistent-base-layer-test-dir",
      },
      isNonGitProject: () => Effect.succeed(false),
      fileSystem: testFs,
    });
    const listedMissing = await missingLocal.runtime.bridge.listProjects();
    expect(listedMissing[0]?.isGit).not.toBe(true);

    // #9 projectId === null launches into the dedicated scratch project, not shells[0].
    const projectless = setupBridge("0.0.0.0");
    await projectless.runtime.bridge.launchThread({
      projectId: null,
      title: "Master",
      modelSelection: { providerInstanceId: "codex", model: "gpt-5" },
    });
    expect(must(projectless.launched[0]).projectId).toBe(ProjectId.make("proj_scratch"));

    // #11 pull-request sync emits pr.synced with full list (including []); #15 user_message preserves provenance; #22 thread.pinned emits unsettled.
    expect(
      translateT3DomainEvent(
        makeEvent("thread.pull-request-synced", {
          id: THREAD_ID,
          projectId: ProjectId.make("proj_bridge"),
          pullRequests: [],
        }),
      ),
    ).toEqual([{ type: "pr.synced", threadId: THREAD_ID, pullRequests: [], ts: EVENT_TIME_ISO }]);

    expect(
      translateT3DomainEvent(
        makeEvent(
          "turn-item.updated",
          makeTurnItem("user_message", {
            messageId: MessageId.make("msg_agent"),
            text: "Inter-agent envelope",
            createdBy: "agent",
            senderThreadId: ThreadId.make("thr_sender"),
          }),
        ),
      ),
    ).toEqual([
      {
        type: "user.message",
        threadId: THREAD_ID,
        messageId: MessageId.make("msg_agent"),
        text: "Inter-agent envelope",
        createdBy: "agent",
        senderThreadId: ThreadId.make("thr_sender"),
        ts: EVENT_TIME_ISO,
      },
    ]);

    expect(
      translateT3DomainEvent(
        makeEvent("thread.pinned", {
          id: THREAD_ID,
          settledOverride: "active",
          settledAt: null,
        }),
      ),
    ).toEqual([
      { type: "thread.settled", threadId: THREAD_ID, settled: false, ts: EVENT_TIME_ISO },
    ]);
  });
});
