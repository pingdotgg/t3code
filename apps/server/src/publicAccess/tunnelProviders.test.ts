import { describe, expect, it } from "vite-plus/test";

import {
  foregroundTunnelCommand,
  funnelOffArgs,
  funnelOnArgs,
  funnelUrlFor,
  parseFunnelUrl,
  parseTunnelUrl,
  readZrokUrl,
  tunnelUrlIsStable,
  validatePublicAccess,
} from "./tunnelProviders.ts";

const local = { host: "127.0.0.1", port: 3773 };

describe("tunnel output parsers", () => {
  it("reads the cloudflared quick tunnel banner", () => {
    const banner = [
      "2026-12-16T11:46:54Z INF Requesting new quick Tunnel on trycloudflare.com...",
      "2026-12-16T11:46:54Z INF |  https://senators-declared-hartford-few.trycloudflare.com                                  |",
    ];
    expect(parseTunnelUrl("cloudflared", banner[0]!)).toBeNull();
    expect(parseTunnelUrl("cloudflared", banner[1]!)).toBe(
      "https://senators-declared-hartford-few.trycloudflare.com",
    );
    expect(
      parseTunnelUrl(
        "cloudflared",
        '2026-12-16T11:46:55Z ERR failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel": dial tcp: lookup api.trycloudflare.com: no such host',
      ),
    ).toBeNull();
  });

  it("reads the ngrok started-tunnel log line only", () => {
    const started =
      '{"addr":"http://localhost:3773","lvl":"info","msg":"started tunnel","name":"command_line","obj":"tunnels","url":"https://my-name.ngrok-free.app"}';
    const other = '{"lvl":"info","msg":"client session established","obj":"tunnels.session"}';
    expect(parseTunnelUrl("ngrok", started)).toBe("https://my-name.ngrok-free.app");
    expect(parseTunnelUrl("ngrok", other)).toBeNull();
    expect(parseTunnelUrl("ngrok", "not json")).toBeNull();
  });

  it("reads the zrok endpoint after its marker, ignoring other URLs", () => {
    const state = { armed: false };
    expect(readZrokUrl(state, "INFO see https://docs.zrok.io for help")).toBeNull();
    expect(
      readZrokUrl(state, "INFO access your zrok share at the following endpoints:"),
    ).toBeNull();
    expect(readZrokUrl(state, " https://abc123xyz.share.zrok.io")).toBe(
      "https://abc123xyz.share.zrok.io",
    );
    // zrok 1 `share reserved` prints the reserved name's endpoint the same way.
    const reserved = { armed: false };
    expect(
      readZrokUrl(
        reserved,
        "[   0.412]    INFO main.(*shareReservedCommand).run: access your zrok share at the following endpoints:\n https://hooks.share.zrok.io",
      ),
    ).toBe("https://hooks.share.zrok.io");
    const json = { armed: false };
    expect(
      readZrokUrl(
        json,
        '{"msg":"access your zrok share at the following endpoints:\\n https://x.share.zrok.io"}',
      ),
    ).toBe("https://x.share.zrok.io");
    // zrok 2.0 prints the host with no scheme (checked against 2.0.12).
    const bare = { armed: false };
    expect(
      readZrokUrl(
        bare,
        '{"level":"INFO","msg":"access your zrok share at the following endpoints:\\n tqa5u0qtjwbv.shares.zrok.io"}',
      ),
    ).toBe("https://tqa5u0qtjwbv.shares.zrok.io");
    // The host alone on the following line, maybe coloured; a version number is not a host.
    const nextLine = { armed: false };
    readZrokUrl(nextLine, "INFO access your zrok share at the following endpoints:");
    expect(readZrokUrl(nextLine, "2.0.12")).toBeNull();
    expect(readZrokUrl(nextLine, "\u001b[32m tqa5u0qtjwbv.shares.zrok.io\u001b[0m")).toBe(
      "https://tqa5u0qtjwbv.shares.zrok.io",
    );
  });

  it("reads the Funnel URL", () => {
    const output = `
Available on the internet:

https://my-mac.tail1234.ts.net:8443/
|-- / proxy http://127.0.0.1:3773
`;
    expect(parseFunnelUrl(output)).toBe("https://my-mac.tail1234.ts.net:8443");
    expect(parseFunnelUrl("Funnel is not enabled on your tailnet.")).toBeNull();
    expect(funnelUrlFor("my-mac.tail1234.ts.net", 443)).toBe("https://my-mac.tail1234.ts.net");
    expect(funnelUrlFor("my-mac.tail1234.ts.net", 8443)).toBe(
      "https://my-mac.tail1234.ts.net:8443",
    );
  });
});

describe("tunnel commands", () => {
  it("points every provider at the server's loopback address", () => {
    expect(foregroundTunnelCommand({ provider: "cloudflared" }, local).candidates[0]?.args).toEqual(
      ["tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:3773"],
    );
    const zrok = (name?: string) =>
      foregroundTunnelCommand({ provider: "zrok", ...(name === undefined ? {} : { name }) }, local)
        .candidates;
    // `zrok2` first: installed beside it, `zrok` is usually zrok 1.
    expect(zrok()).toEqual([
      { executable: "zrok2", args: ["share", "public", "http://127.0.0.1:3773", "--headless"] },
      { executable: "zrok", args: ["share", "public", "http://127.0.0.1:3773", "--headless"] },
    ]);
    // zrok 2 has no `share reserved`: a name made with `zrok create name` is shared with --name-selection.
    const named = [
      "share",
      "public",
      "http://127.0.0.1:3773",
      "--name-selection",
      "public:hooks",
      "--headless",
    ];
    expect(zrok("hooks")).toEqual([
      { executable: "zrok2", args: named },
      { executable: "zrok", args: named },
    ]);
    expect(
      foregroundTunnelCommand(
        { provider: "ngrok", name: "me.ngrok-free.app" },
        { host: "[::1]", port: 3773 },
      ).candidates[0]?.args,
    ).toEqual([
      "http",
      "http://[::1]:3773",
      "--log",
      "stdout",
      "--log-format",
      "json",
      "--url",
      "me.ngrok-free.app",
    ]);
  });

  it("turns Funnel on at 8443 and off on that port only", () => {
    expect(funnelOnArgs({ provider: "tailscale-funnel" }, local)).toEqual([
      "funnel",
      "--bg",
      "--https=8443",
      "http://127.0.0.1:3773",
    ]);
    expect(funnelOffArgs(8443)).toEqual(["funnel", "--https=8443", "off"]);
  });

  it("knows which URLs are stable", () => {
    expect(tunnelUrlIsStable({ provider: "cloudflared" })).toBe(false);
    expect(tunnelUrlIsStable({ provider: "zrok" })).toBe(false);
    expect(tunnelUrlIsStable({ provider: "zrok", name: "hooks" })).toBe(true);
    expect(tunnelUrlIsStable({ provider: "tailscale-funnel" })).toBe(true);
  });
});

describe("validatePublicAccess", () => {
  it.each([
    [{ tunnel: { provider: "zrok", name: "hooks" } }, true],
    [{ tunnel: { provider: "zrok", name: "public:hooks" } }, true],
    [{ tunnel: { provider: "zrok", name: "a:b:c" } }, false],
    [{ tunnel: { provider: "ngrok", name: "ns:me.ngrok.app" } }, false],
    [{ tunnel: { provider: "ngrok", name: "me ngrok" } }, false],
    [{ tunnel: { provider: "tailscale-funnel", port: 10000 } }, true],
    [{ tunnel: { provider: "tailscale-funnel", port: 443 } }, false],
    [{ url: "https://hooks.example.com/path" }, false],
  ] as const)("%j is valid: %s", (value, valid) => {
    expect(validatePublicAccess(value) === null).toBe(valid);
  });
});
