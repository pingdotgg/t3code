import * as Layer from "effect/Layer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Tracer from "effect/Tracer";
import * as WechatClient from "./WechatClient.ts";

const makeSpanCollector = () => {
  const ended: Array<Tracer.NativeSpan> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        ended.push(span);
      };
      return span;
    },
  });
  return { ended, tracer };
};

describe("WechatClient", () => {
  it("accepts only Tencent HTTPS API hosts", () => {
    assert.equal(
      WechatClient.wechatApiBase("https://ilinkai.weixin.qq.com"),
      "https://ilinkai.weixin.qq.com",
    );
    for (const base of [
      "http://ilinkai.weixin.qq.com",
      "https://ilinkai.weixin.qq.com.evil.test",
      "https://user@ilinkai.weixin.qq.com",
      "https://ilinkai.weixin.qq.com/path",
      "https://ilinkai.weixin.qq.com:8443",
    ])
      assert.throws(() => WechatClient.wechatApiBase(base));
  });
  it.effect(
    "uses QR POST, handles verification, preserves context and checks business errors",
    () =>
      Effect.gen(function* () {
        const requests: Array<{ method: string; url: string; body: unknown }> = [];
        const http = HttpClient.make((request) =>
          Effect.sync(() => {
            const body =
              request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
            requests.push({ method: request.method, url: request.url, body });
            const payload = request.url.includes("get_bot_qrcode")
              ? { qrcode: "qr", qrcode_img_content: "https://liteapp.weixin.qq.com/qr" }
              : request.url.includes("get_qrcode_status")
                ? { status: "need_verifycode" }
                : request.url.includes("getupdates")
                  ? {
                      ret: 0,
                      msgs: [
                        {
                          message_id: 9,
                          from_user_id: "user",
                          message_type: 1,
                          create_time_ms: 1,
                          context_token: "context",
                          item_list: [{ type: 1, text_item: { text: "你好" } }],
                        },
                      ],
                      get_updates_buf: "next",
                    }
                  : { ret: -14 };
            return HttpClientResponse.fromWeb(request, Response.json(payload));
          }),
        );
        const { ended, tracer } = makeSpanCollector();
        yield* Effect.gen(function* () {
          const client = yield* WechatClient.WechatClient;
          assert.equal((yield* client.begin).qrcode, "qr");
          assert.equal(
            (yield* client.login({
              baseUrl: "https://ilinkai.weixin.qq.com",
              qrcode: "qr",
              code: "123",
            })).status,
            "need_verifycode",
          );
          const updates = yield* client.updates(
            { baseUrl: "https://ilinkai.weixin.qq.com", token: "secret" },
            "before",
          );
          assert.equal(updates.messages[0]?.context_token, "context");
          assert.equal(updates.cursor, "next");
          const error = yield* client
            .send(
              { baseUrl: "https://ilinkai.weixin.qq.com", token: "secret" },
              { userId: "user", contextToken: "context", clientId: "stable-id", text: "a\nb" },
            )
            .pipe(Effect.flip);
          assert.equal(error.reason, "credentials");
          assert.equal(requests[0]?.method, "POST");
          assert.include(String(requests[0]?.body), '"local_token_list":[]');
          assert.include(requests[1]!.url, "verify_code=123");
          assert.include(String(requests[3]?.body), '"context_token":"context"');
          assert.include(String(requests[3]?.body), "a\\r\\nb");
          assert.equal(requests.length, 4);
        }).pipe(
          Effect.withTracer(tracer),
          Effect.provide(WechatClient.layer.pipe(Layer.provide(NodeCrypto.layer))),
          Effect.provideService(HttpClient.HttpClient, http),
        );
        const requestSpans = ended.filter((span) => span.name === "WechatClient.request");
        assert.deepStrictEqual(
          requestSpans.map((span) => span.attributes.get("t3.trace.long_poll")),
          [undefined, undefined, true, undefined],
        );
        assert.deepStrictEqual(
          requestSpans.map((span) => span.attributes.get("wechat.endpoint")),
          ["/get_bot_qrcode", "/get_qrcode_status", "/getupdates", "/sendmessage"],
        );
        assert.equal(requestSpans[3]?.attributes.get("wechat.ret"), -14);
        assert.equal(requestSpans[3]?.attributes.get("wechat.errcode"), undefined);
      }),
  );
  it.effect("annotates sanitized endpoints and error codes without leaking raw payloads", () =>
    Effect.gen(function* () {
      const responses: Array<unknown> = [
        { ret: 0, errcode: -1 },
        { ret: "secret-payload" },
        {
          ret: -2,
          errmsg:
            "prepare failed for o9cq80abc123@im.wechat context_token=CK3EsecretToken987654321 https://ilinkai.weixin.qq.com/ilink/bot/sendmessage?token=supersecret",
          secret: "ignored",
        },
        { status: 123 },
        { qrcode: 123 },
      ];
      const http = HttpClient.make((request) =>
        Effect.sync(() => HttpClientResponse.fromWeb(request, Response.json(responses.shift()))),
      );
      const { ended, tracer } = makeSpanCollector();
      yield* Effect.gen(function* () {
        const client = yield* WechatClient.WechatClient;
        const numericError = yield* client
          .send(
            { baseUrl: "https://ilinkai.weixin.qq.com", token: "secret" },
            { userId: "user", clientId: "id-1", text: "hi" },
          )
          .pipe(Effect.flip);
        assert.equal(numericError.reason, "protocol");
        const malformedError = yield* client
          .send(
            { baseUrl: "https://ilinkai.weixin.qq.com", token: "secret" },
            { userId: "user", clientId: "id-2", text: "hi" },
          )
          .pipe(Effect.flip);
        assert.equal(malformedError.reason, "protocol");
        const errmsgError = yield* client
          .send(
            { baseUrl: "https://ilinkai.weixin.qq.com", token: "secret" },
            { userId: "user", contextToken: "ctx", clientId: "id-3", text: "hello" },
          )
          .pipe(Effect.flip);
        assert.equal(errmsgError.reason, "context_expired");
        const decodeError = yield* client
          .login({
            baseUrl: "https://ilinkai.weixin.qq.com",
            qrcode: "secret-qr",
            code: "secret-code",
          })
          .pipe(Effect.flip);
        assert.equal(decodeError.reason, "protocol");
        const beginDecodeError = yield* client.begin.pipe(Effect.flip);
        assert.equal(beginDecodeError.reason, "protocol");
      }).pipe(
        Effect.withTracer(tracer),
        Effect.provide(WechatClient.layer.pipe(Layer.provide(NodeCrypto.layer))),
        Effect.provideService(HttpClient.HttpClient, http),
      );
      const requestSpans = ended.filter((span) => span.name === "WechatClient.request");
      const sendSpans = ended.filter((span) => span.name === "WechatClient.send");
      assert.equal(requestSpans[0]?.attributes.get("wechat.endpoint"), "/sendmessage");
      assert.equal(requestSpans[0]?.attributes.get("wechat.ret"), 0);
      assert.equal(requestSpans[0]?.attributes.get("wechat.errcode"), -1);
      assert.equal(requestSpans[1]?.attributes.get("wechat.endpoint"), "/sendmessage");
      assert.equal(requestSpans[1]?.attributes.get("wechat.ret"), "string");
      assert.equal(requestSpans[2]?.attributes.get("wechat.endpoint"), "/sendmessage");
      assert.equal(requestSpans[2]?.attributes.get("wechat.ret"), -2);
      assert.equal(
        requestSpans[2]?.attributes.get("wechat.errmsg"),
        "prepare failed for [redacted] context_token=[redacted] https://ilinkai.weixin.qq.com",
      );
      assert.equal(requestSpans[2]?.attributes.get("wechat.response_keys"), "errmsg,ret,secret");
      assert.equal(sendSpans[0]?.attributes.get("wechat.has_context_token"), false);
      assert.equal(sendSpans[0]?.attributes.get("wechat.text_length"), 2);
      assert.equal(sendSpans[2]?.attributes.get("wechat.has_context_token"), true);
      assert.equal(sendSpans[2]?.attributes.get("wechat.text_length"), 5);
      assert.equal(requestSpans[3]?.attributes.get("wechat.endpoint"), "/get_qrcode_status");
      const loginSpan = ended.find((span) => span.name === "WechatClient.login");
      assert.equal(loginSpan?.attributes.get("wechat.decode_failed"), true);
      assert.equal(loginSpan?.attributes.get("wechat.endpoint"), "/get_qrcode_status");
      const beginSpan = ended.find((span) => span.name === "WechatClient.begin");
      assert.equal(beginSpan?.attributes.get("wechat.decode_failed"), true);
      assert.equal(beginSpan?.attributes.get("wechat.endpoint"), "/get_bot_qrcode");
      for (const span of ended.filter((span) => span.name.startsWith("WechatClient."))) {
        for (const value of span.attributes.values()) {
          assert.notInclude(String(value), "secret-payload");
          assert.notInclude(String(value), "secret-qr");
          assert.notInclude(String(value), "secret-code");
          assert.notInclude(String(value), "o9cq80abc123@im.wechat");
          assert.notInclude(String(value), "CK3EsecretToken987654321");
          assert.notInclude(String(value), "supersecret");
        }
      }
    }),
  );
  it.effect.each([
    {
      name: "message ID without return codes",
      status: 200,
      payload: { message_id: "123" },
      reason: null,
    },
    { name: "omitted default return codes", status: 200, payload: {}, reason: null },
    { name: "explicit success", status: 200, payload: { ret: 0 }, reason: null },
    { name: "errcode success", status: 200, payload: { errcode: 0 }, reason: null },
    { name: "malformed ret", status: 200, payload: { ret: "-1" }, reason: "protocol" },
    { name: "malformed errcode", status: 200, payload: { errcode: "-14" }, reason: "protocol" },
    { name: "ret failure", status: 200, payload: { ret: -1, errcode: 0 }, reason: "protocol" },
    { name: "errcode failure", status: 200, payload: { ret: 0, errcode: -1 }, reason: "protocol" },
    {
      name: "expired context ret",
      status: 200,
      payload: { ret: -2, errcode: 0 },
      reason: "context_expired",
    },
    {
      name: "expired context errcode",
      status: 200,
      payload: { ret: 0, errcode: -2 },
      reason: "context_expired",
    },
    {
      name: "expired credentials",
      status: 200,
      payload: { ret: 0, errcode: -14 },
      reason: "credentials",
    },
    { name: "HTTP failure", status: 503, payload: {}, reason: "network" },
  ])("handles $name when sending without retrying", ({ status, payload, reason }) => {
    let attempts = 0;
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        attempts++;
        return HttpClientResponse.fromWeb(request, Response.json(payload, { status }));
      }),
    );
    return Effect.gen(function* () {
      const client = yield* WechatClient.WechatClient;
      const result = yield* client
        .send(
          { baseUrl: "https://ilinkai.weixin.qq.com", token: "secret" },
          { userId: "user", clientId: "stable", text: "result" },
        )
        .pipe(Effect.match({ onSuccess: () => null, onFailure: (error) => error.reason }));
      assert.equal(result, reason);
      assert.equal(attempts, 1);
    }).pipe(
      Effect.provide(WechatClient.layer.pipe(Layer.provide(NodeCrypto.layer))),
      Effect.provideService(HttpClient.HttpClient, http),
    );
  });
});
