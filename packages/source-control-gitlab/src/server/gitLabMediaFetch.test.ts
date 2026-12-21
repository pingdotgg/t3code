import { DEFAULT_SERVER_SETTINGS, type ServerSettingsPatch } from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as GitLabCliCredentials from "./GitLabCliCredentials.ts";
import * as GitLabCredentials from "./GitLabCredentials.ts";
import * as GitLabMediaFetch from "./gitLabMediaFetch.ts";

const SECRET = "66dbcd21ec5d24ed6ea225176098d52b";
const UPLOAD = `https://gitlab.example.com/group/app/uploads/${SECRET}/shot.png`;
const API = `https://gitlab.example.com/api/v4/projects/group%2Fapp/uploads/${SECRET}/shot.png`;

/** A GitLab that answers `respond`, with `token` as glab's stored login for gitlab.example.com. */
function fetchWith(
  token: string | null,
  respond: (url: string, authorization: string | undefined) => Response,
  url = UPLOAD,
  times = 1,
  gitlab: NonNullable<ServerSettingsPatch["sourceControlHosts"]>[string] = {},
) {
  const requests: Array<[string, string | undefined]> = [];
  let lookups = 0;
  const host = TestSourceControlHost.layer({
    settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, { sourceControlHosts: { gitlab } }),
    process: {
      run: (input) =>
        Effect.sync(() => {
          const [command, , key] = input.args;
          if (command === "config" && key === "is_oauth2") lookups++;
          const host = input.args[4];
          if (command !== "config" || key !== "token" || token === null || host === undefined)
            return TestSourceControlHost.processOutput("");
          return TestSourceControlHost.processOutput(`${token}\n`);
        }),
    },
  });
  const layer = Layer.merge(
    Layer.merge(GitLabCredentials.layer, GitLabCliCredentials.layer).pipe(Layer.provide(host)),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        requests.push([request.url, request.headers.authorization]);
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, respond(request.url, request.headers.authorization)),
        );
      }),
    ),
  );
  const status = Effect.gen(function* () {
    const fetchMedia = yield* GitLabMediaFetch.make;
    let status: number | undefined;
    for (let i = 0; i < times; i++) status = (yield* fetchMedia({ url, headers: {} }))?.status;
    return status;
  }).pipe(Effect.provide(layer), Effect.scoped);
  return { status, requests, lookups: () => lookups };
}

describe("GitLabMediaFetch", () => {
  beforeEach(() => {
    for (const name of ["GITLAB_HOST", "GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN"]) {
      vi.stubEnv(name, "");
    }
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.effect("prefers the token saved for the host over the glab login", () => {
    const { status, requests } = fetchWith(
      "stored",
      () => new Response(null, { status: 200 }),
      UPLOAD,
      1,
      { tokens: { "gitlab.example.com": "saved" } },
    );
    return Effect.gen(function* () {
      expect(yield* status).toBe(200);
      expect(requests).toEqual([[API, "Bearer saved"]]);
    });
  });

  it.effect("keeps a token saved for another port or scheme off the upload's origin", () => {
    const respond = () => new Response(null, { status: 200 });
    const otherPort = fetchWith(null, respond, UPLOAD, 1, {
      tokens: { "gitlab.example.com:8443": "saved" },
    });
    const plainHttp = fetchWith(null, respond, UPLOAD, 1, {
      tokens: { "http://gitlab.example.com": "saved" },
    });
    return Effect.gen(function* () {
      expect(yield* otherPort.status).toBeUndefined();
      expect(otherPort.requests).toEqual([]);
      expect(yield* plainHttp.status).toBeUndefined();
      expect(plainHttp.requests).toEqual([]);
    });
  });

  it.effect("asks nothing of a host turned off in Settings", () => {
    const { status, requests } = fetchWith(
      "stored",
      () => new Response(null, { status: 200 }),
      UPLOAD,
      1,
      { hosts: { "gitlab.example.com": { enabled: false } } },
    );
    return Effect.gen(function* () {
      expect(yield* status).toBeUndefined();
      expect(requests).toEqual([]);
    });
  });

  it.effect("reads the upload through the API with the glab login for its host", () => {
    const { status, requests } = fetchWith("stored", () => new Response(null, { status: 200 }));
    return Effect.gen(function* () {
      expect(yield* status).toBe(200);
      expect(requests).toEqual([[API, "Bearer stored"]]);
    });
  });

  it.effect("keeps the token off the object store a redirect hands the upload to", () => {
    const { status, requests } = fetchWith("stored", (url) =>
      url === API
        ? new Response(null, { status: 302, headers: { location: "https://objects.example/s" } })
        : new Response(null, { status: 200 }),
    );
    return Effect.gen(function* () {
      expect(yield* status).toBe(200);
      expect(requests).toEqual([
        [API, "Bearer stored"],
        ["https://objects.example/s", undefined],
      ]);
    });
  });

  it.effect("without a login, asks only gitlab.com, where public projects serve uploads", () => {
    const upload = `https://gitlab.com/group/app/uploads/${SECRET}/shot.png`;
    const api = `https://gitlab.com/api/v4/projects/group%2Fapp/uploads/${SECRET}/shot.png`;
    const publicUpload = fetchWith(null, () => new Response(null, { status: 200 }), upload);
    const selfHosted = fetchWith(null, () => new Response(null, { status: 200 }));
    return Effect.gen(function* () {
      expect(yield* publicUpload.status).toBe(200);
      expect(publicUpload.requests).toEqual([[api, undefined]]);
      expect(yield* selfHosted.status).toBeUndefined();
      expect(selfHosted.requests).toEqual([]);
    });
  });

  it.effect("drops a refused token and falls back to the upload itself", () => {
    const { status, requests, lookups } = fetchWith(
      "revoked",
      (url) => new Response(null, { status: url === API ? 401 : 200 }),
      UPLOAD,
      2,
    );
    return Effect.gen(function* () {
      expect(yield* status).toBe(200);
      expect(requests.slice(0, 3)).toEqual([
        [API, "Bearer revoked"],
        [API, undefined],
        [UPLOAD, undefined],
      ]);
      // The refused token is not reused: the next load asks glab again.
      expect(lookups()).toBe(2);
    });
  });

  it.effect("returns the API's 304 rather than failing it as a redirect", () => {
    const { status, requests } = fetchWith("stored", () => new Response(null, { status: 304 }));
    return Effect.gen(function* () {
      expect(yield* status).toBe(304);
      expect(requests).toHaveLength(1);
    });
  });
});
