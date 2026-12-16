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
} from "./tunnelProviders.ts";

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
    const json = { armed: false };
    expect(
      readZrokUrl(
        json,
        '{"msg":"access your zrok share at the following endpoints:\\n https://x.share.zrok.io"}',
      ),
    ).toBe("https://x.share.zrok.io");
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
  it("points every provider at loopback", () => {
    expect(foregroundTunnelCommand({ provider: "cloudflared" }, 3773).candidates[0]?.args).toEqual([
      "tunnel",
      "--no-autoupdate",
      "--url",
      "http://127.0.0.1:3773",
    ]);
    const zrok = (name?: string) =>
      foregroundTunnelCommand({ provider: "zrok", ...(name === undefined ? {} : { name }) }, 3773)
        .candidates;
    expect(zrok()).toEqual([
      { executable: "zrok", args: ["share", "public", "http://127.0.0.1:3773", "--headless"] },
      { executable: "zrok2", args: ["share", "public", "http://127.0.0.1:3773", "--headless"] },
    ]);
    // zrok 2 has no `share reserved`: a name made with `zrok2 create name` is shared with -n.
    expect(zrok("hooks")).toEqual([
      { executable: "zrok", args: ["share", "reserved", "hooks", "--headless"] },
      {
        executable: "zrok2",
        args: [
          "share",
          "public",
          "http://127.0.0.1:3773",
          "--name-selection",
          "public:hooks",
          "--headless",
        ],
      },
    ]);
    expect(
      foregroundTunnelCommand({ provider: "ngrok", name: "me.ngrok-free.app" }, 3773).candidates[0]
        ?.args,
    ).toEqual([
      "http",
      "3773",
      "--log",
      "stdout",
      "--log-format",
      "json",
      "--url",
      "me.ngrok-free.app",
    ]);
  });

  it("turns Funnel on at 8443 and off on that port only", () => {
    expect(funnelOnArgs({ provider: "tailscale-funnel" }, 3773)).toEqual([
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
