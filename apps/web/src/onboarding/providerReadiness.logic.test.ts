import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  getOnboardingProviderState,
  resolveOnboardingProviderLoginCommand,
  resolveProviderTerminalCommand,
} from "./providerReadiness.logic";

const readyCodex: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "unknown" },
  checkedAt: "2026-08-23T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

describe("getOnboardingProviderState", () => {
  it("treats authenticated providers as ready only when their provider status is ready", () => {
    expect(getOnboardingProviderState({ ...readyCodex, auth: { status: "authenticated" } })).toBe(
      "ready",
    );
    expect(
      getOnboardingProviderState({
        ...readyCodex,
        auth: { status: "authenticated" },
        status: "error",
      }),
    ).toBe("attention");
    expect(
      getOnboardingProviderState({
        ...readyCodex,
        auth: { status: "authenticated" },
        status: "warning",
      }),
    ).toBe("attention");
  });

  it("offers sign-in only when the server reports an authentication failure", () => {
    expect(
      getOnboardingProviderState({
        ...readyCodex,
        status: "error",
        auth: { status: "unauthenticated" },
      }),
    ).toBe("signIn");
    expect(getOnboardingProviderState({ ...readyCodex, status: "error" })).toBe("attention");
    expect(getOnboardingProviderState({ ...readyCodex, status: "warning" })).toBe("attention");
  });

  it("offers installation only when an enabled provider is missing", () => {
    expect(getOnboardingProviderState({ ...readyCodex, installed: false, status: "error" })).toBe(
      "install",
    );
  });
});

describe("resolveOnboardingProviderLoginCommand", () => {
  it("quotes a Codex path with spaces for PowerShell", () => {
    expect(
      resolveOnboardingProviderLoginCommand(
        readyCodex,
        {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [ProviderInstanceId.make("codex")]: {
              driver: ProviderDriverKind.make("codex"),
              config: {
                binaryPath: "C:\\Program Files\\Codex & Tools\\codex.exe",
              },
            },
          },
        },
        "windows",
      ),
    ).toBe("& 'C:\\Program Files\\Codex & Tools\\codex.exe' login");
  });

  it.each([
    ["a control character", "x\u0003id\r", "darwin"],
    ["a curly quote PowerShell ends a string at", "C:\\x\u2019; evil", "windows"],
  ] as const)("types the default command when the binary path holds %s", (_, binaryPath, os) => {
    expect(
      resolveOnboardingProviderLoginCommand(
        readyCodex,
        {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [ProviderInstanceId.make("codex")]: {
              driver: ProviderDriverKind.make("codex"),
              config: { binaryPath },
            },
          },
        },
        os,
      ),
    ).toBe("codex login");
  });

  it("keeps a curly quote in a POSIX binary path, which only PowerShell treats as a quote", () => {
    expect(
      resolveOnboardingProviderLoginCommand(
        readyCodex,
        {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [ProviderInstanceId.make("codex")]: {
              driver: ProviderDriverKind.make("codex"),
              config: { binaryPath: "/opt/O\u2019Brien/codex" },
            },
          },
        },
        "darwin",
      ),
    ).toBe("'/opt/O\u2019Brien/codex' login");
  });
});

describe("resolveProviderTerminalCommand", () => {
  const missing = (driver: string, extra: Partial<ServerProvider> = {}): ServerProvider => ({
    ...readyCodex,
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    installed: false,
    status: "error",
    ...extra,
  });

  it.each([
    [
      "kiro",
      "windows",
      {},
      `powershell -ExecutionPolicy ByPass -c "irm 'https://cli.kiro.dev/install.ps1' | iex"`,
    ],
    ["fx", "windows", {}, null],
    ["antigravity", "linux", { setup: { canAuthenticate: true, canInstall: true } }, null],
    ["constructor", "darwin", {}, null],
    ["opencode", "darwin", { availability: "unavailable" }, null],
    ["claudeAgent", "darwin", { status: "warning", auth: { status: "unknown" } }, null],
  ] as const)("installs a missing %s on %s", (driver, platform, extra, expected) => {
    expect(
      resolveProviderTerminalCommand(missing(driver, extra), DEFAULT_SERVER_SETTINGS, platform),
    ).toBe(expected);
  });
});
