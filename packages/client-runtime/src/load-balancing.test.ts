import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { expect, it } from "vite-plus/test";

import { mergeBalancedProviders } from "./load-balancing.ts";

const provider = (
  instanceId: string,
  slugs: ReadonlyArray<string>,
  overrides: Partial<ServerProvider> = {},
): ServerProvider => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver: ProviderDriverKind.make(instanceId),
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated" },
  version: null,
  checkedAt: "2026-11-10T01:00:00.000Z",
  models: slugs.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
  slashCommands: [],
  skills: [],
  ...overrides,
});
const slugs = (merged: ServerProvider | undefined) => merged?.models.map((model) => model.slug);

it("keeps the draft machine's providers as they are when no machine adds a model", () => {
  const local = [provider("codex", ["shared"])];
  expect(mergeBalancedProviders(local, [[provider("codex", ["shared"])]]).providers).toBe(local);
});

it("adds the models and instances only another machine has", () => {
  const ajax = { slug: "ajax", name: "Ajax", isCustom: true, capabilities: null };
  const { providers, runElsewhere } = mergeBalancedProviders(
    [provider("codex", ["shared"])],
    [[provider("codex", ["shared"], { models: [ajax] }), provider("opencode", ["zen"])]],
  );
  expect(providers.map(slugs)).toEqual([["shared", "ajax"], ["zen"]]);
  // The draft machine's settings do not hold the other machine's custom model.
  expect(providers[0]?.models[1]?.isCustom).toBe(false);
  expect([...runElsewhere]).toEqual(["codex", "opencode"]);
});

it("offers an instance that only runs on another machine as that machine reports it", () => {
  const idle = provider("opencode", [], { status: "warning", auth: { status: "unknown" } });
  const { providers } = mergeBalancedProviders([idle], [[provider("opencode", ["ajax"])]]);
  expect(providers[0]?.status).toBe("ready");
  expect(slugs(providers[0])).toEqual(["ajax"]);
});

it("counts a backend as usable when one machine is signed in to it", () => {
  const { providers } = mergeBalancedProviders(
    [provider("fx", [], { subProviders: [{ name: "zen", unavailableReason: "Signed out" }] })],
    [[provider("fx", [], { subProviders: [{ name: "zen" }, { name: "go" }] })]],
  );
  expect(providers[0]?.subProviders).toEqual([{ name: "zen" }, { name: "go" }]);
});
