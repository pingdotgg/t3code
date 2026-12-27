import { assert, describe, it } from "@effect/vitest";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import type * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";

import { applyCodexModelCatalog, withholdModelsUnknownToCodex } from "./codexModelCatalog.ts";

const model = (overrides: Partial<ServerProviderModel>): ServerProviderModel => ({
  slug: "gpt-test",
  name: "GPT Test",
  isCustom: false,
  capabilities: null,
  ...overrides,
});

const entry = (
  overrides: Partial<ModelCatalog.ProviderCatalogModel> & { readonly slug: string },
): ModelCatalog.ProviderCatalogModel => ({
  name: overrides.slug,
  status: "current",
  capabilities: null,
  adapter: undefined,
  profileAdapter: undefined,
  ...overrides,
});

const catalog: ModelCatalog.ProviderCatalog = {
  defaultChatModel: undefined,
  models: [
    entry({
      slug: "gpt-next",
      name: "GPT Next",
      badge: "new",
      adapter: { codex: { minVersion: "1.2.0" } },
    }),
    entry({ slug: "gpt-unversioned" }),
    entry({ slug: "gpt-retired", status: "legacy", adapter: { codex: { minVersion: "1.2.0" } } }),
  ],
};

const draft = (version: string | null, models: ReadonlyArray<ServerProviderModel> = []) => ({
  enabled: true,
  installed: true,
  version,
  status: "ready" as const,
  auth: { status: "authenticated" as const },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models,
  slashCommands: [],
  skills: [],
});

describe("applyCodexModelCatalog", () => {
  it("names current models that need a newer Codex and are missing from discovery", () => {
    assert.deepStrictEqual(applyCodexModelCatalog(draft("1.1.9"), catalog).updateRequiredModels, [
      { slug: "gpt-next", name: "GPT Next", badge: "new", minVersion: "1.2.0" },
    ]);
    for (const result of [
      applyCodexModelCatalog(draft("1.2.0"), catalog),
      applyCodexModelCatalog(draft("1.1.9", [model({ slug: "openai.gpt-next" })]), catalog),
      applyCodexModelCatalog(draft(null), catalog),
      applyCodexModelCatalog(draft("1.1.9", [model({ slug: "gpt-next" })]), {
        ...catalog,
        models: [{ ...catalog.models[0]!, slug: "openai.gpt-next" }],
      }),
    ]) {
      assert.isUndefined(result.updateRequiredModels);
    }
  });
});

// regression: #54348 a ChatGPT account lists models its installed Codex cannot run properly
it("withholds account models the installed Codex does not list and names the update", () => {
  const known = model({ slug: "gpt-known" });
  const dated = model({ slug: "gpt-known-2026-12-01" });
  const namespaced = model({ slug: "openai/gpt-known" });
  const next = model({ slug: "gpt-next", name: "GPT Next" });
  const unversioned = model({ slug: "gpt-unversioned", name: "GPT Unversioned" });
  const account = [next, known, dated, namespaced, unversioned];
  assert.deepStrictEqual(withholdModelsUnknownToCodex(account, [known], "1.1.9", catalog), {
    models: [known, dated, namespaced],
    updateRequiredModels: [
      { slug: "gpt-next", name: "GPT Next", minVersion: "1.2.0" },
      { slug: "gpt-unversioned", name: "GPT Unversioned", minVersion: "1.1.10" },
    ],
  });
  // A model the user entered runs anyway: withheld, on an effort it may not support; as an ordinary
  // or first one, it could be picked by default.
  assert.deepStrictEqual(
    withholdModelsUnknownToCodex([next, known], [known], "1.1.9", catalog, ["gpt-next"]),
    { models: [known, { ...next, isCustom: true }] },
  );
  // A Codex that returned no list must not empty the picker.
  assert.deepStrictEqual(withholdModelsUnknownToCodex(account, [], "1.1.9", catalog), {
    models: account,
  });
});
