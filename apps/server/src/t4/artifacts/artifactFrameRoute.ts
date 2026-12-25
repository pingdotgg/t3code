import {
  ARTIFACT_FRAME_HEADERS,
  ARTIFACT_FRAME_HTML,
  ARTIFACT_FRAME_PATH,
} from "@t3tools/shared/artifactPageFrame";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

/** Holds no data, so it needs no sign-in: an iframe cannot send one. */
export const layer = HttpRouter.add(
  "GET",
  ARTIFACT_FRAME_PATH,
  HttpServerResponse.text(ARTIFACT_FRAME_HTML, { headers: ARTIFACT_FRAME_HEADERS }),
);
