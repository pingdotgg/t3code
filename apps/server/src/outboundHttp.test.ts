// oxlint-disable-next-line effecttsgo/node-builtin-import -- Local redirect fixture needs a plain Node HTTP server.
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import * as Undici from "undici";
import { afterAll, afterEach, beforeAll, describe, expect } from "vite-plus/test";

import {
  builtinFetchUsesHttp2,
  ignoreMacosTypeOfServiceEinval,
  installHttp1FetchDispatcher,
  keepOutboundFetchOnHttp1,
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

  it.effect.runIf(builtinFetchUsesHttp2(process.versions.undici))(
    "keepOutboundFetchOnHttp1 keeps loopback HTTP redirects to TLS on HTTP/1.1",
    () =>
      Effect.gen(function* () {
        const plain = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<NodeHttp.Server>((resolve) => {
                const httpServer = NodeHttp.createServer((_request, response) => {
                  response.writeHead(307, { Location: origin });
                  response.end();
                });
                httpServer.listen(0, "127.0.0.1", () => resolve(httpServer));
              }),
          ),
          (httpServer) =>
            Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  httpServer.closeAllConnections();
                  httpServer.close(() => resolve());
                }),
            ),
        );
        const redirectUrl = `http://127.0.0.1:${(plain.address() as NodeNet.AddressInfo).port}/mcp`;
        const originalFetch = globalThis.fetch;
        try {
          keepOutboundFetchOnHttp1();
          expect(Undici.getGlobalDispatcher()).toBe(defaultDispatcher);
          const redirectedVersion = yield* HttpClient.get(redirectUrl).pipe(
            Effect.flatMap((response) => response.text),
            Effect.provide(FetchHttpClient.layer),
          );
          expect(redirectedVersion).toBe("1.1");
          expect(yield* versionViaBuiltinFetch()).toBe("1.1");
          expect(globalThis.fetch).toBe(originalFetch);
        } finally {
          globalThis.fetch = originalFetch;
        }
      }).pipe(Effect.scoped),
  );
});

describe("keepOutboundFetchOnHttp1", () => {
  it("defers installing until the first fetch, restores fetch, and rejects on install failure", async () => {
    const calls: Array<string> = [];
    const baseFetch: typeof fetch = async (input) => {
      calls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return new Response("ok");
    };
    const target = { fetch: baseFetch };
    let installCount = 0;
    let shouldFail = false;

    const install = () => {
      if (shouldFail) throw new Error("undici missing");
      installCount += 1;
    };
    keepOutboundFetchOnHttp1("8.0.0", target, install);
    // Calling twice stays idempotent.
    keepOutboundFetchOnHttp1("8.0.0", target, install);
    expect(installCount).toBe(0);

    const capturedFetch = target.fetch;
    shouldFail = true;
    await expect(target.fetch("http://127.0.0.1:3773/mcp")).rejects.toThrow("undici missing");
    expect(target.fetch).not.toBe(baseFetch);

    shouldFail = false;
    await target.fetch("http://127.0.0.1:3773/mcp");
    expect(installCount).toBe(1);
    expect(target.fetch).toBe(baseFetch);

    // Even a previously captured reference never installs twice.
    await capturedFetch("https://example.com/");
    expect(installCount).toBe(1);
    expect(calls).toEqual(["http://127.0.0.1:3773/mcp", "https://example.com/"]);
  });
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
