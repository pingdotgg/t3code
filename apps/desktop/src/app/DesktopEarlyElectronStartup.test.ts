// oxlint-disable effecttsgo/node-builtin-import -- tests use POSIX path joining to match the Linux startup boundary.
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";

import {
  applyLinuxHttpsProxy,
  restoreEarlyLinuxDeviceScaleFactor,
  resolveEarlyLinuxPasswordStorePreference,
  resolveDisableFeaturesSwitch,
} from "./DesktopEarlyElectronStartup.ts";

describe("DesktopEarlyElectronStartup", () => {
  function proxySwitches(env: NodeJS.ProcessEnv, initial?: Record<string, string>) {
    const switches = new Map(Object.entries(initial ?? {}));
    applyLinuxHttpsProxy(env, {
      hasSwitch: (name) => switches.has(name),
      getSwitchValue: (name) => switches.get(name) ?? "",
      appendSwitch: (name, value) => switches.set(name, value),
    });
    return switches;
  }

  const HTTPS_PROXY = "socks5://127.0.0.1:1080";

  it("proxies sign-in but keeps plain WebSockets on the direct HTTP route", () => {
    const switches = proxySwitches({ HTTPS_PROXY });
    assert.equal(switches.get("proxy-server"), "https=socks5://127.0.0.1:1080");
    assert.equal(switches.get("proxy-bypass-list"), "ws://*");
  });

  it("bypasses domains and their subdomains without expanding other Chromium rules", () => {
    const switches = proxySwitches({
      HTTPS_PROXY,
      NO_PROXY:
        "internal.example, .corp.example:8443, 127.0.0.1, [::1], 10.0.0.0/8, *.local, https://host",
    });
    assert.equal(
      switches.get("proxy-bypass-list"),
      "ws://*;internal.example;.internal.example;corp.example:8443;.corp.example:8443;127.0.0.1;[::1];10.0.0.0/8;*.local;https://host",
    );
  });

  it("forces direct connections for NO_PROXY=* even with a desktop proxy", () => {
    const switches = proxySwitches({ HTTPS_PROXY, NO_PROXY: "*" });
    assert.equal(switches.get("proxy-server"), "direct://");
  });

  it("preserves explicit Chromium proxy and bypass choices", () => {
    const env = { HTTPS_PROXY, NO_PROXY: "internal.example" };
    const pac = proxySwitches(env, { "proxy-pac-url": "https://example.org/proxy.pac" });
    assert.isFalse(pac.has("proxy-server"));
    const explicit = proxySwitches(env, { "proxy-bypass-list": "office;*.lan" });
    assert.equal(explicit.get("proxy-bypass-list"), "ws://*;office;*.lan");
  });

  it("keeps proxy credentials out of launch arguments", () => {
    assert.equal(proxySwitches({ HTTPS_PROXY: "http://name:password@proxy.example:8080" }).size, 0);
  });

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
