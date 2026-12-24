import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { providerVersionRow } from "./providerPageText.ts";
import { getProviderVersionAdvisoryPresentation, providerVersionState } from "./providerUpdate.ts";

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

const reinstallCommand = (candidate: ServerProvider) => {
  const version = providerVersionState(candidate, { enabled: true, dispatching: false });
  return version.isReinstall ? version.advisory?.updateCommand : null;
};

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
  expect(reinstallCommand(broken)).toBe("npm install -g @openai/codex@latest");
  expect(reinstallCommand({ ...broken, message: "spawn codex EACCES" })).toBeNull();
  expect(reinstallCommand({ ...broken, version: "0.167.2" })).toBeNull();
  expect(
    reinstallCommand({
      ...broken,
      versionAdvisory: { ...broken.versionAdvisory!, canUpdate: false },
    }),
  ).toBeNull();
  for (const latestVersionStatus of ["broken", "unsupported"] as const) {
    expect(
      reinstallCommand({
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

it("gives a phone one row: update it, or copy the command where AgentVela can't", () => {
  const behind = {
    ...provider,
    versionAdvisory: {
      status: "behind_latest" as const,
      currentVersion: "1.0.0",
      latestVersion: "2.0.0",
      updateCommand: "npm install -g fixture@latest",
      canUpdate: true,
      checkedAt: provider.checkedAt,
      message: "Install the update now or review provider settings.",
    },
  };
  const row = (value: ServerProvider, locked = false) =>
    providerVersionRow(value, {
      enabled: true,
      locked,
      dispatching: false,
      error: null,
      environment: "Mac mini",
    });
  expect(row(provider)).toBeNull();
  expect(row(behind)).toMatchObject({
    label: "Update to v2.0.0",
    does: { kind: "update" },
    footer: null,
  });
  const byHand = { ...behind.versionAdvisory, canUpdate: false };
  expect(row({ ...behind, versionAdvisory: byHand })).toMatchObject({
    label: "Copy update command",
    does: { kind: "copy", command: "npm install -g fixture@latest" },
    footer: "Run it on Mac mini.",
  });
  // A session that can't change the provider isn't told to run the command either.
  expect(row(behind, true)).toMatchObject({ does: { kind: "explain" } });
});
