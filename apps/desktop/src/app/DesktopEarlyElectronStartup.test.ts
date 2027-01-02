// oxlint-disable effecttsgo/node-builtin-import -- tests use POSIX path joining to match the Linux startup boundary.
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";

import {
  restoreEarlyLinuxDeviceScaleFactor,
  resolveEarlyLinuxPasswordStorePreference,
  resolveDisableFeaturesSwitch,
} from "./DesktopEarlyElectronStartup.ts";

describe("DesktopEarlyElectronStartup", () => {
  const joinPath = NodePath.posix.join;
  const resolvePath = NodePath.posix.resolve;
  const realPath = (path: string) => path;

  it("reads the persisted linux password-store preference before Electron is ready", () => {
    const preference = resolveEarlyLinuxPasswordStorePreference({
      env: { T3CODE_HOME: "/home/user/.t3-test" },
      homeDirectory: "/home/user",
      isPackaged: true,
      joinPath,
      resolvePath,
      realPath,
      readFileString: (path) => {
        assert.equal(path, "/home/user/.t3-test/userdata/desktop-settings.json");
        return JSON.stringify({ linuxPasswordStore: "kwallet6" });
      },
    });

    assert.equal(preference, "kwallet6");
  });

  it("resolves a relative T3CODE_HOME before reading early settings", () => {
    const packagedPreference = resolveEarlyLinuxPasswordStorePreference({
      env: { T3CODE_HOME: "./work-profile" },
      homeDirectory: "/home/user",
      isPackaged: true,
      joinPath,
      resolvePath,
      realPath,
      readFileString: (path) => {
        assert.equal(path, "/home/user/work-profile/userdata/desktop-settings.json");
        return JSON.stringify({ linuxPasswordStore: "gnome-libsecret" });
      },
    });
    const devPreference = resolveEarlyLinuxPasswordStorePreference({
      env: { T3CODE_HOME: "./work-profile" },
      homeDirectory: "/home/user",
      isPackaged: false,
      joinPath,
      resolvePath,
      realPath,
      readFileString: (path) => {
        assert.equal(
          path,
          joinPath(resolvePath("./work-profile"), "userdata/desktop-settings.json"),
        );
        return JSON.stringify({ linuxPasswordStore: "gnome-libsecret" });
      },
    });

    assert.equal(packagedPreference, "gnome-libsecret");
    assert.equal(devPreference, "gnome-libsecret");
  });

  it("resolves packaged relative T3CODE_HOME climbing above a symlinked home against the physical parent", () => {
    const symlinkHome = "/home/alice";
    const physicalHome = "/mnt/people/alice";
    const preference = resolveEarlyLinuxPasswordStorePreference({
      env: { T3CODE_HOME: "../work-profile" },
      homeDirectory: symlinkHome,
      isPackaged: true,
      joinPath,
      resolvePath,
      realPath: (path) => (path === symlinkHome ? physicalHome : path),
      readFileString: (path) => {
        assert.equal(path, "/mnt/people/work-profile/userdata/desktop-settings.json");
        return JSON.stringify({ linuxPasswordStore: "kwallet6" });
      },
    });
    assert.equal(preference, "kwallet6");

    const applied: Array<[string, string]> = [];
    restoreEarlyLinuxDeviceScaleFactor({
      env: { T3CODE_HOME: "../work-profile" },
      homeDirectory: symlinkHome,
      isPackaged: true,
      joinPath,
      resolvePath,
      realPath: (path) => (path === symlinkHome ? physicalHome : path),
      commandLine: {
        hasSwitch: () => false,
        getSwitchValue: () => "",
        appendSwitch: (name, value) => applied.push([name, value]),
      },
      readFileString: (path) => {
        assert.equal(path, "/mnt/people/work-profile/userdata/linux-device-scale-factor");
        return "2";
      },
      writeFileString: () => {},
    });
    assert.deepEqual(applied, [["force-device-scale-factor", "2"]]);
  });

  it("falls back to auto when the early settings document is missing or invalid", () => {
    const preference = resolveEarlyLinuxPasswordStorePreference({
      env: {},
      homeDirectory: "/home/user",
      isPackaged: true,
      joinPath,
      resolvePath,
      realPath,
      readFileString: () => {
        throw new Error("missing");
      },
    });

    assert.equal(preference, "auto");
  });

  describe("resolveDisableFeaturesSwitch", () => {
    const hyprland = { XDG_CURRENT_DESKTOP: "Hyprland", XDG_SESSION_TYPE: "wayland" };
    const releaseCommits: Record<string, string> = {
      "0.48.0": "5ee35f914f921e5696030698e74fb5566a804768",
      "0.48.1": "29e2e59fdbab8ed2cc23a20e3c6043d5decb5cdc",
      "0.50.1": "4e242d086e20b32951fdc0ebcbfb4d41b5be8dcc",
    };
    const hyprctlVersion =
      (version: string, overrides: Record<string, unknown> = {}) =>
      () =>
        JSON.stringify({
          commit: releaseCommits[version] ?? "0123456789abcdef0123456789abcdef01234567",
          version,
          dirty: false,
          tag: `v${version}`,
          flags: [],
          ...overrides,
        });
    const brokenHyprland = {
      platform: "linux" as const,
      env: hyprland,
      ozonePlatform: "wayland",
      enableFeatures: null,
      disableFeatures: null,
      readHyprctlVersionJson: hyprctlVersion("0.48.1"),
    };

    it.each(["0.48.0"])("disables the color manager on Hyprland %s", (version) => {
      assert.equal(
        resolveDisableFeaturesSwitch({
          ...brokenHyprland,
          readHyprctlVersionJson: hyprctlVersion(version),
        }),
        "WebRtcAllowInputVolumeAdjustment,FontDataServiceLinux,WebAssemblyTrapHandler,WaylandWpColorManagerV1",
      );
    });

    it("disables the font data service and WebAssembly trap handler on every Linux session, keeping the user's list", () => {
      const session = { ...brokenHyprland, env: {}, ozonePlatform: "x11" };
      assert.equal(
        resolveDisableFeaturesSwitch(session),
        "WebRtcAllowInputVolumeAdjustment,FontDataServiceLinux,WebAssemblyTrapHandler",
      );
      assert.equal(
        resolveDisableFeaturesSwitch({ ...session, disableFeatures: "Foo" }),
        "Foo,WebRtcAllowInputVolumeAdjustment,FontDataServiceLinux,WebAssemblyTrapHandler",
      );
      assert.equal(
        resolveDisableFeaturesSwitch({
          ...session,
          enableFeatures: "FontDataServiceLinux,WebAssemblyTrapHandler",
        }),
        "WebRtcAllowInputVolumeAdjustment",
      );
    });
  });
});

describe("Linux device scale persistence failures", () => {
  const input = {
    env: { T3CODE_HOME: "/isolated" },
    homeDirectory: "/home/user",
    isPackaged: true,
    joinPath: NodePath.posix.join,
    resolvePath: NodePath.posix.resolve,
    realPath: (path: string) => path,
  };

  it("keeps startup available with default scaling when saved state cannot be read", () => {
    const applied: Array<[string, string]> = [];
    restoreEarlyLinuxDeviceScaleFactor({
      ...input,
      commandLine: {
        hasSwitch: () => false,
        getSwitchValue: () => "",
        appendSwitch: (name, value) => applied.push([name, value]),
      },
      readFileString: () => {
        throw new Error("ENOENT");
      },
      writeFileString: () => {},
    });
    assert.deepEqual(applied, []);
  });
});
