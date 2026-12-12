import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as NodeUtil from "node:util";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ProcessRunner from "../processRunner.ts";
import * as SlackGatewayCli from "./SlackGatewayCli.ts";
import * as SlackGatewayHttp from "./SlackGatewayHttp.ts";
import * as SlackWriter from "./SlackWriter.ts";

const TOKEN = "access-secret-7f3a91";
const REFRESHED_TOKEN = "access-secret-refreshed-22b0";
const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;

const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

const credentialsFile = (
  options: {
    readonly store?: string;
    readonly url?: string;
    readonly accessToken?: string;
    readonly expiry?: string | null;
  } = {},
) =>
  JSON.stringify({
    store: options.store ?? "file",
    ...(options.url === undefined ? {} : { url: options.url }),
    token: {
      access_token: options.accessToken ?? TOKEN,
      token_type: "Bearer",
      refresh_token: "refresh-secret-5d1c",
      ...(options.expiry === null ? {} : { expiry: options.expiry ?? iso(NOW + HOUR) }),
    },
  });

const cliOutput = (stdout: string): ProcessRunner.ProcessRunOutput => ({
  code: ChildProcessSpawner.ExitCode(0),
  stdout,
  stderr: "",
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const rpcResult = (id: number, text: string, isError = false) =>
  JSON.stringify({
    jsonrpc: "2.0",
    id,
    result: { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) },
  });

const json = (body: string, status = 200) =>
  new Response(body, { status, headers: { "content-type": "application/json" } });

const sse = (body: string) =>
  new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });

const transportFailure = (code?: string) => ({
  _tag: "TransportFailure" as const,
  cause:
    code === undefined
      ? new Error("socket hang up")
      : Object.assign(new TypeError("fetch failed"), {
          cause: Object.assign(new Error(`connect ${code}`), { code }),
        }),
});

type Reply = Response | ReturnType<typeof transportFailure> | "never";

interface SentRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly contentType: string | undefined;
  readonly body: unknown;
}

const USERS_BODY = JSON.stringify({
  ok: true,
  members: [
    {
      id: "UEXAMPLE1",
      name: "ada",
      is_bot: false,
      profile: { display_name: '<untrusted source="slack:users.list">Ada</untrusted>' },
    },
  ],
});
const USERS_DECODED = {
  members: [{ id: "UEXAMPLE1", name: "ada", is_bot: false, profile: { display_name: "Ada" } }],
};
const CLI_USERS_BODY = JSON.stringify({
  ok: true,
  members: [{ id: "UCLI00001", name: "cli" }],
});
const CLI_USERS_DECODED = { members: [{ id: "UCLI00001", name: "cli" }] };

const POSTED = { ts: "1700000001.000002", permalink: "https://example.slack.com/p1" };
const CLI_POSTED = { ts: "1700000009.000009", permalink: null };

const setup = Effect.fn("SlackGatewayHttpTest.setup")(function* (options: {
  readonly credentials?: string | undefined;
  readonly config?: (home: string) => Record<string, string>;
  readonly reply: (request: SentRequest, id: number) => Reply;
  readonly cliStdout?: string;
  readonly onCli?: (write: (text: string) => Effect.Effect<void>) => Effect.Effect<void>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "slack-gateway-http-" });
  const directory = `${home}/.config/mcp-gateway`;
  yield* fileSystem.makeDirectory(directory, { recursive: true });
  const writeCredentials = (text: string) =>
    fileSystem.writeFileString(`${directory}/credentials.json`, text).pipe(Effect.orDie);
  if (options.credentials !== undefined) yield* writeCredentials(options.credentials);

  const requests: Array<SentRequest> = [];
  const stalled = yield* Deferred.make<void>();
  const cliCalls: Array<ProcessRunner.ProcessRunInput> = [];
  const client = HttpClient.make((request: HttpClientRequest.HttpClientRequest) => {
    const text =
      request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
    const sent: SentRequest = {
      method: request.method,
      url: request.url,
      headers: { ...request.headers },
      contentType: request.body._tag === "Uint8Array" ? request.body.contentType : undefined,
      body: text === "" ? undefined : JSON.parse(text),
    };
    requests.push(sent);
    const reply = options.reply(sent, (sent.body as { id: number }).id);
    if (reply === "never")
      return Deferred.succeed(stalled, undefined).pipe(Effect.andThen(Effect.never));
    if (reply instanceof Response) {
      return Effect.succeed(HttpClientResponse.fromWeb(request, reply));
    }
    return Effect.fail(
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({ request, cause: reply.cause }),
      }),
    );
  });
  const dependencies = Layer.mergeAll(
    Layer.succeed(HttpClient.HttpClient, client),
    Layer.succeed(ProcessRunner.ProcessRunner, {
      run: (input) =>
        Effect.gen(function* () {
          cliCalls.push(input);
          if (options.onCli !== undefined) yield* options.onCli(writeCredentials);
          return cliOutput(options.cliStdout ?? "{}");
        }),
    }),
    ConfigProvider.layer(ConfigProvider.fromUnknown(options.config?.(home) ?? { HOME: home })),
  );
  yield* TestClock.setTime(NOW);
  const command = Effect.succeed("mcp-gateway");
  const gateway = yield* SlackGatewayCli.make({ command }).pipe(Effect.provide(dependencies));
  const writer = yield* SlackWriter.SlackWriter.pipe(
    Effect.provide(SlackWriter.layer({ command }).pipe(Layer.provide(dependencies))),
  );
  return { gateway, writer, requests, cliCalls, writeCredentials, stalled };
});

const usersReply = (_request: SentRequest, id: number) => json(rpcResult(id, USERS_BODY));
const postedReply = (_request: SentRequest, id: number) =>
  json(rpcResult(id, JSON.stringify({ ok: true, ...POSTED })));

const message = { channelId: "C0000000001", text: "Review?" };

const MESSAGE_WRITES = [
  ["postMessage", (writer: SlackWriter.SlackWriter["Service"]) => writer.postMessage(message)],
  [
    "replyToThread",
    (writer: SlackWriter.SlackWriter["Service"]) =>
      writer.replyToThread({ ...message, threadTs: "1700000000.000001" }),
  ],
  ["draftMessage", (writer: SlackWriter.SlackWriter["Service"]) => writer.draftMessage(message)],
] as const;

it.layer(NodeServices.layer)("SlackGatewayHttp", (it) => {
  describe("credentials path", () => {
    it.effect.each([
      [{ XDG_CONFIG_HOME: "/xdg", HOME: "/home/a" }, "/xdg/mcp-gateway/credentials.json"],
      [{ HOME: "/home/a" }, "/home/a/.config/mcp-gateway/credentials.json"],
      [{ XDG_CONFIG_HOME: "", HOME: "/home/a" }, "/home/a/.config/mcp-gateway/credentials.json"],
      [{ XDG_CONFIG_HOME: "/xdg" }, "/xdg/mcp-gateway/credentials.json"],
      [{}, undefined],
      [{ HOME: "" }, undefined],
    ] as const)("resolves %j to %s", ([config, expected]) =>
      Effect.gen(function* () {
        const path = yield* SlackGatewayHttp.credentialsPath.pipe(
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(config))),
        );
        expect(Option.getOrUndefined(path)).toBe(expected);
      }),
    );
  });

  describe("with a usable credentials file", () => {
    it.effect("sends one stateless tools/call POST and decodes the body as the CLI would", () =>
      Effect.gen(function* () {
        const http = yield* setup({ credentials: credentialsFile(), reply: usersReply });
        expect(yield* http.gateway.call("slack_get_users", { limit: 200 })).toStrictEqual(
          USERS_DECODED,
        );
        expect(http.cliCalls).toEqual([]);
        expect(http.requests).toEqual([
          {
            method: "POST",
            url: "https://mcp.sezzle.com/v1/mcp",
            headers: {
              authorization: `Bearer ${TOKEN}`,
              accept: "application/json, text/event-stream",
              "content-type": "application/json",
              "content-length": expect.any(String),
              "mcp-protocol-version": "2025-06-18",
            },
            contentType: "application/json",
            body: {
              jsonrpc: "2.0",
              id: expect.any(Number),
              method: "tools/call",
              params: { name: "slack_get_users", arguments: { limit: 200 } },
            },
          },
        ]);

        const cli = yield* setup({ reply: usersReply, cliStdout: USERS_BODY });
        expect(yield* cli.gateway.call("slack_get_users", { limit: 200 })).toStrictEqual(
          USERS_DECODED,
        );
        expect(cli.requests).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect("takes the SSE event whose id matches the request", () =>
      Effect.gen(function* () {
        const http = yield* setup({
          credentials: credentialsFile(),
          reply: (_request, id) =>
            sse(
              [
                ": keepalive",
                "event: message",
                `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress" })}`,
                "",
                "event: message",
                `data: ${rpcResult(id + 1, CLI_USERS_BODY)}`,
                "",
                "event: message",
                `data: ${rpcResult(id, USERS_BODY)}`,
                "",
              ].join("\r\n"),
            ),
        });
        expect(yield* http.gateway.call("slack_get_users", {})).toStrictEqual(USERS_DECODED);
        expect(http.cliCalls).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect("strips a gateway frame around the whole tool body", () =>
      Effect.gen(function* () {
        const http = yield* setup({
          credentials: credentialsFile(),
          reply: (_request, id) =>
            json(rpcResult(id, `<untrusted source="slack:users.list">${USERS_BODY}</untrusted>`)),
        });
        expect(yield* http.gateway.call("slack_get_users", {})).toStrictEqual(USERS_DECODED);
      }).pipe(Effect.scoped),
    );

    it.effect.each([
      [{ url: "https://gateway.example.com/" }, {}, "https://gateway.example.com/v1/mcp"],
      [{}, { MCP_GATEWAY_URL: "https://env.example.com" }, "https://env.example.com/v1/mcp"],
      [
        { url: "https://file.example.com" },
        { MCP_GATEWAY_URL: "https://env.example.com" },
        "https://file.example.com/v1/mcp",
      ],
      [{ url: "http://127.0.0.1:8080" }, {}, "http://127.0.0.1:8080/v1/mcp"],
    ] as const)("posts to the gateway named by %j and config %j", ([file, config, endpoint]) =>
      Effect.gen(function* () {
        const http = yield* setup({
          credentials: credentialsFile(file),
          config: (home) => ({ HOME: home, ...config }),
          reply: usersReply,
        });
        yield* http.gateway.call("slack_get_users", {});
        expect(http.requests.map((request) => request.url)).toEqual([endpoint]);
      }).pipe(Effect.scoped),
    );

    it.effect("refuses to send the token over plain http to another host", () =>
      Effect.gen(function* () {
        const http = yield* setup({
          credentials: credentialsFile({ url: "http://gateway.example.com" }),
          reply: usersReply,
          cliStdout: CLI_USERS_BODY,
        });
        expect(yield* http.gateway.call("slack_get_users", {})).toStrictEqual(CLI_USERS_DECODED);
        expect(http.requests).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect.each([
      ['{"ok":false,"error":"channel_not_found"}', false, "not-found"],
      ['{"ok":false,"error":"ratelimited","retry_after":7}', true, "rate-limited"],
      ["gateway exploded", true, "failed"],
      ['{"ok":true}', true, "failed"],
    ] as const)("maps tool text %j with isError %s to %s", ([text, isError, reason]) =>
      Effect.gen(function* () {
        const http = yield* setup({
          credentials: credentialsFile(),
          reply: (_request, id) => json(rpcResult(id, text, isError)),
        });
        const error = yield* Effect.flip(
          http.gateway.call("slack_get_channel_info", { channel_id: "C1" }),
        );
        expect(error).toMatchObject({ _tag: "SlackError", reason });
        if (reason === "rate-limited") expect(error.retryAfterSeconds).toBe(7);
        expect(error.message).not.toContain("gateway exploded");
        expect(http.cliCalls).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect("reports a JSON-RPC error as failed without the gateway's text in the message", () =>
      Effect.gen(function* () {
        const http = yield* setup({
          credentials: credentialsFile(),
          reply: (_request, id) =>
            json(
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                error: { code: -32602, message: "bad arguments from gateway" },
              }),
            ),
        });
        const error = yield* Effect.flip(http.gateway.call("slack_get_users", {}));
        expect(error).toMatchObject({ _tag: "SlackError", reason: "failed" });
        expect(error.message).toContain("-32602");
        expect(error.message).not.toContain("bad arguments");
        expect(http.cliCalls).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect("posts a message over HTTP and returns the posted timestamp", () =>
      Effect.gen(function* () {
        const http = yield* setup({ credentials: credentialsFile(), reply: postedReply });
        expect(yield* http.writer.postMessage(message)).toEqual(POSTED);
        expect(http.cliCalls).toEqual([]);
        expect(http.requests.map((request) => request.body)).toMatchObject([
          {
            method: "tools/call",
            params: {
              name: "slack_post_message",
              arguments: { channel_id: "C0000000001", text: "Review?" },
            },
          },
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("reports an attached draft from an HTTP tool error", () =>
      Effect.gen(function* () {
        const http = yield* setup({
          credentials: credentialsFile(),
          reply: (_request, id) =>
            json(rpcResult(id, '{"ok":false,"error":"attached_draft_exists"}', true)),
        });
        expect(yield* Effect.flip(http.writer.draftMessage(message))).toBeInstanceOf(
          SlackWriter.SlackDraftExists,
        );
        expect(http.cliCalls).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect("reports an unreadable message tool error as an unknown outcome", () =>
      Effect.gen(function* () {
        const http = yield* setup({
          credentials: credentialsFile(),
          reply: (_request, id) => json(rpcResult(id, "upstream timeout", true)),
        });
        expect(yield* Effect.flip(http.writer.postMessage(message))).toMatchObject({
          _tag: "SlackError",
          reason: "unavailable",
        });
        expect(http.cliCalls).toEqual([]);
      }).pipe(Effect.scoped),
    );
  });

  describe("token refresh through the CLI", () => {
    it.effect.each([401, 403])(
      "makes the call through the CLI on HTTP %s, then uses HTTP once the file is refreshed",
      (status) =>
        Effect.gen(function* () {
          const http = yield* setup({
            credentials: credentialsFile(),
            reply: (request, id) =>
              request.headers["authorization"] === `Bearer ${REFRESHED_TOKEN}`
                ? json(rpcResult(id, USERS_BODY))
                : json("unauthorized", status),
            cliStdout: CLI_USERS_BODY,
            onCli: (write) => write(credentialsFile({ accessToken: REFRESHED_TOKEN })),
          });
          expect(yield* http.gateway.call("slack_get_users", {})).toStrictEqual(CLI_USERS_DECODED);
          expect(http.cliCalls).toHaveLength(1);
          expect(yield* http.gateway.call("slack_get_users", {})).toStrictEqual(USERS_DECODED);
          expect(http.cliCalls).toHaveLength(1);
          expect(http.requests.map((request) => request.headers["authorization"])).toEqual([
            `Bearer ${TOKEN}`,
            `Bearer ${REFRESHED_TOKEN}`,
          ]);
        }).pipe(Effect.scoped),
    );

    it.effect("moves a 401 write to the CLI, since the gateway refused it", () =>
      Effect.gen(function* () {
        const http = yield* setup({
          credentials: credentialsFile(),
          reply: () => json("unauthorized", 401),
          cliStdout: JSON.stringify({ ok: true, ...CLI_POSTED }),
        });
        expect(yield* http.writer.postMessage(message)).toEqual(CLI_POSTED);
        expect(http.cliCalls).toHaveLength(1);
      }).pipe(Effect.scoped),
    );

    it.effect.each([
      ["already expired", iso(NOW - 1), "cli"],
      ["expiring now", iso(NOW), "cli"],
      ["expiring in exactly 60 s", iso(NOW + 60_000), "cli"],
      ["expiring in 60.001 s", iso(NOW + 60_001), "http"],
      ["without an expiry", null, "http"],
      ["with Go's zero expiry", "0001-01-01T00:00:00Z", "http"],
    ] as const)("uses the %s token over %s", ([, expiry, transport]) =>
      Effect.gen(function* () {
        const http = yield* setup({
          credentials: credentialsFile({ expiry }),
          reply: usersReply,
          cliStdout: CLI_USERS_BODY,
        });
        const result = yield* http.gateway.call("slack_get_users", {});
        expect(result).toStrictEqual(transport === "http" ? USERS_DECODED : CLI_USERS_DECODED);
        expect(http.requests).toHaveLength(transport === "http" ? 1 : 0);
        expect(http.cliCalls).toHaveLength(transport === "http" ? 0 : 1);
      }).pipe(Effect.scoped),
    );
  });

  describe("read fallback", () => {
    it.effect.each([
      ["a dropped connection", transportFailure()],
      ["a refused connection", transportFailure("ECONNREFUSED")],
      ["HTTP 500", json("boom", 500)],
      ["HTTP 503", json("busy", 503)],
      ["an answer with no matching id", json(rpcResult(999_999, USERS_BODY))],
    ] as const)("returns the CLI's result after %s", ([, reply]) =>
      Effect.gen(function* () {
        const http = yield* setup({
          credentials: credentialsFile(),
          reply: () => reply,
          cliStdout: CLI_USERS_BODY,
        });
        expect(yield* http.gateway.call("slack_get_users", {})).toStrictEqual(CLI_USERS_DECODED);
        expect(http.requests).toHaveLength(1);
        expect(http.cliCalls).toHaveLength(1);
      }).pipe(Effect.scoped),
    );

    it.effect("returns the CLI's result once the 20 second budget runs out", () =>
      Effect.gen(function* () {
        const http = yield* setup({
          credentials: credentialsFile(),
          reply: () => "never",
          cliStdout: CLI_USERS_BODY,
        });
        const fiber = yield* http.gateway
          .call("slack_get_users", {})
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(http.stalled);
        yield* TestClock.adjust("19999 millis");
        expect(http.cliCalls).toEqual([]);
        yield* TestClock.adjust("1 millis");
        expect(yield* Fiber.join(fiber)).toStrictEqual(CLI_USERS_DECODED);
        expect(http.cliCalls).toHaveLength(1);
      }).pipe(Effect.scoped),
    );
  });

  describe("write without an answer", () => {
    it.effect.each(
      MESSAGE_WRITES.flatMap(([name, write]) =>
        (
          [
            ["a dropped connection", transportFailure()],
            ["a reset connection", transportFailure("ECONNRESET")],
            ["HTTP 502", json("bad gateway", 502)],
            ["an unreadable answer", json("<html>")],
          ] as const
        ).map(([failure, reply]) => ({ name, write, failure, reply })),
      ),
    )("fails $name after $failure as unavailable without the CLI", ({ write, reply }) =>
      Effect.gen(function* () {
        const http = yield* setup({
          credentials: credentialsFile(),
          reply: () => reply,
          cliStdout: JSON.stringify({ ok: true, ...CLI_POSTED }),
        });
        expect(yield* Effect.flip(write(http.writer))).toMatchObject({
          _tag: "SlackError",
          reason: "unavailable",
        });
        expect(http.requests).toHaveLength(1);
        expect(http.cliCalls).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect("fails a post as unavailable without the CLI once the budget runs out", () =>
      Effect.gen(function* () {
        const http = yield* setup({ credentials: credentialsFile(), reply: () => "never" });
        const fiber = yield* http.writer
          .postMessage(message)
          .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(http.stalled);
        yield* TestClock.adjust("19999 millis");
        expect(fiber.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 millis");
        expect(yield* Fiber.join(fiber)).toMatchObject({ reason: "unavailable" });
        expect(http.cliCalls).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect.each(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"])(
      "sends a post through the CLI when the request never left (%s)",
      (code) =>
        Effect.gen(function* () {
          const http = yield* setup({
            credentials: credentialsFile(),
            reply: () => transportFailure(code),
            cliStdout: JSON.stringify({ ok: true, ...CLI_POSTED }),
          });
          expect(yield* http.writer.postMessage(message)).toEqual(CLI_POSTED);
          expect(http.cliCalls).toHaveLength(1);
        }).pipe(Effect.scoped),
    );

    it.effect("opens a DM through the CLI after a dropped connection, as it posts nothing", () =>
      Effect.gen(function* () {
        const http = yield* setup({
          credentials: credentialsFile(),
          reply: () => transportFailure(),
          cliStdout: '{"ok":true,"channel":{"id":"D0000000001"}}',
        });
        expect(yield* http.writer.openDm({ userId: "U0000000001" })).toEqual({
          channelId: "D0000000001",
        });
        expect(http.cliCalls).toHaveLength(1);
      }).pipe(Effect.scoped),
    );
  });

  describe("without usable credentials", () => {
    it.effect.each([
      ["no credentials file", undefined],
      ["a keyring store", credentialsFile({ store: "keyring" })],
      ["an empty access token", credentialsFile({ accessToken: "" })],
      ["a malformed file", "{"],
    ] as const)("uses the CLI for every call with %s", ([, credentials]) =>
      Effect.gen(function* () {
        const http = yield* setup({
          credentials,
          reply: usersReply,
          cliStdout: CLI_USERS_BODY,
        });
        expect(yield* http.gateway.call("slack_get_users", {})).toStrictEqual(CLI_USERS_DECODED);
        expect(yield* http.gateway.call("slack_get_users", {})).toStrictEqual(CLI_USERS_DECODED);
        expect(yield* Effect.flip(http.writer.openDm({ userId: "U1" }))).toMatchObject({
          reason: "failed",
        });
        expect(http.requests).toEqual([]);
        expect(http.cliCalls).toHaveLength(3);
      }).pipe(Effect.scoped),
    );

    it.effect("uses the CLI when config names no home directory", () =>
      Effect.gen(function* () {
        const http = yield* setup({
          credentials: credentialsFile(),
          config: () => ({}),
          reply: usersReply,
          cliStdout: CLI_USERS_BODY,
        });
        expect(yield* http.gateway.call("slack_get_users", {})).toStrictEqual(CLI_USERS_DECODED);
        expect(http.requests).toEqual([]);
      }).pipe(Effect.scoped),
    );
  });

  it.effect("keeps the access token out of logs, spans and errors", () =>
    Effect.gen(function* () {
      const logs: Array<string> = [];
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const failures: Array<unknown> = [];
      yield* Effect.gen(function* () {
        const replies: ReadonlyArray<(id: number) => Reply> = [
          () => transportFailure(),
          () => transportFailure("ECONNREFUSED"),
          () => json(`token ${TOKEN} rejected`, 502),
          () => json(`token ${TOKEN} rejected`, 401),
          (id) =>
            json(
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                error: { code: -32000, message: `bad token ${TOKEN}` },
              }),
            ),
        ];
        for (const reply of replies) {
          const http = yield* setup({
            credentials: credentialsFile(),
            reply: (_request, id) => reply(id),
            cliStdout: "{",
          });
          failures.push(yield* Effect.flip(http.writer.postMessage(message)));
          failures.push(yield* Effect.flip(http.gateway.call("slack_get_users", {})));
        }
      }).pipe(
        Effect.withTracer(tracer),
        Effect.provide(
          Logger.layer(
            [Logger.make(({ message }) => logs.push(NodeUtil.inspect(message, { depth: 20 })))],
            { mergeWithExisting: false },
          ),
        ),
      );

      expect(failures).toHaveLength(10);
      expect(logs.length).toBeGreaterThan(0);
      for (const failure of failures) {
        expect(NodeUtil.inspect(failure, { depth: 20 })).not.toContain(TOKEN);
        expect(JSON.stringify(failure)).not.toContain(TOKEN);
      }
      expect(logs.join("\n")).not.toContain(TOKEN);
      expect(
        NodeUtil.inspect(
          spans.map((span) => [span.name, Object.fromEntries(span.attributes)]),
          { depth: 20 },
        ),
      ).not.toContain(TOKEN);
    }).pipe(Effect.scoped),
  );
});
