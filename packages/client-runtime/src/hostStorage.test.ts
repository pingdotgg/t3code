import { describe, expect, it } from "vite-plus/test";
import { summarizeHostStorage } from "./hostStorage.ts";

const GiB = 1024 ** 3;

describe("summarizeHostStorage", () => {
  it("does not add a WSL distro disk to the Windows drives that may hold it", () => {
    const storage = summarizeHostStorage({
      disks: [
        { mount: "/", freeBytes: 900 * GiB, totalBytes: 1000 * GiB },
        { mount: "/mnt/c", freeBytes: 200 * GiB, totalBytes: 500 * GiB, isWslDrive: true },
      ],
    });

    expect(storage?.combined).toBeNull();
    expect(storage?.disks).toHaveLength(2);
    expect(storage?.primary).toMatchObject({ freeBytes: 900 * GiB, totalBytes: 1000 * GiB });
  });

  it("still sums disks when none is a WSL drive", () => {
    const storage = summarizeHostStorage({
      disks: [
        { mount: "/", freeBytes: 20 * GiB, totalBytes: 100 * GiB },
        { mount: "/work", freeBytes: 30 * GiB, totalBytes: 100 * GiB },
      ],
    });

    expect(storage?.combined).toEqual({
      freeBytes: 50 * GiB,
      usedBytes: 150 * GiB,
      totalBytes: 200 * GiB,
      usedPercent: 75,
    });
    expect(storage?.primary).toEqual(storage?.combined);
  });
});
