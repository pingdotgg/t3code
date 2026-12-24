import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import { hasSharedClaudeConfigDirectory } from "./claudeConfigSharing.ts";

describe("hasSharedClaudeConfigDirectory", () => {
  const claude = ProviderDriverKind.make("claudeAgent");
  const current = {
    instanceId: ProviderInstanceId.make("claude"),
    driver: claude,
    continuation: { groupKey: "claude:home:/tmp/claude-shared" },
  };
  const sibling = {
    ...current,
    instanceId: ProviderInstanceId.make("claude_work"),
  };

  it("matches a different Claude instance with the same config directory", () => {
    expect(hasSharedClaudeConfigDirectory(current, [sibling])).toBe(true);
  });

  it("does not match the same instance, a different directory, another driver, or missing keys", () => {
    expect(hasSharedClaudeConfigDirectory(current, [current])).toBe(false);
    expect(
      hasSharedClaudeConfigDirectory(current, [
        { ...sibling, continuation: { groupKey: "claude:home:/tmp/claude-other" } },
      ]),
    ).toBe(false);
    expect(
      hasSharedClaudeConfigDirectory(current, [
        { ...sibling, driver: ProviderDriverKind.make("codex") },
      ]),
    ).toBe(false);
    expect(
      hasSharedClaudeConfigDirectory({ ...current, driver: ProviderDriverKind.make("codex") }, [
        sibling,
      ]),
    ).toBe(false);
    expect(
      hasSharedClaudeConfigDirectory({ ...current, continuation: undefined }, [
        { ...sibling, continuation: undefined },
      ]),
    ).toBe(false);
  });
});
