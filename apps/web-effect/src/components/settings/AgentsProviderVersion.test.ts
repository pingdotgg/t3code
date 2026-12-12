import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts";
import { mFallback } from "gt-i18n";

import { providerUpdateToast } from "./AgentsProviderUpdates.ts";
import {
  canInstallRecommended,
  canUpdateFromSettings,
  providerAdvisory,
  providerRestartNotice,
  type ProviderVersionFacts,
} from "./AgentsProviderVersion.ts";

const behind: ProviderVersionFacts = {
  enabled: true,
  installed: true,
  status: "ready",
  version: "0.172.0",
  versionAdvisory: {
    status: "behind_latest",
    latestVersion: "0.180.0",
    updateCommand: "vp i -g @openai/codex",
    canUpdate: true,
    message: null,
  },
};

describe("providerAdvisory", () => {
  it("offers the update with its manual command, without a warning", () => {
    expect(providerAdvisory(behind, true)).toMatchObject({
      title: "Update available",
      detail: "Update available: install v0.180.0.",
      updateCommand: "vp i -g @openai/codex",
      isWarning: false,
      isReinstall: false,
    });
    expect(canUpdateFromSettings(behind)).toBe(true);
  });

  it("a supported compatibility status is no warning", () => {
    const supported = {
      ...behind,
      compatibilityAdvisory: {
        status: "supported",
        message: null,
        recommendedVersion: null,
        recommendedRange: null,
      },
    };
    expect(providerAdvisory(supported, true)?.isWarning).toBe(false);
  });

  it("a recommended version hides the manual command and targets that version", () => {
    const advisory = providerAdvisory(
      {
        ...behind,
        compatibilityAdvisory: {
          status: "unsupported",
          message: null,
          recommendedVersion: "0.175.0",
          recommendedRange: null,
        },
      },
      true,
    );
    expect(advisory).toMatchObject({
      title: "Unsupported version",
      detail: "Use v0.175.0 for full support.",
      updateCommand: null,
      targetVersion: "0.175.0",
      emphasis: "strong",
      isWarning: true,
    });
  });

  it("installs a recommended version only when the server says it can", () => {
    const facts = {
      ...behind,
      versionAdvisory: { ...behind.versionAdvisory!, canInstallVersion: true },
      compatibilityAdvisory: {
        status: "unsupported",
        message: "Codex 0.172 drops tool calls.",
        recommendedVersion: "0.175.0",
        recommendedRange: null,
      },
    };
    expect(canInstallRecommended(facts)).toBe(true);
    expect(
      canInstallRecommended({
        ...facts,
        versionAdvisory: { ...facts.versionAdvisory, canInstallVersion: false },
      }),
    ).toBe(false);
  });

  it("an incompatible latest release offers no update", () => {
    const facts = {
      ...behind,
      compatibilityAdvisory: {
        status: "supported",
        latestVersionStatus: "broken",
        message: null,
        recommendedVersion: null,
        recommendedRange: null,
      },
    };
    expect(providerAdvisory(facts, true)).toBeNull();
    expect(canUpdateFromSettings(facts)).toBe(false);
  });

  it("a launcher missing its platform package asks for a reinstall", () => {
    const advisory = providerAdvisory(
      {
        ...behind,
        status: "error",
        version: null,
        message: "Missing optional dependency @openai/codex-darwin-arm64",
        versionAdvisory: { ...behind.versionAdvisory!, status: "unknown" },
      },
      true,
    );
    expect(advisory).toMatchObject({ title: "Reinstall needed", isReinstall: true });
  });
});

it("providerRestartNotice reports an installed CLI the running server does not use yet", () => {
  expect(
    providerRestartNotice({
      ...behind,
      installedVersion: "0.180.0",
      updateState: { status: "succeeded", message: "Restart OpenCode to use 0.180.0." },
    }),
  ).toBe("Restart OpenCode to use 0.180.0.");
  expect(providerRestartNotice(behind)).toBeNull();
});

describe("providerUpdateToast", () => {
  const m = mFallback;

  it("names a partial failure and lists the failed lines", () => {
    const toast = providerUpdateToast(
      [
        { status: "updated", driver: ProviderDriverKind.make("claudeAgent") },
        { status: "failed", line: "Mac · Codex: npm failed" },
      ],
      m,
    );
    expect(toast?.variant).toBe("error");
    expect(toast?.description).toBe("Mac · Codex: npm failed");
  });

  it("counts a provider updated on two machines once, as apps/web (#53973)", () => {
    const codex = ProviderDriverKind.make("codex");
    const toast = providerUpdateToast(
      [
        { status: "updated", driver: codex },
        { status: "updated", driver: codex },
      ],
      m,
    );
    expect(toast?.title).toBe("Provider updated");
  });

  it("stays quiet when every run was interrupted", () => {
    expect(providerUpdateToast([{ status: "interrupted" }], m)).toBeNull();
  });
});
