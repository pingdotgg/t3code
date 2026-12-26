import { useAtomValue } from "@effect/atom-react";
import { CLI_RELEASE_CHECKSUMS_FILE, cliReleaseTag } from "@t3tools/shared/cliRelease";
import { CUE_UPDATE_REPOSITORY } from "@t3tools/shared/cueIdentity";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-react";
import { useEffect } from "react";

import { appAtomRegistry } from "../rpc/atomRegistry";

export type BootServiceReleaseStatus = "published" | "pending";

interface AvailabilityEntry {
  readonly status: BootServiceReleaseStatus;
  readonly attempts: number;
  readonly inFlight: boolean;
}

const POLL_INTERVAL_MS = 25_000;
const MAX_PENDING_ATTEMPTS = 24;

export const BOOT_SERVICE_RELEASE_BUILDING_NOTE = msg("Server build still publishing");

const availabilityAtom = Atom.make<Readonly<Record<string, AvailabilityEntry>>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("boot-service-release-availability"),
);

const pollTimers = new Map<string, ReturnType<typeof setTimeout>>();

function releaseTagMetadataUrl(version: string): string {
  return `https://api.github.com/repos/${CUE_UPDATE_REPOSITORY}/releases/tags/${encodeURIComponent(cliReleaseTag(version))}`;
}

export async function probeBootServiceReleasePublished(
  version: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<BootServiceReleaseStatus> {
  if (typeof fetchImpl !== "function") return "published";
  try {
    const response = await fetchImpl(releaseTagMetadataUrl(version), {
      headers: { Accept: "application/vnd.github+json" },
    });
    if (response.status === 404) return "pending";
    // Fail open on rate limits (403), server errors, or unexpected responses so updates never lock out.
    if (!response.ok) return "published";
    const body = (await response.json()) as {
      readonly draft?: unknown;
      readonly assets?: ReadonlyArray<{ readonly name?: unknown }>;
    };
    if (body.draft === true) return "pending";
    const hasChecksums =
      Array.isArray(body.assets) &&
      body.assets.some((asset) => asset?.name === CLI_RELEASE_CHECKSUMS_FILE);
    return hasChecksums ? "published" : "pending";
  } catch {
    return "published";
  }
}

function setEntry(version: string, entry: AvailabilityEntry): void {
  const current = appAtomRegistry.get(availabilityAtom);
  appAtomRegistry.set(availabilityAtom, { ...current, [version]: entry });
}

function scheduleRecheck(version: string, fetchImpl: typeof fetch): void {
  if (pollTimers.has(version)) return;
  const timer = setTimeout(() => {
    pollTimers.delete(version);
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      scheduleRecheck(version, fetchImpl);
      return;
    }
    void ensureBootServiceReleaseChecked(version, fetchImpl);
  }, POLL_INTERVAL_MS);
  pollTimers.set(version, timer);
}

export async function ensureBootServiceReleaseChecked(
  version: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<BootServiceReleaseStatus> {
  const trimmed = version.trim();
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(trimmed)) return "published";
  const existing = appAtomRegistry.get(availabilityAtom)[trimmed];
  if (existing?.status === "published" && existing.attempts > 0) return "published";
  if (existing?.inFlight) return existing.status;
  const attempts = (existing?.attempts ?? 0) + 1;
  setEntry(trimmed, {
    status: existing?.status ?? "published",
    attempts,
    inFlight: true,
  });
  const probed = await probeBootServiceReleasePublished(trimmed, fetchImpl);
  const resolved: BootServiceReleaseStatus =
    probed === "pending" && attempts >= MAX_PENDING_ATTEMPTS ? "published" : probed;
  setEntry(trimmed, { status: resolved, attempts, inFlight: false });
  if (resolved === "pending") {
    scheduleRecheck(trimmed, fetchImpl);
  }
  return resolved;
}

export function resetBootServiceReleaseAvailabilityForTest(): void {
  for (const timer of pollTimers.values()) clearTimeout(timer);
  pollTimers.clear();
  appAtomRegistry.set(availabilityAtom, {});
}

/**
 * Checks whether GitHub Releases already has `SHA256SUMS` for each pending `boot-service`
 * target version so remote VPS update buttons wait during the ~3 minute CI build window
 * instead of immediately failing with HTTP 404. Fails open on API/network errors.
 */
export function useBootServiceReleaseAvailability(
  versions: ReadonlyArray<string>,
): (version: string) => BootServiceReleaseStatus {
  const map = useAtomValue(availabilityAtom);
  const key = Array.from(new Set(versions.filter(Boolean)))
    .toSorted()
    .join("\n");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- probes GitHub Releases once per pending boot-service target version so remote updates do not 404 while CI builds
  useEffect(() => {
    if (!key) return;
    for (const version of key.split("\n")) {
      void ensureBootServiceReleaseChecked(version);
    }
  }, [key]);
  return (version: string) => map[version]?.status ?? "published";
}
