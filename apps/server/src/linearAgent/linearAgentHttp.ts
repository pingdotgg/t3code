/** The two plain routes the Linear agent needs: the OAuth install callback and the URL self-test. */
import { LINEAR_AGENT_OAUTH_CALLBACK_PATH, LINEAR_AGENT_PING_PATH } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as LinearAgentOAuth from "./LinearAgentOAuth.ts";
import * as LinearAgentService from "./LinearAgentService.ts";

const PAGE_HEADERS = {
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  "x-frame-options": "DENY",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};
const DEFAULT_RETURN = "/?linearAgent=installed";

const escapeHtml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const errorPage = (status: number, message: string) =>
  HttpServerResponse.text(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Linear install failed</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font:16px system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;color:#222}</style></head>
<body><h1>The install did not finish</h1><p>${escapeHtml(message)}</p>
<p>Close this page and start the install again from J4 Code.</p></body></html>`,
    { status, contentType: "text/html; charset=utf-8", headers: PAGE_HEADERS },
  );

const callbackRoute = Layer.unwrap(
  Effect.gen(function* () {
    const service = yield* LinearAgentService.LinearAgentService;
    const oauth = yield* LinearAgentOAuth.LinearAgentOAuth;
    return HttpRouter.add(
      "GET",
      LINEAR_AGENT_OAUTH_CALLBACK_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const params = new URL(request.url, "http://localhost").searchParams;
        const block = yield* service.blocked;
        if (block !== null) return errorPage(403, LinearAgentService.blockedMessage(block));
        const code = params.get("code");
        const state = params.get("state");
        if (params.get("error") !== null) {
          return errorPage(400, "Linear did not approve the install.");
        }
        if (code === null || state === null)
          return errorPage(400, "The install link is incomplete.");
        const completed = yield* oauth.completeInstall({ code, state }).pipe(Effect.result);
        if (completed._tag === "Failure") {
          const error = completed.failure;
          return errorPage(error.code === "invalid-input" ? 400 : 502, error.message);
        }
        yield* service.notifyChanged;
        return HttpServerResponse.redirect(completed.success.returnTo ?? DEFAULT_RETURN, {
          status: 302,
          headers: { "cache-control": "no-store" },
        });
      }),
    );
  }),
);

/** Answers with this process's HMAC of the nonce, so a self-test can tell this server apart. */
const pingRoute = Layer.unwrap(
  Effect.gen(function* () {
    const service = yield* LinearAgentService.LinearAgentService;
    return HttpRouter.add(
      "GET",
      LINEAR_AGENT_PING_PATH,
      Effect.gen(function* () {
        if ((yield* service.blocked) !== null) return HttpServerResponse.empty({ status: 404 });
        const request = yield* HttpServerRequest.HttpServerRequest;
        const nonce = new URL(request.url, "http://localhost").searchParams.get("nonce") ?? "";
        if (nonce === "" || nonce.length > 128) {
          return HttpServerResponse.jsonUnsafe({ error: "invalid_request" }, { status: 400 });
        }
        return HttpServerResponse.jsonUnsafe(
          { proof: LinearAgentService.pingProof(nonce) },
          { headers: { "cache-control": "no-store" } },
        );
      }),
    );
  }),
);

export const layer = Layer.mergeAll(callbackRoute, pingRoute);
