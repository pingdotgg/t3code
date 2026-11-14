import { describe, expect, it } from "vite-plus/test";

import {
  deriveAuthClientMetadata,
  isDirectRouteRequest,
  isTailscalePeerRequest,
  resolveSessionCookieName,
} from "./utils.ts";

describe("deriveAuthClientMetadata", () => {
  it("labels Electron user agents as Electron instead of Chrome", () => {
    const metadata = deriveAuthClientMetadata({
      request: {
        headers: {
          "user-agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) t2code/0.0.15 Chrome/136.0.7103.93 Electron/36.3.2 Safari/537.36",
        },
        source: {
          remoteAddress: "::ffff:127.0.0.1",
        },
      } as never,
    });

    expect(metadata).toMatchObject({
      browser: "Electron",
      deviceType: "desktop",
      ipAddress: "127.0.0.1",
      os: "macOS",
    });
  });

  it("records the forwarded client address of a request proxied by Tailscale Serve", () => {
    const metadata = deriveAuthClientMetadata({
      request: {
        headers: {
          "x-forwarded-for": "100.64.0.2",
          "x-forwarded-host": "host-a.tailnet-name.ts.net",
          "x-forwarded-proto": "https",
        },
        source: { remoteAddress: "127.0.0.1" },
      } as never,
    });

    expect(metadata.ipAddress).toBe("100.64.0.2");

    const direct = deriveAuthClientMetadata({
      request: {
        headers: { "x-forwarded-for": "100.64.0.2" },
        source: { remoteAddress: "192.168.1.20" },
      } as never,
    });
    expect(direct.ipAddress).toBe("192.168.1.20");
  });

  it.each([
    [
      "Edge on Android",
      "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Mobile Safari/537.36 EdgA/129.0.0.0",
      "Edge",
    ],
    [
      "Edge on iOS",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 EdgiOS/129.0.2792.84 Mobile/15E148 Safari/605.1.15",
      "Edge",
    ],
    [
      "Firefox on iOS",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/131.0 Mobile/15E148 Safari/605.1.15",
      "Firefox",
    ],
    [
      "Opera on iOS",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 OPiOS/5.0.0 Mobile/15E148 Safari/605.1.15",
      "Opera",
    ],
  ])("labels %s by its own browser token", (_name, userAgent, browser) => {
    const metadata = deriveAuthClientMetadata({
      request: { headers: { "user-agent": userAgent }, source: {} } as never,
    });

    expect(metadata.browser).toBe(browser);
  });

  it("applies client-presented display identity without replacing transport metadata", () => {
    const metadata = deriveAuthClientMetadata({
      request: {
        headers: {
          "user-agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/136.0.7103.93 Electron/36.3.2 Safari/537.36",
        },
        source: {
          remoteAddress: "::ffff:192.168.213.72",
        },
      } as never,
      presented: {
        label: "T2 Code Mobile",
        deviceType: "mobile",
        os: "iOS",
      },
    });

    expect(metadata).toMatchObject({
      label: "T2 Code Mobile",
      browser: "Electron",
      deviceType: "mobile",
      ipAddress: "192.168.213.72",
      os: "iOS",
    });
    expect(metadata.userAgent).toContain("Electron/36.3.2");
  });
});

describe("isDirectRouteRequest", () => {
  it.each([
    { route: "this machine", peer: "127.0.0.1", headers: {}, direct: true },
    {
      route: "a tailnet peer",
      peer: "100.101.102.103",
      headers: {},
      direct: true,
      tailscalePeer: true,
    },
    {
      route: "a tailnet IPv6 peer",
      peer: "fd7a:115c:a1e0::1",
      headers: {},
      direct: true,
      tailscalePeer: true,
    },
    // The proxy's address is on the tailnet; the client behind it may not be.
    {
      route: "a proxy on another tailnet machine",
      peer: "100.101.102.103",
      headers: { "x-forwarded-for": "203.0.113.7" },
      direct: true,
    },
    {
      route: "Tailscale Serve",
      peer: "127.0.0.1",
      headers: { "x-forwarded-for": "100.101.102.103" },
      direct: true,
    },
    // cloudflared reaches the server on loopback, so only its headers show the tunnel.
    {
      route: "a T3 Connect tunnel",
      peer: "127.0.0.1",
      headers: { "x-forwarded-for": "203.0.113.7", "cf-ray": "8f1-SJC" },
      direct: false,
    },
    {
      route: "a tunnel that hides the client address",
      peer: "127.0.0.1",
      headers: { "cf-ray": "8f1-SJC" },
      direct: false,
    },
    {
      route: "a public reverse proxy",
      peer: "127.0.0.1",
      headers: { "x-forwarded-for": "203.0.113.7" },
      direct: false,
    },
    {
      route: "a local proxy that only sets Forwarded",
      peer: "127.0.0.1",
      headers: { forwarded: "for=203.0.113.7" },
      direct: false,
    },
    { route: "a LAN peer", peer: "192.168.1.20", headers: {}, direct: true },
    {
      route: "a reverse proxy on the LAN",
      peer: "192.168.1.20",
      headers: { "x-forwarded-for": "203.0.113.7" },
      direct: false,
    },
    { route: "a public peer", peer: "203.0.113.7", headers: {}, direct: false },
  ])("$route is direct: $direct", ({ peer, headers, direct, tailscalePeer = false }) => {
    const request = { headers, source: { remoteAddress: peer } } as never;
    expect(isDirectRouteRequest(request)).toBe(direct);
    // Only a peer the server sees on Tailscale itself vouches for a name the client dialed.
    expect(isTailscalePeerRequest(request)).toBe(tailscalePeer);
  });
});

describe("session cookie isolation", () => {
  it("isolates loopback web servers by port and server state", () => {
    const first = resolveSessionCookieName({
      mode: "web",
      port: 5775,
      host: "127.0.0.1",
      instanceKey: "/tmp/t2-agent-one",
      environmentId: "environment-one",
      development: true,
    });
    const second = resolveSessionCookieName({
      mode: "web",
      port: 5775,
      host: "127.0.0.1",
      instanceKey: "/tmp/t2-agent-two",
      environmentId: "environment-two",
      development: true,
    });

    expect(first).toMatch(/^t2_session_5775_[a-f0-9]{12}$/);
    expect(second).toMatch(/^t2_session_5775_[a-f0-9]{12}$/);
    expect(first).not.toBe(second);
  });

  // regression: #8085 isolate remote web session cookies
  it("isolates remote web servers by server state", () => {
    const first = resolveSessionCookieName({
      mode: "web",
      port: 3772,
      host: "192.168.1.50",
      instanceKey: "/srv/t2-one",
      environmentId: "environment-one",
      development: false,
    });
    const second = resolveSessionCookieName({
      mode: "web",
      port: 5775,
      host: "192.168.1.50",
      instanceKey: "/srv/t2-two",
      environmentId: "environment-two",
      development: false,
    });

    expect(first).toMatch(/^t2_session_[a-f0-9]{12}$/);
    expect(second).toMatch(/^t2_session_[a-f0-9]{12}$/);
    expect(first).not.toBe(second);
  });

  it("keeps a remote web server cookie stable across port changes", () => {
    const first = resolveSessionCookieName({
      mode: "web",
      port: 8080,
      host: "0.0.0.0",
      instanceKey: "/srv/t2",
      environmentId: "environment-one",
      development: false,
    });
    const second = resolveSessionCookieName({
      mode: "web",
      port: 9090,
      host: "app.example.com",
      instanceKey: "/srv/t2",
      environmentId: "environment-one",
      development: false,
    });

    expect(first).toBe(second);
  });

  it("retains desktop port scoping", () => {
    expect(
      resolveSessionCookieName({
        mode: "desktop",
        port: 3772,
        host: "127.0.0.1",
        instanceKey: "/tmp/desktop",
        environmentId: "environment-one",
        development: true,
      }),
    ).toBe("t2_session_3772");
  });

  it("isolates development servers even when they bind a wildcard host", () => {
    expect(
      resolveSessionCookieName({
        mode: "web",
        port: 5775,
        host: "0.0.0.0",
        instanceKey: "/tmp/t2-wildcard-dev",
        environmentId: "environment-one",
        development: true,
      }),
    ).toMatch(/^t2_session_5775_[a-f0-9]{12}$/);
  });

  it("classifies loopback aliases separately from remotely reachable hosts", () => {
    expect(isRemoteReachableHost(undefined)).toBe(false);
    expect(isRemoteReachableHost("localhost")).toBe(false);
    expect(isRemoteReachableHost("127.12.0.1")).toBe(false);
    expect(isRemoteReachableHost("[::1]")).toBe(false);
    expect(isRemoteReachableHost("0.0.0.0")).toBe(true);
    expect(isRemoteReachableHost("192.168.1.50")).toBe(true);
  });
});
