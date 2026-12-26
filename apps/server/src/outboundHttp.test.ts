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
  keepOutboundFetchOnHttp1,
  makeHttp1Dispatcher,
  shouldUseEnvProxy,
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
  vi.unstubAllEnvs();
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

  it("keepOutboundFetchOnHttp1 installs the env proxy agent when the environment names a proxy", () => {
    Undici.setGlobalDispatcher(new Undici.Agent());
    keepOutboundFetchOnHttp1({ HTTPS_PROXY: "http://127.0.0.1:9" });
    expect(Undici.getGlobalDispatcher()).toBeInstanceOf(Undici.EnvHttpProxyAgent);

    Undici.setGlobalDispatcher(new Undici.Agent());
    keepOutboundFetchOnHttp1({ NODE_USE_ENV_PROXY: "0", HTTPS_PROXY: "http://127.0.0.1:9" });
    expect(Undici.getGlobalDispatcher()).not.toBeInstanceOf(Undici.EnvHttpProxyAgent);

    Undici.setGlobalDispatcher(new Undici.Agent());
    keepOutboundFetchOnHttp1({ https_proxy: "", HTTPS_PROXY: "http://127.0.0.1:9" });
    expect(Undici.getGlobalDispatcher()).not.toBeInstanceOf(Undici.EnvHttpProxyAgent);

    Undici.setGlobalDispatcher(new Undici.Agent());
    keepOutboundFetchOnHttp1({ http_proxy: "", HTTP_PROXY: "http://127.0.0.1:9" });
    expect(Undici.getGlobalDispatcher()).not.toBeInstanceOf(Undici.EnvHttpProxyAgent);

    for (const invalid of [
      "socks5h://127.0.0.1:1080",
      "127.0.0.1:8080",
      "proxy.corp:8080",
      "http://[::1",
      "http://127.0.0.1:8080/path",
    ]) {
      Undici.setGlobalDispatcher(new Undici.Agent());
      expect(() => keepOutboundFetchOnHttp1({ HTTPS_PROXY: invalid })).not.toThrow();
      expect(Undici.getGlobalDispatcher()).not.toBeInstanceOf(Undici.EnvHttpProxyAgent);
    }
  });

  it("keeps loopback requests off an automatic env proxy when NO_PROXY is unset", async () => {
    vi.stubEnv("HTTPS_PROXY", "http://127.0.0.1:9");
    vi.stubEnv("NO_PROXY", undefined);
    vi.stubEnv("no_proxy", undefined);
    keepOutboundFetchOnHttp1({ HTTPS_PROXY: "http://127.0.0.1:9" });
    expect(await versionViaGlobalDispatcher()).toBe("1.1");
  });

  it("keeps loopback requests off an automatic env proxy in a derived dispatcher", async () => {
    vi.stubEnv("HTTPS_PROXY", "http://127.0.0.1:9");
    vi.stubEnv("NO_PROXY", undefined);
    vi.stubEnv("no_proxy", undefined);
    keepOutboundFetchOnHttp1({ HTTPS_PROXY: "http://127.0.0.1:9" });
    const derived = makeHttp1Dispatcher(Undici);
    try {
      const response = await Undici.request(origin, { dispatcher: derived });
      expect(await response.body.text()).toBe("1.1");
    } finally {
      await derived.destroy();
    }
  });

  it("shouldUseEnvProxy requires a proxy variable and no explicit NODE_USE_ENV_PROXY", () => {
    expect(shouldUseEnvProxy({})).toBe(false);
    expect(shouldUseEnvProxy({ http_proxy: "http://proxy:3128" })).toBe(true);
    expect(shouldUseEnvProxy({ HTTPS_PROXY: "  " })).toBe(false);
    expect(shouldUseEnvProxy({ NODE_USE_ENV_PROXY: "1" })).toBe(false);
    expect(shouldUseEnvProxy({ NODE_USE_ENV_PROXY: "0", HTTPS_PROXY: "http://proxy:3128" })).toBe(
      false,
    );
    expect(shouldUseEnvProxy({ HTTPS_PROXY: "http://user:pass@proxy:3128" })).toBe(true);
    expect(shouldUseEnvProxy({ HTTPS_PROXY: "socks5h://127.0.0.1:1080" })).toBe(false);
    expect(shouldUseEnvProxy({ HTTP_PROXY: "127.0.0.1:8080" })).toBe(false);
    expect(shouldUseEnvProxy({ HTTPS_PROXY: "proxy.corp:8080" })).toBe(false);
    expect(shouldUseEnvProxy({ HTTPS_PROXY: "http://[::1" })).toBe(false);
    expect(shouldUseEnvProxy({ HTTPS_PROXY: "http://proxy:3128/path" })).toBe(false);
    expect(
      shouldUseEnvProxy({
        HTTP_PROXY: "http://proxy:3128",
        HTTPS_PROXY: "socks5h://127.0.0.1:1080",
      }),
    ).toBe(false);
    expect(shouldUseEnvProxy({ https_proxy: "", HTTPS_PROXY: "http://proxy:3128" })).toBe(false);
    expect(shouldUseEnvProxy({ https_proxy: "  ", HTTPS_PROXY: "http://proxy:3128" })).toBe(false);
    expect(shouldUseEnvProxy({ http_proxy: "", HTTP_PROXY: "http://proxy:3128" })).toBe(false);
    expect(
      shouldUseEnvProxy({
        https_proxy: "",
        HTTPS_PROXY: "socks5h://127.0.0.1:1080",
        HTTP_PROXY: "http://proxy:3128",
      }),
    ).toBe(true);
  });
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
