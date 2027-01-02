import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, it } from "@effect/vitest";

import { extractModelOptions, withKeptHiddenModel } from "../../model.ts";
import { serverConfig } from "../../../testkit/fixtures/ServerConfig.ts";
import { currentDescriptors, describeEffort, explicitSelections } from "./modelOptions.ts";

it("keeps fx Auto off the bar scale, naming it instead, as apps/web (#60732)", () => {
  const effort = (currentValue: string) =>
    ({
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select",
      options: [
        { id: "auto", label: "Auto" },
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
      ],
      currentValue,
    }) as const;
  assert.deepInclude(describeEffort([effort("high")], undefined, false, "bars"), {
    word: null,
    glyph: { count: 3, filled: 3 },
  });
  assert.deepInclude(describeEffort([effort("auto")], undefined, false, "bars"), {
    word: "Auto",
    glyph: null,
  });
});

const agentModel = (options: ReadonlyArray<{ id: string; isDefault?: true }>) => ({
  slug: "synthetic-model",
  name: "Synthetic",
  descriptors: [
    {
      id: "agent",
      label: "Agent",
      type: "select" as const,
      options: options.map((option) => ({ ...option, label: option.id })),
      currentValue: "plan",
    },
  ],
});

it("the agent picker hides a plan agent without picking another in its place, as apps/web (#51475)", () => {
  const model = agentModel([{ id: "plan", isDefault: true }, { id: "reviewer" }, { id: "writer" }]);
  const [agent] = currentDescriptors(model, []);
  assert.deepStrictEqual(agent?.type === "select" ? agent.options.map((option) => option.id) : [], [
    "reviewer",
    "writer",
  ]);
  assert.isUndefined(agent?.currentValue);
  assert.deepStrictEqual(explicitSelections(model, [{ id: "agent", value: "plan" }]), []);

  const withDefault = agentModel([
    { id: "plan" },
    { id: "reviewer" },
    { id: "writer", isDefault: true },
  ]);
  assert.strictEqual(currentDescriptors(withDefault, [])[0]?.currentValue, "writer");
});

it("lists models as Settings orders them, less hidden ones, but keeps a started thread's own (#52773)", () => {
  const codex = ProviderInstanceId.make("codex");
  const model = (slug: string) => ({
    slug,
    name: slug.toUpperCase(),
    isCustom: false,
    capabilities: null,
  });
  const config = serverConfig({
    providers: [
      {
        instanceId: codex,
        driver: "codex",
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-12-10T12:00:00.000Z",
        models: [model("a"), model("b"), model("c")],
      },
    ],
    settings: { providerModelPreferences: { codex: { hiddenModels: ["b"], modelOrder: ["c"] } } },
  });
  const options = extractModelOptions(config);
  assert.deepStrictEqual(
    options.map((option) => option.model),
    ["c", "a"],
  );
  assert.deepStrictEqual(
    withKeptHiddenModel(options, config, { provider: codex, model: "b" }).map(
      (option) => option.model,
    ),
    ["c", "a", "b"],
  );
  assert.strictEqual(
    withKeptHiddenModel(options, config, { provider: codex, model: "a" }),
    options,
  );
});
