import {
  ProviderDriverKind,
  type ProviderInstanceConfig,
} from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  finishProviderInstanceSave,
  observeProviderInstance,
  rebaseProviderInstance,
  savedProviderInstanceRow,
  startProviderInstanceSave,
  trackProviderInstance,
} from "./providerInstanceSaves.ts";

describe("provider instance saves", () => {
  const driver = ProviderDriverKind.make("codex");
  const row = {
    instanceId: "codex",
    driver,
    isDefault: true,
    explicitInstance: undefined,
  } as never;
  // A fresh object each time: the reply and the stream never share identity.
  const version = (displayName: string): ProviderInstanceConfig => ({ driver, displayName });
  const shown = (saves: ReturnType<typeof trackProviderInstance>) =>
    savedProviderInstanceRow(saves, row)?.explicitInstance?.displayName;

  it("keeps the newest save through late stream updates and never brings one back", () => {
    let saves = trackProviderInstance(undefined);
    saves = finishProviderInstanceSave(startProviderInstanceSave(saves), {
      instance: version("B"),
    });
    expect(shown(saves)).toBe("B");

    // The stream shows B only while C is being saved.
    saves = observeProviderInstance(startProviderInstanceSave(saves), version("B"));
    saves = finishProviderInstanceSave(saves, { instance: version("C") });
    expect(shown(saves)).toBe("C");
    saves = observeProviderInstance(saves, version("C"));

    // Another client resets the instance to the entry the first save replaced.
    saves = observeProviderInstance(saves, undefined);
    expect(shown(saves)).toBeUndefined();
  });

  it("follows the stream when it already passed the save before the reply arrived", () => {
    let saves = startProviderInstanceSave(trackProviderInstance(version("A")));
    saves = observeProviderInstance(saves, version("B"));
    saves = observeProviderInstance(saves, version("A"));
    saves = finishProviderInstanceSave(saves, { instance: version("B") });
    expect(shown(observeProviderInstance(saves, version("A")))).toBe("A");
  });

  it("carries an edit made before the previous save landed over to what it saved", () => {
    const key = { name: "KEY", value: "", sensitive: true, valueRedacted: true };
    const old = { name: "OLD", value: "1", sensitive: false };
    const base = { driver, config: { binaryPath: "a" }, environment: [old] };
    const latest = {
      driver,
      displayName: "Work",
      config: { binaryPath: "b" },
      environment: [old, key],
    };
    const added = { name: "NEW", value: "2", sensitive: false };
    expect(
      rebaseProviderInstance(
        base,
        { driver, accentColor: "#fff", config: { homePath: "h" }, environment: [added] },
        latest,
      ),
    ).toEqual({
      driver,
      displayName: "Work",
      accentColor: "#fff",
      config: { homePath: "h" },
      environment: [key, added],
    });
    expect(rebaseProviderInstance(base, { ...base, displayName: "Home" }, latest)).toEqual({
      ...latest,
      displayName: "Home",
    });
  });
});
