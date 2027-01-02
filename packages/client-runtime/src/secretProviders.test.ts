import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import type { ProvidersEnvironment } from "./providersMatrix.ts";
import {
  saveSecretProvider,
  type SecretProviderForm,
  secretProviderForm,
  secretProviderFromDraft,
  secretProviderRows,
  secretProviderView,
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

describe("secretProviderView", () => {
  it("retries a partial save under the id it first used", async () => {
    const first = environment("first", { "one-password": { kind: "one_password", label: "A" } });
    const second = environment("second", {});
    const environments = [first, second];
    // No Latin letters, so the id is a free generic one.
    let form: SecretProviderForm = {
      ...secretProviderForm(environments, null),
      draft: { name: "仕事", account: "work.1password.com" },
    };
    const { done } = await saveSecretProvider({
      form,
      environments,
      update: (change) => {
        form = change(form);
      },
      save: (environmentId) =>
        Promise.resolve(
          environmentId === first.environmentId
            ? AsyncResult.success(undefined)
            : AsyncResult.failure(Cause.fail(new Error("offline"))),
        ),
    });
    expect(done).toBe(false);
    expect(form.sentId).toBe("one-password-2");
    const retry = secretProviderView(form, environments);
    expect(retry.targets.chosen).toEqual([second]);
    expect(Result.getOrThrow(retry.result).id).toBe(form.sentId);
  });

  it("never sends an edit to an environment whose entry it can't read", () => {
    const config = { account: "work.1password.com" };
    const known = environment("known", { work: { kind: "one_password", label: "Work", config } });
    const other = environment("other", { work: { kind: "vault", label: "Work", config: {} } });
    const [row] = secretProviderRows([known, other]);
    const form = {
      ...secretProviderForm([known, other], row!),
      draft: { name: "Work", account: "new.1password.com" },
    };
    expect(secretProviderView(form, [known, other]).targets.chosen).toEqual([known]);
  });
});
