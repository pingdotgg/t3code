import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { signsInByTerminal } from "./forkProviderLoginCommands";
import { resolveOnboardingProviderLoginCommand } from "./providerReadiness.logic";

const provider = (driver: string): ServerProvider => ({
  instanceId: ProviderInstanceId.make(driver),
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "warning",
  auth: { status: "unauthenticated" },
  checkedAt: "2026-12-13T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
});
const withBinary = (driver: string, binaryPath: string): ServerSettings => ({
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    [ProviderInstanceId.make(driver)]: {
      driver: ProviderDriverKind.make(driver),
      config: { binaryPath },
    },
  },
});

describe("resolveOnboardingProviderLoginCommand (fork): agents signed in on their own machine", () => {
  it.each([
    ["muse", "muse login"],
    ["kiro", "kiro-cli login"],
    ["fx", "fx login"],
    // Pi signs in inside its own session, with /login.
    ["pi", "pi"],
  ])("types %s's sign-in command", (driver, command) => {
    expect(
      resolveOnboardingProviderLoginCommand(provider(driver), DEFAULT_SERVER_SETTINGS, "darwin"),
    ).toBe(command);
  });

  it("uses the instance's own binary, quoted for the machine's shell", () => {
    expect(
      resolveOnboardingProviderLoginCommand(
        provider("kiro"),
        withBinary("kiro", "/opt/kiro tools/kiro-cli"),
        "linux",
      ),
    ).toBe("'/opt/kiro tools/kiro-cli' login");
    expect(
      resolveOnboardingProviderLoginCommand(
        provider("muse"),
        withBinary("muse", "C:\\Muse Code\\muse.exe"),
        "windows",
      ),
    ).toBe("& 'C:\\Muse Code\\muse.exe' login");
  });

  it("types nothing for an agent with no sign-in command", () => {
    expect(
      resolveOnboardingProviderLoginCommand(
        provider("opencode"),
        DEFAULT_SERVER_SETTINGS,
        "darwin",
      ),
    ).toBeNull();
  });
});

describe("signsInByTerminal", () => {
  it("is the agents that sign in only by a command on their own machine", () => {
    expect(["pi", "muse", "kiro", "fx"].map(signsInByTerminal)).toEqual([true, true, true, true]);
    // Claude and Codex sign in from the card's own flow; OpenCode has no sign-in.
    expect(["claudeAgent", "codex", "opencode"].map(signsInByTerminal)).toEqual([
      false,
      false,
      false,
    ]);
  });
});
