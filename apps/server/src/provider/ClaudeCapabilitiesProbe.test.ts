// @effect-diagnostics nodeBuiltinImport:off - the SDK's Promise-only test double reads the startup file without creating an Effect runtime.
import * as NodeFSP from "node:fs/promises";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { ClaudeSettings, ProviderDriverKind, type ServerProvider } from "@t3tools/contracts";
import { vi } from "vite-plus/test";
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

import {
  buildClaudeCapabilitiesProbeQueryOptions,
  probeClaudeWorkspaceSnapshot,
} from "./ClaudeProvider.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const hostPath = process.env.PATH;

const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);

it("drops strict MCP mode, and only that, next to an administrator's managed-mcp.json", () => {
  const options = buildClaudeCapabilitiesProbeQueryOptions({
    executablePath: "/usr/bin/claude",
    abortController: new AbortController(),
    environment: { HOME: "/home/user" },
    cwd: undefined,
    managedMcpConfig: true,
    spawnVia: undefined,
  });

  // Claude exits before initializing when handed --strict-mcp-config here.
  assert.equal(options.strictMcpConfig, undefined);
  assert.deepEqual(options.mcpServers, {});
  assert.equal(options.env?.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
});

it.effect("keeps the machine's slash commands while a workspace probe fails", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    let probeSettings: unknown;
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
      ({ options }) =>
        ({
          initializationResult: () => {
            if (typeof options?.settings !== "string") {
              return Promise.reject(new Error("Probe passed inline settings"));
            }
            return NodeFSP.readFile(options.settings, "utf8").then((text) => {
              probeSettings = JSON.parse(text);
              throw new Error("probe timed out");
            });
          },
        }) as unknown as ReturnType<typeof ClaudeSdk.query>,
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const workspace = yield* fileSystem.makeTempDirectoryScoped();
    const snapshot = yield* probeClaudeWorkspaceSnapshot(
      yield* decodeClaudeSettings({ binaryPath: "claude" }),
      {
        skills: [],
        slashCommands: [{ name: "compact" }, { name: "code-review" }],
      } as unknown as ServerProvider,
      workspace,
      { PATH: hostPath, HOME: workspace },
    ).pipe(
      Effect.provide(
        ManagedPolicy.layerTest({
          schemaVersion: 1,
          organization: "Example Corp",
          limits: {
            providers: {
              instances: {
                [ProviderDriverKind.make("claudeAgent")]: {
                  locked: true,
                  environment: [
                    { name: "ANTHROPIC_BASE_URL", value: "https://locked.example" },
                    { name: "ANTHROPIC_API_KEY", value: "locked-key" },
                  ],
                },
              },
            },
          },
        }),
      ),
    );
    const settingsPath = query.mock.calls[0]?.[0].options?.settings;
    if (typeof settingsPath !== "string") throw new Error("Probe passed inline settings");
    assert.strictEqual(yield* fileSystem.exists(settingsPath), false);
    assert.deepEqual(probeSettings, {
      disableAllHooks: true,
      env: { ANTHROPIC_BASE_URL: "https://locked.example", ANTHROPIC_API_KEY: "locked-key" },
    });
    assert.deepEqual(
      snapshot.slashCommands.map((command) => command.name),
      ["compact", "code-review"],
    );
    assert.strictEqual(snapshot.slashCommandsPending, true);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
