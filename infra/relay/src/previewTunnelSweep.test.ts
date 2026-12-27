// oxlint-disable effecttsgo/any-unknown-in-error-context -- ScratchStack.deploy/destroy are typed with `any` in their error channel by Alchemy.
import { inMemoryState } from "alchemy/State";
import * as Test from "@alchemy.run/test/Vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { describe, expect } from "vite-plus/test";

import * as PreviewTunnelSweep from "./previewTunnelSweep.ts";

const KEY = "0123456789abcdef";
const TUNNEL_NAME = `t3coderelay-managedendpoint-pr-42-${KEY}`;

const makeFakeCloudflare = (options: {
  readonly tunnels: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly records?: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly content: string;
  }>;
  readonly zoneExists: boolean;
}) => {
  const seen: Array<string> = [];
  const client = HttpClient.make((request) => {
    const url = new URL(request.url);
    seen.push(`${request.method} ${url.pathname}`);
    const reply = (status: number, body: unknown) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify(body), {
            status,
            headers: { "content-type": "application/json" },
          }),
        ),
      );
    if (request.method === "DELETE") return reply(200, { success: true });
    if (url.pathname.endsWith("/cfd_tunnel")) return reply(200, { result: options.tunnels });
    if (url.pathname.endsWith("/zones")) {
      return reply(200, { result: options.zoneExists ? [{ id: "zone-1" }] : [] });
    }
    if (url.pathname.endsWith("/dns_records")) return reply(200, { result: options.records ?? [] });
    return reply(404, {});
  });
  return { client, seen, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

const cloudflareEnv = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    CLOUDFLARE_ACCOUNT_ID: "account-1",
    CLOUDFLARE_API_TOKEN: "cf-test-token",
  }),
);

describe("PreviewTunnelSweep Alchemy provider", () => {
  const withZone = makeFakeCloudflare({
    tunnels: [{ id: "tunnel-1", name: TUNNEL_NAME }],
    records: [
      {
        id: "rec-1",
        name: `pr-42-${KEY}.tunnels.example.com`,
        content: "tunnel-1.cfargotunnel.com",
      },
    ],
    zoneExists: true,
  });
  const { test: testWithZone } = Test.make({
    providers: PreviewTunnelSweep.PreviewTunnelSweepProvider(withZone.layer),
    state: inMemoryState(),
  });

  testWithZone.provider(
    "deletes preview DNS records before disconnecting and removing preview tunnels on destroy",
    (stack) =>
      Effect.gen(function* () {
        yield* stack.deploy(
          PreviewTunnelSweep.PreviewTunnelSweep("Sweep", {
            stage: "pr-42",
            tunnelZoneName: "tunnels.example.com",
            workerName: "relay-pr-42",
          }),
        );
        expect(withZone.seen).toEqual([]);

        yield* stack.destroy();
        const dnsDeleteIdx = withZone.seen.indexOf(
          "DELETE /client/v4/zones/zone-1/dns_records/rec-1",
        );
        const connDeleteIdx = withZone.seen.indexOf(
          "DELETE /client/v4/accounts/account-1/cfd_tunnel/tunnel-1/connections",
        );
        const tunnelDeleteIdx = withZone.seen.indexOf(
          "DELETE /client/v4/accounts/account-1/cfd_tunnel/tunnel-1",
        );
        expect(dnsDeleteIdx).toBeGreaterThan(-1);
        expect(connDeleteIdx).toBeGreaterThan(dnsDeleteIdx);
        expect(tunnelDeleteIdx).toBeGreaterThan(connDeleteIdx);
      }).pipe(Effect.provide(cloudflareEnv)),
  );

  const withoutZone = makeFakeCloudflare({
    tunnels: [{ id: "tunnel-1", name: TUNNEL_NAME }],
    zoneExists: false,
  });
  const { test: testWithoutZone } = Test.make({
    providers: PreviewTunnelSweep.PreviewTunnelSweepProvider(withoutZone.layer),
    state: inMemoryState(),
  });

  testWithoutZone.provider(
    "removes preview tunnels even when the DNS zone is already gone",
    (stack) =>
      Effect.gen(function* () {
        yield* stack.deploy(
          PreviewTunnelSweep.PreviewTunnelSweep("Sweep", {
            stage: "pr-42",
            tunnelZoneName: "tunnels.example.com",
            workerName: "relay-pr-42",
          }),
        );
        yield* stack.destroy();
        expect(withoutZone.seen).toContain(
          "DELETE /client/v4/accounts/account-1/cfd_tunnel/tunnel-1/connections",
        );
        expect(withoutZone.seen).toContain(
          "DELETE /client/v4/accounts/account-1/cfd_tunnel/tunnel-1",
        );
        expect(withoutZone.seen.some((req) => req.includes("/dns_records"))).toBe(false);
      }).pipe(Effect.provide(cloudflareEnv)),
  );

  const prodGuard = makeFakeCloudflare({
    tunnels: [{ id: "tunnel-prod", name: `t3coderelay-managedendpoint-prod-${KEY}` }],
    zoneExists: true,
  });
  const { test: testProdGuard } = Test.make({
    providers: PreviewTunnelSweep.PreviewTunnelSweepProvider(prodGuard.layer),
    state: inMemoryState(),
  });

  testProdGuard.provider(
    "refuses to sweep a non-preview stage on destroy without calling Cloudflare",
    (stack) =>
      Effect.gen(function* () {
        yield* stack.deploy(
          PreviewTunnelSweep.PreviewTunnelSweep("ProdSweep", {
            stage: "prod",
            tunnelZoneName: "tunnels.example.com",
            workerName: "relay-prod",
          }),
        );
        const exit = yield* stack.destroy().pipe(Effect.exit);
        expect(exit._tag).toBe("Failure");
        expect(String(exit)).toContain("Refusing to sweep non-preview stage 'prod'");
        expect(prodGuard.seen).toEqual([]);
      }).pipe(Effect.provide(cloudflareEnv)),
  );
});
