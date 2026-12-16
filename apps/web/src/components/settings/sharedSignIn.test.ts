import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { providerInstanceNames, signInHomeCollision } from "./sharedSignIn";

function provider(instanceId: string, driver: string, displayName?: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    ...(displayName ? { displayName } : {}),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-16T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
}

const driver = ProviderDriverKind.make("claudeAgent");
const defaultInstance = provider("claudeAgent", "claudeAgent");
const second = provider("claudeAgent_2", "claudeAgent");
const work = provider("claude_work", "claudeAgent", "Work");
const other = provider("codex", "codex");
const providers = [defaultInstance, second, work, other];
const instances = {
  // Its blank folder resolves through this override, which the client cannot see.
  [second.instanceId]: {
    driver: second.driver,
    environment: [{ name: "CLAUDE_CONFIG_DIR", value: "~/.claude-work", sensitive: false }],
  },
  [work.instanceId]: { driver: work.driver, config: { homePath: "~/.claude_work" } },
};

// regression: #57581 the wizard let a second instance reuse another instance's sign-in folder silently
describe("signInHomeCollision", () => {
  it("gives conditional guidance for a blank folder instead of naming instances", () => {
    expect(signInHomeCollision(providers, instances, driver, "homePath", " ")).toEqual({
      kind: "default",
    });
    expect(signInHomeCollision([other], {}, driver, "homePath", "")).toBeNull();
  });

  it("names instances whose filled-in folder is the same", () => {
    expect(
      signInHomeCollision(providers, instances, driver, "homePath", "~/.claude_work "),
    ).toEqual({ kind: "shared", with: [work] });
    expect(
      signInHomeCollision(providers, instances, driver, "homePath", "~/.claude_new"),
    ).toBeNull();
  });
});

describe("providerInstanceNames", () => {
  it("prefers display names and falls back to the instance id", () => {
    expect(
      providerInstanceNames(providers, [work.instanceId, ProviderInstanceId.make("gone")]),
    ).toEqual(["Work", "gone"]);
  });
});
