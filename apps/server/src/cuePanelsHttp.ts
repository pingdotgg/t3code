import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as CuePanels from "./cuePanels.ts";
import { authenticateRawRouteWithScope } from "./http.ts";

const CUE_PANELS_PREFIX = "/api/cue/panels";

const encodeUtf8 = (value: string) => new TextEncoder().encode(value);

const listRoute = HttpRouter.add(
  "GET",
  CUE_PANELS_PREFIX,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
    const panels = yield* CuePanels.CuePanelsService;
    const snapshot = yield* panels.list;
    return HttpServerResponse.jsonUnsafe(snapshot);
  }),
);

const eventsRoute = HttpRouter.add(
  "GET",
  `${CUE_PANELS_PREFIX}/events`,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
    const panels = yield* CuePanels.CuePanelsService;
    const snapshot = yield* panels.list;
    const initial = Stream.make(encodeUtf8(`event: change\ndata: ${snapshot.revision}\n\n`));
    const live = panels.streamChanges.pipe(
      Stream.map((rev) => encodeUtf8(`event: change\ndata: ${rev}\n\n`)),
    );
    return HttpServerResponse.stream(Stream.concat(initial, live), {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      },
    });
  }),
);

const detailRoute = HttpRouter.add(
  "GET",
  `${CUE_PANELS_PREFIX}/*`,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const rawPath = request.url.split("?")[0] ?? "";
    const panelId = decodeURIComponent(rawPath.slice(`${CUE_PANELS_PREFIX}/`.length)).replace(
      /^\/+|\/+$/g,
      "",
    );
    const panels = yield* CuePanels.CuePanelsService;
    const bundle = yield* panels.readPanel(panelId);
    if (!bundle) {
      return HttpServerResponse.jsonUnsafe({ error: "Panel not found" }, { status: 404 });
    }
    return HttpServerResponse.jsonUnsafe(bundle);
  }),
);

export const layer = Layer.mergeAll(listRoute, eventsRoute, detailRoute);
