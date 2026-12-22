import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  MODEL_TIERS_MAX_COUNT,
  ProviderInstanceId,
  type ModelTier,
} from "@t3tools/contracts";

import {
  applyModelTierEdit,
  modelTierDraftProblem,
  modelTierSetup,
  modelTierState,
  type ModelTierSource,
} from "./modelRouterSettings.ts";

const codex = ProviderInstanceId.make("codex");

const provider = (extra: object = {}) => ({
  instanceId: codex,
  driver: "codex",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  models: [
    {
      slug: "gpt-x",
      name: "GPT X",
      aliases: ["x"],
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "reasoningEffort",
            label: "Reasoning",
            type: "select",
            options: [{ id: "xhigh", label: "Extra high" }],
          },
          {
            id: "serviceTier",
            label: "Speed",
            type: "select",
            options: [{ id: "default", label: "Standard", isDefault: true }],
          },
        ],
      },
    },
  ],
  ...extra,
});

const source = (providers: ReadonlyArray<object>, extra: object = {}) =>
  ({ settings: DEFAULT_SERVER_SETTINGS, providers, ...extra }) as unknown as ModelTierSource;

const tier = (name: string, model: string | null = "gpt-x"): ModelTier => ({
  name,
  description: `${name} work`,
  modelSelection: model === null ? null : { instanceId: codex, model },
});

describe("modelTierState", () => {
  it.each([
    ["ready", tier("a"), source([provider()])],
    ["ready", tier("a", "X"), source([provider()])],
    ["choose-model", tier("a", null), source([provider()])],
    ["instance-missing", tier("a"), source([])],
    [
      "instance-disabled",
      tier("a"),
      source([provider()], {
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: { codex: { driver: "codex", enabled: false } },
        },
      }),
    ],
    ["signed-out", tier("a"), source([provider({ auth: { status: "unauthenticated" } })])],
    ["provider-unavailable", tier("a"), source([provider({ status: "error" })])],
    ["ready", tier("a"), source([provider({ status: "warning", installed: false })])],
    ["model-unavailable", tier("a", "gone"), source([provider()])],
    [
      "policy-blocked",
      tier("a"),
      source([provider()], {
        managedPolicy: { limits: { providers: { allowedDrivers: ["claudeAgent"] } } },
      }),
    ],
  ] as const)("reports %s", (expected, value, from) => {
    expect(modelTierState(value, from)).toBe(expected);
  });
});

it("names a tier's setup, keeping saved ids for what is gone", () => {
  const { providers } = source([provider()]);
  const options = [
    { id: "reasoningEffort", value: "xhigh" },
    { id: "serviceTier", value: "default" },
  ];
  expect(modelTierSetup({ instanceId: codex, model: "gpt-x", options }, providers)).toEqual({
    provider: "Codex",
    model: "GPT X",
    options: ["Extra high"],
  });
  expect(modelTierSetup({ instanceId: codex, model: "gone" }, [])).toEqual({
    provider: "codex",
    model: "gone",
    options: [],
  });
});

describe("applyModelTierEdit", () => {
  it("changes only the edited tier in the latest list", () => {
    const latest = [tier("Fast", "changed-elsewhere"), tier("Deep"), tier("New elsewhere")];
    expect(
      applyModelTierEdit(
        latest,
        {
          kind: "replace",
          name: "deep",
          tier: { ...tier("Deeper"), name: " Deeper " },
        },
        [],
      ),
    ).toEqual({ tiers: [latest[0], tier("Deeper"), latest[2]] });
    expect(applyModelTierEdit(latest, { kind: "remove", name: "DEEP" }, [])).toEqual({
      tiers: [latest[0], latest[2]],
    });
  });

  it("spells out the Fast off a picker shows", () => {
    const cursor = provider({
      models: [
        {
          slug: "gpt-x",
          name: "GPT X",
          isCustom: false,
          capabilities: {
            optionDescriptors: [{ id: "fastMode", label: "Fast", type: "boolean" }],
          },
        },
      ],
    });
    const { providers } = source([cursor]);
    expect(applyModelTierEdit([], { kind: "add", tier: tier("a") }, providers)).toEqual({
      tiers: [
        {
          ...tier("a"),
          modelSelection: {
            instanceId: codex,
            model: "gpt-x",
            options: [{ id: "fastMode", value: false }],
          },
        },
      ],
    });
  });

  it("refuses an edit the latest list no longer allows", () => {
    expect(
      applyModelTierEdit([tier("a")], { kind: "replace", name: "gone", tier: tier("gone") }, []),
    ).toEqual({ problem: "tier-gone" });
    expect(applyModelTierEdit([tier("a")], { kind: "add", tier: tier("A") }, [])).toEqual({
      problem: "name-taken",
    });
    const full = Array.from({ length: MODEL_TIERS_MAX_COUNT }, (_, index) => tier(`t${index}`));
    expect(applyModelTierEdit(full, { kind: "add", tier: tier("one more") }, [])).toEqual({
      problem: "too-many-tiers",
    });
  });
});

it("lets a tier keep its own name but not take another's", () => {
  const tiers = [tier("Fast"), tier("Deep")];
  expect(modelTierDraftProblem(tier("fast"), tiers, "Fast")).toBeUndefined();
  expect(modelTierDraftProblem(tier("deep"), tiers, "Fast")).toBe("name-taken");
  expect(modelTierDraftProblem({ name: "x", description: "  " }, tiers)).toBe(
    "description-required",
  );
});
