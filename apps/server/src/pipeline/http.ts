import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
} from "@t3tools/contracts/auth";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { PipelineKnowledgeInvalid } from "@t3tools/contracts/pipelineKnowledge";
import { parseReferenceUri } from "@t3tools/shared/pipelineReferences";
import * as Effect from "effect/Effect";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  requireEnvironmentScope,
} from "../auth/http.ts";
import { confirmFormal } from "./crystal/confirm.ts";
import * as Crystals from "./crystal/service.ts";
import * as Links from "./references/links.ts";
import * as Registry from "./references/registry.ts";
import * as Scratch from "./references/scratch.ts";

const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(HttpServerResponse.setHeader(response, "cache-control", "no-store")),
);

const scope = Effect.fn("pipelineKnowledge.authorize")(function* (
  endpoint: string,
  permission: typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope,
  threadId?: string,
) {
  yield* annotateEnvironmentRequest(endpoint);
  const principal = yield* requireEnvironmentScope(permission);
  yield* noStore;
  return {
    canReadBws: principal.scopes.has(AuthProvidersManageScope),
    canReadFiles: principal.scopes.has(AuthFilesystemReadScope),
    ...(threadId === undefined ? {} : { threadId }),
  };
});

const onSqlFailure = (error: SqlError.SqlError) => failEnvironmentInternal("internal_error", error);

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "pipelineKnowledge",
  Effect.fnUntraced(function* (handlers) {
    const registry = yield* Registry.ReferenceRegistry;
    const links = yield* Links.ReferenceLinks;
    const crystals = yield* Crystals.CrystalService;
    const scratch = yield* Scratch.ScratchReferences;
    const sql = yield* SqlClient.SqlClient;
    return handlers
      .handle("search", ({ endpoint, query }) =>
        scope(endpoint.identifier, AuthOrchestrationReadScope, query.threadId).pipe(
          Effect.flatMap((auth) => registry.search(query, auth)),
          Effect.catchTags({ SqlError: onSqlFailure }),
        ),
      )
      .handle("resolve", ({ endpoint, query }) =>
        scope(endpoint.identifier, AuthOrchestrationReadScope, query.threadId).pipe(
          Effect.flatMap((auth) => registry.resolve(query.uri, query.full === "true", auth)),
          Effect.catchTags({ SqlError: onSqlFailure }),
        ),
      )
      .handle("graph", ({ endpoint, query }) =>
        scope(endpoint.identifier, AuthOrchestrationReadScope, query.threadId).pipe(
          Effect.flatMap((auth) => registry.graph(query.uri, query.depth === "2" ? 2 : 1, auth)),
          Effect.catchTags({ SqlError: onSqlFailure }),
        ),
      )
      .handle("backlinks", ({ endpoint, query }) =>
        scope(endpoint.identifier, AuthOrchestrationReadScope).pipe(
          Effect.andThen(registry.backlinks(query.uri)),
          Effect.catchTags({ SqlError: onSqlFailure }),
        ),
      )
      .handle(
        "outlinks",
        Effect.fnUntraced(function* ({ endpoint, query }) {
          yield* scope(endpoint.identifier, AuthOrchestrationReadScope);
          const ref = parseReferenceUri(query.uri);
          if (!ref) return yield* new PipelineKnowledgeInvalid({ code: "invalid_uri" });
          return yield* links.outlinks(ref.uri).pipe(Effect.catchTags({ SqlError: onSqlFailure }));
        }),
      )
      .handle("addLink", ({ endpoint, payload }) =>
        scope(endpoint.identifier, AuthOrchestrationOperateScope).pipe(
          Effect.andThen(links.addManual(payload)),
          Effect.catchTags({ SqlError: onSqlFailure }),
        ),
      )
      .handle("removeLink", ({ endpoint, query }) =>
        scope(endpoint.identifier, AuthOrchestrationOperateScope).pipe(
          Effect.andThen(links.removeManual(query)),
          Effect.catchTags({ SqlError: onSqlFailure }),
        ),
      )
      .handle("editSnippet", ({ endpoint, payload }) =>
        scope(endpoint.identifier, AuthOrchestrationOperateScope).pipe(
          Effect.andThen(scratch.editSnippet(payload)),
          Effect.catchTags({ SqlError: onSqlFailure }),
        ),
      )
      .handle("overview", ({ endpoint }) =>
        scope(endpoint.identifier, AuthOrchestrationReadScope).pipe(
          Effect.andThen(crystals.overview()),
          Effect.catchTags({ SqlError: onSqlFailure }),
        ),
      )
      .handle("config", ({ endpoint }) =>
        scope(endpoint.identifier, AuthOrchestrationReadScope).pipe(
          Effect.andThen(crystals.config()),
          Effect.catchTags({ SqlError: onSqlFailure }),
        ),
      )
      .handle("setConfig", ({ endpoint, payload }) =>
        scope(endpoint.identifier, AuthOrchestrationOperateScope).pipe(
          Effect.andThen(crystals.setConfig(payload)),
          Effect.catchTags({ SqlError: onSqlFailure }),
        ),
      )
      .handle("crystal", ({ endpoint, params }) =>
        scope(endpoint.identifier, AuthOrchestrationReadScope).pipe(
          Effect.andThen(crystals.detail(params.id)),
          Effect.catchTags({ SqlError: onSqlFailure }),
        ),
      )
      .handle("crystalAction", ({ endpoint, payload }) =>
        scope(endpoint.identifier, AuthOrchestrationOperateScope).pipe(
          Effect.andThen(crystals.act(payload)),
          Effect.catchTags({ SqlError: onSqlFailure }),
        ),
      )
      .handle("confirm", ({ endpoint, params, payload }) =>
        scope(endpoint.identifier, AuthOrchestrationOperateScope).pipe(
          Effect.andThen(
            confirmFormal(params.id, payload).pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
              Effect.provideService(Links.ReferenceLinks, links),
            ),
          ),
          Effect.catchTags({ SqlError: onSqlFailure }),
        ),
      )
      .handle("scratch", ({ endpoint, query }) =>
        scope(endpoint.identifier, AuthOrchestrationReadScope).pipe(
          Effect.andThen(scratch.list(query.threadId)),
          Effect.catchTags({ SqlError: onSqlFailure }),
        ),
      )
      .handle("capture", ({ endpoint, payload }) =>
        scope(endpoint.identifier, AuthOrchestrationOperateScope).pipe(
          Effect.andThen(scratch.capture(payload)),
          Effect.catchTags({ SqlError: onSqlFailure }),
        ),
      )
      .handle("promote", ({ endpoint, params, payload }) =>
        scope(endpoint.identifier, AuthOrchestrationOperateScope).pipe(
          Effect.andThen(scratch.promote(params.id, payload)),
          Effect.catchTags({ SqlError: onSqlFailure }),
        ),
      )
      .handle("removeScratch", ({ endpoint, params }) =>
        scope(endpoint.identifier, AuthOrchestrationOperateScope).pipe(
          Effect.andThen(scratch.remove(params.id)),
          Effect.catchTags({ SqlError: onSqlFailure }),
        ),
      );
  }),
);
