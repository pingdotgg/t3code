import { BUILTIN_PLUGIN_MANIFESTS, builtinProviderPluginText } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { builtinPluginCopy } from "./builtinPluginCopy.ts";

describe("builtinPluginCopy", () => {
  it("matches the English agents read from every builtin manifest", () => {
    for (const manifest of BUILTIN_PLUGIN_MANIFESTS) {
      expect(builtinPluginCopy(manifest.id, manifest.name)).toEqual({
        description: manifest.description,
        whenDisabled: manifest.whenDisabled,
      });
    }
  });

  it("describes provider plugins that only the server registers", () => {
    expect(builtinPluginCopy("t3.provider.kiro", "Kiro")).toEqual(
      builtinProviderPluginText("Kiro"),
    );
    expect(builtinPluginCopy("local.plugin", "Local")).toBeUndefined();
  });
});
