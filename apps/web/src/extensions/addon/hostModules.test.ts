import { addonHostSpecifiers } from "@t3tools/contracts/addon";
import { describe, expect, it } from "vite-plus/test";

import { WEB_HOST_MODULES } from "./hostModules";

describe("WEB_HOST_MODULES", () => {
  it("exposes exactly the web half of the allowlist", () => {
    expect([...WEB_HOST_MODULES.keys()].toSorted()).toEqual(
      [...addonHostSpecifiers("web")].toSorted(),
    );
  });

  it("maps every specifier to the app's own instance of that module", async () => {
    for (const specifier of addonHostSpecifiers("web")) {
      expect(WEB_HOST_MODULES.get(specifier), specifier).toBe(
        await import(/* @vite-ignore */ specifier),
      );
    }
  });
});
