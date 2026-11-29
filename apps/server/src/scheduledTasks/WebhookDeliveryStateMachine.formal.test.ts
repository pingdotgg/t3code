import { describe, expect, it } from "@effect/vitest";
import {
  assertFormalInvariants,
  assertMutantViolatesInvariant,
  type StateSpaceSpec,
} from "@t3tools/shared/testing/propertyCheck";

import {
  canTransitionWebhookDeliveryState,
  isTerminalWebhookDeliveryState,
  recoverWebhookDeliveryStateOnStartup,
  type WebhookDeliveryState,
} from "./WebhookDeliveryStateMachine.ts";

interface ModelDelivery {
  readonly state: WebhookDeliveryState;
  readonly runsStarted: number;
  readonly terminalOverwritten: boolean;
  readonly strandedAfterCrash: boolean;
}

interface ModelState {
  readonly delivery: ModelDelivery;
  readonly crashed: boolean;
}

interface FaultInjection {
  readonly skipDispatchingRecoveryOnCrash?: boolean;
  readonly allowDuplicateRun?: boolean;
  readonly allowTerminalResurrection?: boolean;
}

const makeSpec = (): StateSpaceSpec<ModelState, FaultInjection> => ({
  initial: {
    delivery: {
      state: "pending",
      runsStarted: 0,
      terminalOverwritten: false,
      strandedAfterCrash: false,
    },
    crashed: false,
  },
  serialize: (s) =>
    JSON.stringify([
      s.crashed,
      s.delivery.state,
      s.delivery.runsStarted,
      s.delivery.terminalOverwritten,
      s.delivery.strandedAfterCrash,
    ]),
  checkInvariants: (s) => {
    if (s.delivery.terminalOverwritten) return "terminal-absorbing";
    if (s.delivery.runsStarted > 1) return "at-most-once-execution";
    if (s.delivery.strandedAfterCrash) return "no-stranded-dispatching-after-crash";
    return undefined;
  },
  transitions: (s, faults) => {
    const d = s.delivery;
    const edges: Array<{ label: string; next: ModelState }> = [];

    if (s.crashed) {
      const recovered = faults.skipDispatchingRecoveryOnCrash
        ? d.state
        : recoverWebhookDeliveryStateOnStartup(d.state);
      const stranded = faults.skipDispatchingRecoveryOnCrash === true && d.state === "dispatching";
      edges.push({
        label: "startup-recover",
        next: {
          crashed: false,
          delivery: {
            ...d,
            state: recovered,
            strandedAfterCrash: d.strandedAfterCrash || stranded,
          },
        },
      });
      return edges;
    }

    if (d.state === "pending") {
      edges.push({
        label: "claim-dispatch",
        next: { ...s, delivery: { ...d, state: "dispatching" } },
      });
    }
    if (d.state === "dispatching") {
      edges.push({
        label: "crash-during-dispatch",
        next: { ...s, crashed: true },
      });
      if (d.runsStarted === 0 || faults.allowDuplicateRun) {
        edges.push({
          label: "start-run",
          next: {
            ...s,
            delivery: { ...d, state: "running", runsStarted: d.runsStarted + 1 },
          },
        });
      }
      edges.push({
        label: "prepare-failed",
        next: { ...s, delivery: { ...d, state: "failed" } },
      });
    }
    if (d.state === "running") {
      edges.push({
        label: "complete",
        next: { ...s, delivery: { ...d, state: "completed" } },
      });
      edges.push({
        label: "fail",
        next: { ...s, delivery: { ...d, state: "failed" } },
      });
      if (faults.allowDuplicateRun) {
        edges.push({
          label: "duplicate-run",
          next: {
            ...s,
            delivery: { ...d, runsStarted: d.runsStarted + 1 },
          },
        });
      }
    }
    if (isTerminalWebhookDeliveryState(d.state) && faults.allowTerminalResurrection) {
      edges.push({
        label: "resurrect",
        next: {
          ...s,
          delivery: { ...d, state: "running", terminalOverwritten: true },
        },
      });
    }
    return edges;
  },
});

describe("WebhookDeliveryStateMachine formal verification", () => {
  it("BFS explorer proves at-most-once execution, crash recovery, and terminal absorption", () => {
    const result = assertFormalInvariants(makeSpec());
    expect(result.exploredStates).toBeGreaterThan(5);
  });

  it("fault mutants violate each invariant", () => {
    const spec = makeSpec();
    assertMutantViolatesInvariant(
      spec,
      { skipDispatchingRecoveryOnCrash: true },
      "no-stranded-dispatching-after-crash",
    );
    assertMutantViolatesInvariant(spec, { allowDuplicateRun: true }, "at-most-once-execution");
    assertMutantViolatesInvariant(spec, { allowTerminalResurrection: true }, "terminal-absorbing");
  });

  it("transition matrix matches allowed transitions exactly", () => {
    const states: ReadonlyArray<WebhookDeliveryState> = [
      "pending",
      "dispatching",
      "running",
      "completed",
      "failed",
    ];
    for (const terminal of ["completed", "failed"] as const) {
      for (const next of states) {
        expect(canTransitionWebhookDeliveryState(terminal, next)).toBe(false);
      }
    }
    expect(canTransitionWebhookDeliveryState("pending", "dispatching")).toBe(true);
    expect(canTransitionWebhookDeliveryState("dispatching", "pending")).toBe(true);
    expect(canTransitionWebhookDeliveryState("dispatching", "running")).toBe(true);
    expect(canTransitionWebhookDeliveryState("running", "completed")).toBe(true);
    expect(canTransitionWebhookDeliveryState("pending", "completed")).toBe(false);
  });
});
