import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  getProviderReinstallCommand,
  getProviderSummary,
  getProviderVersionAdvisoryPresentation,
  getProviderStatusKey,
} from "./providerStatus";

const provider: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated", label: "ChatGPT" },
  checkedAt: "2026-08-23T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

describe("getProviderSummary", () => {
  it("does not hide a provider error behind a previous authenticated state", () => {
    expect(
      getProviderSummary({
        ...provider,
        status: "error",
        message: "The provider process failed to start.",
      }),
    ).toEqual({
      headline: "Unavailable",
      detail: "The provider process failed to start.",
    });
  });

  it("keeps authentication failures actionable when their provider status is error", () => {
    expect(
      getProviderSummary({
        ...provider,
        status: "error",
        auth: { status: "unauthenticated" },
        message: "Run codex login.",
      }),
    ).toEqual({
      headline: "Not authenticated",
      detail: "Run codex login.",
    });
  });
});

describe("Antigravity with unchecked sign-in", () => {
  const unchecked: ServerProvider = {
    ...provider,
    instanceId: ProviderInstanceId.make("antigravity"),
    driver: ProviderDriverKind.make("antigravity"),
    status: "warning",
    auth: { status: "unknown" },
    message: "Antigravity is installed. Google account access is not checked yet.",
  };

  it("presents an unchecked Google sign-in neutrally without claiming authentication is required", () => {
    for (const auth of [unchecked.auth, { status: "unknown", type: "oauth-personal" }] as const) {
      const candidate = { ...unchecked, auth };
      expect.soft(getProviderSummary(candidate)).toEqual({
        headline: "Installed · Sign-in not checked",
        detail: unchecked.message,
      });
      expect(getProviderStatusKey(candidate)).toBe("neutral");
    }
  });

  // regression: #18623 neutral unchecked-sign-in display must not mask real warnings
  it("preserves actionable warnings, failures and disabled states outside unchecked Google sign-in", () => {
    const cases = [
      {
        name: "confirmed sign-out",
        change: { auth: { status: "unauthenticated" } },
        headline: "Not authenticated",
        status: "warning",
      },
      {
        name: "warning despite known authentication",
        change: { auth: { status: "authenticated" } },
        headline: "Needs attention",
        status: "warning",
      },
      {
        name: "probe failure",
        change: { status: "error" },
        headline: "Unavailable",
        status: "error",
      },
      {
        name: "missing CLI",
        change: { installed: false },
        headline: "Not found",
        status: "warning",
      },
      {
        name: "API key authentication",
        change: { auth: { status: "unknown", type: "gemini-api-key" } },
        headline: "Needs attention",
        status: "warning",
      },
      {
        name: "Agent Platform authentication",
        change: { auth: { status: "unknown", type: "agent-platform" } },
        headline: "Needs attention",
        status: "warning",
      },
      {
        name: "another provider",
        change: { driver: provider.driver },
        headline: "Needs attention",
        status: "warning",
      },
      {
        name: "disabled provider",
        change: { enabled: false },
        headline: "Disabled",
        status: "disabled",
      },
    ] as const;
    for (const { name, change, headline, status } of cases) {
      const candidate = { ...unchecked, ...change };
      expect.soft(getProviderSummary(candidate).headline, name).toBe(headline);
      expect.soft(getProviderStatusKey(candidate), name).toBe(status);
    }
  });
});

it("does not suggest copying a command that installs an incompatible latest version", () => {
  const advisory = {
    status: "behind_latest" as const,
    currentVersion: "1.0.0",
    latestVersion: "2.0.0",
    updateCommand: "npm install -g fixture@latest",
    canUpdate: true,
    checkedAt: provider.checkedAt,
    message: null,
  };
  const compatibility = {
    status: "supported" as const,
    latestVersionStatus: "broken" as const,
    message: null,
    recommendedRange: null,
    recommendedVersion: null,
  };
  expect(getProviderVersionAdvisoryPresentation(advisory, compatibility)).toBeNull();
  expect(
    getProviderVersionAdvisoryPresentation(advisory, { ...compatibility, status: "broken" }, false),
  ).toBeNull();
  expect(
    getProviderVersionAdvisoryPresentation(advisory, {
      ...compatibility,
      latestVersionStatus: "supported",
    }),
  ).not.toBeNull();
});

it("does not offer an update that cannot change a limited-support version", () => {
  // OpenCode 1.18.35 is the newest `opencode-ai`; the recommended 2.x ships as another package.
  const advisory = {
    status: "current" as const,
    currentVersion: "1.18.35",
    latestVersion: "1.18.35",
    updateCommand: "npm install -g opencode-ai@latest",
    canUpdate: true,
    checkedAt: provider.checkedAt,
    message: null,
  };
  const compatibility = {
    status: "graceful" as const,
    latestVersionStatus: "graceful" as const,
    message: null,
    recommendedRange: ">=2.0.18",
    recommendedVersion: null,
  };
  expect(getProviderVersionAdvisoryPresentation(advisory, compatibility)).toEqual({
    title: "Limited support",
    detail: "Use >=2.0.18 for full support.",
    updateCommand: null,
    emphasis: "normal",
    targetVersion: null,
  });
  expect(
    getProviderVersionAdvisoryPresentation(
      { ...advisory, status: "behind_latest", currentVersion: "1.18.34" },
      compatibility,
    )?.updateCommand,
  ).toBe(advisory.updateCommand);
});

it("shows compatibility in the version popover even when the installed version is current", () => {
  const advisory = {
    status: "current" as const,
    currentVersion: "2.0.0",
    latestVersion: "2.0.0",
    updateCommand: "npm install -g fixture@latest",
    canUpdate: true,
    checkedAt: provider.checkedAt,
    message: null,
  };
  const compatibility = {
    status: "broken" as const,
    latestVersionStatus: "broken" as const,
    message: "This version drops turns. Use 1.9.0.",
    recommendedRange: null,
    recommendedVersion: "1.9.0",
  };
  expect(getProviderVersionAdvisoryPresentation(advisory, compatibility)).toEqual({
    title: "Known broken version",
    detail: compatibility.message,
    updateCommand: null,
    emphasis: "strong",
    targetVersion: "1.9.0",
  });
  expect(
    getProviderVersionAdvisoryPresentation(undefined, {
      ...compatibility,
      status: "graceful",
      recommendedVersion: null,
      recommendedRange: ">=2.1.0",
      message: null,
    }),
  ).toEqual({
    title: "Limited support",
    detail: "Use >=2.1.0 for full support.",
    updateCommand: null,
    emphasis: "normal",
    targetVersion: null,
  });
});

it("says a failed update check instead of hiding it as up to date", () => {
  const advisory = {
    status: "unknown" as const,
    currentVersion: "1.0.0",
    latestVersion: null,
    updateCommand: "npm install -g fixture@latest",
    canUpdate: true,
    checkedAt: provider.checkedAt,
    message: null,
    latestVersionCheckFailed: true,
  };
  expect(getProviderVersionAdvisoryPresentation(advisory)).toEqual({
    title: "Could not check for updates",
    detail: "Refresh provider status",
    updateCommand: null,
    emphasis: "normal",
    targetVersion: null,
    warning: true,
  });
  expect(
    getProviderVersionAdvisoryPresentation({ ...advisory, latestVersionCheckFailed: false }),
  ).toBeNull();
});

it("offers a reinstall only for an install that lost its platform package", () => {
  const broken: ServerProvider = {
    ...provider,
    version: null,
    status: "error",
    message:
      "Codex app-server provider probe failed: Error: Missing optional dependency @openai/codex-linux-x64.",
    versionAdvisory: {
      status: "unknown",
      currentVersion: null,
      latestVersion: null,
      updateCommand: "npm install -g @openai/codex@latest",
      canUpdate: true,
      checkedAt: provider.checkedAt,
      message: null,
    },
  };
  expect(getProviderReinstallCommand(broken)).toBe("npm install -g @openai/codex@latest");
  expect(getProviderReinstallCommand({ ...broken, message: "spawn codex EACCES" })).toBeNull();
  expect(getProviderReinstallCommand({ ...broken, version: "0.167.2" })).toBeNull();
  expect(
    getProviderReinstallCommand({
      ...broken,
      versionAdvisory: { ...broken.versionAdvisory!, canUpdate: false },
    }),
  ).toBeNull();
  for (const latestVersionStatus of ["broken", "unsupported"] as const) {
    expect(
      getProviderReinstallCommand({
        ...broken,
        compatibilityAdvisory: {
          status: "unknown",
          latestVersionStatus,
          recommendedRange: null,
          recommendedVersion: null,
          message: null,
        },
      }),
    ).toBeNull();
  }
});
