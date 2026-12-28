/**
 * FigCraft's sign-in to the company FigCraft server: TruSphere mints a short-lived token for the
 * person this server is bound to. A token is reused until shortly before it runs out, and only for
 * the account it was minted for; there is no refresh token, so a new one is minted instead.
 */
import type { SignedHttpError } from "@t3tools/extension-api";
import { StudioError, type StudioFigcraftSessionResult } from "@t3tools/contracts/studio";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as KevBinding from "../bots/KevBinding.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SignedHttpClient from "../signedHttp/SignedHttpClient.ts";

const TOKEN_PATH = "/api/v1/trucode/figcraft-token";
/** Signed into the request's label header, so TruSphere can tell these calls apart. */
const LABEL = "studio-figcraft";
/** Mint a new token this long before the held one runs out. */
const REFRESH_MARGIN_MS = 5 * 60_000;
const UNBOUND_MESSAGE = "The Hub isn't connected to TruSphere. Connect it in Settings → Messaging.";

const TokenReply = Schema.Struct({
  success: Schema.Literal(true),
  data: Schema.Struct({
    token: Schema.String.check(Schema.isMinLength(1)),
    expiresIn: Schema.Number.check(Schema.isGreaterThan(0)),
    server: Schema.String.check(Schema.isMinLength(1)),
  }),
});

export class StudioFigcraftSession extends Context.Service<
  StudioFigcraftSession,
  {
    /** A FigCraft server token for the bound person; fails only when Studio is off or minting does. */
    readonly session: Effect.Effect<StudioFigcraftSessionResult, StudioError>;
  }
>()("t3/studio/StudioFigcraftSession") {}

interface Held {
  readonly account: string;
  readonly server: string;
  readonly token: string;
  readonly expiresAt: number;
}

const toAnswer = (
  error: SignedHttpError,
): Effect.Effect<StudioFigcraftSessionResult, StudioError> => {
  switch (error.reason) {
    // A refused binding (401 or a dead-binding code) needs connecting again, like a missing one.
    case "not-configured":
    case "sign-in-required":
      return Effect.succeed({ status: "unbound", message: UNBOUND_MESSAGE });
    case "refused":
      // Off for the person, or not set up on this TruSphere: FigCraft runs local-only.
      if (
        error.status === 503 &&
        (error.code === "FIGCRAFT_DISABLED" || error.code === "FIGCRAFT_NOT_CONFIGURED")
      ) {
        return Effect.succeed({ status: "disabled" });
      }
      if (error.status === 429) {
        return Effect.fail(
          new StudioError({
            message: "TruSphere is limiting FigCraft sign-ins. Try again in a minute.",
          }),
        );
      }
      return Effect.fail(
        new StudioError({
          message:
            error.status === 403
              ? "TruSphere doesn't allow FigCraft for this account."
              : `TruSphere couldn't sign in to FigCraft (${error.code ?? `HTTP ${error.status ?? "error"}`}).`,
        }),
      );
    case "unreachable":
      return Effect.fail(new StudioError({ message: "TruSphere could not be reached." }));
    case "invalid-response":
      return Effect.fail(
        new StudioError({
          message: "TruSphere's FigCraft sign-in didn't have the expected shape.",
        }),
      );
  }
};

/** The service over its inputs: `account` is the bound account, None while unbound. */
export const makeWith = Effect.fn("StudioFigcraftSession.makeWith")(function* (input: {
  readonly client: SignedHttpClient.SignedHttpClient["Service"];
  readonly account: Effect.Effect<Option.Option<string>>;
  readonly enabled: Effect.Effect<boolean>;
}) {
  // One mint at a time: callers that arrive during one wait for it and reuse its token.
  const lock = yield* Semaphore.make(1);
  let held: Held | undefined;

  const ready = (token: Held, now: number): StudioFigcraftSessionResult => ({
    status: "ready",
    server: token.server,
    token: token.token,
    expiresIn: Math.max(0, Math.floor((token.expiresAt - now) / 1000)),
  });

  const mint = Effect.fn("StudioFigcraftSession.mint")(function* (account: string) {
    const reply = yield* (
      input.client
        .json({ method: "POST", path: TOKEN_PATH, json: {}, label: LABEL }, TokenReply)
        // Signed only as the account the token is cached for, even if the binding changes meanwhile.
        .pipe(Effect.provideService(SignedHttpClient.SigningAccount, account), Effect.result)
    );
    if (reply._tag === "Failure") {
      yield* Effect.logWarning("FigCraft sign-in failed", {
        reason: reply.failure.reason,
        status: reply.failure.status,
        code: reply.failure.code,
      });
      return yield* toAnswer(reply.failure);
    }
    const now = yield* Clock.currentTimeMillis;
    const { data } = reply.success;
    held = {
      account,
      server: data.server,
      token: data.token,
      expiresAt: now + data.expiresIn * 1000,
    };
    // Never the token.
    yield* Effect.logInfo("FigCraft sign-in minted", { expiresIn: data.expiresIn });
    return ready(held, now);
  });

  const session = Effect.gen(function* () {
    if (!(yield* input.enabled)) {
      return yield* new StudioError({
        message: "Studio is off on this server. Turn it on in Settings → Labs → Studio.",
      });
    }
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const account = yield* input.account;
        if (Option.isNone(account)) {
          held = undefined;
          return { status: "unbound", message: UNBOUND_MESSAGE } as const;
        }
        if (held !== undefined && held.account !== account.value) held = undefined;
        const now = yield* Clock.currentTimeMillis;
        if (held !== undefined && held.expiresAt - REFRESH_MARGIN_MS > now) return ready(held, now);
        return yield* mint(account.value);
      }),
    );
  }).pipe(Effect.withSpan("StudioFigcraftSession.session"));

  return StudioFigcraftSession.of({ session });
});

const make = Effect.gen(function* () {
  const client = yield* SignedHttpClient.SignedHttpClient;
  const binding = yield* KevBinding.KevBinding;
  const settings = yield* ServerSettings.ServerSettingsService;
  return yield* makeWith({
    client,
    account: binding.account,
    enabled: settings.getSettings.pipe(
      Effect.map((current) => current.studioEnabled),
      Effect.orElseSucceed(() => false),
    ),
  });
});

const layer = Layer.effect(StudioFigcraftSession, make);

/** Signed with the server's TruSphere binding, as TeamRelayPeople is. */
export const layerLive = layer.pipe(
  Layer.provide(
    SignedHttpClient.layerLive.pipe(
      Layer.provideMerge(
        KevBinding.layerSignedHttpCredential.pipe(Layer.provideMerge(KevBinding.layerLive)),
      ),
    ),
  ),
);
