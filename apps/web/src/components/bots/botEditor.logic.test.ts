import { type Bot, DEFAULT_BOT_ACCESS } from "@t3tools/contracts/bots";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  addAccessPerson,
  addFallback,
  moveFallback,
  botToDraft,
  botUpsertInput,
  configureTruHubOfferShown,
  EMPTY_BOT_DRAFT,
  fullAccessOfferShown,
  ownerGatewayOfferShown,
  ownerGatewayServers,
  ownerGatewayState,
  removeAccessPerson,
  setAccessLevel,
  setOwnerGatewayInherit,
  toggleOwnerGatewayServer,
} from "./botEditor.logic";

const selection = { instanceId: "claudeAgent", model: "claude-haiku-4-5" } as ModelSelection;

it("keeps an ordered fallback list, one entry per provider, and sends null for the default", () => {
  const claude2 = { instanceId: "claude2", model: "claude-sonnet" } as ModelSelection;
  const codex = { instanceId: "codex", model: "gpt-5.5" } as ModelSelection;
  const list = addFallback(addFallback([], claude2), codex);
  expect(list).toEqual([claude2, codex]);
  expect(addFallback(list, { ...claude2, model: "claude-opus" })).toEqual([
    codex,
    { ...claude2, model: "claude-opus" },
  ]);
  expect(moveFallback(list, 1, -1)).toEqual([codex, claude2]);
  expect(moveFallback(list, 0, -1)).toBe(list);
  const draft = { ...EMPTY_BOT_DRAFT, name: "Upstream Sync" };
  expect(botUpsertInput(draft, selection).fallbackModelSelections).toBeNull();
  expect(
    botUpsertInput({ ...draft, fallbackModelSelections: list }, selection).fallbackModelSelections,
  ).toEqual(list);
});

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

const savedBot = (toolPolicy: Bot["toolPolicy"], extra: Partial<Bot> = {}) =>
  ({
    id: "bot:1",
    name: "Inbox Triage",
    kind: "personal",
    instructions: "",
    modelSelection: selection,
    runtimeMode: "full-access",
    projectId: "project-1",
    workspaceStrategy: { type: "root" },
    toolPolicy,
    wake: { mentions: true, directMessages: true, routines: true },
    enabled: true,
    ...extra,
  }) as unknown as Bot;

it("gives a new bot the owner's gateway, and saves the choices made", () => {
  const servers = ["glean", "sheets", "tailscale", "trusphere"];
  const fresh = { ...EMPTY_BOT_DRAFT, name: "Inbox Triage" };
  expect(ownerGatewayState(fresh, servers).included).toEqual(servers);
  expect(fresh.ownerGatewayShare).toBe(false);
  expect(botUpsertInput(fresh, selection).toolPolicy.ownerGateway).toEqual({
    inherit: true,
    exclude: [],
    shareWithOthers: false,
  });

  const saved = botToDraft(
    savedBot({
      mcpServers: [],
      allow: [],
      deny: [],
      ownerGateway: { inherit: true, exclude: [], shareWithOthers: false },
    }),
  );
  const edited = { ...saved, ...toggleOwnerGatewayServer(saved, "tailscale") };
  expect(ownerGatewayState(edited, servers).included).toEqual(["glean", "sheets", "trusphere"]);
  expect(botUpsertInput(edited, selection).toolPolicy.ownerGateway).toEqual({
    inherit: true,
    exclude: ["tailscale"],
    shareWithOthers: false,
  });
  const back = { ...edited, ...toggleOwnerGatewayServer(edited, "tailscale") };
  expect(back.ownerGatewayExclude).toEqual([]);
  expect(ownerGatewayState({ ...saved, ownerGatewayInherit: false }, servers).included).toEqual([]);
  expect(ownerGatewayState({ ...saved, kind: "team" }, servers).available).toBe(false);
});

it("keeps a bot made before the gateway setting as it was until its owner chooses", () => {
  const servers = ["glean", "sheets"];
  const legacy = botToDraft(savedBot({ mcpServers: ["sheets"], allow: [], deny: [] }));
  expect(legacy.ownerGatewayInherit).toBe(false);
  expect(ownerGatewayState(legacy, servers).included).toEqual([]);
  // Saving it for any other change leaves the setting out, so the server keeps it unanswered.
  expect("ownerGateway" in botUpsertInput(legacy, selection).toolPolicy).toBe(false);

  const turnedOn = { ...legacy, ...setOwnerGatewayInherit(true) };
  expect(ownerGatewayState(turnedOn, servers).included).toEqual(servers);
  expect(botUpsertInput(turnedOn, selection).toolPolicy.ownerGateway).toEqual({
    inherit: true,
    exclude: [],
    shareWithOthers: false,
  });
  const excluded = { ...legacy, ...toggleOwnerGatewayServer(legacy, "glean") };
  expect(botUpsertInput(excluded, selection).toolPolicy.ownerGateway?.exclude).toEqual(["glean"]);
});

it("offers the gateway only to the owner of a Personal bot the server marks", () => {
  const legacy = savedBot({ mcpServers: [], allow: [], deny: [] }, { ownerGatewayOffer: true });
  expect(ownerGatewayOfferShown(legacy, true)).toBe(true);
  expect(ownerGatewayOfferShown(legacy, false)).toBe(false);
  expect(ownerGatewayOfferShown({ ...legacy, kind: "team" }, true)).toBe(false);
  const answered = savedBot({
    mcpServers: [],
    allow: [],
    deny: [],
    ownerGateway: { inherit: false, exclude: [], shareWithOthers: false, offerDismissed: true },
  });
  expect(ownerGatewayOfferShown(answered, true)).toBe(false);
});

it("gives a new bot's draft full access, sent as the single wildcard", () => {
  expect(EMPTY_BOT_DRAFT.allow).toBe("*");
  const input = botUpsertInput({ ...EMPTY_BOT_DRAFT, name: "New" }, selection);
  expect(input.toolPolicy.allow).toEqual(["*"]);
  // The server stamps the offer state; the editor never sends it.
  expect(input.toolPolicy.fullAccessOffer).toBeUndefined();
});

it("offers full access to whoever may change a bot the server marks, before the gateway", () => {
  const legacy = savedBot(
    { mcpServers: [], allow: ["Read"], deny: [] },
    { fullAccessOffer: true, ownerGatewayOffer: true },
  );
  expect(fullAccessOfferShown(legacy, true)).toBe(true);
  expect(fullAccessOfferShown(legacy, false)).toBe(false);
  expect(fullAccessOfferShown({ ...legacy, kind: "team" }, true)).toBe(true);
  // One card at a time: the gateway offer waits until this one is answered.
  expect(ownerGatewayOfferShown(legacy, true)).toBe(false);
  const { fullAccessOffer: _answered, ...rest } = legacy;
  expect(fullAccessOfferShown(rest, true)).toBe(false);
  expect(ownerGatewayOfferShown(rest, true)).toBe(true);
});

it("lets a new Personal bot set up The Hub, and asks once for an older one", () => {
  const fresh = { ...EMPTY_BOT_DRAFT, name: "New" };
  expect(botUpsertInput(fresh, selection).toolPolicy.configureTruHub).toEqual({ enabled: true });
  const team = { ...fresh, kind: "team" as const };
  expect(botUpsertInput(team, selection).toolPolicy.configureTruHub).toBeUndefined();

  const legacy = savedBot({ mcpServers: [], allow: [], deny: [] }, { configureTruHubOffer: true });
  const draft = botToDraft(legacy);
  expect(draft.configureTruHub).toBe(false);
  // Saving it for any other change leaves the offer unanswered.
  expect(botUpsertInput(draft, selection).toolPolicy.configureTruHub).toBeUndefined();
  const turnedOff = botToDraft(
    savedBot({ mcpServers: [], allow: [], deny: [], configureTruHub: { enabled: true } }),
  );
  expect(
    botUpsertInput({ ...turnedOff, configureTruHub: false }, selection).toolPolicy.configureTruHub,
  ).toEqual({ enabled: false });

  expect(configureTruHubOfferShown(legacy, true)).toBe(true);
  expect(configureTruHubOfferShown(legacy, false)).toBe(false);
  // One card at a time, after the gateway's.
  expect(configureTruHubOfferShown({ ...legacy, ownerGatewayOffer: true }, true)).toBe(false);
});

describe("team bot access", () => {
  const bryant = { id: "p-bryant", displayName: "Bryant" };

  it("lists people once, as users first, and changes or removes them", () => {
    const added = addAccessPerson(addAccessPerson(DEFAULT_BOT_ACCESS, bryant), bryant);
    expect(added.people).toEqual([{ personId: "p-bryant", displayName: "Bryant", level: "user" }]);
    const operator = setAccessLevel(added, "p-bryant", "operator");
    expect(operator.people[0]?.level).toBe("operator");
    expect(removeAccessPerson(operator, "p-bryant").people).toEqual([]);
  });

  it("sends the access list for team bots only, with no window cap until the owner picks one", () => {
    const access = {
      ...addAccessPerson(DEFAULT_BOT_ACCESS, bryant),
      mode: "listed" as const,
    };
    const team = botUpsertInput(
      { ...EMPTY_BOT_DRAFT, name: "Sync", kind: "team", access },
      selection,
    );
    expect(team.access).toEqual(access);
    expect(team.access?.maxWriteWindow).toBeUndefined();
    const personal = botUpsertInput({ ...EMPTY_BOT_DRAFT, name: "Pal", access }, selection);
    expect(personal.access).toBeUndefined();
  });
});
