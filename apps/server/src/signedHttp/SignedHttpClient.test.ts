import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as SignedHttpClient from "./SignedHttpClient.ts";

const BASE = "https://remote.example.test";

interface World {
  readonly signed: Array<{ url: string; method: string; body: string | undefined }>;
  readonly sent: Array<{
    url: string;
    method: string;
    body: Uint8Array | undefined;
    headers: Record<string, string>;
  }>;
  /** Each set of headers `authorize` gave, and each `forget` was given. */
  readonly issued: Array<Readonly<Record<string, string>>>;
  readonly forgotten: Array<Readonly<Record<string, string>>>;
  credential: boolean;
  reply: () => Response;
}

const newWorld = (reply: () => Response = () => Response.json({ ok: true })): World => ({
  signed: [],
  sent: [],
  issued: [],
  forgotten: [],
  credential: true,
  reply,
});

const decoder = new TextDecoder();

const harness = (world: World) =>
  SignedHttpClient.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          SignedHttpClient.SignedHttpCredential,
          SignedHttpClient.SignedHttpCredential.of({
            baseUrl: Effect.succeedSome(BASE),
            authorize: ({ url, method, body }) =>
              Effect.sync(() => {
                if (!world.credential) return Option.none();
                world.signed.push({
                  url,
                  method,
                  body: body === undefined ? undefined : decoder.decode(body),
                });
                const headers = { authorization: "signed", "x-credential": "token" };
                world.issued.push(headers);
                return Option.some(headers);
              }),
            isDeadCredentialCode: (code) => code === "CREDENTIAL_REVOKED",
            forget: (signedWith) => Effect.sync(() => void world.forgotten.push(signedWith)),
          }),
        ),
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.try({
              try: () => {
                world.sent.push({
                  url: request.url,
                  method: request.method,
                  body: request.body._tag === "Uint8Array" ? request.body.body : undefined,
                  headers: request.headers,
                });
                return HttpClientResponse.fromWeb(request, world.reply());
              },
              catch: (cause) =>
                new HttpClientError.HttpClientError({
                  reason: new HttpClientError.TransportError({ request, cause }),
                }),
            }),
          ),
        ),
      ),
    ),
  );

const run = <A, E>(
  world: World,
  use: (client: SignedHttpClient.SignedHttpClient["Service"]) => Effect.Effect<A, E>,
) => Effect.flatMap(SignedHttpClient.SignedHttpClient, use).pipe(Effect.provide(harness(world)));

it.effect("signs a GET over the exact URL it sends, query sorted, with no body", () =>
  Effect.gen(function* () {
    const world = newWorld();
    yield* run(world, (client) =>
      client.execute({
        method: "GET",
        path: "/api/items",
        query: { page: 2, q: "a b&c", tag: ["x", "y"], skip: undefined },
      }),
    );
    const url = `${BASE}/api/items?page=2&q=a+b%26c&tag=x&tag=y`;
    assert.deepStrictEqual(world.signed, [{ url, method: "GET", body: undefined }]);
    assert.strictEqual(world.sent[0]?.url, url);
    assert.strictEqual(world.sent[0]?.body, undefined);
    assert.strictEqual(world.sent[0]?.headers.authorization, "signed");
    assert.strictEqual(world.sent[0]?.headers["x-credential"], "token");
  }),
);

it.effect("signs the exact JSON bytes it sends for POST, PATCH and DELETE", () =>
  Effect.gen(function* () {
    const world = newWorld();
    for (const method of ["POST", "PATCH", "DELETE"] as const) {
      yield* run(world, (client) =>
        client.execute({ method, path: "/api/items/1", json: { a: 1 } }),
      );
    }
    assert.deepStrictEqual(
      world.signed.map(({ method, body }) => [method, body]),
      [
        ["POST", '{"a":1}'],
        ["PATCH", '{"a":1}'],
        ["DELETE", '{"a":1}'],
      ],
    );
    for (const sent of world.sent) {
      assert.strictEqual(decoder.decode(sent.body), '{"a":1}');
      assert.strictEqual(sent.headers["content-type"], "application/json");
    }
  }),
);

it.effect("sends the multipart bytes it signed", () =>
  Effect.gen(function* () {
    const world = newWorld();
    yield* run(world, (client) =>
      client.execute({
        method: "POST",
        path: "/api/uploads",
        multipart: [
          { name: "note", value: "hello" },
          {
            name: "file",
            filename: "a.txt",
            contentType: "text/plain",
            data: new TextEncoder().encode("file body"),
          },
        ],
      }),
    );
    const sent = world.sent[0]!;
    const body = decoder.decode(sent.body);
    assert.strictEqual(world.signed[0]?.body, body);
    const boundary = /boundary=(.+)$/u.exec(sent.headers["content-type"] ?? "")?.[1];
    assert.isDefined(boundary);
    assert.include(
      body,
      `--${boundary}\r\nContent-Disposition: form-data; name="note"\r\n\r\nhello\r\n`,
    );
    assert.include(
      body,
      'Content-Disposition: form-data; name="file"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\nfile body\r\n',
    );
    assert.isTrue(body.endsWith(`--${boundary}--\r\n`));
  }),
);

it.effect("maps 401 and dead-credential codes to sign-in-required; only the codes drop it", () =>
  Effect.gen(function* () {
    const unauthorized = newWorld(() => new Response("nope", { status: 401 }));
    const first = yield* run(unauthorized, (client) =>
      client.execute({ method: "GET", path: "/api/me" }),
    ).pipe(Effect.flip);
    assert.strictEqual(first.reason, "sign-in-required");
    assert.deepStrictEqual(unauthorized.forgotten, []);

    const revoked = newWorld(() => Response.json({ code: "CREDENTIAL_REVOKED" }, { status: 403 }));
    const second = yield* run(revoked, (client) =>
      client.execute({ method: "GET", path: "/api/me" }),
    ).pipe(Effect.flip);
    assert.strictEqual(second.reason, "sign-in-required");
    assert.strictEqual(second.code, "CREDENTIAL_REVOKED");
    // Exactly the headers the refused request carried, so only their credential is dropped.
    assert.strictEqual(revoked.forgotten.length, 1);
    assert.strictEqual(revoked.forgotten[0], revoked.issued[0]);
  }),
);

it.effect("fails not-configured without a credential and sends nothing", () =>
  Effect.gen(function* () {
    const world = newWorld();
    world.credential = false;
    const error = yield* run(world, (client) =>
      client.execute({ method: "GET", path: "/api/me" }),
    ).pipe(Effect.flip);
    assert.strictEqual(error.reason, "not-configured");
    assert.lengthOf(world.sent, 0);
  }),
);

it.effect("json decodes 2xx, refuses other statuses with their code, never leaks the body", () =>
  Effect.gen(function* () {
    const Item = Schema.Struct({ id: Schema.String });
    const ok = yield* run(
      newWorld(() => Response.json({ id: "i1" })),
      (client) => client.json({ method: "GET", path: "/api/items/i1" }, Item),
    );
    assert.deepStrictEqual(ok, { id: "i1" });

    const missing = yield* run(
      newWorld(() =>
        Response.json({ error: { code: "NOT_FOUND", detail: "secret" } }, { status: 404 }),
      ),
      (client) => client.json({ method: "GET", path: "/api/items/i2" }, Item),
    ).pipe(Effect.flip);
    assert.strictEqual(missing.reason, "refused");
    assert.strictEqual(missing.status, 404);
    assert.strictEqual(missing.code, "NOT_FOUND");
    assert.notInclude(missing.message, "secret");

    const malformed = yield* run(
      newWorld(() => Response.json({ name: 1 })),
      (client) => client.json({ method: "GET", path: "/api/items/i3" }, Item),
    ).pipe(Effect.flip);
    assert.strictEqual(malformed.reason, "invalid-response");
  }),
);

it.effect("returns a redirect as a response instead of following it", () =>
  Effect.gen(function* () {
    const world = newWorld(
      () =>
        new Response(null, { status: 302, headers: { location: "https://files.example.test/x" } }),
    );
    const response = yield* run(world, (client) =>
      client.execute({ method: "GET", path: "/api/files/1/download" }),
    );
    assert.strictEqual(response.status, 302);
    assert.strictEqual(response.headers.location, "https://files.example.test/x");
    assert.lengthOf(world.sent, 1);
  }),
);

it.effect("refuses paths that would leave the base URL", () =>
  Effect.gen(function* () {
    for (const path of [
      "https://elsewhere.test/x",
      "//elsewhere.test/x",
      "items",
      "/a?b=1",
      "/a#b",
    ]) {
      const world = newWorld();
      const exit = yield* run(world, (client) => client.execute({ method: "GET", path })).pipe(
        Effect.exit,
      );
      assert.isTrue(Exit.isFailure(exit), path);
      assert.lengthOf(world.sent, 0);
    }
  }),
);

/** A body that sends a little, then fails, as a connection dropped mid-answer does. */
const brokenBody = () =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"code":'));
      controller.error(new Error("connection reset"));
    },
  });

it.effect(
  "reads the status before the body: a refusal whose body breaks is still that refusal",
  () =>
    Effect.gen(function* () {
      const forbidden = yield* run(
        newWorld(() => new Response(brokenBody(), { status: 403 })),
        (client) => client.json({ method: "GET", path: "/api/me" }, Schema.Struct({})),
      ).pipe(Effect.flip);
      assert.strictEqual(forbidden.reason, "refused");
      assert.strictEqual(forbidden.status, 403);

      const unauthorized = yield* run(
        newWorld(() => new Response(brokenBody(), { status: 401 })),
        (client) => client.execute({ method: "GET", path: "/api/me" }),
      ).pipe(Effect.flip);
      assert.strictEqual(unauthorized.reason, "sign-in-required");
      assert.strictEqual(unauthorized.status, 401);

      // A success whose body breaks, or is larger than any answer may be, is an outage.
      const broken = yield* run(
        newWorld(() => new Response(brokenBody(), { status: 200 })),
        (client) => client.execute({ method: "GET", path: "/api/me" }),
      ).pipe(Effect.flip);
      assert.strictEqual(broken.reason, "unreachable");
      const huge = yield* run(
        newWorld(
          () =>
            new Response(brokenBody(), {
              status: 200,
              headers: { "content-length": String(65 * 1024 * 1024) },
            }),
        ),
        (client) => client.execute({ method: "GET", path: "/api/me" }),
      ).pipe(Effect.flip);
      assert.strictEqual(huge.reason, "unreachable");
    }),
);
