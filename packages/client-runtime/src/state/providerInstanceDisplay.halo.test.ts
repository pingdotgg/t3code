import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveProviderInstanceDisplayName } from "./providerInstanceDisplay.ts";

const codex = ProviderDriverKind.make("codex");

describe("resolveProviderInstanceDisplayName", () => {
  it("keeps the driver display name instead of humanizing an internal id when no disambiguation is needed", () => {
    const cliInstance = {
      instanceId: ProviderInstanceId.make("codex_codex_clicodex_cli"),
      driver: codex,
      displayName: "Codex",
    };
    expect(resolveProviderInstanceDisplayName(cliInstance, { disambiguate: false })).toBe("Codex");
    expect(resolveProviderInstanceDisplayName(cliInstance, { disambiguate: true })).toBe(
      "Codex Codex Clicodex Cli",
    );
    expect(
      resolveProviderInstanceDisplayName(
        { ...cliInstance, displayName: "Work Codex" },
        { disambiguate: false },
      ),
    ).toBe("Work Codex");
  });
});
