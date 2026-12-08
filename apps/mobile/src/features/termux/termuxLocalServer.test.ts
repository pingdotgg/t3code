import type { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
vi.mock("expo", () => ({ requireOptionalNativeModule: () => null }));
vi.mock("../../state/use-remote-environment-registry", () => ({
  pairEnvironment: vi.fn(async () => ({ ok: true, error: null })),
}));

import type { SavedRemoteConnection } from "../../lib/connection";
import {
  buildLocalT3ServerOrigin,
  hasSavedLocalhostConnection,
  isLoopbackOriginUrl,
  parsePairingCreateOutput,
} from "./termuxLocalServer";
import { buildTermuxT3PairingCommand, buildTermuxT3ServerLaunchCommand } from "./termuxPtyBridgeScript";

function makeSavedConnection(overrides: Partial<SavedRemoteConnection> = {}): SavedRemoteConnection {
  return {
    environmentId: "env-1" as EnvironmentId,
    environmentLabel: "localhost",
    pairingUrl: "http://127.0.0.1:3773/pair#token=abc",
    displayUrl: "http://127.0.0.1:3773",
    httpBaseUrl: "http://127.0.0.1:3773",
    wsBaseUrl: "ws://127.0.0.1:3773",
    bearerToken: "tok",
    ...overrides,
  };
}

describe("termuxLocalServer", () => {
  it("recognizes loopback origins matching the target port", () => {
    expect(isLoopbackOriginUrl("http://127.0.0.1:3773", 3773)).toBe(true);
    expect(isLoopbackOriginUrl("http://localhost:3773/", 3773)).toBe(true);
    expect(isLoopbackOriginUrl("127.0.0.1:3773", 3773)).toBe(true);
    expect(isLoopbackOriginUrl("http://127.0.0.1:4000", 3773)).toBe(false);
    expect(isLoopbackOriginUrl("https://example.com:3773", 3773)).toBe(false);
  });

  it("detects existing localhost connections by environmentId or loopback URL", () => {
    const local = makeSavedConnection();
    const remote = makeSavedConnection({
      environmentId: "env-remote" as EnvironmentId,
      displayUrl: "https://my-mac.ts.net",
      httpBaseUrl: "https://my-mac.ts.net",
      wsBaseUrl: "wss://my-mac.ts.net",
    });

    expect(hasSavedLocalhostConnection({ [local.environmentId]: local }, { port: 3773 })).toBe(true);
    expect(hasSavedLocalhostConnection({ [remote.environmentId]: remote }, { port: 3773 })).toBe(
      false,
    );
    expect(
      hasSavedLocalhostConnection(
        { [remote.environmentId]: remote },
        { environmentId: "env-remote" as EnvironmentId, port: 3773 },
      ),
    ).toBe(true);
  });

  it("parses JSON output from `t3 auth pairing create --json` even with leading log lines", () => {
    const origin = buildLocalT3ServerOrigin(3773);
    const noisyStdout = [
      "notice: reading userdata",
      JSON.stringify(
        {
          id: "pair-1",
          credential: "secret-code-123",
          pairUrl: "http://127.0.0.1:3773/pair#token=secret-code-123",
        },
        null,
        2,
      ),
    ].join("\n");

    expect(parsePairingCreateOutput(noisyStdout, origin)).toEqual({
      id: "pair-1",
      credential: "secret-code-123",
      pairUrl: "http://127.0.0.1:3773/pair#token=secret-code-123",
    });

    const credentialOnly = JSON.stringify({ credential: "fallback-token" });
    expect(parsePairingCreateOutput(credentialOnly, origin)).toEqual({
      id: null,
      credential: "fallback-token",
      pairUrl: "http://127.0.0.1:3773/#token=fallback-token",
    });

    expect(parsePairingCreateOutput("not json", origin)).toBeNull();
  });

  it("builds Termux commands for starting `t3 serve` and minting pairing JSON", () => {
    const launch = buildTermuxT3ServerLaunchCommand({ port: 3773 });
    expect(launch.background).toBe(true);
    expect(launch.waitForResult).toBe(false);
    expect(launch.arguments?.[1]).toContain("run_t3 serve --host 127.0.0.1 --port 3773");
    expect(launch.arguments?.[1]).toContain("$HOME/.local/bin");

    const pair = buildTermuxT3PairingCommand({
      origin: "http://127.0.0.1:3773",
      label: "Android (Termux)",
    });
    expect(pair.background).toBe(true);
    expect(pair.waitForResult).toBe(true);
    expect(pair.arguments?.[1]).toContain("auth pairing create");
    expect(pair.arguments?.[1]).toContain("--base-url 'http://127.0.0.1:3773'");
    expect(pair.arguments?.[1]).toContain("--json");
  });
});
