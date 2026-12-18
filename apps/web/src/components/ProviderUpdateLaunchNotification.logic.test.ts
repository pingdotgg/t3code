import { mSource } from "gt-react";
import { describe, expect, it } from "vite-plus/test";
import type { MessageResolver } from "../i18n/messages";
import { AsyncResult } from "effect/reactivity";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";

import {
  canOneClickUpdateProviderCandidate,
  getProviderUpdateRunOutcome,
  getProviderUpdateRunToastView,
  getProviderUpdateSidebarPillView,
  isProviderUpdateCandidate,
  isProviderSettingsUpdateCandidate,
  reuseProviderUpdateCandidates,
  type ProviderUpdateCandidate,
} from "./ProviderUpdateLaunchNotification.logic";

const checkedAt = "2026-04-23T10:00:00.000Z";
const sessionStartedAt = "2026-04-23T09:59:00.000Z";
const laterCheckedAt = "2026-04-23T10:01:00.000Z";

const driver = (value: string) => ProviderDriverKind.make(value);
const instanceId = (value: string) => ProviderInstanceId.make(value);

function provider(input: {
  readonly driver: ReturnType<typeof ProviderDriverKind.make>;
  readonly instanceId?: ReturnType<typeof ProviderInstanceId.make>;
  readonly enabled?: boolean;
  readonly version?: string | null;
  readonly latestVersion?: string | null;
  readonly canUpdate?: boolean;
  readonly updateCommand?: string | null;
  readonly updateState?: ServerProvider["updateState"];
  readonly advisoryStatus?: NonNullable<ServerProvider["versionAdvisory"]>["status"];
}): ServerProvider {
  const result: ServerProvider = {
    instanceId: input.instanceId ?? instanceId(String(input.driver)),
    driver: input.driver,
    enabled: input.enabled ?? true,
    installed: true,
    version: input.version ?? "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    versionAdvisory: {
      status: input.advisoryStatus ?? "behind_latest",
      currentVersion: input.version ?? "1.0.0",
      latestVersion: "latestVersion" in input ? input.latestVersion : "1.1.0",
      updateCommand: "updateCommand" in input ? input.updateCommand : "npm install -g provider",
      canUpdate: input.canUpdate ?? true,
      checkedAt,
      message: "Update available.",
    },
  };

  if (input.updateState) {
    return { ...result, updateState: input.updateState };
  }

  return result;
}

function updateCandidate(input: Parameters<typeof provider>[0]): ProviderUpdateCandidate {
  return provider(input) as ProviderUpdateCandidate;
}

describe("provider update launch notification logic", () => {
  it("keeps update targets across check-time refreshes until the chosen instance changes", () => {
    const a = provider({ driver: driver("codex"), instanceId: instanceId("codex-a") });
    const b = provider({ driver: driver("codex"), instanceId: instanceId("codex-b") });
    const at = (id: string, time: string): ServerProvider => ({
      ...(id === "codex-a" ? a : b),
      checkedAt: time,
    });
    const first = reuseProviderUpdateCandidates(null, [
      at("codex-a", laterCheckedAt),
      at("codex-b", checkedAt),
    ]);
    expect(first.map((candidate) => candidate.instanceId)).toEqual(["codex-a"]);

    const refreshedA = reuseProviderUpdateCandidates(first, [
      at("codex-a", "2026-04-23T10:01:30.000Z"),
      at("codex-b", checkedAt),
    ]);
    expect(refreshedA).toBe(first);

    const refreshedB = reuseProviderUpdateCandidates(refreshedA, [
      at("codex-a", "2026-04-23T10:01:30.000Z"),
      at("codex-b", "2026-04-23T10:02:00.000Z"),
    ]);
    expect(refreshedB.map((candidate) => candidate.instanceId)).toEqual(["codex-b"]);
  });

  it("offers one-click updates for a managed runtime that has no update command", () => {
    const candidate = updateCandidate({
      driver: driver("antigravity"),
      latestVersion: "1.5.18",
      updateCommand: null,
    });
    const manual = updateCandidate({
      driver: driver("antigravity"),
      latestVersion: "1.5.18",
      canUpdate: false,
      updateCommand: null,
    });

    expect(canOneClickUpdateProviderCandidate(candidate, [candidate])).toBe(true);
    expect(canOneClickUpdateProviderCandidate(manual, [manual])).toBe(false);
    expect(isProviderSettingsUpdateCandidate(candidate)).toBe(true);
    expect(isProviderSettingsUpdateCandidate(manual)).toBe(false);
  });

  it("shows a newer success before falling back to an older failure", () => {
    const providers = [
      provider({
        driver: driver("claudeAgent"),
        updateState: {
          status: "failed",
          startedAt: checkedAt,
          finishedAt: checkedAt,
          message: "Update command exited with code 1.",
          output: null,
        },
      }),
      provider({
        driver: driver("codex"),
        version: "1.2.0",
        latestVersion: "1.2.0",
        advisoryStatus: "current",
        updateState: {
          status: "succeeded",
          startedAt: laterCheckedAt,
          finishedAt: laterCheckedAt,
          message: "Provider updated.",
          output: null,
        },
      }),
    ] satisfies ReadonlyArray<ServerProvider>;

    const successView = getProviderUpdateSidebarPillView(providers, {
      visibleAfterIso: sessionStartedAt,
    });
    expect(successView).toMatchObject({
      key: "succeeded:codex:2026-04-23T10:01:00.000Z:Provider updated.",
      tone: "success",
      title: "Codex updated: v1.2.0",
    });

    const failureView = getProviderUpdateSidebarPillView(providers, {
      visibleAfterIso: sessionStartedAt,
      dismissedKeys: new Set(["succeeded:codex:2026-04-23T10:01:00.000Z:Provider updated."]),
    });
    expect(failureView).toMatchObject({
      key: "failed:claudeAgent:2026-04-23T10:00:00.000Z:Update command exited with code 1.",
      tone: "error",
      title: "Claude v1.1.0 update failed",
    });
  });
});

it("does not offer incompatible latest versions and restores suggestions after policy relaxation", () => {
  const installed = provider({ driver: driver("codex") });
  for (const latestVersionStatus of ["broken", "unsupported", "supported", "unknown"] as const) {
    const snapshot: ServerProvider = {
      ...installed,
      compatibilityAdvisory: {
        status: "supported",
        latestVersionStatus,
        message: null,
        recommendedRange: null,
        recommendedVersion: null,
      },
    };
    const expected = latestVersionStatus === "supported" || latestVersionStatus === "unknown";
    expect(isProviderUpdateCandidate(snapshot)).toBe(expected);
    expect(isProviderSettingsUpdateCandidate(snapshot)).toBe(expected);
  }
});

it("surfaces waiting drain reason and cancel targets in sidebar pill only while cancellable", () => {
  const waiting = provider({
    driver: driver("codex"),
    updateState: {
      status: "running",
      startedAt: checkedAt,
      finishedAt: null,
      message: "Waiting for a background server to stop.",
      output: null,
      canCancel: true,
      waitReason: "listening_server",
    },
  });
  const waitingView = getProviderUpdateSidebarPillView([waiting]);
  expect(waitingView).toMatchObject({
    tone: "loading",
    title: "Updating Codex",
    detail: "Waiting for a background server to stop.",
    description: "Codex: Waiting for a background server to stop.",
    cancelTargets: [{ driver: "codex", instanceId: "codex", providerName: "Codex" }],
  });

  // Translates waitReason through the caller's message resolver instead of raw English message.
  const customResolve = ((message: Parameters<MessageResolver>[0]) =>
    message == null
      ? message
      : message === "Waiting for a background server to stop."
        ? "[localized] background server"
        : mSource(message)) as MessageResolver;
  const translatedView = getProviderUpdateSidebarPillView([waiting], undefined, customResolve);
  expect(translatedView?.detail).toBe("[localized] background server");
  expect(translatedView?.description).toBe("Codex: [localized] background server");

  const installing = provider({
    driver: driver("codex"),
    updateState: {
      status: "running",
      startedAt: checkedAt,
      finishedAt: null,
      message: "Running npm install -g @openai/codex@latest",
      output: null,
    },
  });
  const installingView = getProviderUpdateSidebarPillView([installing]);
  expect(installingView?.detail).toBeUndefined();
  expect(installingView?.cancelTargets).toBeUndefined();

  // A non-waiting active instance of the same driver must not hide a waiting sibling installation.
  const waitingOtherInstall = provider({
    driver: driver("codex"),
    instanceId: instanceId("codex-path"),
    updateState: waiting.updateState,
  });
  const mixedDriverView = getProviderUpdateSidebarPillView([installing, waitingOtherInstall]);
  expect(mixedDriverView).toMatchObject({
    detail: "Waiting for a background server to stop.",
    cancelTargets: [{ driver: "codex", instanceId: "codex-path", providerName: "Codex" }],
  });
});

it("treats cancelled provider update runs as non-failures", () => {
  const cancelledRun = {
    environmentId: EnvironmentId.make("env-local"),
    machineLabel: "Local",
    driver: driver("codex"),
    instanceId: instanceId("codex"),
    result: AsyncResult.success({ providers: [], cancelled: true }),
  };
  expect(getProviderUpdateRunOutcome(cancelledRun)).toEqual({ status: "cancelled" });
  expect(getProviderUpdateRunToastView([cancelledRun])).toBeNull();
});
