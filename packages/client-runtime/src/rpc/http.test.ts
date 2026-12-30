import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpForbiddenError } from "@t3tools/contracts/environmentConnectHttp";
import {
  PullRequestOperationError,
  PullRequestUnavailableError,
} from "@t3tools/contracts/pullRequest";
import { SpeechSynthesisError } from "@t3tools/contracts/readAloud";
import { CloudSpeechError, OpenRouterSignInError } from "@t3tools/contracts/speech";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { mSource } from "gt-i18n";

import {
  environmentRequestFailure,
  executeEnvironmentHttpRequest,
  layerRemoteHttpClient,
  makeEnvironmentHttpApiGroupClient,
  makeEnvironmentHttpApiUrlBuilder,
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

      yield* Effect.ignore((yield* metadataClient(first, "https://b.test/")).descriptor());
      yield* Effect.ignore((yield* metadataClient(second, "https://a.test/")).descriptor());
      expect(toFirst).toEqual(["https://b.test/.well-known/t3/environment"]);
      expect(toSecond).toEqual(["https://a.test/.well-known/t3/environment"]);

      expect(makeEnvironmentHttpApiUrlBuilder("https://a.test/x")).toBe(
        makeEnvironmentHttpApiUrlBuilder("https://a.test/"),
      );
      expect(makeEnvironmentHttpApiUrlBuilder("https://b.test/").metadata.descriptor()).toBe(
        "https://b.test/.well-known/t3/environment",
      );
    }),
  );

  it.effect("preserves declared domain errors instead of wrapping them as fetch failures", () =>
    Effect.gen(function* () {
      const baseUrl = "http://127.0.0.1:49477";
      const runWithResponse = <A, E>(
        response: Response,
        call: () => Effect.Effect<A, E, HttpClient.HttpClient>,
      ) =>
        Effect.flip(executeEnvironmentHttpRequest(`${baseUrl}/api/test`, 5_000, call())).pipe(
          Effect.provide(layerRemoteHttpClient(() => Promise.resolve(response))),
        );

      const forbidden = yield* runWithResponse(
        Response.json(
          { _tag: "EnvironmentHttpForbiddenError", message: "Remote clients are disabled." },
          { status: 403 },
        ),
        () =>
          makeEnvironmentHttpApiGroupClient(baseUrl, "auth").pipe(
            Effect.flatMap((client) => client.pairingCredential({ headers: {}, payload: {} })),
          ),
      );
      expect(forbidden).toBeInstanceOf(EnvironmentHttpForbiddenError);
      expect(forbidden.message).toBe("Remote clients are disabled.");
      expect(environmentRequestFailure(forbidden, "Work Mac")).toBeNull();

      const prOperation = yield* runWithResponse(
        Response.json(
          {
            _tag: "PullRequestOperationError",
            operation: "diff",
            detail: "rate limit exceeded",
            reason: "not-found",
          },
          { status: 503 },
        ),
        () =>
          makeEnvironmentHttpApiGroupClient(baseUrl, "pullRequests").pipe(
            Effect.flatMap((client) =>
              client.diff({
                headers: {},
                payload: { projectId: ProjectId.make("p1"), repository: "org/repo", number: 7 },
              }),
            ),
          ),
      );
      expect(prOperation).toBeInstanceOf(PullRequestOperationError);
      expect(prOperation._tag).toBe("PullRequestOperationError");
      expect(prOperation.message).not.toContain("127.0.0.1");

      const prUnavailable = yield* runWithResponse(
        Response.json(
          { _tag: "PullRequestUnavailableError", reason: "cli-unauthenticated" },
          { status: 503 },
        ),
        () =>
          makeEnvironmentHttpApiGroupClient(baseUrl, "pullRequests").pipe(
            Effect.flatMap((client) =>
              client.diff({
                headers: {},
                payload: { projectId: ProjectId.make("p1"), repository: "org/repo", number: 7 },
              }),
            ),
          ),
      );
      expect(prUnavailable).toBeInstanceOf(PullRequestUnavailableError);
      expect(prUnavailable.message).toBe("This host has no working credentials.");

      const speechSynthesis = yield* runWithResponse(
        Response.json(
          { _tag: "SpeechSynthesisError", provider: "xai", reason: "missing-key" },
          { status: 422 },
        ),
        () =>
          makeEnvironmentHttpApiGroupClient(baseUrl, "voice").pipe(
            Effect.flatMap((client) =>
              client.synthesisModels({ headers: {}, params: { provider: "xai" } }),
            ),
          ),
      );
      expect(speechSynthesis).toBeInstanceOf(SpeechSynthesisError);

      const cloudSpeech = yield* runWithResponse(
        Response.json(
          { _tag: "CloudSpeechError", provider: "openrouter", reason: "rate-limit" },
          { status: 422 },
        ),
        () =>
          makeEnvironmentHttpApiGroupClient(baseUrl, "voice").pipe(
            Effect.flatMap((client) => client.cloudModels({ headers: {} })),
          ),
      );
      expect(cloudSpeech).toBeInstanceOf(CloudSpeechError);

      const openRouterSignIn = yield* runWithResponse(
        Response.json({ _tag: "OpenRouterSignInError", reason: "expired" }, { status: 422 }),
        () =>
          makeEnvironmentHttpApiGroupClient(baseUrl, "voice").pipe(
            Effect.flatMap((client) =>
              client.finishOpenRouterSignIn({ headers: {}, payload: { state: "s", code: "c" } }),
            ),
          ),
      );
      expect(openRouterSignIn).toBeInstanceOf(OpenRouterSignInError);
    }),
  );

  it.effect("still maps transport, undeclared status, and invalid JSON errors", () =>
    Effect.gen(function* () {
      const baseUrl = "http://127.0.0.1:49477";
      const descriptorCall = () =>
        makeEnvironmentHttpApiGroupClient(baseUrl, "metadata").pipe(
          Effect.flatMap((client) => client.descriptor()),
        );

      const networkError = yield* Effect.flip(
        executeEnvironmentHttpRequest(
          `${baseUrl}/.well-known/t3/environment`,
          5_000,
          descriptorCall(),
        ),
      ).pipe(
        Effect.provide(
          layerRemoteHttpClient(() => Promise.reject(new TypeError("connect refused"))),
        ),
      );
      expect(networkError._tag).toBe("RemoteEnvironmentAuthFetchError");
      expect(mSource(environmentRequestFailure(networkError, "Work Mac")!)).toBe(
        "Work Mac didn't answer.",
      );

      const undeclaredStatus = yield* Effect.flip(
        executeEnvironmentHttpRequest(
          `${baseUrl}/.well-known/t3/environment`,
          5_000,
          descriptorCall(),
        ),
      ).pipe(
        Effect.provide(
          layerRemoteHttpClient(() =>
            Promise.resolve(new Response("bad gateway", { status: 502 })),
          ),
        ),
      );
      expect(undeclaredStatus._tag).toBe("RemoteEnvironmentAuthUndeclaredStatusError");
      expect(mSource(environmentRequestFailure(undeclaredStatus, "Work Mac")!)).toBe(
        "Work Mac gave an unexpected answer.",
      );

      const invalidJson = yield* Effect.flip(
        executeEnvironmentHttpRequest(
          `${baseUrl}/.well-known/t3/environment`,
          5_000,
          descriptorCall(),
        ),
      ).pipe(
        Effect.provide(
          layerRemoteHttpClient(() => Promise.resolve(Response.json({ invalid: true }))),
        ),
      );
      expect(invalidJson._tag).toBe("RemoteEnvironmentAuthInvalidJsonError");
      expect(mSource(environmentRequestFailure(invalidJson, "Work Mac")!)).toBe(
        "Work Mac gave an unexpected answer.",
      );
    }),
  );
});
