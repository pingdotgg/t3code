import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";

import { filterOmniRouteModels, makeOmniRouteSnapshotFilter } from "./OmniRouteModels.ts";

const model = (slug: string, extra: Partial<ServerProviderModel> = {}): ServerProviderModel => ({
  slug,
  name: slug,
  isCustom: false,
  capabilities: null,
  ...extra,
});
const effort: ServerProviderModel["capabilities"] = {
  optionDescriptors: [
    { id: "effort", label: "Effort", type: "select", options: [{ id: "high", label: "High" }] },
    { id: "contextWindow", label: "Context", type: "select", options: [{ id: "1m", label: "1M" }] },
  ],
};
const catalog = [
  "github/gpt-6.2-sol",
  "cc/claude-sonnet-5-5",
  "github/claude-sonnet-5.5",
  "frontier",
  "gemini/gemini-4-neon",
  "groq/llama-4",
];
const filter = (driver: string, models: ReadonlyArray<ServerProviderModel>) =>
  filterOmniRouteModels(ProviderDriverKind.make(driver), models, catalog);
const slugs = (models: ReadonlyArray<ServerProviderModel>) => models.map((entry) => entry.slug);

describe("filterOmniRouteModels", () => {
  it("lists the GPT family for Codex with native controls and default", () => {
    const result = filter("codex", [
      model("gpt-6.2-sol", { isDefault: true, capabilities: effort }),
      model("gpt-not-routed"),
      model("my-own", { isCustom: true }),
    ]);
    assert.deepStrictEqual(slugs(result), ["github/gpt-6.2-sol", "my-own"]);
    assert.isTrue(result[0]!.isDefault);
    assert.deepStrictEqual(result[0]!.capabilities, effort);
  });

  it("moves the default to the next native model OmniRoute serves", () => {
    const result = filter("codex", [model("gpt-9", { isDefault: true }), model("gpt-6.2-sol")]);
    assert.deepStrictEqual(
      result.filter((entry) => entry.isDefault).map((entry) => entry.slug),
      ["github/gpt-6.2-sol"],
    );
  });

  it("lists the Claude family and keeps only the effort control", () => {
    const result = filter("claudeAgent", [model("claude-sonnet-5-5", { capabilities: effort })]);
    assert.deepStrictEqual(slugs(result), ["cc/claude-sonnet-5-5", "github/claude-sonnet-5.5"]);
    assert.deepStrictEqual(
      result[1]!.capabilities?.optionDescriptors?.map((descriptor) => descriptor.id),
      ["effort"],
    );
  });

  it("keeps only routed ACP entries the catalog serves, under the agent's own slugs", () => {
    assert.deepStrictEqual(
      slugs(
        filter("acpRegistry", [
          model('["omniroute","frontier"]'),
          model("custom:omniroute:github/gpt-6.2-sol"),
          model("omniroute/gemini/gemini-4-neon"),
          model("omniroute/retired"),
          // A direct backend whose ID happens to be in the catalog is not routed.
          model("groq/llama-4"),
        ]),
      ),
      [
        '["omniroute","frontier"]',
        "custom:omniroute:github/gpt-6.2-sol",
        "omniroute/gemini/gemini-4-neon",
      ],
    );
  });

  it("keeps opaque ACP model IDs even when only one exactly matches the gateway", () => {
    const models = [model("frontier"), model("gateway/claude-bare", { isDefault: true })];
    assert.strictEqual(filter("acpRegistry", models), models);
  });

  it("leaves an agent with no routable model unchanged", () => {
    const models = [model("default", { isDefault: true })];
    assert.strictEqual(filter("acpRegistry", models), models);
  });
});

describe("makeOmniRouteSnapshotFilter", () => {
  const environment = [
    { name: "OMNIROUTE_BASE_URL", value: "http://omni.test/v1/", sensitive: false },
    { name: "OMNIROUTE_API_KEY", value: "k", sensitive: true },
  ];
  const snapshot = {
    enabled: true,
    models: [model("omniroute/frontier"), model("omniroute/retired")],
  } as unknown as ServerProvider;
  const driver = ProviderDriverKind.make("acpRegistry");

  let up = false;
  const requests: Array<{ url: string; authorization: string | null; redirect: string }> = [];
  const fetchStub = ((input, init) => {
    requests.push({
      url: String(input),
      authorization: new Headers(init?.headers).get("authorization"),
      redirect: String(init?.redirect),
    });
    return Promise.resolve(
      up ? Response.json({ data: [{ id: "frontier" }] }) : new Response("", { status: 503 }),
    );
  }) as typeof globalThis.fetch;
  const make = (variables: typeof environment) =>
    makeOmniRouteSnapshotFilter(driver, variables).pipe(
      Effect.provideService(FetchHttpClient.Fetch, fetchStub),
    );

  it.effect("is off unless the instance opts in", () =>
    Effect.gen(function* () {
      assert.isUndefined(yield* make([]));
    }),
  );

  it.effect("caches the catalog and keeps the last good one through an outage", () =>
    Effect.gen(function* () {
      const apply = (yield* make(environment))!;

      assert.deepStrictEqual(slugs((yield* apply(snapshot)).models), [
        "omniroute/frontier",
        "omniroute/retired",
      ]);
      up = true;
      yield* TestClock.adjust("21 seconds");
      assert.deepStrictEqual(slugs((yield* apply(snapshot)).models), ["omniroute/frontier"]);
      yield* apply(snapshot);
      assert.strictEqual(requests.length, 2);
      up = false;
      yield* TestClock.adjust("21 seconds");
      assert.deepStrictEqual(slugs((yield* apply(snapshot)).models), ["omniroute/frontier"]);
      assert.deepStrictEqual(requests[0], {
        url: "http://omni.test/v1/models?kind=chat",
        authorization: "Bearer k",
        redirect: "error",
      });
    }),
  );
});
