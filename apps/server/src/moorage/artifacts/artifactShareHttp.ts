import { MOORAGE_ARTIFACT_SHARE_ROUTE } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { assetFileResponse } from "../../http.ts";
import { requestUrl } from "../../requestUrl.ts";
import { shownMimeType } from "./artifactAssets.ts";
import * as ArtifactShares from "./ArtifactShares.ts";

// Every request asks the share again, so a link that was switched off or ended stops at once.
const NOT_SHARED = HttpServerResponse.text("Nothing is shared at this address.", {
  status: 404,
  headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" },
});

const serve = Effect.fn("ArtifactShareHttp.serve")(
  function* (shares: Option.Option<ArtifactShares.ArtifactShares["Service"]>) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const token = Option.match(requestUrl(request), {
      onNone: () => "",
      onSome: (url) => url.pathname.slice(`${MOORAGE_ARTIFACT_SHARE_ROUTE}/`.length),
    });
    if (Option.isNone(shares) || token === "" || token.includes("/")) return NOT_SHARED;
    const file = yield* shares.value
      .open(token)
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not read a shared artifact", { cause }).pipe(Effect.as(null)),
        ),
      );
    if (file === null) return NOT_SHARED;
    const mimeType = shownMimeType(file);
    const response = yield* assetFileResponse(
      {
        path: file.path,
        fileName: file.name,
        ...(mimeType === null ? { download: true } : { mimeType }),
      },
      request.headers.range,
      request.headers["if-range"],
    );
    return HttpServerResponse.setHeaders(response, {
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    });
  },
  Effect.orElseSucceed(() => NOT_SHARED),
);

/**
 * One shared artifact's file, to anyone with the link. The same answer for a link that never
 * existed, ended or was switched off. A page runs in the sandbox T3 Code gives every served page.
 */
export const layer = Layer.unwrap(
  Effect.map(Effect.serviceOption(ArtifactShares.ArtifactShares), (shares) =>
    // The link is a bearer token in the path: spans and request logs record it as REDACTED,
    // as they do for T3 Code's signed addresses.
    HttpRouter.add("GET", `${MOORAGE_ARTIFACT_SHARE_ROUTE}/*`, serve(shares), {
      redactedParams: ["*"],
    }),
  ),
);
