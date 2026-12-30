import { NonNegativeInt } from "@t3tools/contracts/baseSchemas";
import {
  TokenmaxxingInput,
  TokenmaxxingLogin,
  type TokenmaxxingResult,
} from "@t3tools/contracts/tokenmaxxing";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as ServerConfig from "./config.ts";

const api = "https://api.tokenmaxxing.sh";
const DeviceId = Schema.String.check(Schema.isUUID());
const CliConfig = Schema.Struct({
  apiUrl: Schema.optionalKey(Schema.Literal(api)),
  deviceId: Schema.optionalKey(DeviceId),
  token: Schema.optionalKey(
    Schema.RedactedFromValue(Schema.String.check(Schema.isPattern(/^tmx_[A-Za-z0-9_-]{43}$/))),
  ),
});
const Account = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^(?!tmx_)[a-zA-Z0-9_-]{1,128}$/)),
  login: TokenmaxxingLogin,
});
const Link = Schema.Struct({ ...Account.fields, deviceId: DeviceId });
const decodeLink = Schema.decodeUnknownOption(Schema.fromJsonString(Link));
const encodeLink = Schema.encodeEffect(Schema.fromJsonString(Link));
const decodeConfig = Schema.decodeUnknownOption(Schema.fromJsonString(CliConfig));
const decodeAccount = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ user: Account })),
);
const decodeReceipt = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ received: NonNegativeInt, upserted: NonNegativeInt })),
);
const decodeInput = Schema.decodeUnknownOption(TokenmaxxingInput, { onExcessProperty: "error" });

export class Tokenmaxxing extends Context.Service<
  Tokenmaxxing,
  { readonly run: (input: TokenmaxxingInput) => Effect.Effect<TokenmaxxingResult> }
>()("t3/Tokenmaxxing") {}

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const linkPath = path.join(stateDir, "tokenmaxxing-link.json");
  const lock = yield* Semaphore.make(1);

  const readFile = Effect.fn("Tokenmaxxing.readFile")(function* (file: string) {
    const info = yield* fs.lstat(file).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );
    if (!info) return null;
    const uid = yield* HostProcess.UserId;
    if (
      info.type !== "File" ||
      Number(info.size) > 16_384 ||
      (uid !== undefined && (Option.getOrUndefined(info.uid) !== uid || (info.mode & 0o022) !== 0))
    )
      return yield* Effect.fail("failed" as const);
    return yield* fs.readFileString(file);
  });

  // Do not trace auth headers, error bodies or the aggregate payload.
  const request = Effect.fn("Tokenmaxxing.request")(
    function* (req: HttpClientRequest.HttpClientRequest) {
      const response = yield* http.execute(req);
      if (response.status === 401) return yield* Effect.fail("signedOut" as const);
      if (response.status !== 200) return yield* Effect.fail("failed" as const);
      const body = yield* collectUint8StreamText({ stream: response.stream, maxBytes: 16_384 });
      if (body.truncated || body.invalidUtf8) return yield* Effect.fail("failed" as const);
      return body.text;
    },
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error", credentials: "omit" }),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.timeout("20 seconds"),
    Effect.mapError((error) =>
      error === "signedOut" ? ("signedOut" as const) : ("failed" as const),
    ),
  );

  const run = Effect.fn("Tokenmaxxing.run")(function* (
    raw: TokenmaxxingInput,
  ): Effect.fn.Return<TokenmaxxingResult> {
    const input = Option.getOrUndefined(decodeInput(raw));
    if (!input) return { status: "failed", login: null };
    const stored = yield* readFile(linkPath).pipe(Effect.option);
    if (Option.isNone(stored)) return { status: "failed", login: null };
    const link = stored.value === null ? null : Option.getOrUndefined(decodeLink(stored.value));
    if (link === undefined) return { status: "failed", login: null };
    const login = link?.login ?? null;
    if (!link && input.action !== "link") return { status: "unlinked", login };
    if ("expectedLogin" in input && input.expectedLogin !== login) {
      return { status: "changed", login };
    }
    if (input.action === "unlink") {
      return yield* fs.remove(linkPath).pipe(
        Effect.as({ status: "unlinked", login: null } as const),
        Effect.orElseSucceed(() => ({ status: "failed", login }) as const),
      );
    }
    return yield* Effect.gen(function* (): Effect.fn.Return<
      TokenmaxxingResult,
      PlatformError.PlatformError | Schema.SchemaError | "signedOut" | "failed"
    > {
      const env = yield* HostProcess.Environment;
      const directory =
        env.TOKENMAXXING_CONFIG_DIR ??
        path.join(yield* HostProcess.HomeDirectory, ".config", "tokenmaxxing");
      // A development endpoint or a CI token may refer to a different account or device.
      if (
        !path.isAbsolute(directory) ||
        env.TOKENMAXXING_ENV === "development" ||
        env.TOKENMAXXING_API_TOKEN !== undefined ||
        (env.TOKENMAXXING_API_URL !== undefined && env.TOKENMAXXING_API_URL !== api)
      ) {
        return { status: "failed", login };
      }
      const json = yield* readFile(path.join(directory, "config.json"));
      if (json === null) return { status: "missing", login };
      const config = Option.getOrUndefined(decodeConfig(json));
      if (!config) return { status: "failed", login };
      if (!config.token) return { status: "signedOut", login };
      if (!config.deviceId) return { status: "failed", login };
      if (link && config.deviceId !== link.deviceId) return { status: "changed", login };

      // Pin both requests to the same credential, even if the CLI changes login mid-sync.
      const authorize = HttpClientRequest.bearerToken(config.token);
      const me = yield* request(authorize(HttpClientRequest.get(`${api}/me`)));
      const account = Option.getOrUndefined(decodeAccount(me))?.user;
      if (!account) return { status: "failed", login };
      if (link && (account.id !== link.id || account.login !== link.login)) {
        return { status: "changed", login };
      }
      if (!link) {
        yield* fs.writeFileString(
          linkPath,
          yield* encodeLink({ ...account, deviceId: config.deviceId }),
          {
            flag: "wx",
            mode: 0o600,
          },
        );
        return { status: "linked", login: account.login };
      }
      if (input.action !== "sync") return { status: "linked", login };
      const latest = DateTime.formatIsoDateUtc(DateTime.add(yield* DateTime.now, { days: 1 }));
      if (input.days.some((day) => day.date > latest)) return { status: "failed", login };
      const receipt = yield* request(
        HttpClientRequest.post(`${api}/usage/sync`).pipe(
          authorize,
          HttpClientRequest.bodyJsonUnsafe({
            device: { name: "AK Code", platform: yield* HostProcess.Platform },
            days: input.days,
          }),
        ),
      );
      const result = Option.getOrUndefined(decodeReceipt(receipt));
      if (!result || result.received > input.days.length || result.upserted > result.received) {
        return { status: "failed", login };
      }
      return {
        status: result.upserted === input.days.length ? "synced" : "partial",
        rows: result.upserted,
        login,
      };
    }).pipe(
      Effect.catch((error) =>
        Effect.succeed({
          status: error === "signedOut" ? ("signedOut" as const) : ("failed" as const),
          login,
        }),
      ),
    );
  }, lock.withPermits(1));
  return Tokenmaxxing.of({ run });
});

export const layer = Layer.effect(Tokenmaxxing, make).pipe(Layer.provide(FetchHttpClient.layer));
