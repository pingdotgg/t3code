/** The one plain route the Jira agent needs: the public-URL self-test. */
import { JIRA_AGENT_PING_PATH } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as JiraAgentService from "./JiraAgentService.ts";

/** Answers with this process's HMAC of the nonce, so a self-test can tell this server apart. */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const service = yield* JiraAgentService.JiraAgentService;
    return HttpRouter.add(
      "GET",
      JIRA_AGENT_PING_PATH,
      Effect.gen(function* () {
        if ((yield* service.blocked) !== null) return HttpServerResponse.empty({ status: 404 });
        const request = yield* HttpServerRequest.HttpServerRequest;
        const nonce = new URL(request.url, "http://localhost").searchParams.get("nonce") ?? "";
        if (nonce === "" || nonce.length > 128) {
          return HttpServerResponse.jsonUnsafe({ error: "invalid_request" }, { status: 400 });
        }
        return HttpServerResponse.jsonUnsafe(
          { proof: JiraAgentService.pingProof(nonce) },
          { headers: { "cache-control": "no-store" } },
        );
      }),
    );
  }),
);
