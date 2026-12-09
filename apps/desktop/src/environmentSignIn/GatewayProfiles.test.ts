import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as GatewayProfiles from "./GatewayProfiles.ts";
import {
  gatewayPreflightOf,
  type GatewaySetCookie,
  parseGatewaySetCookie,
  rewriteGatewayResponse,
} from "./gatewayRequests.ts";

const ORIGIN = "https://box.corp.example";

/** A browser that remembers what each profile was given, and signs in when told to. */
function makeBrowser() {
  const stored = new Map<string, Array<GatewaySetCookie>>();
  const windows: Array<{
    readonly profileId: string;
    readonly finish: (outcome: "returned" | "cancelled") => void;
  }> = [];
  const closed: Array<string> = [];
  const layer = Layer.succeed(
    GatewayProfiles.GatewayProfileBrowser,
    GatewayProfiles.GatewayProfileBrowser.of({
      cookies: async (profileId) => stored.get(profileId) ?? [],
      setCookie: async (profileId, cookie) => {
        const kept = (stored.get(profileId) ?? []).filter((held) => held.name !== cookie.name);
        stored.set(profileId, cookie.expired ? kept : [...kept, cookie]);
      },
      clear: (profileId) => Effect.sync(() => void stored.delete(profileId)),
      signIn: ({ profileId }) =>
        Effect.callback<"returned" | "cancelled">((resume) => {
          windows.push({ profileId, finish: (outcome) => resume(Effect.succeed(outcome)) });
          return Effect.sync(() => void closed.push(profileId));
        }),
    }),
  );
  return { layer, stored, windows, closed };
}

const layerProfiles = (baseDir: string, browser: ReturnType<typeof makeBrowser>) => {
  const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  return GatewayProfiles.layer.pipe(
    Layer.provide(browser.layer),
    Layer.provide(
      DesktopEnvironment.layer({
        dirname: "/repo/apps/desktop/src",
        homeDirectory: baseDir,
        platform: "darwin",
        processArch: "x64",
        appVersion: "1.2.3",
        appPath: "/repo",
        isPackaged: true,
        resourcesPath: "/missing/resources",
        runningUnderArm64Translation: false,
      }).pipe(
        Layer.provide(Layer.merge(layerNode, DesktopConfig.layerTest({ T3CODE_HOME: baseDir }))),
      ),
    ),
    Layer.provide(layerNode),
  );
};

/** Runs against profiles saved under one directory, as one launch of the app. */
const launch = <A, E, R>(
  baseDir: string,
  browser: ReturnType<typeof makeBrowser>,
  effect: Effect.Effect<A, E, GatewayProfiles.GatewayProfiles | R>,
) => effect.pipe(Effect.provide(Layer.fresh(layerProfiles(baseDir, browser))));

const withBaseDir = <A, E>(run: (baseDir: string) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* run(yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-gateway-" }));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("gateway sign-in profiles", () => {
  it.effect("carry the app window's requests to their own origin and nowhere else", () =>
    withBaseDir((baseDir) => {
      const browser = makeBrowser();
      return Effect.gen(function* () {
        const profileId = yield* launch(
          baseDir,
          browser,
          Effect.gen(function* () {
            const profiles = yield* GatewayProfiles.GatewayProfiles;
            for (const refused of [
              "http://box.corp.example",
              `${ORIGIN}/path`,
              "box.corp.example",
            ]) {
              assert.strictEqual(
                (yield* profiles.begin(refused).pipe(Effect.flip)).reason,
                "not-an-https-origin",
              );
            }
            const profileId = yield* profiles.begin(ORIGIN);
            assert.deepStrictEqual(
              [
                `${ORIGIN}/api/projects`,
                "wss://box.corp.example/ws",
                "http://box.corp.example/",
                "https://box.corp.example:8443/",
                "https://login.corp.example/authorize",
              ].map(profiles.owns),
              [true, true, false, false, false],
            );

            // What the gateway sets goes into the profile, and rides the next request.
            yield* Effect.promise(() =>
              profiles.storeCookies(`${ORIGIN}/oauth2/idpresponse`, [
                "AWSELBAuthSessionCookie-0=abc; Path=/; Secure; HttpOnly; Max-Age=3600",
                "stray=1; Domain=evil.example",
              ]),
            );
            assert.strictEqual(
              yield* Effect.promise(() => profiles.cookieHeaderFor("wss://box.corp.example/ws")),
              "AWSELBAuthSessionCookie-0=abc",
            );
            yield* Effect.promise(() =>
              profiles.storeCookies(`${ORIGIN}/`, ["AWSELBAuthSessionCookie-0=; Max-Age=0"]),
            );
            assert.strictEqual(
              yield* Effect.promise(() => profiles.cookieHeaderFor(`${ORIGIN}/`)),
              undefined,
            );
            return profileId;
          }),
        );

        // The next launch still knows the profile and its origin.
        yield* launch(
          baseDir,
          browser,
          Effect.gen(function* () {
            const profiles = yield* GatewayProfiles.GatewayProfiles;
            assert.deepStrictEqual(yield* profiles.list, [profileId]);
            assert.isTrue(profiles.owns(`${ORIGIN}/`));

            // A second sign-in for the same machine takes its requests until it is dropped.
            const staged = yield* profiles.begin(ORIGIN);
            yield* Effect.promise(() => profiles.storeCookies(`${ORIGIN}/`, ["who=staged"]));
            assert.deepStrictEqual([...browser.stored.keys()], [profileId, staged]);
            yield* profiles.discard(staged);
            assert.isTrue(profiles.owns(`${ORIGIN}/`));
            yield* profiles.discard(profileId);
            assert.isFalse(profiles.owns(`${ORIGIN}/`));
            assert.deepStrictEqual([yield* profiles.list, [...browser.stored.keys()]], [[], []]);
          }),
        );
      });
    }),
  );

  it.effect("show one sign-in per profile, for its own origin, for five minutes", () =>
    withBaseDir((baseDir) => {
      const browser = makeBrowser();
      return launch(
        baseDir,
        browser,
        Effect.gen(function* () {
          const profiles = yield* GatewayProfiles.GatewayProfiles;
          const profileId = yield* profiles.begin(ORIGIN);
          const returnUrl = `${ORIGIN}/.well-known/t3/environment`;
          assert.strictEqual(
            (yield* profiles.present(profileId, "https://elsewhere.example/").pipe(Effect.flip))
              .reason,
            "another-origin",
          );
          assert.strictEqual(
            (yield* profiles.present("missing", returnUrl).pipe(Effect.flip)).reason,
            "unknown-profile",
          );

          // Asked twice, the person sees one window and both callers get its outcome.
          const first = yield* profiles
            .present(profileId, returnUrl)
            .pipe(Effect.forkScoped({ startImmediately: true }));
          const second = yield* profiles
            .present(profileId, returnUrl)
            .pipe(Effect.forkScoped({ startImmediately: true }));
          assert.lengthOf(browser.windows, 1);
          browser.windows[0]!.finish("returned");
          assert.deepStrictEqual(
            [yield* Fiber.join(first), yield* Fiber.join(second)],
            ["returned", "returned"],
          );

          // Left open, it closes by itself and counts as cancelled.
          const abandoned = yield* profiles
            .present(profileId, returnUrl)
            .pipe(Effect.forkScoped({ startImmediately: true }));
          yield* TestClock.adjust("5 minutes");
          assert.strictEqual(yield* Fiber.join(abandoned), "cancelled");
          assert.deepStrictEqual(browser.closed.slice(-1), [profileId]);
        }),
      ).pipe(Effect.scoped);
    }),
  );
});

describe("gateway requests", () => {
  const at = new URL(`${ORIGIN}/oauth2/idpresponse`);
  const parse = (line: string) => parseGatewaySetCookie(line, at, 1_000_000);

  it("reads a gateway's cookies as its profile stores them", () => {
    assert.deepStrictEqual(
      parse("AWSELBAuthSessionCookie-0=a=b; Path=/; Secure; HttpOnly; SameSite=None; Max-Age=60"),
      {
        url: `${ORIGIN}/`,
        name: "AWSELBAuthSessionCookie-0",
        value: "a=b",
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "no_restriction",
        expirationDate: 1_060,
        expired: false,
      },
    );
    // Without a path or a lifetime: the request's directory, for this run of the app only.
    assert.deepStrictEqual(parse("CF_Authorization=jwt; Domain=.corp.example"), {
      url: "https://corp.example/oauth2",
      name: "CF_Authorization",
      value: "jwt",
      domain: "corp.example",
      path: "/oauth2",
      secure: false,
      httpOnly: false,
      expired: false,
    });
    assert.isTrue(parse("gone=; Expires=Thu, 01 Jan 1970 00:00:00 GMT")?.expired);
    // Max-Age wins over an Expires in the past.
    assert.isFalse(parse("kept=1; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=60")?.expired);
    for (const refused of [
      "=nameless",
      "other=1; Domain=example.org",
      "other=1; Domain=xcorp.example",
    ]) {
      assert.isNull(parse(refused), refused);
    }
  });

  it("keeps cookies from the app and lets it see a gateway's redirect and refusal", () => {
    // The gateway answered a preflight with its login redirect: let the request itself out.
    const preflight = gatewayPreflightOf("OPTIONS", {
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "authorization,dpop",
    });
    assert.deepStrictEqual(
      rewriteGatewayResponse({
        statusCode: 302,
        responseHeaders: {
          Location: ["https://login.corp.example/authorize"],
          "Set-Cookie": ["nonce=1; Path=/"],
        },
        preflight,
      }),
      {
        setCookies: ["nonce=1; Path=/"],
        statusLine: "HTTP/1.1 204 No Content",
        responseHeaders: {
          "access-control-allow-origin": ["*"],
          "access-control-allow-methods": ["POST"],
          "access-control-allow-headers": ["authorization,dpop"],
          "access-control-max-age": ["0"],
        },
      },
    );
    // A preflight the host answered itself is its own to answer.
    assert.deepStrictEqual(
      rewriteGatewayResponse({
        statusCode: 204,
        responseHeaders: { "Access-Control-Allow-Origin": ["*"] },
        preflight,
      }),
      { setCookies: [], responseHeaders: { "Access-Control-Allow-Origin": ["*"] } },
    );
    // A refusal with no CORS header would reach the app as a network failure.
    assert.deepStrictEqual(
      rewriteGatewayResponse({
        statusCode: 403,
        responseHeaders: { "set-cookie": ["a=1", "b=2"], "Content-Type": ["text/html"] },
        preflight: undefined,
      }),
      {
        setCookies: ["a=1", "b=2"],
        responseHeaders: { "Content-Type": ["text/html"], "access-control-allow-origin": ["*"] },
      },
    );
    assert.isUndefined(gatewayPreflightOf("OPTIONS", { accept: "*/*" }));
    assert.isUndefined(gatewayPreflightOf("POST", { "access-control-request-method": "POST" }));
  });
});
