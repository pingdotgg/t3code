import type { UsageHubDetection, UsageLimitSourceConfig, ServerConfig } from "@t3tools/contracts";

import { normalizedUsageHubUrl } from "@t3tools/shared/mtalk/usage/sources";
import { errorDisplayMessage } from "../../errors/index.ts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "../../state/runtime.ts";
import { msg, mFallback, type M } from "gt-i18n";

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

export function usageDetectionView(
  found: UsageHubDetection | null,
  sources: Readonly<Record<string, UsageLimitSourceConfig>>,
) {
  const configured = Object.values(sources).filter((source) => source.kind === "cliproxy");
  const hubs = (found?.hubs ?? []).filter(
    (hub) =>
      !configured.some(
        (source) => normalizedUsageHubUrl(source.url) === normalizedUsageHubUrl(hub.url),
      ),
  );
  return {
    hubs,
    empty:
      found !== null &&
      found.hubs.length === 0 &&
      configured.length === 0 &&
      !found.ownershipUnverifiedPorts?.length,
  };
}

export function usageOwnershipNotices(found: UsageHubDetection | null, resolve: M = mFallback) {
  return (found?.ownershipUnverifiedPorts ?? []).map((port) => ({
    port,
    message: resolve(msg`Could not verify who owns the listener on port ${{ port }}.`),
  }));
}

export function usagePortFeedback(found: UsageHubDetection, resolve: M = mFallback): string | null {
  const ownership = usageOwnershipNotices(found, resolve);
  if (ownership.length) return ownership.map((notice) => notice.message).join(" ");
  if (found.hubs.some((hub) => hub.added)) return resolve(msg("That hub is already added"));
  return found.hubs.length === 0
    ? resolve(msg("No hub with a standard management key was found on that port."))
    : null;
}

export function usageCommandError(
  result: AtomCommandResult<unknown, unknown>,
  resolve: M = mFallback,
): string | null {
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return null;
  const failure = squashAtomCommandFailure(result);
  if (
    failure &&
    typeof failure === "object" &&
    "reason" in failure &&
    failure.reason === "ownership-unverified" &&
    "port" in failure &&
    typeof failure.port === "number"
  ) {
    return resolve(msg`Could not verify who owns the listener on port ${{ port: failure.port }}.`);
  }
  return errorDisplayMessage(failure, resolve) ?? resolve(msg("An error occurred."));
}

export function mergeUsageDetection(
  previous: UsageHubDetection | null,
  next: UsageHubDetection,
  port?: number,
): UsageHubDetection {
  const replaced =
    port !== undefined ? [port] : (next.scannedPorts ?? next.hubs.map((hub) => hub.port));
  return {
    ...next,
    hubs: [...(previous?.hubs ?? []).filter((hub) => !replaced.includes(hub.port)), ...next.hubs],
    ownershipUnverifiedPorts: [
      ...(previous?.ownershipUnverifiedPorts ?? []).filter((p) => !replaced.includes(p)),
      ...(next.ownershipUnverifiedPorts ?? []),
    ],
  };
}
