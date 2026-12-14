import { describe, expect, it } from "vite-plus/test";

import { newestForkApk } from "./fork-apk-updates";

function release(tag: string, options: { draft?: boolean; asset?: string | null } = {}) {
  const asset = options.asset === undefined ? `t3code-${tag}.apk` : options.asset;
  return {
    tag_name: tag,
    draft: options.draft ?? false,
    assets:
      asset === null
        ? []
        : [{ name: asset, browser_download_url: `https://github.com/download/${tag}/${asset}` }],
  };
}

describe("newestForkApk", () => {
  it("offers the newest published fork APK and ignores everything else", () => {
    const releases = [
      release("android-dev-2.5.0-fork.20261220.1", { draft: true }),
      release("android-dev-9c5d9f489f"),
      release("android-dev-2.5.0-fork.20261219.1", { asset: null }),
      release("android-dev-2.5.0-fork.20261218.1", { asset: "notes.txt" }),
      release("v2.6.0"),
      release("android-dev-2.5.0-fork.20261214.9"),
      release("android-dev-2.5.0-fork.20261214.10"),
      release("android-dev-2.5.0-fork.20261201.1"),
    ];

    expect(newestForkApk(releases, "2.5.0-fork.20261214.1")).toEqual({
      version: "2.5.0-fork.20261214.10",
      downloadUrl:
        "https://github.com/download/android-dev-2.5.0-fork.20261214.10/t3code-android-dev-2.5.0-fork.20261214.10.apk",
    });
  });

  it("orders a newer base version above a later build of the older base", () => {
    const releases = [
      release("android-dev-2.5.0-fork.20261231.3"),
      release("android-dev-2.6.0-fork.20261215.1"),
    ];

    expect(newestForkApk(releases, "2.5.0-fork.20261214.1")?.version).toBe("2.6.0-fork.20261215.1");
  });

  it("reports no update when the running build is the newest release", () => {
    const releases = [
      release("android-dev-2.5.0-fork.20261214.2"),
      release("android-dev-2.5.0-fork.20261213.5"),
    ];

    expect(newestForkApk(releases, "2.5.0-fork.20261214.2")).toBeNull();
  });

  it("rejects a running build without a fork version", () => {
    expect(() => newestForkApk([release("android-dev-2.5.0-fork.20261214.1")], "2.5.0")).toThrow(
      "Version 2.5.0 is not a fork build",
    );
  });
});
