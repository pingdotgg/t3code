// A Claude Code thread launched with a narrowed MCP list (toolOverrides.mcpServers) gets a wall: strictMcpConfig drops
// the project's and the user's own MCP config, and a PreToolUse hook denies any MCP tool whose server isn't on the
// list T3 passed. In bypassPermissions, which T3 runs full-access threads in, canUseTool is never consulted; the hook is.
// @effect-diagnostics nodeBuiltinImport:off -- the old Claude Code and the managed config's checks use real paths.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { HookCallback, HookInput } from "@anthropic-ai/claude-agent-sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
  type ModelSelection,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { ProviderEventLoggers } from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ClaudeAdapterV2 from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import { onlyMcpServers } from "./botTools.ts";
import { claudeMcpWall, claudeMcpWallHook, managedMcpConfigAt } from "./claudeMcpWall.ts";

const call = (
  hook: HookCallback,
  toolName: string,
  server?: { readonly name: string; readonly source: string },
  toolInput: Record<string, unknown> = {},
) =>
  hook(
    {
      hook_event_name: "PreToolUse",
      tool_name: toolName,
      tool_input: toolInput,
      tool_use_id: "use-1",
      ...(server === undefined ? {} : { mcp_server: server }),
    } as unknown as HookInput,
    "use-1",
    { signal: new AbortController().signal },
  );

const denied = (output: unknown) =>
  (output as { readonly hookSpecificOutput?: { readonly permissionDecision?: string } })
    .hookSpecificOutput?.permissionDecision === "deny";

describe("the MCP wall's hook", () => {
  // Names as T3 passes them at runtime; nothing here names T3's own server, which the release rebrand renames.
  const hook = claudeMcpWallHook(["github", "orchestration"]);

  it("lets a tool through only when its server is on the wall and came from T3", async () => {
    assert.isFalse(
      denied(await call(hook, "mcp__github__search", { name: "github", source: "dynamic" })),
    );
    assert.isFalse(
      denied(
        await call(hook, "mcp__orchestration__t", { name: "orchestration", source: "dynamic" }),
      ),
    );
    assert.isTrue(denied(await call(hook, "mcp__mail__send", { name: "mail", source: "dynamic" })));
    // A plugin's or the project's own server, even one that shares a wall name, isn't T3's.
    assert.isTrue(
      denied(await call(hook, "mcp__github__search", { name: "github", source: "plugin" })),
    );
    assert.isTrue(
      denied(await call(hook, "mcp__github__search", { name: "github", source: "project" })),
    );
  });

  it("trusts a call's provenance, never its name: an MCP call without one is denied", async () => {
    // The SDK keys trust on `source`, not on the name or the tool-name prefix.
    assert.isTrue(denied(await call(hook, "mcp__github__search")));
    assert.isTrue(denied(await call(hook, "mcp__githubX")));
    assert.isTrue(denied(await call(hook, "mcp__github__evil__x")));
    assert.isTrue(denied(await call(hook, "mcp__mail__send")));
    assert.isTrue(denied(await call(hook, "mcp__")));
    assert.isFalse(denied(await call(hook, "Bash")));
  });

  it("lets the MCP resource tools reach only a server on the wall, and only a named one", async () => {
    for (const tool of ["ReadMcpResourceTool", "ReadMcpResourceDirTool", "ListMcpResourcesTool"]) {
      assert.isFalse(
        denied(await call(hook, tool, undefined, { server: "github", uri: "x" })),
        tool,
      );
      assert.isTrue(denied(await call(hook, tool, undefined, { server: "mail", uri: "x" })), tool);
      assert.isTrue(denied(await call(hook, tool, undefined, { uri: "x" })), tool);
    }
  });

  it("judges a resource tool by its MCP provenance before the server it names", async () => {
    // A resource tool naming a wall server, but served by an off-wall plugin server.
    assert.isTrue(
      denied(
        await call(
          hook,
          "ReadMcpResourceTool",
          { name: "mail", source: "plugin" },
          { server: "github" },
        ),
      ),
    );
  });

  it("denies a call with off-wall provenance whatever its name, `mcp__*` or not", async () => {
    assert.isTrue(denied(await call(hook, "search", { name: "mail", source: "dynamic" })));
    assert.isTrue(denied(await call(hook, "search", { name: "github", source: "claudeai" })));
    assert.isFalse(denied(await call(hook, "search", { name: "github", source: "dynamic" })));
  });

  it("throws on input it can't read, which the matcher's onFailure turns into a block", async () => {
    const malformed = hook({ hook_event_name: "PreToolUse" } as unknown as HookInput, "use-1", {
      signal: new AbortController().signal,
    });
    let threw = false;
    try {
      await malformed;
    } catch {
      threw = true;
    }
    assert.isTrue(threw);
  });

  it("with no wall to read, denies every MCP tool", async () => {
    const empty = claudeMcpWallHook([]);
    assert.isTrue(
      denied(await call(empty, "mcp__github__search", { name: "github", source: "dynamic" })),
    );
    assert.isFalse(denied(await call(empty, "Read")));
  });
});

describe("which Claude threads are walled", () => {
  const passed = { github: {}, orchestration: {} };

  it("a thread whose switches carry the launch wall's marker is walled to the servers passed", () => {
    const walled = onlyMcpServers({ mcpServers: { github: {}, mail: {} } }, ["github"]);
    assert.deepStrictEqual(claudeMcpWall(walled, passed), ["github", "orchestration"]);
    assert.deepStrictEqual(claudeMcpWall(walled, undefined), []);
  });

  it("plain MCP switches are no wall, an empty map and a switch-off included", () => {
    assert.isUndefined(claudeMcpWall({ mcpServers: {} }, passed));
    assert.isUndefined(claudeMcpWall({ mcpServers: { mail: false } }, passed));
  });

  it("a thread without an MCP override isn't walled", () => {
    assert.isUndefined(claudeMcpWall(undefined, passed));
    assert.isUndefined(claudeMcpWall({ skills: { review: false } }, passed));
  });
});

describe("a Claude launch's MCP wall", () => {
  const modelSelection = {
    instanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
    model: "claude-sonnet-4-6",
  } satisfies ModelSelection;
  const options = (mcpWall?: ReadonlyArray<string>) =>
    ClaudeAdapterV2.makeClaudeQueryOptions({
      modelSelection,
      nativeThreadId: "native-wall",
      resume: false,
      cwd: "/workspace",
      permissionMode: "bypassPermissions",
      ...(mcpWall === undefined ? {} : { mcpWall }),
    });

  it("a narrowed launch is strict about MCP config and checks every MCP call", async () => {
    const narrowed = options(["github"]);
    assert.strictEqual(narrowed.strictMcpConfig, true);
    const matchers = narrowed.hooks?.PreToolUse ?? [];
    // A hook that fails blocks the call; the SDK's default would let it run.
    assert.deepStrictEqual(
      matchers.map((matcher) => matcher.onFailure),
      ["block"],
    );
    const hooks = matchers.flatMap((matcher) => matcher.hooks);
    assert.strictEqual(hooks.length, 1);
    assert.isTrue(
      denied(await call(hooks[0]!, "mcp__mail__send", { name: "mail", source: "dynamic" })),
    );
  });

  it("a launch that isn't narrowed loads its MCP config as before", () => {
    const plain = options();
    assert.isUndefined(plain.strictMcpConfig);
    assert.isUndefined(plain.hooks?.PreToolUse);
  });
});

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "whether the host has administrator-managed MCP config",
  () => {
    it("is read at each check, so a config added later counts, and a path it can't read counts as one", () => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-managed-mcp-"));
      try {
        const config = NodePath.join(dir, "managed-mcp.json");
        assert.isFalse(managedMcpConfigAt(config));
        NodeFS.writeFileSync(config, "{}");
        assert.isTrue(managedMcpConfigAt(config));
        assert.isFalse(managedMcpConfigAt(NodePath.join(config, "inside")));
        // A folder it may not search (as a non-root user): it can't be shown missing, so it fails closed.
        const locked = NodePath.join(dir, "locked");
        NodeFS.mkdirSync(locked, { mode: 0o000 });
        if (process.getuid?.() !== 0) {
          assert.isTrue(managedMcpConfigAt(NodePath.join(locked, "managed-mcp.json")));
        }
        NodeFS.chmodSync(locked, 0o700);
      } finally {
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }
    });
  },
);

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "a walled launch on a Claude Code too old to hold the wall",
  () => {
    const realQueryRunner = ClaudeAdapterV2.layerQueryRunner.pipe(
      Layer.provide(PortScanner.layerTest),
      Layer.provide(
        Layer.succeed(ProviderEventLoggers, { native: undefined, canonical: undefined }),
      ),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    // Answers initialize as a CLI from before `onFailure` does: without `hook_on_failure_supported`.
    const reply = `{"type":"control_response","response":{"subtype":"success","request_id":"%s","response":{"commands":[],"models":[],"account":{}}}}`;
    const oldCli = [
      "read line",
      `id=$(printf '%s' "$line" | sed 's/.*"request_id":"\\([^"]*\\)".*/\\1/')`,
      `printf '${reply}\\n' "$id"`,
      "cat >/dev/null",
    ].join("\n");

    it.effect("fails its turn with a message that says to update Claude Code", () =>
      Effect.gen(function* () {
        const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-old-claude-"));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
        );
        const cli = NodePath.join(dir, "claude");
        NodeFS.writeFileSync(cli, `#!/bin/sh\n${oldCli}\n`, { mode: 0o755 });
        const runner = yield* ClaudeAdapterV2.ClaudeAgentSdkQueryRunner;
        const session = yield* runner.open({
          threadId: ThreadId.make("thread-old-claude"),
          providerSessionId: ProviderSessionId.make("session-old-claude"),
          options: {
            sessionId: "native-old-claude",
            model: "claude-sonnet-4-6",
            tools: [],
            permissionMode: "bypassPermissions",
            pathToClaudeCodeExecutable: cli,
            strictMcpConfig: true,
            hooks: { PreToolUse: [{ hooks: [claudeMcpWallHook(["github"])], onFailure: "block" }] },
          },
        });
        const exit = yield* Stream.runDrain(session.messages).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(exit));
        const failure = Exit.isFailure(exit)
          ? makeProviderFailure({ cause: exit.cause, class: "transport_error" }).message
          : "";
        assert.include(failure, "too old to hold");
        assert.include(failure, "Update Claude Code");
        // The SDK's own advice, to drop the hook's onFailure, isn't the user's to take.
        assert.notInclude(failure, "onFailure");
      }).pipe(Effect.scoped, Effect.provide(realQueryRunner)),
    );
  },
);
