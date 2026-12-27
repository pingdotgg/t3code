import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import {
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  WORKSPACE_FILE_UPLOAD_ROUTE_PREFIX,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  ATTACHMENT_UPLOAD_ROUTE_PREFIX,
  storeAttachmentUpload,
  validateAttachmentUploadToken,
} from "./assets/AttachmentUpload.ts";
import { isDirectRouteRequest } from "./auth/utils.ts";
import { allowLongUpload } from "./httpResponseErrorGuard.ts";
import { requestUrl } from "./requestUrl.ts";
import * as WorkspaceFileSystem from "./workspace/WorkspaceFileSystem.ts";

// Signed URLs carry their bearer token in the path; spans and request logs record it as REDACTED.
const SIGNED_URL_ROUTE_OPTIONS = { redactedParams: ["*"] };

const validateContentLength = (
  contentLengthHeader: string | undefined,
  expectedBytes: number,
): boolean =>
  contentLengthHeader === undefined ||
  (Number.isInteger(Number(contentLengthHeader)) && Number(contentLengthHeader) === expectedBytes);

function makeSignedUploadRoute<
  Claims extends { readonly sizeBytes: number },
  RValidate,
  RStore,
>(input: {
  readonly routePrefix: `/${string}`;
  readonly validateToken: (token: string) => Effect.Effect<Claims | null, never, RValidate>;
  readonly store: (
    claims: Claims,
    body: HttpServerRequest.HttpServerRequest["stream"],
  ) => Effect.Effect<
    | { readonly ok: true }
    | { readonly ok: false; readonly status: number; readonly detail: string },
    never,
    RStore
  >;
}) {
  return HttpRouter.add(
    "POST",
    `${input.routePrefix}/*`,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const url = requestUrl(request);
      if (Option.isNone(url)) return HttpServerResponse.text("Bad Request", { status: 400 });

      const token = url.value.pathname.slice(`${input.routePrefix}/`.length);
      if (!token) return HttpServerResponse.text("Not Found", { status: 404 });
      const claims = yield* input.validateToken(token);
      if (!claims) return HttpServerResponse.text("Not Found", { status: 404 });

      const large = claims.sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES;
      if (large && !isDirectRouteRequest(request)) {
        return HttpServerResponse.text("This connection accepts files up to 50 MB.", {
          status: 413,
        });
      }
      if (!validateContentLength(request.headers["content-length"], claims.sizeBytes)) {
        return HttpServerResponse.text("Content-Length must match the upload size.", {
          status: 400,
        });
      }

      const scope = yield* Effect.scope;
      const stored = yield* input.store(
        claims,
        Stream.fromPull(
          Effect.suspend(() => {
            if (large) allowLongUpload(NodeHttpServerRequest.toIncomingMessage(request));
            return Stream.toPull(request.stream);
          }).pipe(Effect.provideService(Scope.Scope, scope)),
        ),
      );
      return stored.ok
        ? HttpServerResponse.empty({ status: 204 })
        : HttpServerResponse.text(stored.detail, { status: stored.status });
    }),
    SIGNED_URL_ROUTE_OPTIONS,
  );
}

const layerAttachmentUploadRoute = makeSignedUploadRoute({
  routePrefix: ATTACHMENT_UPLOAD_ROUTE_PREFIX,
  validateToken: validateAttachmentUploadToken,
  store: storeAttachmentUpload,
});

export const layerWorkspaceUploadRoute = makeSignedUploadRoute({
  routePrefix: WORKSPACE_FILE_UPLOAD_ROUTE_PREFIX,
  validateToken: (token) =>
    Effect.flatMap(WorkspaceFileSystem.WorkspaceFileSystem, (fs) => fs.validateUploadToken(token)),
  store: (claims, body) =>
    Effect.flatMap(WorkspaceFileSystem.WorkspaceFileSystem, (fs) => fs.storeUpload(claims, body)),
});

export const layerUploadRoutes = Layer.merge(layerAttachmentUploadRoute, layerWorkspaceUploadRoute);
