// @effect-diagnostics nodeBuiltinImport:off -- Exercises the actual Expo build config writer and local build verification.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import { expect, it } from "vite-plus/test";
import { mobileBuildInfo, verifyMobileBuildInfo } from "./mobile-build-info.ts";

it("reads the checkout commit and verifies a fresh stamp for successive incremental builds", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mobile-build-info-"));
  try {
    NodeChildProcess.execFileSync("git", ["init", directory]);
    NodeChildProcess.execFileSync("git", [
      "-C",
      directory,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "test",
    ]);
    const commit = NodeChildProcess.execFileSync("git", ["-C", directory, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const previous = mobileBuildInfo(directory, { MTALK_MOBILE_BUILT_AT: "2026-12-05T10:00:00Z" });
    expect(previous.commit).toBe(commit);
    const current = mobileBuildInfo(directory, {
      MTALK_MOBILE_COMMIT: "abcdef123456",
      MTALK_MOBILE_BUILT_AT: "2026-12-05T11:00:00Z",
    });
    const configPath = NodePath.join(directory, "app.config");
    NodeFS.writeFileSync(configPath, JSON.stringify({ extra: { mtalkBuild: previous } }));
    expect(() =>
      verifyMobileBuildInfo(configPath, { commit: "abcdef123456", builtAt: current.builtAt }),
    ).toThrow("stale build information");
    NodeFS.writeFileSync(configPath, JSON.stringify({ extra: { mtalkBuild: current } }));
    expect(() =>
      verifyMobileBuildInfo(configPath, { commit: "abcdef123456", builtAt: current.builtAt }),
    ).not.toThrow();
    expect(mobileBuildInfo(NodePath.join(directory, "missing"), {}).commit).toBeNull();
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

it("embeds each incremental update stamp through Expo Constants without prebuilding", () => {
  const mobileRoot = NodePath.resolve(import.meta.dirname, "../../apps/mobile");
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mobile-config-"));
  const writer = NodePath.join(mobileRoot, "node_modules/expo-constants/scripts/getAppConfig.js");
  try {
    for (const stamp of [
      { commit: "abcdef123456", builtAt: "2026-12-05T10:00:00Z" },
      { commit: "123456abcdef", builtAt: "2026-12-05T11:00:00Z" },
    ]) {
      NodeChildProcess.execFileSync(
        process.execPath,
        [writer, mobileRoot, directory, "ios", "false", "production"],
        {
          cwd: mobileRoot,
          env: {
            ...process.env,
            APP_VARIANT: "production",
            MTALK_MOBILE_COMMIT: stamp.commit,
            MTALK_MOBILE_BUILT_AT: stamp.builtAt,
          },
          stdio: "pipe",
        },
      );
      expect(() =>
        verifyMobileBuildInfo(NodePath.join(directory, "app.config"), stamp),
      ).not.toThrow();
    }
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});
