import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { expect, it } from "vite-plus/test";

import { providerVersionRow } from "./providerPageText.ts";
import { getProviderVersionAdvisoryPresentation } from "./providerUpdate.ts";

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

it("gives a phone one row: update it, or copy the command where base-layer can't", () => {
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
