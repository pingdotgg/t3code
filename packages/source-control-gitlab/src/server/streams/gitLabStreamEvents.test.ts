import { assert, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, VcsProcessExitError } from "@t3tools/contracts";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as References from "effect/References";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";

import { driver } from "../driver.ts";
import * as GitLabCli from "../GitLabCli.ts";
import * as GitLabStreamEvents from "./gitLabStreamEvents.ts";

const origin = "https://streams.example.com:8443";
const target = {
  cwd: "/checkout",
  host: "gitlab.example.com",
  repository: "group/nested/project & tools",
  number: 17,
};
const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  gitlabStreamHosts: { "gitlab.example.com": origin },
};
const endpoint = "https://streams.example.com:8443/subscribe/mr/123/17";
const projectArgs = ["api", "projects/group%2Fnested%2Fproject%20%26%20tools"];
const tokenArgs = ["config", "get", "token", "--host", "gitlab.example.com"];
const close = (reason: string) => "event: close\ndata: " + JSON.stringify({ reason }) + "\n\n";
const sse = (...chunks: ReadonlyArray<string>) =>
  new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    }),
  );

type Execute = GitLabCli.GitLabCli["Service"]["execute"];
type Request = HttpClientRequest.HttpClientRequest;

const cliFailure = (cause: unknown) =>
  new GitLabCli.GitLabCliCommandError({
    cwd: target.cwd,
    operation: "execute",
    command: "glab",
    cause,
  });

function fixture(
  options: {
    readonly hostSettings?: typeof DEFAULT_SERVER_SETTINGS;
    readonly project?: Execute;
    readonly token?: Execute;
    readonly answer?: (
      request: Request,
      attempt: number,
    ) => Response | "transport-error" | "no-response";
  } = {},
) {
  const commands: Array<Parameters<Execute>[0]> = [];
  const requests: Array<Request> = [];
  const requestOptions: Array<{ redirect: RequestRedirect | undefined; tracingDisabled: boolean }> =
    [];
  const signals: Array<AbortSignal> = [];
  const client = HttpClient.make((request, _url, signal, fiber) => {
    requests.push(request);
    signals.push(signal);
    requestOptions.push({
      redirect: Context.getOrUndefined(fiber.context, FetchHttpClient.RequestInit)?.redirect,
      tracingDisabled: fiber.getRef(HttpClient.TracerDisabledWhen)(request),
    });
    const answer =
      options.answer?.(request, requests.length) ?? new Response(null, { status: 404 });
    if (answer === "no-response") return Effect.never;
    return answer === "transport-error"
      ? Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause: "private response text" }),
          }),
        )
      : Effect.succeed(HttpClientResponse.fromWeb(request, answer));
  });
  const execute: Execute = (input) =>
    Effect.suspend(() => {
      commands.push(input);
      switch (input.args[0]) {
        case "api":
          return (
            options.project?.(input) ??
            Effect.succeed(TestSourceControlHost.processOutput('{"id":123}'))
          );
        case "config":
          return (
            options.token?.(input) ??
            Effect.succeed(TestSourceControlHost.processOutput(" token-secret \n"))
          );
        default:
          return Effect.die("Unexpected GitLab CLI command");
      }
    });
  const host = TestSourceControlHost.layer({ settings: options.hostSettings ?? settings });
  const make = GitLabStreamEvents.make.pipe(
    Effect.provide(Layer.mock(GitLabCli.GitLabCli)({ execute })),
    Effect.provideService(HttpClient.HttpClient, client),
  );
  return {
    commands,
    requests,
    signals,
    requestOptions,
    host,
    client,
    make,
    events: make.pipe(Effect.provide(host)),
  };
}

const reconnects = Effect.gen(function* () {
  const ready = yield* Queue.unbounded<void>();
  const logger = Logger.make(({ message }) => {
    if (Array.isArray(message) && message[0] === "GitLab event feed reconnecting") {
      Queue.offerUnsafe(ready, undefined);
    }
  });
  return {
    layer: Layer.merge(Logger.layer([logger]), Layer.succeed(References.MinimumLogLevel, "Debug")),
    next: Queue.take(ready),
  };
});

const fixedRandom: Random.Random = { nextIntUnsafe: () => 0, nextDoubleUnsafe: () => 0.5 };

it.effect.each([
  { name: "an empty map", matches: {}, input: target },
  { name: "only another host configured", matches: { "other.example.com": origin }, input: target },
  {
    name: "no host on the input",
    matches: settings.gitlabStreamHosts,
    input: { ...target, host: undefined },
  },
])("ends without I/O with $name", ({ matches, input }) =>
  Effect.gen(function* () {
    const mock = fixture({ hostSettings: { ...settings, gitlabStreamHosts: matches } });
    const events = yield* mock.events;
    assert.deepStrictEqual(yield* Stream.runCollect(events(input as typeof target)), []);
    assert.deepStrictEqual(mock.commands, []);
    assert.deepStrictEqual(mock.requests, []);
  }),
);

it.effect.each([
  "",
  "not a URL",
  "//streams.example.com",
  "http://streams.example.com",
  "https://account@streams.example.com",
  "https://:password@streams.example.com",
  "https://streams.example.com?query=1",
  "https://streams.example.com?",
  "https://streams.example.com#fragment",
  "https://streams.example.com#",
])("ends before glab for invalid origin %j", (value) =>
  Effect.gen(function* () {
    const mock = fixture({
      hostSettings: { ...settings, gitlabStreamHosts: { [target.host]: value } },
    });
    const events = yield* mock.events;
    assert.deepStrictEqual(yield* Stream.runCollect(events(target)), []);
    assert.deepStrictEqual(mock.commands, []);
    assert.deepStrictEqual(mock.requests, []);
  }),
);

it.effect("reads configuration again on reconnect and stops after the host is removed", () =>
  Effect.gen(function* () {
    const reconnectOrigin = "https://other-streams.example.com";
    let current: typeof DEFAULT_SERVER_SETTINGS = settings;
    const mock = fixture({
      answer: (_request, attempt) => {
        if (attempt === 1) {
          current = { ...settings, gitlabStreamHosts: { [target.host]: reconnectOrigin } };
          return sse("retry: 100\n");
        }
        current = { ...settings, gitlabStreamHosts: {} };
        return sse();
      },
    });
    const host = yield* SourceControlHost.SourceControlHost;
    const events = yield* mock.make.pipe(
      Effect.provideService(SourceControlHost.SourceControlHost, {
        ...host,
        settings: { ...host.settings, get: Effect.sync(() => current) },
      }),
    );
    const reconnect = yield* reconnects;
    const fiber = yield* Stream.runCollect(events(target)).pipe(
      Effect.provide(reconnect.layer),
      Effect.forkChild,
    );
    yield* reconnect.next;
    yield* TestClock.adjust(3000);
    assert.strictEqual(mock.requests.length, 2);
    yield* reconnect.next;
    yield* TestClock.adjust(3000);
    assert.deepStrictEqual(yield* Fiber.join(fiber), [undefined, undefined]);
    assert.deepStrictEqual(
      mock.requests.map(({ url }) => url),
      [endpoint, "https://other-streams.example.com/subscribe/mr/123/17"],
    );
    assert.deepStrictEqual(
      mock.commands.map(({ args }) => args),
      [projectArgs, tokenArgs, tokenArgs],
    );
  }).pipe(Effect.provide(TestSourceControlHost.layer({ settings }))),
);

it.effect(
  "shares an in-flight project lookup and its result by host and project across feeds",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const mock = fixture({
        hostSettings: {
          ...settings,
          gitlabStreamHosts: { ...settings.gitlabStreamHosts, "other.example.com": origin },
        },
        project: ({ host, args }) =>
          host === target.host && args[1] === projectArgs[1]
            ? Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as(TestSourceControlHost.processOutput('{"id":123}')),
              )
            : Effect.succeed(
                TestSourceControlHost.processOutput(
                  host === target.host ? '{"id":10}' : '{"id":20}',
                ),
              ),
        answer: () => sse(close("terminal")),
      });
      const events = yield* mock.events;
      const first = yield* Stream.runCount(events(target)).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      const secondTarget = { ...target, cwd: "/another-checkout", number: 18 };
      const second = yield* Stream.runCount(events(secondTarget)).pipe(Effect.forkChild);
      yield* TestClock.adjust(0);
      assert.deepStrictEqual(mock.commands, [
        { cwd: target.cwd, host: target.host, args: projectArgs },
      ]);
      yield* Deferred.succeed(release, undefined);
      assert.strictEqual(yield* Fiber.join(first), 1);
      assert.strictEqual(yield* Fiber.join(second), 1);
      assert.strictEqual(yield* Stream.runCount(events({ ...target, number: 19 })), 1);
      assert.strictEqual(
        yield* Stream.runCount(events({ ...target, repository: "group/other" })),
        1,
      );
      assert.strictEqual(
        yield* Stream.runCount(events({ ...target, host: "other.example.com" })),
        1,
      );
      assert.deepStrictEqual(
        mock.commands.filter(({ args }) => args[0] === "api"),
        [
          { cwd: target.cwd, host: target.host, args: projectArgs },
          { cwd: target.cwd, host: target.host, args: ["api", "projects/group%2Fother"] },
          { cwd: target.cwd, host: "other.example.com", args: projectArgs },
        ],
      );
      assert.deepStrictEqual(mock.requests.map(({ url }) => url).sort(), [
        "https://streams.example.com:8443/subscribe/mr/10/17",
        endpoint,
        "https://streams.example.com:8443/subscribe/mr/123/18",
        "https://streams.example.com:8443/subscribe/mr/123/19",
        "https://streams.example.com:8443/subscribe/mr/20/17",
      ]);
    }),
);

const notFound = cliFailure(
  new VcsProcessExitError({
    operation: "GitLabCli.execute",
    command: "glab",
    cwd: target.cwd,
    exitCode: 1,
    detail: "Project unavailable",
    failureKind: "not-found",
  }),
);

it.effect.each([
  { name: "a CLI 404", project: () => Effect.fail(notFound) },
  ...["", "{", "{}", "null", '{"id":"123"}', '{"id":1.5}', '{"id":9007199254740992}'].map(
    (stdout) => ({
      name: JSON.stringify(stdout),
      project: () => Effect.succeed(TestSourceControlHost.processOutput(stdout)),
    }),
  ),
])("ends without contacting the stream when a project lookup returns $name", ({ project }) =>
  Effect.gen(function* () {
    const mock = fixture({ project });
    const events = yield* mock.events;
    const fiber = yield* Stream.runCollect(events(target)).pipe(Effect.forkChild);
    yield* TestClock.adjust(4500);
    assert.deepStrictEqual(
      mock.commands.map(({ args }) => args),
      [projectArgs],
    );
    assert.deepStrictEqual(mock.requests, []);
    assert.deepStrictEqual(yield* Fiber.join(fiber), []);
  }).pipe(Effect.provideService(Random.Random, fixedRandom)),
);

it.effect("retries with the remaining checkout if the original project lookup is cancelled", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const newTarget = { ...target, cwd: "/another-checkout" };
    const mock = fixture({
      project: ({ cwd }) =>
        cwd === target.cwd
          ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
          : Effect.succeed(TestSourceControlHost.processOutput('{"id":123}')),
      answer: () => sse(close("terminal")),
    });
    const events = yield* mock.events;
    const first = yield* Stream.runCollect(events(target)).pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    const second = yield* Stream.runCollect(events(newTarget)).pipe(Effect.forkChild);
    yield* TestClock.adjust(0);
    assert.deepStrictEqual(mock.commands, [
      { cwd: target.cwd, host: target.host, args: projectArgs },
    ]);
    yield* Fiber.interrupt(first);
    yield* TestClock.adjust(4500);
    assert.deepStrictEqual(
      mock.requests.map(({ url }) => url),
      [endpoint],
    );
    assert.deepStrictEqual(yield* Fiber.join(second), [undefined]);
    assert.deepStrictEqual(mock.commands, [
      { cwd: target.cwd, host: target.host, args: projectArgs },
      { cwd: newTarget.cwd, host: target.host, args: projectArgs },
      { cwd: newTarget.cwd, host: target.host, args: tokenArgs },
    ]);
  }).pipe(Effect.provideService(Random.Random, fixedRandom)),
);

it.effect("backs off on a transient project lookup failure and tries the lookup again", () =>
  Effect.gen(function* () {
    let lookups = 0;
    const mock = fixture({
      project: () =>
        ++lookups === 1
          ? Effect.fail(cliFailure("temporary error"))
          : Effect.succeed(TestSourceControlHost.processOutput('{"id":123}')),
      answer: () => sse(close("terminal")),
    });
    const events = yield* mock.events;
    const fiber = yield* Stream.runCollect(events(target)).pipe(Effect.forkChild);
    yield* TestClock.adjust(4499);
    assert.deepStrictEqual(
      mock.commands.map(({ args }) => args),
      [projectArgs],
    );
    assert.deepStrictEqual(mock.requests, []);
    yield* TestClock.adjust(1);
    assert.deepStrictEqual(
      mock.requests.map(({ url }) => url),
      [endpoint],
    );
    assert.deepStrictEqual(yield* Fiber.join(fiber), [undefined]);
    assert.deepStrictEqual(
      mock.commands.map(({ args }) => args),
      [projectArgs, projectArgs, tokenArgs],
    );
  }).pipe(Effect.provideService(Random.Random, fixedRandom)),
);

it.effect(
  "reads a fresh trimmed token for each HTTPS GET and emits once per 200 even when resuming",
  () =>
    Effect.gen(function* () {
      let tokenReads = 0;
      const mock = fixture({
        token: () =>
          Effect.succeed(
            TestSourceControlHost.processOutput(
              ++tokenReads === 1 ? " first-token \n" : "\trotated-token ",
            ),
          ),
        answer: (_request, attempt) =>
          attempt === 1
            ? sse(": ping\n\nevent: snapshot\ndata: private response text\n\nid: 4\n\n")
            : sse(close("terminal")),
      });
      const events = yield* mock.events;
      const input = { ...target, host: "GITLAB.EXAMPLE.COM" };
      const changes: Array<void> = [];
      const reconnect = yield* reconnects;
      const fiber = yield* events(input).pipe(
        Stream.runForEach((value) => Effect.sync(() => changes.push(value))),
        Effect.provide(reconnect.layer),
        Effect.forkChild,
      );
      yield* reconnect.next;
      yield* TestClock.adjust(2999);
      assert.deepStrictEqual(changes, [undefined]);
      assert.strictEqual(mock.requests.length, 1);
      yield* TestClock.adjust(1);
      assert.strictEqual(mock.requests.length, 2);
      yield* Fiber.join(fiber);
      assert.deepStrictEqual(changes, [undefined, undefined]);
      assert.deepStrictEqual(mock.commands, [
        { cwd: target.cwd, host: input.host, args: projectArgs },
        {
          cwd: target.cwd,
          host: input.host,
          args: ["config", "get", "token", "--host", input.host],
        },
        {
          cwd: target.cwd,
          host: input.host,
          args: ["config", "get", "token", "--host", input.host],
        },
      ]);
      assert.deepStrictEqual(
        mock.requests.map(({ method, url, headers, body }) => ({
          method,
          url,
          headers: Object.fromEntries(Object.entries(headers)),
          body: body._tag,
        })),
        [
          {
            method: "GET",
            url: endpoint,
            headers: { authorization: "Bearer first-token", accept: "text/event-stream" },
            body: "Empty",
          },
          {
            method: "GET",
            url: endpoint,
            headers: {
              authorization: "Bearer rotated-token",
              accept: "text/event-stream",
              "last-event-id": "4",
            },
            body: "Empty",
          },
        ],
      );
      assert.deepStrictEqual(mock.requestOptions, [
        { redirect: "manual", tracingDisabled: true },
        { redirect: "manual", tracingDisabled: true },
      ]);
    }),
);

it.effect(
  "emits once for every live frame, discards large data, and includes no cursor or payload in emissions",
  () =>
    Effect.gen(function* () {
      const mock = fixture({
        answer: () =>
          sse(
            "event: snapshot\nid: initial\ndata: {}\n\n",
            "event: note\nid: note-1\nda",
            "ta: " + "x".repeat(4_194_305) + "\n\n",
            "event: pipeline\ndata: malformed\n\n",
            close("terminal"),
          ),
      });
      const events = yield* mock.events;
      assert.deepStrictEqual(yield* Stream.runCollect(events(target)), [
        undefined,
        undefined,
        undefined,
      ]);
      assert.strictEqual(mock.requests.length, 1);
    }),
);

it.effect.each([
  { bom: "", changes: [undefined, undefined] },
  { bom: "\uFEFF", changes: [undefined] },
])(
  "strips exactly one leading BOM when more bytes follow in a separate chunk",
  ({ bom, changes }) =>
    Effect.gen(function* () {
      const mock = fixture({
        answer: () => sse("\uFEFF", bom + "event: note\n\n", close("terminal")),
      });
      const events = yield* mock.events;
      assert.deepStrictEqual(yield* Stream.runCollect(events(target)), changes);
    }),
);

it.effect("reconnects using close ids, clears the cursor on an empty id, and ignores NUL ids", () =>
  Effect.gen(function* () {
    const mock = fixture({
      answer: (_request, attempt) => {
        switch (attempt) {
          case 1:
            return sse("retry: 250\n", "id: old\n\nid: newest\n" + close("overflow"));
          case 2:
            return sse("id: invalid\u0000id\n\n" + close("shutdown"));
          case 3:
            return sse("id:\n\n" + close("other"));
          default:
            return sse(close("terminal"));
        }
      },
    });
    const events = yield* mock.events;
    const reconnect = yield* reconnects;
    const fiber = yield* Stream.runCollect(events(target)).pipe(
      Effect.provide(reconnect.layer),
      Effect.forkChild,
    );
    for (const attempts of [1, 2, 3]) {
      yield* reconnect.next;
      yield* TestClock.adjust(2999);
      assert.strictEqual(mock.requests.length, attempts);
      yield* TestClock.adjust(1);
      assert.strictEqual(mock.requests.length, attempts + 1);
    }
    assert.deepStrictEqual(yield* Fiber.join(fiber), [undefined, undefined, undefined, undefined]);
    assert.deepStrictEqual(
      mock.requests.map(({ headers }) => headers["last-event-id"]),
      [undefined, "newest", "newest", undefined],
    );
  }),
);

it.effect.each([
  { retry: "0", delay: 3000 },
  { retry: "300001", delay: 300_000 },
  { retry: "500ms", delay: 3000 },
])("uses the base delay from retry $retry after a clean EOF", ({ retry, delay }) =>
  Effect.gen(function* () {
    const mock = fixture({
      answer: (_request, attempt) =>
        attempt === 1 ? sse("re", "try: " + retry + "\nid: last\n\n") : sse(close("terminal")),
    });
    const events = yield* mock.events;
    const reconnect = yield* reconnects;
    const fiber = yield* Stream.runCollect(events(target)).pipe(
      Effect.provide(reconnect.layer),
      Effect.forkChild,
    );
    yield* reconnect.next;
    yield* TestClock.adjust(delay - 1);
    assert.strictEqual(mock.requests.length, 1);
    yield* TestClock.adjust(1);
    assert.strictEqual(mock.requests.length, 2);
    assert.deepStrictEqual(yield* Fiber.join(fiber), [undefined, undefined]);
    assert.strictEqual(mock.requests[1]?.headers["last-event-id"], "last");
  }),
);

it.effect.each(["terminal", "snapshot_terminal"])(
  "ends on close reason %s and releases the open body",
  (reason) =>
    Effect.gen(function* () {
      let cancelled = false;
      const mock = fixture({
        answer: (_request, attempt) =>
          attempt === 1
            ? new Response(
                new ReadableStream({
                  start(controller) {
                    controller.enqueue(new TextEncoder().encode(close(reason) + "event: note\n\n"));
                  },
                  cancel() {
                    cancelled = true;
                  },
                }),
              )
            : new Response(null, { status: 404 }),
      });
      const events = yield* mock.events;
      const fiber = yield* Stream.runCollect(events(target)).pipe(Effect.forkChild);
      yield* TestClock.adjust(65_000);
      assert.strictEqual(mock.requests.length, 1);
      assert.deepStrictEqual(yield* Fiber.join(fiber), [undefined]);
      assert.strictEqual(cancelled, true);
    }),
);

it.effect.each([300, 302, 307, 308, 399, 400, 401, 403, 404, 407, 409, 428, 430, 499])(
  "ends on HTTP %d without following a Location or retrying",
  (status) =>
    Effect.gen(function* () {
      const mock = fixture({
        answer: (_request, attempt) =>
          new Response(null, {
            status: attempt === 1 ? status : 404,
            headers: { location: "https://other.example.com/redirected" },
          }),
      });
      const events = yield* mock.events;
      const fiber = yield* Stream.runCollect(events(target)).pipe(Effect.forkChild);
      yield* TestClock.adjust(120_000);
      assert.deepStrictEqual(
        mock.requests.map(({ url }) => url),
        [endpoint],
      );
      assert.deepStrictEqual(yield* Fiber.join(fiber), []);
      assert.deepStrictEqual(mock.requestOptions, [{ redirect: "manual", tracingDisabled: true }]);
    }),
);

it.effect.each(["transport-error", 408, 429, 500, 503, 599] as const)(
  "backs off after %j without emitting for the failed attempt",
  (failure) =>
    Effect.gen(function* () {
      const mock = fixture({
        answer: (_request, attempt) =>
          attempt > 1
            ? sse(close("terminal"))
            : failure === "transport-error"
              ? failure
              : new Response(null, { status: failure }),
      });
      const events = yield* mock.events;
      const changes: Array<void> = [];
      const fiber = yield* events(target).pipe(
        Stream.runForEach((value) => Effect.sync(() => changes.push(value))),
        Effect.forkChild,
      );
      yield* TestClock.adjust(4499);
      assert.deepStrictEqual(changes, []);
      assert.strictEqual(mock.requests.length, 1);
      yield* TestClock.adjust(1);
      assert.strictEqual(mock.requests.length, 2);
      yield* Fiber.join(fiber);
      assert.deepStrictEqual(changes, [undefined]);
    }).pipe(Effect.provideService(Random.Random, fixedRandom)),
);

it.effect("doubles failure backoff, caps it before jitter, and resets after a valid frame", () =>
  Effect.gen(function* () {
    const mock = fixture({
      answer: (_request, attempt) => {
        if (attempt < 7 || attempt === 8) return new Response(null, { status: 500 });
        return attempt === 7 ? sse("retry: 1000\nevent: snapshot\n\n") : sse(close("terminal"));
      },
    });
    const events = yield* mock.events;
    const fiber = yield* Stream.runCollect(events(target)).pipe(Effect.forkChild);
    for (const [index, delay] of [
      4500, 9000, 18_000, 36_000, 72_000, 90_000, 3000, 4500,
    ].entries()) {
      yield* TestClock.adjust(delay - 1);
      assert.strictEqual(mock.requests.length, index + 1);
      yield* TestClock.adjust(1);
      assert.strictEqual(mock.requests.length, index + 2);
    }
    assert.deepStrictEqual(yield* Fiber.join(fiber), [undefined, undefined]);
  }).pipe(Effect.provideService(Random.Random, fixedRandom)),
);

it.effect("does not let retry 0 remove the delay or stop failure backoff from growing", () =>
  Effect.gen(function* () {
    const mock = fixture({
      answer: (_request, attempt) => {
        if (attempt === 1) return sse("retry: 0\n");
        return attempt < 5 ? new Response(null, { status: 500 }) : sse(close("terminal"));
      },
    });
    const events = yield* mock.events;
    const reconnect = yield* reconnects;
    const fiber = yield* Stream.runCollect(events(target)).pipe(
      Effect.provide(reconnect.layer),
      Effect.forkChild,
    );
    for (const [index, delay] of [3000, 4500, 9000, 18_000].entries()) {
      yield* reconnect.next;
      yield* TestClock.adjust(delay - 1);
      assert.strictEqual(mock.requests.length, index + 1);
      yield* TestClock.adjust(1);
      assert.strictEqual(mock.requests.length, index + 2);
    }
    assert.deepStrictEqual(yield* Fiber.join(fiber), [undefined, undefined]);
  }).pipe(Effect.provideService(Random.Random, fixedRandom)),
);

it.effect("aborts a request with no response headers after 60 seconds and backs off", () =>
  Effect.gen(function* () {
    const mock = fixture({
      answer: (_request, attempt) => (attempt < 3 ? "no-response" : sse(close("terminal"))),
    });
    const events = yield* mock.events;
    const reconnect = yield* reconnects;
    const fiber = yield* Stream.runCollect(events(target)).pipe(
      Effect.provide(reconnect.layer),
      Effect.forkChild,
    );
    for (const [index, delay] of [4500, 9000].entries()) {
      yield* TestClock.adjust(59_999);
      assert.strictEqual(mock.signals[index]?.aborted, false);
      yield* TestClock.adjust(1);
      assert.strictEqual(mock.signals[index]?.aborted, true);
      yield* reconnect.next;
      yield* TestClock.adjust(delay - 1);
      assert.strictEqual(mock.requests.length, index + 1);
      yield* TestClock.adjust(1);
      assert.strictEqual(mock.requests.length, index + 2);
    }
    assert.deepStrictEqual(yield* Fiber.join(fiber), [undefined]);
  }).pipe(Effect.provideService(Random.Random, fixedRandom)),
);

it.effect("times out 60 seconds from the last chunk, including a comment heartbeat", () =>
  Effect.gen(function* () {
    let body: ReadableStreamDefaultController<Uint8Array> | undefined;
    const mock = fixture({
      answer: (_request, attempt) =>
        attempt === 1
          ? new Response(
              new ReadableStream({
                start(controller) {
                  body = controller;
                },
              }),
            )
          : sse(close("terminal")),
    });
    const events = yield* mock.events;
    const changes: Array<void> = [];
    const fiber = yield* events(target).pipe(
      Stream.runForEach((value) => Effect.sync(() => changes.push(value))),
      Effect.forkChild,
    );
    yield* TestClock.adjust(59_999);
    assert.deepStrictEqual(changes, [undefined]);
    body!.enqueue(new TextEncoder().encode(": keepalive\n\n"));
    yield* TestClock.adjust(59_999);
    assert.strictEqual(mock.requests.length, 1);
    body!.enqueue(new TextEncoder().encode("retry: 400\n"));
    yield* TestClock.adjust(64_499);
    assert.strictEqual(mock.requests.length, 1);
    assert.deepStrictEqual(changes, [undefined]);
    yield* TestClock.adjust(1);
    assert.strictEqual(mock.requests.length, 2);
    yield* Fiber.join(fiber);
    assert.deepStrictEqual(changes, [undefined, undefined]);
  }).pipe(Effect.provideService(Random.Random, fixedRandom)),
);

it.effect("does not let an empty body chunk extend the 60-second silence window", () =>
  Effect.gen(function* () {
    const rereading = yield* Deferred.make<void>();
    let body: ReadableStreamDefaultController<Uint8Array> | undefined;
    let sentEmpty = false;
    const mock = fixture({
      answer: (_request, attempt) =>
        attempt === 1
          ? new Response(
              new ReadableStream(
                {
                  pull(controller) {
                    body = controller;
                    if (sentEmpty) Deferred.doneUnsafe(rereading, Effect.void);
                  },
                },
                { highWaterMark: 0 },
              ),
            )
          : sse(close("terminal")),
    });
    const events = yield* mock.events;
    const fiber = yield* Stream.runCollect(events(target)).pipe(Effect.forkChild);
    yield* TestClock.adjust(59_999);
    sentEmpty = true;
    body!.enqueue(new Uint8Array(0));
    yield* Deferred.await(rereading);
    yield* TestClock.adjust(4500);
    assert.strictEqual(mock.requests.length, 1);
    yield* TestClock.adjust(1);
    assert.strictEqual(mock.requests.length, 2);
    assert.deepStrictEqual(yield* Fiber.join(fiber), [undefined, undefined]);
  }).pipe(Effect.provideService(Random.Random, fixedRandom)),
);

it.effect.each(["decoder", "body"] as const)(
  "backs off when the %s fails after the opening emission",
  (failure) =>
    Effect.gen(function* () {
      const mock = fixture({
        answer: (_request, attempt) =>
          attempt > 1
            ? sse(close("terminal"))
            : failure === "decoder"
              ? sse("x".repeat(1_048_577))
              : new Response(
                  new ReadableStream({
                    start(controller) {
                      controller.error(new Error("private response text"));
                    },
                  }),
                ),
      });
      const events = yield* mock.events;
      const fiber = yield* Stream.runCollect(events(target)).pipe(Effect.forkChild);
      yield* TestClock.adjust(4499);
      assert.strictEqual(mock.requests.length, 1);
      yield* TestClock.adjust(1);
      assert.strictEqual(mock.requests.length, 2);
      assert.deepStrictEqual(yield* Fiber.join(fiber), [undefined, undefined]);
    }).pipe(Effect.provideService(Random.Random, fixedRandom)),
);

it.effect.each(["decoder", "body"] as const)(
  "keeps growing the backoff while every 200 ends in a %s failure",
  (failure) =>
    Effect.gen(function* () {
      const mock = fixture({
        answer: (_request, attempt) =>
          attempt > 3
            ? sse(close("terminal"))
            : failure === "decoder"
              ? sse("x".repeat(1_048_577))
              : new Response(
                  new ReadableStream({
                    start(controller) {
                      controller.error(new Error("private response text"));
                    },
                  }),
                ),
      });
      const events = yield* mock.events;
      const reconnect = yield* reconnects;
      const fiber = yield* Stream.runCollect(events(target)).pipe(
        Effect.provide(reconnect.layer),
        Effect.forkChild,
      );
      for (const [index, delay] of [4500, 9000, 18_000].entries()) {
        yield* reconnect.next;
        yield* TestClock.adjust(delay - 1);
        assert.strictEqual(mock.requests.length, index + 1);
        yield* TestClock.adjust(1);
        assert.strictEqual(mock.requests.length, index + 2);
      }
      const changes = yield* Fiber.join(fiber);
      assert.deepStrictEqual(changes, [undefined, undefined, undefined, undefined]);
    }).pipe(Effect.provideService(Random.Random, fixedRandom)),
);

it.effect("treats a 200 with no body as clean EOF", () =>
  Effect.gen(function* () {
    const mock = fixture({
      answer: (_request, attempt) => (attempt === 1 ? new Response(null) : sse(close("terminal"))),
    });
    const events = yield* mock.events;
    const fiber = yield* Stream.runCollect(events(target)).pipe(Effect.forkChild);
    yield* TestClock.adjust(2999);
    assert.strictEqual(mock.requests.length, 1);
    yield* TestClock.adjust(1);
    assert.strictEqual(mock.requests.length, 2);
    assert.deepStrictEqual(yield* Fiber.join(fiber), [undefined, undefined]);
  }).pipe(Effect.provideService(Random.Random, fixedRandom)),
);

it.effect.each(["empty", "whitespace", "failed"] as const)(
  "stops on a %s token read with a fixed log reason",
  (kind) =>
    Effect.gen(function* () {
      const logs: Array<unknown> = [];
      const mock = fixture({
        token: () =>
          kind === "failed"
            ? Effect.fail(cliFailure({ stdout: "token-secret", stderr: "private response text" }))
            : Effect.succeed(TestSourceControlHost.processOutput(kind === "empty" ? "" : " \t\n")),
      });
      const events = yield* mock.events;
      const fiber = yield* Stream.runCollect(events(target)).pipe(
        Effect.provide(Logger.layer([Logger.make(({ message }) => logs.push(message))])),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
        Effect.forkChild,
      );
      yield* TestClock.adjust(120_000);
      assert.deepStrictEqual(mock.requests, []);
      assert.deepStrictEqual(yield* Fiber.join(fiber), []);
      assert.deepStrictEqual(
        mock.commands.map(({ args }) => args),
        [projectArgs, tokenArgs],
      );
      const diagnostics = JSON.stringify(logs);
      assert.include(diagnostics, "GitLab token unavailable");
      assert.include(diagnostics, target.host);
      assert.include(diagnostics, target.repository);
      assert.include(diagnostics, '"number":17');
      assert.notInclude(diagnostics, "token-secret");
      assert.notInclude(diagnostics, "private response text");
    }),
);

it.effect(
  "logs reconnect and end reasons without including the HTTP error, token, or close data",
  () =>
    Effect.gen(function* () {
      const logs: Array<unknown> = [];
      const mock = fixture({
        answer: (_request, attempt) =>
          attempt === 1
            ? "transport-error"
            : attempt === 2
              ? sse("retry: 10\n" + close("private response text token-secret"))
              : sse(close("terminal")),
      });
      const events = yield* mock.events;
      const fiber = yield* Stream.runCollect(events(target)).pipe(
        Effect.provide(Logger.layer([Logger.make(({ message }) => logs.push(message))])),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
        Effect.provideService(Random.Random, fixedRandom),
        Effect.forkChild,
      );
      yield* TestClock.adjust(7500);
      assert.strictEqual(mock.requests.length, 3);
      assert.deepStrictEqual(yield* Fiber.join(fiber), [undefined, undefined]);
      const diagnostics = JSON.stringify(logs);
      assert.include(diagnostics, "reconnect");
      assert.include(diagnostics, "ended");
      assert.include(diagnostics, target.host);
      assert.include(diagnostics, target.repository);
      assert.include(diagnostics, '"number":17');
      assert.notInclude(diagnostics, "token-secret");
      assert.notInclude(diagnostics, "private response text");
    }),
);

it.effect("exposes and runs the feed through the GitLab driver's pull request provider", () =>
  Effect.gen(function* () {
    const mock = fixture({ answer: () => sse(close("terminal")) });
    const instance = yield* driver.make.pipe(
      Effect.provide([
        FileSystem.layerNoop({}),
        Digest.layerWebCrypto,
        FeatureFlags.layerTest(),
        SourceControlRateLimit.layer,
        Layer.succeed(HttpClient.HttpClient, mock.client),
        TestSourceControlHost.layer({
          settings,
          process: {
            run: ({ args }) =>
              Effect.succeed(
                TestSourceControlHost.processOutput(
                  args[0] === "api" ? '{"id":123}' : "driver-token",
                ),
              ),
          },
        }),
      ]),
    );
    const feed = instance.pullRequests?.changeRequestEvents;
    assert.isDefined(feed);
    assert.deepStrictEqual(yield* Stream.runCollect(feed!(target)), [undefined]);
    assert.strictEqual(mock.requests[0]?.headers.authorization, "Bearer driver-token");
    assert.deepStrictEqual(
      mock.requests.map(({ url }) => url),
      [endpoint],
    );
  }),
);
