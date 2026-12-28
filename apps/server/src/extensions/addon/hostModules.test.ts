import { describe, expect, it } from "@effect/vitest";
import { addonHostSpecifiers } from "@t3tools/contracts/addon";

import { SERVER_HOST_MODULES } from "./hostModules.ts";

describe("SERVER_HOST_MODULES", () => {
  it("exposes exactly the server half of the allowlist", () => {
    expect([...SERVER_HOST_MODULES.keys()].toSorted()).toEqual(
      [...addonHostSpecifiers("server")].toSorted(),
    );
  });

  it("maps every specifier to the server's own instance of that module", async () => {
    for (const specifier of addonHostSpecifiers("server")) {
      expect(SERVER_HOST_MODULES.get(specifier), specifier).toBe(await import(specifier));
    }
  });
});
