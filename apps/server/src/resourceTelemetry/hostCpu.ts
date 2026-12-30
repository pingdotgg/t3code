import * as NodeOS from "node:os";

const cpuCount = NodeOS.cpus().length || NodeOS.availableParallelism();

// ps and process CPU-time deltas count one fully occupied logical processor as 100%.
export function hostCpuPercent(processPercent: number, logicalCpus = cpuCount) {
  return Math.min(100, Math.max(0, processPercent / Math.max(1, logicalCpus)));
}

// Older akcode-progress reporters sometimes send a per-core sum instead of a host share.
export function reportedCpuPercent(value: number) {
  return value > 100 ? hostCpuPercent(value) : Math.max(0, value);
}
