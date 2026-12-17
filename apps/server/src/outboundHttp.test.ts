// oxlint-disable-next-line effecttsgo/node-builtin-import -- A plain HTTP fixture needs node:http.
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as Undici from "undici";
import { afterAll, afterEach, beforeAll, describe, expect } from "vite-plus/test";

import {
  builtinFetchUsesHttp2,
  ignoreMacosTypeOfServiceEinval,
  installDeferredHttp1FetchDispatcher,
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
const builtinFetch = globalThis.fetch;
const defaultAttemptTimeout = NodeNet.getDefaultAutoSelectFamilyAttemptTimeout();

beforeAll(async () => {
  NodeTls.setDefaultCACertificates([...defaultCaCertificates, TEST_CERT]);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `https://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}/`;
});

afterEach(() => {
  globalThis.fetch = builtinFetch;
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
    "keepOutboundFetchOnHttp1 installs it on the first fetch, before that fetch dispatches",
    () =>
      Effect.gen(function* () {
        keepOutboundFetchOnHttp1();
        expect(Undici.getGlobalDispatcher()).toBe(defaultDispatcher);
        expect(yield* versionViaBuiltinFetch()).toBe("1.1");
        expect(globalThis.fetch).toBe(builtinFetch);
      }),
  );

  it.runIf(builtinFetchUsesHttp2(process.versions.undici))(
    "installDeferredHttp1FetchDispatcher installs it without a fetch",
    () => {
      keepOutboundFetchOnHttp1();
      installDeferredHttp1FetchDispatcher();
      expect(globalThis.fetch).toBe(builtinFetch);
      expect(Undici.getGlobalDispatcher()).not.toBe(defaultDispatcher);
    },
  );

  it.effect.runIf(builtinFetchUsesHttp2(process.versions.undici))(
    "keepOutboundFetchOnHttp1 skips the dispatcher only for plain http that follows no redirect",
    () =>
      Effect.gen(function* () {
        const requests: Array<string> = [];
        const plain = yield* Effect.acquireRelease(
          Effect.callback<NodeHttp.Server>((resume) => {
            const httpServer = NodeHttp.createServer((request, response) => {
              requests.push(`${request.method} ${request.url}`);
              if (request.url === "/renew") response.writeHead(303, { Location: "/receipt" });
              if (request.url === "/redirect") response.writeHead(307, { Location: origin });
              response.end("plain");
            });
            httpServer.listen(0, "127.0.0.1", () => resume(Effect.succeed(httpServer)));
          }),
          (httpServer) =>
            Effect.callback<void>((resume) => {
              httpServer.closeAllConnections();
              httpServer.close(() => resume(Effect.void));
            }),
        );
        const plainOrigin = `http://127.0.0.1:${(plain.address() as NodeNet.AddressInfo).port}`;
        const text = (request: HttpClientRequest.HttpClientRequest) =>
          HttpClient.execute(request).pipe(
            Effect.flatMap((response) => response.text),
            Effect.provide(FetchHttpClient.layer),
          );
        const post = (path: string) =>
          HttpClientRequest.post(`${plainOrigin}${path}`).pipe(HttpClientRequest.bodyText("{}"));
        keepOutboundFetchOnHttp1();

        expect(
          yield* text(post("/")).pipe(
            Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
          ),
        ).toBe("plain");
        expect(Undici.getGlobalDispatcher()).toBe(defaultDispatcher);

        expect(yield* text(post("/renew"))).toBe("plain");
        expect(requests).toEqual(["POST /", "POST /renew", "GET /receipt"]);
        expect(globalThis.fetch).toBe(builtinFetch);
        expect(yield* text(HttpClientRequest.get(`${plainOrigin}/redirect`))).toBe("1.1");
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
