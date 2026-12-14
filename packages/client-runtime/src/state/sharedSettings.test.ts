import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerSettingsPatch,
  applyServerSettingsWirePatch,
  diffServerSettingsWire,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { Atom, AtomRegistry } from "effect/reactivity";
import * as Schema from "effect/Schema";

import {
  createSharedMathRenderingAtom,
  editMathRendering,
  filterSharedServerPatch,
  incomingMathRenderingPatch,
  splitSharedServerPatch,
} from "./sharedSettings.ts";

const decodePatch = Schema.decodeUnknownSync(ServerSettingsPatch);

describe("shared math rendering", () => {
  it("shares an explicit off across devices without reverting it on a stale server echo", () => {
    const desktop = { mathRenderingEnabled: true };
    expect(incomingMathRenderingPatch(desktop, undefined)).toBeNull();
    const on = editMathRendering({}, true, 100);
    const { sharedPatch } = splitSharedServerPatch(on.serverPatch);
    const first = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, decodePatch(sharedPatch));
    const phone = incomingMathRenderingPatch({}, first.mathRendering);
    expect(phone).toEqual(on.clientPatch);
    const off = editMathRendering(phone!, false, 99);
    const second = applyServerSettingsPatch(first, off.serverPatch);
    const received = applyServerSettingsWirePatch(first, diffServerSettingsWire(first, second));
    const registry = AtomRegistry.make();
    try {
      const configs = Atom.make(
        new Map([
          [EnvironmentId.make("work"), { settings: received }],
          [EnvironmentId.make("home"), { settings: first }],
        ]),
      );
      const shared = createSharedMathRenderingAtom(configs);
      const latest = registry.get(shared);
      expect(incomingMathRenderingPatch(desktop, latest)).toEqual(off.clientPatch);
      expect(incomingMathRenderingPatch(off.clientPatch, latest)).toBeNull();
      expect(incomingMathRenderingPatch(off.clientPatch, first.mathRendering)).toBeNull();
      expect(applyServerSettingsPatch(second, sharedPatch).mathRendering).toEqual(latest);
    } finally {
      registry.dispose();
    }
  });
});

describe("filterSharedServerPatch", () => {
  it.each(["missing", "disabled", "different-driver", "enabled"] as const)(
    "shares a custom model only when its target provider is enabled (%s)",
    (availability) => {
      const instanceId = ProviderInstanceId.make("codex_personal");
      const selection = {
        instanceId,
        model: "gpt-5.6-luna",
        options: [{ id: "reasoningEffort", value: "low" }],
      };
      const instance = {
        driver: ProviderDriverKind.make(
          availability === "different-driver" ? "claudeAgent" : "codex",
        ),
        enabled: availability !== "disabled",
        config: {},
      };
      const settings = {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: availability === "missing" ? {} : { [instanceId]: instance },
      };
      const patch = { sidebarAutoSettleAfterDays: 7, textGenerationModelSelection: selection };
      const sourceSettings = {
        ...settings,
        providerInstances: {
          [instanceId]: { ...instance, driver: ProviderDriverKind.make("codex"), enabled: true },
        },
      };
      expect(filterSharedServerPatch(patch, settings, sourceSettings)).toEqual(
        availability === "enabled" ? patch : { sidebarAutoSettleAfterDays: 7 },
      );
    },
  );
});
