import {
  UsageHubDetectionError,
  UsageLimitSourceId,
  type UsageHubDetection,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { expect, it, vi } from "vite-plus/test";
import {
  mergeUsageDetection,
  usageDetectionView,
  usageOwnershipNotices,
  usagePortFeedback,
  usageCommandError,
  readUsageDetection,
} from "./detection.ts";

it("never calls the new detection RPC on an older server, so manual sources remain available", async () => {
  const request = vi.fn(async () => ({ hubs: [] }));
  expect(await readUsageDetection({}, request)).toBeNull();
  expect(await readUsageDetection(undefined, request)).toBeNull();
  expect(request).not.toHaveBeenCalled();
  expect(await readUsageDetection({ mtalkUsageDetection: true }, request)).toEqual({ hubs: [] });
  expect(request).toHaveBeenCalledOnce();
});

const hub = { port: 8317, url: "http://127.0.0.1:8317", label: "Codex hub", added: false };
const found: UsageHubDetection = { hubs: [hub], ownAgyAvailable: true };
it("keeps configured hubs in one place and only shows the empty notice when no hubs are known", () => {
  const sources = {
    [UsageLimitSourceId.make("hub")]: {
      kind: "cliproxy" as const,
      url: "http://localhost:8317/management.html",
      managementKey: "",
      enabled: true,
    },
  };
  expect(usageDetectionView(found, sources)).toEqual({ hubs: [], empty: false });
  expect(usageDetectionView({ ...found, hubs: [] }, sources)).toEqual({ hubs: [], empty: false });
  expect(usageDetectionView({ ...found, hubs: [] }, {})).toEqual({ hubs: [], empty: true });
  expect(usageDetectionView(null, {})).toEqual({ hubs: [], empty: false });
  expect(usageDetectionView(found, {}).hubs).toEqual([hub]);
  const added = { ...found, hubs: [{ ...hub, added: true }] };
  // Removing a configured hub exposes its detected row again, even if the last response marked it added.
  expect(usageDetectionView(added, {}).hubs).toEqual(added.hubs);
  expect(
    mergeUsageDetection(found, { ...found, hubs: [{ ...hub, port: 8318 }] }, 8318).hubs,
  ).toHaveLength(2);
  expect(usagePortFeedback(added)).toBe("That hub is already added");
  expect(usagePortFeedback(found)).toBeNull();
  expect(usagePortFeedback({ ...found, hubs: [] })).toContain("No hub");
  const unverified = { ...found, hubs: [], scannedPorts: [8317], ownershipUnverifiedPorts: [8317] };
  expect(usageDetectionView(unverified, {})).toEqual({ hubs: [], empty: false });
  expect(usagePortFeedback(unverified)).toBe(
    "Could not verify who owns the listener on port 8317.",
  );
  const looked = { ...found, hubs: [{ ...hub, port: 9000 }] };
  expect(mergeUsageDetection(looked, unverified).hubs).toEqual(looked.hubs);
  const recovered = mergeUsageDetection(unverified, { ...found, scannedPorts: [8317] });
  expect(recovered.ownershipUnverifiedPorts).toEqual([]);
  expect(recovered.hubs).toEqual(found.hubs);
});
it("exposes server failures inline while ignoring interrupted commands", () => {
  expect(
    usageCommandError(AsyncResult.failure(Cause.fail(new Error("Specific server reason")))),
  ).toBe("Specific server reason");
  expect(usageCommandError(AsyncResult.failure(Cause.die("Specific server defect")))).toBe(
    "Specific server defect",
  );
  expect(
    usageCommandError(
      AsyncResult.failure(
        Cause.fail(
          new UsageHubDetectionError({
            reason: "ownership-unverified",
            port: 8317,
            message: "server fallback",
          }),
        ),
      ),
    ),
  ).toBe("Could not verify who owns the listener on port 8317.");
  expect(usageCommandError(AsyncResult.success(found))).toBeNull();
  expect(usageCommandError(AsyncResult.failure(Cause.interrupt(1)))).toBeNull();
});

it("keeps ownership notices keyed by port when Look succeeds or fails to find a different hub", () => {
  const previous = { ...found, hubs: [], ownershipUnverifiedPorts: [8317, 8318] };
  for (const hubs of [[{ ...hub, port: 9000 }], []]) {
    const next = mergeUsageDetection(
      previous,
      { ...found, hubs, scannedPorts: [9000], ownershipUnverifiedPorts: [] },
      9000,
    );
    expect(usageOwnershipNotices(next).map((notice) => notice.port)).toEqual([8317, 8318]);
  }
  const recovered = mergeUsageDetection(
    previous,
    { ...found, scannedPorts: [8317], ownershipUnverifiedPorts: [] },
    8317,
  );
  expect(usageOwnershipNotices(recovered).map((notice) => notice.port)).toEqual([8318]);
});
