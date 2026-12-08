import { terminalOutputText } from "@t3tools/client-runtime/state/terminal";
import { describe, expect, it } from "vite-plus/test";

import {
  buildTermuxBridgeLaunchCommand,
  buildTermuxT3ServerLaunchCommand,
  TERMUX_BASH_PATH,
  TERMUX_HOME,
  TERMUX_PYTHON_PATH,
} from "./termuxPtyBridgeScript";
import {
  appendLocalTermuxOutput,
  buildTermuxBridgeHealthUrl,
  buildTermuxBridgeShutdownUrl,
  buildTermuxBridgeWsUrl,
  clearLocalTermuxOutput,
  createLocalTermuxBufferState,
  createTermuxBridgeToken,
  encodeTermuxInputMessage,
  encodeTermuxResizeMessage,
  parseTermuxServerMessage,
} from "./termuxShellProtocol";

describe("termuxShellProtocol", () => {
  it("generates distinct 48-character hex tokens", () => {
    const first = createTermuxBridgeToken();
    const second = createTermuxBridgeToken();

    expect(first).toMatch(/^[0-9a-f]{48}$/);
    expect(second).toMatch(/^[0-9a-f]{48}$/);
    expect(first).not.toBe(second);
  });

  it("builds localhost health, shutdown, and clamped WebSocket URLs", () => {
    expect(buildTermuxBridgeHealthUrl(47321, "abc+123")).toBe(
      "http://127.0.0.1:47321/health?token=abc%2B123",
    );
    expect(buildTermuxBridgeShutdownUrl(47321, "abc+123")).toBe(
      "http://127.0.0.1:47321/shutdown?token=abc%2B123",
    );

    const wsUrl = new URL(
      buildTermuxBridgeWsUrl({
        port: 47321,
        token: "tok",
        cols: 999,
        rows: 1,
        cwd: "/data/data/com.termux/files/home/project",
      }),
    );
    expect(wsUrl.protocol).toBe("ws:");
    expect(wsUrl.hostname).toBe("127.0.0.1");
    expect(wsUrl.port).toBe("47321");
    expect(wsUrl.pathname).toBe("/ws");
    expect(wsUrl.searchParams.get("token")).toBe("tok");
    expect(wsUrl.searchParams.get("cols")).toBe("400");
    expect(wsUrl.searchParams.get("rows")).toBe("4");
    expect(wsUrl.searchParams.get("cwd")).toBe("/data/data/com.termux/files/home/project");
  });

  it("encodes input and clamped resize frames", () => {
    expect(JSON.parse(encodeTermuxInputMessage("ls -la\r"))).toEqual({
      type: "input",
      data: "ls -la\r",
    });
    expect(JSON.parse(encodeTermuxResizeMessage(2, 999))).toEqual({
      type: "resize",
      cols: 10,
      rows: 200,
    });
  });

  it("parses valid server messages and rejects malformed payloads", () => {
    expect(
      parseTermuxServerMessage(JSON.stringify({ type: "ready", pid: 42, cols: 80, rows: 24 })),
    ).toEqual({ type: "ready", pid: 42, cols: 80, rows: 24 });
    expect(parseTermuxServerMessage(JSON.stringify({ type: "output", data: "hi\r\n" }))).toEqual({
      type: "output",
      data: "hi\r\n",
    });
    expect(parseTermuxServerMessage(JSON.stringify({ type: "exit", code: 0 }))).toEqual({
      type: "exit",
      code: 0,
    });
    expect(parseTermuxServerMessage(JSON.stringify({ type: "pong" }))).toEqual({ type: "pong" });
    expect(parseTermuxServerMessage("not-json")).toBeNull();
    expect(parseTermuxServerMessage(JSON.stringify({ type: "output", data: 123 }))).toBeNull();
    expect(parseTermuxServerMessage(123)).toBeNull();
  });

  it("appends and clears local terminal output state", () => {
    const seeded = createLocalTermuxBufferState();
    const withOutput = appendLocalTermuxOutput(seeded, "hello termux\r\n");
    expect(withOutput.version).toBe(1);
    expect(withOutput.status).toBe("running");
    expect(terminalOutputText(withOutput.output)).toContain("hello termux");

    const cleared = clearLocalTermuxOutput(withOutput);
    expect(terminalOutputText(cleared.output)).toBe("");
  });

  it("builds invisible background RUN_COMMAND payloads for bridge and local T3 server", () => {
    const bridgeCmd = buildTermuxBridgeLaunchCommand({
      port: 47321,
      token: "tok'123",
      idleTimeoutSeconds: 600,
    });
    expect(bridgeCmd.commandPath).toBe(TERMUX_BASH_PATH);
    expect(bridgeCmd.background).toBe(true);
    expect(bridgeCmd.waitForResult).toBe(false);
    expect(bridgeCmd.workdir).toBe(TERMUX_HOME);
    expect(bridgeCmd.arguments?.[0]).toBe("-lc");
    expect(bridgeCmd.arguments?.[1]).toContain(TERMUX_PYTHON_PATH);
    expect(bridgeCmd.arguments?.[1]).toContain("47321");
    expect(bridgeCmd.arguments?.[1]).toContain("'tok'\"'\"'123'");

    const serverCmd = buildTermuxT3ServerLaunchCommand({ port: 3773 });
    expect(serverCmd.commandPath).toBe(TERMUX_BASH_PATH);
    expect(serverCmd.background).toBe(true);
    expect(serverCmd.waitForResult).toBe(false);
    expect(serverCmd.arguments?.[1]).toContain("serve --host 127.0.0.1 --port 3773");
  });
});
