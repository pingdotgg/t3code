import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const branding = vi.hoisted(() => ({ APP_VERSION: "0.0.34" }));
vi.mock("./branding", () => branding);
import {
  manualServerUpdateCommand,
  manualServerUpdateInstallsCli,
  resolveVersionMismatch,
} from "./versionSkew";

const MISMATCH_HINT =
  "Version mismatch. Try syncing the client and server to the same mncode version.";

describe("versionSkew", () => {
  it("updates only the proven install and safely quotes its paths", () => {
    expect(manualServerUpdateCommand("0.0.45", { kind: "npm-global", prefix: "/opt/node" })).toBe(
      "npm install --global --prefix '/opt/node' t3@0.0.45",
    );
    expect(
      manualServerUpdateCommand("0.0.45", { kind: "npm-global", prefix: "/opt/maria's node" }),
    ).toBe("npm install --global --prefix '/opt/maria'\\''s node' t3@0.0.45");
    expect(
      manualServerUpdateCommand("0.0.45", {
        kind: "t3-launcher",
        launcher: "t3",
        baseDir: "/home/u/.t3",
      }),
    ).toBe("'t3' update --base-dir '/home/u/.t3' 0.0.45");
    expect(
      manualServerUpdateCommand("0.0.45", {
        kind: "t3-launcher",
        launcher: "/opt/maria's bin/t3",
        baseDir: "/data/t3 home",
      }),
    ).toBe("'/opt/maria'\\''s bin/t3' update --base-dir '/data/t3 home' 0.0.45");
  });

  it("uses the mncode GitHub installer for fork/PR versions unless managed by a launcher", () => {
    const prVersion = "0.1.17-pr.16076.71";
    const mvnVersion = "0.1.12-mvn.20261124210000.gabcdef123";
    const expectedPosixPr =
      "curl -fsSL https://raw.githubusercontent.com/mneves75/mncode/main/scripts/install.sh | T3CODE_VERSION=0.1.17-pr.16076.71 sh";
    const expectedPosixMvn =
      "curl -fsSL https://raw.githubusercontent.com/mneves75/mncode/main/scripts/install.sh | T3CODE_VERSION=0.1.12-mvn.20261124210000.gabcdef123 sh";
    const expectedWinPr =
      '$env:T3CODE_VERSION="0.1.17-pr.16076.71"; irm https://raw.githubusercontent.com/mneves75/mncode/main/scripts/install.ps1 | iex';

    expect(manualServerUpdateInstallsCli(prVersion)).toBe(true);
    expect(manualServerUpdateInstallsCli(mvnVersion, { kind: "npx" })).toBe(true);
    expect(manualServerUpdateInstallsCli("0.0.45", { kind: "npx" })).toBe(false);

    for (const installation of [
      undefined,
      { kind: "npx" } as const,
      { kind: "pnpm-dlx" } as const,
      { kind: "bunx" } as const,
      { kind: "npm-global", prefix: "/opt/node" } as const,
    ]) {
      expect(manualServerUpdateCommand(prVersion, installation)).toBe(expectedPosixPr);
    }
    expect(manualServerUpdateCommand(mvnVersion, { kind: "npx" })).toBe(expectedPosixMvn);
    expect(manualServerUpdateCommand(prVersion, undefined, "windows")).toBe(expectedWinPr);
    expect(
      manualServerUpdateCommand(prVersion, {
        kind: "t3-launcher",
        launcher: "t3",
        baseDir: "/home/u/.t3",
      }),
    ).toBe("'t3' update --base-dir '/home/u/.t3' 0.1.17-pr.16076.71");
  });
  beforeEach(() => {
    branding.APP_VERSION = "0.0.34";
  });

  it("returns a mismatch when the server is behind the client", () => {
    expect(resolveVersionMismatch("0.0.33")).toEqual({
      clientVersion: "0.0.34",
      serverVersion: "0.0.33",
      hint: MISMATCH_HINT,
    });
  });

  it("does not warn when the server is ahead of the client", () => {
    expect(resolveVersionMismatch("0.0.35")).toBeNull();
    expect(resolveVersionMismatch("9.9.9")).toBeNull();
  });

  it.each(["0.0.34-nightly.20260823.1124"])(
    "warns when nightly server %s is behind a nightly client on the same release",
    (serverVersion) => {
      branding.APP_VERSION = "0.0.34-nightly.20260824.1125";

      expect(resolveVersionMismatch(serverVersion)).toEqual({
        clientVersion: "0.0.34-nightly.20260824.1125",
        serverVersion,
        hint: MISMATCH_HINT,
      });
    },
  );
  it("parses and compares -mvn.<time>.g<hash> fork prereleases cleanly", () => {
    branding.APP_VERSION = "0.1.12-mvn.20261124210000.gabcdef123";

    expect(resolveVersionMismatch("0.1.12")).toBeNull();
    expect(resolveVersionMismatch("0.1.12-mvn.20261124210000.gabcdef123")).toBeNull();
    expect(resolveVersionMismatch("0.1.12-mvn.20261124220000.g999999999")).toBeNull();
    expect(resolveVersionMismatch("0.1.12-mvn.20261124200000.g000000001")).toEqual({
      clientVersion: "0.1.12-mvn.20261124210000.gabcdef123",
      serverVersion: "0.1.12-mvn.20261124200000.g000000001",
      hint: MISMATCH_HINT,
    });
    // A -pr. desktop build paired with a stamped fork runtime compares cores only.
    branding.APP_VERSION = "0.1.12-pr.16076.32";
    expect(resolveVersionMismatch("0.1.12-mvn.20261124210000.gabcdef123")).toBeNull();
  });

  it("compares -pr.<id>.<N> builds on the same PR track", () => {
    branding.APP_VERSION = "0.1.15-pr.16076.50";

    expect(resolveVersionMismatch("0.1.15-pr.16076.49")).toEqual({
      clientVersion: "0.1.15-pr.16076.50",
      serverVersion: "0.1.15-pr.16076.49",
      hint: MISMATCH_HINT,
    });
    expect(resolveVersionMismatch("0.1.15-pr.16076.50")).toBeNull();
    expect(resolveVersionMismatch("0.1.15-pr.16076.51")).toBeNull();
  });
});
