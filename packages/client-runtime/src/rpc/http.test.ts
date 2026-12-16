import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import {
  makeEnvironmentHttpApiGroupClient,
  makeEnvironmentHttpApiGroupUrlBuilder,
} from "./http.ts";

const recordingClient = (requested: Array<string>) =>
  HttpClient.make((request, url) => {
    requested.push(url.toString());
    return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 503 })));
  });

const metadataClient = (httpClient: HttpClient.HttpClient, httpBaseUrl: string) =>
  makeEnvironmentHttpApiGroupClient(httpBaseUrl, "metadata").pipe(
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );

describe("environment HTTP API clients", () => {
  it.effect("are reused per HTTP client and origin, and send through their own", () =>
    Effect.gen(function* () {
      const toFirst: Array<string> = [];
      const toSecond: Array<string> = [];
      const first = recordingClient(toFirst);
      const second = recordingClient(toSecond);

      const client = yield* metadataClient(first, "https://a.test/some/path");
      expect(yield* metadataClient(first, "https://a.test/")).toBe(client);

      const other = yield* metadataClient(first, "https://b.test/");
      yield* Effect.ignore(other.descriptor());
      yield* Effect.ignore(other.descriptor());
      yield* Effect.ignore((yield* metadataClient(second, "https://a.test/")).descriptor());
      expect(toFirst).toEqual([
        "https://b.test/.well-known/t3/environment",
        "https://b.test/.well-known/t3/environment",
      ]);
      expect(toSecond).toEqual(["https://a.test/.well-known/t3/environment"]);
    }),
  );

  it.effect("load groups outside metadata and auth on first use", () =>
    Effect.gen(function* () {
      const requested: Array<string> = [];
      const projects = yield* makeEnvironmentHttpApiGroupClient("https://a.test/", "projects").pipe(
        Effect.provideService(HttpClient.HttpClient, recordingClient(requested)),
      );
      yield* Effect.ignore(projects.snapshot({ headers: {} }));
      expect(requested).toEqual(["https://a.test/api/projects"]);
    }),
  );

  it.effect("build URLs per group, reused per origin", () =>
    Effect.gen(function* () {
      const metadata = yield* makeEnvironmentHttpApiGroupUrlBuilder("https://a.test/x", "metadata");
      expect(yield* makeEnvironmentHttpApiGroupUrlBuilder("https://a.test/", "metadata")).toBe(
        metadata,
      );
      expect(metadata.descriptor()).toBe("https://a.test/.well-known/t3/environment");

      const projects = yield* makeEnvironmentHttpApiGroupUrlBuilder("https://b.test/", "projects");
      expect(yield* makeEnvironmentHttpApiGroupUrlBuilder("https://b.test/y", "projects")).toBe(
        projects,
      );
      expect(projects.snapshot()).toBe("https://b.test/api/projects");
    }),
  );
});
