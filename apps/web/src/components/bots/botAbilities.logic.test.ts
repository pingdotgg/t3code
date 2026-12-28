import { describe, expect, it } from "vite-plus/test";

import { type BotAbilitiesState, type GatewayAbilityView } from "@t3tools/contracts/mcpGateway";
import { type BotId } from "@t3tools/contracts/baseSchemas";
import { BOT_SHARED_ALLOW_GLOBS, DEFAULT_BOT_ALLOW_GLOBS } from "@t3tools/contracts/bots";

import {
  allowForAccessMode,
  applyBotAbilityLevels,
  botAccessMode,
  botLocalMcpAllowed,
  botPresetLevels,
  canViewBotAdvanced,
  gatewayAbilityGroups,
  gatewayAbilityLevels,
  botAbilityLevel,
  checkBotGlobs,
  setBotAbilityLevel,
} from "./botAbilities.logic";

describe("bot abilities", () => {
  it("gives a new bot every ability at its fullest", () => {
    expect(botAbilityLevel("files", DEFAULT_BOT_ALLOW_GLOBS, [])).toBe("act");
    expect(botAbilityLevel("browser", DEFAULT_BOT_ALLOW_GLOBS, [])).toBe("act");
    expect(botAbilityLevel("botOps", DEFAULT_BOT_ALLOW_GLOBS, [])).toBe("act");
  });

  it("reads levels through the fence, deny included", () => {
    expect(botAbilityLevel("files", ["Read", "Write"], ["Write"])).toBe("read");
    expect(botAbilityLevel("files", ["*"], [])).toBe("act");
    expect(botAbilityLevel("browser", ["Read"], [])).toBe("off");
  });

  it("swaps one ability's globs and keeps custom lines", () => {
    const allow = ["mcp__custom__search", "Read", "Write", "Edit", "Glob", "Grep"];
    expect(setBotAbilityLevel(allow, "files", "read", "brain")).toEqual([
      "mcp__custom__search",
      "Read",
      "Glob",
      "Grep",
    ]);
    expect(setBotAbilityLevel(allow, "files", "off", "brain")).toEqual(["mcp__custom__search"]);
  });

  it("adds shell commands only for an attached project", () => {
    expect(setBotAbilityLevel([], "files", "act", "project")).toContain("Bash");
    expect(setBotAbilityLevel([], "files", "act", "brain")).not.toContain("Bash");
  });
});

describe("access modes", () => {
  it("starts a new bot at full access", () => {
    expect(botAccessMode(DEFAULT_BOT_ALLOW_GLOBS)).toBe("full");
    expect(botAccessMode(["Read", "*"])).toBe("full");
  });

  it("names the narrow presets, in any order, and anything else custom", () => {
    expect(botAccessMode(["Grep", "Glob", "Edit", "Write", "Read"])).toBe("files");
    expect(botAccessMode(allowForAccessMode("filesShell", ["*"]))).toBe("filesShell");
    expect(botAccessMode(["Read", "Write", "Edit", "Glob", "Grep", "Bash", "WebFetch"])).toBe(
      "custom",
    );
    expect(botAccessMode(BOT_SHARED_ALLOW_GLOBS)).toBe("custom");
  });

  it("narrows full access to a preset, or to every ability it shows for custom", () => {
    expect(allowForAccessMode("files", ["*"])).toEqual(["Read", "Glob", "Grep", "Write", "Edit"]);
    expect(allowForAccessMode("filesShell", ["*"])).toContain("Bash");
    const custom = allowForAccessMode("custom", ["*", "mcp__custom__x"]);
    expect(custom).not.toContain("*");
    expect(custom).toContain("mcp__custom__x");
    expect(custom).toContain("Bash");
    expect(botAbilityLevel("browser", custom, [])).toBe("act");
    // Custom keeps a list that is already narrow as it is.
    expect(allowForAccessMode("custom", ["Read"])).toEqual(["Read"]);
    expect(allowForAccessMode("full", ["Read"])).toEqual(["*"]);
  });

  it("narrows full access when one ability changes, instead of keeping the wildcard", () => {
    const allow = setBotAbilityLevel(["*"], "browser", "off", "brain");
    expect(allow).not.toContain("*");
    expect(botAbilityLevel("browser", allow, [])).toBe("off");
    expect(botAbilityLevel("files", allow, [])).toBe("act");
    const preset = applyBotAbilityLevels(["*"], botPresetLevels("blank"), "brain");
    expect(preset).not.toContain("*");
    expect(botAbilityLevel("botOps", preset, [])).toBe("off");
  });
});

describe("checkBotGlobs", () => {
  it("flags invalid patterns and unattached servers by line", () => {
    expect(checkBotGlobs("Read\n\nbad glob[\nmcp__linear__*\nmcp__t3-code__x", ["github"])).toEqual(
      [
        { kind: "invalid", line: 3, glob: "bad glob[" },
        { kind: "unattachedServer", line: 4, glob: "mcp__linear__*", server: "linear" },
      ],
    );
  });
});

describe("presets and roles", () => {
  it("applies a template's levels and keeps custom lines", () => {
    const allow = applyBotAbilityLevels(
      ["mcp__custom__x", ...BOT_SHARED_ALLOW_GLOBS],
      botPresetLevels("blank"),
      "brain",
    );
    expect(allow).toContain("mcp__custom__x");
    expect(botAbilityLevel("files", allow, [])).toBe("act");
    expect(botAbilityLevel("browser", allow, [])).toBe("off");
    expect(botAbilityLevel("botOps", allow, [])).toBe("off");
  });

  it("shows Advanced to builders only and keeps local MCP servers off Team bots", () => {
    expect(canViewBotAdvanced("employee")).toBe(false);
    expect(canViewBotAdvanced("compliance_officer")).toBe(false);
    expect(canViewBotAdvanced("bot_builder")).toBe(true);
    expect(botLocalMcpAllowed("personal", false)).toBe(true);
    expect(botLocalMcpAllowed("team", false)).toBe(false);
    expect(botLocalMcpAllowed("team", true)).toBe(true);
  });
});

describe("gateway abilities", () => {
  const ability = (patch: Partial<GatewayAbilityView>): GatewayAbilityView => ({
    id: "gw.x",
    title: "X",
    summary: "",
    category: "company",
    locality: "trusphere_gateway",
    catalogServerId: null,
    toolsets: [],
    toolCount: { read: 1, write: 1 },
    supportsReadOnly: true,
    actsSummary: "bot_on_behalf_of",
    actsDetail: "",
    currentAccess: "off",
    effectiveAccess: "off",
    blockedReason: null,
    blockedExplanation: null,
    canRequestAccess: false,
    connectionState: "not_needed",
    connectProvider: null,
    exceptionExpiresAt: null,
    autoPrivateConversation: false,
    ...patch,
  });

  it("groups gateway rows by category and leaves workspace rows to the fence", () => {
    const state = {
      abilities: [
        ability({ id: "gw.calendar", category: "personal_apps" }),
        ability({ id: "local.brain", category: "workspace", locality: "local_or_hosted" }),
        ability({ id: "gw.tickets" }),
      ],
    } as unknown as BotAbilitiesState & { botId: BotId };
    expect(
      gatewayAbilityGroups(state).map((group) => [
        group.category,
        group.abilities.map((row) => row.id),
      ]),
    ).toEqual([
      ["company", ["gw.tickets"]],
      ["personal_apps", ["gw.calendar"]],
    ]);
  });

  it("offers Read only where the ability supports it", () => {
    expect(gatewayAbilityLevels(ability({ supportsReadOnly: false }))).toEqual([
      "off",
      "read_write",
    ]);
  });
});
