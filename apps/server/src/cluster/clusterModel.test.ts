import type { ClusterHostReport, ClusterThreadReport } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  type ClusterHost,
  CLUSTER_ALIVE_MS,
  clusterHosts,
  fleetReachesHost,
  REGISTRY_RECOVERY_MS,
  nextPlacement,
  RESUME_FALLBACK_DELAY_MS,
  RESUME_MIN_GONE_MS,
  resumeCandidates,
  resumedElsewhere,
  resumedOnOtherEnvironment,
  resumeLeaseName,
  stoppedResumeCandidates,
} from "./clusterModel.ts";

const GIB = 1024 ** 3;
const NOW = 10_000_000;
const REPO = "github.com/gils-studio/t3code";

const thread = (threadId: string, working = true): ClusterThreadReport => ({
  threadId,
  title: threadId,
  projectTitle: "t3code",
  repository: REPO,
  working,
  status: working ? "running" : "idle",
  branch: `feat/${threadId}`,
  inWorktree: true,
  pullRequestUrl: null,
  modelSelection: null,
  runtimeMode: "full-access",
  interactionMode: "default",
  task: "do it",
  latestMessage: null,
  updatedAt: "2026-11-28T12:00:00.000Z",
});

const host = (
  environmentId: string,
  options: {
    readonly alive?: boolean;
    readonly lastSeen?: number;
    readonly freeGiB?: number;
    readonly repositories?: ReadonlyArray<string>;
    readonly threads?: ReadonlyArray<ClusterThreadReport>;
  } = {},
): ClusterHost => {
  const report: ClusterHostReport = {
    kind: "t3",
    version: 1,
    environmentId,
    label: environmentId,
    serverVersion: "0.0.0",
    resources: {
      sampledAt: NOW,
      cpuUtilization: 0.2,
      cpuCount: 8,
      availableMemoryBytes: (options.freeGiB ?? 8) * GIB,
      totalMemoryBytes: 16 * GIB,
    } as ClusterHostReport["resources"],
    score: null,
    skip: null,
    repositories: [...(options.repositories ?? [REPO])],
    threads: [...(options.threads ?? [])],
    moves: [],
    next: null,
  };
  return {
    host: `t3:${environmentId}`,
    alive: options.alive ?? true,
    lastSeen: options.lastSeen ?? NOW,
    report,
  };
};

describe("resumeCandidates", () => {
  const lost = host("pop-os", {
    alive: false,
    lastSeen: NOW - RESUME_MIN_GONE_MS,
    threads: [thread("a"), thread("idle", false)],
  });

  it("lets the best-placed survivor with the repository resume a lost host's working threads", () => {
    const hosts = [lost, host("pc", { freeGiB: 12 }), host("laptop", { freeGiB: 4 })];
    const ids = (self: string) =>
      resumeCandidates({
        hosts,
        selfEnvironmentId: self,
        leases: [],
        handled: new Set(),
        now: NOW,
        registryBackAt: null,
      }).map((candidate) => candidate.thread.threadId);
    expect(ids("pc")).toEqual(["a"]);
    expect(ids("laptop")).toEqual([]);
  });

  it("lets the others step in once the best one had its chance", () => {
    const late = { ...lost, lastSeen: NOW - RESUME_MIN_GONE_MS - RESUME_FALLBACK_DELAY_MS };
    const hosts = [late, host("pc", { freeGiB: 12 }), host("laptop", { freeGiB: 4 })];
    expect(
      resumeCandidates({
        hosts,
        selfEnvironmentId: "laptop",
        leases: [],
        handled: new Set(),
        now: NOW,
        registryBackAt: null,
      }),
    ).toHaveLength(1);
  });

  it("skips threads under an active lease, already handled, or from a repository this host lacks", () => {
    const hosts = [lost, host("pc")];
    const run = (input: Partial<Parameters<typeof resumeCandidates>[0]>) =>
      resumeCandidates({
        hosts,
        selfEnvironmentId: "pc",
        leases: [],
        handled: new Set(),
        now: NOW,
        registryBackAt: null,
        ...input,
      });
    expect(
      run({ leases: [{ name: resumeLeaseName("a"), holder: "t3:laptop", expiresAt: NOW + 1 }] }),
    ).toEqual([]);
    expect(
      run({ leases: [{ name: resumeLeaseName("a"), holder: "t3:laptop", expiresAt: NOW - 1 }] }),
    ).toHaveLength(1);
    expect(run({ handled: new Set(["a"]) })).toEqual([]);
    expect(run({ hosts: [lost, host("pc", { repositories: [] })] })).toEqual([]);
  });

  it("waits out a short outage: a host silent for a few minutes keeps its threads", () => {
    // gerrit-pc lost its internet for about two minutes and had its working threads taken.
    const blip = { ...lost, lastSeen: NOW - 130_000 };
    const almost = { ...lost, lastSeen: NOW - RESUME_MIN_GONE_MS + 1 };
    for (const from of [blip, almost]) {
      expect(
        resumeCandidates({
          hosts: [from, host("pc", { freeGiB: 12 })],
          selfEnvironmentId: "pc",
          leases: [],
          handled: new Set(),
          now: NOW,
          registryBackAt: null,
        }),
      ).toEqual([]);
    }
  });

  it("waits after the registry itself failed: the others may still be backing off", () => {
    // A paused registry made pop-os take over five threads of a working gerrit-pc (2026-11-30).
    const run = (registryBackAt: number | null) =>
      resumeCandidates({
        hosts: [lost, host("pc", { freeGiB: 12 })],
        selfEnvironmentId: "pc",
        leases: [],
        handled: new Set(),
        now: NOW,
        registryBackAt,
      });
    expect(run(NOW - 60_000)).toEqual([]);
    expect(run(NOW - REGISTRY_RECOVERY_MS + 1)).toEqual([]);
    expect(run(NOW - REGISTRY_RECOVERY_MS)).toHaveLength(1);
  });

  it("leaves hosts lost long ago alone", () => {
    const ancient = { ...lost, lastSeen: NOW - 25 * 3_600_000 };
    expect(
      resumeCandidates({
        hosts: [ancient, host("pc")],
        selfEnvironmentId: "pc",
        leases: [],
        handled: new Set(),
        now: NOW,
        registryBackAt: null,
      }),
    ).toEqual([]);
  });
});

describe("resumedElsewhere", () => {
  it("names own working threads whose resume lease another host holds", () => {
    expect(
      resumedElsewhere({
        ownWorkingThreadIds: ["a", "b", "c"],
        leases: [
          { name: resumeLeaseName("a"), holder: "t3:pc", expiresAt: 0 },
          { name: resumeLeaseName("b"), holder: "t3:self", expiresAt: 0 },
        ],
        selfHolder: "t3:self",
      }),
    ).toEqual([{ threadId: "a", holder: "t3:pc" }]);
  });
});

describe("nextPlacement and clusterHosts", () => {
  it("places on the live host with the best score and ignores foreign or broken registry entries", () => {
    const decoded = clusterHosts([
      { ...host("pc", { freeGiB: 4 }), info: host("pc", { freeGiB: 4 }).report },
      { ...host("pop-os", { freeGiB: 12 }), info: host("pop-os", { freeGiB: 12 }).report },
      { host: "t3:broken", alive: true, lastSeen: NOW, info: { kind: "t3" } },
      { host: "fleet:pc", alive: true, lastSeen: NOW, info: {} },
    ]);
    expect(decoded.map((entry) => entry.host)).toEqual(["t3:pc", "t3:pop-os"]);
    expect(nextPlacement(decoded, NOW)?.environmentId).toBe("pop-os");
    expect(
      nextPlacement(
        decoded.map((entry) => (entry.host === "t3:pop-os" ? { ...entry, alive: false } : entry)),
        NOW,
      )?.environmentId,
    ).toBe("pc");
  });

  it("judges liveness by its own window when given the registry's time", () => {
    const listed = [
      { ...host("pc", { freeGiB: 4 }), alive: false, info: host("pc", { freeGiB: 4 }).report },
    ];
    const lastSeen = listed[0]!.lastSeen;
    expect(clusterHosts(listed)[0]?.alive).toBe(false);
    expect(clusterHosts(listed, lastSeen + CLUSTER_ALIVE_MS - 1)[0]?.alive).toBe(true);
    expect(clusterHosts(listed, lastSeen + CLUSTER_ALIVE_MS)[0]?.alive).toBe(false);
  });
});

describe("settling threads another host resumed", () => {
  const shell = (
    id: string,
    overrides: Partial<Parameters<typeof stoppedResumeCandidates>[0]["threads"][number]> = {},
  ) => ({
    id: id as never,
    activeRunId: null,
    status: "interrupted" as const,
    archivedAt: null,
    settledOverride: null,
    ...overrides,
  });

  it("checks only stopped, listed, unchecked threads", () => {
    expect(
      stoppedResumeCandidates({
        threads: [
          shell("stopped"),
          shell("cancelled", { status: "cancelled" }),
          shell("working", { activeRunId: "run" as never, status: "running" }),
          shell("done", { status: "completed" }),
          shell("kept", { settledOverride: "active" }),
          shell("archived", { archivedAt: DateTime.makeUnsafe(NOW) }),
          shell("seen"),
        ],
        checked: new Set(["seen"]),
      }),
    ).toEqual(["stopped", "cancelled"]);
  });

  it("settles when another environment resumed it and nobody went on here since", () => {
    const record = { toEnvironmentId: "pc", toThreadId: "t2", at: NOW };
    const before = DateTime.makeUnsafe(NOW - 1_000);
    const after = DateTime.makeUnsafe(NOW + 1_000);
    const settles = (latestUserMessageAt: DateTime.Utc | null, selfEnvironmentId = "pop-os") =>
      resumedOnOtherEnvironment({ record, selfEnvironmentId, latestUserMessageAt });
    expect(settles(before)).toBe(true);
    expect(settles(null)).toBe(true);
    expect(settles(after)).toBe(false);
    expect(settles(before, "pc")).toBe(false);
    expect(
      resumedOnOtherEnvironment({
        record: "garbage",
        selfEnvironmentId: "pop-os",
        latestUserMessageAt: null,
      }),
    ).toBe(false);
  });
});

describe("fleetReachesHost", () => {
  const lost = host("2f1971e9", { alive: false });
  const withNode = (fleetNode: string | undefined, label: string): ClusterHost => ({
    ...lost,
    report: {
      ...lost.report,
      label,
      resources: { ...lost.report.resources!, ...(fleetNode ? { fleetNode } : {}) },
    },
  });
  const fleet = (nodes: ReadonlyArray<object>) => JSON.stringify({ nodes, phones: [] });

  it("asks for the host's own fleet node, else the node named like its label", () => {
    const nodes = fleet([
      { name: "pc", host: "gerrit-pc", ok: true },
      { name: "pop-os", ok: false, error: "ssh: connect timed out" },
    ]);
    expect(fleetReachesHost(nodes, withNode("pc", "gerrit-pc"))).toBe(true);
    expect(fleetReachesHost(nodes, withNode(undefined, "gerrit-pc"))).toBe(true);
    expect(fleetReachesHost(nodes, withNode(undefined, "Pop-OS"))).toBe(false);
  });

  it("knows nothing about machines outside the fleet or without an answer", () => {
    expect(fleetReachesHost(fleet([{ name: "pc", ok: true }]), withNode(undefined, "x"))).toBe(
      null,
    );
    expect(fleetReachesHost("not json", withNode("pc", "gerrit-pc"))).toBe(null);
    expect(fleetReachesHost("{}", withNode("pc", "gerrit-pc"))).toBe(null);
  });
});
