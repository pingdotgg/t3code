import { BOT_SHARED_ALLOW_GLOBS, BotError, type Bot } from "@t3tools/contracts/bots";
import { BotId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type BotSecretRequest } from "@t3tools/contracts/botLifecycle";
import { type ServerProvider } from "@t3tools/contracts/server";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as Cause from "effect/Cause";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { BotSecretRequestCards } from "../bots/BotSecretRequestCards";
import { botUpsertInput, EMPTY_BOT_DRAFT } from "../bots/botEditor.logic";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { BotsSection } from "./BotsSettings";

const environmentId = EnvironmentId.make("laptop");
const projectId = ProjectId.make("project");
const instanceId = ProviderInstanceId.make("claudeAgent");

const bot: Bot = {
  id: BotId.make("helper"),
  name: "Helper",
  kind: "team",
  owner: "me",
  instructions: "Help the team.",
  rulesRev: 1,
  modelSelection: { instanceId, model: "claude-sonnet-5" },
  runtimeMode: "approval-required",
  projectId,
  workspaceStrategy: { type: "root" },
  toolPolicy: { mcpServers: ["trusphere"], allow: ["Read"], deny: [] },
  wake: { mentions: true, directMessages: true, routines: false },
  enabled: true,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

const providers: ReadonlyArray<ServerProvider> = [
  {
    instanceId,
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-01T00:00:00.000Z",
    models: [
      {
        slug: "claude-sonnet-5",
        name: "Sonnet 5",
        isCustom: false,
        capabilities: createModelCapabilities({ optionDescriptors: [] }),
      },
    ],
    skills: [],
    slashCommands: [],
  },
];

const state = vi.hoisted(() => ({
  bots: [] as Bot[],
  providers: [] as ReadonlyArray<ServerProvider>,
  upsert: vi.fn(),
  setEnabled: vi.fn(),
  answerOffer: vi.fn(),
  answerFullAccess: vi.fn(),
  answerConfigureTruHub: vi.fn(),
  remove: vi.fn(),
  message: vi.fn(),
  navigate: vi.fn(),
  confirm: vi.fn(),
  acceptSkill: vi.fn(),
  discardSkill: vi.fn(),
  setBehaviours: vi.fn(),
  secretRequests: [] as BotSecretRequest[],
  answerSecret: vi.fn(),
  cancelSecret: vi.fn(),
}));
const allowed = Atom.make(true);

vi.mock("../../state/bots", () => ({
  botsEnvironment: {
    list: () => "list",
    upsert: { run: state.upsert, permissionAtom: () => allowed },
    setEnabled: { run: state.setEnabled, permissionAtom: () => allowed },
    answerOwnerGatewayOffer: { run: state.answerOffer, permissionAtom: () => allowed },
    answerFullAccessOffer: { run: state.answerFullAccess, permissionAtom: () => allowed },
    answerConfigureTruHubOffer: {
      run: state.answerConfigureTruHub,
      permissionAtom: () => allowed,
    },
    delete: { run: state.remove, permissionAtom: () => allowed },
    message: { run: state.message, permissionAtom: () => allowed },
    skills: () => "skills",
    saveSkill: { run: vi.fn(), permissionAtom: () => allowed },
    acceptSkill: { run: state.acceptSkill, permissionAtom: () => allowed },
    discardSkill: { run: state.discardSkill, permissionAtom: () => allowed },
    removeSkill: { run: vi.fn(), permissionAtom: () => allowed },
    setBehaviours: { run: state.setBehaviours, permissionAtom: () => allowed },
    runProactiveNow: { run: vi.fn(), permissionAtom: () => allowed },
    secretRequests: () => "secretRequests",
    answerSecretRequest: { run: state.answerSecret, permissionAtom: () => allowed },
    cancelSecretRequest: { run: state.cancelSecret, permissionAtom: () => allowed },
  },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (atom: unknown) => ({
    data:
      atom === "skills"
        ? skillsResult
        : atom === "secretRequests"
          ? { requests: state.secretRequests }
          : { bots: state.bots },
    error: null,
    isPending: false,
    refresh: () => {},
  }),
}));
// Each command's `run` stands in for the command the component runs.
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { run: unknown }) => command.run,
}));
vi.mock(import("../../state/server"), async (original) => ({
  ...(await original()),
  serverEnvironment: {
    ...(await original()).serverEnvironment,
    providersValueAtom: (() => Atom.make(state.providers)) as never,
  },
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => [{ id: projectId, environmentId, title: "Project" }]) as never,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => DEFAULT_UNIFIED_SETTINGS) as never,
}));
vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({
    environment: { environmentId, connection: { phase: "connected" } },
  })) as never,
}));
vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => state.navigate) as never,
}));
vi.mock(import("../../confirmDialog"), async (original) => ({
  ...(await original()),
  requestConfirmDialog: (async (message: string) => state.confirm(message)) as never,
}));

const success = (value: unknown) => ({ _tag: "Success", value });

const skillsResult = {
  skills: [
    {
      name: "weekly-report",
      acceptedVersion: 1,
      versions: [
        {
          version: 2,
          status: "pending",
          proposedBy: "bot",
          description: "Shorter weekly report.",
          fileCount: 0,
          createdAt: "2026-12-02T00:00:00.000Z",
          decidedAt: null,
        },
        {
          version: 1,
          status: "accepted",
          proposedBy: "owner",
          description: "Weekly report.",
          fileCount: 0,
          createdAt: "2026-12-01T00:00:00.000Z",
          decidedAt: "2026-12-01T00:00:00.000Z",
        },
      ],
    },
  ],
  behaviours: {
    proactive: { enabled: false, intervalMinutes: 1440, instruction: "" },
    intro: { enabled: false },
    checkIn: { enabled: false, afterDays: 7 },
  },
};

function setup() {
  state.bots = [bot];
  state.providers = providers;
  state.upsert.mockReset().mockResolvedValue(success({ bot }));
  state.setEnabled.mockReset().mockResolvedValue(success({ bot }));
  state.answerOffer.mockReset();
  state.answerFullAccess.mockReset();
  state.answerConfigureTruHub.mockReset();
  state.remove.mockReset().mockResolvedValue(success({ id: bot.id }));
  state.message.mockReset();
  state.navigate.mockReset();
  state.confirm.mockReset().mockReturnValue(true);
  state.acceptSkill.mockReset().mockResolvedValue(success(skillsResult));
  state.discardSkill.mockReset().mockResolvedValue(success(skillsResult));
  state.setBehaviours.mockReset().mockResolvedValue(success(skillsResult));
  state.secretRequests = [];
  state.answerSecret.mockReset();
  state.cancelSecret.mockReset();
}

const BOT_CHAT = ThreadId.make("bot-chat");
const SECRET = "glsa_never_shown_0123456789";

const secretRequest = (overrides: Partial<BotSecretRequest> = {}): BotSecretRequest => ({
  requestId: "bsr_pending",
  actorPersonId: "owner",
  botRef: { _tag: "local", environmentId, botId: bot.id },
  environmentId,
  keyName: "GRAFANA_API_KEY",
  serviceTitle: "Grafana",
  approvedHost: "grafana.example.com",
  accessRecipients: [{ label: "Helper", ref: { _tag: "local", environmentId, botId: bot.id } }],
  expiresAt: "2099-01-01T00:30:00.000Z",
  singleUse: true,
  state: "pending",
  threadId: BOT_CHAT,
  ...overrides,
});

const level = (ability: string, name: string) =>
  page.getByRole("group", { name: `${ability} access level` }).getByRole("button", { name });

/** A bot narrowed to what new bots got before full access was the default. */
const DEFAULT_ALLOW_GLOBS = [...BOT_SHARED_ALLOW_GLOBS];

const personalBot: Bot = {
  ...bot,
  kind: "personal",
  name: "Scribe",
  instructions: "Write things down.",
  brainPath: "/bots/scribe",
  workspaceStrategy: { type: "existing_worktree", worktreePath: "/bots/scribe" },
  runtimeMode: "full-access",
  toolPolicy: { mcpServers: [], allow: DEFAULT_ALLOW_GLOBS, deny: [] },
  wake: { mentions: true, directMessages: true, routines: true },
};

describe("BotsSection", () => {
  it("lists bots and toggles one off", async () => {
    setup();
    await using _ = await render(<BotsSection />);
    await expect.element(page.getByText("Helper", { exact: true })).toBeVisible();
    await expect.element(page.getByText("claude-sonnet-5")).toBeVisible();
    await userEvent.click(page.getByRole("switch", { name: "Enable Helper" }));
    expect(state.setEnabled).toHaveBeenCalledWith({
      environmentId,
      input: { id: bot.id, enabled: false },
    });
  });

  it("sends the full editor defaults from the simple flow, including every wake and ability", async () => {
    setup();
    await using _ = await render(<BotsSection />);
    await userEvent.click(page.getByRole("button", { name: "New bot" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Name" }), personalBot.name);
    await userEvent.click(page.getByRole("button", { name: "Ember" }));
    await userEvent.click(page.getByRole("button", { name: "Summarize notes" }));
    const instructions =
      "Turn my meeting notes into a short summary. List who agreed to do what and when.";
    await expect
      .element(page.getByRole("textbox", { name: "What do you want it to do?" }))
      .toHaveValue(instructions);
    await userEvent.click(page.getByRole("button", { name: "Create bot" }));
    const input = botUpsertInput(
      {
        ...EMPTY_BOT_DRAFT,
        name: personalBot.name,
        avatar: "ember",
        avatarCharacter: "ember",
        instructions,
      },
      bot.modelSelection,
    );
    expect(state.upsert.mock.calls).toStrictEqual([[{ environmentId, input }]]);
    expect(input).toStrictEqual({
      name: personalBot.name,
      avatar: "ember",
      avatarCharacter: "ember",
      kind: "personal",
      instructions,
      modelSelection: bot.modelSelection,
      runtimeMode: "full-access",
      toolPolicy: {
        mcpServers: [],
        // A new personal bot gets full access, its owner's MCP gateway, and may set up The Hub.
        allow: ["*"],
        deny: [],
        ownerGateway: { inherit: true, exclude: [], shareWithOthers: false },
        configureTruHub: { enabled: true },
      },
      wake: { mentions: true, directMessages: true, routines: true },
      enabled: true,
      fallbackModelSelections: null,
    });
    expect(state.setBehaviours).not.toHaveBeenCalled();
  });

  it("keeps an unfenced default provider owner-only and blocks it for team bots", async () => {
    setup();
    state.providers = providers.map((provider) => ({ ...provider, supportsBotToolPolicy: false }));
    await using _ = await render(<BotsSection />);
    await userEvent.click(page.getByRole("button", { name: "New bot" }));
    const create = page.getByRole("button", { name: "Create bot" });
    const ownerNote = page.getByText(
      "This provider can't limit the bot's tools, so only you can use this bot.",
    );
    await expect.element(ownerNote).toBeVisible();
    await expect.element(create).toBeEnabled();
    await userEvent.click(page.getByRole("button", { name: "Team", exact: true }));
    await expect.element(create).toBeDisabled();
    await expect.element(ownerNote).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Just me" }));
    await expect.element(create).toBeEnabled();
    await expect.element(ownerNote).toBeVisible();
  });

  it("round-trips settings without resetting a worktree, wake choices or stored gateway secret", async () => {
    setup();
    const gateway = {
      name: "company",
      mcpUrl: "https://company.example/mcp",
      tokenUrl: "https://company.example/token",
      clientId: "helper",
      subjectTokenType: "email",
      extraParams: [
        { name: "audience", value: "a=b " },
        { name: "resource", value: "two" },
      ],
      ownerEmail: "owner@example.com",
    };
    const input = {
      id: bot.id,
      name: bot.name,
      kind: bot.kind,
      avatar: "moss",
      instructions: bot.instructions,
      modelSelection: bot.modelSelection,
      runtimeMode: bot.runtimeMode,
      projectId,
      workspaceStrategy: { type: "existing_worktree", worktreePath: "/projects/helper" },
      toolPolicy: { mcpServers: [], allow: ["Read", "mcp__company__*"], deny: ["Bash"] },
      wake: { mentions: false, directMessages: true, routines: false },
      enabled: false,
      gateway,
      access: { mode: "everyone", people: [] },
    } as const;
    state.bots = [{ ...bot, ...input, gateway: { ...gateway, clientSecretSet: true } }];
    await using _ = await render(<BotsSection />);
    await userEvent.click(page.getByRole("button", { name: "Edit Helper" }));
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    expect(state.upsert.mock.calls).toStrictEqual([
      [{ environmentId, input: { ...input, fallbackModelSelections: null } }],
    ]);
  });

  it("edits the default abilities and saves one tool glob per line", async () => {
    setup();
    state.bots = [personalBot];
    await using _ = await render(<BotsSection />);
    await userEvent.click(page.getByRole("button", { name: "Edit Scribe" }));
    await userEvent.click(page.getByRole("button", { name: "What it can use" }));
    await userEvent.click(page.getByRole("button", { name: "Advanced" }));
    await expect
      .element(page.getByRole("textbox", { name: "Allowed tools" }))
      .toHaveValue(DEFAULT_ALLOW_GLOBS.join("\n"));
    await expect
      .element(level("Notes and brain files", "Read & act"))
      .toHaveAttribute("aria-pressed", "true");
    await expect.element(level("Browse the web", "On")).toHaveAttribute("aria-pressed", "true");
    await expect
      .element(level("Routines and helper bots", "On"))
      .toHaveAttribute("aria-pressed", "true");
    await userEvent.fill(
      page.getByRole("textbox", { name: "Allowed tools" }),
      "Read\nmcp__trusphere__*",
    );
    await userEvent.fill(page.getByRole("textbox", { name: "Denied tools" }), "Bash");
    await userEvent.fill(page.getByRole("textbox", { name: "MCP servers" }), "trusphere, github");
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    expect(state.upsert).toHaveBeenCalledWith({
      environmentId,
      input: {
        id: bot.id,
        name: "Scribe",
        kind: "personal",
        instructions: "Write things down.",
        modelSelection: { instanceId, model: "claude-sonnet-5" },
        runtimeMode: "full-access",
        toolPolicy: {
          mcpServers: ["trusphere", "github"],
          allow: ["Read", "mcp__trusphere__*"],
          deny: ["Bash"],
        },
        wake: { mentions: true, directMessages: true, routines: true },
        enabled: true,
        fallbackModelSelections: null,
      },
    });
  });

  it("can attach a project to a bot with a dedicated folder", async () => {
    setup();
    state.bots = [personalBot];
    await using _ = await render(<BotsSection />);
    await userEvent.click(page.getByRole("button", { name: "Edit Scribe" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "Coder");
    await userEvent.click(page.getByRole("button", { name: "Where it runs" }));
    await userEvent.click(page.getByRole("button", { name: "Attached project" }));
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    expect(state.upsert).toHaveBeenCalledWith({
      environmentId,
      input: {
        id: bot.id,
        name: "Coder",
        kind: "personal",
        instructions: personalBot.instructions,
        modelSelection: { instanceId, model: "claude-sonnet-5" },
        runtimeMode: "full-access",
        projectId,
        workspaceStrategy: { type: "root" },
        toolPolicy: {
          mcpServers: [],
          allow: DEFAULT_ALLOW_GLOBS,
          deny: [],
        },
        wake: { mentions: true, directMessages: true, routines: true },
        enabled: true,
        fallbackModelSelections: null,
      },
    });
  });

  it("lets the user pick a mascot avatar when creating a bot", async () => {
    setup();
    await using _ = await render(<BotsSection />);
    await userEvent.click(page.getByRole("button", { name: "New bot" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "Fox");
    const emberButton = page.getByRole("button", { name: "Ember" });
    await userEvent.click(emberButton);
    await userEvent.click(page.getByRole("button", { name: "Mint", exact: true }));
    await expect.element(emberButton).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(page.getByRole("button", { name: "Create bot" }));
    expect(state.upsert).toHaveBeenCalledWith({
      environmentId,
      input: expect.objectContaining({
        name: "Fox",
        avatar: "ember",
        avatarColor: "mint",
      }),
    });
  });

  it("changes an ability without losing custom allowed globs", async () => {
    setup();
    state.bots = [personalBot];
    await using _ = await render(<BotsSection />);
    await userEvent.click(page.getByRole("button", { name: "Edit Scribe" }));
    for (const name of ["What it can use", "When it wakes up", "Advanced"]) {
      await userEvent.click(page.getByRole("button", { name }));
    }
    await userEvent.fill(
      page.getByRole("textbox", { name: "Allowed tools" }),
      "mcp__custom__search\nmcp__t3-code__preview_*",
    );
    await expect.element(level("Browse the web", "On")).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(level("Browse the web", "Off"));
    await expect
      .element(page.getByRole("textbox", { name: "Allowed tools" }))
      .toHaveValue("mcp__custom__search");
    // Routines start on; turning them back on restores the routines tool.
    await userEvent.click(page.getByRole("switch", { name: "Wake on routines" }));
    await userEvent.click(page.getByRole("switch", { name: "Wake on routines" }));
    await expect
      .element(level("Routines and helper bots", "On"))
      .toHaveAttribute("aria-pressed", "true");
    await expect
      .element(page.getByRole("textbox", { name: "Allowed tools" }))
      .toHaveValue("mcp__custom__search\nmcp__t3-code__bot_routines");
  });

  describe("full access", () => {
    const fullBot: Bot = {
      ...personalBot,
      toolPolicy: { mcpServers: [], allow: ["*"], deny: [], fullAccessOffer: "not-offered" },
    };
    const access = (name: string) =>
      page.getByRole("group", { name: "Access" }).getByRole("button", { name });
    const note = () => page.getByRole("note");
    const openAbilities = async () => {
      await userEvent.click(page.getByRole("button", { name: "Edit Scribe" }));
      await userEvent.click(page.getByRole("button", { name: "What it can use" }));
    };

    it("shows full access with a nudge, and one click narrows it to a preset", async () => {
      setup();
      state.bots = [fullBot];
      await using _ = await render(<BotsSection />);
      await openAbilities();
      await expect.element(access("Full access")).toHaveAttribute("aria-pressed", "true");
      await expect.element(note()).toBeVisible();
      await expect
        .element(note().getByText(/can use every tool a normal thread can/))
        .toBeVisible();
      await expect
        .element(page.getByRole("group", { name: "Browse the web access level" }))
        .not.toBeInTheDocument();
      await userEvent.click(access("Files only"));
      await expect.element(access("Files only")).toHaveAttribute("aria-pressed", "true");
      await expect.element(note()).not.toBeInTheDocument();
      await expect.element(level("Browse the web", "Off")).toHaveAttribute("aria-pressed", "true");
      await userEvent.click(page.getByRole("button", { name: "Save" }));
      expect(state.upsert.mock.calls[0]?.[0].input.toolPolicy.allow).toStrictEqual([
        "Read",
        "Glob",
        "Grep",
        "Write",
        "Edit",
      ]);
    });

    it("spells full access out for Custom, so turning one ability off narrows it", async () => {
      setup();
      state.bots = [fullBot];
      await using _ = await render(<BotsSection />);
      await openAbilities();
      await userEvent.click(page.getByRole("button", { name: "Advanced" }));
      await userEvent.click(access("Custom"));
      await expect.element(level("Browse the web", "On")).toHaveAttribute("aria-pressed", "true");
      await userEvent.click(level("Browse the web", "Off"));
      const allowed = page.getByRole("textbox", { name: "Allowed tools" });
      await expect.element(allowed).not.toHaveValue(expect.stringContaining("*"));
      await expect.element(allowed).toHaveValue(expect.stringContaining("Bash"));
      await expect.element(access("Custom")).toHaveAttribute("aria-pressed", "true");
      // And back: Full access is one click.
      await userEvent.click(access("Full access"));
      await expect.element(allowed).toHaveValue("*");
    });

    describe("offer for a bot made before the default", () => {
      // The server marks such a bot until its owner answers; its gateway offer waits behind it.
      const legacyBot: Bot = { ...personalBot, fullAccessOffer: true, ownerGatewayOffer: true };
      const answered = (accept: boolean): Bot => {
        const { fullAccessOffer: _offer, ...rest } = legacyBot;
        return accept
          ? {
              ...rest,
              ownerGatewayOffer: undefined as never,
              toolPolicy: {
                mcpServers: [],
                // The server keeps the bot's own list beside the wildcard, for anyone else.
                allow: ["*", ...DEFAULT_ALLOW_GLOBS],
                deny: [],
                fullAccessOffer: "accepted",
                ownerGateway: { inherit: true, exclude: [], shareWithOthers: false },
              },
            }
          : { ...rest, toolPolicy: { ...rest.toolPolicy, fullAccessOffer: "dismissed" } };
      };
      const offer = () => page.getByRole("region", { name: "Full access offer" });
      const gatewayOffer = () => page.getByRole("region", { name: "MCP gateway offer" });

      it("keeps the bot's list, one card at a time, until the owner answers", async () => {
        setup();
        state.bots = [legacyBot];
        await using _ = await render(<BotsSection />);
        await openAbilities();
        await expect.element(offer()).toBeVisible();
        await expect.element(gatewayOffer()).not.toBeInTheDocument();
        await expect.element(access("Custom")).toHaveAttribute("aria-pressed", "true");
        await userEvent.click(page.getByRole("button", { name: "Save" }));
        expect(state.upsert.mock.calls[0]?.[0].input.toolPolicy.allow).toStrictEqual(
          DEFAULT_ALLOW_GLOBS,
        );
        expect(state.answerFullAccess).not.toHaveBeenCalled();
      });

      it("gives full access when accepted, and the draft follows so a save keeps it", async () => {
        setup();
        state.bots = [legacyBot];
        state.answerFullAccess.mockImplementation(async () => {
          state.bots = [answered(true)];
          return success({ bot: answered(true) });
        });
        await using _ = await render(<BotsSection />);
        await openAbilities();
        await userEvent.click(offer().getByRole("button", { name: "Give full access" }));
        expect(state.answerFullAccess).toHaveBeenCalledWith({
          environmentId,
          input: { id: legacyBot.id, accept: true },
        });
        await expect.element(offer()).not.toBeInTheDocument();
        await expect.element(access("Full access")).toHaveAttribute("aria-pressed", "true");
        await expect
          .element(page.getByRole("switch", { name: "Use your MCP gateway" }))
          .toBeChecked();
        await userEvent.click(page.getByRole("button", { name: "Save" }));
        expect(state.upsert.mock.calls[0]?.[0].input.toolPolicy.allow).toStrictEqual([
          "*",
          ...DEFAULT_ALLOW_GLOBS,
        ]);
      });

      it("keeps its tools and never asks again once the owner says no", async () => {
        setup();
        state.bots = [legacyBot];
        state.answerFullAccess.mockImplementation(async () => {
          state.bots = [answered(false)];
          return success({ bot: answered(false) });
        });
        {
          await using _ = await render(<BotsSection />);
          await openAbilities();
          await userEvent.click(offer().getByRole("button", { name: "Keep its tools" }));
          expect(state.answerFullAccess).toHaveBeenCalledWith({
            environmentId,
            input: { id: legacyBot.id, accept: false },
          });
          await expect.element(offer()).not.toBeInTheDocument();
          await expect.element(access("Custom")).toHaveAttribute("aria-pressed", "true");
        }
        await using _ = await render(<BotsSection />);
        await openAbilities();
        await expect.element(offer()).not.toBeInTheDocument();
        // The gateway's own offer comes next.
        await expect.element(gatewayOffer()).toBeVisible();
      });
    });
  });

  describe("MCP gateway offer for a bot made before the setting", () => {
    // The server marks a Personal bot whose stored policy has no ownerGateway.
    const legacyBot: Bot = { ...personalBot, ownerGatewayOffer: true };
    const answered = (accept: boolean): Bot => {
      const { ownerGatewayOffer: _offer, ...rest } = legacyBot;
      return {
        ...rest,
        toolPolicy: {
          ...legacyBot.toolPolicy,
          ownerGateway: accept
            ? { inherit: true, exclude: [], shareWithOthers: false }
            : { inherit: false, exclude: [], shareWithOthers: false, offerDismissed: true },
        },
      };
    };
    const offer = () => page.getByRole("region", { name: "MCP gateway offer" });
    const openAbilities = async () => {
      await userEvent.click(page.getByRole("button", { name: "Edit Scribe" }));
      await userEvent.click(page.getByRole("button", { name: "What it can use" }));
    };

    it("leaves it off, and saving another change doesn't answer the offer", async () => {
      setup();
      state.bots = [legacyBot];
      await using _ = await render(<BotsSection />);
      await openAbilities();
      await expect.element(offer()).toBeVisible();
      await expect
        .element(page.getByRole("switch", { name: "Use your MCP gateway" }))
        .not.toBeChecked();
      await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "Scribe 2");
      await userEvent.click(page.getByRole("button", { name: "Save" }));
      expect(state.upsert.mock.calls[0]?.[0].input.toolPolicy).toStrictEqual({
        mcpServers: [],
        allow: DEFAULT_ALLOW_GLOBS,
        deny: [],
      });
      expect(state.answerOffer).not.toHaveBeenCalled();
    });

    it("turns the gateway on when accepted, and the offer stays gone", async () => {
      setup();
      state.bots = [legacyBot];
      state.answerOffer.mockImplementation(async () => {
        state.bots = [answered(true)];
        return success({ bot: answered(true) });
      });
      {
        await using _ = await render(<BotsSection />);
        await openAbilities();
        await userEvent.click(offer().getByRole("button", { name: "Turn on" }));
        expect(state.answerOffer).toHaveBeenCalledWith({
          environmentId,
          input: { id: legacyBot.id, accept: true },
        });
        await expect.element(offer()).not.toBeInTheDocument();
        await expect
          .element(page.getByRole("switch", { name: "Use your MCP gateway" }))
          .toBeChecked();
        // Saving the form keeps the answer.
        await userEvent.click(page.getByRole("button", { name: "Save" }));
        expect(state.upsert.mock.calls[0]?.[0].input.toolPolicy.ownerGateway).toStrictEqual({
          inherit: true,
          exclude: [],
          shareWithOthers: false,
        });
      }
      // A reload reads the bot as the server now reports it.
      await using _ = await render(<BotsSection />);
      await openAbilities();
      await expect
        .element(page.getByRole("switch", { name: "Use your MCP gateway" }))
        .toBeChecked();
      await expect.element(offer()).not.toBeInTheDocument();
    });

    it("stays off and never comes back once the owner says no", async () => {
      setup();
      state.bots = [legacyBot];
      state.answerOffer.mockImplementation(async () => {
        state.bots = [answered(false)];
        return success({ bot: answered(false) });
      });
      {
        await using _ = await render(<BotsSection />);
        await openAbilities();
        await userEvent.click(offer().getByRole("button", { name: "No thanks" }));
        expect(state.answerOffer).toHaveBeenCalledWith({
          environmentId,
          input: { id: legacyBot.id, accept: false },
        });
        await expect.element(offer()).not.toBeInTheDocument();
      }
      await using _ = await render(<BotsSection />);
      await openAbilities();
      await expect.element(offer()).not.toBeInTheDocument();
      // The normal switch still turns it on later.
      await userEvent.click(page.getByRole("switch", { name: "Use your MCP gateway" }));
      await userEvent.click(page.getByRole("button", { name: "Save" }));
      expect(state.upsert.mock.calls[0]?.[0].input.toolPolicy.ownerGateway).toStrictEqual({
        inherit: true,
        exclude: [],
        shareWithOthers: false,
      });
    });

    it("keeps the offer when the answer fails, and says why", async () => {
      setup();
      state.bots = [legacyBot];
      state.answerOffer.mockResolvedValue({
        _tag: "Failure",
        cause: Cause.fail(new BotError({ reason: "failed", message: "Could not save the bot." })),
      });
      await using _ = await render(<BotsSection />);
      await openAbilities();
      await userEvent.click(offer().getByRole("button", { name: "Turn on" }));
      await expect.element(offer().getByText("Could not save the bot.")).toBeVisible();
      await expect.element(offer().getByRole("button", { name: "Turn on" })).toBeVisible();
    });
  });

  describe("set-up-The Hub offer for a bot made before the setting", () => {
    // The server marks a Personal bot whose stored policy has no configureTruHub.
    const legacyBot: Bot = { ...personalBot, configureTruHubOffer: true };
    const answered = (accept: boolean): Bot => {
      const { configureTruHubOffer: _offer, ...rest } = legacyBot;
      return {
        ...rest,
        toolPolicy: {
          ...legacyBot.toolPolicy,
          configureTruHub: accept ? { enabled: true } : { enabled: false, offerDismissed: true },
        },
      };
    };
    const offer = () => page.getByRole("region", { name: "Change The Hub offer" });
    const theSwitch = () => page.getByRole("switch", { name: "Can set up The Hub for me" });
    const openAbilities = async () => {
      await userEvent.click(page.getByRole("button", { name: "Edit Scribe" }));
      await userEvent.click(page.getByRole("button", { name: "What it can use" }));
    };

    it("turns it on when accepted, the draft follows, and the offer stays gone", async () => {
      setup();
      state.bots = [legacyBot];
      state.answerConfigureTruHub.mockImplementation(async () => {
        state.bots = [answered(true)];
        return success({ bot: answered(true) });
      });
      {
        await using _ = await render(<BotsSection />);
        await openAbilities();
        await expect.element(theSwitch()).not.toBeChecked();
        await userEvent.click(offer().getByRole("button", { name: "Turn on" }));
        expect(state.answerConfigureTruHub).toHaveBeenCalledWith({
          environmentId,
          input: { id: legacyBot.id, accept: true },
        });
        await expect.element(offer()).not.toBeInTheDocument();
        await expect.element(theSwitch()).toBeChecked();
        await userEvent.click(page.getByRole("button", { name: "Save" }));
        expect(state.upsert.mock.calls[0]?.[0].input.toolPolicy.configureTruHub).toStrictEqual({
          enabled: true,
        });
      }
      await using _ = await render(<BotsSection />);
      await openAbilities();
      await expect.element(offer()).not.toBeInTheDocument();
    });

    it("stays off once the owner says no, and the switch still works later", async () => {
      setup();
      state.bots = [legacyBot];
      state.answerConfigureTruHub.mockImplementation(async () => {
        state.bots = [answered(false)];
        return success({ bot: answered(false) });
      });
      {
        await using _ = await render(<BotsSection />);
        await openAbilities();
        await userEvent.click(offer().getByRole("button", { name: "No thanks" }));
        expect(state.answerConfigureTruHub).toHaveBeenCalledWith({
          environmentId,
          input: { id: legacyBot.id, accept: false },
        });
        await expect.element(offer()).not.toBeInTheDocument();
      }
      await using _ = await render(<BotsSection />);
      await openAbilities();
      await expect.element(offer()).not.toBeInTheDocument();
      await expect.element(theSwitch()).not.toBeChecked();
      await userEvent.click(theSwitch());
      await userEvent.click(page.getByRole("button", { name: "Save" }));
      expect(state.upsert.mock.calls[0]?.[0].input.toolPolicy.configureTruHub).toStrictEqual({
        enabled: true,
      });
    });

    it("waits behind the gateway offer, so only one card shows at a time", async () => {
      setup();
      state.bots = [{ ...legacyBot, ownerGatewayOffer: true }];
      await using _ = await render(<BotsSection />);
      await openAbilities();
      await expect.element(page.getByRole("region", { name: "MCP gateway offer" })).toBeVisible();
      await expect.element(offer()).not.toBeInTheDocument();
    });

    it("keeps the offer when the answer fails, and says why", async () => {
      setup();
      state.bots = [legacyBot];
      state.answerConfigureTruHub.mockResolvedValue({
        _tag: "Failure",
        cause: Cause.fail(new BotError({ reason: "failed", message: "Could not save the bot." })),
      });
      await using _ = await render(<BotsSection />);
      await openAbilities();
      await userEvent.click(offer().getByRole("button", { name: "Turn on" }));
      await expect.element(offer().getByText("Could not save the bot.")).toBeVisible();
      await expect.element(offer().getByRole("button", { name: "Turn on" })).toBeVisible();
    });
  });

  it("deletes only after confirmation", async () => {
    setup();
    state.confirm.mockReturnValue(false);
    await using _ = await render(
      <>
        <BotsSection />
        <ConfirmDialogHost />
      </>,
    );
    await userEvent.click(page.getByRole("button", { name: "Delete Helper" }));
    expect(state.remove).not.toHaveBeenCalled();
    state.confirm.mockReturnValue(true);
    await userEvent.click(page.getByRole("button", { name: "Delete Helper" }));
    expect(state.remove).toHaveBeenCalledWith({ environmentId, input: { id: bot.id } });
  });

  it("messages a bot and opens its thread, or shows the server's reason", async () => {
    setup();
    state.message
      .mockResolvedValueOnce({
        _tag: "Failure",
        cause: Cause.fail(
          new BotError({ reason: "bot-disabled", message: "Helper is turned off." }),
        ),
      })
      .mockResolvedValueOnce(
        success({ threadId: ThreadId.make("bot-thread"), conversationKey: "c1" }),
      );
    await using _ = await render(<BotsSection />);
    await userEvent.click(page.getByRole("button", { name: "Message Helper" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Message to Helper" }), "Hello");
    await userEvent.click(page.getByRole("button", { name: "Send" }));
    expect(state.message).toHaveBeenLastCalledWith({
      environmentId,
      input: { botId: bot.id, text: "Hello" },
    });
    await expect.element(page.getByText("Helper is turned off.")).toBeVisible();
    expect(state.navigate).not.toHaveBeenCalled();
    await userEvent.click(page.getByRole("button", { name: "Send" }));
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId: "bot-thread" },
    });
  });

  it("accepts a skill version the bot proposed and turns on its intro", async () => {
    setup();
    await using _ = await render(<BotsSection />);
    await userEvent.click(page.getByRole("button", { name: "Skills and behaviours for Helper" }));
    await expect.element(page.getByText("Runs v1")).toBeVisible();
    await expect.element(page.getByText("proposed by the bot")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Accept" }));
    expect(state.acceptSkill).toHaveBeenCalledWith({
      environmentId,
      input: { botId: bot.id, name: "weekly-report", version: 2 },
    });
    await userEvent.click(
      page.getByRole("switch", { name: "Introduce itself the first time someone writes" }),
    );
    await userEvent.click(page.getByRole("button", { name: "Save behaviours" }));
    expect(state.setBehaviours).toHaveBeenCalledWith({
      environmentId,
      input: {
        botId: bot.id,
        behaviours: { ...skillsResult.behaviours, intro: { enabled: true } },
      },
    });
  });

  it("shows a bot's pending secret request in settings and cancels it", async () => {
    setup();
    state.secretRequests = [
      secretRequest({ threadId: ThreadId.make("another-chat") }),
      secretRequest({ requestId: "bsr_expired", expiresAt: "2020-01-01T00:00:00.000Z" }),
    ];
    state.cancelSecret.mockResolvedValue(success({ request: secretRequest() }));
    await using _ = await render(<BotsSection />);
    const card = page.getByRole("form", { name: "Secret request from Helper" });
    await expect.element(card).toBeVisible();
    // The expired request is not shown at all.
    expect(page.getByRole("form", { name: "Secret request from Helper" }).all()).toHaveLength(1);
    await expect.element(card.getByText("GRAFANA_API_KEY")).toBeVisible();
    await expect.element(card.getByText("grafana.example.com")).toBeVisible();
    await userEvent.click(card.getByRole("button", { name: "Cancel" }));
    expect(state.cancelSecret).toHaveBeenCalledWith({
      environmentId,
      input: { requestId: "bsr_pending" },
    });
    await expect.element(card).not.toBeInTheDocument();
  });
});

describe("BotSecretRequestCards", () => {
  it("shows the chat's request, saves the value only through answer, and never shows it", async () => {
    setup();
    state.secretRequests = [
      secretRequest(),
      secretRequest({ requestId: "bsr_other_chat", threadId: ThreadId.make("another-chat") }),
      secretRequest({ requestId: "bsr_expired", expiresAt: "2020-01-01T00:00:00.000Z" }),
    ];
    state.answerSecret
      .mockResolvedValueOnce({ _tag: "Failure", cause: Cause.fail(new Error(SECRET)) })
      .mockResolvedValueOnce(success({ request: secretRequest({ state: "fulfilled" }) }));
    await using screen = await render(
      <BotSecretRequestCards environmentId={environmentId} botId={bot.id} threadId={BOT_CHAT} />,
    );
    const card = page.getByRole("form", { name: "Secret request from Helper" });
    await expect.element(card).toBeVisible();
    expect(page.getByRole("form", { name: "Secret request from Helper" }).all()).toHaveLength(1);
    const input = card.getByLabelText("Grafana needs a secret");
    await expect.element(input).toHaveAttribute("type", "password");
    await userEvent.fill(input, SECRET);

    // A transport failure keeps the value to retry, but its text never reaches the page.
    await userEvent.click(card.getByRole("button", { name: "Save" }));
    await expect
      .element(card.getByRole("alert"))
      .toHaveTextContent("Could not save the secret. Try again.");
    expect(screen.container.textContent).not.toContain(SECRET);
    await expect.element(input).toHaveValue(SECRET);

    await userEvent.click(card.getByRole("button", { name: "Save" }));
    expect(state.answerSecret).toHaveBeenLastCalledWith({
      environmentId,
      input: { requestId: "bsr_pending", value: SECRET },
    });
    await expect.element(card).not.toBeInTheDocument();
    expect(screen.container.textContent).not.toContain(SECRET);
    for (const field of screen.container.querySelectorAll("input")) {
      expect(field.value).not.toContain(SECRET);
    }
  });
});
