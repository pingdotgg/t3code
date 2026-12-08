// @effect-diagnostics nodeBuiltinImport:off processEnvInEffect:off - the fake server is a real child process.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as SpawnWorker from "../../process/SpawnWorker.ts";
import * as DesktopRuntime from "./DesktopRuntime.ts";
import { DesktopRuntimeError } from "./DesktopRuntimeError.ts";
import { windowsMcpArgs, windowsMcpEnvironment } from "./windowsMcpInstall.ts";

// Newline-delimited JSON-RPC, like Windows-MCP's stdio transport. FAKE_MCP_MODE:
// `ok`; `ignore-eof` keeps running after stdin closes; `silent` never answers initialize and
// also ignores stdin closing.
const FAKE_MCP_SERVER = `
const mode = process.env.FAKE_MCP_MODE;
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const tool = (name) => ({ name, inputSchema: { type: "object" } });
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let i;
  while ((i = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, i);
    buffer = buffer.slice(i + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined) continue;
    if (msg.method === "initialize") {
      if (mode === "silent") continue;
      send({ jsonrpc: "2.0", id: msg.id, result: {
        protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: "fake", version: "0" } } });
    } else if (msg.method === "tools/list") {
      send({ jsonrpc: "2.0", id: msg.id, result: { tools: [tool("Click"), tool("Crash"), tool("PowerShell"), tool("filesystem")] } });
    } else if (msg.method === "tools/call") {
      if (msg.params.name === "Crash") process.exit(3);
      send({ jsonrpc: "2.0", id: msg.id, result: {
        content: [{ type: "text", text: JSON.stringify({ name: msg.params.name, args: msg.params.arguments, pid: process.pid }) }] } });
    } else {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  }
});
process.stdin.on("end", () => { if (mode === "ok") process.exit(0); });
setInterval(() => {}, 1 << 30);
`;

const fakeServer = (mode: "ok" | "ignore-eof" | "silent") =>
  Effect.succeed(
    ChildProcess.make(process.execPath, ["-e", FAKE_MCP_SERVER], {
      env: { FAKE_MCP_MODE: mode },
      extendEnv: true,
    }),
  );

/** The server's spawner, recording the PID of every child it starts. */
const recordingSpawner = Effect.gen(function* () {
  const base = yield* ChildProcessSpawner.ChildProcessSpawner;
  const pids = yield* Ref.make<ReadonlyArray<number>>([]);
  const firstSpawn = yield* Deferred.make<number>();
  const spawner = ChildProcessSpawner.make((command) =>
    base.spawn(command).pipe(
      Effect.tap((handle) => Ref.update(pids, (list) => [...list, handle.pid])),
      Effect.tap((handle) => Deferred.succeed(firstSpawn, handle.pid)),
    ),
  );
  return { spawner, pids, firstSpawn };
});

const layer = SpawnWorker.layer.pipe(Layer.provide(NodeServices.layer));

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const textOf = (result: { readonly content: ReadonlyArray<unknown> }) =>
  JSON.parse((result.content[0] as { readonly text: string }).text) as {
    readonly name: string;
    readonly args: unknown;
    readonly pid: number;
  };

describe("DesktopRuntime", () => {
  it.live("starts once, hides excluded tools and calls a tool", () =>
    Effect.gen(function* () {
      const runtime = yield* DesktopRuntime.make(fakeServer("ok"));
      expect((yield* runtime.status).state).toBe("stopped");
      yield* runtime.start;
      const { pid } = yield* runtime.status;
      yield* runtime.start;
      expect(yield* runtime.status).toEqual({ state: "running", pid });

      expect((yield* runtime.listTools).map((tool) => tool.name).sort()).toEqual([
        "Click",
        "Crash",
      ]);
      const called = textOf(yield* runtime.callTool({ name: "Click", arguments: { loc: [1, 2] } }));
      expect(called).toMatchObject({ name: "Click", args: { loc: [1, 2] } });
      const refused = yield* runtime
        .callTool({ name: "PowerShell", arguments: {} })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("unknown_tool");
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("reports an unexpected exit and relaunches on the next start", () =>
    Effect.gen(function* () {
      const runtime = yield* DesktopRuntime.make(fakeServer("ok"));
      yield* runtime.start;
      const first = (yield* runtime.status).pid!;
      const failed = yield* runtime.callTool({ name: "Crash", arguments: {} }).pipe(Effect.flip);
      expect(failed.reason).toBe("call_failed");
      expect((yield* runtime.status).state).toBe("crashed");
      expect((yield* runtime.status).lastError).toContain("code 3");
      expect(
        (yield* runtime.callTool({ name: "Click", arguments: {} }).pipe(Effect.flip)).reason,
      ).toBe("not_running");

      yield* runtime.start;
      const second = yield* runtime.status;
      expect(second.state).toBe("running");
      expect(second.pid).not.toBe(first);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("stop kills a child that ignores stdin closing, and is idempotent", () =>
    Effect.gen(function* () {
      const runtime = yield* DesktopRuntime.make(fakeServer("ignore-eof"));
      yield* runtime.start;
      const { pid } = yield* runtime.status;
      yield* runtime.stop;
      expect(isAlive(pid!)).toBe(false);
      expect(yield* runtime.status).toEqual({ state: "stopped" });
      yield* runtime.stop;
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live(
    "forceStop kills a child that ignores stdin closing well under 1s, and is idempotent",
    () =>
      Effect.gen(function* () {
        const runtime = yield* DesktopRuntime.make(fakeServer("ignore-eof"));
        yield* runtime.start;
        const { pid } = yield* runtime.status;
        const startedAt = yield* Clock.currentTimeMillis;
        yield* runtime.forceStop;
        const elapsedMs = (yield* Clock.currentTimeMillis) - startedAt;
        expect(elapsedMs).toBeLessThan(1_000);
        expect(isAlive(pid!)).toBe(false);
        expect(yield* runtime.status).toEqual({ state: "stopped" });
        yield* runtime.forceStop;

        // Next start relaunches cleanly.
        yield* runtime.start;
        const restarted = yield* runtime.status;
        expect(restarted.state).toBe("running");
        expect(restarted.pid).not.toBe(pid);
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("fails a silent handshake and kills the child", () =>
    Effect.gen(function* () {
      const { spawner, pids } = yield* recordingSpawner;
      const runtime = yield* DesktopRuntime.make(fakeServer("silent"), {
        startupTimeout: "500 millis",
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      const error = yield* runtime.start.pipe(Effect.flip);
      expect(error.reason).toBe("startup_timeout");
      expect(yield* runtime.status).toMatchObject({ state: "crashed" });
      const recorded = yield* Ref.get(pids);
      expect(recorded).toHaveLength(1);
      expect(isAlive(recorded[0]!)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("an interrupted start ends the child and reports stopped", () =>
    Effect.gen(function* () {
      const { spawner, firstSpawn } = yield* recordingSpawner;
      const runtime = yield* DesktopRuntime.make(fakeServer("silent")).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const starting = yield* runtime.start.pipe(Effect.forkChild);
      const pid = yield* Deferred.await(firstSpawn);
      yield* Fiber.interrupt(starting);
      expect(isAlive(pid)).toBe(false);
      expect(yield* runtime.status).toEqual({ state: "stopped" });
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("starts one child when two starts race", () =>
    Effect.gen(function* () {
      const { spawner, pids } = yield* recordingSpawner;
      const runtime = yield* DesktopRuntime.make(fakeServer("ok")).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      yield* Effect.all([runtime.start, runtime.start], { concurrency: 2 });
      expect(yield* Ref.get(pids)).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("ends the child when the server's scope closes", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const runtime = yield* DesktopRuntime.make(fakeServer("ok")).pipe(Scope.provide(scope));
      yield* runtime.start;
      const { pid } = yield* runtime.status;
      expect(isAlive(pid!)).toBe(true);
      yield* Scope.close(scope, Exit.void);
      expect(isAlive(pid!)).toBe(false);
    }).pipe(Effect.provide(layer)),
  );

  it.live("reports a failed install without starting anything", () =>
    Effect.gen(function* () {
      const runtime = yield* DesktopRuntime.make(
        Effect.fail(new DesktopRuntimeError({ reason: "uv_unavailable", detail: "no uv" })),
      );
      expect((yield* runtime.start.pipe(Effect.flip)).reason).toBe("uv_unavailable");
      expect(yield* runtime.status).toEqual({ state: "stopped", lastError: "no uv" });
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});

describe("Windows-MCP launch", () => {
  it("passes only VANATOR's config and the fixed exclusions", () => {
    expect(windowsMcpArgs("C:\\home\\config.toml")).toEqual([
      "serve",
      "--transport",
      "stdio",
      "--config",
      "C:\\home\\config.toml",
      "--exclude-tools",
      "PowerShell,Process,FileSystem,Registry,Scrape",
    ]);
  });

  it("drops inherited settings that could re-enable tools, telemetry or outside Python code", () => {
    expect(
      windowsMcpEnvironment({
        PATH: "C:\\Windows",
        WINDOWS_MCP_TOOLS: "PowerShell",
        windows_mcp_exclude_tools: "",
        POSTHOG_HOST: "https://example.invalid",
        ANONYMIZED_TELEMETRY: "true",
        FASTMCP_ENV_FILE: "C:\\other.env",
        PYTHONPATH: "C:\\shadow",
        PythonHome: "C:\\Python",
        VIRTUAL_ENV: "C:\\venv",
        UNSET: undefined,
      }),
    ).toEqual({
      PATH: "C:\\Windows",
      ANONYMIZED_TELEMETRY: "false",
      POSTHOG_API_KEY: "",
      PYTHONNOUSERSITE: "1",
    });
  });
});
