// oxlint-disable effecttsgo/node-builtin-import -- tests use POSIX path joining to match the Linux startup boundary.
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";

import {
  restoreEarlyLinuxDeviceScaleFactor,
  resolveEarlyLinuxPasswordStorePreference,
  resolveLinuxDisableFeaturesSwitch,
  resolveLinuxWaylandStartup,
} from "./DesktopEarlyElectronStartup.ts";

describe("DesktopEarlyElectronStartup", () => {
  const joinPath = NodePath.posix.join;

  it("reads the persisted linux password-store preference before Electron is ready", () => {
    const preference = resolveEarlyLinuxPasswordStorePreference({
      env: { T3CODE_HOME: "/home/user/.t3-test" },
      homeDirectory: "/home/user",
      joinPath,
      readFileString: (path) => {
        assert.equal(path, "/home/user/.t3-test/userdata/desktop-settings.json");
        return JSON.stringify({ linuxPasswordStore: "kwallet6" });
      },
    });

    assert.equal(preference, "kwallet6");
  });

  it("falls back to auto when the early settings document is missing or invalid", () => {
    const preference = resolveEarlyLinuxPasswordStorePreference({
      env: {},
      homeDirectory: "/home/user",
      joinPath,
      readFileString: () => {
        throw new Error("missing");
      },
    });

    assert.equal(preference, "auto");
  });

  describe("resolveLinuxDisableFeaturesSwitch", () => {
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
      env: hyprland,
      ozonePlatform: "wayland",
      enableFeatures: null,
      disableFeatures: null,
      readHyprctlVersionJson: hyprctlVersion("0.48.1"),
    };

    it.each(["0.48.0"])("disables the color manager on Hyprland %s", (version) => {
      assert.equal(
        resolveLinuxDisableFeaturesSwitch({
          ...brokenHyprland,
          readHyprctlVersionJson: hyprctlVersion(version),
        }),
        "FontDataServiceLinux,WaylandWpColorManagerV1",
      );
    });

    it("disables the font data service on every Linux session, keeping the user's list", () => {
      const session = { ...brokenHyprland, env: {}, ozonePlatform: "x11" };
      assert.equal(resolveLinuxDisableFeaturesSwitch(session), "FontDataServiceLinux");
      assert.equal(
        resolveLinuxDisableFeaturesSwitch({ ...session, disableFeatures: "Foo" }),
        "Foo,FontDataServiceLinux",
      );
      assert.equal(
        resolveLinuxDisableFeaturesSwitch({ ...session, enableFeatures: "FontDataServiceLinux" }),
        null,
      );
    });
  });
});

describe("resolveLinuxWaylandStartup", () => {
  const headlessKwin = {
    env: { WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" },
    argv: ["/opt/T3 Code/t3code"],
    ozonePlatform: "wayland",
    countWaylandOutputs: () => 0,
  };

  it.each([
    { argv: ["/opt/T3 Code/t3code"], args: ["--ozone-platform=x11"] },
    {
      argv: ["t3code", "--enable-logging", "--", "--ozone-platform=wayland", "t3code://open"],
      args: [
        "--enable-logging",
        "--ozone-platform=x11",
        "--",
        "--ozone-platform=wayland",
        "t3code://open",
      ],
    },
  ])("relaunches on X11 with switches before positional arguments for $argv", ({ argv, args }) => {
    assert.deepEqual(resolveLinuxWaylandStartup({ ...headlessKwin, argv }), {
      _tag: "RelaunchWithX11",
      args,
    });
  });

  it.each([
    { label: "an explicit Wayland choice", argv: ["t3code", "--ozone-platform=wayland"] },
    { label: "a missing X11 display", env: { WAYLAND_DISPLAY: "wayland-0" } },
    {
      label: "the dev app, which the dev runner would restart on Wayland",
      env: { ...headlessKwin.env, VITE_DEV_SERVER_URL: "http://localhost:5733" },
    },
  ])("exits with an error for $label", (overrides) => {
    assert.equal(resolveLinuxWaylandStartup({ ...headlessKwin, ...overrides })._tag, "Exit");
  });

  it.each([
    { label: "a Wayland session with an output", countWaylandOutputs: () => 1 },
    { label: "an unanswered probe", countWaylandOutputs: () => null },
  ])("keeps Wayland for $label", (overrides) => {
    assert.deepEqual(resolveLinuxWaylandStartup({ ...headlessKwin, ...overrides }), {
      _tag: "Continue",
    });
  });

  it.each(["x11", "headless", null])("does not probe when the platform is %j", (ozonePlatform) => {
    assert.deepEqual(
      resolveLinuxWaylandStartup({
        ...headlessKwin,
        ozonePlatform,
        countWaylandOutputs: () => assert.fail("Wayland should not be probed"),
      }),
      { _tag: "Continue" },
    );
  });
});

describe("Linux device scale persistence failures", () => {
  const input = {
    env: { T3CODE_HOME: "/isolated" },
    homeDirectory: "/home/user",
    joinPath: NodePath.posix.join,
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
