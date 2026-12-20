import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveProviderInstanceDisplayName } from "./providerInstanceDisplay.ts";

const extraInstance = (driver: string, instanceId: string, displayName?: string) => ({
  driver: ProviderDriverKind.make(driver),
  instanceId: ProviderInstanceId.make(instanceId),
  displayName,
});

describe("resolveProviderInstanceDisplayName", () => {
  it("keeps a configured name that equals the driver label", () => {
    expect(resolveProviderInstanceDisplayName(extraInstance("codex", "codex_pool", "Codex"))).toBe(
      "Codex",
    );
    expect(
      resolveProviderInstanceDisplayName(
        extraInstance("claudeAgent", "claudeAgent_pool", "Claude"),
      ),
    ).toBe("Claude");
  });
});
