import {
  suggestMcpServerName,
  type AgentMcpServer,
  type McpServerConfig,
} from "@t3tools/contracts/agentTools";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { BUILT_IN_TOOL_GROUPS, type BuiltInToolGroup } from "@t3tools/contracts/settings";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { scopedSwitch } from "./scopedSwitch.ts";
import { builtInToolsSettings, isAgentMcpServerInT3 } from "./toolsSettings.ts";

const transport = { type: "http", url: "https://tracker.example/mcp", headers: [] } as const;
const agentServer = (
  name: string,
  serverTransport: AgentMcpServer["transport"] = transport,
): AgentMcpServer => ({
  name,
  transport: serverTransport,
  valuesToEnter: [],
  dropped: [],
  sources: [],
});
const saved: McpServerConfig = { enabled: true, transport };

describe("isAgentMcpServerInT3", () => {
  it("recognizes the numbered name an import picks for a long or reserved name", () => {
    for (const [name, taken] of [
      ["a".repeat(60), new Set(["a".repeat(48)])],
      ["t3-code", new Set(["t3-code-2"])],
    ] as const) {
      const server = agentServer(name);
      const imported = suggestMcpServerName(name, taken);
      expect(isAgentMcpServerInT3(server, { [imported]: saved })).toBe(true);
      expect(
        isAgentMcpServerInT3(server, {
          [imported]: { ...saved, transport: { ...transport, url: "https://other.example/mcp" } },
        }),
      ).toBe(false);
    }
  });

  it("pairs each variable once, ignoring case only in HTTP header names", () => {
    type Variable = { name: string; value: string; sensitive: boolean };
    const http = (headers: ReadonlyArray<Variable>) => ({
      type: "http" as const,
      url: transport.url,
      headers,
    });
    const stdio = (env: ReadonlyArray<Variable>) => ({
      type: "stdio" as const,
      command: "node",
      args: [],
      env,
    });
    const v = (name: string, value: string, sensitive = false) => ({ name, value, sensitive });
    const cases = [
      [
        http([v("Authorization", "", true), v("X-Key", "${KEY}")]),
        http([v("authorization", "", true), v("x-key", "${KEY}")]),
        true,
      ],
      [http([v("X-Key", "${KEY}")]), http([v("x-key", "${OTHER}")]), false],
      [http([v("X", "one"), v("x", "one")]), http([v("x", "one"), v("X", "two")]), false],
      [http([v("X", "", true), v("x", "two")]), http([v("X", "one"), v("x", "two")]), true],
      [stdio([v("API_KEY", "${API_KEY}")]), stdio([v("api_key", "${API_KEY}")]), false],
    ] as const;
    for (const [found, own, expected] of cases) {
      expect(
        isAgentMcpServerInT3(agentServer("s", found), { s: { enabled: true, transport: own } }),
      ).toBe(expected);
    }
  });
});

describe("builtInToolsSettings", () => {
  type TestEnvironment = Parameters<typeof builtInToolsSettings>[0][number] & {
    readonly label: string;
  };
  const environment = (
    label: string,
    disabled: ReadonlyArray<BuiltInToolGroup> = [],
    overrides: Partial<
      Pick<TestEnvironment, "settings" | "builtInToolGroups" | "policy" | "canWriteSettings">
    > = {},
  ): TestEnvironment => ({
    environmentId: EnvironmentId.make(label),
    label,
    settings: { disabledBuiltInToolGroups: disabled },
    builtInToolGroups: true,
    policy: undefined,
    canWriteSettings: true,
    ...overrides,
  });
  type View = NonNullable<ReturnType<typeof builtInToolsSettings<ReturnType<typeof environment>>>>;
  const groupOf = (view: View, group: BuiltInToolGroup) =>
    group === "all"
      ? view.master
      : view.sections.flatMap(({ rows }) => rows).find((row) => row.group === group)!;
  const keyOf = (
    environments: ReadonlyArray<ReturnType<typeof environment>>,
    group: BuiltInToolGroup = "ci",
  ) => groupOf(builtInToolsSettings(environments, false)!, group).key;

  it("keeps the master separate and shows each individual group once", () => {
    const { master, sections } = builtInToolsSettings([environment("a")], false)!;
    expect(master.group).toBe("all");
    const groups = sections.flatMap(({ rows }) => rows.map(({ group }) => group));
    expect(groups).toHaveLength(BUILT_IN_TOOL_GROUPS.length);
    expect(new Set(groups)).toEqual(new Set(BUILT_IN_TOOL_GROUPS));
  });

  it("disables groups under the master override without overwriting individual choices", () => {
    const overridden = builtInToolsSettings([environment("a", ["all", "ci"])], false)!;
    const restored = builtInToolsSettings([environment("a", ["ci"])], false)!;
    expect(overridden.master.targets[0]?.on).toBe(true);
    expect(restored.master.targets[0]?.on).toBe(false);
    expect(restored.master.patch(true)).toEqual({
      setBuiltInToolGroupOff: { group: "all", off: true },
    });
    expect(overridden.master.patch(false)).toEqual({
      setBuiltInToolGroupOff: { group: "all", off: false },
    });
    expect(overridden.groupsDisabled).toBe(true);
    expect(
      overridden.sections
        .flatMap(({ rows }) => rows)
        .every((row) => {
          const state = scopedSwitch(row.targets, mSource);
          return !state.value && state.disabled && state.writes(true).length === 0;
        }),
    ).toBe(true);
    expect(groupOf(restored, "ci").targets[0]?.on).toBe(false);
    expect(groupOf(restored, "issues").targets[0]?.on).toBe(true);
    expect(groupOf(restored, "ci").patch(true)).toEqual({
      setBuiltInToolGroupOff: { group: "ci", off: false },
    });
    expect(groupOf(restored, "issues").patch(false)).toEqual({
      setBuiltInToolGroupOff: { group: "issues", off: true },
    });
  });

  it("writes only to eligible environments in a mixed scope", () => {
    const overridden = environment("a", ["all"]);
    const writable = environment("b");
    const readOnly = environment("c", [], { canWriteSettings: false });
    const managed = environment("d", [], {
      policy: { organization: "Acme", lockedSettings: ["disabledBuiltInToolGroups"] },
    });
    const unsupported = environment("e", [], { builtInToolGroups: undefined });
    const scoped = [overridden, writable, readOnly, managed, unsupported];
    const view = builtInToolsSettings(scoped, false)!;
    const master = scopedSwitch(view.master.targets, mSource);
    expect(master.mixed).toBe(true);
    expect(master.writes(true)).toEqual([writable]);
    expect(master.writes(false)).toEqual([overridden]);
    expect(scopedSwitch(groupOf(view, "ci").targets, mSource).writes(false)).toEqual([writable]);
    expect(
      scopedSwitch(builtInToolsSettings(scoped, true)!.master.targets, mSource).writes(true),
    ).toEqual([]);
    expect(
      builtInToolsSettings([unsupported, environment("b", [], { settings: null })], false),
    ).toBeNull();
  });

  it("resets optimistic group switches when targets or the master override change", () => {
    const a = environment("a");
    const b = environment("b");
    const aWithOverride = environment("a", ["all"]);
    const keyA = keyOf([a]);
    expect(keyA).not.toBe(keyOf([b]));
    expect(keyOf([a, b])).not.toBe(keyA);
    expect(keyOf([b, a])).toBe(keyOf([a, b]));
    expect(keyOf([environment("a", ["ci"])])).toBe(keyA);
    expect(keyOf([environment("a", [], { builtInToolGroups: false }), b])).toBe(keyOf([b]));
    expect(keyOf([a], "issues")).not.toBe(keyA);
    expect(keyOf([aWithOverride])).not.toBe(keyA);
    expect(keyOf([aWithOverride, b])).not.toBe(keyOf([a, b]));
    expect(keyOf([aWithOverride, b], "all")).toBe(keyOf([a, b], "all"));
  });
});
