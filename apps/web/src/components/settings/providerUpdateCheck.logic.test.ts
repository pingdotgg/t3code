import { describe, expect, it } from "vite-plus/test";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderVersionAdvisory,
} from "@t3tools/contracts";

import { canCheckForUpdates, providerUpdateCheckNote } from "./providerUpdateCheck.logic";

const advisory = (
  overrides: Partial<ServerProviderVersionAdvisory> = {},
): ServerProviderVersionAdvisory => ({
  status: "unknown",
  currentVersion: "0.166.0",
  latestVersion: null,
  updateCommand: "codex update",
  canUpdate: true,
  checkedAt: null,
  message: null,
  ...overrides,
});
const provider = (overrides: Partial<ServerProvider> = {}): ServerProvider => ({
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "0.166.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-13T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  versionAdvisory: advisory(),
  ...overrides,
});

describe("canCheckForUpdates", () => {
  it("offers a check for an installed agent that can update or name its update command", () => {
    expect(canCheckForUpdates(provider())).toBe(true);
    expect(canCheckForUpdates(provider({ versionAdvisory: advisory({ canUpdate: false }) }))).toBe(
      true,
    );
  });

  it("offers none where there is nothing to update or nothing a check could find", () => {
    expect(canCheckForUpdates(undefined)).toBe(false);
    expect(canCheckForUpdates(provider({ installed: false }))).toBe(false);
    expect(canCheckForUpdates(provider({ enabled: false }))).toBe(false);
    const { versionAdvisory: _none, ...withoutAdvisory } = provider();
    expect(canCheckForUpdates(withoutAdvisory)).toBe(false);
    expect(
      canCheckForUpdates(
        provider({ versionAdvisory: advisory({ canUpdate: false, updateCommand: null }) }),
      ),
    ).toBe(false);
  });
});

describe("providerUpdateCheckNote", () => {
  it("says the agent is up to date, naming its version", () => {
    expect(
      providerUpdateCheckNote(
        provider({ versionAdvisory: advisory({ status: "current", latestVersion: "0.166.0" }) }),
        "done",
      ),
    ).toBe("Up to date (0.166.0).");
  });

  it("says no newest version was found when the lookup found none", () => {
    expect(providerUpdateCheckNote(provider(), "done")).toBe(
      "Couldn't find the newest version. Try again later.",
    );
  });

  it("says nothing more once a newer version shows its own Update", () => {
    expect(
      providerUpdateCheckNote(
        provider({
          versionAdvisory: advisory({ status: "behind_latest", latestVersion: "0.177.4" }),
        }),
        "done",
      ),
    ).toBeNull();
  });

  it("names an older server when the check couldn't run there", () => {
    expect(providerUpdateCheckNote(provider(), "failed")).toBe(
      "Couldn't check. If this machine's server is older than this app, update it first.",
    );
  });
});
