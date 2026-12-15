import { describe, expect, it } from "vite-plus/test";

import {
  collectParity,
  compareParity,
  parseInstallVersion,
  parseKitCommit,
  parseOrcaVersion,
  readInstall,
  type InstallReader,
  type ParitySnapshot,
} from "./parity.ts";
import { collectStatus } from "./factory-status.ts";

const installed: InstallReader = async () => ({
  done: { value: true, errorCategory: null },
  version: { value: "1.2.3", errorCategory: null },
});

const noCrews = {
  ok: true,
  errorCategory: null,
  rows: [],
} as const;

const local = (extra: Partial<ParitySnapshot> = {}): ParitySnapshot => ({
  label: "Synthetic Local",
  snapshotAt: 1_800_000_000_000,
  kitCommit: "a1b2c3d",
  installDone: true,
  installVersion: "1.2.3",
  crewsSignedIn: ["synthetic-claude", "synthetic-grok"],
  orcaVersion: "2.0.0",
  errorCategories: {
    kitCommit: null,
    installDone: null,
    installVersion: null,
    crewsSignedIn: null,
    orcaVersion: null,
  },
  ...extra,
});

describe("parity parsers", () => {
  it("keeps only a short hexadecimal kit revision", () => {
    expect(parseKitCommit("a1b2c3d\n")).toBe("a1b2c3d");
    expect(parseKitCommit("not a revision")).toBeNull();
  });

  it("keeps only a strict version from Orca output or the app plist", () => {
    expect(parseOrcaVersion("orca 2.4.1\n")).toBe("2.4.1");
    expect(parseOrcaVersion("2.4.1\n")).toBe("2.4.1");
    expect(parseOrcaVersion("factory-studio.local 2.4.1")).toBeNull();
    expect(parseOrcaVersion("Orca CLI version 2.4.1 built on factory.local")).toBeNull();
    expect(parseInstallVersion("<key>CFBundleShortVersionString</key><string>1.8.0</string>")).toBe(
      "1.8.0",
    );
    expect(
      parseInstallVersion(
        "<key>CFBundleShortVersionString</key><string>1.8.0 built on factory.local</string>",
      ),
    ).toBeNull();
    expect(
      parseInstallVersion(
        "<key>CFBundleShortVersionString</key><string>factory-studio.local 1.8.0</string>",
      ),
    ).toBeNull();
    expect(parseInstallVersion("<plist></plist>")).toBeNull();
  });
});

describe("collectParity", () => {
  it("caps signed-in crews at twenty and ignores rows with no crew name", async () => {
    const snapshot = await collectParity({
      label: "Synthetic Mac",
      now: 1_800_000_000_000,
      home: "/synthetic/home",
      runGit: async () => ({ ok: false, errorCategory: "failed" }),
      runOrca: async () => ({ ok: false, errorCategory: "failed" }),
      installReader: installed,
      crews: {
        ok: true,
        errorCategory: null,
        rows: [
          ...Array.from({ length: 30 }, (_, index) => ({
            crew: `Synthetic Crew ${index}`,
            status: "live",
          })),
          { id: "synthetic-id-only", status: "live" },
        ],
      },
    });

    expect(snapshot.crewsSignedIn).toHaveLength(20);
    expect(snapshot.crewsSignedIn?.[0]).toBe("Synthetic Crew 0");
    expect(snapshot.crewsSignedIn?.[19]).toBe("Synthetic Crew 19");
    expect(snapshot.crewsSignedIn).not.toContain("synthetic-id-only");
  });

  it("isolates failed command sources and counts capped crews as signed in", async () => {
    let gitArgs: ReadonlyArray<string> = [];
    const snapshot = await collectParity({
      label: "Synthetic Mac",
      now: 1_800_000_000_000,
      home: "/synthetic/home",
      runGit: async (args) => {
        gitArgs = args;
        return { ok: false, errorCategory: "not-installed" };
      },
      runOrca: async () => ({ ok: false, errorCategory: "failed" }),
      installReader: installed,
      crews: {
        ok: true,
        errorCategory: null,
        rows: [
          { id: "synthetic-live", crew: "Synthetic Live", status: "live" },
          { id: "synthetic-capped", crew: "Synthetic Capped", status: "capped" },
          { id: "synthetic-sign-in", crew: "Synthetic Sign-in", status: "signin" },
        ],
      },
    });

    expect(snapshot.kitCommit).toBeNull();
    expect(snapshot.orcaVersion).toBeNull();
    expect(snapshot.errorCategories.kitCommit).toBe("not-installed");
    expect(snapshot.errorCategories.orcaVersion).toBe("failed");
    expect(snapshot.crewsSignedIn).toEqual(["Synthetic Live", "Synthetic Capped"]);
    expect(gitArgs).toEqual([
      "-c",
      "core.fsmonitor=false",
      "--no-optional-locks",
      "-C",
      "/synthetic/home/Code/infinitearch-agent-kit",
      "rev-parse",
      "--short",
      "HEAD",
    ]);
  });

  it("uses a synthetic install reader without reading the local Applications folder", async () => {
    let installReads = 0;
    await collectParity({
      label: "Synthetic Mac",
      now: 1_800_000_000_000,
      home: "/synthetic/home",
      runGit: async () => ({ ok: false, errorCategory: "failed" }),
      runOrca: async () => ({ ok: false, errorCategory: "failed" }),
      installReader: async () => {
        installReads += 1;
        return installed();
      },
      crews: noCrews,
    });

    expect(installReads).toBe(1);
  });
});

describe("readInstall", () => {
  it("does not read an Info.plist whose reported size exceeds 256 KB", async () => {
    let reads = 0;
    const result = await readInstall({
      access: async () => {},
      stat: async () => ({ size: 256 * 1024 + 1 }),
      readFile: async () => {
        reads += 1;
        return "<plist></plist>";
      },
    });

    expect(reads).toBe(0);
    expect(result).toEqual({
      done: { value: true, errorCategory: null },
      version: { value: null, errorCategory: "too-large" },
    });
  });

  it("rejects an Info.plist that exceeds 256 KB after reading", async () => {
    const result = await readInstall({
      access: async () => {},
      stat: async () => ({ size: 1 }),
      readFile: async () => "x".repeat(256 * 1024 + 1),
    });

    expect(result).toEqual({
      done: { value: true, errorCategory: null },
      version: { value: null, errorCategory: "too-large" },
    });
  });
});

describe("collectStatus", () => {
  it("registers this Mac and isolates a failed parity field", async () => {
    const status = await collectStatus({
      home: "/synthetic/home",
      now: 1_800_000_000_000,
      previous: null,
      probeDue: false,
      installReader: installed,
      run: async (program, args) => {
        if (program === "git") return { ok: false, errorCategory: "not-installed" };
        if (program === "orca" && args[0] === "--version") {
          return { ok: true, stdout: "orca 2.4.1" };
        }
        if (program === "orca" && args[0] === "agent") {
          return { ok: true, stdout: '{"result":{"agents":[]}}' };
        }
        if (program === "orca" && args[0] === "orchestration" && args[1] === "worker-list") {
          return { ok: true, stdout: '{"result":{"workers":[]}}' };
        }
        if (program === "orca" && args[0] === "worktree") {
          return { ok: true, stdout: '{"result":{"worktrees":[]}}' };
        }
        if (program === "orca" && args[0] === "orchestration") {
          return { ok: true, stdout: '{"result":{"runs":[]}}' };
        }
        return { ok: false, errorCategory: "not-installed" };
      },
    });

    expect(status.macs).toHaveLength(1);
    expect(status.macs?.[0]).toMatchObject({
      label: "This Mac",
      kitCommit: null,
      installDone: true,
      installVersion: "1.2.3",
      orcaVersion: "2.4.1",
      errorCategories: {
        kitCommit: "not-installed",
        installDone: null,
        installVersion: null,
        orcaVersion: null,
      },
    });
  });
});

describe("compareParity", () => {
  it("reports known differences while leaving unknown values out", () => {
    const differences = compareParity(local(), [
      local({
        label: "Synthetic Air",
        kitCommit: "b2c3d4e",
        installDone: false,
        installVersion: null,
        crewsSignedIn: ["synthetic-claude"],
        orcaVersion: "2.1.0",
      }),
      local({
        label: "Synthetic Studio",
        kitCommit: null,
        installDone: null,
        crewsSignedIn: null,
        orcaVersion: null,
      }),
    ]);

    expect(differences).toEqual([
      {
        kind: "kit-commit",
        values: [
          { mac: "Synthetic Local", value: "a1b2c3d" },
          { mac: "Synthetic Air", value: "b2c3d4e" },
        ],
      },
      { kind: "install-missing", macs: ["Synthetic Air"] },
      {
        kind: "crew-sign-in",
        crew: "synthetic-grok",
        signedIn: ["Synthetic Local"],
        notSignedIn: ["Synthetic Air"],
      },
      {
        kind: "orca-version",
        values: [
          { mac: "Synthetic Local", value: "2.0.0" },
          { mac: "Synthetic Air", value: "2.1.0" },
        ],
      },
    ]);
  });
});
