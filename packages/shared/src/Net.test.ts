import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import * as NetService from "./Net.ts";

const closeServer = (server: NodeNet.Server) =>
  Effect.sync(() => {
    try {
      server.close();
    } catch {}
  });

const getPort = (server: NodeNet.Server): number => {
  const address = server.address();
  return typeof address === "object" && address !== null ? address.port : 0;
};

const openServer = (host?: string): Effect.Effect<NodeNet.Server, NetService.NetError> =>
  Effect.callback<NodeNet.Server, NetService.NetError>((resume) => {
    const server = NodeNet.createServer();
    let settled = false;

    const settle = (effect: Effect.Effect<NodeNet.Server, NetService.NetError>) => {
      if (settled) return;
      settled = true;
      resume(effect);
    };

    server.once("error", (cause) => {
      settle(
        Effect.fail(new NetService.NetError({ message: "Failed to open test server", cause })),
      );
    });

    if (host) {
      server.listen(0, host, () => settle(Effect.succeed(server)));
    } else {
      server.listen(0, () => settle(Effect.succeed(server)));
    }

    return closeServer(server);
  });

const ownIpv4 = Object.values(NodeOS.networkInterfaces())
  .flatMap((entries) => entries ?? [])
  .find((entry) => entry.family === "IPv4" && !entry.internal)?.address;

it.layer(NetService.layer)("NetService", (it) => {
  describe("Net helpers", () => {
    it.effect.each(["EAFNOSUPPORT"])(
      "keeps optional IPv6 probes available on %s while failing explicit bind hosts",
      (code) =>
        Effect.gen(function* () {
          const net = yield* NetService.NetService;
          const port = yield* net.reserveLoopbackPort();
          const listen = NodeNet.Server.prototype.listen;
          const spy = vi.spyOn(NodeNet.Server.prototype, "listen").mockImplementation(function (
            this: NodeNet.Server,
            ...args
          ) {
            const [options] = args;
            if (
              options?.host === "::1" ||
              options?.host === "::" ||
              options?.host === "192.0.2.123" ||
              options?.host === "2001:db8::1"
            ) {
              process.nextTick(() => this.emit("error", Object.assign(new Error(code), { code })));
              return this;
            }
            return listen.apply(this, args);
          });
          try {
            assert.equal(yield* net.isPortAvailableOnLoopback(port), true);
            assert.equal(yield* net.canListenOnHost(port, "::"), true);
            for (const host of ["192.0.2.123", "2001:db8::1"]) {
              assert.equal(yield* net.canListenOnHost(port, host), false);
              const error = yield* net.probeListenOnHost(port, host).pipe(Effect.flip);
              assert.deepStrictEqual(
                [error._tag, error.host, error.code],
                ["NetListenError", host, code],
              );
            }
          } finally {
            spy.mockRestore();
          }
        }),
    );

    it.effect("isPortAvailableOnLoopback reports false for an occupied port", () =>
      Effect.acquireUseRelease(
        openServer("127.0.0.1"),
        (server) =>
          Effect.gen(function* () {
            const net = yield* NetService.NetService;
            const port = getPort(server);

            const available = yield* net.isPortAvailableOnLoopback(port);
            assert.equal(available, false);
          }),
        closeServer,
      ),
    );

    it.effect("findAvailablePort falls back when a wildcard listener occupies IPv4", () =>
      Effect.acquireUseRelease(
        openServer("0.0.0.0"),
        (server) =>
          Effect.gen(function* () {
            const net = yield* NetService.NetService;
            const preferred = getPort(server);

            const resolved = yield* net.findAvailablePort(preferred);
            assert.ok(resolved > 0);
            assert.notEqual(resolved, preferred);
            assert.notEqual(yield* net.findAvailablePort(preferred, ownIpv4), preferred);
          }),
        closeServer,
      ),
    );

    it.effect(
      "unwraps valid bracketed IPv6 literals across port helpers without mangling other hosts",
      () =>
        Effect.gen(function* () {
          const net = yield* NetService.NetService;
          assert.equal(yield* net.probeListenOnHost(0, "[::1]"), true);
          assert.equal(yield* net.canListenOnHost(0, " [::1] "), true);

          const listenHosts: Array<string | undefined> = [];
          const connectHosts: Array<string | undefined> = [];
          const listenSpy = vi
            .spyOn(NodeNet.Server.prototype, "listen")
            .mockImplementation(function (this: NodeNet.Server, ...args: ReadonlyArray<unknown>) {
              const [first, second, third] = args;
              const host =
                typeof first === "object" &&
                first !== null &&
                "host" in first &&
                typeof first.host === "string"
                  ? first.host
                  : typeof second === "string"
                    ? second
                    : undefined;
              listenHosts.push(host);
              const callback =
                typeof third === "function"
                  ? (third as () => void)
                  : typeof second === "function"
                    ? (second as () => void)
                    : undefined;
              vi.spyOn(this, "address").mockReturnValue({
                address: host ?? "::",
                family: "IPv6",
                port: 54_321,
              });
              vi.spyOn(this, "close").mockImplementation((cb) => {
                cb?.();
                return this;
              });
              process.nextTick(() => {
                callback?.();
                this.emit("listening");
              });
              return this;
            });
          const connectSpy = vi
            .spyOn(NodeNet.Socket.prototype, "connect")
            .mockImplementation(function (this: NodeNet.Socket, ...args) {
              const first = Array.isArray(args[0]) ? args[0][0] : args[0];
              if (typeof first === "object" && first !== null && "host" in first) {
                connectHosts.push(typeof first.host === "string" ? first.host : undefined);
              }
              process.nextTick(() => this.emit("error", new Error("refused")));
              return this;
            });
          try {
            const validCases: ReadonlyArray<readonly [string, string]> = [
              ["[::1]", "::1"],
              [" [::1] ", "::1"],
              ["[::]", "::"],
              ["[fe80::1%Eth0]", "fe80::1%Eth0"],
              ["[2001:DB8::1]", "2001:DB8::1"],
            ];
            for (const [input, expected] of validCases) {
              listenHosts.length = 0;
              assert.equal(yield* net.probeListenOnHost(0, input), true);
              assert.equal(yield* net.reserveLoopbackPort(input), 54_321);
              assert.deepStrictEqual(listenHosts, [expected, expected]);
              connectHosts.length = 0;
              assert.equal(yield* net.hasListenerOnHost(54_321, input), false);
              assert.deepStrictEqual(connectHosts, [expected]);
            }

            const untouched = [
              "[not-an-ip]",
              "[]",
              "[::1",
              "[fe80::1%]",
              "[fe80::1%a%b]",
              "[fe80::1%eth 0]",
              "[127.0.0.1]",
              "example.com.",
            ];
            for (const host of untouched) {
              listenHosts.length = 0;
              assert.equal(yield* net.probeListenOnHost(0, host), true);
              assert.equal(yield* net.findAvailablePort(0, host), 54_321);
              assert.deepStrictEqual(listenHosts, [host, host]);
            }
          } finally {
            listenSpy.mockRestore();
            connectSpy.mockRestore();
          }
        }),
    );
  });
});
