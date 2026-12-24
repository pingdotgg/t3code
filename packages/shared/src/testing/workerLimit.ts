import * as NodeOS from "node:os";

// Vitest starts a worker per core. On a 32-core host that costs 2.5x the memory of 8 workers and
// more CPU, and agents often test in several worktrees at once. CI's 8 vCPUs stay on the default.
// VITEST_MAX_WORKERS still overrides this.
export const testWorkerLimit = (cores = NodeOS.availableParallelism()) =>
  cores > 9 ? { maxWorkers: 8 } : {};
