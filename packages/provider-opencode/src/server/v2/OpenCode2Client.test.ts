import { assert, it } from "@effect/vitest";
import { Session } from "@opencode/client/effect";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as UrlParams from "effect/http/UrlParams";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { describe } from "vite-plus/test";

import * as OpenCode2Client from "./OpenCode2Client.ts";

const utf8Basic = (password: string) =>
  `Basic ${Buffer.from(`opencode:${password}`, "utf8").toString("base64")}`;

describe("OpenCode2Client event subscription", () => {
  it.effect("times out and cancels a subscription with no response headers", () =>
    Effect.gen(function* () {
      const cancelled = yield* Deferred.make<void>();
      const transport = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          assert.strictEqual(request.url, "http://127.0.0.1:4096/api/event");
          return Effect.never.pipe(Effect.ensuring(Deferred.succeed(cancelled, undefined)));
        }),
      );
      const opencode = yield* OpenCode2Client.OpenCode2Client.pipe(
        Effect.provide(OpenCode2Client.layer.pipe(Layer.provide(transport))),
      );
      const { events } = yield* opencode.connect({
        baseUrl: "http://127.0.0.1:4096",
        password: "test-password",
      });
      const opening = yield* events.pipe(Effect.flip, Effect.forkScoped);

      yield* TestClock.adjust("10 seconds");
      assert.isTrue(yield* Deferred.isDone(cancelled));
      const error = yield* Fiber.join(opening);
      assert.strictEqual(error._tag, "HttpClientError");
      assert.strictEqual(error.reason._tag, "TransportError");
      assert.isTrue(Cause.isTimeoutError(error.cause));
    }),
  );

  it.effect("delivers compactions from OpenCode 2.1, which sends no recent", () =>
    Effect.gen(function* () {
      const sessionID = "ses_e80415922ffetjml4RUW7tRPQL";
      // Captured from OpenCode 2.1.4.
      const frames = [
        {
          id: "evt_17fbf08bf0027kXxWvCuGCkaol",
          created: 1793144588479,
          type: "session.compaction.started",
          location: { directory: "/tmp/proj" },
          data: { sessionID, reason: "manual", inputID: "msg_17fbf08b10019CxokkaEaAaZ8f" },
          durable: { aggregateID: sessionID, seq: 16, version: 1 },
        },
        {
          id: "evt_17fbf1179001YzrfiloDXDkGMV",
          created: 1793144590713,
          type: "session.compaction.ended",
          location: { directory: "/tmp/proj" },
          data: {
            sessionID,
            reason: "manual",
            model: { id: "claude-haiku-5-5", providerID: "anthropic", variant: "default" },
            text: "## Objective\n- (none)",
            tokens: { input: 4, output: 140, reasoning: 0, cache: { read: 5113, write: 10821 } },
            cost: 0.001474155,
          },
          durable: { aggregateID: sessionID, seq: 18, version: 1 },
        },
      ];
      const transport = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
                headers: { "content-type": "text/event-stream" },
              }),
            ),
          ),
        ),
      );
      const opencode = yield* OpenCode2Client.OpenCode2Client.pipe(
        Effect.provide(OpenCode2Client.layer.pipe(Layer.provide(transport))),
      );
      const { events } = yield* opencode.connect({
        baseUrl: "http://127.0.0.1:4096",
        password: "test-password",
      });

      const received = yield* Stream.runCollect(yield* events);

      assert.deepStrictEqual(
        received.map((event) => event.type),
        ["session.compaction.started", "session.compaction.ended"],
      );
    }),
  );
});

const previous = {
  id: "msg_repro088",
  type: "synthetic",
  text: "Fixture message 88",
  time: { created: 1088 },
};

const compaction = (fields: Record<string, unknown>) => ({
  type: "compaction",
  id: "msg_repro089",
  time: { created: 1089 },
  reason: "manual",
  summary: "Fixture compaction",
  ...fields,
});

const listHistory = (messages: ReadonlyArray<unknown>, encode = JSON.stringify) =>
  Effect.gen(function* () {
    const transport = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          assert.include(request.url, "/api/session/ses_repro/message");
          return HttpClientResponse.fromWeb(
            request,
            new Response(encode({ data: messages, cursor: {} }), {
              headers: { "content-type": "application/json" },
            }),
          );
        }),
      ),
    );
    const opencode = yield* OpenCode2Client.OpenCode2Client.pipe(
      Effect.provide(OpenCode2Client.layer.pipe(Layer.provide(transport))),
    );
    const { client } = yield* opencode.connect({
      baseUrl: "http://127.0.0.1:4096",
      password: "test-password",
    });
    return yield* client.message.list({ sessionID: Session.ID.make("ses_repro"), order: "asc" });
  });

describe("OpenCode2Client message history", () => {
  it.effect.each([
    { status: "completed", shape: "native keepID", fields: { metadata: { keepID: previous.id } } },
    { status: "completed", shape: "native without metadata", fields: {} },
    {
      status: "completed",
      shape: "legacy metadata",
      fields: { metadata: { recent: previous.id } },
    },
    { status: "running", shape: "top-level", fields: { recent: previous.id } },
  ] as const)("decodes a $status compaction in the $shape format", ({ status, fields }) =>
    Effect.gen(function* () {
      const history = yield* listHistory([previous, compaction({ status, ...fields })]);

      assert.deepStrictEqual(
        history.data.map((message) => message.id),
        [previous.id, "msg_repro089"],
      );
      assert.deepInclude(history.data[1], {
        type: "compaction",
        status,
        summary: "Fixture compaction",
        recent:
          "metadata" in fields && "recent" in fields.metadata ? previous.id : (fields.recent ?? ""),
      });
    }),
  );

  it.effect("fills a compaction whose type is written with a unicode escape", () =>
    Effect.gen(function* () {
      const history = yield* listHistory([previous, compaction({ status: "completed" })], (body) =>
        JSON.stringify(body).replace('"compaction"', String.raw`"compactio\u006e"`),
      );

      assert.deepInclude(history.data[1], { type: "compaction", recent: "" });
    }),
  );
});

describe("OpenCode2Client native image jobs", () => {
  it.effect.each([{ path: "/work/image.png", location: "/work" }])(
    "reads remote image $path through its native filesystem location",
    ({ path, location }) =>
      Effect.gen(function* () {
        const transport = HttpClient.make((request) =>
          Effect.sync(() => {
            assert.strictEqual(request.url, "http://remote.test/api/fs/read/image.png");
            assert.deepEqual(UrlParams.toRecord(request.urlParams), {
              "location[directory]": location,
            });
            return HttpClientResponse.fromWeb(
              request,
              new Response(Buffer.from("iVBORw0KGgo=", "base64")),
            );
          }),
        );
        const service = yield* OpenCode2Client.make.pipe(
          Effect.provideService(HttpClient.HttpClient, transport),
        );
        const api = yield* service.connect({ baseUrl: "http://remote.test", password: "secret" });
        assert.deepEqual(yield* api.readImage(path, "/work"), {
          uri: "data:image/png;base64,iVBORw0KGgo=",
          mime: "image/png",
        });
      }),
  );
});

describe("OpenCode2Client usage limits", () => {
  it.effect("reads the connected workspace and maps Go and Console budgets", () =>
    Effect.gen(function* () {
      let workspace = "wrk_remote";
      let usageURL: string | undefined;
      const transport = HttpClient.make((request) => {
        assert.strictEqual(request.headers.authorization, utf8Basic("remote-password"));
        assert.deepStrictEqual(Array.from(request.urlParams), [
          ["location[directory]", "/remote/project"],
        ]);
        if (request.url === "https://remote.example/prefix/api/provider")
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                data: [
                  { id: "opencode", integrationID: "opencode" },
                  { id: "console-custom", integrationID: "opencode" },
                  { id: "opencode-go", integrationID: "opencode" },
                  { id: "anthropic", integrationID: "anthropic" },
                  { id: "byok" },
                ],
              }),
            ),
          );
        assert.strictEqual(
          request.url,
          "https://remote.example/prefix/api/experimental/usage/limits",
        );
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({
              location: { directory: "/remote/project" },
              data: {
                workspace: {
                  id: workspace,
                  name: workspace,
                  usageURL: usageURL ?? "https://opencode.ai/console/" + workspace,
                },
                go: {
                  rolling: { percent: 23, limited: false, resetsAt: 1793491200000 },
                  weekly: { percent: 99, limited: true, resetsAt: 1793491200000 },
                  monthly: { percent: 12, limited: false, resetsAt: 1793491200000 },
                },
                budgets: [
                  {
                    id: "all",
                    limit: 20,
                    spent: 15,
                    scope: "combined",
                    per: "set",
                    coverage: "all",
                    models: [],
                    vendors: [],
                    picked: false,
                    shared: true,
                    resetsAt: 1793491200000,
                  },
                  {
                    id: "models",
                    limit: 10,
                    spent: 12,
                    scope: "each",
                    per: "model",
                    coverage: "models",
                    models: [
                      { providerID: "opencode", modelID: "a", name: "Model A", spent: 12 },
                      { providerID: "opencode", modelID: "b", name: "Model B", spent: 2 },
                    ],
                    vendors: [],
                    picked: true,
                    shared: false,
                    resetsAt: 1793491200000,
                  },
                  {
                    id: "zz_missing",
                    limit: 10,
                    spent: 10,
                    scope: "each",
                    per: "model",
                    coverage: "models",
                    models: [{ providerID: "opencode", modelID: "unknown", name: "Unknown spend" }],
                    shared: false,
                    resetsAt: 1793491200000,
                  },
                  {
                    id: "zero",
                    limit: 0,
                    spent: 0,
                    scope: "each",
                    per: "set",
                    coverage: "all",
                    models: [],
                    vendors: [],
                    picked: false,
                    shared: false,
                    resetsAt: 1793491200000,
                  },
                ],
              },
            }),
          ),
        );
      });
      const opencode = yield* OpenCode2Client.make.pipe(
        Effect.provideService(HttpClient.HttpClient, transport),
      );
      const api = yield* opencode.connect({
        baseUrl: "https://remote.example/prefix",
        password: "remote-password",
      });
      const first = yield* api.usageLimits("/remote/project");
      assert.isDefined(first);
      assert.deepStrictEqual(
        first?.windows.map((window) => window.usedPercent),
        [23, 100, 12, 75, 100, 20, 100, 100],
      );
      assert.isTrue(
        first?.windows.every((window) => window.resetsAt === "2026-11-01T00:00:00.000Z"),
      );
      assert.deepStrictEqual(
        first?.windows.map((window) => window.label),
        [
          "Go session",
          "Go weekly",
          "Go monthly",
          "Shared Console budget for all spend",
          "Model A on the individual Console budget",
          "Model B on the individual Console budget",
          "Individual Console budget for all spend",
          "Most used model across Unknown spend on the individual Console budget",
        ],
      );
      assert.deepStrictEqual(first?.windows[4]?.modelIds, ["opencode/a"]);
      assert.strictEqual(first?.windows[3]?.modelIds, undefined);
      assert.deepStrictEqual(first?.windows[3]?.providerIds, ["opencode", "console-custom"]);
      assert.deepStrictEqual(first?.windows[7]?.modelIds, []);
      // OpenCode reports no account email, so the workspace is what lets environments share a row.
      assert.isString(first?.credentialFingerprint);
      workspace = "wrk_switched";
      const next = yield* api.usageLimits("/remote/project");
      assert.notStrictEqual(next?.credentialFingerprint, first?.credentialFingerprint);
      workspace = "wrk_remote";
      const otherEnvironment = yield* opencode.connect({
        baseUrl: "https://remote.example/prefix",
        password: "remote-password",
      });
      assert.strictEqual(
        (yield* otherEnvironment.usageLimits("/remote/project"))?.credentialFingerprint,
        first?.credentialFingerprint,
      );
      workspace = "wrk_switched";
      assert.strictEqual(next?.externalUsage?.label, "wrk_switched");
      assert.strictEqual(next?.externalUsage?.url, "https://opencode.ai/console/wrk_switched");
      for (const url of [
        "not a URL",
        "javascript:alert(1)",
        "custom-app://usage",
        "file:///tmp/usage",
      ]) {
        usageURL = url;
        const invalid = yield* api.usageLimits("/remote/project");
        assert.strictEqual(invalid?.externalUsage, undefined);
        assert.deepStrictEqual(invalid?.windows, next?.windows);
      }
      usageURL = "http://console.example/workspace/usage";
      assert.strictEqual((yield* api.usageLimits("/remote/project"))?.externalUsage?.url, usageURL);
    }),
  );
});

describe("OpenCode2Client base URL", () => {
  it.effect.each([
    { baseUrl: "http://remote.test/prefix/", query: {} },
    { baseUrl: "http://remote.test/prefix/?tab=settings#top", query: { tab: "settings" } },
  ])("builds endpoints under the configured path for $baseUrl", ({ baseUrl, query }) =>
    Effect.gen(function* () {
      const seen: Array<{ url: string; params: Record<string, unknown> }> = [];
      const transport = HttpClient.make((request) =>
        Effect.sync(() => {
          const { "location[directory]": _, ...params } = UrlParams.toRecord(request.urlParams);
          seen.push({ url: request.url, params });
          const body = request.url.endsWith("/api/info")
            ? '{"version":"2.0.18","pid":4242,"urls":[],"paths":{"tmp":"/tmp"}}'
            : request.url.endsWith("/api/event")
              ? ": connected\n\n"
              : Buffer.from("iVBORw0KGgo=", "base64");
          return HttpClientResponse.fromWeb(request, new Response(body));
        }),
      );
      const service = yield* OpenCode2Client.make.pipe(
        Effect.provideService(HttpClient.HttpClient, transport),
      );
      const api = yield* service.connect({ baseUrl, password: "secret" });
      yield* api.client.server.info();
      yield* Effect.scoped(Effect.asVoid(api.events));
      yield* api.readImage("/workspace/sample.png", "/workspace");
      assert.deepEqual(seen, [
        { url: "http://remote.test/prefix/api/info", params: query },
        { url: "http://remote.test/prefix/api/event", params: query },
        { url: "http://remote.test/prefix/api/fs/read/sample.png", params: query },
      ]);
    }),
  );
});
