import {
  CABRICODE_MFA_COMPLETE_PATH,
  CabriCodeSignInApi,
} from "@t3tools/contracts/cabricodeSignIn";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";

import * as AdminAuth from "../admin/AdminAuth.ts";
import * as AuthService from "../auth/AuthService.ts";
import * as MfaService from "../auth/MfaService.ts";
import * as SamlService from "../auth/SamlService.ts";
import { forwardAcsRequest, SAML_MAX_BODY_BYTES } from "../auth/samlSso.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import { asAdmin } from "./adminApi.ts";
import { answerRateLimit, asAccount, layerSessionAuth } from "./cloudApi.ts";

/** Lets Better Auth answer, which is what opens sessions and sets their cookies. */
const makeForward = Effect.gen(function* () {
  const auth = yield* AuthService.AuthService;
  const { publicOrigin } = yield* CloudConfig.CloudConfig;
  return (
    path: string,
    toRequest = ({ method, headers, signal }: Request, url: URL, body: ArrayBuffer | null) =>
      new Request(url, { method, headers, signal, body }),
  ) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      // Read here, because a body that is streamed to a web handler has no limit.
      const body = request.method === "POST" ? yield* request.arrayBuffer : null;
      return yield* HttpEffect.fromWebHandler((original) => {
        const url = new URL(`${publicOrigin}/api/auth${path}${new URL(original.url).search}`);
        return auth.handler(toRequest(original, url, body));
      });
      // It holds its own answer, such as 413, and no endpoint declares it.
    }).pipe(Effect.orDie);
});

const layerMfaAccount = HttpApiBuilder.group(
  CabriCodeSignInApi,
  "mfaAccount",
  Effect.fnUntraced(function* (handlers) {
    const mfa = yield* MfaService.MfaService;
    return handlers
      .handle("status", () => asAccount(mfa.status))
      .handle("setup", ({ payload }) =>
        asAccount((caller) => mfa.setup(caller, payload)).pipe(answerRateLimit),
      )
      .handle("verify", ({ payload }) =>
        asAccount((caller) => mfa.verify(caller, payload)).pipe(answerRateLimit),
      )
      .handle("disable", ({ payload }) =>
        asAccount((caller) => mfa.disable(caller, payload)).pipe(answerRateLimit),
      )
      .handle("regenerateBackupCodes", ({ payload }) =>
        asAccount((caller) => mfa.regenerateBackupCodes(caller, payload)).pipe(answerRateLimit),
      );
  }),
);

const layerMfaSignIn = HttpApiBuilder.group(
  CabriCodeSignInApi,
  "mfaSignIn",
  Effect.fnUntraced(function* (handlers) {
    const forward = yield* makeForward;
    return handlers.handleRaw("complete", () => forward("/mfa/complete"));
  }),
);

const layerMfaAdmin = HttpApiBuilder.group(
  CabriCodeSignInApi,
  "mfaAdmin",
  Effect.fnUntraced(function* (handlers) {
    const mfa = yield* MfaService.MfaService;
    return handlers.handle("reset", ({ params }) =>
      asAdmin((caller) => mfa.reset(caller, params.userId)),
    );
  }),
);

const layerSamlAdmin = HttpApiBuilder.group(
  CabriCodeSignInApi,
  "samlAdmin",
  Effect.fnUntraced(function* (handlers) {
    const saml = yield* SamlService.SamlService;
    return handlers
      .handle("list", () =>
        asAdmin((caller) => saml.list(caller).pipe(Effect.map((providers) => ({ providers })))),
      )
      .handle("create", ({ payload }) => asAdmin((caller) => saml.create(caller, payload)))
      .handle("update", ({ params, payload }) =>
        asAdmin((caller) => saml.update(caller, params.providerId, payload)),
      )
      .handle("delete", ({ params }) =>
        asAdmin((caller) => saml.delete(caller, params.providerId)),
      );
  }),
);

const layerSamlPublic = HttpApiBuilder.group(
  CabriCodeSignInApi,
  "samlPublic",
  Effect.fnUntraced(function* (handlers) {
    const saml = yield* SamlService.SamlService;
    const forward = yield* makeForward;
    const path = (providerId: string, step: "login" | "acs") =>
      `/saml/${encodeURIComponent(providerId)}/${step}`;
    return handlers
      .handle("metadata", ({ params }) =>
        saml.metadata(params.providerId).pipe(CloudDb.dieOnDatabaseError),
      )
      .handleRaw("login", ({ params }) => forward(path(params.providerId, "login")))
      .handleRaw("acs", ({ params }) =>
        forward(path(params.providerId, "acs"), (request, url, body) =>
          forwardAcsRequest(request, url, body!),
        ).pipe(
          Effect.provideService(
            HttpIncomingMessage.MaxBodySize,
            ByteSize.bytes(SAML_MAX_BODY_BYTES),
          ),
        ),
      );
  }),
);

/** The one path outside `/api/auth` that takes and sets the session cookie from a page. */
export const isCookieRoute = (url: string) => url.split("?")[0] === CABRICODE_MFA_COMPLETE_PATH;

export const layer = HttpApiBuilder.layer(CabriCodeSignInApi).pipe(
  Layer.provide([layerMfaAccount, layerMfaSignIn, layerMfaAdmin, layerSamlAdmin, layerSamlPublic]),
  Layer.provide([layerSessionAuth, AdminAuth.layer]),
);
