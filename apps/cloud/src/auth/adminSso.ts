// oxlint-disable effecttsgo/global-date -- Better Auth callbacks run outside the Effect runtime.
/**
 * Single sign-on for the dashboard, which has a hostname, and so a session cookie, of its own. The
 * provider only sends browsers back to the public origin. The sign-in therefore runs there, and the
 * dashboard trades a one-time code, bound to its PKCE challenge, for a session on its own hostname.
 */
import type { BetterAuthPlugin, GenericEndpointContext } from "better-auth";
import {
  addOAuthServerContext,
  APIError,
  createAuthEndpoint,
  createAuthMiddleware,
  getOAuthState,
} from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { generateRandomString } from "better-auth/crypto";
import {
  generateCodeChallenge,
  generateIdTokenNonce,
  generateState,
  getOAuthCallbackPath,
} from "better-auth/oauth2";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as CloudConfig from "../config.ts";
import { sameSignIn } from "./orgAccessPolicy.ts";

export const ADMIN_SSO_START_PATH = "/admin-sso/start";
const CODE_LIFETIME_SECONDS = 60;

/** Where the sign-in goes on, and who may take it from there. */
export const Handoff = Schema.Struct({
  returnOrigin: Schema.String,
  codeChallenge: Schema.String.check(Schema.isPattern(/^[\w-]{43}$/)),
});
const StartRequest = Schema.Struct({ ...Handoff.fields, providerId: Schema.NonEmptyString });
const Code = Schema.Struct({
  ...Handoff.fields,
  userId: Schema.String,
  sessionId: Schema.String,
});
const ExchangeRequest = Schema.Struct({
  code: Schema.NonEmptyString,
  codeVerifier: Schema.NonEmptyString,
});

const decodeHandoff = Schema.decodeUnknownOption(Handoff);
const decodeCode = Schema.decodeUnknownOption(Schema.fromJsonString(Code));
const encodeCode = Schema.encodeSync(Schema.fromJsonString(Code));

/** Better Auth and ours both add an `error` to it. */
export const adminErrorUrl = (returnOrigin: string) => `${returnOrigin}/?sso_error=sign_in_failed`;

/** Throws the redirect that brings the dashboard a code for the session just opened. */
export const handOff = async (
  ctx: GenericEndpointContext,
  handoff: typeof Handoff.Type,
  signedIn: { readonly user: { readonly id: string }; readonly session: { readonly id: string } },
): Promise<never> => {
  const code = generateRandomString(32, "a-z", "A-Z", "0-9");
  await ctx.context.internalAdapter.createVerificationValue({
    identifier: `admin-sso:${code}`,
    value: encodeCode({
      ...handoff,
      userId: signedIn.user.id,
      sessionId: signedIn.session.id,
    }),
    expiresAt: new Date(Date.now() + CODE_LIFETIME_SECONDS * 1_000),
  });
  throw ctx.redirect(`${handoff.returnOrigin}/?sso_code=${code}`);
};

export const adminSso = ({ webOrigins }: Pick<CloudConfig.CloudConfig["Service"], "webOrigins">) =>
  ({
    id: "cabricode-admin-sso",
    endpoints: {
      /** The browser navigates here, on the public origin, where the provider will return it. */
      adminSsoStart: createAuthEndpoint(
        ADMIN_SSO_START_PATH,
        { method: "GET", query: Schema.toStandardSchemaV1(StartRequest) },
        async (ctx) => {
          const { returnOrigin, codeChallenge, providerId } = ctx.query;
          if (!webOrigins.includes(returnOrigin)) {
            throw new APIError("FORBIDDEN", {
              code: "UNTRUSTED_ORIGIN",
              message: "This address may not receive a sign-in.",
            });
          }
          const errorCallbackURL = adminErrorUrl(returnOrigin);
          // `sso` put it there, if it is enabled and usable.
          const provider = ctx.context.socialProviders.find(({ id }) => id === providerId);
          if (!provider) throw ctx.redirect(`${errorCallbackURL}&error=oauth_provider_not_found`);
          await addOAuthServerContext({ adminSso: { returnOrigin, codeChallenge } });
          const idTokenNonce = generateIdTokenNonce(provider);
          const { state, codeVerifier } = await generateState(
            // `callbackURL` is only where a sign-in without the handoff below would end.
            { ...ctx, body: { callbackURL: returnOrigin, errorCallbackURL } },
            { idTokenNonce },
          );
          const url = await provider.createAuthorizationURL({
            state,
            codeVerifier,
            idTokenNonce,
            redirectURI: `${ctx.context.baseURL}${getOAuthCallbackPath(provider)}`,
          });
          throw ctx.redirect(url.toString());
        },
      ),
      /** The dashboard calls this on its own origin, which is where the cookie then belongs. */
      adminSsoExchange: createAuthEndpoint(
        "/admin-sso/exchange",
        { method: "POST", body: Schema.toStandardSchemaV1(ExchangeRequest) },
        async (ctx) => {
          const invalid = () =>
            new APIError("UNAUTHORIZED", {
              code: "INVALID_SSO_CODE",
              message: "This sign-in is no longer valid. Start it again.",
            });
          const { internalAdapter } = ctx.context;
          const stored = await internalAdapter.consumeVerificationValue(
            `admin-sso:${ctx.body.code}`,
          );
          const code = Option.getOrNull(decodeCode(stored?.value));
          if (
            code === null ||
            code.returnOrigin !== ctx.headers?.get("origin") ||
            (await generateCodeChallenge(ctx.body.codeVerifier)) !== code.codeChallenge
          ) {
            throw invalid();
          }
          // Whatever ended the session that the provider's sign-in opened cancels the code too.
          const sessions = await internalAdapter.listSessions(code.userId);
          const source = sessions.find(
            ({ id, expiresAt }) => id === code.sessionId && expiresAt.getTime() > Date.now(),
          );
          const user = await internalAdapter.findUserById(code.userId);
          if (!source || !user) throw invalid();
          // Refuses someone who is banned.
          const session = await internalAdapter.createSession(
            user.id,
            undefined,
            sameSignIn(source),
          );
          await setSessionCookie(ctx, { session, user });
          return ctx.json({ success: true });
        },
      ),
    },
    hooks: {
      after: [
        {
          matcher: ({ path }) => path === "/callback/:id",
          handler: createAuthMiddleware(async (ctx) => {
            const { newSession } = ctx.context;
            // Not from the browser: only `adminSsoStart` puts it into a state.
            const handoff = decodeHandoff((await getOAuthState())?.serverContext?.adminSso);
            // A refused sign-in is already on its way to `errorCallbackURL`.
            if (!newSession || Option.isNone(handoff)) return;
            await handOff(ctx, handoff.value, newSession);
          }),
        },
      ],
    },
  }) satisfies BetterAuthPlugin;
