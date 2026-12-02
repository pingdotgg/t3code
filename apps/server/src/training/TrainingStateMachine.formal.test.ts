import { describe, expect, it } from "@effect/vitest";
import type { TrainingJobStatus } from "@t3tools/contracts";
import {
  assertFormalInvariants,
  assertMutantViolatesInvariant,
  type StateSpaceSpec,
} from "@t3tools/shared/testing/propertyCheck";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { runMigrations } from "../persistence/Migrations.ts";
import { runMncodeMigrations } from "../persistence/MncodeMigrations.ts";
import {
  canTransitionTrainingJobStatus,
  canUpdateTrainingJob,
  isTerminalTrainingJobStatus,
} from "./TrainingJobStateMachine.ts";
import * as TrainingStore from "./TrainingStore.ts";
import { sampleDataset, sampleJob } from "./TrainingStore.testFixtures.ts";

interface ModelJob {
  readonly id: number;
  readonly status: TrainingJobStatus;
  readonly holdsGpuLease: boolean;
  readonly hasArtifact: boolean;
  readonly cancelRequested: boolean;
  readonly telemetryMutatedAfterTerminal: boolean;
  readonly overwrittenFromTerminal: boolean;
}

interface ModelState {
  readonly jobs: ReadonlyArray<ModelJob>;
}

interface FaultInjection {
  readonly allowDualGpuLease?: boolean;
  readonly allowTerminalOverwrite?: boolean;
  readonly allowOrphanArtifactOnCancel?: boolean;
  readonly allowTelemetryAfterTerminal?: boolean;
}

const makeSpec = (): StateSpaceSpec<ModelState, FaultInjection> => ({
  initial: {
    jobs: [
      {
        id: 1,
        status: "queued",
        holdsGpuLease: false,
        hasArtifact: false,
        cancelRequested: false,
        telemetryMutatedAfterTerminal: false,
        overwrittenFromTerminal: false,
      },
      {
        id: 2,
        status: "queued",
        holdsGpuLease: false,
        hasArtifact: false,
        cancelRequested: false,
        telemetryMutatedAfterTerminal: false,
        overwrittenFromTerminal: false,
      },
    ],
  },
  serialize: (state) =>
    JSON.stringify(
      state.jobs.map((job) => [
        job.id,
        job.status,
        job.holdsGpuLease,
        job.hasArtifact,
        job.cancelRequested,
        job.telemetryMutatedAfterTerminal,
        job.overwrittenFromTerminal,
      ]),
    ),
  checkInvariants: (state) => {
    const leaseHolders = state.jobs.filter((job) => job.holdsGpuLease);
    if (leaseHolders.length > 1) return "gpu-lease-mutual-exclusion";
    for (const job of state.jobs) {
      if (job.overwrittenFromTerminal) return "terminal-absorbing";
      if (job.telemetryMutatedAfterTerminal) return "no-telemetry-on-terminal";
      if (isTerminalTrainingJobStatus(job.status) && job.holdsGpuLease) {
        return "lease-released-on-terminal";
      }
      if (job.status === "cancelled" && job.hasArtifact) {
        return "no-artifact-for-cancelled-job";
      }
    }
    return undefined;
  },
  transitions: (state, faults) => {
    const edges: Array<{ label: string; next: ModelState }> = [];
    const gpuBusy = state.jobs.some((job) => job.holdsGpuLease);
    const replace = (id: number, patch: Partial<ModelJob>): ModelState => ({
      jobs: state.jobs.map((job) => (job.id === id ? { ...job, ...patch } : job)),
    });

    for (const job of state.jobs) {
      if (job.status === "queued" && (!gpuBusy || faults.allowDualGpuLease)) {
        edges.push({
          label: `j${job.id}:drain`,
          next: replace(job.id, { status: "draining_inference", holdsGpuLease: true }),
        });
      }
      if (job.status === "draining_inference") {
        edges.push({
          label: `j${job.id}:prepare`,
          next: replace(job.id, { status: "preparing_dataset" }),
        });
      }
      if (job.status === "preparing_dataset") {
        edges.push({
          label: `j${job.id}:train`,
          next: replace(job.id, { status: "training" }),
        });
      }
      if (job.status === "training") {
        edges.push({
          label: `j${job.id}:fuse`,
          next: replace(job.id, { status: "fusing" }),
        });
        edges.push({
          label: `j${job.id}:complete`,
          next: replace(job.id, {
            status: "completed",
            holdsGpuLease: false,
            hasArtifact: true,
          }),
        });
      }
      if (job.status === "fusing") {
        const shouldPersistArtifact =
          !job.cancelRequested || faults.allowOrphanArtifactOnCancel === true;
        edges.push({
          label: `j${job.id}:finish-fuse`,
          next: replace(job.id, {
            status: job.cancelRequested ? "cancelled" : "completed",
            holdsGpuLease: false,
            hasArtifact: shouldPersistArtifact,
          }),
        });
      }
      if (!isTerminalTrainingJobStatus(job.status)) {
        edges.push({
          label: `j${job.id}:cancel`,
          next: replace(job.id, {
            status: "cancelled",
            cancelRequested: true,
            holdsGpuLease: false,
          }),
        });
        edges.push({
          label: `j${job.id}:fail`,
          next: replace(job.id, {
            status: "failed",
            holdsGpuLease: false,
          }),
        });
      } else {
        if (faults.allowTerminalOverwrite) {
          edges.push({
            label: `j${job.id}:late-overwrite`,
            next: replace(job.id, {
              status: "completed",
              overwrittenFromTerminal: true,
            }),
          });
        }
        if (faults.allowTelemetryAfterTerminal) {
          edges.push({
            label: `j${job.id}:late-metric`,
            next: replace(job.id, { telemetryMutatedAfterTerminal: true }),
          });
        }
      }
    }
    return edges;
  },
});

const makeStoreLayer = () =>
  TrainingStore.layer.pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));

describe("TrainingStateMachine formal verification", () => {
  it("exhaustive BFS model proves GPU exclusivity, terminal absorption, and artifact safety", () => {
    const result = assertFormalInvariants(makeSpec());
    expect(result.exploredStates).toBeGreaterThan(20);
  });

  it("fault mutants violate each expected invariant", () => {
    const spec = makeSpec();
    assertMutantViolatesInvariant(spec, { allowDualGpuLease: true }, "gpu-lease-mutual-exclusion");
    assertMutantViolatesInvariant(spec, { allowTerminalOverwrite: true }, "terminal-absorbing");
    assertMutantViolatesInvariant(
      spec,
      { allowTelemetryAfterTerminal: true },
      "no-telemetry-on-terminal",
    );
  });

  it("transition matrix treats completed/failed/cancelled as strictly absorbing", () => {
    const all: ReadonlyArray<TrainingJobStatus> = [
      "queued",
      "draining_inference",
      "preparing_dataset",
      "training",
      "fusing",
      "completed",
      "failed",
      "cancelled",
    ];
    for (const terminal of ["completed", "failed", "cancelled"] as const) {
      expect(isTerminalTrainingJobStatus(terminal)).toBe(true);
      expect(canUpdateTrainingJob(terminal, undefined)).toBe(false);
      for (const next of all) {
        expect(canTransitionTrainingJobStatus(terminal, next)).toBe(false);
        expect(canUpdateTrainingJob(terminal, next)).toBe(false);
      }
    }
    expect(canTransitionTrainingJobStatus("training", "queued")).toBe(false);
    expect(canTransitionTrainingJobStatus("queued", "training")).toBe(false);
    expect(canTransitionTrainingJobStatus("queued", "draining_inference")).toBe(true);
  });

  it.effect("TrainingStore.updateJob enforces CAS and refuses terminal overwrites", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      yield* runMncodeMigrations();
      const store = yield* TrainingStore.TrainingStore;
      const dataset = sampleDataset("ds-formal-1");
      yield* store.insertDataset(dataset);
      const job = sampleJob("job-formal-1", dataset.id, "queued");
      yield* store.insertJob(job);

      const cancelled = yield* store.updateJob(job.id, {
        status: "cancelled",
        statusMessage: "Cancelled by user.",
        errorCategory: "cancelled",
        completedAt: "2026-11-28T00:01:00.000Z",
      });
      expect(cancelled?.status).toBe("cancelled");

      // Late completion/fusing/metric writes must not overwrite the cancelled state.
      const afterComplete = yield* store.updateJob(job.id, {
        status: "completed",
        statusMessage: "Fine-tuning completed.",
      });
      expect(afterComplete?.status).toBe("cancelled");
      expect(afterComplete?.statusMessage).toBe("Cancelled by user.");

      const afterMetric = yield* store.updateJob(job.id, {
        truncationWarningsCount: 99,
      });
      expect(afterMetric?.truncationWarningsCount).toBe(0);
    }).pipe(Effect.provide(makeStoreLayer())),
  );
});
