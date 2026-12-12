import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProjectId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";

import {
  canOneClickUpdateProviderCandidate,
  collectBulkProviderUpdateCandidates,
  getProviderUpdateSidebarPillView,
  isProviderUpdateCandidate,
  isProviderSettingsUpdateCandidate,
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

describe("collectBulkProviderUpdateCandidates", () => {
  const claude = provider({ driver: driver("claudeAgent") });
  const codex = provider({ driver: driver("codex") });
  const cursor = provider({ driver: driver("cursor") });
  const ids = (settings: Partial<ServerSettings>) =>
    collectBulkProviderUpdateCandidates([claude, codex, cursor], {
      ...DEFAULT_SERVER_SETTINGS,
      ...settings,
    }).map((candidate) => candidate.instanceId);

  it("leaves alone a default instance the user never set up", () => {
    expect(ids({ setUpProviderInstances: [] })).toEqual([cursor.instanceId]);
    // A usage access answer is not a setup: it is asked for any installed CLI.
    expect(
      ids({
        setUpProviderInstances: [],
        providerInstances: {
          [claude.instanceId]: { driver: claude.driver, usageAccess: "allowed" },
          [codex.instanceId]: { driver: codex.driver },
        },
      }),
    ).toEqual([cursor.instanceId]);
  });

  it("includes a default instance the user signed in to, ran or changed", () => {
    expect(
      ids({
        setUpProviderInstances: [claude.instanceId],
        providerInstances: { [codex.instanceId]: { driver: codex.driver, enabled: true } },
      }),
    ).toEqual([claude.instanceId, codex.instanceId, cursor.instanceId]);
  });

  it("includes a default instance a project switched on, with nothing saved for the machine", () => {
    expect(
      ids({
        setUpProviderInstances: [],
        projectSettingsOverrides: {
          ["project-a" as ProjectId]: {
            providerInstances: {
              [claude.instanceId]: { enabled: true },
              [codex.instanceId]: { enabled: false },
            },
          },
        },
      }),
    ).toEqual([claude.instanceId, cursor.instanceId]);
  });

  it("includes a default instance chosen for a task, which runs no chat session", () => {
    const model = (instanceId: ProviderInstanceId) => ({ instanceId, model: "any" });
    expect(
      ids({
        setUpProviderInstances: [],
        sourceControlWriterModelSelection: model(claude.instanceId),
      }),
    ).toEqual([claude.instanceId, cursor.instanceId]);
    expect(
      ids({
        setUpProviderInstances: [],
        projectSettingsOverrides: {
          ["project-a" as ProjectId]: { textGenerationModelSelection: model(claude.instanceId) },
        },
      }),
    ).toEqual([claude.instanceId, cursor.instanceId]);
    // The built-in title model is Codex for everyone, chosen or not.
    expect(DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.instanceId).toBe(codex.instanceId);
    expect(
      ids({
        setUpProviderInstances: [],
        textGenerationModelSelection: model(claude.instanceId),
      }),
    ).toEqual([cursor.instanceId]);
  });

  it("judges a server that records no setup on its settings alone", () => {
    expect(ids({})).toEqual([cursor.instanceId]);
    expect(
      ids({ providerInstances: { [codex.instanceId]: { driver: codex.driver, enabled: true } } }),
    ).toEqual([codex.instanceId, cursor.instanceId]);
  });
});
