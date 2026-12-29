import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import {
  StudioError,
  type StudioCreateSaveUrlInput,
  type StudioCreateSaveUrlResult,
} from "@t3tools/contracts/studio";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as AssetSigner from "../assets/AssetSigner.ts";
import { base64UrlDecodeUtf8, base64UrlEncode, isDirectRouteRequest } from "../auth/utils.ts";
import { allowLongUpload } from "../httpResponseErrorGuard.ts";
import { requestUrl } from "../requestUrl.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";

export const STUDIO_SAVE_ROUTE_PREFIX = "/api/studio/save";
const SAVE_URL_TTL_MS = 5 * 60_000;
/** A Studio document is held in memory once on its way to disk. */
export const STUDIO_SAVE_MAX_BYTES = 512 * 1024 * 1024;

const SaveClaims = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("studio-save"),
  cwd: Schema.String,
  relativePath: Schema.String,
  sizeBytes: Schema.Number,
  keepExisting: Schema.optional(Schema.Boolean),
  expiresAt: Schema.Number,
});
const saveClaimsJson = Schema.fromJsonString(SaveClaims);
const decodeClaimsJson = Schema.decodeUnknownOption(saveClaimsJson);
const encodeClaims = Schema.encodeSync(saveClaimsJson);

function decodeClaims(payload: string) {
  try {
    return Option.getOrUndefined(decodeClaimsJson(base64UrlDecodeUtf8(payload)));
  } catch {
    return undefined;
  }
}

/**
 * A Studio app's Save arrives as bytes in the browser. The client trades a write it is allowed
 * (filesystem write scope, checked on the RPC) for a short-lived URL bound to one path and size,
 * then posts the bytes there, so a large document never rides the WebSocket.
 */
export const issueStudioSaveUrl = Effect.fn("StudioSave.issueUrl")(function* (
  input: StudioCreateSaveUrlInput,
) {
  if (input.sizeBytes > STUDIO_SAVE_MAX_BYTES)
    return yield* new StudioError({ message: "Studio saves files up to 512 MB." });
  const expiresAt = (yield* Clock.currentTimeMillis) + SAVE_URL_TTL_MS;
  const payload = base64UrlEncode(
    encodeClaims({
      version: 1,
      kind: "studio-save",
      cwd: input.cwd,
      relativePath: input.relativePath,
      sizeBytes: input.sizeBytes,
      ...(input.keepExisting === true ? { keepExisting: true } : {}),
      expiresAt,
    }),
  );
  const signer = yield* AssetSigner.AssetSigner;
  const signature = yield* signer.sign(payload).pipe(
    Effect.tapError((cause) => Effect.logError("Could not sign a Studio save URL.", { cause })),
    Effect.mapError(() => new StudioError({ message: "Could not sign the save." })),
  );
  return {
    relativeUrl: `${STUDIO_SAVE_ROUTE_PREFIX}/${payload}.${signature}`,
    expiresAt,
  } satisfies StudioCreateSaveUrlResult;
});

const validateToken = Effect.fn("StudioSave.validateToken")(function* (token: string) {
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra !== undefined) return undefined;
  const signer = yield* AssetSigner.AssetSigner;
  if (!(yield* signer.verify(payload, signature).pipe(Effect.orElseSucceed(() => false))))
    return undefined;
  const claims = decodeClaims(payload);
  if (!claims || claims.expiresAt < (yield* Clock.currentTimeMillis)) return undefined;
  return claims;
});

const text = (body: string, status: number) => HttpServerResponse.text(body, { status });

export const layerStudioSaveRoute = HttpRouter.add(
  "POST",
  `${STUDIO_SAVE_ROUTE_PREFIX}/*`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    if (Option.isNone(url)) return text("Bad Request", 400);
    const claims = yield* validateToken(
      url.value.pathname.slice(`${STUDIO_SAVE_ROUTE_PREFIX}/`.length),
    );
    if (!claims) return text("Not Found", 404);
    const large = claims.sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES;
    // A relay or tunnel has its own body limit, and the bytes travel on this request.
    if (large && !isDirectRouteRequest(request))
      return text("This connection saves files up to 50 MB.", 413);
    if (large) allowLongUpload(NodeHttpServerRequest.toIncomingMessage(request));
    const body = yield* request.arrayBuffer.pipe(Effect.option);
    if (Option.isNone(body) || body.value.byteLength !== claims.sizeBytes)
      return text("The body must be exactly the size the save was issued for.", 400);
    const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
    const written = yield* files
      .writeBinaryFile({
        cwd: claims.cwd,
        relativePath: claims.relativePath,
        bytes: new Uint8Array(body.value),
        keepExisting: claims.keepExisting === true,
      })
      .pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("A Studio save could not be written.", {
            cwd: claims.cwd,
            relativePath: claims.relativePath,
            sizeBytes: claims.sizeBytes,
            cause,
          }),
        ),
        Effect.option,
      );
    if (Option.isNone(written))
      return text("The file could not be written in this workspace.", 403);
    return claims.keepExisting === true
      ? HttpServerResponse.jsonUnsafe({ relativePath: written.value.relativePath })
      : HttpServerResponse.empty({ status: 204 });
  }),
  // The token is the credential; keep it out of request logs.
  { redactedParams: ["*"] },
);
