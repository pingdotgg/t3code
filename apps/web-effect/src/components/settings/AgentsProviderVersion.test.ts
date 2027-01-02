import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { mSource } from "gt-i18n";

import { providerUpdateToast } from "./AgentsProviderUpdates.ts";

describe("providerUpdateToast", () => {
  const m = mSource;

  it("counts a provider updated on two machines once, as apps/web (#53973)", () => {
    const codex = ProviderDriverKind.make("codex");
    const toast = providerUpdateToast(
      [
        { status: "updated", driver: codex },
        { status: "updated", driver: codex },
      ],
      m,
    );
    expect(toast?.title).toBe("Provider updated");
  });
});
