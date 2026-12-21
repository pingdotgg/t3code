import type { HostDiskSnapshot } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { summarizeHostStorage } from "./ThreadDetailsMachineLoad.logic";

const GiB = 1024 ** 3;
const root = { mount: "/", freeBytes: 946 * GiB, totalBytes: 1007 * GiB, isT3Storage: true };
const driveC = { mount: "/mnt/c", freeBytes: 92 * GiB, totalBytes: 127 * GiB };
const driveD = { mount: "/mnt/d", freeBytes: 400 * GiB, totalBytes: 500 * GiB };

const totals = (disks: ReadonlyArray<HostDiskSnapshot>) => {
  const summary = summarizeHostStorage({ disks })!;
  return {
    disks: summary.independentDiskCount,
    freeGiB: summary.freeAllBytes / GiB,
    totalGiB: summary.totalAllBytes / GiB,
    rows: summary.disks.length,
  };
};

describe("summarizeHostStorage", () => {
  it("does not add a disk to the reported disk that stores it", () => {
    expect(totals([{ ...root, containedIn: "/mnt/c" }, driveC])).toEqual({
      disks: 1,
      freeGiB: 92,
      totalGiB: 127,
      rows: 2,
    });
    expect(totals([{ ...root, containedIn: "/mnt/c" }, driveC, driveD])).toEqual({
      disks: 2,
      freeGiB: 492,
      totalGiB: 627,
      rows: 3,
    });
  });

  it("never adds disks together when one occupies an unidentified other", () => {
    const disks = [{ ...root, containedIn: null }, driveC, driveD];
    expect(totals(disks)).toEqual({ disks: 1, freeGiB: 946, totalGiB: 1007, rows: 3 });
    expect(summarizeHostStorage({ disks })!.primary).toMatchObject({
      freeBytes: 946 * GiB,
      totalBytes: 1007 * GiB,
    });
    expect(
      summarizeHostStorage({ disks, diskFreeBytes: 92 * GiB, diskTotalBytes: 127 * GiB })!.primary,
    ).toMatchObject({ freeBytes: 92 * GiB, totalBytes: 127 * GiB });
  });

  it("adds a disk whose host was not reported", () => {
    expect(totals([{ ...root, containedIn: "/mnt/c" }, driveD])).toEqual({
      disks: 2,
      freeGiB: 1346,
      totalGiB: 1507,
      rows: 2,
    });
    expect(totals([root, driveC])).toEqual({ disks: 2, freeGiB: 1038, totalGiB: 1134, rows: 2 });
  });
});
