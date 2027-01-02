import {
  SshConnectionProfile,
  SshConnectionTarget,
  type ConnectionCatalogEntry,
} from "@t3tools/client-runtime/connection";
import {
  EnvironmentId,
  type DesktopDiscoveredSshHost,
  type DesktopUpdateState,
  type DesktopWslState,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  applyWslEnableSelection,
  buildSuggestedSshConnectTarget,
  filterUnsavedDiscoveredSshHosts,
  formatAccessTimestamp,
  isServerNetworkAccessible,
  parseManualDesktopSshTarget,
  resolveLocalVersionStatusLabel,
  resolveTailscaleServeBaseUrl,
} from "./ConnectionsSettings.logic";
import { formatDesktopSshTarget } from "./EnvironmentRow";

describe("formatAccessTimestamp", () => {
  const afternoon = new Date(2026, 0, 2, 13, 5).toISOString();

  it("follows the Time format setting", () => {
    expect(formatAccessTimestamp(afternoon, "24-hour")).toContain("13:05");
    expect(formatAccessTimestamp(afternoon, "12-hour")).toMatch(/1:05\s?PM/);
  });

  it("keeps a value it cannot parse", () => {
    expect(formatAccessTimestamp("soon", "24-hour")).toBe("soon");
  });
});

describe("parseManualDesktopSshTarget", () => {
  it.each(["22.5", "1e3", "2222garbage"])("rejects explicit port %j", (port) => {
    expect(() => parseManualDesktopSshTarget({ host: "devbox", username: "", port })).toThrow(
      "SSH port must be between 1 and 65535.",
    );
  });

  it("includes trimmed identityFile and certificateFile when provided and rejects control chars", () => {
    expect(
      parseManualDesktopSshTarget({
        host: "deploy@100.64.0.1:2222",
        username: "",
        port: "",
        identityFile: "  ~/.ssh/deploy.pem  ",
        certificateFile: " ~/.ssh/deploy-cert.pub ",
      }),
    ).toEqual({
      alias: "100.64.0.1",
      hostname: "100.64.0.1",
      username: "deploy",
      port: 2222,
      identityFile: "~/.ssh/deploy.pem",
      certificateFile: "~/.ssh/deploy-cert.pub",
    });

    expect(
      parseManualDesktopSshTarget({
        host: "devbox",
        username: "",
        port: "",
        identityFile: "   ",
        certificateFile: "",
      }),
    ).toEqual({
      alias: "devbox",
      hostname: "devbox",
      username: null,
      port: null,
    });

    expect(() =>
      parseManualDesktopSshTarget({
        host: "devbox",
        username: "",
        port: "",
        identityFile: "/tmp/key\nbad",
      }),
    ).toThrow("SSH private key path is invalid.");
    expect(() =>
      parseManualDesktopSshTarget({
        host: "devbox",
        username: "",
        port: "",
        certificateFile: "/tmp/cert\0bad",
      }),
    ).toThrow("SSH certificate path is invalid.");
  });
});

describe("filterUnsavedDiscoveredSshHosts & buildSuggestedSshConnectTarget", () => {
  const envId = EnvironmentId.make("env-1");
  const savedEntry = (target: {
    readonly alias: string;
    readonly hostname: string;
    readonly username: string | null;
    readonly port: number | null;
  }): { readonly entry: ConnectionCatalogEntry } => ({
    entry: {
      target: new SshConnectionTarget({
        environmentId: envId,
        label: "Host",
        connectionId: "ssh:1",
      }),
      profile: Option.some(
        new SshConnectionProfile({
          connectionId: "ssh:1",
          environmentId: envId,
          label: "Host",
          target,
        }),
      ),
      enabled: true,
    },
  });

  it("keeps other ports on the same host discoverable after one port is saved", () => {
    const discovered: ReadonlyArray<DesktopDiscoveredSshHost> = [
      {
        alias: "100.64.0.1",
        hostname: "100.64.0.1",
        username: null,
        port: 2222,
        source: "known-hosts",
      },
      {
        alias: "100.64.0.1",
        hostname: "100.64.0.1",
        username: null,
        port: 2223,
        source: "known-hosts",
      },
      {
        alias: "100.64.0.1",
        hostname: "100.64.0.1",
        username: null,
        port: null,
        source: "known-hosts",
      },
      { alias: "devbox", hostname: "10.0.0.2", username: null, port: null, source: "ssh-config" },
    ];
    const saved = [
      savedEntry({ alias: "100.64.0.1", hostname: "100.64.0.1", username: "root", port: 2222 }),
      savedEntry({ alias: "devbox", hostname: "10.0.0.2", username: null, port: null }),
    ];

    expect(filterUnsavedDiscoveredSshHosts(discovered, saved)).toEqual([
      {
        alias: "100.64.0.1",
        hostname: "100.64.0.1",
        username: null,
        port: 2223,
        source: "known-hosts",
      },
      {
        alias: "100.64.0.1",
        hostname: "100.64.0.1",
        username: null,
        port: null,
        source: "known-hosts",
      },
    ]);
  });

  it("keeps ssh-config suggestions unpinned while keeping explicit known-hosts ports", () => {
    const configSuggestion: DesktopDiscoveredSshHost = {
      alias: "lima-sandbox",
      hostname: "127.0.0.1",
      username: null,
      port: null,
      source: "ssh-config",
    };
    const resolved = {
      alias: "lima-sandbox",
      hostname: "127.0.0.1",
      username: "developer",
      port: 53791,
    };
    expect(
      buildSuggestedSshConnectTarget(configSuggestion, resolved, {
        identityFile: "~/.ssh/id_lima",
      }),
    ).toEqual({
      alias: "lima-sandbox",
      hostname: "127.0.0.1",
      username: null,
      port: null,
      identityFile: "~/.ssh/id_lima",
    });

    const knownHostSuggestion: DesktopDiscoveredSshHost = {
      alias: "100.64.0.1",
      hostname: "100.64.0.1",
      username: null,
      port: 2222,
      source: "known-hosts",
    };
    expect(
      buildSuggestedSshConnectTarget(knownHostSuggestion, {
        alias: "100.64.0.1",
        hostname: "100.64.0.1",
        username: "localuser",
        port: 22,
      }),
    ).toEqual({
      alias: "100.64.0.1",
      hostname: "100.64.0.1",
      username: null,
      port: 2222,
    });
  });
});

describe("formatDesktopSshTarget", () => {
  const target = { alias: "devbox", username: "root", hostname: "::1", port: 2222 };

  it("brackets an IPv6 host when a port is shown", () => {
    expect(formatDesktopSshTarget(target)).toBe("root@[::1]:2222");
    expect(
      parseManualDesktopSshTarget({ host: formatDesktopSshTarget(target), username: "", port: "" }),
    ).toMatchObject({ username: "root", hostname: "::1", port: 2222 });
  });

  it("leaves IPv6 without a port and named hosts unchanged", () => {
    expect(formatDesktopSshTarget({ ...target, username: null, port: null })).toBe("::1");
    expect(formatDesktopSshTarget({ ...target, hostname: "devbox" })).toBe("root@devbox:2222");
  });
});

describe("resolveTailscaleServeBaseUrl", () => {
  it.each([
    ["https://host.tail.ts.net:441/", 443, "https://host.tail.ts.net"],
    ["https://host.tail.ts.net:441/", 444, "https://host.tail.ts.net:444"],
  ] as const)("previews %s on port %i", (httpBaseUrl, port, expected) => {
    expect(resolveTailscaleServeBaseUrl({ httpBaseUrl }, port, true)).toBe(expected);
  });

  it("returns null without a pending endpoint", () => {
    expect(resolveTailscaleServeBaseUrl(null, 443, true)).toBeNull();
  });

  it.each([
    ["https://host.tail.ts.net:441/", 0, false],
    ["not a URL", 443, true],
  ] as const)("preserves %s when port %i cannot be previewed", (httpBaseUrl, port, isPortValid) => {
    expect(resolveTailscaleServeBaseUrl({ httpBaseUrl }, port, isPortValid)).toBe(httpBaseUrl);
  });
});

const baseWslState: DesktopWslState = {
  enabled: false,
  distro: null,
  available: true,
  wslOnly: true,
  distros: [],
  preflightError: null,
};

describe("applyWslEnableSelection", () => {
  it("clears WSL-only and updates the distro before enabling both backends", async () => {
    const calls: Array<string> = [];
    let persistedWslOnly = true;
    let persistedDistro: string | null = "Ubuntu";
    const setWslDistro = vi.fn(async (distro: string | null) => {
      calls.push(`setWslDistro:${distro ?? "default"}`);
      persistedDistro = distro;
      return { ...baseWslState, distro, wslOnly: persistedWslOnly };
    });
    const setWslBackendEnabled = vi.fn(async (enabled: boolean) => {
      calls.push(`setWslBackendEnabled:${enabled}`);
      return {
        ...baseWslState,
        enabled,
        distro: persistedDistro,
        wslOnly: persistedWslOnly,
      };
    });
    const setWslOnly = vi.fn(async (enabled: boolean) => {
      calls.push(`setWslOnly:${enabled}`);
      persistedWslOnly = enabled;
      return { ...baseWslState, distro: persistedDistro, wslOnly: enabled };
    });

    const state = await applyWslEnableSelection({
      bridge: { setWslDistro, setWslBackendEnabled, setWslOnly },
      mode: "both",
      nextDistro: "Debian",
      persistedDistro: "Ubuntu",
    });

    expect(calls).toEqual(["setWslOnly:false", "setWslDistro:Debian", "setWslBackendEnabled:true"]);
    expect(state).toMatchObject({ enabled: true, distro: "Debian", wslOnly: false });
  });
});

describe("isServerNetworkAccessible", () => {
  const served = [{ kind: "tailnet", httpBaseUrl: "https://host.example.ts.net:8443/" }] as const;
  it.each([
    { authPolicy: "remote-reachable", directEndpoints: undefined, expected: true },
    { authPolicy: "loopback-browser", directEndpoints: undefined, expected: false },
    { authPolicy: "loopback-browser", directEndpoints: [], expected: false },
    { authPolicy: "loopback-browser", directEndpoints: served, expected: true },
    { authPolicy: null, directEndpoints: served, expected: false },
  ] as const)("$authPolicy with $directEndpoints.length endpoints", (row) => {
    expect(isServerNetworkAccessible(row)).toBe(row.expected);
  });
});

describe("resolveLocalVersionStatusLabel", () => {
  const baseState: DesktopUpdateState = {
    enabled: true,
    status: "up-to-date",
    currentVersion: "0.1.16",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: null,
    downloadedVersion: null,
    downloadPercent: null,
    checkedAt: "2026-12-17T00:00:00.000Z",
    message: null,
    errorContext: null,
    canRetry: false,
    releaseNotes: [],
    omittedReleaseCount: 0,
  };

  it.each([
    { errorContext: "check", availableVersion: null, expected: "Could not check for updates" },
    { errorContext: "download", availableVersion: null, expected: "Update failed" },
    { errorContext: "download", availableVersion: "0.1.17", expected: "Update 0.1.17 available" },
  ] as const)("labels a failed $errorContext with $availableVersion", (row) => {
    expect(
      resolveLocalVersionStatusLabel({
        ...baseState,
        status: "error",
        errorContext: row.errorContext,
        availableVersion: row.availableVersion,
        canRetry: row.availableVersion !== null,
      }),
    ).toBe(row.expected);
  });
});
