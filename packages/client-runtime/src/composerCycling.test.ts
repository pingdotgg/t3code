// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it } from "vite-plus/test";
import { cycleModel, nextAttentionThread } from "./composerCycling.ts";
it("cycles favorites first in both directions without switching provider instances", () => {
  const provider = ProviderInstanceId.make("primary");
  const other = ProviderInstanceId.make("other");
  const row = (model: string, instanceId = provider) => ({ selection: { instanceId, model } });
  const models = [row("a"), row("b"), row("c", other), row("d"), row("e")];
  const favorites = [
    { provider, model: "b" },
    { provider, model: "e" },
    { provider: other, model: "a" },
  ];
  const step = (current: string, direction: 1 | -1) =>
    cycleModel(models, row(current).selection, favorites, direction)?.selection.model;
  expect(["b", "e", "a", "d"].map((model) => step(model, 1))).toEqual(["e", "a", "d", "b"]);
  expect(step("b", -1)).toBe("d");
  expect(step("removed", 1)).toBe("b");
  expect(cycleModel([row("c", other)], row("a").selection, favorites, 1)).toBeNull();
});
it("wraps attention across environments, skipping the current and archived threads", () => {
  const base = { runtime: null, hasPendingApprovals: false, hasPendingUserInput: false };
  const waiting = { ...base, key: "a:1", hasPendingApprovals: true };
  const threads = [
    waiting,
    { ...base, key: "a:2" },
    { ...waiting, key: "a:3", archivedAt: "yesterday" },
    { ...base, key: "b:1", pendingSubagentRequest: "user_input" as const },
  ];
  const next = (current: string | null) => nextAttentionThread(threads, current, (t) => t.key)?.key;
  expect(next(null)).toBe("a:1");
  expect(next("a:1")).toBe("b:1");
  expect(next("b:1")).toBe("a:1");
  expect(nextAttentionThread([waiting], waiting.key, (t) => t.key)).toBeNull();
});
