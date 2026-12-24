import { assert, expect, it, vi } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as AzureDevOpsCredentials from "./AzureDevOpsCredentials.ts";
import * as AzureDevOpsRest from "./AzureDevOpsRest.ts";

const ACME = "https://dev.azure.com/acme/p1/_apis/git/repositories/r1/pullRequests/7/threads";
const GLOBEX = "https://dev.azure.com/globex/p1/_apis/git/repositories/r1/pullRequests/7/threads";

const tokenJson = (token: string, expiresOn: number) =>
  JSON.stringify({ accessToken: token, expires_on: expiresOn, tokenType: "Bearer" });

// The az login profile, by modification time: the only part of it the REST service reads.
const azureProfile = (profile?: { mtime: Date }) =>
  FileSystem.layerNoop({
    stat: () =>
      Effect.sync(
        () => ({ mtime: Option.fromUndefinedOr(profile?.mtime) }) as FileSystem.File.Info,
      ),
  });

const SIGNED_IN = DateTime.toDateUtc(DateTime.makeUnsafe(1_000));
const SWITCHED = DateTime.toDateUtc(DateTime.makeUnsafe(2_000));

function setup(input: {
  readonly respond: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Response | Effect.Effect<Response>;
  readonly issue?: () => Effect.Effect<string, VcsProcessExitError>;
  readonly profile?: { mtime: Date };
  readonly tokens?: Record<string, SettingsSecretValue>;
}) {
  const run = vi.fn<SourceControlHost.SourceControlHost["Service"]["process"]["run"]>(() =>
    (input.issue ?? (() => Effect.succeed(tokenJson("t1", 3600))))().pipe(
      Effect.map((stdout) => TestSourceControlHost.processOutput(stdout)),
    ),
  );
  const signals: Array<AbortSignal> = [];
  const execute = vi.fn(
    (request: HttpClientRequest.HttpClientRequest, _url: URL, signal: AbortSignal) =>
      Effect.suspend(() => {
        signals.push(signal);
        const response = input.respond(request);
        return (Effect.isEffect(response) ? response : Effect.succeed(response)).pipe(
          Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
        );
      }),
  );
  const layer = AzureDevOpsRest.layer.pipe(
    Layer.provide(AzureDevOpsCredentials.layer),
    Layer.provideMerge(
      TestSourceControlHost.layer({
        process: { run },
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sourceControlHosts: { "azure-devops": { tokens: input.tokens ?? {} } },
        },
      }),
    ),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, HttpClient.make(execute))),
    Layer.provide(azureProfile(input.profile)),
  );
  const read = (url: string) =>
    AzureDevOpsRest.AzureDevOpsRest.use((rest) =>
      rest.getJson({ cwd: "/w", url, maxOutputBytes: 1_000_000 }),
    );
  return { run, execute, signals, layer, read };
}

const ok = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

it.effect("reads with one Entra token until it is due for renewal", () => {
  const { run, execute, layer, read } = setup({ respond: () => ok({ value: [] }) });
  return Effect.gen(function* () {
    assert.deepStrictEqual(yield* read(ACME), Option.some('{"value":[]}'));
    yield* read(ACME);
    expect(run).toHaveBeenCalledTimes(1);
    const request = execute.mock.calls[0]?.[0];
    expect(request?.url).toBe(`${ACME}?api-version=7.1`);
    expect(request?.headers.authorization).toBe("Bearer t1");

    // The token expires at 3,600 s and is renewed five minutes early.
    yield* TestClock.adjust("3300 seconds");
    yield* read(ACME);
    expect(run).toHaveBeenCalledTimes(2);
  }).pipe(Effect.provide(layer));
});

it.effect("leaves an organization that refuses the token to az, and only that one", () => {
  const { execute, layer, read } = setup({
    respond: (request) =>
      request.url.includes("/acme/") ? new Response(null, { status: 401 }) : ok({ value: [] }),
  });
  return Effect.gen(function* () {
    assert.isTrue(Option.isNone(yield* read(ACME)));
    assert.isTrue(Option.isNone(yield* read(ACME)));
    assert.isTrue(Option.isSome(yield* read(GLOBEX)));
    expect(execute.mock.calls.map(([request]) => request.url)).toEqual([
      `${ACME}?api-version=7.1`,
      `${GLOBEX}?api-version=7.1`,
    ]);
  }).pipe(Effect.provide(layer));
});

it.effect.each(["new", "old"])("rechecks a refusal after renewal with the %s bearer", (renewed) => {
  let issued = 0;
  const { execute, layer, read, run } = setup({
    issue: () =>
      Effect.sync(() => (++issued === 1 ? tokenJson("old", 3600) : tokenJson(renewed, 7200))),
    respond: (request) =>
      request.url.includes("/acme/") && request.headers.authorization === "Bearer old"
        ? new Response(null, { status: 401 })
        : ok({ value: [] }),
  });
  return Effect.gen(function* () {
    yield* TestClock.adjust("3299 seconds");
    assert.isTrue(Option.isNone(yield* read(ACME)));
    assert.isTrue(Option.isNone(yield* read(ACME)));
    expect(execute).toHaveBeenCalledTimes(1);

    // Renew in another organization while Acme's refusal is still in its retry window.
    yield* TestClock.adjust("1 second");
    assert.isTrue(Option.isSome(yield* read(GLOBEX)));
    expect(run).toHaveBeenCalledTimes(2);
    expect(Option.isSome(yield* read(ACME))).toBe(renewed === "new");
    expect(execute).toHaveBeenCalledTimes(renewed === "new" ? 3 : 2);
  }).pipe(Effect.provide(layer));
});

it.effect("takes a sign-in page in place of JSON as a refusal", () => {
  const { execute, layer, read } = setup({
    respond: () =>
      new Response("<html>Sign in</html>", {
        status: 203,
        headers: { "content-type": "text/html" },
      }),
  });
  return Effect.gen(function* () {
    assert.isTrue(Option.isNone(yield* read(ACME)));
    assert.isTrue(Option.isNone(yield* read(ACME)));
    expect(execute).toHaveBeenCalledTimes(1);
  }).pipe(Effect.provide(layer));
});

it.effect("falls back on HTTP 403 without suppressing other reads", () => {
  const { execute, signals, layer, read } = setup({
    respond: (request) =>
      request.url.includes("/r1/")
        ? new Response("unread", { status: 403 })
        : ok({ allowed: true }),
  });
  return Effect.gen(function* () {
    assert.isTrue(Option.isNone(yield* read(ACME)));
    assert.isTrue(Option.isNone(yield* read(ACME)));
    assert.isTrue(Option.isSome(yield* read(ACME.replace("/r1/", "/r2/"))));
    expect(execute).toHaveBeenCalledTimes(3);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  }).pipe(Effect.provide(layer));
});

it.effect.each([
  { status: 401, retryAfter: "120", retryAt: 120_000 },
  { status: 429, retryAfter: undefined, retryAt: undefined },
  { status: 503, retryAfter: "120", retryAt: 120_000 },
])(
  "fails a read throttled with HTTP $status and Retry-After $retryAfter",
  ({ status, retryAfter, retryAt }) => {
    const { layer, read } = setup({
      respond: () =>
        new Response(null, {
          status,
          headers: retryAfter === undefined ? {} : { "retry-after": retryAfter },
        }),
    });
    return Effect.gen(function* () {
      const error = yield* Effect.flip(read(ACME));
      expect(error).toMatchObject({ _tag: "AzureDevOpsRestRateLimitError", status, retryAt });
    }).pipe(Effect.provide(layer));
  },
);

it.effect("does not ask az for a token again soon after it could not issue one", () => {
  const { run, execute, layer, read } = setup({
    respond: () => ok({}),
    issue: () =>
      Effect.fail(
        new VcsProcessExitError({
          operation: "AzureDevOpsRest.issueToken",
          command: "az",
          cwd: "/w",
          exitCode: 1,
          detail: "Please run 'az login' to setup account.",
        }),
      ),
  });
  return Effect.gen(function* () {
    assert.isTrue(Option.isNone(yield* read(ACME)));
    assert.isTrue(Option.isNone(yield* read(ACME)));
    expect(run).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layer));
});

it.effect("hands a response past the output budget to az", () => {
  let sent = 0;
  const { layer, signals } = setup({
    respond: () =>
      new Response(
        new ReadableStream({
          pull: (controller) => {
            if (++sent > 100) controller.close();
            else controller.enqueue(new Uint8Array(12));
          },
        }),
        { headers: { "content-type": "application/json" } },
      ),
  });
  return AzureDevOpsRest.AzureDevOpsRest.use((rest) =>
    rest.getJson({ cwd: "/w", url: ACME, maxOutputBytes: 16 }),
  ).pipe(
    Effect.map((body) => {
      assert.isTrue(Option.isNone(body));
      expect(signals[0]?.aborted).toBe(true);
      expect(sent).toBeLessThan(10);
    }),
    Effect.provide(layer),
  );
});

it.effect("sends no token to a host outside Azure DevOps Services", () => {
  const { run, execute, layer, read } = setup({ respond: () => ok({}) });
  return Effect.gen(function* () {
    assert.isTrue(
      Option.isNone(
        yield* read("https://other.example/p1/_apis/git/repositories/r1/pullRequests/7/threads"),
      ),
    );
    expect(run).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layer));
});

it.effect(
  "gives a stalled request up to az after 30 seconds, and tries REST again next time",
  () => {
    const run = vi.fn<SourceControlHost.SourceControlHost["Service"]["process"]["run"]>(() =>
      Effect.succeed(TestSourceControlHost.processOutput(tokenJson("t1", 3600))),
    );
    const execute = vi.fn((_request: HttpClientRequest.HttpClientRequest) => Effect.never);
    const layer = AzureDevOpsRest.layer.pipe(
      Layer.provide(AzureDevOpsCredentials.layer),
      Layer.provide(TestSourceControlHost.layer({ process: { run } })),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, HttpClient.make(execute))),
      Layer.provide(azureProfile()),
    );
    const read = AzureDevOpsRest.AzureDevOpsRest.use((rest) =>
      rest.getJson({ cwd: "/w", url: ACME, maxOutputBytes: 1_000_000 }),
    );
    return Effect.gen(function* () {
      const first = yield* Effect.forkChild(read);
      yield* TestClock.adjust("30 seconds");
      assert.isTrue(Option.isNone(yield* Fiber.join(first)));
      const second = yield* Effect.forkChild(read);
      yield* TestClock.adjust("30 seconds");
      yield* Fiber.join(second);
      expect(execute).toHaveBeenCalledTimes(2);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("reads with a saved token while Entra token issuance is blocked", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const { layer, read, run, execute } = setup({
      tokens: { "dev.azure.com/acme": "acme-pat" },
      issue: () =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as(tokenJson("t1", 3600)),
        ),
      respond: () => ok({ value: [] }),
    });
    yield* Effect.gen(function* () {
      const entraRead = yield* Effect.forkChild(read(GLOBEX));
      yield* Deferred.await(started);
      assert.isTrue(Option.isSome(yield* read(ACME)));
      expect(execute.mock.calls[0]?.[0].headers.authorization).toMatch(/^Basic /);
      expect(run).toHaveBeenCalledTimes(1);
      yield* Deferred.succeed(release, undefined);
      assert.isTrue(Option.isSome(yield* Fiber.join(entraRead)));
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each(["pending", "successful"] as const)(
  "returns at the REST deadline while renewal holds the token lock, HTTP response is %s",
  (response) =>
    Effect.gen(function* () {
      const requestStarted = yield* Deferred.make<void>();
      const responseReady = yield* Deferred.make<Response>();
      const renewalStarted = yield* Deferred.make<void>();
      let issued = false;
      const { layer, read } = setup({
        issue: () => {
          if (issued) {
            return Deferred.succeed(renewalStarted, undefined).pipe(Effect.andThen(Effect.never));
          }
          issued = true;
          return Effect.succeed(tokenJson("t1", 3600));
        },
        respond: () =>
          Deferred.succeed(requestStarted, undefined).pipe(
            Effect.andThen(Deferred.await(responseReady)),
          ),
      });
      yield* Effect.gen(function* () {
        yield* TestClock.adjust("3299 seconds");
        const first = yield* Effect.forkChild(read(ACME));
        yield* Deferred.await(requestStarted);
        yield* TestClock.adjust("1 second");
        yield* Effect.forkChild(read(GLOBEX));
        yield* Deferred.await(renewalStarted);
        if (response === "successful") yield* Deferred.succeed(responseReady, ok({ value: [] }));
        yield* TestClock.adjust("29 seconds");
        expect(first.pollUnsafe()).toEqual(
          expect.objectContaining({ _tag: "Success", value: Option.none() }),
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("asks az for a token again after the az login account changes", () => {
  const profile = { mtime: SIGNED_IN };
  const { run, layer, read } = setup({ respond: () => ok({ value: [] }), profile });
  return Effect.gen(function* () {
    yield* read(ACME);
    yield* read(ACME);
    expect(run).toHaveBeenCalledTimes(1);
    profile.mtime = SWITCHED;
    yield* read(ACME);
    expect(run).toHaveBeenCalledTimes(2);
  }).pipe(Effect.provide(layer));
});

it.effect.each([
  { status: 401, concurrentRead: true, saved: false },
  { status: 200, concurrentRead: true, saved: false },
  { status: 200, concurrentRead: false, saved: false },
  { status: 200, concurrentRead: false, saved: true },
])(
  "handles a delayed HTTP $status across an az account change, concurrent read: $concurrentRead, saved PAT: $saved",
  ({ status, concurrentRead, saved }) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<Response>();
      const profile = { mtime: SIGNED_IN };
      const { run, execute, layer, read } = setup({
        profile,
        tokens: saved ? { "dev.azure.com/acme": "acme-pat" } : {},
        issue: () =>
          Effect.sync(() => tokenJson(profile.mtime === SIGNED_IN ? "old" : "new", 3600)),
        respond: (request) =>
          request.headers.authorization === "Bearer old" ||
          request.headers.authorization?.startsWith("Basic ")
            ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)))
            : ok({ value: [] }),
      });
      yield* Effect.gen(function* () {
        const previousAccount = yield* Effect.forkChild(read(ACME));
        yield* Deferred.await(started);
        profile.mtime = SWITCHED;
        if (concurrentRead) assert.isTrue(Option.isSome(yield* read(GLOBEX)));
        yield* Deferred.succeed(
          release,
          status === 200 ? ok({ account: "old" }) : new Response(null, { status }),
        );
        const previous = yield* Fiber.join(previousAccount);
        assert.strictEqual(Option.isSome(previous), saved);
        assert.isTrue(Option.isSome(yield* read(ACME)));
        expect(run).toHaveBeenCalledTimes(saved ? 0 : 2);
        const auth = saved ? `Basic ${Buffer.from(":acme-pat").toString("base64")}` : "Bearer old";
        expect(execute.mock.calls.map(([request]) => request.headers.authorization)).toEqual([
          auth,
          ...(concurrentRead ? ["Bearer new"] : []),
          saved ? auth : "Bearer new",
        ]);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("reads with the token saved for the organization instead of the az login", () => {
  const { run, execute, layer, read } = setup({
    respond: () => ok({ value: [] }),
    tokens: { "dev.azure.com/acme": "acme-pat" },
  });
  return Effect.gen(function* () {
    assert.isTrue(Option.isSome(yield* read(ACME)));
    assert.isTrue(Option.isSome(yield* read(GLOBEX)));
    const [acme, globex] = execute.mock.calls.map(([request]) => request.headers.authorization);
    expect(acme).toBe(`Basic ${Buffer.from(":acme-pat").toString("base64")}`);
    expect(globex).toBe("Bearer t1");
    // Only the organization without a saved token asked az for one.
    expect(run).toHaveBeenCalledTimes(1);
  }).pipe(Effect.provide(layer));
});

it.effect("picks the token for the organization a request reaches, after dot segments", () => {
  const { execute, layer, read } = setup({
    respond: () => ok({ value: [] }),
    tokens: { "dev.azure.com/acme": "acme-pat", "dev.azure.com/globex": "globex-pat" },
  });
  return Effect.gen(function* () {
    yield* read("https://dev.azure.com/acme/../globex/p1/_apis/git/repositories/r1/items");
    yield* read("https://dev.azure.com/acme/%2e%2e/globex/p1/_apis/git/repositories/r1/items");
    for (const [request] of execute.mock.calls) {
      expect(request.url).toMatch(/^https:\/\/dev\.azure\.com\/globex\//u);
      expect(request.headers.authorization).toBe(
        `Basic ${Buffer.from(":globex-pat").toString("base64")}`,
      );
    }
    expect(execute).toHaveBeenCalledTimes(2);
  }).pipe(Effect.provide(layer));
});

it.effect("sends nothing when the organization's saved secret cannot be read", () => {
  const { run, execute, layer, read } = setup({
    respond: () => ok({ value: [] }),
    tokens: {
      "dev.azure.com/acme": { provider: SecretProviderId.make("missing"), reference: "acme-pat" },
    },
  });
  return Effect.gen(function* () {
    assert.isTrue(Option.isNone(yield* read(ACME)));
    expect(execute).not.toHaveBeenCalled();
    // No Entra token either: that would be another account.
    expect(run).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layer));
});

it.effect("tries a corrected saved token at once, and not the one refused", () => {
  const refused = `Basic ${Buffer.from(":old-pat").toString("base64")}`;
  const profile = { mtime: SIGNED_IN };
  const { execute, layer, read } = setup({
    respond: (request) =>
      request.headers.authorization === refused ? new Response("", { status: 401 }) : ok({}),
    tokens: { "dev.azure.com/acme": "old-pat" },
    profile,
  });
  return Effect.gen(function* () {
    assert.isTrue(Option.isNone(yield* read(ACME)));
    assert.isTrue(Option.isNone(yield* read(ACME)));
    expect(execute).toHaveBeenCalledTimes(1);
    profile.mtime = SWITCHED;
    assert.isTrue(Option.isNone(yield* read(ACME)));
    expect(execute).toHaveBeenCalledTimes(1);

    const host = yield* SourceControlHost.SourceControlHost;
    yield* host.settings.update({
      sourceControlHosts: { "azure-devops": { tokens: { "dev.azure.com/acme": "new-pat" } } },
    });

    assert.isTrue(Option.isSome(yield* read(ACME)));
    expect(execute).toHaveBeenCalledTimes(2);
  }).pipe(Effect.provide(layer));
});

it.effect("keeps repository paths out of HTTP tracing", () => {
  const spans: Array<Tracer.Span> = [];
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  const { layer, read } = setup({ respond: () => ok({}) });
  return Effect.gen(function* () {
    assert.isTrue(Option.isSome(yield* read(`${ACME}?path=%2Fprivate%2Ffile.ts`)));
    expect(spans.flatMap((span) => [...span.attributes.values()]).join(" ")).not.toContain(
      "private",
    );
  }).pipe(Effect.provide(layer), Effect.provideService(Tracer.Tracer, tracer));
});
