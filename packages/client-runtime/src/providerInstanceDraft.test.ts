import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerConfig } from "@t3tools/contracts/server";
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
      EMPTY_PROVIDER_DRAFT,
      description.instance,
      "config.autoCompactWindow",
      "50",
    );
    expect([...providerDraftProblems(draft, description)]).toEqual(["config.autoCompactWindow"]);
  });

  it("trims pasted Unicode whitespace in Claude launch arguments when applying a draft", () => {
    const description = describeSaved({});
    const pasted = withProviderDraftText(
      EMPTY_PROVIDER_DRAFT,
      description.instance,
      "config.launchArgs",
      "\u00a0--chrome\u00a0",
    );
    expect(applyProviderDraft(pasted, description)).toEqual({
      driver,
      config: { launchArgs: "--chrome" },
    });

    const cleared = withProviderDraftText(
      EMPTY_PROVIDER_DRAFT,
      describeSaved({ config: { launchArgs: "--chrome" } }).instance,
      "config.launchArgs",
      "\u00a0",
    );
    expect(
      applyProviderDraft(cleared, describeSaved({ config: { launchArgs: "--chrome" } })),
    ).toEqual({ driver });
  });
});
