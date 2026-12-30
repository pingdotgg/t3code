import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as NodeDns from "node:dns";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Local CONNECT fixture needs the upgraded socket.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import { vi } from "vite-plus/test";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { publicProxy } from "./publicProxy.ts";

const OWN_PUBLIC_IPV4 = "198.51.100.7";

const connectThrough = (proxyPort: number, target: Buffer, payloadBytes = 0) =>
  Effect.callback<{
    readonly code: number;
    readonly socket: NodeNet.Socket;
    readonly body: string;
  }>((resume) => {
    const socket = NodeNet.connect(proxyPort, "127.0.0.1", () => {
      socket.write(Buffer.from([5, 1, 0]));
      socket.write(Buffer.concat([Buffer.from([5, 1, 0]), target]));
    });
    // The proxy may reset a refused connection.
    socket.on("error", () => {});
    let received = Buffer.alloc(0);
    const finish = () =>
      resume(
        Effect.succeed({ code: received[3] ?? -1, socket, body: received.subarray(12).toString() }),
      );
    socket.on("data", (chunk) => {
      received = Buffer.concat([received, chunk]);
      if (received.length >= 12 && (received[3] !== 0 || received.length >= 12 + payloadBytes))
        finish();
    });
    socket.on("close", finish);
  });

const ipv4Target = (address: string, port: number) => {
  const target = Buffer.alloc(7);
  target[0] = 1;
  address.split(".").forEach((octet, index) => (target[1 + index] = Number(octet)));
  target.writeUInt16BE(port, 5);
  return target;
};

const ipv6Target = (address: string, port: number) => {
  const target = Buffer.alloc(19);
  target[0] = 4;
  const [head = "", tail = ""] = address.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  groups.forEach((group, index) => target.writeUInt16BE(Number.parseInt(group, 16), 1 + index * 2));
  target.writeUInt16BE(port, 17);
  return target;
};

const toHexPair = (address: string) => {
  const [a = 0, b = 0, c = 0, d = 0] = address.split(".").map(Number);
  return `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
};

const domainTarget = (host: string, port: number) => {
  const name = Buffer.from(host, "latin1");
  const target = Buffer.alloc(4 + name.length);
  target[0] = 3;
  target[1] = name.length;
  name.copy(target, 2);
  target.writeUInt16BE(port, 2 + name.length);
  return target;
};

describe("publicProxy", () => {
  it.live("only tunnels checked addresses and closes refused or stalled handshakes", () => {
    const deadline = new AbortController();
    return Effect.gen(function* () {
      const dns: {
        lookup(host: string, options: NodeDns.LookupAllOptions): Promise<NodeDns.LookupAddress[]>;
      } = NodeDns.promises;
      using _lookup = vi.spyOn(dns, "lookup").mockResolvedValue([
        { address: "2001:db8::5", family: 6 },
        { address: "192.0.2.1", family: 4 },
      ]);
      using timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
      const requests: string[] = [];
      const disconnected = Promise.withResolvers<void>();
      const closed = Promise.withResolvers<void>();
      const proxy = NodeHttp.createServer();
      proxy.on("connect", (request, socket) => {
        requests.push(request.url!);
        if (requests.length === 1) socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
        else if (requests.length === 2) {
          socket.write("HTTP/1.1 200 OK\r\n\r\nhello");
          socket.on("data", (bytes) => socket.write(bytes));
          socket.once("close", () => disconnected.resolve());
        } else if (requests.length === 3) {
          socket.write("HTTP/1.1 200 OK\r\n\r\n");
          socket.once("data", () => (socket as NodeNet.Socket).resetAndDestroy());
        } else if (requests.length === 4) socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        else {
          socket.once("close", () => closed.resolve());
          deadline.abort();
        }
        socket.once("end", () => socket.end());
        socket.resume();
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => proxy.close()));
      yield* Effect.callback<void, Error>((resume) => {
        proxy.once("error", (error) => resume(Effect.fail(error)));
        proxy.listen(0, "127.0.0.1", () => resume(Effect.void));
      });
      const address = proxy.address() as NodeNet.AddressInfo;
      const { port } = yield* publicProxy.pipe(
        Effect.provideService(HostProcess.Environment, {
          T3CODE_PREVIEW_EGRESS_PROXY: `http://127.0.0.1:${address.port}`,
        }),
        // The host may hold one of the documentation addresses used here.
        Effect.provideService(HostProcess.NetworkInterfaces, () => ({})),
      );
      const targetWithData = Buffer.concat([domainTarget("dual.test", 443), Buffer.from("ping")]);
      const tunnel = yield* connectThrough(port, targetWithData, 9);
      expect(tunnel.code).toBe(0);
      expect(tunnel.body).toBe("helloping");
      tunnel.socket.resetAndDestroy();
      yield* Effect.promise(() => disconnected.promise);
      const broken = yield* connectThrough(port, ipv4Target("192.0.2.3", 80));
      expect(broken.code).toBe(0);
      const brokenError = Promise.withResolvers<NodeJS.ErrnoException | undefined>();
      broken.socket.once("error", brokenError.resolve);
      broken.socket.once("close", () => brokenError.resolve(undefined));
      broken.socket.write("x");
      expect((yield* Effect.promise(() => brokenError.promise))?.code).toBe("ECONNRESET");
      for (const [target, expected] of [
        [ipv4Target("127.0.0.1", 80), 2],
        [ipv6Target("2001:db8::1", 443), 5],
        [ipv4Target("192.0.2.2", 80), 5],
      ] as const) {
        const { code, socket } = yield* connectThrough(port, target);
        socket.destroy();
        expect(code).toBe(expected);
      }
      yield* Effect.promise(() => closed.promise);
      expect(timeout).toHaveBeenCalledWith(5_000);
      expect(requests).toEqual([
        "192.0.2.1:443",
        "[2001:db8::5]:443",
        "192.0.2.3:80",
        "[2001:db8:0:0:0:0:0:1]:443",
        "192.0.2.2:80",
      ]);
    }).pipe(Effect.scoped);
  });

  it.effect.each(["", "https://proxy", "http://user@proxy", "http://proxy:0", "http://proxy/path"])(
    "refuses an invalid proxy before starting the relay (%s)",
    (value) =>
      Effect.gen(function* () {
        const failure = yield* publicProxy.pipe(
          Effect.provideService(HostProcess.Environment, { T3CODE_PREVIEW_EGRESS_PROXY: value }),
          Effect.flip,
        );
        expect(failure.message).toContain("T3CODE_PREVIEW_EGRESS_PROXY");
      }),
  );

  it.effect("refuses loopback and private targets, by address or by name", () =>
    Effect.gen(function* () {
      const { port } = yield* publicProxy;
      for (const target of [
        ipv4Target("127.0.0.1", 80),
        ipv4Target("10.1.2.3", 80),
        ipv4Target("169.254.169.254", 80),
        ipv4Target("198.18.0.1", 80),
        domainTarget("localhost", 80),
        ipv6Target("64:ff9b::7f00:1", 80),
        ipv6Target("64:ff9b::a00:1", 80),
        ipv6Target("2002:7f00:1::1", 80),
        ipv6Target("2001::1", 80),
        ipv6Target("::7f00:1", 80),
      ]) {
        const { code, socket } = yield* connectThrough(port, target);
        socket.destroy();
        expect(code).toBe(2);
      }
      const { code, socket } = yield* connectThrough(port, ipv4Target("1.1.1.1", 0));
      socket.destroy();
      expect(code).toBe(7);
    }),
  );

  it.effect("refuses every address this machine holds, even a public one", () =>
    Effect.gen(function* () {
      const interfaces: ReturnType<typeof NodeOS.networkInterfaces> = {
        ...NodeOS.networkInterfaces(),
        "t3-test": [
          {
            address: OWN_PUBLIC_IPV4,
            netmask: "255.255.255.0",
            family: "IPv4",
            mac: "00:00:00:00:00:00",
            internal: false,
            cidr: `${OWN_PUBLIC_IPV4}/24`,
          },
        ],
      };
      const { port } = yield* publicProxy.pipe(
        Effect.provideService(HostProcess.NetworkInterfaces, () => interfaces),
      );
      const own = Object.values(interfaces)
        .flatMap((entries) => entries ?? [])
        .filter((entry) => !entry.internal && !entry.address.startsWith("fe80"));
      const targets = own.flatMap((entry) =>
        entry.family === "IPv6"
          ? [ipv6Target(entry.address, 80)]
          : [
              ipv4Target(entry.address, 80),
              ipv6Target(`::ffff:${toHexPair(entry.address)}`, 80),
              ipv6Target(`64:ff9b::${toHexPair(entry.address)}`, 80),
            ],
      );
      for (const target of targets) {
        const { code, socket } = yield* connectThrough(port, target);
        socket.destroy();
        expect(code).toBe(2);
      }
    }),
  );
});
