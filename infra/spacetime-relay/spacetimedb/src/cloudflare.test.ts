import * as NodeCrypto from "node:crypto";

import { describe, expect, it } from "vite-plus/test";

import {
  deprovisionTunnel,
  RateLimited,
  rateLimitPauseMs,
  releaseTunnel,
  tunnelNames,
} from "./cloudflare.ts";
import { jsonReply, recordingHttp } from "./testKit.ts";

const env = "c200eb206c6966a2b9a76c18692f2784cc92d319fa6b4940a6a102bf6579cc31";
const hash = (namespace: string) =>
  NodeCrypto.createHash("sha256").update(`${namespace}:${env}`).digest("hex").slice(0, 16);

describe("tunnelNames", () => {
  it("derives the hostname and tunnel name from the namespace and environment", () => {
    expect(tunnelNames("prod", "T3.Codes.", env)).toEqual({
      hostname: `prod-${hash("prod")}.t3.codes`,
      tunnel_name: `t3coderelay-managedendpoint-prod-${hash("prod")}`,
    });
  });

  it("slugs the namespace and keeps the hostname label within 63 characters", () => {
    const namespace = `Preview_${"x".repeat(80)}`;
    const { hostname, tunnel_name } = tunnelNames(namespace, "t3.codes", env);
    const [label] = hostname.split(".");
    expect(label).toMatch(/^preview-x+-[0-9a-f]{16}$/);
    expect(label!.length).toBe(63);
    expect(label!.endsWith(hash(namespace))).toBe(true);
    expect(tunnel_name).toBe(
      `t3coderelay-managedendpoint-preview-${"x".repeat(80)}-${hash(namespace)}`,
    );
  });
});

describe("Cloudflare rate limits", () => {
  const config = { api_token: "token", account_id: "acct", zone_id: "zone" };
  const target = { hostname: "h", tunnel_name: "n", origin_port: 3773, origin_host: "127.0.0.1" };

  it("pauses for Retry-After seconds, 30 s without one, and at most two minutes", () => {
    expect(rateLimitPauseMs("7")).toBe(7_000);
    for (const missing of [null, undefined, "", "soon", "-1"]) {
      expect(rateLimitPauseMs(missing)).toBe(30_000);
    }
    expect(rateLimitPauseMs("600")).toBe(120_000);
  });

  it("stops a job at its first 429 and reports how long to pause", () => {
    const { http, requests } = recordingHttp(() => ({
      ...jsonReply(429, { success: false, errors: [{ code: 971, message: "slow down" }] }),
      headers: { get: (name) => (name === "retry-after" ? "7" : null) },
    }));
    const facts = { tunnel_id: "tunnel-1", dns_record_id: "" };
    const run = () => releaseTunnel(http, config, target, facts, new Uint8Array(32));
    expect(run).toThrow(RateLimited);
    try {
      run();
    } catch (error) {
      expect((error as RateLimited).retryAfterMs).toBe(7_000);
    }
    const urls = requests.map(({ url }) => url);
    expect(urls.filter((url) => url.endsWith("/connections"))).toHaveLength(2);
    expect(urls.some((url) => !url.endsWith("/connections"))).toBe(false);
    expect(facts.tunnel_id).toBe("tunnel-1");
  });
});

describe("tearing down a tunnel a live connector holds up", () => {
  const config = { api_token: "token", account_id: "acct", zone_id: "zone" };
  const target = { hostname: "h", tunnel_name: "n", origin_port: 3773, origin_host: "127.0.0.1" };
  const secret = new Uint8Array(32).fill(7);
  const inUse = jsonReply(400, {
    success: false,
    errors: [{ code: 1022, message: "Cannot delete tunnel because it has active connections" }],
  });
  const ok = jsonReply(200, { success: true, result: {} });

  const path = (url: string) => url.replace("https://api.cloudflare.com/client/v4", "");

  // Answers the first tunnel DELETE with `firstDelete`, everything else with 200.
  function fakeCloudflare(firstDelete: { status: number; text: () => string }) {
    let tunnelDeletes = 0;
    const { http, requests } = recordingHttp(({ method, url }) =>
      method === "DELETE" &&
      path(url) === "/accounts/acct/cfd_tunnel/tunnel-1" &&
      ++tunnelDeletes === 1
        ? firstDelete
        : ok,
    );
    return { http, requests };
  }

  it("rotates the tunnel's secret, so the connector can't reconnect, then deletes it", () => {
    const { http, requests } = fakeCloudflare(inUse);
    const facts = { tunnel_id: "tunnel-1", dns_record_id: "dns-1" };
    deprovisionTunnel(http, config, target, facts, secret);
    expect(requests.map(({ method, url }) => `${method} ${path(url)}`)).toEqual([
      "DELETE /zones/zone/dns_records/dns-1",
      "DELETE /accounts/acct/cfd_tunnel/tunnel-1/connections",
      "DELETE /accounts/acct/cfd_tunnel/tunnel-1",
      "PATCH /accounts/acct/cfd_tunnel/tunnel-1",
      "DELETE /accounts/acct/cfd_tunnel/tunnel-1/connections",
      "DELETE /accounts/acct/cfd_tunnel/tunnel-1",
    ]);
    expect(JSON.parse(requests[3]!.body)).toEqual({
      tunnel_secret: Buffer.from(secret).toString("base64"),
    });
    expect(facts).toEqual({ tunnel_id: "", dns_record_id: "" });
  });

  it("leaves the secret alone when the delete fails for another reason", () => {
    const { http, requests } = fakeCloudflare({ status: 500, text: () => "{}" });
    const facts = { tunnel_id: "tunnel-1", dns_record_id: "" };
    expect(() => releaseTunnel(http, config, target, facts, secret)).toThrow(/delete tunnel/);
    expect(requests.some(({ method }) => method === "PATCH")).toBe(false);
    expect(facts.tunnel_id).toBe("tunnel-1");
  });
});
