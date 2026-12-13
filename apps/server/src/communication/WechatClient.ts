import { WechatError } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

const API_BASE = "https://ilinkai.weixin.qq.com";
const JsonObject = Schema.Record(Schema.String, Schema.Unknown);
const Qr = Schema.Struct({ qrcode: Schema.String, qrcode_img_content: Schema.String });
const Login = Schema.Struct({
  status: Schema.String,
  bot_token: Schema.optional(Schema.String),
  ilink_bot_id: Schema.optional(Schema.String),
  ilink_user_id: Schema.optional(Schema.String),
  baseurl: Schema.optional(Schema.String),
  redirect_host: Schema.optional(Schema.String),
});
const Inbound = Schema.Struct({
  message_id: Schema.Union([Schema.String, Schema.Number]),
  from_user_id: Schema.String,
  create_time_ms: Schema.optional(Schema.Number),
  message_type: Schema.Number,
  group_id: Schema.optional(Schema.String),
  context_token: Schema.optional(Schema.String),
  item_list: Schema.Array(
    Schema.Struct({
      type: Schema.Number,
      text_item: Schema.optional(Schema.Struct({ text: Schema.String })),
    }),
  ),
});
const Updates = Schema.Struct({
  msgs: Schema.optional(Schema.Array(Schema.Unknown)),
  get_updates_buf: Schema.optional(Schema.String),
});
type Account = { baseUrl: string; token: string };

const MAX_ERROR_MESSAGE_LENGTH = 120;
const MAX_RESPONSE_KEYS = 16;
const SAFE_KEY_PATTERN = /^[A-Za-z0-9_.-]{1,32}$/u;

const safeCode = (value: unknown): number | string | undefined =>
  value === undefined
    ? undefined
    : value === null
      ? "null"
      : typeof value === "number" && Number.isFinite(value)
        ? value
        : typeof value;

const safeErrorMessage = (value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  if (value === null) return "null";
  if (typeof value !== "string") return typeof value;
  const cleaned = value
    .replace(/[\r\n\t\p{Cc}]+/gu, " ")
    .replace(/https?:\/\/[^\s"'<>]+/giu, (raw) => {
      try {
        const parsed = new URL(raw);
        return `${parsed.protocol}//${parsed.host}`;
      } catch {
        return "[url]";
      }
    })
    .replace(/\S+@im\.wechat\b/giu, "[redacted]")
    .replace(/\bBearer\s+\S+/giu, "Bearer [redacted]")
    .replace(
      /\b(token|secret|password|key|code|uin|ticket|session|cookie|auth|context_token)\s*([:=])\s*\S+/giu,
      "$1$2[redacted]",
    )
    .replace(
      /(?:(?=[A-Za-z0-9_+/=-]*\d)(?=[A-Za-z0-9_+/=-]*[A-Za-z])[A-Za-z0-9_+/=-]{16,}|[A-Za-z0-9+/=]{28,}|[0-9]{12,})/gu,
      "[redacted]",
    )
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > MAX_ERROR_MESSAGE_LENGTH
    ? `${cleaned.slice(0, MAX_ERROR_MESSAGE_LENGTH)}...`
    : cleaned;
};

const safeResponseKeys = (payload: Record<string, unknown>): string | undefined => {
  const keys = Object.keys(payload);
  if (keys.length === 0) return undefined;
  return keys
    .map((key) => (SAFE_KEY_PATTERN.test(key) ? key : "<redacted>"))
    .toSorted()
    .slice(0, MAX_RESPONSE_KEYS)
    .join(",");
};

export function wechatApiBase(value: string): string {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    !(url.hostname === "ilinkai.weixin.qq.com" || url.hostname.endsWith(".weixin.qq.com")) ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new WechatError({ reason: "protocol" });
  return url.origin;
}

export class WechatClient extends Context.Service<
  WechatClient,
  {
    readonly begin: Effect.Effect<typeof Qr.Type, WechatError>;
    readonly login: (input: {
      baseUrl: string;
      qrcode: string;
      code?: string;
    }) => Effect.Effect<typeof Login.Type, WechatError>;
    readonly updates: (
      account: Account,
      cursor: string,
    ) => Effect.Effect<
      { messages: ReadonlyArray<typeof Inbound.Type>; cursor: string },
      WechatError
    >;
    readonly send: (
      account: Account,
      input: { userId: string; contextToken?: string; clientId: string; text: string },
    ) => Effect.Effect<void, WechatError>;
  }
>()("t3/communication/WechatClient") {}

const make = Effect.gen(function* () {
  const http = (yield* HttpClient.HttpClient).pipe(HttpClient.withScope);
  const random = yield* SecureRandom.SecureRandom;
  const request = Effect.fn("WechatClient.request")(function* (
    base: string,
    path: string,
    body: Record<string, unknown> | undefined,
    token?: string,
  ) {
    const endpoint = path.split("?")[0] ?? path;
    yield* Effect.annotateCurrentSpan("wechat.endpoint", endpoint);
    if (path === "/getupdates") {
      yield* Effect.annotateCurrentSpan("t3.trace.long_poll", true);
    }
    const baseUrl = yield* Effect.try({
      try: () => wechatApiBase(base),
      catch: () => new WechatError({ reason: "protocol" }),
    });
    const uin = yield* random.uuidV4();
    const url = `${baseUrl}/ilink/bot${path}`;
    const req = (
      body === undefined ? HttpClientRequest.get(url) : HttpClientRequest.post(url)
    ).pipe(
      HttpClientRequest.setHeaders({
        "iLink-App-Id": "bot",
        "iLink-App-ClientVersion": "65536",
        ...(body === undefined
          ? {}
          : {
              AuthorizationType: "ilink_bot_token",
              "X-WECHAT-UIN": Buffer.from(String(Number.parseInt(uin.slice(0, 8), 16))).toString(
                "base64",
              ),
            }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      }),
    );
    const payload = yield* http
      .execute(body === undefined ? req : req.pipe(HttpClientRequest.bodyJsonUnsafe(body)))
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(JsonObject)),
        Effect.scoped,
        Effect.timeout(
          path === "/getupdates" ? 70000 : path.startsWith("/get_qrcode_status") ? 40000 : 20000,
        ),
        Effect.tapError((cause) =>
          Effect.logWarning("WeChat API request failed", {
            endpoint,
            errorTag: cause._tag,
            message: safeErrorMessage(cause instanceof Error ? cause.message : String(cause)),
          }),
        ),
        Effect.mapError(() => new WechatError({ reason: "network" })),
      );
    const reason =
      payload.ret === -14 || payload.errcode === -14
        ? ("credentials" as const)
        : endpoint === "/sendmessage" && (payload.ret === -2 || payload.errcode === -2)
          ? ("context_expired" as const)
          : (payload.ret !== undefined && payload.ret !== 0) ||
              (payload.errcode !== undefined && payload.errcode !== 0)
            ? ("protocol" as const)
            : undefined;
    if (reason !== undefined) {
      const ret = safeCode(payload.ret);
      const errcode = safeCode(payload.errcode);
      const errmsg = safeErrorMessage(payload.errmsg ?? payload.err_msg ?? payload.message);
      const responseKeys = safeResponseKeys(payload);
      yield* Effect.annotateCurrentSpan({
        ...(ret !== undefined ? { "wechat.ret": ret } : {}),
        ...(errcode !== undefined ? { "wechat.errcode": errcode } : {}),
        ...(errmsg !== undefined ? { "wechat.errmsg": errmsg } : {}),
        ...(responseKeys !== undefined ? { "wechat.response_keys": responseKeys } : {}),
      });
      yield* Effect.logWarning("WeChat API returned non-zero status", {
        endpoint,
        ...(ret !== undefined ? { ret } : {}),
        ...(errcode !== undefined ? { errcode } : {}),
        ...(errmsg !== undefined ? { errmsg } : {}),
        ...(responseKeys !== undefined ? { responseKeys } : {}),
        reason,
      });
      return yield* new WechatError({ reason });
    }
    return payload;
  });
  const decode = <S extends Schema.Top & { readonly DecodingServices: never }>(
    endpoint: string,
    schema: S,
    value: unknown,
  ) =>
    Schema.decodeUnknownEffect(schema)(value).pipe(
      Effect.tapError(() =>
        Effect.annotateCurrentSpan({
          "wechat.endpoint": endpoint,
          "wechat.decode_failed": true,
        }).pipe(
          Effect.andThen(Effect.logWarning("WeChat API response decode failed", { endpoint })),
        ),
      ),
      Effect.mapError(() => new WechatError({ reason: "protocol" })),
    );
  const baseInfo = { channel_version: "1.0.0", bot_agent: "T3Code/1.0.0" };
  return WechatClient.of({
    begin: request(API_BASE, "/get_bot_qrcode?bot_type=3", { local_token_list: [] }).pipe(
      Effect.flatMap((payload) => decode("/get_bot_qrcode", Qr, payload)),
      Effect.withSpan("WechatClient.begin"),
    ),
    login: Effect.fn("WechatClient.login")(function* (input) {
      return yield* request(
        input.baseUrl,
        `/get_qrcode_status?qrcode=${encodeURIComponent(input.qrcode)}${input.code ? `&verify_code=${encodeURIComponent(input.code)}` : ""}`,
        undefined,
      ).pipe(Effect.flatMap((payload) => decode("/get_qrcode_status", Login, payload)));
    }),
    updates: Effect.fn("WechatClient.updates")(function* (account, cursor) {
      const result = yield* request(
        account.baseUrl,
        "/getupdates",
        { get_updates_buf: cursor, base_info: baseInfo },
        account.token,
      ).pipe(
        Effect.flatMap((payload) => decode("/getupdates", Updates, payload)),
        Effect.timeoutOption("65 seconds"),
      );
      if (Option.isNone(result)) return { messages: [], cursor };
      const parse = Schema.decodeUnknownOption(Inbound);
      return {
        messages: (result.value.msgs ?? []).flatMap((raw) => {
          const decoded = parse(raw);
          return Option.isSome(decoded) ? [decoded.value] : [];
        }),
        cursor: result.value.get_updates_buf ?? cursor,
      };
    }),
    send: Effect.fn("WechatClient.send")(function* (account, input) {
      yield* Effect.annotateCurrentSpan({
        "wechat.has_context_token": Boolean(input.contextToken),
        "wechat.text_length": input.text.length,
      });
      yield* request(
        account.baseUrl,
        "/sendmessage",
        {
          base_info: baseInfo,
          msg: {
            from_user_id: "",
            to_user_id: input.userId,
            client_id: input.clientId,
            message_type: 2,
            message_state: 2,
            ...(input.contextToken ? { context_token: input.contextToken } : {}),
            item_list: [
              { type: 1, text_item: { text: input.text.replace(/\r\n|\r|\n/gu, "\r\n") } },
            ],
          },
        },
        account.token,
      );
    }),
  });
});
export const layer = Layer.effect(WechatClient, make);
