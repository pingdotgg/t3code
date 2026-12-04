import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { FetchHttpClient, HttpClient } from "effect/http";

import { fakeExecutor, type FakeExecutorOptions, type McpCall } from "./WorkspaceMcp.testkit.ts";
import { smokeWorkspaceMcp, type WorkspaceMcpSmokeInput } from "./WorkspaceMcpSmoke.ts";

const TOKEN = "tok-3f9a1c";
const twoApps = {
  "plana-mallar": "<!doctype html><p>Mallar</p>",
  "plana-lagstiftning": "<!doctype html><p>Lagstiftning</p>",
};

const smoke = (
  options: FakeExecutorOptions,
  input: Partial<WorkspaceMcpSmokeInput> = {},
  calls: Array<McpCall> = [],
) =>
  smokeWorkspaceMcp({
    url: "https://executor.example.test/?team=plana",
    token: Redacted.make(TOKEN),
    ...input,
  }).pipe(Effect.provideService(HttpClient.HttpClient, fakeExecutor(calls, options)));

const failure = (options: FakeExecutorOptions, input: Partial<WorkspaceMcpSmokeInput> = {}) =>
  smoke(options, input).pipe(
    Effect.flip,
    Effect.tap((failed) =>
      Effect.sync(() => {
        assert.notInclude(failed.message, TOKEN);
        assert.notInclude(failed.message, "team=plana");
        assert.include(failed.message, "Fix: ");
        assert.include(failed.message, "Run again: t3 workspace-mcp check");
      }),
    ),
  );

it.effect("reports every app T3 can render and the tools it lists", () =>
  Effect.gen(function* () {
    const calls: Array<McpCall> = [];
    const report = yield* smoke({ apps: twoApps }, { expect: ["plana-mallar"] }, calls);
    assert.equal(report.host, "executor.example.test");
    assert.deepEqual(
      report.apps.map(({ slug, name }) => [slug, name]),
      [
        ["plana-mallar", "plana-mallar"],
        ["plana-lagstiftning", "plana-lagstiftning"],
      ],
    );
    assert.isTrue(report.apps.every((app) => app.htmlBytes > 0));
    assert.equal(report.tools, 3);
    assert.notInclude(
      calls.map((call) => call.method),
      "tools/call",
    );
    assert.isTrue(calls.every((call) => call.authorization === `Bearer ${TOKEN}`));
  }),
);

it.effect("fails in authorize when the server refuses the token", () =>
  Effect.gen(function* () {
    const failed = yield* failure({ status: 401 });
    assert.equal(failed.phase, "authorize");
    assert.include(failed.message, "HTTP 401");
  }),
);

it.effect("fails in discover when the token's account sees no app", () =>
  Effect.gen(function* () {
    const failed = yield* failure({ apps: {} });
    assert.equal(failed.phase, "discover");
    assert.include(failed.message, "share the apps with that account's group in Executor");
  }),
);

it.effect("fails in discover and names an expected app the server does not list", () =>
  Effect.gen(function* () {
    const failed = yield* failure({ apps: twoApps }, { expect: ["plana-mallar", "plana-demo"] });
    assert.equal(failed.phase, "discover");
    assert.include(failed.message, "does not list plana-demo;");
    assert.include(failed.message, "--expect plana-demo");
  }),
);

it.effect("fails in render and names the app whose UI is not acceptable HTML", () =>
  Effect.gen(function* () {
    const failed = yield* failure({ apps: { ...twoApps, "plana-blank": "   " } });
    assert.equal(failed.phase, "render");
    assert.include(failed.message, "(plana-blank)");
  }),
);

it.effect("fails in tools when the server lists no call tool", () =>
  Effect.gen(function* () {
    const failed = yield* failure({ apps: twoApps, tools: ["search"] });
    assert.equal(failed.phase, "tools");
    assert.include(failed.message, 'not "call"');
  }),
);

it.effect("fails in connect when nothing listens at the URL", () =>
  Effect.gen(function* () {
    const failed = yield* smokeWorkspaceMcp({
      url: "http://127.0.0.1:9",
      token: Redacted.make(TOKEN),
    }).pipe(Effect.flip, Effect.provide(FetchHttpClient.layer));
    assert.equal(failed.phase, "connect");
    assert.include(failed.message, "127.0.0.1:9");
    assert.notInclude(failed.message, TOKEN);

    const unescapedQuery = yield* smokeWorkspaceMcp({
      url: "http://127.0.0.1:9/?team=secret value",
      token: Redacted.make(TOKEN),
    }).pipe(Effect.flip, Effect.provide(FetchHttpClient.layer));
    assert.equal(unescapedQuery.phase, "connect");
    assert.notInclude(unescapedQuery.message, "secret");

    const tokenInQuery = yield* smokeWorkspaceMcp({
      url: `http://127.0.0.1:9/?token=${TOKEN}&team=secret value`,
      token: Redacted.make(TOKEN),
    }).pipe(Effect.flip, Effect.provide(FetchHttpClient.layer));
    assert.notInclude(tokenInQuery.message, "secret");
    assert.notInclude(tokenInQuery.message, "token=");
  }),
);

it.effect("fails in configuration, without a request, for a URL with credentials", () =>
  Effect.gen(function* () {
    const calls: Array<McpCall> = [];
    const failed = yield* smoke(
      {},
      { url: `https://alice:${TOKEN}@executor.example.test/` },
      calls,
    ).pipe(Effect.flip);
    assert.equal(failed.phase, "configuration");
    assert.notInclude(failed.message, TOKEN);
    assert.notInclude(failed.message, "alice");
    assert.deepEqual(calls, []);

    const noToken = yield* smoke({}, { token: Redacted.make(" ") }, calls).pipe(Effect.flip);
    assert.equal(noToken.phase, "configuration");
    assert.deepEqual(calls, []);
  }),
);
