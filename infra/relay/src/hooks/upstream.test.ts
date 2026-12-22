import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { parseHookPath } from "./HookForwarder.ts";
import { sendUpstream, type UpstreamHook } from "./upstream.ts";

const ENDPOINT_KEY = "deadbeefdeadbeef";
const TOKEN = "Zm9vYmFy_token-0123456789";
const METHODS = ["GET", "POST", "PUT", "PATCH"] as const;

/** Id and token segment pairs, as a sender could spell them, that must never reach an environment. */
const UNSAFE_SEGMENTS: ReadonlyArray<readonly [rawHookId: string, rawToken: string]> = [
  ["%2e%2e", TOKEN],
  [".%2e", TOKEN],
  ["%2E.", TOKEN],
  ["..", TOKEN],
  [".", TOKEN],
  ["hook-1", "%2e%2e"],
  ["hook-1", ".."],
  ["hook-1", "."],
  ["hook-1", "tok%2Fen"],
  ["hook-1", "tok%5Cen"],
  ["hook-1", "tok.en"],
  ["hook-1", "tok%25en"],
  ["..%2f..%2fapi%2fauth", "session"],
  ["%2e%2e%2f%2e%2e", TOKEN],
  ["..%5c..%5capi%5cauth", "session"],
  ["\\..\\..\\api\\auth", "session"],
  ["hook-1", "\\..\\..\\api\\auth"],
  ["hook%2F1", TOKEN],
  ["hook%5C1", TOKEN],
  ["hook%001", TOKEN],
  ["hook%0A1", TOKEN],
  ["hook%201", TOKEN],
  ["hook%3F1", TOKEN],
  ["hook%231", TOKEN],
  ["hook%", TOKEN],
  ["hook-1", "tok%zz"],
  ["h%C3%B6ok", TOKEN],
];

const recordingClient = () => {
  const urls: Array<string> = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      urls.push(request.url);
      return HttpClientResponse.fromWeb(request, new Response("", { status: 200 }));
    }),
  );
  return { urls, client };
};

const hook = (method: string, rawHookId: string, rawToken: string): UpstreamHook => ({
  id: "delivery-1",
  receivedAt: "2026-01-01T00:00:00.000Z",
  method,
  rawHookId,
  rawToken,
  query: "a=1",
  headers: {},
  body: new Uint8Array(0),
});

describe("parseHookPath", () => {
  it("decodes the hook URLs that environments hand out", () => {
    expect(
      parseHookPath(
        `/v1/hooks/${ENDPOINT_KEY}/scheduled-task%3A0b8f6f0e-1c2d-4e3f-8a9b-0c1d2e3f4a5b/${TOKEN}?a=1`,
      ),
    ).toEqual({
      endpointKey: ENDPOINT_KEY,
      hookId: "scheduled-task:0b8f6f0e-1c2d-4e3f-8a9b-0c1d2e3f4a5b",
      token: TOKEN,
      search: "?a=1",
    });
    expect(
      parseHookPath(
        `/v1/hooks/${ENDPOINT_KEY}/wf-my%2520flow%252E1.on-push/0b8f6f0e-1c2d-4e3f-8a9b-0c1d2e3f4a5b`,
      ),
    ).toMatchObject({ hookId: "wf-my%20flow%2E1.on-push" });
  });

  it.each(UNSAFE_SEGMENTS)("rejects %s/%s", (rawHookId, rawToken) => {
    expect(parseHookPath(`/v1/hooks/${ENDPOINT_KEY}/${rawHookId}/${rawToken}`)).toBeNull();
  });

  it.each([
    `/v1/hooks/${ENDPOINT_KEY}/hook-1/${TOKEN}/extra`,
    `/v1/hooks/${ENDPOINT_KEY}/hook-1//${TOKEN}`,
    `/v1/hooks/${ENDPOINT_KEY}//${TOKEN}`,
    `/v1/hooks/${ENDPOINT_KEY}/hook-1/../../api/auth/session`,
    `/v1/hooks/${ENDPOINT_KEY}/./${TOKEN}`,
  ])("rejects extra, empty and dot segments in %s", (path) => {
    expect(parseHookPath(path)).toBeNull();
  });
});

describe("sendUpstream", () => {
  it.effect("sends only the canonical /api/hooks/<hookId>/<token> path", () =>
    Effect.gen(function* () {
      const { urls, client } = recordingClient();
      for (const method of METHODS) {
        const sent = yield* sendUpstream(
          "https://env.example.test/",
          hook(method, "scheduled-task:a%62c", TOKEN),
        ).pipe(Effect.provideService(HttpClient.HttpClient, client));
        expect(Option.map(sent, (response) => response.status)).toEqual(Option.some(200));
      }
      expect(urls).toEqual(
        METHODS.map(() => `https://env.example.test/api/hooks/scheduled-task%3Aabc/${TOKEN}?a=1`),
      );
    }),
  );

  it.effect("fails without a request when a segment is unsafe, for every forwarded method", () =>
    Effect.gen(function* () {
      const { urls, client } = recordingClient();
      for (const method of METHODS) {
        for (const [rawHookId, rawToken] of UNSAFE_SEGMENTS) {
          const result = yield* sendUpstream(
            "https://env.example.test/",
            hook(method, rawHookId, rawToken),
          ).pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.result);
          expect(
            Result.isFailure(result) && result.failure._tag,
            `${method} ${rawHookId}/${rawToken}`,
          ).toBe("InvalidHookPath");
        }
      }
      expect(urls).toEqual([]);
    }),
  );
});
