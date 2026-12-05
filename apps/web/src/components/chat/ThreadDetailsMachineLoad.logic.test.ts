import { describe, expect, it } from "vite-plus/test";

import { formatHostDiskName, summarizeHostStorage } from "./ThreadDetailsMachineLoad.logic";

const GiB = 1024 ** 3;

describe("formatHostDiskName", () => {
  it("formats Linux mounts, labeled macOS volumes, and Windows drives", () => {
    expect(formatHostDiskName({ mount: "/" })).toBe("/");
    expect(formatHostDiskName({ mount: "/work" })).toBe("/work");
    expect(formatHostDiskName({ mount: "/Volumes/Samsung T7", label: "Samsung T7" })).toBe(
      "Samsung T7",
    );
    expect(formatHostDiskName({ mount: "C:\\", label: "Windows" })).toBe("Windows (C:)");
    expect(formatHostDiskName({ mount: "d:\\" })).toBe("D:");
  });
});

describe("summarizeHostStorage", () => {
  it("returns null when primary disk metrics and local disks are both missing or empty", () => {
    expect(summarizeHostStorage({})).toBeNull();
    expect(summarizeHostStorage({ diskFreeBytes: null, diskTotalBytes: 100 * GiB })).toBeNull();
    expect(summarizeHostStorage({ diskFreeBytes: 0, diskTotalBytes: 0 })).toBeNull();
  });

  it("summarizes a single disk and clamps out-of-range free bytes", () => {
    const summary = summarizeHostStorage({
      diskFreeBytes: 213 * GiB,
      diskTotalBytes: 1024 * GiB,
      disks: [
        {
          mount: "/",
          freeBytes: 213 * GiB,
          totalBytes: 1024 * GiB,
          isT3Storage: true,
        },
      ],
    });

    expect(summary).not.toBeNull();
    expect(summary!.primary).toEqual({
      freeBytes: 213 * GiB,
      usedBytes: 811 * GiB,
      totalBytes: 1024 * GiB,
      usedPercent: 79,
    });
    expect(summary!.primarySource).toBe("t3");
    expect(summary!.disks).toHaveLength(1);
  });

  it("falls back to reported local disks when T3 path metrics are unavailable", () => {
    const summary = summarizeHostStorage({
      diskFreeBytes: null,
      diskTotalBytes: null,
      disks: [
        { mount: "/work", freeBytes: 750 * GiB, totalBytes: 1500 * GiB },
        { mount: "/", freeBytes: 20 * GiB, totalBytes: 100 * GiB },
      ],
    });

    expect(summary).not.toBeNull();
    expect(summary!.primarySource).toBe("disks");
    expect(summary!.primary).toEqual({
      freeBytes: 770 * GiB,
      usedBytes: 830 * GiB,
      totalBytes: 1600 * GiB,
      usedPercent: 52,
    });
  });

  it("aggregates all reported disks without dropping entries", () => {
    const disks = Array.from({ length: 8 }, (_, index) => ({
      mount: `/mnt/disk-${index}`,
      freeBytes: 100 * GiB,
      totalBytes: 500 * GiB,
      ...(index === 0 ? { isT3Storage: true } : {}),
    }));
    const summary = summarizeHostStorage({
      diskFreeBytes: 100 * GiB,
      diskTotalBytes: 500 * GiB,
      disks,
    });

    expect(summary!.totalAllBytes).toBe(8 * 500 * GiB);
    expect(summary!.freeAllBytes).toBe(8 * 100 * GiB);
    expect(summary!.usedAllBytes).toBe(8 * 400 * GiB);
    expect(summary!.allUsedPercent).toBe(80);
    expect(summary!.disks).toHaveLength(8);
  });
});
