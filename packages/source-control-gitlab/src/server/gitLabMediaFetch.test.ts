import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as GitLabCli from "./GitLabCli.ts";
import * as GitLabMediaFetch from "./gitLabMediaFetch.ts";

const SECRET = "648d97c6eef5fc5df8d1004565b3ee5a";
const TOKEN = "glpat-test-token";
const TOKEN_OUTPUT = `${TOKEN}\n`;

type ProcessInput = Parameters<SourceControlHost.SourceControlHost["Service"]["process"]["run"]>[0];

const makeHarness = (options: {
  readonly environment?: NodeJS.ProcessEnv;
  readonly glab?: (input: ProcessInput) => SourceControlHost.SourceControlProcessOutput;
  readonly respond: (
    url: string,
    headers: Readonly<Record<string, string | undefined>>,
  ) => Response;
}) => {
  const requests: Array<{
    readonly url: string;
    readonly headers: Readonly<Record<string, string | undefined>>;
  }> = [];
  const processCalls: ProcessInput[] = [];
  const environment = options.environment ?? {};
  const hostLayer = TestSourceControlHost.layer({
    process: {
      run: (input) =>
        Effect.sync(() => {
          processCalls.push(input);
          if (input.command !== "glab") return TestSourceControlHost.processOutput("");
          return options.glab?.(input) ?? TestSourceControlHost.processOutput(TOKEN_OUTPUT);
        }),
    },
  });
  const cliLayer = GitLabCli.layer.pipe(
    Layer.provide(hostLayer),
    Layer.provide(Layer.succeed(HostProcess.Environment, environment)),
    Layer.provide(NodeServices.layer),
  );
  const layer = Layer.mergeAll(
    cliLayer,
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          requests.push({ url: request.url, headers: request.headers });
          return HttpClientResponse.fromWeb(request, options.respond(request.url, request.headers));
        }),
      ),
    ),
    Layer.succeed(HostProcess.Environment, environment),
    Layer.succeed(HostProcess.WorkingDirectory, "/workspace"),
  );
  return { layer, requests, processCalls };
};

const fetchOnce = (
  harness: ReturnType<typeof makeHarness>,
  url: string,
  headers: Readonly<Record<string, string>> = { range: "bytes=0-0" },
) =>
  Effect.gen(function* () {
    const { fetchMedia } = yield* GitLabMediaFetch.make;
    return yield* fetchMedia({ url, headers });
  }).pipe(Effect.scoped, Effect.provide(harness.layer));

describe("GitLabMediaFetch", () => {
  it.effect("reads a project upload through the uploads API with the glab token", () => {
    const sourceUrl = `https://gitlab.example.test/group/sub/project/uploads/${SECRET}/shot.png`;
    const apiUrl = `https://gitlab.example.test/api/v4/projects/group%2Fsub%2Fproject/uploads/${SECRET}/shot.png`;
    const harness = makeHarness({
      respond: (url, headers) => {
        expect(url).toBe(apiUrl);
        expect(headers.authorization).toBe(`Bearer ${TOKEN}`);
        expect(headers.range).toBe("bytes=0-0");
        return new Response(null, { status: 206, headers: { "content-type": "image/png" } });
      },
    });
    return Effect.gen(function* () {
      const response = yield* fetchOnce(harness, sourceUrl);
      expect(response?.status).toBe(206);
      expect(harness.requests.map(({ url }) => url)).toEqual([apiUrl]);
      expect(harness.processCalls).toContainEqual(
        expect.objectContaining({
          command: "glab",
          cwd: "/workspace",
          args: ["config", "get", "token", "--host", "gitlab.example.test"],
          env: expect.objectContaining({ GITLAB_HOST: "gitlab.example.test" }),
          timeoutMs: 10_000,
          maxOutputBytes: 8_000,
        }),
      );
    });
  });

  it.effect("follows a redirect to storage without sending the GitLab token", () => {
    const sourceUrl = `https://gitlab.example.test/group/project/uploads/${SECRET}/shot.png`;
    const storageUrl = "https://storage.example.test/object?sig=1";
    const harness = makeHarness({
      respond: (url) =>
        url.startsWith("https://gitlab.example.test/api/")
          ? new Response(null, { status: 302, headers: { location: storageUrl } })
          : new Response(null, { status: 200, headers: { "content-type": "image/png" } }),
    });
    return Effect.gen(function* () {
      const response = yield* fetchOnce(harness, sourceUrl);
      expect(response?.status).toBe(200);
      expect(harness.requests.map(({ url, headers }) => [url, headers.authorization])).toEqual([
        [
          `https://gitlab.example.test/api/v4/projects/group%2Fproject/uploads/${SECRET}/shot.png`,
          `Bearer ${TOKEN}`,
        ],
        [storageUrl, undefined],
      ]);
    });
  });

  it.effect("rejects a same-host redirect to plain HTTP", () => {
    const harness = makeHarness({
      respond: () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://gitlab.example.test/storage/shot.png" },
        }),
    });
    return Effect.gen(function* () {
      const url = `https://gitlab.example.test/group/project/uploads/${SECRET}/shot.png`;
      expect(yield* fetchOnce(harness, url)).toBeNull();
      expect(harness.requests).toHaveLength(1);
    });
  });

  it.effect("uses the environment token only for glab's default host", () => {
    const publicHarness = makeHarness({
      environment: { GITLAB_TOKEN: "env-token" },
      respond: (url, headers) => {
        expect(url).toBe(
          `https://gitlab.com/api/v4/projects/group%2Fproject/uploads/${SECRET}/shot.png`,
        );
        expect(headers.authorization).toBe("Bearer env-token");
        return new Response(null, { status: 200, headers: { "content-type": "image/png" } });
      },
    });
    const selfHostedHarness = makeHarness({
      environment: { GITLAB_TOKEN: "env-token" },
      respond: (url, headers) => {
        expect(url).toBe(
          `https://gitlab.example.test/api/v4/projects/group%2Fproject/uploads/${SECRET}/shot.png`,
        );
        expect(headers.authorization).toBe(`Bearer ${TOKEN}`);
        return new Response(null, { status: 200, headers: { "content-type": "image/png" } });
      },
    });
    return Effect.gen(function* () {
      expect(
        (yield* fetchOnce(
          publicHarness,
          `https://gitlab.com/group/project/uploads/${SECRET}/shot.png`,
        ))?.status,
      ).toBe(200);
      expect(publicHarness.processCalls).toEqual([]);

      expect(
        (yield* fetchOnce(
          selfHostedHarness,
          `https://gitlab.example.test/group/project/uploads/${SECRET}/shot.png`,
        ))?.status,
      ).toBe(200);
      expect(selfHostedHarness.processCalls).toHaveLength(1);
    });
  });

  it.effect(
    "refuses self-hosted uploads without an HTTPS login but reads gitlab.com anonymously",
    () => {
      const selfHosted = makeHarness({
        glab: () =>
          TestSourceControlHost.processOutput("", {
            exitCode: ChildProcessSpawner.ExitCode(1),
          }),
        respond: () => {
          throw new Error("self-hosted media without a credential must not be fetched");
        },
      });
      const publicHarness = makeHarness({
        glab: () =>
          TestSourceControlHost.processOutput("", { exitCode: ChildProcessSpawner.ExitCode(1) }),
        respond: (url, headers) => {
          expect(url).toBe(
            `https://gitlab.com/api/v4/projects/group%2Fproject/uploads/${SECRET}/shot.png`,
          );
          expect(headers.authorization).toBeUndefined();
          return new Response(null, { status: 200, headers: { "content-type": "image/png" } });
        },
      });
      return Effect.gen(function* () {
        expect(
          yield* fetchOnce(
            selfHosted,
            `https://gitlab.example.test/group/project/uploads/${SECRET}/shot.png`,
          ),
        ).toBeNull();
        expect(selfHosted.requests).toEqual([]);
        expect(selfHosted.processCalls).toHaveLength(1);

        const plainHttp = makeHarness({
          respond: () => {
            throw new Error("a GitLab token must never be sent over plain HTTP");
          },
        });
        expect(
          yield* fetchOnce(
            plainHttp,
            `http://gitlab.example.test/group/project/uploads/${SECRET}/shot.png`,
          ),
        ).toBeNull();
        expect(plainHttp.processCalls).toEqual([]);

        const canFetch = (harness: ReturnType<typeof makeHarness>, url: string) =>
          Effect.gen(function* () {
            const { canFetchMedia } = yield* GitLabMediaFetch.make;
            return yield* canFetchMedia(url);
          }).pipe(Effect.scoped, Effect.provide(harness.layer));
        expect(
          yield* canFetch(
            selfHosted,
            `https://gitlab.example.test/group/project/uploads/${SECRET}/shot.png`,
          ),
        ).toBe(false);
        expect(
          yield* canFetch(
            selfHosted,
            `https://cdn.example.test/team/gallery/uploads/${SECRET}/photo.png`,
          ),
        ).toBe(false);
        expect(
          yield* canFetch(
            publicHarness,
            `http://gitlab.com/group/project/uploads/${SECRET}/shot.png`,
          ),
        ).toBe(false);
        expect(
          yield* canFetch(
            publicHarness,
            `https://gitlab.com/group/project/uploads/${SECRET}/shot.png`,
          ),
        ).toBe(true);

        expect(
          (yield* fetchOnce(
            publicHarness,
            `https://gitlab.com/group/project/uploads/${SECRET}/shot.png`,
          ))?.status,
        ).toBe(200);
      });
    },
  );
});
