import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { resolvePrimaryEnvironmentHttpUrl } from ".";
import { readPrimaryEnvironmentTarget } from "./target";

function installTestBrowser(url: string) {
  vi.stubGlobal("window", {
    location: new URL(url),
    history: {
      replaceState: vi.fn(),
    },
  });
}

describe("environmentBootstrap", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    installTestBrowser("http://localhost/");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("uses https descriptor urls when the primary environment uses wss", () => {
    vi.stubEnv("VITE_HTTP_URL", "https://remote.example.com");
    vi.stubEnv("VITE_WS_URL", "wss://remote.example.com");

    expect(resolvePrimaryEnvironmentHttpUrl("/.well-known/t3/environment")).toBe(
      "https://remote.example.com/.well-known/t3/environment",
    );
  });

  it("uses the web build's mount for the primary HTTP and WebSocket endpoints", () => {
    installTestBrowser("https://code.example.com/t3/team/pair");
    vi.stubEnv("BASE_URL", "/t3/team/");

    expect(resolvePrimaryEnvironmentHttpUrl("/.well-known/t3/environment")).toBe(
      "https://code.example.com/t3/team/.well-known/t3/environment",
    );
    expect(readPrimaryEnvironmentTarget()?.target.wsBaseUrl).toBe(
      "wss://code.example.com/t3/team/ws",
    );
  });
});
