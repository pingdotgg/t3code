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
const always = () => true;
const slugs = (merged: ServerProvider | undefined) => merged?.models.map((model) => model.slug);

it("keeps the draft machine's providers as they are when no machine adds a model", () => {
  const local = [provider("codex", ["shared"])];
  expect(mergeBalancedProviders(local, always, [[provider("codex", ["shared"])]])).toBe(local);
});

it("adds the models only another machine has to an instance that runs on both", () => {
  const ajax = { slug: "ajax", name: "Ajax", isCustom: true, capabilities: null };
  const providers = mergeBalancedProviders([provider("codex", ["shared"])], always, [
    [provider("codex", ["shared"], { models: [ajax] })],
  ]);
  expect(providers.map(slugs)).toEqual([["shared", "ajax"]]);
  // The draft machine's settings do not hold the other machine's custom model.
  expect(providers[0]?.models[1]?.isCustom).toBe(false);
});

it("leaves instances the draft's machine cannot take the draft on to its own settings", () => {
  const local = [provider("codex", ["shared"]), provider("opencode", ["ajax"])];
  const providers = mergeBalancedProviders(local, (entry) => entry.instanceId !== "opencode", [
    [provider("opencode", ["zen"]), provider("pi", ["pi-1"])],
  ]);
  expect(providers).toBe(local);
});

it("offers an instance with nothing to list here as the machine that has models reports it", () => {
  const idle = provider("opencode", [], { status: "warning", auth: { status: "unknown" } });
  const providers = mergeBalancedProviders([idle], always, [[provider("opencode", ["ajax"])]]);
  expect(providers[0]?.status).toBe("ready");
  expect(slugs(providers[0])).toEqual(["ajax"]);
});

it("counts a backend as usable when one machine is signed in to it", () => {
  const providers = mergeBalancedProviders(
    [provider("fx", [], { subProviders: [{ name: "zen", unavailableReason: "Signed out" }] })],
    always,
    [[provider("fx", [], { subProviders: [{ name: "zen" }, { name: "go" }] })]],
  );
  expect(providers[0]?.subProviders).toEqual([{ name: "zen" }, { name: "go" }]);
});
