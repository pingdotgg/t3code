import { describe, expect, it } from "@effect/vitest";

import { gitLfsDownloadProgressLine } from "./gitCloneProgress.ts";

describe("gitLfsDownloadProgressLine", () => {
  it("reports MiB below the GiB threshold", () => {
    expect(gitLfsDownloadProgressLine(1024 ** 3 - 60 * 1024, null).detail).toBe(
      "Downloading Git LFS objects: 1023.9 MiB in progress",
    );
  });

  it("switches to GiB when MiB would round to 1024", () => {
    expect(gitLfsDownloadProgressLine(1024 ** 3 - 1, null).detail).toBe(
      "Downloading Git LFS objects: 1.00 GiB in progress",
    );
    expect(gitLfsDownloadProgressLine(1024 ** 3, null).detail).toBe(
      "Downloading Git LFS objects: 1.00 GiB in progress",
    );
  });
});
