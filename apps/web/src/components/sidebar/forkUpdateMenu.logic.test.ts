import {
  EnvironmentId,
  NonNegativeInt,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildForkUpdateMenu,
  FORK_REBUILD_ROW_ID,
  FORK_UPSTREAM_ROW_ID,
  initialSelection,
  isForkUpdateRowDisabled,
  toggle,
  tooltipLabel,
} from "./forkUpdateMenu.logic";

const localEnvironmentId = EnvironmentId.make("local");
const remoteEnvironmentId = EnvironmentId.make("remote");
const codexInstanceId = ProviderInstanceId.make("codex");
const claudeInstanceId = ProviderInstanceId.make("claude");

const machines = [
  {
    environmentId: localEnvironmentId,
    label: "Andrew's MacBook Air",
    hostedByThisApp: true,
    serverVersion: "0.40.0",
  },
  {
    environmentId: remoteEnvironmentId,
    label: "Build server",
    hostedByThisApp: false,
    serverVersion: "0.39.0",
  },
] as const;

const provider = (instanceId: ProviderInstanceId, driver: "codex" | "claudeAgent") => ({
  instanceId,
  driver: ProviderDriverKind.make(driver),
  versionAdvisory: { currentVersion: "0.40.0", latestVersion: "0.42.1" },
});

describe("buildForkUpdateMenu", () => {
  it("builds a providers-only menu", () => {
    const menu = buildForkUpdateMenu({
      fork: {
        phase: "idle",
        aheadCount: NonNegativeInt.make(0),
        upstreamCount: NonNegativeInt.make(0),
      },
      machines,
      localEnvironmentId,
      servers: [],
      providerMachines: [
        { environmentId: localEnvironmentId, candidates: [provider(codexInstanceId, "codex")] },
      ],
    });

    expect(menu).toHaveLength(1);
    expect(menu[0]?.label).toBe("Andrew's MacBook Air");
    expect(menu[0]?.t3Rows).toEqual([]);
    expect(menu[0]?.providerRows).toEqual([
      expect.objectContaining({
        id: `provider:${localEnvironmentId}:${codexInstanceId}`,
        label: "Codex",
        detail: "0.40.0 → 0.42.1",
      }),
    ]);
  });

  it("builds a fork-only menu without an upstream row", () => {
    const menu = buildForkUpdateMenu({
      fork: {
        phase: "ready",
        aheadCount: NonNegativeInt.make(3),
        upstreamCount: NonNegativeInt.make(0),
      },
      machines,
      localEnvironmentId,
      servers: [],
      providerMachines: [],
    });

    expect(menu[0]?.t3Rows).toEqual([
      expect.objectContaining({
        id: FORK_REBUILD_ROW_ID,
        label: "Full rebuild",
        detail: "3 commits",
      }),
    ]);
  });

  it("shows the upstream row for upstream-only commits", () => {
    const menu = buildForkUpdateMenu({
      fork: {
        phase: "ready",
        aheadCount: NonNegativeInt.make(0),
        upstreamCount: NonNegativeInt.make(12),
      },
      machines,
      localEnvironmentId,
      servers: [],
      providerMachines: [],
    });

    expect(menu[0]?.t3Rows).toEqual([
      expect.objectContaining({ id: FORK_REBUILD_ROW_ID, detail: null }),
      expect.objectContaining({
        id: FORK_UPSTREAM_ROW_ID,
        label: "Fetch upstream",
        detail: "12 commits",
        indented: true,
      }),
    ]);
  });

  it("puts this machine first and groups server and provider rows by machine", () => {
    const menu = buildForkUpdateMenu({
      fork: {
        phase: "ready",
        aheadCount: NonNegativeInt.make(3),
        upstreamCount: NonNegativeInt.make(0),
      },
      machines: [machines[1], machines[0]],
      localEnvironmentId,
      servers: [{ environmentId: remoteEnvironmentId, targetVersion: "0.42.0" }],
      providerMachines: [
        {
          environmentId: remoteEnvironmentId,
          candidates: [provider(claudeInstanceId, "claudeAgent")],
        },
        { environmentId: localEnvironmentId, candidates: [provider(codexInstanceId, "codex")] },
      ],
    });

    expect(menu.map((machine) => machine.environmentId)).toEqual([
      localEnvironmentId,
      remoteEnvironmentId,
    ]);
    expect(menu[0]?.icon).toBe("laptop");
    expect(menu[1]?.icon).toBe("server");
    expect(menu[1]?.t3Rows).toEqual([
      expect.objectContaining({
        id: `server:${remoteEnvironmentId}`,
        label: "Server",
        detail: "0.39.0 → 0.42.0",
      }),
    ]);
    expect(menu[1]?.providerRows[0]?.label).toBe("Claude");
  });
});

describe("selection", () => {
  const menu = buildForkUpdateMenu({
    fork: {
      phase: "ready",
      aheadCount: NonNegativeInt.make(3),
      upstreamCount: NonNegativeInt.make(12),
    },
    machines,
    localEnvironmentId,
    servers: [],
    providerMachines: [
      { environmentId: localEnvironmentId, candidates: [provider(codexInstanceId, "codex")] },
    ],
  });

  it("ticks every row initially", () => {
    expect([...initialSelection(menu)].sort()).toEqual(
      [
        FORK_REBUILD_ROW_ID,
        FORK_UPSTREAM_ROW_ID,
        `provider:${localEnvironmentId}:${codexInstanceId}`,
      ].sort(),
    );
  });

  it("unticking rebuild disables and unticks upstream", () => {
    const withoutRebuild = toggle(initialSelection(menu), FORK_REBUILD_ROW_ID);
    expect(withoutRebuild.has(FORK_REBUILD_ROW_ID)).toBe(false);
    expect(withoutRebuild.has(FORK_UPSTREAM_ROW_ID)).toBe(false);
    expect(isForkUpdateRowDisabled(withoutRebuild, FORK_UPSTREAM_ROW_ID)).toBe(true);
    expect(toggle(withoutRebuild, FORK_UPSTREAM_ROW_ID).has(FORK_UPSTREAM_ROW_ID)).toBe(false);
  });

  it("can untick every row so Update is disabled", () => {
    let selection = initialSelection(menu);
    for (const id of selection) selection = toggle(selection, id);
    expect(selection.size).toBe(0);
  });
});

describe("tooltipLabel", () => {
  const readyFork = {
    phase: "ready" as const,
    aheadCount: NonNegativeInt.make(2),
    upstreamCount: NonNegativeInt.make(1),
  };

  it("uses the fork count for fork-only updates", () => {
    expect(
      tooltipLabel({ fork: readyFork, providerCount: 0, serverCount: 0, otherSummary: "" }),
    ).toBe("Update available: 3 commits");
  });

  it("uses the existing summary for provider and server only updates", () => {
    expect(
      tooltipLabel({
        fork: {
          phase: "idle",
          aheadCount: NonNegativeInt.make(0),
          upstreamCount: NonNegativeInt.make(0),
        },
        providerCount: 2,
        serverCount: 0,
        otherSummary: "Update 2 providers",
      }),
    ).toBe("Update 2 providers");
  });

  it("combines the fork count and other update count", () => {
    expect(
      tooltipLabel({
        fork: readyFork,
        providerCount: 2,
        serverCount: 0,
        otherSummary: "Update 2 providers",
      }),
    ).toBe("Update available: 3 commits, 2 providers");
  });

  it("uses a generic fork label when the ready count is zero", () => {
    expect(
      tooltipLabel({
        fork: {
          phase: "ready",
          aheadCount: NonNegativeInt.make(0),
          upstreamCount: NonNegativeInt.make(0),
        },
        providerCount: 0,
        serverCount: 0,
        otherSummary: "",
      }),
    ).toBe("Update available");
  });
});
