import {
  type Bot,
  DEFAULT_SERVER_SETTINGS,
  type ModelSelection,
  ProjectId,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import {
  botToDraft,
  botUpsertInput,
  EMPTY_BOT_DRAFT,
  ownerGatewayServers,
  ownerGatewayState,
  toggleOwnerGatewayServer,
} from "./botEditor.logic";

const selection = { instanceId: "claudeAgent", model: "claude-haiku-4-5" } as ModelSelection;

it("sends a bot's character only when the draft changed it, and null to clear it", () => {
  const saved = botToDraft({
    id: "bot:1",
    name: "Helper",
    kind: "personal",
    avatar: "pip",
    avatarCharacter: "sprout",
    instructions: "Help.",
    modelSelection: selection,
    runtimeMode: "full-access",
    projectId: "project-1",
    workspaceStrategy: { type: "root" },
    toolPolicy: { mcpServers: [], allow: [], deny: [] },
    wake: { mentions: true, directMessages: true, routines: true },
    enabled: true,
  } as unknown as Bot);
  expect(saved.avatarCharacter).toBe("sprout");

  const unchanged = botUpsertInput(saved, selection, undefined, saved);
  expect("avatarCharacter" in unchanged).toBe(false);
  expect(
    botUpsertInput({ ...saved, avatarCharacter: "moth" }, selection, undefined, saved)
      .avatarCharacter,
  ).toBe("moth");
  expect(
    botUpsertInput({ ...saved, avatarCharacter: null }, selection, undefined, saved)
      .avatarCharacter,
  ).toBeNull();

  const created = botUpsertInput({ ...EMPTY_BOT_DRAFT, name: "New" }, selection);
  expect("avatarCharacter" in created).toBe(false);
  expect(
    botUpsertInput({ ...EMPTY_BOT_DRAFT, name: "New", avatarCharacter: "moth" }, selection)
      .avatarCharacter,
  ).toBe("moth");
});

const http = (url: string) => ({ type: "http" as const, url, headers: [] });

it("lists the owner's enabled gateway servers, the project's overrides applied", () => {
  const projectId = ProjectId.make("project-1");
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    mcpServers: {
      trusphere: { enabled: true, transport: http("https://trusphere.test/mcp") },
      glean: { enabled: true, transport: http("https://glean.test/mcp") },
      sheets: { enabled: false, transport: http("https://sheets.test/mcp") },
      "t3-code": { enabled: true, transport: http("https://t3.test/mcp") },
    },
    projectSettingsOverrides: {
      [projectId]: {
        mcpServers: {
          glean: { enabled: false },
          tracker: { enabled: true, transport: http("https://tracker.test/mcp") },
        },
      },
    },
  };
  expect(ownerGatewayServers(settings, null)).toEqual(["glean", "trusphere"]);
  expect(ownerGatewayServers(settings, projectId)).toEqual(["tracker", "trusphere"]);
});

it("inherits the owner's gateway by default, and saves the choices made", () => {
  const legacy = botToDraft({
    id: "bot:1",
    name: "Inbox Triage",
    kind: "personal",
    instructions: "",
    modelSelection: selection,
    runtimeMode: "full-access",
    projectId: "project-1",
    workspaceStrategy: { type: "root" },
    toolPolicy: { mcpServers: [], allow: [], deny: [] },
    wake: { mentions: true, directMessages: true, routines: true },
    enabled: true,
  } as unknown as Bot);
  const servers = ["glean", "sheets", "tailscale", "trusphere"];
  expect(ownerGatewayState(legacy, servers).included).toEqual(servers);
  expect(legacy.ownerGatewayShare).toBe(false);

  const edited = { ...legacy, ...toggleOwnerGatewayServer(legacy, "tailscale") };
  expect(ownerGatewayState(edited, servers).included).toEqual(["glean", "sheets", "trusphere"]);
  expect(botUpsertInput(edited, selection).toolPolicy.ownerGateway).toEqual({
    inherit: true,
    exclude: ["tailscale"],
    shareWithOthers: false,
  });
  const back = { ...edited, ...toggleOwnerGatewayServer(edited, "tailscale") };
  expect(back.ownerGatewayExclude).toEqual([]);
  expect(ownerGatewayState({ ...legacy, ownerGatewayInherit: false }, servers).included).toEqual(
    [],
  );
  expect(ownerGatewayState({ ...legacy, kind: "team" }, servers).available).toBe(false);
});
