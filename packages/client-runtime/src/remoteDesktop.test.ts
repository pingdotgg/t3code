import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  BearerConnectionTarget,
  type ConnectionTarget,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
} from "./connection/model.ts";
import {
  canUseRemoteDesktop,
  remoteDesktopAvailability,
  type RemoteDesktopInput,
} from "./remoteDesktop.ts";

const base = { environmentId: EnvironmentId.make("environment-1"), label: "Desk" };
const bearer = new BearerConnectionTarget({ ...base, connectionId: "saved" });
const config = (remoteDesktop: boolean | undefined, enabled: boolean) => ({
  environment: { capabilities: remoteDesktop === undefined ? {} : { remoteDesktop } },
  settings: { remoteDesktop: enabled },
});
const input = (
  target: ConnectionTarget,
  httpBaseUrl: string,
  overrides: Partial<RemoteDesktopInput> = {},
): RemoteDesktopInput => ({
  connection: { target, httpBaseUrl },
  config: config(true, true),
  canOperateTerminal: true,
  ...overrides,
});

describe("remote desktop availability", () => {
  it("is offered only from another machine", () => {
    const primary = (httpBaseUrl: string) =>
      new PrimaryConnectionTarget({ ...base, httpBaseUrl, wsBaseUrl: httpBaseUrl });
    const local = "http://127.0.0.1:3773/";
    // The desktop app's own server, and a browser opened on the host.
    expect(remoteDesktopAvailability(input(primary(local), local))).toBe("local");
    // Every machine that opens one of these addresses reaches itself.
    for (const address of [
      "http://localhost:3773/",
      "http://work.localhost:3773/",
      "http://[::1]:3773/",
      "http://[::ffff:127.0.0.1]:3773/",
      "http://0.0.0.0:3773/",
    ]) {
      expect(remoteDesktopAvailability(input(bearer, address)), address).toBe("local");
    }
    // `t3` served to a browser on another machine is a primary environment too.
    const tailnet = "https://desk.tail1234.ts.net/";
    expect(canUseRemoteDesktop(input(primary(tailnet), tailnet))).toBe(true);
    expect(canUseRemoteDesktop(input(bearer, "http://192.168.1.10:3773/"))).toBe(true);
    // SSH and T3 Connect reach the host through an address that says nothing about it.
    const ssh = new SshConnectionTarget({ ...base, connectionId: "ssh" });
    expect(canUseRemoteDesktop(input(ssh, local))).toBe(true);
    expect(canUseRemoteDesktop(input(new RelayConnectionTarget(base), local))).toBe(true);
  });

  it("names the first thing in the way", () => {
    const remote = (overrides: Partial<RemoteDesktopInput>) =>
      remoteDesktopAvailability(input(bearer, "https://desk.example.com/", overrides));
    expect(remote({ connection: null })).toBe("disconnected");
    expect(remote({ config: null })).toBe("disconnected");
    expect(remote({ config: config(undefined, true) })).toBe("outdated");
    expect(remote({ config: config(false, true) })).toBe("unsupported");
    expect(remote({ config: config(true, false) })).toBe("off");
    expect(remote({ canOperateTerminal: false })).toBe("forbidden");
  });
});
