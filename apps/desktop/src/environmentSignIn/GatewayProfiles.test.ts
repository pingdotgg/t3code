import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { DesktopGatewayHttpEvent, DesktopGatewaySocketEvent } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as GatewayProfiles from "./GatewayProfiles.ts";
import {
  type GatewayPort,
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
  let canClear = true;
  const sockets: Array<{
    readonly profileId: string;
    readonly url: string;
    readonly protocols: ReadonlyArray<string>;
    readonly handlers: GatewayProfiles.GatewaySocketHandlers;
    readonly sent: Array<string | Uint8Array>;
    readonly closes: Array<number | undefined>;
  }> = [];
  let respond: (init: RequestInit) => Promise<Response> = async () => Response.json({ ok: true });
  const layer = Layer.succeed(
    GatewayProfiles.GatewayProfileBrowser,
    GatewayProfiles.GatewayProfileBrowser.of({
      cookieHeader: async (profileId) => `session=${profileId}`,
      fetch: (profileId, url, init) => {
        requests.push({ profileId, url, init });
        return respond(init);
      },
      openSocket: (profileId, url, protocols, handlers) => {
        const sent: Array<string | Uint8Array> = [];
        const closes: Array<number | undefined> = [];
        const socket = { profileId, url, protocols, handlers, sent, closes };
        sockets.push(socket);
        return {
          send: (data) => void socket.sent.push(data),
          close: (code) => void socket.closes.push(code),
        };
      },
      clear: (profileId) =>
        Effect.sync(() => {
          if (canClear) cleared.push(profileId);
          return canClear;
        }),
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
    sockets,
    failClearing: (fails: boolean) => void (canClear = !fails),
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
  let vanish = () => {};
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
    onClose: (listener) => void (vanish = listener),
    close: () => {
      closed = true;
      onClosed();
    },
  };
  return {
    port,
    events,
    send: (message: unknown) => deliver(message),
    /** The window is gone: its end of the port closed without a word. */
    vanish: () => vanish(),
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

              // Its data cannot be deleted: nothing more goes through it, and it stays listed
              // so that discarding it again retries.
              browser.failClearing(true);
              assert.strictEqual(
                (yield* profiles.discard(profileId).pipe(Effect.flip)).reason,
                "not-cleared",
              );
              assert.strictEqual(cancelled, 1);
              assert.isUndefined(profiles.use(profileId, `${ORIGIN}/`));
              assert.deepStrictEqual(yield* profiles.list, [profileId]);
              // Whoever was still setting up when it was dropped is told at once.
              use.onDiscard(() => void (cancelled += 100));
              assert.strictEqual(cancelled, 101);
            }),
          );

          // A launch later it is still listed and still admits nothing, until it is cleared.
          yield* launch(
            baseDir,
            browser,
            Effect.gen(function* () {
              const profiles = yield* GatewayProfiles.GatewayProfiles;
              assert.deepStrictEqual(yield* profiles.list, [profileId]);
              assert.isUndefined(profiles.use(profileId, `${ORIGIN}/`));
              browser.failClearing(false);
              yield* profiles.discard(profileId);
              assert.deepStrictEqual(browser.cleared, [profileId]);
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

  it.effect("loads only signed addresses on the app's own origin, through the profile", () =>
    withProfile(({ profiles, profileId, browser }) =>
      Effect.gen(function* () {
        const app = (path: string, init?: RequestInit) =>
          Effect.promise(() =>
            serveGatewayNativeLoad(new Request(`t3code://app/.gateway/${path}`, init), profiles),
          );
        browser.answerWith(
          async () =>
            new Response("png", {
              status: 206,
              headers: { "content-type": "image/png", "set-cookie": "session=rotated" },
            }),
        );
        const image = yield* app(`${profileId}/api/assets/a%20b.png?ticket=t`, {
          headers: { range: "bytes=0-2", cookie: "from=page", referer: "t3code://app/" },
        });
        assert.deepStrictEqual(
          [image.status, [...image.headers], yield* Effect.promise(() => image.text())],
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

        yield* app(`${profileId}/api/attachments/upload/ticket`, { method: "POST", body: "bytes" });
        const upload = browser.requests.at(-1)?.init;
        assert.deepStrictEqual(
          [upload?.method, new TextDecoder().decode(upload?.body as Uint8Array)],
          ["POST", "bytes"],
        );

        // A cached image that has not changed is still that, and no failed sign-in.
        browser.answerWith(async () => new Response(null, { status: 304 }));
        assert.strictEqual((yield* app(`${profileId}/api/assets/a.png`)).status, 304);
        // A gateway asking for its login fails the load. Nothing follows it out of the profile.
        browser.answerWith(
          async () => new Response(null, { status: 302, headers: { location: "https://login/" } }),
        );
        const challenged = yield* app(`${profileId}/api/assets/a.png`);
        assert.deepStrictEqual([challenged.status, [...challenged.headers]], [401, []]);

        // Knowing a profile is not being the person in it: nothing but a signed address is
        // loaded, and only by its own method.
        const sent = browser.requests.length;
        for (const [path, init] of [
          [`${profileId}/api/auth/proxy-session`, { method: "POST" }],
          [`${profileId}/api/assets/../auth/proxy-session`, { method: "POST" }],
          [`${profileId}/api/assets/a.png`, { method: "POST" }],
          [`${profileId}/api/attachments/upload/ticket`, {}],
          [`${profileId}//login.corp.example/api/assets/a.png`, {}],
          ["missing/api/assets/a.png", {}],
        ] as const) {
          assert.strictEqual((yield* app(path, init)).status, 404, path);
        }
        assert.lengthOf(browser.requests, sent);

        // A download still on its way ends with its profile.
        let ended: unknown;
        browser.answerWith(async (init) => {
          const signal = init.signal!;
          return new Response(
            new ReadableStream<Uint8Array>({
              start: (controller) => {
                controller.enqueue(Uint8Array.of(1));
                signal.addEventListener("abort", () => {
                  ended = "aborted";
                  controller.error(signal.reason);
                });
              },
            }),
          );
        });
        const download = yield* app(`${profileId}/api/assets/big.bin`);
        const reader = download.body!.getReader();
        assert.deepStrictEqual(
          (yield* Effect.promise(() => reader.read())).value,
          Uint8Array.of(1),
        );
        yield* profiles.discard(profileId);
        assert.strictEqual(ended, "aborted");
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

  it.effect("relays a socket on the profile's own stack, and bounds what a slow window owes", () =>
    withProfile(({ profiles, profileId, browser }) =>
      Effect.gen(function* () {
        const window = makePort<DesktopGatewaySocketEvent>();
        serveGatewaySocket(
          window.port,
          { profileId, url: "wss://box.corp.example/ws?wsTicket=t", protocols: ["v1"] },
          profiles,
        );
        const upstream = browser.sockets[0]!;
        assert.deepStrictEqual(
          [upstream.profileId, upstream.url, upstream.protocols],
          [profileId, "wss://box.corp.example/ws?wsTicket=t", ["v1"]],
        );

        // A socket still connecting would throw on a send, so one sent that early is dropped.
        window.send({ t: "send", data: "too early" });
        assert.deepStrictEqual(upstream.sent, []);
        upstream.handlers.onOpen("v1");
        upstream.handlers.onMessage("hi");
        upstream.handlers.onMessage(Uint8Array.of(1, 2));
        assert.deepStrictEqual(window.events, [
          { t: "open", protocol: "v1" },
          { t: "message", data: "hi" },
          { t: "message", data: Uint8Array.of(1, 2) },
        ]);
        window.send({ t: "send", data: "ping" });
        assert.deepStrictEqual(upstream.sent, ["ping"]);

        // Past sixty-four messages the window has not taken, the rest wait their turn.
        for (let sent = 2; sent < 66; sent += 1) upstream.handlers.onMessage(`m${sent}`);
        assert.lengthOf(window.events, 65);
        window.send({ t: "ack" });
        assert.deepStrictEqual(window.events.at(-1), { t: "message", data: "m64" });

        // The machine closes with one message still waiting: the window reads it, then the close.
        upstream.handlers.onClose(1000, "done");
        assert.isFalse(window.isClosed());
        window.send({ t: "ack" });
        assert.deepStrictEqual(window.events.slice(-2), [
          { t: "message", data: "m65" },
          { t: "close", code: 1000, reason: "done" },
        ]);
        assert.isTrue(window.isClosed());

        // A window that takes nothing loses the socket once too much is waiting for it.
        const stalled = makePort<DesktopGatewaySocketEvent>();
        serveGatewaySocket(
          stalled.port,
          { profileId, url: "wss://box.corp.example/ws", protocols: [] },
          profiles,
        );
        const flooding = browser.sockets[1]!;
        const megabyte = new Uint8Array(1024 * 1024);
        for (let sent = 0; sent < 64 + 33; sent += 1) flooding.handlers.onMessage(megabyte);
        assert.deepStrictEqual(stalled.events.at(-1), { t: "close", code: 1013, reason: "" });
        assert.lengthOf(flooding.closes, 1);
        // Empty messages weigh nothing, so they are counted as well.
        const idle = makePort<DesktopGatewaySocketEvent>();
        serveGatewaySocket(
          idle.port,
          { profileId, url: "wss://box.corp.example/ws", protocols: [] },
          profiles,
        );
        const empties = browser.sockets[2]!;
        for (let sent = 0; sent < 64 + 4097; sent += 1) empties.handlers.onMessage("");
        assert.deepStrictEqual(idle.events.at(-1), { t: "close", code: 1013, reason: "" });

        // A window that goes away with messages waiting gives the socket up at once.
        const gone = makePort<DesktopGatewaySocketEvent>();
        serveGatewaySocket(
          gone.port,
          { profileId, url: "wss://box.corp.example/ws", protocols: [] },
          profiles,
        );
        const orphan = browser.sockets[3]!;
        for (let sent = 0; sent < 65; sent += 1) orphan.handlers.onMessage("m");
        gone.vanish();
        assert.lengthOf(orphan.closes, 1);
        assert.isTrue(gone.isClosed());

        // A dropped profile ends its sockets; a profile that is gone opens none.
        const second = makePort<DesktopGatewaySocketEvent>();
        serveGatewaySocket(
          second.port,
          { profileId, url: "wss://box.corp.example/ws", protocols: [] },
          profiles,
        );
        yield* profiles.discard(profileId);
        assert.lengthOf(browser.sockets[4]!.closes, 1);
        // The one the window left was let go then, and is not ended a second time.
        assert.lengthOf(orphan.closes, 1);
        assert.deepStrictEqual(second.events, [{ t: "close", code: 1006, reason: "" }]);
        const refused = makePort<DesktopGatewaySocketEvent>();
        serveGatewaySocket(
          refused.port,
          { profileId, url: "wss://box.corp.example/ws", protocols: [] },
          profiles,
        );
        assert.deepStrictEqual(refused.events, [{ t: "close", code: 1006, reason: "" }]);
        assert.lengthOf(browser.sockets, 5);
      }),
    ),
  );
});
