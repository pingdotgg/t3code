// oxlint-disable effecttsgo/node-builtin-import -- tests stand up real DNS and HTTP servers to exercise the outbound dispatcher.
import * as NodeDns from "node:dns";
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Undici from "undici";
import { afterAll, afterEach, beforeAll, describe, expect, vi } from "vite-plus/test";

import {
  builtinFetchUsesHttp2,
  ignoreMacosTypeOfServiceEinval,
  installHttp1FetchDispatcher,
  makeBoundedLookup,
  trustSystemCertificates,
} from "./outboundHttp.ts";

// Non-secret, self-signed 127.0.0.1 certificate, valid until 2126; ALPN h2 requires TLS.
const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg3EwCztQysKTvzdcR
g0LWq+axzUd4tHi9PyMdqh7PlGShRANCAARfQpoLgv/tOsHWCLriDza7Ruaey2b7
mR/nS6mLu6W7+agkEqDm0mE3F/ngpPjL4Jj0IGadeMcKNKFRSBgiLdfn
-----END PRIVATE KEY-----
`;
const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBsDCCAVagAwIBAgIUWbn2Wt5kTxii1UU57NJMt/wTaUgwCgYIKoZIzj0EAwIw
JDEiMCAGA1UEAwwZdDNjb2RlIG91dGJvdW5kIGh0dHAgdGVzdDAgFw0yNjEwMTEy
MjQyMzZaGA8yMTI2MDkxNzIyNDIzNlowJDEiMCAGA1UEAwwZdDNjb2RlIG91dGJv
dW5kIGh0dHAgdGVzdDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABF9CmguC/+06
wdYIuuIPNrtG5p7LZvuZH+dLqYu7pbv5qCQSoObSYTcX+eCk+MvgmPQgZp14xwo0
oVFIGCIt1+ejZDBiMB0GA1UdDgQWBBSsekAc30Q/zdIE/tvVDQKJL5oiCDAfBgNV
HSMEGDAWgBSsekAc30Q/zdIE/tvVDQKJL5oiCDAPBgNVHRMBAf8EBTADAQH/MA8G
A1UdEQQIMAaHBH8AAAEwCgYIKoZIzj0EAwIDSAAwRQIgebUrkyP56242EJB7nCV7
A+Ke/q0rNPya3fjQa9O5B+kCIQC1SfmdNaFcNJ4JINlus4FfrRnfKiADS2MIJR9f
99BN0A==
-----END CERTIFICATE-----
`;

const server = NodeHttp2.createSecureServer(
  { allowHTTP1: true, key: TEST_KEY, cert: TEST_CERT },
  (request, response) => response.end(request.httpVersion),
);
let origin = "";
const defaultCaCertificates = NodeTls.getCACertificates("default");
const defaultDispatcher = Undici.getGlobalDispatcher();
const defaultAttemptTimeout = NodeNet.getDefaultAutoSelectFamilyAttemptTimeout();

beforeAll(async () => {
  NodeTls.setDefaultCACertificates([...defaultCaCertificates, TEST_CERT]);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `https://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}/`;
});

afterEach(() => {
  vi.useRealTimers();
  Undici.setGlobalDispatcher(defaultDispatcher);
  NodeNet.setDefaultAutoSelectFamilyAttemptTimeout(defaultAttemptTimeout);
});

afterAll(async () => {
  NodeTls.setDefaultCACertificates(defaultCaCertificates);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const versionViaGlobalDispatcher = async () => (await Undici.request(origin)).body.text();

const versionViaBuiltinFetch = () =>
  HttpClient.get(origin).pipe(
    Effect.flatMap((response) => response.text),
    Effect.provide(FetchHttpClient.layer),
  );

describe("installHttp1FetchDispatcher", () => {
  it("makes the global dispatcher negotiate HTTP/1.1 and keeps the env proxy agent", async () => {
    Undici.setGlobalDispatcher(new Undici.Agent());
    expect(await versionViaGlobalDispatcher()).toBe("2.0");

    installHttp1FetchDispatcher();
    expect(await versionViaGlobalDispatcher()).toBe("1.1");

    Undici.setGlobalDispatcher(new Undici.EnvHttpProxyAgent());
    installHttp1FetchDispatcher();
    expect(Undici.getGlobalDispatcher()).toBeInstanceOf(Undici.EnvHttpProxyAgent);
  });

  // Only bundled undici 8 (Node 26+) offers fetch h2 and can prove dispatcher replacement.
  it.effect.runIf(builtinFetchUsesHttp2(process.versions.undici))(
    "moves the built-in fetch off HTTP/2",
    () =>
      Effect.gen(function* () {
        expect(yield* versionViaBuiltinFetch()).toBe("2.0");
        installHttp1FetchDispatcher();
        expect(yield* versionViaBuiltinFetch()).toBe("1.1");
      }),
  );
});

describe("trustSystemCertificates", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("preserves OpenSSL trust when only extra certificates are enumerable", () => {
    trustSystemCertificates({
      getCACertificates: (type) =>
        type === "system" ? [TEST_CERT] : [NodeTls.rootCertificates[0]!],
      setDefaultCACertificates: () => expect.unreachable("OpenSSL roots cannot be replaced"),
    });
  });

  it("skips an expired system CA", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2127, 0, 1) });
    try {
      trustSystemCertificates({
        getCACertificates: (type) => {
          if (type === "system") return [TEST_CERT];
          return type === "default" ? [NodeTls.rootCertificates[0]!] : [];
        },
        setDefaultCACertificates: () => expect.unreachable("The only new CA has expired"),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.effect.each([
    { path: "Node TLS", fallback: false },
    { path: "the HTTP/1.1 proxy dispatcher", fallback: true },
  ])("trusts a system-only CA via $path", ({ fallback }) =>
    Effect.gen(function* () {
      const previous = NodeTls.getCACertificates("default");
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeTls.setDefaultCACertificates(previous)),
      );
      NodeTls.setDefaultCACertificates(defaultCaCertificates);
      vi.stubEnv("no_proxy", "127.0.0.1");
      Undici.setGlobalDispatcher(new Undici.EnvHttpProxyAgent());
      expect(yield* Effect.flip(versionViaBuiltinFetch())).toMatchObject({
        reason: {
          _tag: "TransportError",
          cause: { cause: { code: "DEPTH_ZERO_SELF_SIGNED_CERT" } },
        },
      });
      trustSystemCertificates({
        getCACertificates: (type) =>
          type === "system" ? [TEST_CERT] : NodeTls.getCACertificates(type),
        setDefaultCACertificates: fallback ? undefined : NodeTls.setDefaultCACertificates,
      });
      const version = yield* versionViaBuiltinFetch();
      expect(Undici.getGlobalDispatcher()).toBeInstanceOf(Undici.EnvHttpProxyAgent);
      if (fallback) expect(version).toBe("1.1");
    }).pipe(Effect.scoped),
  );
});

describe("ignoreMacosTypeOfServiceEinval", () => {
  const errnoError = (code: string) =>
    Object.assign(new Error(`setTypeOfService ${code}`), { code, syscall: "setTypeOfService" });

  it("swallows only an Error with code EINVAL on macOS", () => {
    let error: unknown = errnoError("EINVAL");
    const prototype = {
      setTypeOfService(this: NodeNet.Socket, _typeOfService: number): NodeNet.Socket {
        throw error;
      },
    };
    ignoreMacosTypeOfServiceEinval("darwin", prototype);

    const socket = new NodeNet.Socket();
    expect(prototype.setTypeOfService.call(socket, 0)).toBe(socket);

    error = errnoError("EPERM");
    expect(() => prototype.setTypeOfService.call(socket, 0)).toThrow(error);

    error = { code: "EINVAL" };
    expect(() => prototype.setTypeOfService.call(socket, 0)).toThrow();
  });
});

describe("makeBoundedLookup", () => {
  type Callback = (
    error: NodeJS.ErrnoException | null,
    address?: string | Array<NodeDns.LookupAddress>,
    family?: number,
  ) => void;
  const hangingLookup = () => {};
  const resolverOf = (v4: Array<string>, v6: Array<string> = []) => ({
    resolve4: (_host: string, cb: (error: Error | null, found?: Array<string>) => void) =>
      cb(null, v4),
    resolve6: (_host: string, cb: (error: Error | null, found?: Array<string>) => void) =>
      cb(null, v6),
  });
  const run = (
    lookup: ReturnType<typeof makeBoundedLookup>,
    options: Parameters<typeof lookup>[1],
  ) =>
    new Promise<{
      error: NodeJS.ErrnoException | null;
      address?: string | Array<NodeDns.LookupAddress> | undefined;
      family?: number | undefined;
    }>((resolve) =>
      lookup("example.test", options, (error, address, family) =>
        resolve({ error, address, family }),
      ),
    );

  const afterDeadline = <A>(pending: Promise<A>) => {
    vi.advanceTimersByTime(10);
    return pending;
  };

  it("passes a prompt dns.lookup answer through untouched", async () => {
    const lookup = makeBoundedLookup({
      timeoutMs: 50,
      lookup: (_host, _options, cb) => cb(null, "10.0.0.1", 4),
      resolver: resolverOf(["9.9.9.9"]),
    });
    expect(await run(lookup, {})).toEqual({ error: null, address: "10.0.0.1", family: 4 });
  });

  it("falls back to c-ares when getaddrinfo hangs, honoring family and all", async () => {
    vi.useFakeTimers();
    const lookup = makeBoundedLookup({
      timeoutMs: 10,
      lookup: hangingLookup,
      resolver: resolverOf(["192.0.2.1"], ["2001:db8::1"]),
    });
    expect(await afterDeadline(run(lookup, { family: 4 }))).toEqual({
      error: null,
      address: "192.0.2.1",
      family: 4,
    });
    expect(await afterDeadline(run(lookup, { family: 6 }))).toEqual({
      error: null,
      address: "2001:db8::1",
      family: 6,
    });
    expect(await afterDeadline(run(lookup, { all: true }))).toEqual({
      error: null,
      address: [
        { address: "192.0.2.1", family: 4 },
        { address: "2001:db8::1", family: 6 },
      ],
      family: undefined,
    });
  });

  it("ignores a late getaddrinfo answer after the fallback replied", async () => {
    vi.useFakeTimers();
    let late: Callback = () => {};
    const lookup = makeBoundedLookup({
      timeoutMs: 10,
      lookup: (_host, _options, cb) => {
        late = cb;
      },
      resolver: resolverOf(["192.0.2.1"]),
    });
    const calls: Array<unknown> = [];
    await afterDeadline(
      new Promise<void>((resolve) =>
        lookup("example.test", { family: 4 }, (error, address) => {
          calls.push(error ?? address);
          resolve();
        }),
      ),
    );
    late(null, "10.9.9.9", 4);
    expect(calls).toEqual(["192.0.2.1"]);
  });

  it("reports ENOTFOUND when the fallback finds nothing", async () => {
    vi.useFakeTimers();
    const lookup = makeBoundedLookup({
      timeoutMs: 10,
      lookup: hangingLookup,
      resolver: resolverOf([]),
    });
    expect((await afterDeadline(run(lookup, { family: 4 }))).error?.code).toBe("ENOTFOUND");
  });

  it("lets undici connect through the bounded lookup while getaddrinfo hangs", async () => {
    installHttp1FetchDispatcher({
      lookup: makeBoundedLookup({
        timeoutMs: 10,
        lookup: hangingLookup,
        resolver: resolverOf(["127.0.0.1"]),
      }),
    });
    const plain = NodeHttp.createServer((_request, response) => response.end("resolved"));
    await new Promise<void>((resolve) => plain.listen(0, "127.0.0.1", resolve));
    try {
      const port = (plain.address() as NodeNet.AddressInfo).port;
      const response = await Undici.request(`http://hung-dns.test:${port}/`);
      expect(await response.body.text()).toBe("resolved");
    } finally {
      await new Promise<void>((resolve) => plain.close(() => resolve()));
    }
  });

  it("resolves an env proxy hostname through the bounded lookup for HTTPS requests", async () => {
    const proxy = NodeHttp.createServer();
    // CONNECT sockets leave the server's connection tracking, so closeAllConnections misses them.
    const tunnels: Array<NodeNet.Socket> = [];
    proxy.on("connect", (request: NodeHttp.IncomingMessage, client: NodeNet.Socket) => {
      const [host, port] = (request.url ?? "").split(":");
      const upstream = NodeNet.connect(Number(port), host, () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstream.pipe(client);
        client.pipe(upstream);
      });
      tunnels.push(client, upstream);
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    try {
      const proxyUrl = `http://hung-proxy.test:${(proxy.address() as NodeNet.AddressInfo).port}`;
      for (const name of ["https_proxy", "HTTPS_PROXY"]) vi.stubEnv(name, proxyUrl);
      for (const name of ["no_proxy", "NO_PROXY"]) vi.stubEnv(name, "");
      Undici.setGlobalDispatcher(new Undici.EnvHttpProxyAgent());
      installHttp1FetchDispatcher({
        lookup: makeBoundedLookup({
          timeoutMs: 10,
          lookup: hangingLookup,
          resolver: resolverOf(["127.0.0.1"]),
        }),
      });
      expect(await versionViaGlobalDispatcher()).toBe("1.1");
    } finally {
      vi.unstubAllEnvs();
      for (const socket of tunnels) socket.destroy();
      proxy.closeAllConnections();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });
});
