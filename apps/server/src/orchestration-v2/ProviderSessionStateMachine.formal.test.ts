import { describe, expect, it } from "@effect/vitest";
import {
  assertFormalInvariants,
  assertMutantViolatesInvariant,
  type StateSpaceSpec,
} from "@t3tools/shared/testing/propertyCheck";

import {
  canReleaseForIdleGeneration,
  canStartIdleCountdown,
  canTransitionProviderSessionPhase,
  shouldRevokeMcpCredential,
  type ProviderSessionLifecyclePhase,
} from "./ProviderSessionStateMachine.ts";

interface SessionModelState {
  readonly phase: ProviderSessionLifecyclePhase;
  readonly busyTurns: number;
  readonly idleGeneration: number;
  readonly scheduledTimerGen: number | null;
  readonly credReservedElsewhere: boolean;
  readonly revokedInUseCredential: boolean;
  readonly releasedWhileBusy: boolean;
  readonly releasedOnStaleGen: boolean;
}

interface SessionFaults {
  readonly ignoreBusyOnIdleRelease?: boolean;
  readonly ignoreStaleIdleGeneration?: boolean;
  readonly revokeReservedCredential?: boolean;
}

const makeSessionSpec = (): StateSpaceSpec<SessionModelState, SessionFaults> => ({
  initial: {
    phase: "opening",
    busyTurns: 0,
    idleGeneration: 0,
    scheduledTimerGen: null,
    credReservedElsewhere: false,
    revokedInUseCredential: false,
    releasedWhileBusy: false,
    releasedOnStaleGen: false,
  },
  serialize: (s) =>
    JSON.stringify([
      s.phase,
      s.busyTurns,
      s.idleGeneration,
      s.scheduledTimerGen,
      s.credReservedElsewhere,
      s.revokedInUseCredential,
      s.releasedWhileBusy,
      s.releasedOnStaleGen,
    ]),
  checkInvariants: (s) => {
    if (s.releasedWhileBusy) return "no-idle-release-while-busy";
    if (s.releasedOnStaleGen) return "no-stale-generation-release";
    if (s.revokedInUseCredential) return "no-revoke-shared-credential";
    if (s.phase === "idle_countdown" && s.busyTurns > 0) return "idle-countdown-requires-zero-busy";
    return undefined;
  },
  transitions: (s, faults) => {
    const edges: Array<{ label: string; next: SessionModelState }> = [];
    if (s.phase === "opening") {
      edges.push({ label: "opened", next: { ...s, phase: "active" } });
      return edges;
    }
    if (s.phase === "releasing") {
      const revokedWrongly =
        faults.revokeReservedCredential === true &&
        s.credReservedElsewhere &&
        !shouldRevokeMcpCredential({
          reserved: s.credReservedElsewhere,
          heldByOtherSession: false,
        });
      edges.push({
        label: "closed",
        next: {
          ...s,
          phase: "closed",
          scheduledTimerGen: null,
          revokedInUseCredential: s.revokedInUseCredential || revokedWrongly,
        },
      });
      return edges;
    }
    if (s.phase === "closed") return edges;

    if (s.busyTurns < 2) {
      edges.push({
        label: "turn-start",
        next: {
          ...s,
          phase: "active",
          busyTurns: s.busyTurns + 1,
          idleGeneration: s.idleGeneration + 1,
        },
      });
    }
    if (s.busyTurns > 0) {
      const nextBusy = s.busyTurns - 1;
      const nextGen = s.idleGeneration + 1;
      edges.push({
        label: "turn-end",
        next: {
          ...s,
          busyTurns: nextBusy,
          idleGeneration: nextGen,
          phase: nextBusy === 0 ? "idle_countdown" : "active",
          scheduledTimerGen:
            nextBusy === 0 ? (s.scheduledTimerGen ?? nextGen) : s.scheduledTimerGen,
        },
      });
    }
    if (s.phase === "active" && s.busyTurns === 0 && s.scheduledTimerGen === null) {
      const nextGen = s.idleGeneration + 1;
      edges.push({
        label: "schedule-idle",
        next: {
          ...s,
          phase: "idle_countdown",
          idleGeneration: nextGen,
          scheduledTimerGen: nextGen,
        },
      });
    }
    if (s.scheduledTimerGen !== null) {
      const fakeEntry = {
        busyTurns: new Set(Array.from({ length: s.busyTurns }, (_, i) => `t${i}`)),
        idleGeneration: s.idleGeneration,
      };
      const legallyAllowed = canReleaseForIdleGeneration(fakeEntry, s.scheduledTimerGen);
      const stale = s.idleGeneration !== s.scheduledTimerGen;
      const busy = s.busyTurns > 0;
      const allow =
        legallyAllowed ||
        (busy && faults.ignoreBusyOnIdleRelease === true) ||
        (!busy && stale && faults.ignoreStaleIdleGeneration === true);
      if (allow) {
        edges.push({
          label: "idle-timer-fires",
          next: {
            ...s,
            phase: "releasing",
            releasedWhileBusy: s.releasedWhileBusy || busy,
            releasedOnStaleGen: s.releasedOnStaleGen || stale,
          },
        });
      }
    }
    edges.push({
      label: "toggle-cred-shared",
      next: { ...s, credReservedElsewhere: !s.credReservedElsewhere },
    });
    return edges;
  },
});

describe("ProviderSessionStateMachine formal verification", () => {
  it("BFS explorer proves idle-release safety, generation fencing, and credential scoping", () => {
    const result = assertFormalInvariants(makeSessionSpec());
    expect(result.exploredStates).toBeGreaterThan(15);
  });

  it("fault mutants violate each session invariant", () => {
    const spec = makeSessionSpec();
    assertMutantViolatesInvariant(
      spec,
      { ignoreBusyOnIdleRelease: true },
      "no-idle-release-while-busy",
    );
    assertMutantViolatesInvariant(
      spec,
      { ignoreStaleIdleGeneration: true },
      "no-stale-generation-release",
    );
    assertMutantViolatesInvariant(
      spec,
      { revokeReservedCredential: true },
      "no-revoke-shared-credential",
    );
  });

  it("phase transition matrix and helpers hold", () => {
    expect(canTransitionProviderSessionPhase("opening", "active")).toBe(true);
    expect(canTransitionProviderSessionPhase("closed", "active")).toBe(false);
    expect(canStartIdleCountdown({ busyTurns: new Set() })).toBe(true);
    expect(canStartIdleCountdown({ busyTurns: new Set(["t1"]) })).toBe(false);
  });
});
