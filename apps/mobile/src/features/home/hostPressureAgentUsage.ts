import type { HostPressureAgent } from "@t2code/contracts/resourceTelemetry";
import { formatBytes } from "@t2code/shared/formatBytes";
import { part, plural, type useGT } from "gt-react-native";

/** Memory or cores, whichever the server ranked agents by. */
export function hostPressureAgentUsage(
  gt: ReturnType<typeof useGT>,
  agent: HostPressureAgent,
  rankedBy: "memory" | "cpu",
): string {
  return rankedBy === "memory" || agent.cpuCores === null
    ? formatBytes(agent.memoryBytes)
    : gt`${plural(
        { count: agent.cpuCores },
        {
          one: part`${{ count: agent.cpuCores }} core`,
          other: part`${{ count: agent.cpuCores }} cores`,
        },
      )}`;
}
