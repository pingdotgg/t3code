import {
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  applyProviderInstanceSettings,
  deriveProviderEntriesByEnvironment,
  deriveProviderInstanceEntries,
  getDefaultProviderInstanceModel,
  isProviderInstancePickerReady,
  resolveDefaultProviderModelSelection,
  resolveProviderInstanceInitials,
  resolveSelectableProviderInstance,
  threadProviderEntries,
} from "./providerInstances";

function provider(input: {
  provider: ProviderDriverKind;
  instanceId: string;
  enabled?: boolean;
  availability?: ServerProvider["availability"];
  displayName?: string;
  accentColor?: string;
  status?: ServerProvider["status"];
  models?: ServerProvider["models"];
  supportsTextGeneration?: boolean;
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: input.provider,
    ...(input.supportsTextGeneration === undefined
      ? {}
      : { supportsTextGeneration: input.supportsTextGeneration }),
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    enabled: input.enabled ?? true,
    installed: true,
    version: null,
    status: input.status ?? "ready",
    ...(input.availability ? { availability: input.availability } : {}),
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: input.models ?? [],
    slashCommands: [],
    skills: [],
  };
}

const model = (slug: string, isCustom = false, isDefault = false) => ({
  slug,
  name: slug,
  isCustom,
  ...(isDefault ? { isDefault: true } : {}),
  capabilities: {},
});

describe("isProviderInstancePickerReady", () => {
  it("rejects a disabled instance even while its last probe status is ready", () => {
    const [entry] = deriveProviderInstanceEntries([
      provider({
        provider: ProviderDriverKind.make("codex"),
        instanceId: "codex",
        enabled: false,
      }),
    ]);

    expect(entry?.status).toBe("ready");
    expect(entry && isProviderInstancePickerReady(entry)).toBe(false);
  });

  it("offers a warning provider's models on its usable sub-providers only", () => {
    const backendModel = (slug: string, subProvider: string) => ({ ...model(slug), subProvider });
    const fx = (models: ServerProvider["models"]) => ({
      ...provider({
        provider: ProviderDriverKind.make("fx"),
        instanceId: "fx",
        status: "warning",
        models,
      }),
      subProviders: [
        { name: "Gateway" },
        { name: "Codex", unavailableReason: "Signed out. Run `fx login codex` on this machine." },
      ],
    });
    const ready = (snapshot: ServerProvider) =>
      deriveProviderInstanceEntries([snapshot]).map(isProviderInstancePickerReady)[0];

    expect(
      ready(fx([model("default", false, true), backendModel("openai/gpt-5.5", "Gateway")])),
    ).toBe(true);
    expect(ready(fx([model("default", false, true), backendModel("gpt-5.5", "Codex")]))).toBe(
      false,
    );
  });

  it("keeps offering the models a refresh retained when the catalog did not arrive in time", () => {
    const [entry] = deriveProviderInstanceEntries([
      {
        ...provider({
          provider: ProviderDriverKind.make("codex"),
          instanceId: "codex",
          status: "warning",
          models: [model("gpt-5.5", false, true), model("gpt-5.4")],
        }),
        message: "Codex did not return its model catalog in time.",
      },
    ]);

    expect(entry && isProviderInstancePickerReady(entry)).toBe(true);
    expect(
      entry && isProviderInstancePickerReady({ ...entry, models: [model("bailian", true)] }),
    ).toBe(true);
    expect(entry && isProviderInstancePickerReady({ ...entry, models: [] })).toBe(false);
  });

  it("offers a failed provider's models only while the server marks them retained", () => {
    const failed = provider({
      provider: ProviderDriverKind.make("codex"),
      instanceId: "codex",
      status: "error",
      models: [model("gpt-5.5", false, true)],
    });
    const ready = (snapshot: ServerProvider) =>
      deriveProviderInstanceEntries([snapshot]).map(isProviderInstancePickerReady)[0];

    expect(ready({ ...failed, modelsRetained: true })).toBe(true);
    expect(ready(failed)).toBe(false);
    expect(ready({ ...failed, status: "warning", auth: { status: "unknown" } })).toBe(false);
  });
});

describe("applyProviderInstanceSettings", () => {
  it("uses settings when a streamed snapshot still reports a disabled default as enabled", () => {
    const entries = deriveProviderInstanceEntries([
      provider({ provider: ProviderDriverKind.make("codex"), instanceId: "codex" }),
    ]);
    const [entry] = applyProviderInstanceSettings(
      entries,
      {
        providerInstances: {
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
          },
        },
        projectSettingsOverrides: {},
      },
      null,
    );

    expect(entry?.enabled).toBe(false);
  });
});

describe("resolveSelectableProviderInstance", () => {
  it("falls back to the first enabled and available instance", () => {
    const disabled = ProviderInstanceId.make("codex");
    const fallback = ProviderInstanceId.make("claudeAgent");
    const providers = [
      provider({
        provider: ProviderDriverKind.make("codex"),
        instanceId: disabled,
        enabled: false,
      }),
      provider({ provider: ProviderDriverKind.make("claudeAgent"), instanceId: fallback }),
    ];

    expect(resolveSelectableProviderInstance(providers, disabled)).toBe(fallback);
  });

  it("prefers a ready instance over an enabled one whose driver cannot start", () => {
    const notInstalled = ProviderInstanceId.make("codex");
    const ready = ProviderInstanceId.make("claudeAgent");
    const providers = [
      provider({
        provider: ProviderDriverKind.make("codex"),
        instanceId: notInstalled,
        status: "error",
      }),
      provider({ provider: ProviderDriverKind.make("claudeAgent"), instanceId: ready }),
    ];

    expect(resolveSelectableProviderInstance(providers, undefined)).toBe(ready);
  });

  it("keeps a requested instance even when its probe errored", () => {
    const requested = ProviderInstanceId.make("codex");
    const providers = [
      provider({
        provider: ProviderDriverKind.make("codex"),
        instanceId: requested,
        status: "error",
      }),
      provider({ provider: ProviderDriverKind.make("claudeAgent"), instanceId: "claudeAgent" }),
    ];

    expect(resolveSelectableProviderInstance(providers, requested)).toBe(requested);
  });

  // regression: #4117 users without Codex got a broken default provider
  it("does not invent an errored instance as a new-user default", () => {
    const notInstalled = ProviderInstanceId.make("codex");
    const providers = [
      provider({
        provider: ProviderDriverKind.make("codex"),
        instanceId: notInstalled,
        status: "error",
      }),
    ];

    expect(resolveSelectableProviderInstance(providers, undefined)).toBeUndefined();
  });
});

describe("getDefaultProviderInstanceModel", () => {
  it("uses the instance's own models, not the default instance of the kind", () => {
    const providers = [
      provider({
        provider: ProviderDriverKind.make("claudeAgent"),
        instanceId: "claude_openrouter",
        models: [model("openai/gpt-5.5", true), model("claude-opus-4-8")],
      }),
      provider({
        provider: ProviderDriverKind.make("claudeAgent"),
        instanceId: "claudeAgent",
        models: [model("claude-sonnet-5")],
      }),
    ];

    expect(
      getDefaultProviderInstanceModel(providers, ProviderInstanceId.make("claude_openrouter")),
    ).toBe("claude-opus-4-8");
  });

  it("honors the instance's declared default before model-list order", () => {
    const providers = [
      provider({
        provider: ProviderDriverKind.make("claudeAgent"),
        instanceId: "claudeAgent",
        models: [model("claude-sonnet-5"), model("claude-opus-4-8", false, true)],
      }),
    ];

    expect(getDefaultProviderInstanceModel(providers, ProviderInstanceId.make("claudeAgent"))).toBe(
      "claude-opus-4-8",
    );
  });
});

describe("resolveDefaultProviderModelSelection", () => {
  // regression: #4117 users without Codex got a broken default provider
  it.each([["codex", "codex", "gpt-5.6"]])(
    "uses the only available %s instance",
    (driver, instanceId, modelSlug) => {
      const providers = [
        provider({
          provider: ProviderDriverKind.make(driver),
          instanceId,
          models: [model(modelSlug, false, true)],
        }),
      ];

      expect(resolveDefaultProviderModelSelection(providers, null)).toEqual({
        instanceId,
        model: modelSlug,
      });
    },
  );

  it("preserves a valid stored selection including its options", () => {
    const providers = [
      provider({
        provider: ProviderDriverKind.make("claudeAgent"),
        instanceId: "claudeAgent",
        models: [model("claude-opus-4-8")],
      }),
    ];
    const stored = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "custom-model",
      options: [{ id: "effort", value: "high" }],
    };

    expect(resolveDefaultProviderModelSelection(providers, stored)).toBe(stored);
  });

  it("replaces a stale stored instance with the first ready instance and its model", () => {
    const providers = [
      provider({
        provider: ProviderDriverKind.make("codex"),
        instanceId: "codex",
        status: "warning",
        models: [model("gpt-5.6")],
      }),
      provider({
        provider: ProviderDriverKind.make("claudeAgent"),
        instanceId: "claudeAgent",
        models: [model("claude-opus-4-8", false, true)],
      }),
    ];

    expect(
      resolveDefaultProviderModelSelection(providers, {
        instanceId: ProviderInstanceId.make("removed-provider"),
        model: "stale-model",
      }),
    ).toEqual({ instanceId: "claudeAgent", model: "claude-opus-4-8" });
  });

  it("returns no selection for empty, disabled, unavailable, or error-only profiles", () => {
    expect(resolveDefaultProviderModelSelection([], null)).toBeNull();
    expect(
      resolveDefaultProviderModelSelection(
        [
          provider({
            provider: ProviderDriverKind.make("codex"),
            instanceId: "codex",
            enabled: false,
          }),
        ],
        null,
      ),
    ).toBeNull();
    expect(
      resolveDefaultProviderModelSelection(
        [
          provider({
            provider: ProviderDriverKind.make("codex"),
            instanceId: "codex",
            availability: "unavailable",
          }),
        ],
        null,
      ),
    ).toBeNull();
    expect(
      resolveDefaultProviderModelSelection(
        [
          provider({
            provider: ProviderDriverKind.make("codex"),
            instanceId: "codex",
            status: "error",
          }),
        ],
        null,
      ),
    ).toBeNull();
  });
});

describe("threadProviderEntries", () => {
  it("leaves an account its project disables out of the row's badge siblings", () => {
    const claude = ProviderDriverKind.make("claudeAgent");
    const projectId = ProjectId.make("project-a");
    const instance = (instanceId: string, displayName: string) =>
      provider({ provider: claude, instanceId, displayName });
    const byKey = deriveProviderEntriesByEnvironment([
      [
        "env",
        [
          instance("claude_work", "Claude Work"),
          instance("claude_web", "Claude Web"),
          instance("claude_west", "Client West"),
        ],
        {
          providerInstances: Object.fromEntries(
            ["claude_work", "claude_web", "claude_west"].map((instanceId) => [
              instanceId,
              { driver: claude, enabled: true },
            ]),
          ),
          projectSettingsOverrides: {
            [projectId]: {
              providerInstances: { [ProviderInstanceId.make("claude_west")]: { enabled: false } },
            },
          },
        },
      ],
    ]);
    const badges = (thread: { environmentId: string; projectId: string }) => {
      const entries = [...threadProviderEntries(byKey, thread)!.values()];
      return entries
        .filter((entry) => entry.enabled)
        .map((entry) => resolveProviderInstanceInitials(entry, entries));
    };

    expect(badges({ environmentId: "env", projectId })).toEqual(["WO", "WE"]);
    expect(badges({ environmentId: "env", projectId: "project-b" })).toEqual(["CW", "CW", "CW"]);
  });
});

describe("resolveProviderInstanceInitials", () => {
  const acpInstance = (instanceId: string, displayName: string) =>
    provider({ provider: ProviderDriverKind.make("acpRegistry"), instanceId, displayName });

  it("tells same-logo siblings apart by the words that differ", () => {
    const entries = deriveProviderInstanceEntries([
      acpInstance("acpRegistry_owen", "Job Harness · Owen"),
      acpInstance("acpRegistry_angel", "Job Harness · Angel"),
    ]);

    expect(entries.map((entry) => resolveProviderInstanceInitials(entry, entries))).toEqual([
      "OW",
      "AN",
    ]);
  });

  it("gives two groups of colliding siblings different pairs", () => {
    const entries = deriveProviderInstanceEntries([
      acpInstance("acpRegistry_job_owen", "Job Harness · Owen"),
      acpInstance("acpRegistry_job_angel", "Job Harness · Angel"),
      acpInstance("acpRegistry_build_owen", "Build Harness · Owen"),
      acpInstance("acpRegistry_build_angel", "Build Harness · Angel"),
    ]);

    expect(entries.map((entry) => resolveProviderInstanceInitials(entry, entries))).toEqual([
      "OW",
      "AN",
      "BO",
      "BA",
    ]);
  });

  it("hands a contended pair to the default instance wherever it is listed", () => {
    const claude = ProviderDriverKind.make("claudeAgent");
    const entries = deriveProviderInstanceEntries([
      provider({ provider: claude, instanceId: "claude_smith", displayName: "Team Owen Smith" }),
      provider({ provider: claude, instanceId: "claudeAgent", displayName: "Team Oscar Sims" }),
    ]);
    const badges = (listed: typeof entries) =>
      Object.fromEntries(
        listed.map((entry) => [entry.instanceId, resolveProviderInstanceInitials(entry, listed)]),
      );

    expect(badges(entries)).toEqual({ claudeAgent: "OS", claude_smith: "TO" });
    expect(badges(entries.toReversed())).toEqual(badges(entries));
  });
});
