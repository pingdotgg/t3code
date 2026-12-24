import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import { environmentFormChoice, settleFormSave, startFormSave } from "./environmentForm.ts";
import type { ProvidersEnvironment } from "./providersMatrix.ts";
import {
  sameSecretProviderDraft,
  secretProviderForm,
  type SecretProviderFormChoice,
  secretProviderFromDraft,
} from "./secretProviders.ts";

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

    const blocked = secretProviderFromDraft(
      { name: "1Password", account: "--help" },
      new Set(["1password"]),
      { mode: "add" },
    );
    expect(Result.isFailure(blocked) && Object.keys(blocked.failure).sort()).toEqual([
      "account",
      "name",
    ]);
  });
});

const environment = (id: string, secretProviders: object) =>
  ({
    environmentId: EnvironmentId.make(id),
    label: id,
    online: true,
    canManage: true,
    config: { secretProviderSettings: true, settings: { secretProviders } },
  }) as unknown as ProvidersEnvironment;

describe("secretProviderForm", () => {
  it("retries a partial save under the id it first used", () => {
    const first = environment("first", { "one-password": { kind: "one_password", label: "A" } });
    const second = environment("second", {});
    // No Latin letters, so the id is a free generic one.
    const draft = { name: "仕事", account: "work.1password.com" };
    const opened: SecretProviderFormChoice = environmentFormChoice([
      first.environmentId,
      second.environmentId,
    ]);
    const { result } = secretProviderForm(null, [first, second], draft, opened, null);
    const sentId = Result.getOrThrow(result).id;
    expect(sentId).toBe("one-password-2");

    const choice = settleFormSave(
      startFormSave(opened, [first, second]),
      draft,
      new Set(),
      { saved: [first], failed: [{ environment: second, reason: () => "" }] },
      sameSecretProviderDraft,
    );
    const retry = secretProviderForm(null, [first, second], draft, choice, sentId);
    expect(retry.targets.chosen).toEqual([second]);
    expect(Result.getOrThrow(retry.result).id).toBe(sentId);
  });

  it("never sends an edit to an environment whose entry it can't read", () => {
    const id = SecretProviderId.make("work");
    const config = { account: "work.1password.com" };
    const known = environment("known", { work: { kind: "one_password", label: "Work", config } });
    const other = environment("other", { work: { kind: "vault", label: "Work", config: {} } });
    const { targets } = secretProviderForm(
      id,
      [known, other],
      { name: "Work", account: "new.1password.com" },
      environmentFormChoice([known.environmentId, other.environmentId]),
      null,
    );
    expect(targets.chosen).toEqual([known]);
  });
});
