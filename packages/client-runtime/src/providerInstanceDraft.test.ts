import { ProviderDriverKind, ProviderInstanceId, type ServerConfig } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applyProviderDraft,
  EMPTY_PROVIDER_DRAFT,
  hasProviderDraft,
  providerDraftProblems,
  withProviderDraftText,
} from "./providerInstanceDraft.ts";
import { describeProviderInstance } from "./providerInstanceSettings.ts";

describe("provider instance draft", () => {
  const driver = ProviderDriverKind.make("claudeAgent");
  const describeSaved = (saved: object) =>
    describeProviderInstance({
      config: {
        environment: { label: "Mac", capabilities: {} },
        settings: { providerInstances: {}, projectSettingsOverrides: {} },
      } as unknown as ServerConfig,
      providers: [],
      row: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        driver,
        isDefault: true,
        explicitInstance: { driver, ...saved },
      },
      projectIds: null,
    });

  it("saves only the typed text, on top of what was saved meanwhile", () => {
    const { instance } = describeSaved({ config: { binaryPath: "claude" } });
    const draft = withProviderDraftText(
      EMPTY_PROVIDER_DRAFT,
      instance,
      "config.binaryPath",
      "/opt/claude",
    );

    expect(
      applyProviderDraft(
        draft,
        describeSaved({ enabled: false, config: { binaryPath: "claude", launchArgs: "--x" } }),
      ),
    ).toEqual({
      driver,
      enabled: false,
      config: { binaryPath: "/opt/claude", launchArgs: "--x" },
    });
    expect(
      hasProviderDraft(withProviderDraftText(draft, instance, "config.binaryPath", "claude")),
    ).toBe(false);
  });

  it("names the texts that cannot be saved", () => {
    const description = describeSaved({});
    const draft = withProviderDraftText(
      withProviderDraftText(EMPTY_PROVIDER_DRAFT, description.instance, "accentColor", "#12"),
      description.instance,
      "config.autoCompactWindow",
      "50",
    );
    expect([...providerDraftProblems(draft, description)]).toEqual([
      "accentColor",
      "config.autoCompactWindow",
    ]);
  });
});
