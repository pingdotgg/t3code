import * as NodeOS from "node:os";

// Vitest starts a worker per core; on 32 cores that uses ~2.5x the RAM of 8 workers and more CPU,
// and agents often test in several worktrees at once. Starting at 16 cores never raises watch mode
// (already 8 workers there), and 8-vCPU CI is unaffected. VITEST_MAX_WORKERS overrides this for
// direct `vp test` runs, not cached `vp run test` tasks (which do not receive that variable).
export const testWorkerLimit = (cores = NodeOS.availableParallelism()) =>
  cores >= 16 ? { maxWorkers: 8 } : {};
