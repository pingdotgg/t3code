import type {
  DetectedManualStep,
  EnvironmentId,
  ManualStep,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type {
  DetectedManualStepEntry,
  ManualStepsView,
  MemoryStarvationEntry,
} from "./manualSteps.ts";
import {
  MAX_VISIBLE_OPERATOR_BLOCKERS,
  OPERATOR_BLOCKER_KINDS,
  selectOperatorBlockers,
  type OperatorUsageHold,
} from "./operatorBlockers.ts";

const environmentId = "environment-mac" as EnvironmentId;

const detected = (
  kind: DetectedManualStep["kind"],
  instanceId: string,
  serverName?: string,
): DetectedManualStepEntry =>
  ({
    environmentId,
    step: {
      id: [kind, instanceId, serverName ?? ""].join(":"),
      kind,
      machine: "Mac",
      instanceId,
      driver: "claudeAgent",
      ...(serverName ? { serverName } : {}),
    },
  }) as DetectedManualStepEntry;

const manualStep = (threadId: string, overrides: Partial<ManualStep> = {}): ManualStep => ({
  threadId,
  title: `Step ${threadId}`,
  step: "Do it",
  kind: "hands-on",
  machine: "Mac",
  updatedAt: "2026-12-06T10:00:00.000Z",
  url: `https://thread.page/${threadId}`,
  ...overrides,
});

const listed = (input: {
  detected?: ReadonlyArray<DetectedManualStepEntry>;
  steps?: ReadonlyArray<ManualStep>;
  classes?: ManualStepsView extends infer V ? (V extends { classes: infer C } ? C : never) : never;
}): ManualStepsView => ({
  status: "listed",
  groups: [{ machine: "Mac", steps: input.steps ?? [], detected: input.detected ?? [] }],
  classes: input.classes ?? [],
  count: 0,
  reviewEnvironmentId: null,
  chatHosts: [],
  readFailures: [],
  coverage: { read: 0, total: 0, oldestReadAt: null },
});

const hold = (
  instanceId: string,
  options: { readonly apiCredit?: boolean; readonly environmentId?: EnvironmentId } = {},
): OperatorUsageHold => ({
  environmentId: options.environmentId ?? environmentId,
  machine: "Mac",
  instanceId: instanceId as ProviderInstanceId,
  accountName: instanceId,
  hold: {
    instanceId: instanceId as ProviderInstanceId,
    ...(options.apiCredit === true ? { apiCredit: true } : {}),
  },
});

const starved = (machine: string): MemoryStarvationEntry => ({
  environmentId: `environment-${machine}` as EnvironmentId,
  machine,
  since: "2026-12-07T12:45:00.000Z",
  latestAt: "2026-12-07T16:47:00.000Z",
  shortage: { kind: "pressure", totalBytes: 24 * 1024 ** 3, pressure: "warn" },
  holder: { name: "fseventsd", pid: 282, bytes: 9907 * 1024 ** 2 },
});

const select = (input: {
  threads?: ReadonlyArray<string>;
  manualSteps?: ManualStepsView | null;
  memoryStarvations?: ReadonlyArray<MemoryStarvationEntry>;
  usageHolds?: ReadonlyArray<OperatorUsageHold>;
  canRetryHold?: (hold: OperatorUsageHold) => boolean;
}) =>
  selectOperatorBlockers({
    threads: input.threads ?? [],
    manualSteps: input.manualSteps ?? null,
    memoryStarvations: input.memoryStarvations ?? [],
    usageHolds: input.usageHolds ?? [],
    canRetryHold: input.canRetryHold ?? (() => true),
  });

const batchKinds = (selection: ReturnType<typeof select>) =>
  selection.batches.map((batch) => batch.kind);

describe("selectOperatorBlockers", () => {
  it("pins the kinds that may join the group", () => {
    expect(OPERATOR_BLOCKER_KINDS).toEqual([
      "provider-sign-in",
      "mcp-sign-in",
      "memory-starved",
      "usage-hold",
      "manual-step",
    ]);
  });

  it("takes only blocking detected states: an expired login and an MCP sign-in", () => {
    const everyDetectedKind = (
      [
        "signed-out",
        "login-expiring",
        "login-expired",
        "mcp-needs-auth",
        "connected-app-cap",
      ] as const
    ).map((kind) =>
      detected(kind, `acct-${kind}`, kind === "mcp-needs-auth" ? "linear" : undefined),
    );
    const selection = select({ manualSteps: listed({ detected: everyDetectedKind }) });
    expect(selection.blockers.map((blocker) => blocker.kind)).toEqual([
      "provider-sign-in",
      "mcp-sign-in",
    ]);
    expect(
      selection.blockers.map((blocker) =>
        blocker.kind === "provider-sign-in" || blocker.kind === "mcp-sign-in"
          ? blocker.entry.step.kind
          : null,
      ),
    ).toEqual(["login-expired", "mcp-needs-auth"]);
  });

  it("never adds a kind outside the pinned list", () => {
    const selection = select({
      manualSteps: listed({
        detected: [detected("login-expired", "a"), detected("mcp-needs-auth", "b", "linear")],
        steps: [manualStep("s1")],
      }),
      memoryStarvations: [starved("Mac")],
      usageHolds: [hold("codex")],
    });
    const kinds: ReadonlyArray<string> = OPERATOR_BLOCKER_KINDS;
    expect(selection.blockers.every((blocker) => kinds.includes(blocker.kind))).toBe(true);
    expect(new Set(selection.blockers.map((blocker) => blocker.kind))).toEqual(
      new Set(OPERATOR_BLOCKER_KINDS),
    );
  });

  it("ranks sign-ins, MCP, memory-starved machines, holds, then manual steps, money first", () => {
    const selection = select({
      manualSteps: listed({
        detected: [detected("mcp-needs-auth", "b", "linear"), detected("login-expired", "a")],
        steps: [
          manualStep("hands", { updatedAt: "2026-12-06T12:00:00.000Z" }),
          manualStep("money", { kind: "needs-you", updatedAt: "2026-12-06T08:00:00.000Z" }),
        ],
      }),
      memoryStarvations: [starved("VPS"), starved("Mac")],
      usageHolds: [hold("codex")],
    });
    expect(selection.blockers.map((blocker) => blocker.kind)).toEqual([
      "provider-sign-in",
      "mcp-sign-in",
      "memory-starved",
      "memory-starved",
      "usage-hold",
      "manual-step",
      "manual-step",
    ]);
    expect(selection.blockers.map((blocker) => blocker.key).slice(2)).toEqual([
      "memory-starved:environment-Mac",
      "memory-starved:environment-VPS",
      "usage-hold:environment-mac:codex",
      "manual-step:money",
      "manual-step:hands",
    ]);
  });

  it("lists a class of steps once", () => {
    const steps = [
      manualStep("c1", { classKey: "host-admin" }),
      manualStep("c2", { classKey: "host-admin" }),
    ];
    const selection = select({
      manualSteps: listed({
        classes: [
          {
            classKey: "host-admin",
            kind: "hands-on",
            steps,
            machines: ["Mac"],
          },
        ],
      }),
    });
    expect(selection.blockers).toHaveLength(1);
    expect(selection.blockers[0]).toMatchObject({ kind: "manual-step", label: "Host admin" });
  });

  it("ranks approval threads above every system blocker", () => {
    const selection = select({
      threads: ["approval-1", "approval-2"],
      manualSteps: listed({
        detected: [detected("login-expired", "a")],
        steps: [manualStep("money", { kind: "needs-you" })],
      }),
      usageHolds: [hold("codex")],
    });
    expect(selection.entries.map((entry) => entry.type)).toEqual([
      "thread",
      "thread",
      "blocker",
      "blocker",
      "blocker",
    ]);
    expect(selection.entries.slice(0, 2)).toEqual([
      { type: "thread", thread: "approval-1" },
      { type: "thread", thread: "approval-2" },
    ]);
  });

  it("collapses more than three blockers into three rows and a count", () => {
    const four = select({
      manualSteps: listed({ steps: ["a", "b", "c", "d"].map((id) => manualStep(id)) }),
    });
    expect(four.blockers).toHaveLength(4);
    expect(four.visible).toHaveLength(MAX_VISIBLE_OPERATOR_BLOCKERS);
    expect(four.hidden).toBe(1);
    const three = select({
      manualSteps: listed({ steps: ["a", "b", "c"].map((id) => manualStep(id)) }),
    });
    expect(three.visible).toHaveLength(3);
    expect(three.hidden).toBe(0);
  });

  it("offers a batch for a resolvable kind with two or more blockers, not for manual steps", () => {
    const selection = select({
      manualSteps: listed({
        detected: [detected("login-expired", "a"), detected("login-expired", "b")],
        steps: [manualStep("s1"), manualStep("s2")],
      }),
      usageHolds: [hold("codex"), hold("claude")],
    });
    expect(batchKinds(selection)).toEqual(["provider-sign-in", "usage-hold"]);
    expect(batchKinds(select({ usageHolds: [hold("codex")] }))).toEqual([]);
  });

  it("keeps API-credit checks out of every batch, since a check can issue a billable request", () => {
    const onlyCredit = select({
      usageHolds: [hold("a", { apiCredit: true }), hold("b", { apiCredit: true })],
    });
    expect(batchKinds(onlyCredit)).toEqual([]);
    expect(onlyCredit.blockers).toHaveLength(2);
    const mixed = select({
      usageHolds: [hold("a", { apiCredit: true }), hold("b"), hold("c")],
    });
    expect(mixed.batches).toHaveLength(1);
    expect(mixed.batches[0]?.members.map((member) => member.key)).toEqual([
      `usage-hold:${environmentId}:b`,
      `usage-hold:${environmentId}:c`,
    ]);
    const oneHoldPlusCredit = select({ usageHolds: [hold("a", { apiCredit: true }), hold("b")] });
    expect(batchKinds(oneHoldPlusCredit)).toEqual([]);
  });

  it("counts only holds the user may retry on their machine", () => {
    const other = "environment-vps" as EnvironmentId;
    const holds = [hold("a"), hold("b"), hold("c", { environmentId: other })];
    const canRetryHold = (candidate: OperatorUsageHold) => candidate.environmentId !== other;
    const refused = select({ usageHolds: holds, canRetryHold });
    expect(refused.batches).toHaveLength(1);
    expect(refused.batches[0]?.members).toHaveLength(2);
    expect(refused.blockers).toHaveLength(3);
    expect(
      batchKinds(
        select({ usageHolds: [hold("a"), hold("c", { environmentId: other })], canRetryHold }),
      ),
    ).toEqual([]);
  });

  it("is empty while ThreadPage is not listed and nothing is held", () => {
    for (const manualSteps of [
      null,
      { status: "loading" } as const,
      { status: "not-connected" } as const,
    ]) {
      expect(select({ manualSteps }).blockers).toEqual([]);
    }
  });
});
