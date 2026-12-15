// oxlint-disable effecttsgo/node-builtin-import -- stdio framing tests drive real Node streams.
import * as NodeEvents from "node:events";
import * as NodeStream from "node:stream";

import { describe, expect, it } from "vite-plus/test";

import { createMeituanSsoMcpHandler, runMeituanSsoMcpStdio } from "./MeituanSsoMcpStdio.ts";
import type { MeituanSsoContext, SsoRefreshTargetResult } from "./meituanSsoTools.ts";

const NOW_MS = 1_800_000_000_000;
const MTSSO_TOKEN = `AT_FAKE_TEST_TOKEN_1234567890**mtssoprod**FAKESIG**${Buffer.from(
  "100000001,demo.user,Demo User,demo@example.com",
  "utf8",
).toString("base64")}`;

const emptyContext = (
  overrides: { readonly env?: NodeJS.ProcessEnv; readonly homeDir?: string } = {},
): MeituanSsoContext => ({
  env: overrides.env ?? { PATH: "" },
  homeDir: overrides.homeDir ?? "/home/demo",
  platform: "darwin",
  deps: {
    fs: {
      exists: () => false,
      readText: () => null,
      readdir: () => [],
      isExecutable: () => false,
    },
    probePort: async (port) => ({ port, available: true, owner_hint: null }),
    now: () => NOW_MS,
  },
});

const request = (
  handler: ReturnType<typeof createMeituanSsoMcpHandler>,
  method: string,
  params?: unknown,
  id: number | string = 1,
) =>
  handler
    .handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        ...(params === undefined ? {} : { params }),
      }),
    )
    .then((line) => {
      expect(line).not.toBeNull();
      return JSON.parse(line!) as {
        jsonrpc: string;
        id: number | string | null;
        result?: {
          protocolVersion?: string;
          capabilities?: unknown;
          serverInfo?: unknown;
          tools?: ReadonlyArray<{
            name: string;
            description: string;
            inputSchema: Record<string, unknown>;
            annotations: Record<string, unknown>;
          }>;
          content?: ReadonlyArray<{ type: string; text: string }>;
          structuredContent?: Record<string, unknown>;
          isError?: boolean;
        };
        error?: { code: number; message: string };
      };
    });

describe("MeituanSsoMcpStdio JSON-RPC", () => {
  it("handles initialize, initialized notification, ping and tools/list", async () => {
    const handler = createMeituanSsoMcpHandler({
      context: emptyContext(),
      version: "test-version",
    });
    const initialize = await request(handler, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    expect(initialize.result).toMatchObject({
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "mt-sso-mcp", version: "test-version" },
    });

    expect(
      await handler.handleLine(
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      ),
    ).toBeNull();

    const ping = await request(handler, "ping", undefined, "ping-1");
    expect(ping).toMatchObject({ jsonrpc: "2.0", id: "ping-1", result: {} });

    const list = await request(handler, "tools/list");
    expect(list.result?.tools?.map((tool) => tool.name)).toEqual([
      "sso_status",
      "sso_refresh",
      "sso_doctor",
    ]);
    for (const tool of list.result?.tools ?? []) {
      expect(tool.description.length).toBeGreaterThan(0);
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.annotations).toBeTruthy();
    }
    const refresh = list.result?.tools?.find((tool) => tool.name === "sso_refresh");
    expect(refresh?.inputSchema.required).toEqual(["target"]);
  });

  it("calls sso_status, sso_refresh and sso_doctor with sanitized structured results", async () => {
    const handler = createMeituanSsoMcpHandler({ context: emptyContext() });
    const status = await request(handler, "tools/call", {
      name: "sso_status",
      arguments: { target: "plus" },
    });
    expect(status.result?.isError).toBe(false);
    expect(status.result?.content?.[0]?.type).toBe("text");
    const statusPayload = JSON.parse(status.result?.content?.[0]?.text ?? "{}") as Record<
      string,
      unknown
    >;
    expect(statusPayload).toEqual(status.result?.structuredContent);
    expect(statusPayload).toMatchObject({
      summary: { total: 1, missing: 1 },
      tools: [{ target: "plus", status: "missing" }],
    });

    const refresh = await request(handler, "tools/call", {
      name: "sso_refresh",
      arguments: { target: "plus", timeout_seconds: 30 },
    });
    expect(refresh.result?.isError).toBe(true);
    expect(refresh.result?.structuredContent).toMatchObject({
      target: "plus",
      ok: false,
      error_code: "sdk_not_found",
    });

    const doctor = await request(handler, "tools/call", {
      name: "sso_doctor",
      arguments: { ports: [] },
    });
    expect(doctor.result?.isError).toBe(false);
    expect(doctor.result?.structuredContent).toMatchObject({
      ok: false,
      issues: expect.arrayContaining([expect.objectContaining({ code: "oidc_sdk_not_found" })]),
    });
  });

  it("rejects invalid JSON, unknown methods, unknown tools and invalid arguments", async () => {
    const handler = createMeituanSsoMcpHandler({ context: emptyContext() });
    const parseError = await handler.handleLine("{not-json");
    expect(parseError).not.toBeNull();
    expect(JSON.parse(parseError!)).toMatchObject({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700 },
    });

    const unknownMethod = await request(handler, "does/not/exist");
    expect(unknownMethod.error?.code).toBe(-32601);

    const unknownTool = await request(handler, "tools/call", {
      name: "nope",
      arguments: {},
    });
    expect(unknownTool.error?.code).toBe(-32602);

    const missingTarget = await request(handler, "tools/call", {
      name: "sso_refresh",
      arguments: {},
    });
    expect(missingTarget.error?.code).toBe(-32602);

    const badTarget = await request(handler, "tools/call", {
      name: "sso_status",
      arguments: { target: "not-a-target" },
    });
    expect(badTarget.error?.code).toBe(-32602);

    const badTimeout = await request(handler, "tools/call", {
      name: "sso_refresh",
      arguments: { target: "plus", timeout_seconds: 5 },
    });
    expect(badTimeout.error?.code).toBe(-32602);

    const extraArgument = await request(handler, "tools/call", {
      name: "sso_status",
      arguments: { target: "all", extra: true },
    });
    expect(extraArgument.error?.code).toBe(-32602);
  });

  it("redacts exceptions thrown by a tool", async () => {
    const handler = createMeituanSsoMcpHandler({
      context: emptyContext(),
      tools: {
        status: (async () => {
          throw new Error(`boom ${MTSSO_TOKEN} Authorization: Bearer FAKE_BEARER_TOKEN_1234567890`);
        }) as unknown as typeof import("./meituanSsoTools.ts").ssoStatus,
      },
    });
    const response = await request(handler, "tools/call", {
      name: "sso_status",
      arguments: {},
    });
    expect(response.error).toBeUndefined();
    expect(response.result?.isError).toBe(true);
    const serialized = JSON.stringify(response.result);
    expect(serialized).not.toContain(MTSSO_TOKEN);
    expect(serialized).not.toContain("FAKE_BEARER_TOKEN_1234567890");
    expect(serialized).toContain("[REDACTED");
  });
});

function memoryOutput(
  options: {
    readonly onWrite?: (chunk: string) => void;
    readonly writeResult?: (chunk: string) => boolean;
  } = {},
): NodeJS.WritableStream & {
  readonly chunks: string[];
  destroyed: boolean;
  writableEnded: boolean;
} {
  const emitter = new NodeEvents.EventEmitter() as NodeEvents.EventEmitter & {
    chunks: string[];
    destroyed: boolean;
    writableEnded: boolean;
    write: (chunk: string) => boolean;
  };
  emitter.chunks = [];
  emitter.destroyed = false;
  emitter.writableEnded = false;
  emitter.write = (chunk: string) => {
    emitter.chunks.push(chunk);
    options.onWrite?.(chunk);
    return options.writeResult === undefined ? true : options.writeResult(chunk);
  };
  return emitter as unknown as NodeJS.WritableStream & {
    readonly chunks: string[];
    destroyed: boolean;
    writableEnded: boolean;
  };
}

describe("runMeituanSsoMcpStdio", () => {
  it("handles CRLF framed input and exits cleanly after EOF", async () => {
    const input = NodeStream.Readable.from([
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\r\n`,
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`,
    ]);
    const output = memoryOutput();
    await runMeituanSsoMcpStdio({
      context: emptyContext(),
      input: input as unknown as NodeJS.ReadableStream,
      output,
    });
    const messages = output.chunks.map((chunk) => JSON.parse(chunk) as { id: number });
    expect(messages.map((message) => message.id)).toEqual([1, 2]);
  });

  it("answers ping while a long sso_refresh is still running", async () => {
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let refreshStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      refreshStarted = resolve;
    });
    let resolvePingWritten!: () => void;
    const pingWritten = new Promise<void>((resolve) => {
      resolvePingWritten = resolve;
    });
    const input = new NodeStream.PassThrough();
    const output = memoryOutput({
      onWrite: (chunk) => {
        if (chunk.includes('"id":"ping"')) resolvePingWritten();
      },
    });
    const run = runMeituanSsoMcpStdio({
      context: emptyContext(),
      input: input as unknown as NodeJS.ReadableStream,
      output,
      tools: {
        refresh: (async () => {
          refreshStarted();
          await refreshGate;
          return {
            target: "plus",
            ok: true,
            status: "refreshed",
          } satisfies SsoRefreshTargetResult;
        }) as unknown as typeof import("./meituanSsoTools.ts").ssoRefresh,
      },
    });
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: "refresh",
        method: "tools/call",
        params: { name: "sso_refresh", arguments: { target: "plus" } },
      })}\n`,
    );
    await started;
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: "ping", method: "ping" })}\n`);
    await pingWritten;
    const beforeRefreshDone = output.chunks.map((chunk) => JSON.parse(chunk) as { id: string });
    expect(beforeRefreshDone.map((message) => message.id)).toEqual(["ping"]);
    releaseRefresh();
    input.end();
    await run;
    const afterRefreshDone = output.chunks.map((chunk) => JSON.parse(chunk) as { id: string });
    expect(afterRefreshDone.map((message) => message.id)).toEqual(["ping", "refresh"]);
  });

  it("does not crash when the output stream emits EPIPE or is already closed", async () => {
    const input = NodeStream.Readable.from([
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`,
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}\n`,
    ]);
    const emitter = new NodeEvents.EventEmitter() as NodeJS.WritableStream & {
      destroyed: boolean;
      writableEnded: boolean;
      write: (chunk: string) => boolean;
    };
    emitter.destroyed = false;
    emitter.writableEnded = false;
    let writes = 0;
    emitter.write = () => {
      writes += 1;
      queueMicrotask(() => {
        emitter.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      });
      return false;
    };
    await runMeituanSsoMcpStdio({
      context: emptyContext(),
      input: input as unknown as NodeJS.ReadableStream,
      output: emitter,
    });
    expect(writes).toBe(1);

    const closedOutput = memoryOutput();
    closedOutput.destroyed = true;
    const closedInput = NodeStream.Readable.from([
      `${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" })}\n`,
    ]);
    await runMeituanSsoMcpStdio({
      context: emptyContext(),
      input: closedInput as unknown as NodeJS.ReadableStream,
      output: closedOutput,
    });
    expect(closedOutput.chunks).toEqual([]);
  });
});
