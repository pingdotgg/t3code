import type { ServerConfig } from "@t3tools/contracts";

type DetectionCapability = Pick<ServerConfig, "mtalkUsageDetection"> | null | undefined;

export function supportsUsageDetection(config: DetectionCapability): boolean {
  return config?.mtalkUsageDetection === true;
}

export function readUsageDetection<A>(
  config: DetectionCapability,
  request: () => Promise<A>,
): Promise<A | null> {
  return supportsUsageDetection(config) ? request() : Promise.resolve(null);
}
