import { isStudioAppId } from "@t3tools/contracts/studio";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Mime from "effect/http/Mime";
import * as Layer from "effect/Layer";

import { requestUrl } from "../requestUrl.ts";
import { StudioBundles } from "./StudioBundles.ts";
import { StudioPacks } from "./StudioPacks.ts";
import { layerStudioSaveRoute } from "./StudioSave.ts";
import { rewriteStudioIndexHtml, STUDIO_RELAY_PATH, STUDIO_RELAY_SCRIPT } from "./studioRelay.ts";

const APPS_PREFIX = "/api/studio/apps/";
const PACKS_PREFIX = "/api/studio/packs/";

// The sandboxed page has origin `null`, so its module, wasm and worker fetches are cross-origin.
// These are public builds of open-source apps; the route serves no session-bound data.
const commonHeaders = {
  "access-control-allow-origin": "*",
  "x-content-type-options": "nosniff",
} as const;

// Craft code and the documents it opens are untrusted: every response gets an opaque origin, so
// no file the frame navigates to (an SVG, INDEX.HTML on a case-insensitive disk) can reach this
// origin's session or the app that framed it (SECURITY.md). Subresource loads ignore the header.
const appHeaders = {
  ...commonHeaders,
  "content-security-policy": "sandbox allow-scripts allow-downloads allow-popups allow-forms",
} as const;

const contentType = (filePath: string) => {
  if (filePath.endsWith(".wasm")) return "application/wasm";
  if (filePath.endsWith(".js") || filePath.endsWith(".mjs")) return "text/javascript";
  return Option.getOrElse(Mime.getType(filePath), () => "application/octet-stream");
};

const decodePath = Option.liftThrowable(decodeURIComponent);

const notFound = HttpServerResponse.text("Not Found", { status: 404, headers: appHeaders });

export const layerStudioRelayRoute = HttpRouter.add(
  "GET",
  STUDIO_RELAY_PATH,
  Effect.succeed(
    HttpServerResponse.text(STUDIO_RELAY_SCRIPT, {
      contentType: "text/javascript",
      headers: { ...commonHeaders, "cache-control": "no-cache" },
    }),
  ),
);

export const layerStudioAppRoute = HttpRouter.add(
  "GET",
  `${APPS_PREFIX}*`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    if (Option.isNone(url)) return notFound;
    // `/api/studio/apps/<app>/<version>/<path>`
    const [appId, version, ...rest] = url.value.pathname.slice(APPS_PREFIX.length).split("/");
    if (!isStudioAppId(appId) || !version) return notFound;
    const decoded = decodePath(rest.join("/"));
    if (Option.isNone(decoded)) return notFound;
    const relativePath = decoded.value || "index.html";
    const bundles = yield* StudioBundles;
    const file = yield* bundles.resolveFile({ appId, version, relativePath });
    if (!file) return notFound;

    if (file.toLowerCase().endsWith(".html")) {
      const fs = yield* FileSystem.FileSystem;
      const html = yield* fs.readFileString(file).pipe(Effect.option);
      if (Option.isNone(html)) return notFound;
      const page =
        relativePath.toLowerCase() === "index.html"
          ? rewriteStudioIndexHtml(html.value, appId)
          : html.value;
      if (page === undefined) return notFound;
      return HttpServerResponse.text(page, {
        contentType: "text/html",
        headers: { ...appHeaders, "cache-control": "no-cache" },
      });
    }
    // The path carries the pinned version, so a file never changes under its URL.
    return yield* HttpServerResponse.file(file, {
      headers: {
        ...appHeaders,
        "content-type": contentType(file),
        "cache-control": "public, max-age=31536000, immutable",
      },
    });
  }).pipe(Effect.orElseSucceed(() => notFound)),
);

// Packs are public files from the public mirror, verified against the catalog's sha, so they are
// served like app files: no session, the sandbox CSP, and immutable under their versioned path.
export const layerStudioPackRoute = HttpRouter.add(
  "GET",
  `${PACKS_PREFIX}*`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    if (Option.isNone(url)) return notFound;
    // `/api/studio/packs/<id>/<version>/<file>`
    const [id, version, ...rest] = url.value.pathname.slice(PACKS_PREFIX.length).split("/");
    if (!id || !version || rest.length !== 1) return notFound;
    const relativePath = decodePath(rest[0]!);
    if (Option.isNone(relativePath)) return notFound;
    const packs = yield* StudioPacks;
    const file = yield* packs.resolveFile({ id, version, relativePath: relativePath.value });
    if (!file) return notFound;
    return yield* HttpServerResponse.file(file, {
      headers: {
        ...appHeaders,
        "content-type": contentType(file),
        "cache-control": "public, max-age=31536000, immutable",
      },
    });
  }).pipe(Effect.orElseSucceed(() => notFound)),
);

export const layerStudioRoutes = Layer.mergeAll(
  layerStudioRelayRoute,
  layerStudioAppRoute,
  layerStudioPackRoute,
  layerStudioSaveRoute,
);
