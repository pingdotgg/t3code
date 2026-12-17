import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import { mSource } from "gt-i18n";

import { subagentBrand, subagentRelationshipStatus } from "./SubagentHoverCard.ts";

const codex = ProviderDriverKind.make("codex");
const provider = (instanceId: string, extra: { displayName?: string; accentColor?: string }) => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver: codex,
  enabled: true,
  ...extra,
});

describe("subagentBrand", () => {
  it("brands an agent with its instance's custom name and accent, as apps/web's avatar", () => {
    const brand = subagentBrand(
      [
        provider("codex", {}),
        provider("codex_work", { displayName: "Work", accentColor: "#ff0000" }),
      ],
      { providerInstanceId: ProviderInstanceId.make("codex_work"), driver: "codex", remote: null },
    );
    assert.deepStrictEqual(
      [brand.driver, brand.displayName, brand.accentColor, brand.showBadge, brand.anyInstanceBadge],
      ["codex", "Work", "#ff0000", true, true],
    );
  });

  it("leaves a remote task's driver unbranded when this machine doesn't know its provider", () => {
    const brand = subagentBrand([provider("codex", {})], {
      providerInstanceId: ProviderInstanceId.make("codex_studio"),
      driver: "codex",
      remote: { environmentId: EnvironmentId.make("studio"), threadId: ThreadId.make("t") },
    });
    assert.deepStrictEqual([brand.driver, brand.showBadge], [null, false]);
  });
});

describe("subagentRelationshipStatus", () => {
  it("names a rolled-back child thread as apps/web does, not Unknown", () => {
    assert.deepStrictEqual(
      ["rolled_back", "completed", null].map((status) =>
        subagentRelationshipStatus(status, mSource),
      ),
      ["Reverted", "Done", "Unknown"],
    );
  });
});
