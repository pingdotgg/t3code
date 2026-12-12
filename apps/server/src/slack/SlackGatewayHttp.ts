import { SlackError } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientError, HttpClientRequest } from "effect/http";

const DEFAULT_GATEWAY_URL = "https://mcp.sezzle.com";
const PROTOCOL_VERSION = "2025-06-18";
// Leaves the CLI time to refresh the token before this call would carry a dead one.
const EXPIRY_MARGIN_MS = 60_000;
const CALL_BUDGET = "20 seconds";
const LOOPBACK_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/;
// Errors raised before any byte of the request left this machine.
const NEVER_SENT_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EAI_NONAME"]);

const Credentials = Schema.Struct({
  store: Schema.Literal("file"),
  url: Schema.optional(Schema.String),
  token: Schema.Struct({
    access_token: Schema.NonEmptyString,
    expiry: Schema.optional(Schema.String),
  }),
});
// Option, not Result: a schema error would quote the token it failed on.
const decodeCredentials = Schema.decodeUnknownOption(Schema.fromJsonString(Credentials));

const RpcResponse = Schema.Struct({
  id: Schema.Unknown,
  result: Schema.optional(
    Schema.Struct({
      content: Schema.optional(
        Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) })),
      ),
      isError: Schema.optional(Schema.Boolean),
    }),
  ),
  error: Schema.optional(
    Schema.Struct({ code: Schema.Number, message: Schema.optional(Schema.String) }),
  ),
});
const decodeRpcResponse = Schema.decodeUnknownOption(Schema.fromJsonString(RpcResponse));
const encodeRequest = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown));

export type GatewayHttpAnswer =
  | { readonly _tag: "Answered"; readonly text: string; readonly isError: boolean }
  | {
      readonly _tag: "UseCli";
      readonly reason: "no-credentials" | "token-expiring" | "rejected" | "unreachable";
    };

const useCli = (reason: Extract<GatewayHttpAnswer, { _tag: "UseCli" }>["reason"]) =>
  ({ _tag: "UseCli", reason }) as const;

const configValue = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Effect.map(Option.filter((value: string) => value !== "")),
    Effect.orElseSucceed(() => Option.none<string>()),
  );

/** Where `mcp-gateway` keeps its sign-in: `$XDG_CONFIG_HOME`, else `$HOME/.config`. */
export const credentialsPath: Effect.Effect<Option.Option<string>> = Effect.gen(function* () {
  const xdg = yield* configValue("XDG_CONFIG_HOME");
  const home = yield* configValue("HOME");
  const configHome = Option.orElse(xdg, () => Option.map(home, (dir) => `${dir}/.config`));
  return Option.map(configHome, (dir) => `${dir}/mcp-gateway/credentials.json`);
});

// The bearer token must never travel in clear text off this machine.
const endpointOf = (base: string) => {
  const url = URL.parse(`${base.replace(/\/+$/, "")}/v1/mcp`);
  if (url === null) return undefined;
  const safe =
    url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOST.test(url.hostname));
  return safe ? url.href : undefined;
};

// Go writes its zero time for a token with no expiry.
const expiryMillis = (expiry: string | undefined) => {
  const millis = expiry === undefined ? Number.NaN : Date.parse(expiry);
  return Number.isFinite(millis) && millis > 0 ? millis : undefined;
};

const neverSent = (error: unknown) => {
  if (!HttpClientError.isHttpClientError(error) || error.reason._tag !== "TransportError") {
    return false;
  }
  let cause: unknown = error.reason.cause;
  for (let depth = 0; depth < 5 && typeof cause === "object" && cause !== null; depth++) {
    if ("code" in cause && NEVER_SENT_CODES.has(String(cause.code))) return true;
    cause = "cause" in cause ? cause.cause : undefined;
  }
  return false;
};

const sseData = (text: string) => {
  const events: Array<string> = [];
  let data: Array<string> = [];
  for (const line of [...text.split(/\r\n|\r|\n/), ""]) {
    if (line === "") {
      if (data.length > 0) events.push(data.join("\n"));
      data = [];
    } else if (line.startsWith("data:")) {
      data.push(line.slice(line.startsWith("data: ") ? 6 : 5));
    }
  }
  return events;
};

// Slack may already hold the message, so this must not read as a refusal.
const unknownOutcome = (tool: string) =>
  new SlackError({
    reason: "unavailable",
    message: `Slack gateway call to ${tool} got no answer; it may have gone through.`,
  });

/**
 * One stateless MCP `tools/call` POST per gateway call, signed with the token `mcp-gateway`
 * stores. Answers `UseCli` whenever the CLI can make the call instead without risking a
 * second post: it is the only thing that refreshes the token.
 */
export const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* credentialsPath;
  const configuredUrl = yield* configValue("MCP_GATEWAY_URL");
  let nextId = 0;

  const readCredentials = Effect.fnUntraced(function* () {
    if (Option.isNone(path)) return Option.none();
    const text = yield* fileSystem
      .readFileString(path.value)
      .pipe(Effect.orElseSucceed(() => undefined));
    return text === undefined ? Option.none() : decodeCredentials(text);
  });

  return Effect.fnUntraced(function* (input: {
    readonly tool: string;
    readonly args: unknown;
    /** True when a repeat of this call could post twice. */
    readonly oneShot: boolean;
  }): Effect.fn.Return<GatewayHttpAnswer, SlackError> {
    const credentials = yield* readCredentials();
    if (Option.isNone(credentials)) return useCli("no-credentials");
    const { token, url } = credentials.value;
    const endpoint = endpointOf(url ?? Option.getOrElse(configuredUrl, () => DEFAULT_GATEWAY_URL));
    if (endpoint === undefined) return useCli("no-credentials");
    const expiry = expiryMillis(token.expiry);
    if (expiry !== undefined && expiry - (yield* Clock.currentTimeMillis) <= EXPIRY_MARGIN_MS) {
      return useCli("token-expiring");
    }

    const id = ++nextId;
    const body = encodeRequest({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: input.tool, arguments: input.args },
    });
    if (Option.isNone(body)) {
      return yield* new SlackError({
        reason: "failed",
        message: `Slack gateway arguments for ${input.tool} could not be encoded.`,
      });
    }
    const request = HttpClientRequest.post(endpoint).pipe(
      HttpClientRequest.setHeaders({
        authorization: `Bearer ${token.access_token}`,
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL_VERSION,
      }),
      HttpClientRequest.bodyText(body.value, "application/json"),
    );
    const exchange = yield* Effect.gen(function* () {
      const response = yield* httpClient.execute(request);
      return {
        status: response.status,
        contentType: response.headers["content-type"] ?? "",
        text: yield* response.text,
      };
    }).pipe(
      Effect.timeoutOption(CALL_BUDGET),
      // Client spans record request headers, and these carry the token.
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.result,
    );

    const noAnswer = (sent: boolean) =>
      input.oneShot && sent
        ? Effect.fail(unknownOutcome(input.tool))
        : Effect.succeed(useCli("unreachable"));

    if (exchange._tag === "Failure") return yield* noAnswer(!neverSent(exchange.failure));
    if (Option.isNone(exchange.success)) return yield* noAnswer(true);
    const { status, contentType, text } = exchange.success.value;
    if (status === 401 || status === 403) return useCli("rejected");
    if (status >= 500) return yield* noAnswer(true);
    if (status < 200 || status > 299) {
      if (!input.oneShot) return useCli("unreachable");
      return yield* new SlackError({
        reason: "failed",
        message: `Slack gateway refused ${input.tool} (HTTP ${status}).`,
      });
    }

    const bodies = contentType.includes("text/event-stream") ? sseData(text) : [text];
    const response = bodies
      .map((body) => Option.getOrUndefined(decodeRpcResponse(body)))
      .find((candidate) => candidate?.id === id);
    if (response?.error !== undefined) {
      return yield* new SlackError({
        reason: "failed",
        message: `Slack gateway rejected ${input.tool} (JSON-RPC error ${response.error.code}).`,
      });
    }
    if (response?.result === undefined) return yield* noAnswer(true);
    return {
      _tag: "Answered",
      text: (response.result.content ?? [])
        .flatMap((part) => (part.type === "text" && part.text !== undefined ? [part.text] : []))
        .join(""),
      isError: response.result.isError === true,
    } as const;
  });
});
