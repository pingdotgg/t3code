import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import { describe, expect, it, vi } from "vite-plus/test";

import { providerInstanceEntriesFor } from "../../providerInstances";
import { triggerProviderModelPickerHeaderAction } from "../chat/ProviderModelPicker.logic";
import {
  isDefaultDelegateInheritSelected,
  resolveDefaultDelegateEnvironmentPresentation,
  resolveDefaultDelegateModelSettingsPresentation,
  resolveDefaultModelSettingsPresentation,
} from "./ProjectDefaultsSettings.logic";

const claudeId = ProviderInstanceId.make("claudeAgent");
const high = [{ id: "effort", value: "high" }];
const savedClaude = createModelSelection(claudeId, "claude-opus-4-8", high);
function provider(input: {
  instanceId: string;
  driver: string;
  enabled?: boolean;
  availability?: ServerProvider["availability"];
  models: ReadonlyArray<string>;
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make(input.driver),
    enabled: input.enabled ?? true,
    installed: true,
    version: null,
    status: "ready",
    ...(input.availability ? { availability: input.availability } : {}),
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: input.models.map((slug, index) => ({
      slug,
      name: slug,
      isCustom: false,
      ...(index === 0 ? { isDefault: true } : {}),
      capabilities: {},
    })),
    slashCommands: [],
    skills: [],
  };
}

const claudeAndCodex = [
  provider({ instanceId: "codex", driver: "codex", models: ["gpt-5.6"] }),
  provider({ instanceId: "claudeAgent", driver: "claudeAgent", models: ["claude-opus-4-8"] }),
];

function present(
  providers: ReadonlyArray<ServerProvider>,
  overrides: Partial<UnifiedSettings> = {},
) {
  const settings = {
    ...DEFAULT_UNIFIED_SETTINGS,
    defaultModelSelection: savedClaude,
    ...overrides,
  };
  return resolveDefaultModelSettingsPresentation({
    entries: providerInstanceEntriesFor(providers, settings, null),
    providers,
    settings,
    projectId: null,
  });
}

const claudeOff: Partial<UnifiedSettings> = {
  providerInstances: {
    [claudeId]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: false },
  },
};

describe("resolveDefaultModelSettingsPresentation", () => {
  it("keeps the saved model and explains why when its provider cannot run", () => {
    const withoutClaude = claudeAndCodex.filter((entry) => entry.instanceId !== claudeId);
    const claudeUnavailable = claudeAndCodex.map((entry) =>
      entry.instanceId === claudeId ? { ...entry, availability: "unavailable" as const } : entry,
    );
    // Settings turn Claude off before the server snapshot reflects it.
    expect(present(claudeAndCodex, claudeOff)).toEqual({
      selection: savedClaude,
      providerNote: "Claude is turned off.",
    });
    expect(present(claudeUnavailable)).toEqual({
      selection: savedClaude,
      providerNote: "Claude is unavailable.",
    });
    expect(present(withoutClaude)).toEqual({
      selection: savedClaude,
      providerNote: "This provider is not available on this environment.",
    });
  });
});

describe("resolveDefaultDelegateModelSettingsPresentation", () => {
  const antigravityId = ProviderInstanceId.make("antigravity");
  const savedDelegate = createModelSelection(antigravityId, "gemini-4-neon", [
    { id: "thought_level", value: "high" },
  ]);
  const providersWithAntigravity = [
    ...claudeAndCodex,
    provider({
      instanceId: "antigravity",
      driver: "antigravity",
      models: ["gemini-4-neon"],
    }),
  ];

  function presentDelegate(
    providers: ReadonlyArray<ServerProvider>,
    overrides: Partial<UnifiedSettings> = {},
  ) {
    const settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      ...overrides,
    };
    return resolveDefaultDelegateModelSettingsPresentation({
      entries: providerInstanceEntriesFor(providers, settings, null),
      providers,
      settings,
    });
  }

  it("returns null selection and no note when unset", () => {
    expect(presentDelegate(providersWithAntigravity)).toEqual({
      selection: null,
      providerNote: null,
    });
  });

  const antigravityOn: Partial<UnifiedSettings> = {
    providerInstances: {
      [antigravityId]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
    },
  };

  it("keeps the saved selection with options when its provider is ready", () => {
    expect(
      presentDelegate(providersWithAntigravity, {
        ...antigravityOn,
        defaultDelegateModelSelection: savedDelegate,
      }),
    ).toEqual({
      selection: savedDelegate,
      providerNote: null,
    });
  });

  it("keeps the saved selection and reports why when its provider cannot run", () => {
    const antigravityOff: Partial<UnifiedSettings> = {
      defaultDelegateModelSelection: savedDelegate,
      providerInstances: {
        [antigravityId]: { driver: ProviderDriverKind.make("antigravity"), enabled: false },
      },
    };
    expect(presentDelegate(providersWithAntigravity, antigravityOff)).toEqual({
      selection: savedDelegate,
      providerNote: "Antigravity is turned off.",
    });
    const antigravityUnavailable = providersWithAntigravity.map((entry) =>
      entry.instanceId === antigravityId
        ? { ...entry, availability: "unavailable" as const }
        : entry,
    );
    expect(
      presentDelegate(antigravityUnavailable, {
        ...antigravityOn,
        defaultDelegateModelSelection: savedDelegate,
      }),
    ).toEqual({
      selection: savedDelegate,
      providerNote: "Antigravity is unavailable.",
    });
    expect(
      presentDelegate(claudeAndCodex, {
        ...antigravityOn,
        defaultDelegateModelSelection: savedDelegate,
      }),
    ).toEqual({
      selection: savedDelegate,
      providerNote: "This provider is not available on this environment.",
    });
  });

  it("suppresses local provider availability errors when remote target providers are not loaded", () => {
    const settings: UnifiedSettings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      ...antigravityOn,
      defaultDelegateModelSelection: savedDelegate,
    };
    expect(
      resolveDefaultDelegateModelSettingsPresentation({
        entries: providerInstanceEntriesFor(claudeAndCodex, settings, null),
        providers: claudeAndCodex,
        settings,
        targetEnvironmentProvidersLoaded: false,
      }),
    ).toEqual({
      selection: savedDelegate,
      providerNote: null,
    });
  });
});

describe("resolveDefaultDelegateEnvironmentPresentation", () => {
  const gcp = EnvironmentId.make("env-gcp");
  const project = ProjectId.make("project-1");

  it("returns local defaults when unset", () => {
    expect(
      resolveDefaultDelegateEnvironmentPresentation({
        settings: DEFAULT_UNIFIED_SETTINGS,
        linkedEnvironments: new Map([[gcp, "GCP-DevBox"]]),
        knownEnvironmentLabels: new Map(),
        linksLoaded: true,
      }),
    ).toEqual({
      environmentId: null,
      environmentLabel: null,
      projectId: null,
      note: null,
    });
  });

  it("resolves linked environment label and optional projectId without warning when linked", () => {
    expect(
      resolveDefaultDelegateEnvironmentPresentation({
        settings: {
          ...DEFAULT_UNIFIED_SETTINGS,
          defaultDelegateEnvironment: { environmentId: gcp, projectId: project },
        },
        linkedEnvironments: new Map([[gcp, "GCP-DevBox"]]),
        knownEnvironmentLabels: new Map(),
        linksLoaded: true,
      }),
    ).toEqual({
      environmentId: gcp,
      environmentLabel: "GCP-DevBox",
      projectId: project,
      note: null,
    });
  });

  it("warns once links finish loading if the saved environment is no longer linked", () => {
    const settings: UnifiedSettings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      defaultDelegateEnvironment: { environmentId: gcp },
    };
    expect(
      resolveDefaultDelegateEnvironmentPresentation({
        settings,
        linkedEnvironments: new Map(),
        knownEnvironmentLabels: new Map([[gcp, "GCP-DevBox"]]),
        linksLoaded: false,
      }).note,
    ).toBeNull();
    expect(
      resolveDefaultDelegateEnvironmentPresentation({
        settings,
        linkedEnvironments: new Map(),
        knownEnvironmentLabels: new Map([[gcp, "GCP-DevBox"]]),
        linksLoaded: true,
      }),
    ).toEqual({
      environmentId: gcp,
      environmentLabel: "GCP-DevBox",
      projectId: null,
      note: "This environment is not currently linked. Delegation will fall back to this environment.",
    });
  });
});

describe("default delegate inherit header action", () => {
  it("marks Inherit parent model selected only when unset and not mixed", () => {
    expect(
      isDefaultDelegateInheritSelected({
        mixed: false,
        defaultDelegateModelSelection: null,
      }),
    ).toBe(true);
    expect(
      isDefaultDelegateInheritSelected({
        mixed: true,
        defaultDelegateModelSelection: null,
      }),
    ).toBe(false);
    expect(
      isDefaultDelegateInheritSelected({
        mixed: false,
        defaultDelegateModelSelection: savedClaude,
      }),
    ).toBe(false);
  });

  it("triggers onSelect and closes the picker popover unless disabled", () => {
    const onSelect = vi.fn();
    const closeMenu = vi.fn();
    const action = { label: "Inherit parent model", selected: false, onSelect };

    expect(triggerProviderModelPickerHeaderAction(action, true, closeMenu)).toBe(false);
    expect(onSelect).not.toHaveBeenCalled();
    expect(closeMenu).not.toHaveBeenCalled();

    expect(triggerProviderModelPickerHeaderAction(action, false, closeMenu)).toBe(true);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(closeMenu).toHaveBeenCalledTimes(1);
  });
});
