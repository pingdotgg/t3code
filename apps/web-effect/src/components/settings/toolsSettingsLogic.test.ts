import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type McpServerTransport } from "@t3tools/contracts/agentTools";
import { assert, it } from "@effect/vitest";

import {
  mcpFailureRemoveSource,
  mcpStartupFailureRows,
  scopedMcpFailures,
} from "./toolsSettingsLogic.ts";

it("lists MCP startup failures from enabled agents, leaving out servers turned off, as apps/web (#54291)", () => {
  const failure = (name: string) => ({
    name,
    canDisable: true,
    definedBy: "agent" as const,
    projectId: null,
  });
  const provider = (id: string, enabled: boolean, names: ReadonlyArray<string>) => ({
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make("codex"),
    displayName: `Codex ${id}`,
    enabled,
    mcpStartupFailures: names.map(failure),
  });
  const rows = mcpStartupFailureRows({
    providers: [provider("a", true, ["tracker", "muted"]), provider("b", false, ["docs"])],
    settings: { ...DEFAULT_SERVER_SETTINGS, disabledAgentMcpServers: ["muted"] },
  });
  assert.deepStrictEqual(
    rows.map((row) => [row.name, row.provider]),
    [["tracker", "Codex a"]],
  );
  assert.deepStrictEqual(mcpStartupFailureRows(null), []);
});

it("keeps a project scope's own MCP failures and says what each Remove takes away, as apps/web (#54291)", () => {
  const app = ProjectId.make("app");
  const other = ProjectId.make("other");
  const row = (name: string, projectId: ProjectId | null) => ({
    name,
    canDisable: true,
    definedBy: projectId === null ? ("agent" as const) : ("project" as const),
    projectId,
    key: name,
    provider: "Codex",
  });
  const rows = [row("env", null), row("mine", app), row("theirs", other)];
  assert.deepStrictEqual(
    scopedMcpFailures(rows, [app]).map(({ name }) => name),
    ["env", "mine"],
  );
  assert.strictEqual(scopedMcpFailures(rows, null).length, 3);

  const http: McpServerTransport = {
    type: "http",
    url: "https://tracker.example/mcp",
    headers: [],
  };
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    mcpServers: { tracker: { enabled: true, transport: http } },
    projectSettingsOverrides: {
      [app]: { mcpServers: { docs: { enabled: true, transport: http } } },
    },
  };
  assert.deepStrictEqual(
    mcpFailureRemoveSource({ ...row("tracker", null), definedBy: "settings" }, settings, null),
    { kind: "config", http: true, projectId: null, projectLabel: null },
  );
  assert.deepStrictEqual(mcpFailureRemoveSource(row("docs", app), settings, "/work/app"), {
    kind: "config",
    http: true,
    projectId: app,
    projectLabel: "/work/app",
  });
  assert.deepStrictEqual(mcpFailureRemoveSource(row("linear", null), settings, null), {
    kind: "agent",
  });
  // T3 gives agents a server by that name, so turning the agent's off would hide T3's too.
  assert.isNull(mcpFailureRemoveSource(row("tracker", null), settings, null));
  assert.isNull(
    mcpFailureRemoveSource({ ...row("linear", null), canDisable: false }, settings, null),
  );
});
