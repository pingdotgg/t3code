import { BotId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_BOT_ACCESS, type Bot } from "@t3tools/contracts/bots";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import { describe, expect, it } from "vite-plus/test";

import {
  activeThreadModelSyncAction,
  botModelUpsertInput,
  botProviderSettingsProjectId,
} from "./botDetailsModelPicker.logic";

const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");
const initialModel: ModelSelection = { instanceId: claude, model: "claude-haiku-4-5" };
const nextModel: ModelSelection = { instanceId: claude, model: "claude-opus-4-6" };
const codexModel: ModelSelection = { instanceId: codex, model: "gpt-5" };

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: BotId.make("bot:1"),
    name: "Inbox Triage",
    kind: "team",
    avatar: "pip",
    avatarColor: "honey",
    avatarCharacter: "sprout-2",
    owner: "owner@example.com",
    instructions: "Triage incoming messages.",
    rulesRev: 3,
    modelSelection: initialModel,
    fallbackModelSelections: [codexModel],
    runtimeMode: "approval-required",
    projectId: ProjectId.make("project-1"),
    workspaceStrategy: { type: "existing_worktree", worktreePath: "/tmp/bots/inbox-triage" },
    brainPath: "/tmp/bots/inbox-triage",
    toolPolicy: {
      mcpServers: ["linear"],
      allow: ["Read", "mcp__linear__*"],
      deny: ["Bash"],
      ownerGateway: { inherit: true, exclude: ["sheets"], shareWithOthers: false },
      fullAccessOffer: "dismissed",
    },
    gateway: {
      name: "corp",
      mcpUrl: "https://corp.example/mcp",
      tokenUrl: "https://corp.example/token",
      clientId: "cid",
      clientSecretSet: true,
      subjectTokenType: "urn:ietf:params:oauth:token-type:access_token",
      extraParams: [{ name: "audience", value: "mcp" }],
      ownerEmail: "owner@example.com",
    },
    access: {
      ...DEFAULT_BOT_ACCESS,
      mode: "listed",
      people: [{ personId: "p-1", displayName: "Pat", level: "operator" }],
    },
    wake: { mentions: true, directMessages: false, routines: true },
    enabled: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("botModelUpsertInput", () => {
  it("updates modelSelection while preserving unrelated settings and omitting optional server-owned fields", () => {
    const bot = makeBot();
    const input = botModelUpsertInput(bot, nextModel);

    expect(input).toEqual({
      id: bot.id,
      name: bot.name,
      kind: bot.kind,
      avatar: bot.avatar,
      instructions: bot.instructions,
      modelSelection: nextModel,
      runtimeMode: bot.runtimeMode,
      projectId: bot.projectId,
      workspaceStrategy: bot.workspaceStrategy,
      toolPolicy: bot.toolPolicy,
      wake: bot.wake,
      enabled: bot.enabled,
    });
    expect("avatarColor" in input).toBe(false);
    expect("avatarCharacter" in input).toBe(false);
    expect("fallbackModelSelections" in input).toBe(false);
    expect("gateway" in input).toBe(false);
    expect("access" in input).toBe(false);
  });

  it("keeps projectId and workspaceStrategy for project bots without brainPath", () => {
    const {
      brainPath: _brainPath,
      avatar: _avatar,
      ...rest
    } = makeBot({
      workspaceStrategy: { type: "root" },
    });
    const input = botModelUpsertInput(rest, codexModel);

    expect(input.projectId).toBe(rest.projectId);
    expect(input.workspaceStrategy).toEqual({ type: "root" });
    expect("avatar" in input).toBe(false);
  });
});

describe("botProviderSettingsProjectId", () => {
  it("uses machine-level settings for brain bots and project overrides for project bots", () => {
    const projectId = ProjectId.make("project-1");
    expect(botProviderSettingsProjectId({ projectId, brainPath: "/tmp/bots/a" })).toBeNull();
    expect(botProviderSettingsProjectId({ projectId })).toBe(projectId);
  });
});

describe("activeThreadModelSyncAction", () => {
  it("sets same-instance model changes, releases matches, and keeps cross-instance picks in the draft", () => {
    expect(activeThreadModelSyncAction(initialModel, nextModel)).toBe("set");
    expect(activeThreadModelSyncAction(nextModel, nextModel)).toBe("release");
    expect(activeThreadModelSyncAction(initialModel, codexModel)).toBe("keep-draft");
    expect(activeThreadModelSyncAction(null, nextModel)).toBe("keep-draft");
  });
});
