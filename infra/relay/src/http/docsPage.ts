// HttpApiScalar.layer loads its 5 MB script in every isolate, and layerCdn has no integrity hash,
// so the CDN could change what runs on this origin.
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

const SCALAR_URL =
  "https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.81.0/dist/browser/standalone.js";
const SCALAR_INTEGRITY = "sha384-DXupxC0wR1MllQMEexwTowkgKaBvZGJuwz+TU+7cHC09aC+q5vPMiJS2TW3GWjPN";

const page = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>T3 Connect relay API</title>
    <meta name="viewport" content="width=device-width, initial-scale=1" />
  </head>
  <body>
    <!-- Scalar mounts itself a second time on an element with the id "api-reference". -->
    <div id="relay-api"></div>
    <script src="${SCALAR_URL}" integrity="${SCALAR_INTEGRITY}" crossorigin="anonymous"></script>
    <script>
      fetch("/openapi.json")
        .then((response) => response.json())
        .then((spec) =>
          Scalar.createApiReference("#relay-api", {
            _integration: "html",
            content: { ...spec, servers: [{ url: location.origin }] },
          }),
        );
    </script>
  </body>
</html>`;

export const layer = HttpRouter.add("GET", "/docs", HttpServerResponse.html(page));
