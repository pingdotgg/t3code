import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  MEITUAN_OIDC_AUDIENCE_CATPAW,
  MEITUAN_OIDC_AUDIENCE_FRIDAY,
  makeMeituanOidcService,
} from "./MeituanOidcService.ts";
import { readMeituanOidcAccounts } from "../usage/meituanOidcUsage.ts";

it.effect(
  "refreshes expired Meituan OIDC root session automatically and exchanges tokens for CatPaw & FRIDAY",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const storagePath = path.join(dir, "product_f29616e499.json");
      yield* fs.writeFileString(
        storagePath,
        JSON.stringify({
          access_token: "root-expired",
          refresh_token: "refresh-1",
          token_exchange_attestation: "att-1",
        }),
      );

      let refreshCount = 0;
      let exchangeCount = 0;

      const fakeHttp = HttpClient.make((request) =>
        Effect.sync(() => {
          const parsed = new URL(request.url);
          if (parsed.pathname === "/websso/auth/token-exchange") {
            exchangeCount += 1;
            const body =
              request.body._tag === "Uint8Array"
                ? JSON.parse(new TextDecoder().decode(request.body.body))
                : {};
            if (body.access_token === "root-expired") {
              return HttpClientResponse.fromWeb(
                request,
                new Response(
                  JSON.stringify({ code: 80002, msg: "换票凭证不存在或失效", data: null }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }
            const aud = Array.isArray(body.audience) ? body.audience[0] : "";
            const token =
              aud === MEITUAN_OIDC_AUDIENCE_CATPAW
                ? "catpaw-tok"
                : aud === MEITUAN_OIDC_AUDIENCE_FRIDAY
                  ? "friday-tok"
                  : "";
            return HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ code: 200, data: { access_token: token } }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }
          if (parsed.pathname === "/websso/token/get") {
            refreshCount += 1;
            expect(request.headers["authorization-refresh"]).toBe("Bearer refresh-1");
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  code: 200,
                  data: {
                    access_token: "root-fresh",
                    refresh_token: "refresh-2",
                    token_exchange_attestation: "att-2",
                  },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            );
          }
          if (parsed.pathname === "/api/console/credit-hub/personal/quota") {
            expect(request.headers["access-token"]).toBe("catpaw-tok");
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  code: 0,
                  data: { configured: true, allocatedQuota: 800000, usedAmount: 160000 },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            );
          }
          if (parsed.pathname === "/cockpit/personalTenant/personalInfo") {
            expect(request.headers["access-token"]).toBe("friday-tok");
            return HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ code: 200, data: { tenantId: "t-1" } }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }
          if (parsed.pathname === "/cockpit/usage/user/info") {
            expect(request.headers["access-token"]).toBe("friday-tok");
            expect(parsed.searchParams.get("tenantId")).toBe("t-1");
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  code: 200,
                  data: [{ productType: 99, initialQuota: 100000, usedQuota: 25000 }],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            );
          }
          return HttpClientResponse.fromWeb(request, new Response("not found", { status: 404 }));
        }),
      );

      const oidc = yield* makeMeituanOidcService({
        origin: "https://ssosv.test",
        storagePath,
      }).pipe(Effect.provideService(HttpClient.HttpClient, fakeHttp));

      const accounts = yield* readMeituanOidcAccounts({
        http: fakeHttp,
        oidc,
        catpawBaseUrl: "https://catpaw.test",
        fridayBaseUrl: "https://friday.test",
      });

      expect(refreshCount).toBe(1);
      expect(exchangeCount).toBeGreaterThanOrEqual(2);
      expect(accounts).toHaveLength(2);
      expect(accounts[0]?.id).toBe("catpaw-personal");
      expect(accounts[0]?.status).toBe("ok");
      expect(accounts[0]?.windows[0]?.usedPercent).toBe(20);
      expect(accounts[1]?.id).toBe("friday-personal");
      expect(accounts[1]?.status).toBe("ok");
      expect(accounts[1]?.windows[0]?.usedPercent).toBe(25);

      const saved = JSON.parse(yield* fs.readFileString(storagePath));
      expect(saved.access_token).toBe("root-fresh");
      expect(saved.refresh_token).toBe("refresh-2");
      expect(saved.token_exchange_attestation).toBe("att-2");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          FetchHttpClient.layer,
          ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
          ServerSettings.ServerSettingsService.layerTest(),
        ),
      ),
    ),
);

it.effect("completes PKCE loopback callback login and stores Meituan OIDC root tokens", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();
    const storagePath = path.join(dir, "product_f29616e499.json");

    const fakeHttp = HttpClient.make((request) =>
      Effect.sync(() => {
        const parsed = new URL(request.url);
        expect(parsed.pathname).toBe("/websso/oauth/pkce");
        expect(parsed.searchParams.get("code")).toBe("auth-code-123");
        expect(parsed.searchParams.get("code_verifier")).toBeTruthy();
        return HttpClientResponse.fromWeb(
          request,
          new Response(
            JSON.stringify({
              code: 200,
              data: {
                access_token: "pkce-access",
                refresh_token: "pkce-refresh",
                token_exchange_attestation: "pkce-att",
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }),
    );

    const oidc = yield* makeMeituanOidcService({
      origin: "https://ssosv.test",
      storagePath,
      callbackPorts: [0],
    }).pipe(Effect.provideService(HttpClient.HttpClient, fakeHttp));

    const session = yield* oidc.startLoginSession;
    const authUrl = new URL(session.authorizeUrl);
    const state = authUrl.searchParams.get("state");
    const redirectUri = new URL(authUrl.searchParams.get("redirect_uri")!);
    redirectUri.searchParams.set("code", "auth-code-123");
    redirectUri.searchParams.set("state", state!);

    const realHttp = yield* HttpClient.HttpClient;
    const callbackResponse = yield* realHttp.execute(HttpClientRequest.get(redirectUri.toString()));
    expect(callbackResponse.status).toBe(200);
    expect(yield* session.waitForCompletion).toBe(true);

    const saved = JSON.parse(yield* fs.readFileString(storagePath));
    expect(saved.access_token).toBe("pkce-access");
    expect(saved.refresh_token).toBe("pkce-refresh");
    expect(saved.token_exchange_attestation).toBe("pkce-att");
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        FetchHttpClient.layer,
        ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
        ServerSettings.ServerSettingsService.layerTest(),
      ),
    ),
  ),
);
