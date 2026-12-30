/**
 * Asks TruSphere for a live call to the orchestrator on our cluster, as the signed-in user (NIP-98 +
 * `X-Kev-Binding`). The token opens one connection, so it is never logged or kept.
 */
import { TandemCallGrant, type TandemCallRefusal } from "@t3tools/contracts/tandemCall";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as KevBinding from "../bots/KevBinding.ts";
import { ServerSettingsService } from "../serverSettings.ts";

const GRANT_PATH = "/api/v1/trucode/tandem-call/grant";
const REQUEST_TIMEOUT = "15 seconds";
const BODY = new TextEncoder().encode("{}");

const decodeGrant = Schema.decodeUnknownOption(
  Schema.Struct({ success: Schema.Literal(true), data: TandemCallGrant }),
);
const decodeCode = Schema.decodeUnknownOption(Schema.Struct({ code: Schema.String }));

const refused = (reason: TandemCallRefusal): TandemCallGrant => ({ granted: false, reason });

export class TandemCallClient extends Context.Service<
  TandemCallClient,
  {
    /** Never fails: every problem is a reason to use the fallback. */
    readonly grant: Effect.Effect<TandemCallGrant>;
    /**
     * Calls `listener` whenever the account may have changed: false before it does, true once an
     * account is known. A renewal for the same account is only told as true.
     */
    readonly onAccountChange: (
      listener: (bound: boolean) => Effect.Effect<void>,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/desktopControl/TandemCallClient") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const binding = yield* KevBinding.KevBinding;
  const http = yield* HttpClient.HttpClient;

  const grant = Effect.gen(function* () {
    const current = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    const base = current ? KevBinding.truSphereBase(current.teamRelayTruSphereUrl) : null;
    if (base === null) return refused("signed-out");
    const url = `${base}${GRANT_PATH}`;
    const headers = yield* binding.authorizeRequest({
      url,
      method: "POST",
      body: BODY,
      bot: "tandem-call",
    });
    if (Option.isNone(headers)) return refused("signed-out");

    const answer = yield* http
      .execute(
        HttpClientRequest.post(url).pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.setHeaders(headers.value),
          HttpClientRequest.bodyUint8Array(BODY, "application/json"),
        ),
      )
      .pipe(
        Effect.flatMap((response) =>
          response.json.pipe(
            Effect.orElseSucceed(() => null),
            Effect.map((json) => ({ status: response.status, json })),
          ),
        ),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.timeout(REQUEST_TIMEOUT),
        Effect.option,
      );
    if (Option.isNone(answer)) return refused("offline");
    const { status, json } = answer.value;
    if (status === 401) {
      const code = Option.getOrUndefined(decodeCode(json))?.code;
      if (code !== undefined && KevBinding.DEAD_BINDING_CODES.has(code)) {
        yield* binding.forget(headers.value, code);
      }
      return refused("signed-out");
    }
    return Option.match(decodeGrant(json), {
      onNone: () => refused("offline"),
      onSome: ({ data }) => data,
    });
  });

  return TandemCallClient.of({
    grant,
    onAccountChange: Effect.fn("TandemCallClient.onAccountChange")((listener) =>
      binding.onAccountChange((change) => listener(change !== "unknown" && Option.isSome(change))),
    ),
  });
});

export const layer = Layer.effect(TandemCallClient, make);
