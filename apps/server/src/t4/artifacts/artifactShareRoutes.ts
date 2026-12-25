import { SharedArtifactRequest } from "@t3tools/contracts/sharedArtifact";
import {
  SHARED_ARTIFACT_FILE_ROUTE,
  SHARED_ARTIFACT_ROUTE,
} from "@t3tools/contracts/sharedArtifactPaths";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { downloadContentDisposition } from "../../http.ts";
import * as ArtifactShares from "./ArtifactShares.ts";

/** Anyone who can reach the public address can post here, and a link is under 100 characters. */
const MAX_BODY_BYTES = 1024;

const PRIVATE_HEADERS = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

const decodeRequest = Schema.decodeUnknownEffect(SharedArtifactRequest);

const refuse = (error: ArtifactShares.SharedArtifactClosedError) =>
  HttpServerResponse.json({ message: error.message }, { status: 403, headers: PRIVATE_HEADERS });

const routes = (shares: ArtifactShares.ArtifactShares["Service"]) => {
  const openShared = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const { credential } = yield* request.json.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_BODY_BYTES)),
      Effect.flatMap(decodeRequest),
      // No link at all gets the same answer as one that does not work.
      Effect.orElseSucceed(() => ({ credential: "" })),
    );
    return yield* shares.open(credential);
  });

  return Layer.mergeAll(
    HttpRouter.add(
      "POST",
      SHARED_ARTIFACT_ROUTE,
      openShared.pipe(
        Effect.flatMap(({ shared }) =>
          HttpServerResponse.json(shared, { headers: PRIVATE_HEADERS }),
        ),
        Effect.catchTags({ SharedArtifactClosedError: refuse }),
      ),
    ),
    // The bytes are always a sandboxed download, so no file an agent wrote runs as a page here.
    HttpRouter.add(
      "POST",
      SHARED_ARTIFACT_FILE_ROUTE,
      openShared.pipe(
        Effect.flatMap(({ shared, path }) =>
          HttpServerResponse.file(path, {
            headers: {
              ...PRIVATE_HEADERS,
              "content-security-policy": "default-src 'none'; sandbox",
              "content-type": "application/octet-stream",
              "content-disposition": downloadContentDisposition(shared.fileName),
            },
          }),
        ),
        Effect.catchTags({ SharedArtifactClosedError: refuse }),
        Effect.orElseSucceed(() =>
          HttpServerResponse.empty({ status: 500, headers: PRIVATE_HEADERS }),
        ),
      ),
    ),
  );
};

/** All a share link can reach. Neither route reads a session, and nothing else accepts a link. */
export const layer = Layer.unwrap(Effect.map(ArtifactShares.ArtifactShares, routes));
