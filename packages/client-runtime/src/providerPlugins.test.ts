import { ProviderDriverKind, type ServerProviderPlugin } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  providerPluginUnavailableReason,
  providerPreparationPresetChoices,
} from "./providerPlugins.ts";

const driver = ProviderDriverKind.make("federationFixture");
const selected: ServerProviderPlugin = {
  pluginId: "test/provider",
  releaseId: "release-1",
  hostApiVersion: "1",
  driverKinds: [driver],
  available: true,
};

describe("provider plugin environment compatibility", () => {
  it("keeps each environment's compatibility independent without blocking built-ins", () => {
    const client = [selected];
    const first = [{ ...selected, releaseId: "release-2" }];
    const second = [{ ...selected }];
    expect(providerPluginUnavailableReason(driver, first, client)).toBe(
      "The client and device need the same provider plugin release.",
    );
    expect(providerPluginUnavailableReason(driver, second, client)).toBeUndefined();
    expect(providerPluginUnavailableReason("codex", first, client)).toBeUndefined();
  });

  it.each([
    { label: "older server", remote: undefined, local: [selected] },
    {
      label: "browser artifact missing",
      remote: [selected],
      local: [{ ...selected, available: false }],
    },
    {
      label: "server artifact missing",
      remote: [{ ...selected, available: false }],
      local: [selected],
    },
    { label: "client not installed", remote: [selected], local: [] },
    {
      label: "wrong owner",
      remote: [{ ...selected, pluginId: "another/provider" }],
      local: [selected],
    },
    { label: "wrong API", remote: [{ ...selected, hostApiVersion: "2" }], local: [selected] },
    { label: "ambiguous announcement", remote: [selected, selected], local: [selected] },
    {
      label: "different provider set",
      remote: [{ ...selected, driverKinds: [driver, ProviderDriverKind.make("anotherFixture")] }],
      local: [selected],
    },
  ])("does not use a plugin configuration schema when $label", ({ remote, local }) => {
    expect(providerPluginUnavailableReason(driver, remote, local)).toBeDefined();
    expect(providerPluginUnavailableReason("codex", remote, local)).toBeUndefined();
  });
});

it("uses a connected server's preset choices without a client plugin", () => {
  const codex = ProviderDriverKind.make("codex");
  const plugin: ServerProviderPlugin = {
    ...selected,
    driverKinds: [],
    preparationPresets: [{ driverKinds: [codex], choices: [{ id: "office", label: "Office" }] }],
  };
  expect(providerPreparationPresetChoices([plugin], { driver: codex })).toEqual([
    { value: "test/provider#office", label: "test/provider · Office" },
  ]);
  expect(providerPreparationPresetChoices([plugin], { driver })).toEqual([]);
  expect(
    providerPreparationPresetChoices([plugin], { driver: codex, config: { setupMode: "managed" } }),
  ).toEqual([]);
  expect(
    providerPreparationPresetChoices([{ ...plugin, available: false }], { driver: codex }),
  ).toEqual([]);
});
