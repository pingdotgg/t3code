import { assert, describe, it } from "@effect/vitest";
import type { ServerProviderModel } from "@t3tools/contracts";
import type * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";

import { applyCodexModelCatalog } from "./codexModelCatalog.ts";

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

const astraCatalog: ModelCatalog.ProviderCatalog = {
  defaultChatModel: "gpt-6.3-astra",
  models: [
    entry({
      slug: "gpt-6.3-astra",
      name: "GPT-6.3 Astra",
      adapter: { codex: { minVersion: "0.177.3" } },
    }),
    entry({
      slug: "gpt-6-luna",
      name: "GPT-6 Luna",
      adapter: { codex: { minVersion: "0.155.0" } },
    }),
  ],
};

describe("applyCodexModelCatalog", () => {
  it("names current models the installed Codex is too old to run", () => {
    assert.deepStrictEqual(applyCodexModelCatalog(draft("1.1.9"), catalog).updateRequiredModels, [
      { slug: "gpt-next", name: "GPT Next", badge: "new", minVersion: "1.2.0" },
    ]);
    const discovered = applyCodexModelCatalog(
      draft("1.1.9", [model({ slug: "openai.gpt-next" })]),
      catalog,
    );
    assert.deepStrictEqual(discovered.updateRequiredModels, [
      { slug: "gpt-next", name: "GPT Next", badge: "new", minVersion: "1.2.0" },
    ]);
    assert.deepStrictEqual(discovered.models, []);
    const prefixedCatalog = applyCodexModelCatalog(draft("1.1.9", [model({ slug: "gpt-next" })]), {
      ...catalog,
      models: [{ ...catalog.models[0]!, slug: "openai.gpt-next" }],
    });
    assert.deepStrictEqual(prefixedCatalog.updateRequiredModels, [
      { slug: "openai.gpt-next", name: "GPT Next", badge: "new", minVersion: "1.2.0" },
    ]);
    assert.deepStrictEqual(prefixedCatalog.models, []);
    for (const result of [
      applyCodexModelCatalog(draft("1.2.0", [model({ slug: "gpt-next" })]), catalog),
      applyCodexModelCatalog(draft(null, [model({ slug: "gpt-next" })]), catalog),
    ]) {
      assert.isUndefined(result.updateRequiredModels);
      assert.deepStrictEqual(
        result.models.map((item) => item.slug),
        ["gpt-next"],
      );
    }
  });

  it("holds back a model account discovery listed when the installed Codex is older than minVersion", () => {
    const discovered = [
      model({ slug: "gpt-6.3-astra", name: "GPT-6.3 Astra" }),
      model({ slug: "gpt-6-luna", name: "GPT-6 Luna" }),
    ];
    const held = applyCodexModelCatalog(draft("0.174.0", discovered), astraCatalog);
    assert.deepStrictEqual(held.updateRequiredModels, [
      { slug: "gpt-6.3-astra", name: "GPT-6.3 Astra", minVersion: "0.177.3" },
    ]);
    assert.deepStrictEqual(
      held.models.map((item) => item.slug),
      ["gpt-6-luna"],
    );

    const ready = applyCodexModelCatalog(draft("0.177.3", discovered), astraCatalog);
    assert.isUndefined(ready.updateRequiredModels);
    assert.deepStrictEqual(
      ready.models.map((item) => item.slug),
      ["gpt-6.3-astra", "gpt-6-luna"],
    );
  });

  it("keeps a custom model when its family needs a newer Codex", () => {
    const held = applyCodexModelCatalog(
      draft("0.174.0", [
        model({ slug: "gpt-6.3-astra", name: "GPT-6.3 Astra" }),
        model({ slug: "gpt-6.3-astra", name: "Custom Astra", isCustom: true }),
        model({ slug: "gpt-6-luna", name: "GPT-6 Luna" }),
      ]),
      astraCatalog,
    );
    assert.deepStrictEqual(held.updateRequiredModels, [
      { slug: "gpt-6.3-astra", name: "GPT-6.3 Astra", minVersion: "0.177.3" },
    ]);
    assert.deepStrictEqual(
      held.models.map((item) => ({ slug: item.slug, isCustom: item.isCustom })),
      [
        { slug: "gpt-6.3-astra", isCustom: true },
        { slug: "gpt-6-luna", isCustom: false },
      ],
    );
  });
});
