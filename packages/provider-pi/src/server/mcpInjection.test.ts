import { assert, describe, expect, it } from "@effect/vitest";
import { EnvironmentId, McpServerName, ProviderInstanceId, ThreadId } from "@t3tools/contracts";

import {
  T3_MCP_BEARER_ENV,
  T3_MCP_URL_ENV,
  T3_PI_MCP_SERVERS_ENV,
  T3_PI_RUNTIME_MODE_ENV,
  T3_PI_MCP_EXTENSION_PATH_ENV,
} from "./mcpExtensionSource.ts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as NodePath from "effect/Path";
import * as NodeFS from "effect/FileSystem";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  buildPiRpcLaunch,
  materializePiT3McpExtension,
  resolvePiLaunchArgs,
} from "./mcpInjection.ts";
import { PI_T3_MCP_EXTENSION_SOURCE } from "./mcpExtensionSource.ts";
const threadId = ThreadId.make("thread-pi-t3-mcp");

const mcpSession = {
  environmentId: EnvironmentId.make("environment-pi-t3-mcp"),
  threadId,
  providerSessionId: "mcp-session-pi",
  providerInstanceId: ProviderInstanceId.make("pi"),
  endpoint: "http://127.0.0.1:43123/mcp",
  authorizationHeader: "Bearer secret-pi-token",
  browserToolsAvailable: true,
};

describe("pi T3 MCP injection", () => {
  it("always adds the permission bridge and configures MCP when available", () => {
    const resolvedArgs = resolvePiLaunchArgs(
      "--extension=/home/user/.pi/agent/extensions/demo.ts --session-dir=/tmp/pi-sessions --provider=anthropic --model=claude-sonnet --tools='' --name=-review --extension-flag=kept",
    );
    assert.isTrue(resolvedArgs.ok);
    if (!resolvedArgs.ok) return;
    const launch = buildPiRpcLaunch({
      launchArgs: resolvedArgs.args,
      environment: { PATH: "/usr/bin" },
      mcpSession,
      extensionPath: "/tmp/cache/pi-t3-mcp-extension.ts",
      runtimeMode: "approval-required",
    });
    assert.deepEqual(launch.args, [
      "--mode",
      "rpc",
      "--extension",
      "/home/user/.pi/agent/extensions/demo.ts",
      "--session-dir",
      "/tmp/pi-sessions",
      "--provider",
      "anthropic",
      "--model",
      "claude-sonnet",
      "--tools",
      "",
      "--name",
      "-review",
      "--extension-flag=kept",
      "--extension",
      "/tmp/cache/pi-t3-mcp-extension.ts",
    ]);
    assert.notInclude(launch.args, "--no-extensions");
    assert.equal(launch.env[T3_MCP_URL_ENV], "http://127.0.0.1:43123/mcp");
    assert.equal(launch.env[T3_MCP_BEARER_ENV], "secret-pi-token");
    assert.equal(launch.env[T3_PI_RUNTIME_MODE_ENV], "approval-required");
    assert.equal(launch.env[T3_PI_MCP_EXTENSION_PATH_ENV], "/tmp/cache/pi-t3-mcp-extension.ts");

    const permissionOnly = buildPiRpcLaunch({
      launchArgs: [],
      environment: {
        [T3_MCP_URL_ENV]: "http://127.0.0.1:9999/stale",
        [T3_MCP_BEARER_ENV]: "stale-token",
        [T3_PI_MCP_EXTENSION_PATH_ENV]: "/stale/extension.ts",
      },
      mcpSession: undefined,
      extensionPath: "/tmp/cache/pi-t3-mcp-extension.ts",
      runtimeMode: "auto-accept-edits",
    });
    assert.deepEqual(permissionOnly.args, [
      "--mode",
      "rpc",
      "--extension",
      "/tmp/cache/pi-t3-mcp-extension.ts",
    ]);
    assert.isUndefined(permissionOnly.env[T3_MCP_URL_ENV]);
    assert.isUndefined(permissionOnly.env[T3_MCP_BEARER_ENV]);
    assert.equal(permissionOnly.env[T3_PI_RUNTIME_MODE_ENV], "auto-accept-edits");
    assert.equal(
      permissionOnly.env[T3_PI_MCP_EXTENSION_PATH_ENV],
      "/tmp/cache/pi-t3-mcp-extension.ts",
    );
  });

  it("forces tools and user extensions off for unattended text generation", () => {
    const launch = buildPiRpcLaunch({
      launchArgs: [
        "--tools",
        "read,write",
        "--extension",
        "/home/user/.pi/agent/extensions/demo.ts",
        "--extension=./second.ts",
        "--provider",
        "anthropic",
      ],
      environment: {},
      mcpSession,
      extensionPath: "/tmp/cache/pi-t3-mcp-extension.ts",
      sessionPath: "/fake/persisted.jsonl",
      ephemeral: true,
      shortLived: true,
      disableExtensions: true,
      disableTools: true,
    });
    assert.deepEqual(launch.args, [
      "--mode",
      "rpc",
      "--no-session",
      "--provider",
      "anthropic",
      "--offline",
      "--no-extensions",
      "--no-tools",
    ]);
    const alreadyOffline = buildPiRpcLaunch({
      launchArgs: ["--offline"],
      environment: {},
      mcpSession: undefined,
      extensionPath: undefined,
      ephemeral: true,
      shortLived: true,
    });
    assert.deepEqual(alreadyOffline.args, ["--mode", "rpc", "--no-session", "--offline"]);
    assert.deepInclude(resolvePiLaunchArgs("--mode text"), {
      ok: false,
      message: "Pi launch argument '--mode' is controlled by T3 Code and cannot be overridden.",
    });
    assert.deepInclude(resolvePiLaunchArgs("--session old.jsonl"), { ok: false });
    assert.deepInclude(resolvePiLaunchArgs("prompt pi immediately"), { ok: false });
    assert.deepInclude(resolvePiLaunchArgs("--plan @instructions.md"), { ok: false });
  });

  it("serializes resolved user MCP servers with Pi config values escaped", () => {
    const withServers = buildPiRpcLaunch({
      launchArgs: [],
      environment: {
        [T3_PI_MCP_SERVERS_ENV]: "stale-servers",
      },
      mcpSession: {
        ...mcpSession,
        tools: {
          servers: [
            {
              name: McpServerName.make("files"),
              transport: {
                type: "stdio",
                command: "npx",
                args: ["-y", "mcp-files"],
                env: [
                  { name: "LITERAL_DOLLAR", value: "$HOME/${TOKEN}", sensitive: true },
                  { name: "BANG_SECRET", value: "!rm -rf /", sensitive: true },
                  { name: "BANG_DOLLAR", value: "!$SECRET", sensitive: true },
                  { name: "REDACTED_EMPTY", value: "", sensitive: true, valueRedacted: true },
                ],
              },
            },
            {
              name: McpServerName.make("gateway-docs"),
              transport: {
                type: "http",
                url: "http://127.0.0.1:43123/mcp/up/gateway-docs",
                headers: [
                  { name: "Authorization", value: "Bearer secret-pi-token", sensitive: true },
                ],
              },
            },
            {
              name: McpServerName.make("oauth-api"),
              transport: {
                type: "http",
                url: "https://api.example.com/mcp",
                headers: [{ name: "X-Key", value: "!$key", sensitive: true }],
                oauth: {
                  clientId: "client-123",
                  issuer: "https://auth.example.com",
                  tokenEndpoint: "https://auth.example.com/token",
                  clientSecret: { value: "!sec$ret", sensitive: true },
                },
              },
            },
            {
              name: McpServerName.make("oauth-public"),
              transport: {
                type: "http",
                url: "https://public.example.com/mcp",
                headers: [],
                oauth: {
                  clientId: "public-client",
                  clientSecret: { value: "", sensitive: true, valueRedacted: true },
                },
              },
            },
          ],
          disabledSkills: [],
          fingerprint: "fp-1",
        },
      },
      extensionPath: "/tmp/cache/pi-t3-mcp-extension.ts",
    });

    assert.deepEqual(JSON.parse(withServers.env[T3_PI_MCP_SERVERS_ENV] ?? "null"), [
      {
        name: "files",
        config: {
          type: "stdio",
          command: "npx",
          args: ["-y", "mcp-files"],
          env: {
            LITERAL_DOLLAR: "$$HOME/$${TOKEN}",
            BANG_SECRET: "$!rm -rf /",
            BANG_DOLLAR: "$!$$SECRET",
          },
        },
      },
      {
        name: "gateway-docs",
        config: {
          type: "http",
          url: "http://127.0.0.1:43123/mcp/up/gateway-docs",
          headers: {
            Authorization: "Bearer secret-pi-token",
          },
        },
      },
      {
        name: "oauth-api",
        config: {
          type: "http",
          url: "https://api.example.com/mcp",
          headers: {
            "X-Key": "$!$$key",
          },
          oauth: {
            clientId: "client-123",
            clientSecret: "$!sec$$ret",
          },
        },
      },
      {
        name: "oauth-public",
        config: {
          type: "http",
          url: "https://public.example.com/mcp",
          oauth: {
            clientId: "public-client",
          },
        },
      },
    ]);
  });

  it.each([
    {
      name: "--no-mcp is passed",
      input: {
        launchArgs: ["--no-mcp"],
        mcpSession: {
          ...mcpSession,
          tools: {
            servers: [
              {
                name: McpServerName.make("files"),
                transport: { type: "stdio" as const, command: "npx", args: [], env: [] },
              },
            ],
            disabledSkills: [],
            fingerprint: "fp-no-mcp",
          },
        },
      },
    },
    {
      name: "no MCP session is attached",
      input: {
        launchArgs: [],
        mcpSession: undefined,
      },
    },
    {
      name: "tools are disabled",
      input: {
        launchArgs: [],
        disableTools: true,
        mcpSession: {
          ...mcpSession,
          tools: {
            servers: [
              {
                name: McpServerName.make("files"),
                transport: { type: "stdio" as const, command: "npx", args: [], env: [] },
              },
            ],
            disabledSkills: [],
            fingerprint: "fp-no-tools",
          },
        },
      },
    },
    {
      name: "extensions are disabled",
      input: {
        launchArgs: [],
        disableExtensions: true,
        mcpSession: {
          ...mcpSession,
          tools: {
            servers: [
              {
                name: McpServerName.make("files"),
                transport: { type: "stdio" as const, command: "npx", args: [], env: [] },
              },
            ],
            disabledSkills: [],
            fingerprint: "fp-no-ext",
          },
        },
      },
    },
  ])("scrubs and omits T3_PI_MCP_SERVERS when $name", ({ input }) => {
    const launch = buildPiRpcLaunch({
      environment: { [T3_PI_MCP_SERVERS_ENV]: "stale-servers" },
      extensionPath: "/tmp/cache/pi-t3-mcp-extension.ts",
      ...input,
    });
    assert.isUndefined(launch.env[T3_PI_MCP_SERVERS_ENV]);
  });
});

describe("materializePiT3McpExtension", () => {
  // A pi launch concurrent with the materialize reads the extension file from
  // disk; a truncate-then-write exposes an empty or partial file mid-write and
  // the launch loads a broken extension.
  it.live("never exposes a torn extension file to a concurrent reader", () =>
    Effect.gen(function* () {
      const fs = yield* NodeFS.FileSystem;
      const path = yield* NodePath.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pi-atomic-" });
      const anomalies: Array<string> = [];
      const stopAfter = 120;
      const writer = yield* Effect.forkChild(
        Effect.gen(function* () {
          for (let index = 0; index < stopAfter; index += 1) {
            yield* fs
              .remove(path.join(directory, "pi-t3-mcp-extension.ts"), { force: true })
              .pipe(Effect.ignore);
            yield* Effect.all(
              [materializePiT3McpExtension(directory), materializePiT3McpExtension(directory)],
              { concurrency: "unbounded" },
            );
          }
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      );
      const reader = yield* Effect.forkChild(
        Effect.forever(
          Effect.gen(function* () {
            const text = yield* fs
              .readFileString(path.join(directory, "pi-t3-mcp-extension.ts"))
              .pipe(Effect.option);
            if (Option.isNone(text)) return; // Missing between writes: legitimate.
            // A read that SUCCEEDS must return the full extension: an empty or
            // partial read means the writer truncated the file mid-write.
            if (text.value.length === 0) {
              anomalies.push("empty: truncated mid-write");
            } else if (text.value.length !== PI_T3_MCP_EXTENSION_SOURCE.length) {
              anomalies.push(
                `partial: ${text.value.length} of ${PI_T3_MCP_EXTENSION_SOURCE.length} chars`,
              );
            }
          }),
        ),
      );
      yield* Fiber.join(writer);
      yield* Fiber.interrupt(reader);
      expect(anomalies).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
