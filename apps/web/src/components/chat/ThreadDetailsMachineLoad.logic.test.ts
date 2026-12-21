import { describe, expect, it } from "vite-plus/test";

import { summarizeHostStorage } from "./ThreadDetailsMachineLoad.logic";

const GB = 1_000_000_000;

describe("summarizeHostStorage", () => {
  it("adds up separate disks", () => {
    const summary = summarizeHostStorage({
      disks: [
        { mount: "/", freeBytes: 60 * GB, totalBytes: 100 * GB, isT3Storage: true },
        { mount: "/data", freeBytes: 40 * GB, totalBytes: 200 * GB },
      ],
    });

    expect(summary?.disksOverlap).toBe(false);
    expect(summary?.totalAllBytes).toBe(300 * GB);
    expect(summary?.freeAllBytes).toBe(100 * GB);
  });

  it("does not add a WSL 2 virtual disk on top of the Windows drive that stores it", () => {
    const summary = summarizeHostStorage({
      disks: [
        {
          mount: "/",
          freeBytes: 946 * GB,
          totalBytes: 1007 * GB,
          isT3Storage: true,
          virtualDisk: true,
        },
        { mount: "/mnt/c", freeBytes: 83 * GB, totalBytes: 127 * GB },
      ],
    });

    expect(summary?.disksOverlap).toBe(true);
    expect(summary?.disks).toHaveLength(2);
    expect(summary?.totalAllBytes).toBe(127 * GB);
    expect(summary?.freeAllBytes).toBe(83 * GB);
  });
});
