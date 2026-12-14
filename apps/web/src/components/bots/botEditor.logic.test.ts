import type { Bot, ModelSelection } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { botToDraft, botUpsertInput, EMPTY_BOT_DRAFT } from "./botEditor.logic";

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
