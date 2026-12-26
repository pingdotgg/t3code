import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { assert, describe, it } from "@effect/vitest";

import { providerInstanceFieldsDropped } from "./AgentsModel.ts";

describe("providerInstanceFieldsDropped", () => {
  const driver = ProviderDriverKind.make("claudeAgent");

  it("reports a field a server without it saved away", () => {
    assert.isTrue(providerInstanceFieldsDropped({ driver, usageAccess: "allowed" }, { driver }));
  });

  it("accepts an instance saved with every field it was sent", () => {
    assert.isFalse(
      providerInstanceFieldsDropped(
        { driver, usageAccess: "allowed", config: { binaryPath: "claude" } },
        { driver, usageAccess: "allowed", config: {} },
      ),
    );
  });
});
