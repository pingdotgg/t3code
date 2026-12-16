import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { claudeInstancesSharingSignIn, claudeInstancesUsingConfigDir } from "./claudeSharedSignIn";

function provider(
  instanceId: string,
  driver: string,
  groupKey: string | undefined,
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-16T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...(groupKey ? { continuation: { groupKey } } : {}),
  };
}

const defaultClaude = provider("claudeAgent", "claudeAgent", "claude:home:/home/u/.claude");
const secondClaude = provider("claudeAgent_2", "claudeAgent", "claude:home:/home/u/.claude");
const workClaude = provider("claude_work", "claudeAgent", "claude:home:/home/u/.claude_work");
const codex = provider("codex", "codex", "claude:home:/home/u/.claude");
const providers = [defaultClaude, secondClaude, workClaude, codex];

// regression: #57581 a second Claude instance on the default directory did not say it shares the login
describe("claudeInstancesSharingSignIn", () => {
  it("lists other Claude instances on the same Claude home", () => {
    expect(claudeInstancesSharingSignIn(providers, secondClaude)).toEqual([defaultClaude]);
    expect(claudeInstancesSharingSignIn(providers, workClaude)).toEqual([]);
  });
});

describe("claudeInstancesUsingConfigDir", () => {
  const instances = {
    [secondClaude.instanceId]: { driver: secondClaude.driver },
    [workClaude.instanceId]: {
      driver: workClaude.driver,
      config: { homePath: "~/.claude_work" },
    },
  };

  it("treats a blank directory as the default one", () => {
    expect(claudeInstancesUsingConfigDir(providers, instances, " ")).toEqual([
      defaultClaude,
      secondClaude,
    ]);
  });

  it("matches a directory another instance already uses", () => {
    expect(claudeInstancesUsingConfigDir(providers, instances, "~/.claude_work ")).toEqual([
      workClaude,
    ]);
    expect(claudeInstancesUsingConfigDir(providers, instances, "~/.claude_new")).toEqual([]);
  });
});
