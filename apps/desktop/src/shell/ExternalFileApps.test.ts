import * as NodeEvents from "node:events";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  externalFileAppExtensionForPath,
  normalizeExternalFileAppExtension,
} from "@t3tools/contracts";
import {
  isExternalFileAppPath,
  launchExternalFileApp,
  resolveExternalFileAppLaunch,
} from "./ExternalFileApps.ts";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn }));
vi.mock("node:fs/promises", () => ({
  stat: async () => ({ isFile: () => true, isDirectory: () => false }),
}));

describe("ExternalFileApps", () => {
  it.each([
    [0, "opened"],
    [1, "failed"],
    [null, "failed"],
  ] as const)("uses the macOS launcher's exit status %s", async (status, expected) => {
    spawn.mockImplementationOnce(() => {
      const child = new NodeEvents.EventEmitter();
      queueMicrotask(() => {
        child.emit("spawn");
        child.emit("exit", status);
      });
      return child;
    });

    await expect(
      launchExternalFileApp(
        "darwin",
        { fileManager: null, byExtension: { ".pdf": "/Applications/Preview.app" } },
        { path: "/Users/me/spec.pdf", action: "open" },
      ),
    ).resolves.toBe(expected);
  });

  it("normalizes and extracts file extensions", () => {
    expect(normalizeExternalFileAppExtension("pdf")).toBe(".pdf");
    expect(normalizeExternalFileAppExtension(" .PDF ")).toBe(".pdf");
    expect(normalizeExternalFileAppExtension("")).toBeNull();
    expect(normalizeExternalFileAppExtension("a/b")).toBeNull();

    expect(externalFileAppExtensionForPath("C:\\docs\\report.PDF")).toBe(".pdf");
    expect(externalFileAppExtensionForPath("/tmp/archive.tar.gz")).toBe(".gz");
    expect(externalFileAppExtensionForPath("/tmp/.env")).toBe("");
    expect(externalFileAppExtensionForPath("/tmp/README")).toBe("");
  });

  it("validates application paths per platform", () => {
    expect(isExternalFileAppPath("win32", "C:\\Program Files\\Adobe\\Acrobat\\Acrobat.exe")).toBe(
      true,
    );
    expect(isExternalFileAppPath("win32", "C:\\Program Files\\Files\\Files.txt")).toBe(false);
    expect(isExternalFileAppPath("darwin", "/Applications/Preview.app")).toBe(true);
    expect(isExternalFileAppPath("darwin", "Preview.app")).toBe(false);
    expect(isExternalFileAppPath("linux", "/usr/bin/dolphin")).toBe(true);
    expect(isExternalFileAppPath("linux", "dolphin")).toBe(false);
  });

  it("resolves open and reveal launches across platforms", () => {
    const winPrefs = {
      fileManager: "C:\\Program Files\\Files\\Files.exe",
      byExtension: { ".pdf": "C:\\Program Files\\Adobe\\Acrobat\\Acrobat.exe" },
    };

    expect(
      resolveExternalFileAppLaunch(
        "win32",
        winPrefs,
        { path: "C:\\repo\\docs\\spec.pdf", action: "open" },
        "file",
      ),
    ).toEqual({
      executable: "C:\\Program Files\\Adobe\\Acrobat\\Acrobat.exe",
      args: ["C:\\repo\\docs\\spec.pdf"],
    });

    expect(
      resolveExternalFileAppLaunch(
        "win32",
        winPrefs,
        { path: "C:\\repo\\docs\\spec.pdf", action: "reveal" },
        "file",
      ),
    ).toEqual({
      executable: "C:\\Program Files\\Files\\Files.exe",
      args: ["C:\\repo\\docs"],
    });

    expect(
      resolveExternalFileAppLaunch(
        "win32",
        winPrefs,
        { path: "C:\\repo\\docs", action: "reveal" },
        "directory",
      ),
    ).toEqual({
      executable: "C:\\Program Files\\Files\\Files.exe",
      args: ["C:\\repo\\docs"],
    });

    const macPrefs = {
      fileManager: "/Applications/ForkLift.app",
      byExtension: { ".pdf": "/Applications/Preview.app" },
    };

    expect(
      resolveExternalFileAppLaunch(
        "darwin",
        macPrefs,
        { path: "/Users/me/spec.pdf", action: "open" },
        "file",
      ),
    ).toEqual({
      executable: "/usr/bin/open",
      args: ["-a", "/Applications/Preview.app", "/Users/me/spec.pdf"],
    });

    expect(
      resolveExternalFileAppLaunch(
        "win32",
        winPrefs,
        { path: "C:\\repo\\README.md", action: "open" },
        "file",
      ),
    ).toBeNull();
  });
});
