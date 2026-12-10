import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { DesktopGatewayHttpEvent, DesktopGatewaySocketEvent } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as NodeEvents from "node:events";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as GatewayProfiles from "./GatewayProfiles.ts";
import {
  type GatewayPort,
  type GatewayUpstreamSocket,
  serveGatewayHttp,
  serveGatewayNativeLoad,
  serveGatewaySocket,
} from "./GatewayTransport.ts";

const ORIGIN = "https://box.corp.example";

/** A browser that answers for each profile, and signs in when told to. */
function makeBrowser() {
  const requests: Array<{
    readonly profileId: string;
    readonly url: string;
    readonly init: RequestInit;
  }> = [];
  const windows: Array<{
    readonly profileId: string;
    readonly finish: (outcome: "returned" | "cancelled") => void;
  }> = [];
  const closed: Array<string> = [];
  const cleared: Array<string> = [];
  let respond: (init: RequestInit) => Promise<Response> = async () => Response.json({ ok: true });
  const layer = Layer.succeed(
    GatewayProfiles.GatewayProfileBrowser,
    GatewayProfiles.GatewayProfileBrowser.of({
      cookieHeader: async (profileId) => `session=${profileId}`,
      fetch: (profileId, url, init) => {
        requests.push({ profileId, url, init });
        return respond(init);
      },
      clear: (profileId) => Effect.sync(() => void cleared.push(profileId)),
      signIn: ({ profileId }) =>
        Effect.callback<"returned" | "cancelled">((resume) => {
          windows.push({ profileId, finish: (outcome) => resume(Effect.succeed(outcome)) });
          return Effect.sync(() => void closed.push(profileId));
        }),
    }),
  );
  return {
    layer,
    requests,
    windows,
    closed,
    cleared,
    answerWith: (next: typeof respond) => void (respond = next),
  };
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

/** The window's end of a port: what it was sent, and how it answers. */
function makePort<Event>() {
  const events: Array<Event> = [];
  let deliver: (message: unknown) => void = () => undefined;
  let closed = false;
  let onClosed = () => {};
  const done = new Promise<void>((resolve) => (onClosed = resolve));
  const waiters: Array<{ readonly count: number; readonly resolve: () => void }> = [];
  const port: GatewayPort<Event> = {
    post: (event) => {
      events.push(event);
      for (const waiter of waiters.splice(0)) {
        if (events.length >= waiter.count) waiter.resolve();
        else waiters.push(waiter);
      }
    },
    onMessage: (listener) => void (deliver = listener),
    onClose: () => undefined,
    close: () => {
      closed = true;
      onClosed();
    },
  };
  return {
    port,
    events,
    send: (message: unknown) => deliver(message),
    /** Resolves once the window has been sent this many events. */
    sent: (count: number) =>
      events.length >= count
        ? Promise.resolve()
        : new Promise<void>((resolve) => waiters.push({ count, resolve })),
    done,
    isClosed: () => closed,
  };
}

describe("gateway sign-in profiles", () => {
  it.effect(
    "reach only the origin they were opened for, and end what is in flight when dropped",
    () =>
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
                ].map((url) => profiles.use(profileId, url)?.url.href),
                [`${ORIGIN}/api/projects`, `${ORIGIN}/ws`, undefined, undefined, undefined],
              );
              assert.isUndefined(profiles.use("missing", `${ORIGIN}/`));
              assert.strictEqual(
                profiles.ownerOf("wss://box.corp.example/api/preview/tunnel"),
                profileId,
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
              const use = profiles.use(profileId, `${ORIGIN}/api/projects`)!;
              let cancelled = 0;
              use.onDiscard(() => void (cancelled += 1));
              const stop = use.onDiscard(() => void (cancelled += 10));
              stop();

              yield* profiles.discard(profileId);
              assert.strictEqual(cancelled, 1);
              assert.deepStrictEqual(browser.cleared, [profileId]);
              assert.isUndefined(profiles.use(profileId, `${ORIGIN}/`));
              assert.isUndefined(profiles.ownerOf(`${ORIGIN}/`));
              assert.deepStrictEqual(yield* profiles.list, []);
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

describe("gateway transport", () => {
  const withProfile = <A, E>(
    run: (input: {
      readonly profiles: GatewayProfiles.GatewayProfiles["Service"];
      readonly profileId: string;
      readonly browser: ReturnType<typeof makeBrowser>;
    }) => Effect.Effect<A, E>,
  ) =>
    withBaseDir((baseDir) => {
      const browser = makeBrowser();
      return launch(
        baseDir,
        browser,
        Effect.gen(function* () {
          const profiles = yield* GatewayProfiles.GatewayProfiles;
          return yield* run({ profiles, profileId: yield* profiles.begin(ORIGIN), browser });
        }),
      );
    });

  it.effect("answers a request through the profile, with no cookie in either direction", () =>
    withProfile(({ profiles, profileId, browser }) =>
      Effect.promise(async () => {
        browser.answerWith(
          async () =>
            new Response("hello", {
              status: 200,
              headers: { "content-type": "text/plain", "set-cookie": "session=rotated" },
            }),
        );
        const window = makePort<DesktopGatewayHttpEvent>();
        await serveGatewayHttp(
          window.port,
          {
            profileId,
            url: `${ORIGIN}/api/projects`,
            method: "POST",
            headers: [
              ["authorization", "DPoP token"],
              ["Cookie", "from=page"],
            ],
            body: new TextEncoder().encode("{}"),
          },
          profiles,
        );
        const [sent] = browser.requests;
        assert.deepStrictEqual(
          [sent?.profileId, sent?.url, sent?.init.method, sent?.init.redirect, sent?.init.headers],
          [
            profileId,
            `${ORIGIN}/api/projects`,
            "POST",
            "manual",
            [["authorization", "DPoP token"]],
          ],
        );
        assert.deepStrictEqual(
          window.events.map((event) =>
            event.t === "chunk" ? new TextDecoder().decode(event.data) : event,
          ),
          [
            { t: "head", status: 200, statusText: "", headers: [["content-type", "text/plain"]] },
            "hello",
            { t: "end" },
          ],
        );
        assert.isTrue(window.isClosed());

        // Off the profile's origin, or through a profile that is gone, nothing is sent at all.
        for (const refused of [
          { profileId, url: "https://login.corp.example/", method: "GET", headers: [] },
          { profileId: "missing", url: `${ORIGIN}/`, method: "GET", headers: [] },
          { profileId, url: `${ORIGIN}/`, method: "TRACE", headers: [] },
          "not a request",
        ]) {
          const refusedWindow = makePort<DesktopGatewayHttpEvent>();
          await serveGatewayHttp(refusedWindow.port, refused, profiles);
          assert.deepStrictEqual(refusedWindow.events, [{ t: "error" }]);
        }
        assert.lengthOf(browser.requests, 1);
      }),
    ),
  );

  it.effect("loads an image or takes an upload on the app's own origin, through the profile", () =>
    withProfile(({ profiles, profileId, browser }) =>
      Effect.promise(async () => {
        const app = (path: string, init?: RequestInit) =>
          serveGatewayNativeLoad(new Request(`t3code://app/.gateway/${path}`, init), profiles);
        browser.answerWith(
          async () =>
            new Response("png", {
              status: 206,
              headers: { "content-type": "image/png", "set-cookie": "session=rotated" },
            }),
        );
        const image = await app(`${profileId}/api/assets/a%20b.png?ticket=t`, {
          headers: { range: "bytes=0-2", cookie: "from=page", referer: "t3code://app/" },
        });
        assert.deepStrictEqual(
          [image.status, [...image.headers], await image.text()],
          [206, [["content-type", "image/png"]], "png"],
        );
        const [load] = browser.requests;
        assert.deepStrictEqual(
          [load?.profileId, load?.url, load?.init.redirect, load?.init.headers],
          [
            profileId,
            `${ORIGIN}/api/assets/a%20b.png?ticket=t`,
            "manual",
            [["range", "bytes=0-2"]],
          ],
        );

        await app(`${profileId}/api/uploads?ticket=u`, { method: "POST", body: "bytes" });
        const upload = browser.requests.at(-1)?.init;
        assert.deepStrictEqual(
          [upload?.method, new TextDecoder().decode(upload?.body as Uint8Array)],
          ["POST", "bytes"],
        );

        // A gateway asking for its login fails the load. Nothing follows it out of the profile.
        browser.answerWith(
          async () => new Response(null, { status: 302, headers: { location: "https://login/" } }),
        );
        const challenged = await app(`${profileId}/api/assets/a.png`);
        assert.deepStrictEqual([challenged.status, [...challenged.headers]], [401, []]);

        // A path cannot name another host, and a profile that is gone loads nothing.
        const sent = browser.requests.length;
        await app(`${profileId}//login.corp.example/steal`);
        assert.strictEqual(browser.requests.at(-1)?.url, `${ORIGIN}//login.corp.example/steal`);
        assert.strictEqual((await app("missing/api/assets/a.png")).status, 404);
        assert.lengthOf(browser.requests, sent + 1);
      }),
    ),
  );

  it.effect("reads a response no faster than the window takes it, and stops when asked", () =>
    withProfile(({ profiles, profileId, browser }) =>
      Effect.promise(async () => {
        let pulled = 0;
        let cancelled = false;
        browser.answerWith(
          async () =>
            new Response(
              new ReadableStream<Uint8Array>(
                {
                  pull: (controller) => {
                    pulled += 1;
                    controller.enqueue(Uint8Array.of(pulled));
                  },
                  cancel: () => void (cancelled = true),
                },
                { highWaterMark: 0 },
              ),
            ),
        );
        const window = makePort<DesktopGatewayHttpEvent>();
        const served = serveGatewayHttp(
          window.port,
          { profileId, url: `${ORIGIN}/api/assets/clip.mp4`, method: "GET", headers: [] },
          profiles,
        );
        // The body is endless. After the head, only a window's worth is read until the window
        // takes some: the body is not even asked for a seventeenth chunk.
        await window.sent(17);
        assert.strictEqual(pulled, 16);
        window.send({ t: "ack" });
        await window.sent(18);
        assert.strictEqual(pulled, 17);

        window.send({ t: "cancel" });
        await served;
        assert.isTrue(cancelled);
        assert.deepStrictEqual(window.events.at(-1), { t: "error" });
      }),
    ),
  );

  it.effect("relays a socket with the profile's cookie, and holds the sender back", () =>
    withProfile(({ profiles, profileId }) =>
      Effect.gen(function* () {
        const upstream = Object.assign(new NodeEvents.EventEmitter(), {
          protocol: "v1",
          sent: [] as Array<string | Uint8Array>,
          paused: false,
          terminated: false,
          send(data: string | Uint8Array) {
            upstream.sent.push(data);
          },
          close(code = 1000, reason = "") {
            upstream.emit("close", code, Buffer.from(reason));
          },
          terminate() {
            upstream.terminated = true;
          },
          pause() {
            upstream.paused = true;
          },
          resume() {
            upstream.paused = false;
          },
        });
        const connected: Array<unknown> = [];
        const window = makePort<DesktopGatewaySocketEvent>();
        yield* Effect.promise(() =>
          serveGatewaySocket(
            window.port,
            { profileId, url: "wss://box.corp.example/ws?wsTicket=t", protocols: ["v1"] },
            profiles,
            (url, protocols, headers) => {
              connected.push([url, protocols, headers]);
              return upstream as unknown as GatewayUpstreamSocket;
            },
          ),
        );
        assert.deepStrictEqual(connected, [
          ["wss://box.corp.example/ws?wsTicket=t", ["v1"], { cookie: `session=${profileId}` }],
        ]);

        upstream.emit("open");
        upstream.emit("message", Buffer.from("hi"), false);
        upstream.emit("message", Buffer.from([1, 2]), true);
        assert.deepStrictEqual(window.events, [
          { t: "open", protocol: "v1" },
          { t: "message", data: "hi" },
          { t: "message", data: Uint8Array.of(1, 2) },
        ]);
        window.send({ t: "send", data: "ping" });
        assert.deepStrictEqual(upstream.sent, ["ping"]);

        // Sixty-four messages the window has not taken pause the socket; taking one resumes it.
        for (let sent = 2; sent < 64; sent += 1) upstream.emit("message", Buffer.from("m"), false);
        assert.isTrue(upstream.paused);
        window.send({ t: "ack" });
        assert.isFalse(upstream.paused);

        window.send({ t: "close", code: 1000, reason: "done" });
        assert.deepStrictEqual(window.events.at(-1), { t: "close", code: 1000, reason: "done" });
        assert.isTrue(window.isClosed());

        // A dropped profile ends its sockets; a profile that is gone opens none.
        const second = makePort<DesktopGatewaySocketEvent>();
        yield* Effect.promise(() =>
          serveGatewaySocket(
            second.port,
            { profileId, url: "wss://box.corp.example/ws", protocols: [] },
            profiles,
            () => upstream as unknown as GatewayUpstreamSocket,
          ),
        );
        yield* profiles.discard(profileId);
        assert.isTrue(upstream.terminated);
        const refused = makePort<DesktopGatewaySocketEvent>();
        yield* Effect.promise(() =>
          serveGatewaySocket(
            refused.port,
            { profileId, url: "wss://box.corp.example/ws", protocols: [] },
            profiles,
            () => assert.fail("opened a socket through a profile that is gone"),
          ),
        );
        assert.deepStrictEqual(refused.events, [{ t: "close", code: 1006, reason: "" }]);
      }),
    ),
  );
});
