import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as ServerConfig from "../config.ts";
import { ServerBrowser } from "../preview/ServerBrowser.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSourcesLayer from "../usage/UsageLimitSources.ts";
import * as MeituanOidcLogin from "./MeituanOidcLoginService.ts";
import {
  MEITUAN_OIDC_AUDIENCE_CATPAW,
  MEITUAN_OIDC_AUDIENCE_FRIDAY,
  MeituanOidcService,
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

it.effect(
  "cools down root session refresh for 5 minutes after 401 and resets on expiry or updated disk credentials",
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

      yield* TestClock.setTime(1_000_000);
      let refreshCount = 0;
      let refreshMode: "fail-401" | "succeed" = "fail-401";

      const rawHttp = HttpClient.make((request) =>
        Effect.sync(() => {
          const parsed = new URL(request.url);
          if (parsed.pathname === "/websso/auth/token-exchange") {
            const body =
              request.body._tag === "Uint8Array"
                ? JSON.parse(new TextDecoder().decode(request.body.body))
                : {};
            if (body.access_token === "root-fresh") {
              return HttpClientResponse.fromWeb(
                request,
                new Response(
                  JSON.stringify({ code: 200, data: { access_token: "exchanged-ok" } }),
                  {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  },
                ),
              );
            }
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({ code: 80002, msg: "换票凭证不存在或失效", data: null }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            );
          }
          if (parsed.pathname === "/websso/token/get") {
            refreshCount += 1;
            if (refreshMode === "fail-401") {
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify({ code: 401, msg: "unauthorized" }), {
                  status: 401,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  code: 200,
                  data: {
                    access_token: "root-fresh",
                    refresh_token: "refresh-fresh",
                    token_exchange_attestation: "att-fresh",
                  },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            );
          }
          return HttpClientResponse.fromWeb(request, new Response("not found", { status: 404 }));
        }),
      );
      const oidcHttp = HttpClient.filterStatusOk(rawHttp);
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });

      const oidc = yield* makeMeituanOidcService({
        origin: "https://ssosv.test",
        storagePath,
      }).pipe(Effect.provideService(HttpClient.HttpClient, oidcHttp));

      const firstAccounts = yield* readMeituanOidcAccounts({
        http: rawHttp,
        oidc,
        catpawBaseUrl: "https://catpaw.test",
        fridayBaseUrl: "https://friday.test",
      }).pipe(Effect.withTracer(tracer));
      expect(firstAccounts.every((account) => account.status === "needs_auth")).toBe(true);
      expect(refreshCount).toBe(1);
      expect(
        spans.filter((span) => span.status._tag === "Ended" && Exit.isFailure(span.status.exit)),
      ).toEqual([]);

      yield* TestClock.adjust("4 minutes");
      expect(
        yield* oidc.tokenExchange(MEITUAN_OIDC_AUDIENCE_CATPAW, { forceRefresh: true }),
      ).toBeNull();
      expect(
        yield* oidc.tokenExchange(MEITUAN_OIDC_AUDIENCE_FRIDAY, { forceRefresh: true }),
      ).toBeNull();
      expect(refreshCount).toBe(1);

      // A second consecutive 401 on the same credentials backs off to 10 minutes.
      yield* TestClock.adjust("1 minute");
      expect(
        yield* oidc.tokenExchange(MEITUAN_OIDC_AUDIENCE_CATPAW, { forceRefresh: true }),
      ).toBeNull();
      expect(refreshCount).toBe(2);

      yield* TestClock.adjust("9 minutes");
      expect(
        yield* oidc.tokenExchange(MEITUAN_OIDC_AUDIENCE_CATPAW, { forceRefresh: true }),
      ).toBeNull();
      expect(refreshCount).toBe(2);

      refreshMode = "succeed";
      yield* TestClock.adjust("1 minute");
      expect(yield* oidc.tokenExchange(MEITUAN_OIDC_AUDIENCE_CATPAW, { forceRefresh: true })).toBe(
        "exchanged-ok",
      );
      expect(refreshCount).toBe(3);

      // Trigger another 401 cooldown, then overwrite disk credentials to confirm immediate reset.
      yield* fs.writeFileString(
        storagePath,
        JSON.stringify({
          access_token: "root-expired-2",
          refresh_token: "refresh-2",
          token_exchange_attestation: "att-2",
        }),
      );
      refreshMode = "fail-401";
      expect(
        yield* oidc.tokenExchange(MEITUAN_OIDC_AUDIENCE_FRIDAY, { forceRefresh: true }),
      ).toBeNull();
      expect(refreshCount).toBe(4);

      yield* TestClock.adjust("1 minute");
      expect(
        yield* oidc.tokenExchange(MEITUAN_OIDC_AUDIENCE_FRIDAY, { forceRefresh: true }),
      ).toBeNull();
      expect(refreshCount).toBe(4);

      refreshMode = "succeed";
      yield* fs.writeFileString(
        storagePath,
        JSON.stringify({
          access_token: "root-updated-on-disk",
          refresh_token: "refresh-3",
          token_exchange_attestation: "att-3",
        }),
      );
      expect(yield* oidc.tokenExchange(MEITUAN_OIDC_AUDIENCE_FRIDAY, { forceRefresh: true })).toBe(
        "exchanged-ok",
      );
      expect(refreshCount).toBe(5);

      // Removing stored credentials clears any recorded failure cooldown even if the same tokens return.
      const sameCreds = JSON.stringify({
        access_token: "root-expired-3",
        refresh_token: "refresh-4",
        token_exchange_attestation: "att-4",
      });
      yield* fs.writeFileString(storagePath, sameCreds);
      refreshMode = "fail-401";
      expect(
        yield* oidc.tokenExchange(MEITUAN_OIDC_AUDIENCE_FRIDAY, { forceRefresh: true }),
      ).toBeNull();
      expect(refreshCount).toBe(6);
      yield* fs.remove(storagePath);
      expect(yield* oidc.refreshRootSession).toBe(false);
      yield* fs.writeFileString(storagePath, sameCreds);
      refreshMode = "succeed";
      expect(yield* oidc.refreshRootSession).toBe(true);
      expect(refreshCount).toBe(7);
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

it.effect(
  "fetchWithMtcurl skips node/npm probes when ~/.local/share/mtcurl-oidc exists and caches fallback npm probes",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const makeProcessOutput = (stdout: string): ProcessRunner.ProcessRunOutput => ({
        code: ChildProcessSpawner.ExitCode(0),
        timedOut: false,
        stdout,
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutInvalidUtf8: false,
        stderrInvalidUtf8: false,
      });

      const runWithFakeHome = (withLocalSdk: boolean) =>
        Effect.gen(function* () {
          const home = yield* fs.makeTempDirectoryScoped();
          const localBin = path.join(home, ".local", "bin");
          const mtcurlPath = path.join(localBin, "mtcurl");
          yield* fs.makeDirectory(localBin, { recursive: true });
          yield* fs.writeFileString(mtcurlPath, "#!/bin/sh\n");
          yield* fs.chmod(mtcurlPath, 0o755);

          const nvmBin = path.join(home, ".nvm", "versions", "node", "v22.0.0", "bin");
          const nvmNode = path.join(nvmBin, "node");
          const nvmNpm = path.join(nvmBin, "npm");
          const nvmNpmReal = path.join(
            home,
            ".nvm",
            "versions",
            "node",
            "v22.0.0",
            "lib",
            "node_modules",
            "npm",
            "bin",
            "npm-cli.js",
          );
          yield* fs.makeDirectory(nvmBin, { recursive: true });
          yield* fs.makeDirectory(path.dirname(nvmNpmReal), { recursive: true });
          yield* fs.writeFileString(nvmNode, "#!/bin/sh\n");
          yield* fs.chmod(nvmNode, 0o755);
          yield* fs.writeFileString(nvmNpmReal, "// npm\n");
          yield* fs.chmod(nvmNpmReal, 0o755);
          yield* fs.symlink(nvmNpmReal, nvmNpm);

          const localSdkDir = path.join(home, ".local", "share", "mtcurl-oidc");
          const globalNpmLib = path.join(home, "global-npm");
          if (withLocalSdk) {
            const pkgDir = path.join(localSdkDir, "node_modules", "@mtfe", "sso-web-oidc-cli");
            yield* fs.makeDirectory(pkgDir, { recursive: true });
            yield* fs.writeFileString(path.join(pkgDir, "package.json"), "{}");
          } else {
            const pkgDir = path.join(globalNpmLib, "node_modules", "@mtfe", "sso-web-oidc-cli");
            yield* fs.makeDirectory(pkgDir, { recursive: true });
            yield* fs.writeFileString(path.join(pkgDir, "package.json"), "{}");
          }

          const spawned: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> =
            [];
          const fakeRunner: ProcessRunner.ProcessRunner["Service"] = {
            run: (input) =>
              Effect.sync(() => {
                spawned.push({ command: input.command, args: input.args });
                if (input.command === mtcurlPath) {
                  return makeProcessOutput(
                    JSON.stringify({ status_code: 200, body: { ok: true } }),
                  );
                }
                if (input.args[0] === "--version") {
                  return makeProcessOutput("v18.0.0");
                }
                if (input.args[0] === "root" && input.args[1] === "-g") {
                  return makeProcessOutput(path.join(globalNpmLib, "node_modules"));
                }
                return makeProcessOutput("");
              }),
          };

          const hostEnvLayer = Layer.mergeAll(
            Layer.succeed(HostProcess.HomeDirectory, home),
            Layer.succeed(HostProcess.Environment, { PATH: "" }),
            Layer.succeed(HostProcess.Platform, "darwin"),
            Layer.succeed(ProcessRunner.ProcessRunner, fakeRunner),
          );

          const result = yield* Effect.gen(function* () {
            const oidc = yield* makeMeituanOidcService({
              origin: "https://ssosv.test",
              storagePath: path.join(home, "product_f29616e499.json"),
            });
            const fetchInput = {
              url: "https://catpaw.test/api/quota",
              clientId: MEITUAN_OIDC_AUDIENCE_CATPAW,
              appName: "catpaw-console",
              baseUrl: "https://catpaw.test",
            };
            const first = yield* oidc.fetchWithMtcurl(fetchInput);
            yield* TestClock.adjust("4 minutes");
            const second = yield* oidc.fetchWithMtcurl(fetchInput);
            yield* TestClock.adjust("1 minute");
            const third = yield* oidc.fetchWithMtcurl(fetchInput);
            return { first, second, third };
          }).pipe(Effect.provide(hostEnvLayer));

          return { result, spawned, localSdkDir, globalNpmLib, mtcurlPath };
        });

      const runConcurrentFallback = () =>
        Effect.gen(function* () {
          const home = yield* fs.makeTempDirectoryScoped();
          const localBin = path.join(home, ".local", "bin");
          const mtcurlPath = path.join(localBin, "mtcurl");
          yield* fs.makeDirectory(localBin, { recursive: true });
          yield* fs.writeFileString(mtcurlPath, "#!/bin/sh\n");
          yield* fs.chmod(mtcurlPath, 0o755);

          const globalNpmLib = path.join(home, "global-npm");
          const pkgDir = path.join(globalNpmLib, "node_modules", "@mtfe", "sso-web-oidc-cli");
          yield* fs.makeDirectory(pkgDir, { recursive: true });
          yield* fs.writeFileString(path.join(pkgDir, "package.json"), "{}");

          const probeStarted = yield* Deferred.make<void>();
          const releaseProbe = yield* Deferred.make<void>();
          let npmRootCalls = 0;
          const fakeRunner: ProcessRunner.ProcessRunner["Service"] = {
            run: (input) =>
              Effect.gen(function* () {
                if (input.command === mtcurlPath) {
                  return makeProcessOutput(
                    JSON.stringify({ status_code: 200, body: { ok: true } }),
                  );
                }
                if (input.args[0] === "root" && input.args[1] === "-g") {
                  npmRootCalls += 1;
                  yield* Deferred.succeed(probeStarted, undefined);
                  yield* Deferred.await(releaseProbe);
                  return makeProcessOutput(path.join(globalNpmLib, "node_modules"));
                }
                return makeProcessOutput("");
              }),
          };

          const hostEnvLayer = Layer.mergeAll(
            Layer.succeed(HostProcess.HomeDirectory, home),
            Layer.succeed(HostProcess.Environment, { PATH: "" }),
            Layer.succeed(HostProcess.Platform, "darwin"),
            Layer.succeed(ProcessRunner.ProcessRunner, fakeRunner),
          );

          yield* Effect.gen(function* () {
            const oidc = yield* makeMeituanOidcService({
              origin: "https://ssosv.test",
              storagePath: path.join(home, "product_f29616e499.json"),
            });
            const fetchInput = {
              url: "https://catpaw.test/api/quota",
              clientId: MEITUAN_OIDC_AUDIENCE_CATPAW,
              appName: "catpaw-console",
              baseUrl: "https://catpaw.test",
            };
            const first = yield* oidc.fetchWithMtcurl(fetchInput).pipe(Effect.forkChild);
            yield* Deferred.await(probeStarted);
            const second = yield* oidc.fetchWithMtcurl(fetchInput).pipe(Effect.forkChild);
            yield* Effect.yieldNow;
            yield* Deferred.succeed(releaseProbe, undefined);
            const [firstRes, secondRes] = yield* Effect.all([
              Fiber.join(first),
              Fiber.join(second),
            ]);
            expect(firstRes?.status).toBe(200);
            expect(secondRes?.status).toBe(200);
          }).pipe(Effect.provide(hostEnvLayer));

          return npmRootCalls;
        });

      yield* TestClock.setTime(2_000_000);

      const localCase = yield* runWithFakeHome(true);
      expect(localCase.result.first?.status).toBe(200);
      expect(localCase.result.second?.status).toBe(200);
      expect(localCase.result.third?.status).toBe(200);
      expect(
        localCase.spawned.filter(
          (entry) => entry.args[0] === "--version" || entry.args[0] === "root",
        ),
      ).toHaveLength(0);
      const localMtcurlCalls = localCase.spawned.filter(
        (entry) => entry.command === localCase.mtcurlPath,
      );
      expect(localMtcurlCalls).toHaveLength(3);
      expect(localMtcurlCalls[0]?.args).toContain(localCase.localSdkDir);

      const fallbackCase = yield* runWithFakeHome(false);
      expect(fallbackCase.result.first?.status).toBe(200);
      expect(fallbackCase.result.second?.status).toBe(200);
      expect(fallbackCase.result.third?.status).toBe(200);
      const nodeVersionCalls = fallbackCase.spawned.filter(
        (entry) => entry.args[0] === "--version",
      );
      const npmRootCalls = fallbackCase.spawned.filter(
        (entry) => entry.args[0] === "root" && entry.args[1] === "-g",
      );
      // 1st call probes once, 2nd call within 5m TTL hits cache, 3rd call after 5m TTL re-probes once.
      expect(nodeVersionCalls).toHaveLength(2);
      expect(npmRootCalls).toHaveLength(2);
      const fallbackMtcurlCalls = fallbackCase.spawned.filter(
        (entry) => entry.command === fallbackCase.mtcurlPath,
      );
      expect(fallbackMtcurlCalls).toHaveLength(3);
      expect(fallbackMtcurlCalls[1]?.args).toContain(fallbackCase.globalNpmLib);

      expect(yield* runConcurrentFallback()).toBe(1);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          FetchHttpClient.layer,
          ServerSettings.ServerSettingsService.layerTest(),
        ),
      ),
    ),
);

it.effect(
  "caches failed audience token exchanges per audience and clears them on forceRefresh, invalidateAudience and root refresh",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const storagePath = path.join(dir, "product_f29616e499.json");
      yield* fs.writeFileString(
        storagePath,
        JSON.stringify({
          access_token: "root-ok",
          refresh_token: "refresh-ok",
          token_exchange_attestation: "att-ok",
        }),
      );

      yield* TestClock.setTime(1_000_000);
      let exchangeCount = 0;
      let refreshCount = 0;
      let exchangeMode: "fail" | "succeed" = "fail";

      const fakeHttp = HttpClient.make((request) =>
        Effect.sync(() => {
          const parsed = new URL(request.url);
          if (parsed.pathname === "/websso/auth/token-exchange") {
            exchangeCount += 1;
            if (exchangeMode === "fail") {
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify({ code: 500, msg: "exchange failed" }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            const body =
              request.body._tag === "Uint8Array"
                ? JSON.parse(new TextDecoder().decode(request.body.body))
                : {};
            const audience = Array.isArray(body.audience) ? body.audience[0] : "";
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({ code: 200, data: { access_token: `tok-${audience}` } }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            );
          }
          if (parsed.pathname === "/websso/token/get") {
            refreshCount += 1;
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  code: 200,
                  data: {
                    access_token: "root-rotated",
                    refresh_token: "refresh-rotated",
                    token_exchange_attestation: "att-rotated",
                  },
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

      // First failure is cached per audience, so repeated polls skip the network round trip.
      expect(yield* oidc.tokenExchange(MEITUAN_OIDC_AUDIENCE_CATPAW)).toBeNull();
      expect(exchangeCount).toBe(1);
      expect(yield* oidc.tokenExchange(MEITUAN_OIDC_AUDIENCE_CATPAW)).toBeNull();
      expect(exchangeCount).toBe(1);
      // Another audience has its own negative cache entry.
      expect(yield* oidc.tokenExchange(MEITUAN_OIDC_AUDIENCE_FRIDAY)).toBeNull();
      expect(exchangeCount).toBe(2);

      yield* TestClock.adjust("14 minutes");
      expect(yield* oidc.tokenExchange(MEITUAN_OIDC_AUDIENCE_CATPAW)).toBeNull();
      expect(exchangeCount).toBe(2);

      // forceRefresh bypasses and refreshes the negative cache entry.
      exchangeMode = "succeed";
      expect(yield* oidc.tokenExchange(MEITUAN_OIDC_AUDIENCE_CATPAW, { forceRefresh: true })).toBe(
        `tok-${MEITUAN_OIDC_AUDIENCE_CATPAW}`,
      );
      expect(exchangeCount).toBe(3);
      expect(refreshCount).toBe(0);

      // The 15 minute cooldown expires and the next call attempts the exchange again.
      exchangeMode = "fail";
      expect(
        yield* oidc.tokenExchange(MEITUAN_OIDC_AUDIENCE_FRIDAY, { forceRefresh: true }),
      ).toBeNull();
      expect(exchangeCount).toBe(4);
      exchangeMode = "succeed";
      yield* TestClock.adjust("15 minutes");
      expect(yield* oidc.tokenExchange(MEITUAN_OIDC_AUDIENCE_FRIDAY)).toBe(
        `tok-${MEITUAN_OIDC_AUDIENCE_FRIDAY}`,
      );
      expect(exchangeCount).toBe(5);

      // invalidateAudience drops negative cache entries immediately.
      exchangeMode = "fail";
      expect(
        yield* oidc.tokenExchange(MEITUAN_OIDC_AUDIENCE_CATPAW, { forceRefresh: true }),
      ).toBeNull();
      const beforeInvalidate = exchangeCount;
      exchangeMode = "succeed";
      yield* oidc.invalidateAudience(MEITUAN_OIDC_AUDIENCE_CATPAW);
      expect(yield* oidc.tokenExchange(MEITUAN_OIDC_AUDIENCE_CATPAW)).toBe(
        `tok-${MEITUAN_OIDC_AUDIENCE_CATPAW}`,
      );
      expect(exchangeCount).toBe(beforeInvalidate + 1);

      // A successful root session refresh clears negative entries for every audience.
      exchangeMode = "fail";
      expect(
        yield* oidc.tokenExchange(MEITUAN_OIDC_AUDIENCE_FRIDAY, { forceRefresh: true }),
      ).toBeNull();
      const beforeRefresh = exchangeCount;
      expect(yield* oidc.refreshRootSession).toBe(true);
      expect(refreshCount).toBe(1);
      exchangeMode = "succeed";
      expect(yield* oidc.tokenExchange(MEITUAN_OIDC_AUDIENCE_FRIDAY)).toBe(
        `tok-${MEITUAN_OIDC_AUDIENCE_FRIDAY}`,
      );
      expect(exchangeCount).toBe(beforeRefresh + 1);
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

it.effect(
  "MeituanOidcLoginService scopes threadId cancellation to owner session and allows threadId-less cancel for orphaned sessions",
  () =>
    Effect.gen(function* () {
      let sessionIndex = 0;
      const closedByThread = new Map<string, Deferred.Deferred<void>>();

      const oidcLayer = Layer.succeed(MeituanOidcService, {
        readStatus: Effect.succeed({ authenticated: false, modifiedAt: null, mis: null }),
        refreshRootSession: Effect.succeed(false),
        tokenExchange: () => Effect.succeed(null),
        invalidateAudience: () => Effect.void,
        syncMcmToken: Effect.succeed(false),
        startLoginSession: Effect.gen(function* () {
          const never = yield* Deferred.make<boolean>();
          return {
            authorizeUrl: "https://ssosv.test/authorize",
            waitForCompletion: Deferred.await(never),
          };
        }),
        fetchWithMtcurl: () => Effect.succeed(null),
        startKeepalive: Effect.void,
      });

      const browserLayer = Layer.succeed(
        ServerBrowser,
        ServerBrowser.of({
          openPrivateTab: () =>
            Effect.gen(function* () {
              sessionIndex += 1;
              const threadId = `private-browser:oidc-${sessionIndex}`;
              const closed = yield* Deferred.make<void>();
              closedByThread.set(threadId, closed);
              yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined));
              return { threadId, tabId: `tab-${sessionIndex}`, port: 0 };
            }),
          clearProfile: () => Effect.void,
          profileReporter: Effect.succeed(() => Effect.void),
          openDownload: () => Effect.succeedNone,
          answerFileChooser: () => Effect.succeed(false),
          resolveHandoff: () => Effect.succeed(false),
          listBackends: () => Effect.succeed({ backends: [], defaultBackendId: null }),
          probeChromiumCdp: () => Effect.succeed({ ok: false, error: "unused" }),
          attachViewer: () => Effect.die("unused"),
        }),
      );

      const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
        meituanIntegrationEnabled: true,
      });

      const usageSourcesLayer = UsageLimitSourcesLayer.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            oidcLayer,
            settingsLayer,
            BackgroundPolicy.layer.pipe(
              Layer.provide(
                Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make()),
              ),
              Layer.provide(settingsLayer),
            ),
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-meituan-oidc-" }),
            FetchHttpClient.layer,
          ),
        ),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );

      const depsLayer = Layer.mergeAll(oidcLayer, browserLayer, settingsLayer, usageSourcesLayer);

      yield* Effect.gen(function* () {
        const login = yield* MeituanOidcLogin.MeituanOidcLoginService;

        // 1. Cancelling with matching threadId + sessionId stops the session.
        const first = yield* login.mutate({ action: "start" }, "session-a");
        expect(first).toEqual({ threadId: "private-browser:oidc-1", tabId: "tab-1" });
        expect(Option.getOrNull(yield* Stream.runHead(login.subscribe))?.status).toBe("signing_in");

        yield* login.mutate({ action: "cancel", threadId: first!.threadId }, "session-a");
        expect(yield* Deferred.isDone(closedByThread.get(first!.threadId)!)).toBe(true);
        expect(Option.getOrNull(yield* Stream.runHead(login.subscribe))?.status).toBe(
          "unauthenticated",
        );

        // 2. Cancelling with mismatched threadId or sessionId does NOT stop the active session.
        const second = yield* login.mutate({ action: "start" }, "session-a");
        expect(second).toEqual({ threadId: "private-browser:oidc-2", tabId: "tab-2" });

        yield* login.mutate({ action: "cancel", threadId: "wrong-thread" }, "session-a");
        expect(yield* Deferred.isDone(closedByThread.get(second!.threadId)!)).toBe(false);

        yield* login.mutate({ action: "cancel", threadId: second!.threadId }, "session-b");
        expect(yield* Deferred.isDone(closedByThread.get(second!.threadId)!)).toBe(false);
        expect(Option.getOrNull(yield* Stream.runHead(login.subscribe))?.status).toBe("signing_in");
        expect((yield* Effect.result(login.mutate({ action: "start" }, "session-b")))._tag).toBe(
          "Failure",
        );

        // 3. Cancelling without threadId from another session stops the orphaned session immediately.
        yield* login.mutate({ action: "cancel" }, "session-b");
        expect(yield* Deferred.isDone(closedByThread.get(second!.threadId)!)).toBe(true);
        expect(Option.getOrNull(yield* Stream.runHead(login.subscribe))?.status).toBe(
          "unauthenticated",
        );

        const third = yield* login.mutate({ action: "start" }, "session-b");
        expect(third).toEqual({ threadId: "private-browser:oidc-3", tabId: "tab-3" });
        yield* login.mutate({ action: "cancel", threadId: third!.threadId }, "session-b");
      }).pipe(Effect.provide(MeituanOidcLogin.layer.pipe(Layer.provide(depsLayer))));
    }).pipe(Effect.scoped),
);

it.effect("readStatus extracts MIS from stored AT_ and JWT tokens", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-oidc-mis-" });
    const storagePath = path.join(dir, "product_test.json");
    const encodedUser = Buffer.from("12345,zhangsan,dept", "utf8").toString("base64");
    const atToken = `AT_header**part1**part2**${encodedUser}`;
    yield* fs.writeFileString(
      storagePath,
      JSON.stringify({ access_token: atToken, modified_at: 1_700_000_000_000 }),
    );
    const oidc = yield* makeMeituanOidcService({ storagePath });
    expect(yield* oidc.readStatus).toEqual({
      authenticated: true,
      modifiedAt: 1_700_000_000_000,
      mis: "zhangsan",
    });

    const jwtPayload = Buffer.from(JSON.stringify({ sub: "lisi" }), "utf8").toString("base64url");
    const jwtToken = `eyJhbGciOiJub25lIn0.${jwtPayload}.signature123`;
    yield* fs.writeFileString(
      storagePath,
      JSON.stringify({
        access_token: "opaque-token",
        id_token: jwtToken,
        modified_at: 1_700_000_000_123,
      }),
    );
    expect(yield* oidc.readStatus).toEqual({
      authenticated: true,
      modifiedAt: 1_700_000_000_123,
      mis: "lisi",
    });

    const numericSubPayload = Buffer.from(JSON.stringify({ sub: "1048576" }), "utf8").toString(
      "base64url",
    );
    yield* fs.writeFileString(
      storagePath,
      JSON.stringify({
        access_token: "opaque-token",
        id_token: `eyJhbGciOiJub25lIn0.${numericSubPayload}.signature123`,
        modified_at: 1_700_000_000_456,
      }),
    );
    expect(yield* oidc.readStatus).toEqual({
      authenticated: true,
      modifiedAt: 1_700_000_000_456,
      mis: null,
    });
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
