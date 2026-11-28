import {
  ProviderDriverKind,
  ProviderInstanceId,
  isUnconfiguredDefaultInstanceEnabled,
  resolveProviderInstanceEnabled,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";

it("enables codex, claudeAgent, jcode, and antigravity by default while keeping opencode disabled", () => {
  for (const id of ["codex", "claudeAgent", "jcode", "antigravity"]) {
    const instanceId = ProviderInstanceId.make(id);
    const driver = ProviderDriverKind.make(id);
    assert.isTrue(isUnconfiguredDefaultInstanceEnabled(instanceId), id);
    assert.isTrue(resolveProviderInstanceEnabled({ driver, config: {} }), id);
  }
  assert.isFalse(isUnconfiguredDefaultInstanceEnabled(ProviderInstanceId.make("opencode")));
  assert.isFalse(
    resolveProviderInstanceEnabled({
      driver: ProviderDriverKind.make("opencode"),
      config: {},
    }),
  );
});
