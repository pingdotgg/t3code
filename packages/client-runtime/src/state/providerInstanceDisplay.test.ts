import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { partitionProviderAccounts } from "./providerInstanceDisplay.ts";

const provider = (
  instanceId: string,
  driver: string,
  overrides: Partial<ServerProvider> = {},
): ServerProvider => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-22T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  ...overrides,
});

const failed = (instanceId: string, driver: string, overrides: Partial<ServerProvider> = {}) =>
  provider(instanceId, driver, {
    installed: false,
    version: null,
    status: "error",
    auth: { status: "unknown" },
    availability: "unavailable",
    unavailableReason: "It could not start.",
    ...overrides,
  });

const ids = (providers: ReadonlyArray<ServerProvider>) =>
  providers.map((entry) => entry.instanceId as string);

describe("partitionProviderAccounts", () => {
  it("lists an enabled provider that failed to start apart from the ones to manage", () => {
    const split = partitionProviderAccounts(
      [
        provider("codex", "codex"),
        failed("codex_2", "codex"),
        failed("claude_work", "claudeAgent"),
        failed("codex_off", "codex", { enabled: false, status: "disabled" }),
      ],
      undefined,
    );
    expect(ids(split.failed)).toEqual(["codex_2"]);
    // A failed Claude account keeps its own row, and one that is off is not a failure.
    expect(ids(split.manageable)).toEqual(["codex", "claude_work", "codex_off"]);
  });

  it("keeps a policy-blocked provider's reason and drops the blocked ones that are off", () => {
    const split = partitionProviderAccounts(
      [
        provider("claudeAgent", "claudeAgent"),
        failed("codex", "codex"),
        failed("claude_work", "claudeAgent"),
        failed("cursor", "cursor", { enabled: false, status: "disabled" }),
      ],
      {
        organization: "Example Corp",
        lockedSettings: [],
        limits: { providers: { allowedDrivers: [ProviderDriverKind.make("codex")] } },
      },
    );
    expect(ids(split.failed)).toEqual(["codex", "claude_work"]);
    expect(ids(split.manageable)).toEqual([]);
  });
});
