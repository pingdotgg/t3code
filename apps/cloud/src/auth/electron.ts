// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Better Auth callbacks run outside the Effect runtime.
/**
 * Server half of `@better-auth/electron` 1.7.31 (MIT), wire compatible with its client: the system
 * browser signs in, then hands the desktop app a one-time code bound to its PKCE challenge.
 *
 * shortcut: no social sign-in proxy, use the package once it is a dependency of this app and
 * social providers are configured.
 */
import * as NodeCrypto from "node:crypto";

import type { BetterAuthPlugin, GenericEndpointContext } from "better-auth";
import {
  APIError,
  createAuthEndpoint,
  createAuthMiddleware,
  sessionMiddleware,
} from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { generateRandomString } from "better-auth/crypto";
import { parseUserOutput } from "better-auth/db";
import { generateCodeChallenge } from "better-auth/oauth2";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { sameSignIn } from "./orgAccessPolicy.ts";

const CLIENT_ID = "electron";
const CODE_LIFETIME_SECONDS = 300;
// Readable by the sign-in page, which passes the code on to the app's URL scheme.
const REDIRECT_COOKIE = "better-auth.electron";
const REDIRECT_COOKIE_LIFETIME_SECONDS = 120;

const Transfer = Schema.Struct({
  client_id: Schema.Literal(CLIENT_ID),
  state: Schema.NonEmptyString,
  code_challenge: Schema.NonEmptyString,
});
const Code = Schema.Struct({
  userId: Schema.String,
  sourceSessionTokenHash: Schema.String,
  codeChallenge: Schema.String,
  state: Schema.String,
});
const TokenRequest = Schema.Struct({
  token: Schema.NonEmptyString,
  state: Schema.NonEmptyString,
  code_verifier: Schema.NonEmptyString,
});

const decodeTransfer = Schema.decodeUnknownOption(Transfer);
const decodeTransferJson = Schema.decodeUnknownOption(Schema.fromJsonString(Transfer));
const decodeCode = Schema.decodeUnknownOption(Schema.fromJsonString(Code));
const encodeCode = Schema.encodeSync(Schema.fromJsonString(Code));

// The stored code must not reveal a usable session token.
const hashSessionToken = (token: string) =>
  NodeCrypto.createHash("sha256").update(token).digest("base64url");

const issueCode = async (ctx: GenericEndpointContext, transfer: typeof Transfer.Type) => {
  const source = ctx.context.session ?? ctx.context.newSession;
  if (!source) throw new APIError("UNAUTHORIZED");
  const identifier = generateRandomString(32, "a-z", "A-Z", "0-9");
  await ctx.context.internalAdapter.createVerificationValue({
    identifier: `electron:${identifier}`,
    value: encodeCode({
      userId: source.user.id,
      sourceSessionTokenHash: hashSessionToken(source.session.token),
      codeChallenge: transfer.code_challenge,
      state: transfer.state,
    }),
    expiresAt: new Date(Date.now() + CODE_LIFETIME_SECONDS * 1_000),
  });
  ctx.setCookie(
    REDIRECT_COOKIE,
    Buffer.from(JSON.stringify({ identifier, state: transfer.state })).toString("base64url"),
    {
      ...ctx.context.authCookies.sessionToken.attributes,
      maxAge: REDIRECT_COOKIE_LIFETIME_SECONDS,
      httpOnly: false,
    },
  );
  return identifier;
};

export const electron = () =>
  ({
    id: "electron",
    endpoints: {
      electronToken: createAuthEndpoint(
        "/electron/token",
        { method: "POST", body: Schema.toStandardSchemaV1(TokenRequest) },
        async (ctx) => {
          const invalid = () => new APIError("NOT_FOUND", { message: "Invalid or expired token." });
          const { internalAdapter } = ctx.context;
          const stored = await internalAdapter.consumeVerificationValue(
            `electron:${ctx.body.token}`,
          );
          const code = Option.getOrNull(decodeCode(stored?.value));
          if (code === null) throw invalid();
          if (code.state !== ctx.body.state) {
            throw new APIError("BAD_REQUEST", { message: "state mismatch" });
          }
          if ((await generateCodeChallenge(ctx.body.code_verifier)) !== code.codeChallenge) {
            throw new APIError("BAD_REQUEST", { message: "Invalid code verifier" });
          }
          // Signing out of the browser before the app redeems the code cancels it.
          const sessions = await internalAdapter.listSessions(code.userId);
          const source = sessions.find(
            ({ token, expiresAt }) =>
              new Date(expiresAt).getTime() > Date.now() &&
              hashSessionToken(token) === code.sourceSessionTokenHash,
          );
          const user = await internalAdapter.findUserById(code.userId);
          if (!source || !user) throw invalid();
          const session = await internalAdapter.createSession(
            user.id,
            undefined,
            sameSignIn(source),
          );
          await setSessionCookie(ctx, { session, user });
          return ctx.json({
            token: session.token,
            user: parseUserOutput(ctx.context.options, user),
          });
        },
      ),
      electronTransferUser: createAuthEndpoint(
        "/electron/transfer-user",
        {
          method: "POST",
          query: Schema.toStandardSchemaV1(Transfer),
          body: Schema.toStandardSchemaV1(
            Schema.Struct({ callbackURL: Schema.optional(Schema.String) }),
          ),
          use: [sessionMiddleware],
          requireHeaders: true,
        },
        async (ctx) => {
          const identifier = await issueCode(ctx, ctx.query);
          const url = ctx.body.callbackURL || null;
          return ctx.json({
            url,
            redirect: url !== null,
            electron_authorization_code: identifier,
          });
        },
      ),
    },
    hooks: {
      after: [
        {
          matcher: ({ path }) => /^\/(sign-in|sign-up|mfa)\b/.test(path ?? ""),
          handler: createAuthMiddleware(async (ctx) => {
            // The cookie carries the request over a sign-in that takes more than one step.
            const cookie = ctx.context.createAuthCookie("transfer_token", {
              maxAge: CODE_LIFETIME_SECONDS,
            });
            const requested = decodeTransfer(ctx.query);
            if (!ctx.context.newSession) {
              if (Option.isSome(requested)) {
                await ctx.setSignedCookie(
                  cookie.name,
                  JSON.stringify(requested.value),
                  ctx.context.secret,
                  cookie.attributes,
                );
              }
              return;
            }
            const stored = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
            if (stored) ctx.setCookie(cookie.name, "", { ...cookie.attributes, maxAge: 0 });
            const transfer = Option.orElse(requested, () => decodeTransferJson(stored));
            if (Option.isNone(transfer)) return;
            return ctx.json({
              ...(ctx.context.returned as object | undefined),
              electron_authorization_code: await issueCode(ctx, transfer.value),
            });
          }),
        },
      ],
    },
  }) satisfies BetterAuthPlugin;
