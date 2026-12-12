import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import { m, type MessageResolver } from "~/i18n/messages";
import { useEnvironmentProviders } from "~/state/environments";

import {
  type AgentModelCatalog,
  agentModelFamily,
  agentModelName,
  engineDriverKind,
  groupByModel,
  useAgentModelCatalog,
} from "./agentModels.logic";

vi.mock("~/state/environments", () => ({ useEnvironmentProviders: vi.fn() }));

const claude = ProviderDriverKind.make("claudeAgent");
const codex = ProviderDriverKind.make("codex");
const catalog: AgentModelCatalog = [
  {
    driverKind: claude,
    models: [{ slug: "claude-opus-5-5", name: "Claude Opus 5.5", aliases: ["opus"] }],
  },
  { driverKind: codex, models: [{ slug: "gpt-6.2-sol", name: "GPT-6.2 Sol" }] },
];

describe("engineDriverKind", () => {
  it.each([
    ["claude", claude],
    ["codex", codex],
    ["cursor", null],
    ["claudeAgent", null],
    ["", null],
    [null, null],
  ] as const)("maps %s to %s", (engine, driverKind) => {
    expect(engineDriverKind(engine)).toBe(driverKind);
  });
});

describe("agentModelName", () => {
  it.each([
    ["claude", "claude-opus-5-5", "Opus 5.5"],
    ["claude", "opus", "Opus 5.5"],
    ["claude", "OPUS", "Opus 5.5"],
    ["claude", "CLAUDE-OPUS-5-5", "Opus 5.5"],
    ["claude", "opus[1M]", "Opus 5.5"],
    ["claude", "opus-20261211", "Opus 5.5"],
    ["claude", "opus-20261211[200k]", "Opus 5.5"],
    ["claude", "opus[1m]-20261211", "Opus 5.5"],
    ["codex", "gpt-6.2-sol", "GPT-6.2 Sol"],
  ])("resolves %s/%s to the composer name %s", (engine, model, expected) => {
    expect(agentModelName({ engine, model }, catalog)).toBe(expected);
  });

  const differentNames: AgentModelCatalog = [
    { driverKind: codex, models: [{ slug: "acme", name: "Wrong Driver" }] },
    { driverKind: claude, models: [] },
    {
      driverKind: claude,
      models: [
        { slug: "ACME", name: "Full Model Name", shortName: "Hub: Atlas", subProvider: "Hub" },
        { slug: "other", name: "Hub: Vision Zero", shortName: "Hub: 0", subProvider: "Hub" },
        { slug: "latest-20261211[1m]", name: "Claude Latest Model", aliases: ["MIXED"] },
      ],
    },
  ];

  it.each([
    ["acme", "Atlas"],
    ["other", "Vision Zero"],
    ["latest", "Latest Model"],
    ["mixed", "Latest Model"],
  ])("looks up %s across instances of the matching driver and displays %s", (model, expected) => {
    expect(agentModelName({ engine: "claude", model }, differentNames)).toBe(expected);
  });

  it.each([
    ["codex", "opus", "Opus"],
    [null, "opus", "Opus"],
    ["claude", "opus-2026121", "Opus 2026121"],
    ["claude", "opus-202612111", "Opus 202612111"],
    ["claude", "opus-20261211-preview", "Opus 20261211 Preview"],
  ])("humanizes %s/%s when there is no matching catalog entry", (engine, model, expected) => {
    expect(agentModelName({ engine, model }, catalog)).toBe(expected);
  });

  it.each([
    ["claude", "claude-sonnet-5-5", "Sonnet 5.5"],
    ["claude", "claude-opus-10-0[1m]", "Opus 10.0"],
    ["codex", "gpt-6.2-sol", "GPT-6.2 Sol"],
    ["codex", "GPT-10.12-MINI-PREVIEW", "GPT-10.12 Mini Preview"],
    ["codex", "gpt-7", "GPT-7"],
    [null, "acme-ultra", "Acme Ultra"],
    ["claude", "opus", "Opus"],
  ])("humanizes %s/%s with an empty model list", (engine, model, expected) => {
    expect(agentModelName({ engine, model }, [])).toBe(expected);
  });

  it.each([
    ["codex", null, "Codex"],
    ["claude", null, "Claude"],
    ["cursor", null, "Cursor"],
    ["codex", "", "Codex"],
    ["claude", " \t ", "Claude"],
    [null, "[1m]", "Model not recorded"],
    [null, null, "Model not recorded"],
  ])("displays %s/%s as %s when no model is recorded", (engine, model, expected) => {
    expect(agentModelName({ engine, model }, catalog)).toBe(expected);
  });

  it("resolves the missing-model message through the caller's locale", () => {
    const resolve = ((message, variables) => {
      expect(m(message, variables)).toBe("Model not recorded");
      return "Modèle non enregistré";
    }) as MessageResolver;
    expect(agentModelName({ engine: null, model: null }, catalog, resolve)).toBe(
      "Modèle non enregistré",
    );
  });
});

describe("agentModelFamily", () => {
  it.each([
    ["claude", "opus", "Opus"],
    ["codex", "gpt-6.2-sol", "Sol"],
    ["claude", "claude-sonnet-5-5", "Sonnet"],
    ["codex", "gpt-7", "GPT-7"],
    [null, "claude-gpt-5-preview-t2-fast", "Preview Fast"],
    ["claude", null, "Claude"],
  ])("identifies the family of %s/%s as %s", (engine, model, expected) => {
    expect(agentModelFamily({ engine, model }, catalog)).toBe(expected);
  });

  it("drops standalone provider words regardless of case", () => {
    const branded: AgentModelCatalog = [
      { driverKind: codex, models: [{ slug: "preview", name: "claude GPT Preview 2" }] },
    ];
    expect(agentModelFamily({ engine: "codex", model: "preview" }, branded)).toBe("Preview");
  });

  it("uses the caller's locale for an unrecorded family", () => {
    const resolve = (() => "Modèle inconnu") as MessageResolver;
    expect(agentModelFamily({ engine: null, model: null }, catalog, resolve)).toBe(
      "Modèle inconnu",
    );
  });
});

describe("groupByModel", () => {
  it("returns no groups for an empty input", () => {
    expect(groupByModel([])).toEqual([]);
  });

  it("sorts engine/model groups by count, then model id, with missing models last", () => {
    const unknown = { engine: null, model: null };
    const knownEngine = { engine: "codex", model: null };
    const popular = { engine: "codex", model: "zen" };
    const sameModel = { engine: "claude", model: "zen" };
    const earlier = { engine: "claude", model: "atlas" };
    const literalNull = { engine: "codex", model: "null" };
    const items = [
      { ...unknown, id: 1 },
      { ...sameModel, id: 2 },
      { ...literalNull, id: 3 },
      { ...popular, id: 4 },
      { ...earlier, id: 5 },
      { ...unknown, id: 6 },
      { ...knownEngine, id: 7 },
      { ...popular, id: 8 },
      { ...unknown, id: 9 },
    ] as const;

    expect(groupByModel(items)).toEqual([
      { ref: popular, items: [items[3], items[7]] },
      { ref: earlier, items: [items[4]] },
      { ref: literalNull, items: [items[2]] },
      { ref: sameModel, items: [items[1]] },
      { ref: unknown, items: [items[0], items[5], items[8]] },
      { ref: knownEngine, items: [items[6]] },
    ]);
  });
});

describe("useAgentModelCatalog", () => {
  it("uses only the requested environment's provider instances", () => {
    const first = EnvironmentId.make("first");
    const second = EnvironmentId.make("second");
    const absent = EnvironmentId.make("absent");
    function provider(instanceId: string, name: string): ServerProvider {
      return {
        instanceId: ProviderInstanceId.make(instanceId),
        driver: claude,
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-12-11T00:00:00Z",
        models: [{ slug: instanceId, name, isCustom: false, capabilities: null }],
        slashCommands: [],
        skills: [],
      };
    }
    vi.mocked(useEnvironmentProviders).mockReturnValue(
      new Map([
        [first, [provider("other", "Other Model"), provider("opus", "Claude Local Opus")]],
        [second, [provider("opus", "Claude Remote Opus")]],
      ]),
    );
    function ModelName({ environmentId }: { environmentId: EnvironmentId }) {
      const models = useAgentModelCatalog(environmentId);
      return agentModelName({ engine: "claude", model: "opus" }, models);
    }

    expect(renderToStaticMarkup(createElement(ModelName, { environmentId: first }))).toBe(
      "Local Opus",
    );
    expect(renderToStaticMarkup(createElement(ModelName, { environmentId: second }))).toBe(
      "Remote Opus",
    );
    expect(renderToStaticMarkup(createElement(ModelName, { environmentId: absent }))).toBe("Opus");
  });
});
