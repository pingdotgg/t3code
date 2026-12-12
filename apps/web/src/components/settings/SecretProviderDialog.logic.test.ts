import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import { secretProviderFromDraft } from "./SecretProviderDialog.logic";

describe("secretProviderFromDraft", () => {
  it("adds a provider keyed by its name and reports every field that blocks it", () => {
    expect(
      secretProviderFromDraft({ name: "  1Password!  ", account: "my.1password.com" }, new Set(), {
        mode: "add",
      }),
    ).toEqual(
      Result.succeed({
        id: "1password",
        config: {
          kind: "one_password",
          label: "1Password!",
          config: { account: "my.1password.com" },
        },
      }),
    );

    // A blank account is a service account or Connect: the server's `op` picks it.
    expect(
      secretProviderFromDraft({ name: "Ops", account: "  " }, new Set(), { mode: "add" }),
    ).toEqual(
      Result.succeed({
        id: "ops",
        config: { kind: "one_password", label: "Ops", config: {} },
      }),
    );

    const blocked = secretProviderFromDraft(
      { name: "1Password", account: "--help" },
      new Set(["1password"]),
      { mode: "add" },
    );
    expect(Result.isFailure(blocked) && Object.keys(blocked.failure).toSorted()).toEqual([
      "account",
      "name",
    ]);
  });
});
