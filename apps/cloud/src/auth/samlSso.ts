// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Better Auth endpoints run outside the Effect runtime.
/** Signs people in through the SAML 2.0 providers stored in the database. */
import * as NodeCrypto from "node:crypto";

import type { BetterAuthPlugin, GenericEndpointContext } from "better-auth";
import { APIError, createAuthEndpoint, isAPIError } from "better-auth/api";
import { parseCookies, setSessionCookie } from "better-auth/cookies";
import { handleOAuthUserInfo } from "better-auth/oauth2";
import { and, eq, gt, inArray, lte, sql } from "drizzle-orm";
import { cabricodeSamlAddresses } from "@t3tools/contracts/cabricodeSignIn";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as CloudConfig from "../config.ts";
import { type CloudDatabase, utcNow } from "../db.ts";
import { verification } from "../persistence/auth-schema.ts";
import { samlAssertions, samlProviders } from "../persistence/schema.ts";
import { adminErrorUrl, handOff, Handoff } from "./adminSso.ts";
import {
  buildLoginUrl,
  createRequestId,
  isRequestId,
  readSamlResponse,
  SamlError,
} from "./saml.ts";
import { GROUPS, samlAccountProvider } from "./sso.ts";

const REQUEST_LIFETIME_SECONDS = 5 * 60;
export const SAML_MAX_BODY_BYTES = 256 * 1024;

/** Sign-ins that a browser began and did not finish each leave a cookie, for five minutes. */
const MAX_PENDING_PER_BROWSER = 10;

const Pending = Schema.Struct({
  providerId: Schema.String,
  returnTo: Schema.String,
  errorReturnTo: Schema.String,
  admin: Schema.NullOr(Handoff),
});
const PendingJson = Schema.fromJsonString(Pending);
const decodePending = Schema.decodeUnknownOption(PendingJson);
const encodePending = Schema.encodeSync(PendingJson);
const isSamlError = Schema.is(SamlError);

const LoginQuery = Schema.Struct({
  returnTo: Schema.optional(Schema.String),
  errorReturnTo: Schema.optional(Schema.String),
  adminReturnOrigin: Schema.optional(Schema.String),
  codeChallenge: Schema.optional(Schema.String),
});
const decodeHandoff = Schema.decodeUnknownOption(Handoff);

const COOKIES_HEADER = "x-cabricode-saml-cookies";
/**
 * A response as Better Auth takes it. The identity provider's page posts it, so its origin is never
 * one of ours, which Better Auth refuses together with a cookie. What stands in for that check is
 * the cookie that `login` left in this very browser.
 */
export const forwardAcsRequest = (request: Request, url: URL, body: ArrayBuffer) => {
  const headers = new Headers(request.headers);
  headers.set(COOKIES_HEADER, headers.get("cookie") ?? "");
  for (const name of ["cookie", "origin", "referer"]) headers.delete(name);
  return new Request(url, { method: "POST", headers, body, signal: request.signal });
};

const withError = (url: string, code: string) => {
  const target = new URL(url);
  target.searchParams.set("error", code);
  return target.toString();
};

export const pruneSamlAssertions = async (db: CloudDatabase): Promise<void> => {
  await db.delete(samlAssertions).where(lte(samlAssertions.expiresAt, sql`now()`));
};

export const samlSso = (
  db: CloudDatabase,
  {
    publicOrigin,
    webOrigins,
  }: Pick<CloudConfig.CloudConfig["Service"], "publicOrigin" | "webOrigins">,
) => {
  const webApp = webOrigins[0] ?? publicOrigin;
  const isSecure = publicOrigin.startsWith("https://");
  const cookiePrefix = `${isSecure ? "__Host-" : ""}cabricode.saml.`;
  const cookieOf = (requestId: string) => cookiePrefix + requestId;
  const cookieAttributes = {
    path: "/",
    httpOnly: true,
    maxAge: REQUEST_LIFETIME_SECONDS,
    // The response is a cross-site POST. Without HTTPS browsers refuse `none`, and send a new
    // cookie along anyway.
    ...(isSecure && { secure: true, sameSite: "none" as const }),
  };

  const findProvider = async (providerId: string) => {
    const [row] = await db
      .select()
      .from(samlProviders)
      .where(and(eq(samlProviders.providerId, providerId), eq(samlProviders.enabled, true)));
    return row;
  };
  const untrusted = () =>
    new APIError("FORBIDDEN", {
      code: "UNTRUSTED_ORIGIN",
      message: "This address may not receive a sign-in.",
    });
  const pageOf = (given: string | undefined, fallback: string) => {
    const url = given ?? fallback;
    const target = URL.canParse(url, webApp) ? new URL(url, webApp) : undefined;
    if (!target || ![publicOrigin, ...webOrigins].includes(target.origin)) throw untrusted();
    return target.toString();
  };

  /** Finds or creates the account and opens its session. Returns why not, for the page to show. */
  const openSession = async (
    ctx: GenericEndpointContext,
    accountProvider: string,
    identity: ReturnType<typeof readSamlResponse>,
  ) => {
    const { email, name, groups } = identity;
    try {
      // `checkSsoUser` decides about it, as about every other provider.
      const { data, error } = await handleOAuthUserInfo(ctx, {
        userInfo: { id: identity.nameId, email, name, emailVerified: true },
        account: {
          providerId: accountProvider,
          accountId: identity.isTransient ? email : identity.nameId,
        },
        source: {
          method: "oauth",
          oauth: { providerId: accountProvider, profile: { [GROUPS]: groups } },
        },
      });
      return data ?? { refused: (error ?? "sign_in_failed").replaceAll(" ", "_") };
    } catch (error) {
      const code: unknown = isAPIError(error) ? error.body?.code : undefined;
      if (typeof code === "string") return { refused: code };
      throw error;
    }
  };

  return {
    id: "cabricode-saml",
    endpoints: {
      /** Served as `/v1/auth/saml/:providerId/login`. */
      samlLogin: createAuthEndpoint(
        "/saml/:providerId/login",
        { method: "GET", query: Schema.toStandardSchemaV1(LoginQuery) },
        async (ctx) => {
          const { query } = ctx;
          const { providerId } = ctx.params;
          let admin: typeof Handoff.Type | null = null;
          if (query.adminReturnOrigin !== undefined || query.codeChallenge !== undefined) {
            const { adminReturnOrigin: returnOrigin, codeChallenge } = query;
            admin = Option.getOrNull(decodeHandoff({ returnOrigin, codeChallenge }));
            if (!admin || !webOrigins.includes(admin.returnOrigin)) throw untrusted();
          }
          const pending = {
            providerId,
            returnTo: pageOf(query.returnTo, webApp),
            errorReturnTo: admin
              ? adminErrorUrl(admin.returnOrigin)
              : pageOf(query.errorReturnTo, `${webApp}/sign-in`),
            admin,
          };
          const provider = await findProvider(providerId);
          if (!provider) {
            throw ctx.redirect(withError(pending.errorReturnTo, "oauth_provider_not_found"));
          }
          const requestId = createRequestId();
          const issuedAt = new Date();
          await ctx.context.internalAdapter.createVerificationValue({
            identifier: `saml:${requestId}`,
            value: encodePending(pending),
            expiresAt: new Date(issuedAt.getTime() + REQUEST_LIFETIME_SECONDS * 1_000),
          });
          ctx.setCookie(cookieOf(requestId), "1", cookieAttributes);
          throw ctx.redirect(
            buildLoginUrl({
              requestId,
              issuedAt,
              ssoUrl: provider.ssoUrl,
              ...cabricodeSamlAddresses(publicOrigin, providerId),
            }),
          );
        },
      ),
      /** Served as `/v1/auth/saml/:providerId/acs`. */
      samlAcs: createAuthEndpoint(
        "/saml/:providerId/acs",
        {
          method: "POST",
          body: Schema.toStandardSchemaV1(
            Schema.Struct({
              SAMLResponse: Schema.NonEmptyString.check(Schema.isMaxLength(SAML_MAX_BODY_BYTES)),
            }),
          ),
          metadata: { allowedMediaTypes: ["application/x-www-form-urlencoded"] },
        },
        async (ctx) => {
          const refuse = (code: string, message: string) =>
            new APIError("UNAUTHORIZED", { code, message });
          const expired = () =>
            refuse(
              "SAML_REQUEST_EXPIRED",
              "This sign-in is no longer valid in this browser. Start it again.",
            );
          // Reading the response is work that only a browser with a sign-in under way may ask for.
          const cookies = parseCookies(ctx.headers?.get(COOKIES_HEADER) ?? "");
          const begun = [...cookies.keys()]
            .flatMap((name) =>
              name.startsWith(cookiePrefix) ? name.slice(cookiePrefix.length) : [],
            )
            .filter(isRequestId)
            .map((id) => `saml:${id}`);
          const [waiting] = await db
            .select({ id: verification.id })
            .from(verification)
            .where(
              and(
                // The latest ones, which browsers send last.
                inArray(verification.identifier, begun.slice(-MAX_PENDING_PER_BROWSER)),
                gt(verification.expiresAt, utcNow),
              ),
            )
            .limit(1);
          if (!waiting) throw expired();
          const { providerId } = ctx.params;
          const provider = await findProvider(providerId);
          if (!provider) {
            throw refuse("SAML_PROVIDER_NOT_FOUND", "This sign-in provider is not available.");
          }
          let identity: ReturnType<typeof readSamlResponse>;
          try {
            identity = readSamlResponse({
              samlResponse: ctx.body.SAMLResponse,
              certificatePem: provider.certificatePem,
              idpEntityId: provider.entityId,
              groupAttribute: provider.groupAttribute,
              now: Date.now(),
              ...cabricodeSamlAddresses(publicOrigin, providerId),
            });
          } catch (error) {
            if (!isSamlError(error)) throw error;
            ctx.context.logger.warn(`SAML provider "${providerId}": ${error.detail}`);
            throw refuse("INVALID_SAML_RESPONSE", error.detail);
          }
          const { requestId, assertionId, expiresAt } = identity;
          // Or a page could sign its visitors in to an account of its owner.
          const cookie = cookieOf(requestId);
          if (!cookies.has(cookie)) throw expired();
          ctx.setCookie(cookie, "", { ...cookieAttributes, maxAge: 0 });
          const stored = await ctx.context.internalAdapter.consumeVerificationValue(
            `saml:${requestId}`,
          );
          const pending = Option.getOrNull(decodePending(stored?.value));
          if (pending?.providerId !== providerId) throw expired();
          const used = await db
            .insert(samlAssertions)
            .values({
              assertionId: NodeCrypto.createHash("sha256")
                .update(`${providerId} ${assertionId}`)
                .digest("hex"),
              providerId,
              expiresAt,
            })
            .onConflictDoNothing()
            .returning({ assertionId: samlAssertions.assertionId });
          if (used.length === 0) {
            throw refuse("SAML_ASSERTION_REPLAYED", "This sign-in was used already.");
          }
          const opened = await openSession(ctx, samlAccountProvider(providerId), identity);
          if ("refused" in opened) {
            throw ctx.redirect(withError(pending.errorReturnTo, opened.refused));
          }
          await setSessionCookie(ctx, opened);
          if (pending.admin) await handOff(ctx, pending.admin, opened);
          throw ctx.redirect(pending.returnTo);
        },
      ),
    },
    rateLimit: [{ pathMatcher: (path) => path.startsWith("/saml/"), window: 60, max: 30 }],
  } satisfies BetterAuthPlugin;
};
