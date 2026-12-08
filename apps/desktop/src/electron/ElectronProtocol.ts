import { isDevProxiedPath } from "@t3tools/shared/devProxy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Mime from "effect/http/Mime";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as Electron from "electron";
import { msg } from "gt-i18n";

import { m } from "../i18n/messages.ts";

export const DESKTOP_HOST = "app";
const DESKTOP_PRODUCTION_SCHEME = "t3code";
const DESKTOP_DEVELOPMENT_SCHEME = "t3code-dev";

export function getDesktopScheme(isDevelopment: boolean): string {
  return isDevelopment ? DESKTOP_DEVELOPMENT_SCHEME : DESKTOP_PRODUCTION_SCHEME;
}

export function getDesktopOrigin(isDevelopment: boolean): string {
  return `${getDesktopScheme(isDevelopment)}://${DESKTOP_HOST}`;
}

export function getDesktopUrl(isDevelopment: boolean): string {
  return `${getDesktopOrigin(isDevelopment)}/`;
}

export class ElectronProtocolRegistrationError extends Schema.TaggedError<ElectronProtocolRegistrationError>()(
  "ElectronProtocolRegistrationError",
  {
    scheme: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to register Electron protocol scheme "${this.scheme}".`;
  }
}

export class ElectronProtocolUnregistrationError extends Schema.TaggedError<ElectronProtocolUnregistrationError>()(
  "ElectronProtocolUnregistrationError",
  {
    scheme: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to unregister Electron protocol scheme "${this.scheme}".`;
  }
}

export type DesktopFrontendSource =
  | { readonly _tag: "DevServer"; readonly origin: URL }
  | { readonly _tag: "Directory"; readonly path: string };

export type DesktopProtocolRegistrationInput = {
  readonly scheme: string;
  readonly clerkFrontendApiHostname: string | undefined;
  readonly bundled: DesktopFrontendSource;
  /** Read on every request, so switching frontends only needs a reload. */
  readonly custom: () => DesktopFrontendSource | null;
};

export class ElectronProtocol extends Context.Service<
  ElectronProtocol,
  {
    readonly registerDesktopProtocol: (
      input: DesktopProtocolRegistrationInput,
    ) => Effect.Effect<void, ElectronProtocolRegistrationError, Scope.Scope>;
  }
>()("@t3tools/desktop/electron/ElectronProtocol") {}

function makeDesktopContentSecurityPolicy(input: DesktopProtocolRegistrationInput): string {
  const clerkOrigin = input.clerkFrontendApiHostname
    ? `https://${input.clerkFrontendApiHostname}`
    : undefined;
  const scriptSources = [
    "'self'",
    "'unsafe-inline'",
    "'wasm-unsafe-eval'",
    ...(clerkOrigin ? [clerkOrigin] : []),
    "https://challenges.cloudflare.com",
  ];

  // User-configured environment origins are unknown here, so allow supported network schemes.
  // GLTFLoader fetches embedded textures through blob URLs.
  const connectSources = ["'self'", "blob:", "http:", "https:", "ws:", "wss:"];

  return [
    "default-src 'self'",
    `script-src ${scriptSources.join(" ")}`,
    `connect-src ${connectSources.join(" ")}`,
    `img-src 'self' ${input.scheme}: blob: data: http: https:`,
    `media-src 'self' ${input.scheme}: blob: http: https:`,
    "style-src 'self' 'unsafe-inline'",
    `font-src 'self' ${input.scheme}: data:`,
    "worker-src 'self' blob:",
    "frame-src 'self' blob: http: https:",
    "object-src 'self' blob: http: https:",
    "form-action 'self'",
  ].join("; ");
}

function withContentSecurityPolicy(response: Response, policy: string): Response {
  const headers = new Headers(response.headers);
  headers.set("Content-Security-Policy", policy);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// Must run synchronously before Electron emits ready.
function registerDesktopSchemePrivilegesSync(): void {
  Electron.protocol.registerSchemesAsPrivileged([
    {
      scheme: DESKTOP_PRODUCTION_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
        // Custom schemes must opt into V8 caching; dev URLs serve changing code.
        codeCache: true,
      },
    },
    {
      scheme: DESKTOP_DEVELOPMENT_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
      },
    },
  ]);
}

const registerDesktopSchemePrivileges = Effect.sync(registerDesktopSchemePrivilegesSync).pipe(
  Effect.withSpan("desktop.electron.protocol.registerSchemePrivileges"),
);

export const layerSchemePrivileges = Layer.effectDiscard(registerDesktopSchemePrivileges);

class ElectronProtocolFetchError extends Schema.TaggedError<ElectronProtocolFetchError>()(
  "ElectronProtocolFetchError",
  { cause: Schema.Defect() },
) {}

const netFetch = (url: string, init: RequestInit) =>
  Effect.tryPromise({
    try: () => Electron.net.fetch(url, init),
    catch: (cause) => new ElectronProtocolFetchError({ cause }),
  });

const fetchWithTransientRetry = (url: string, init: RequestInit) =>
  netFetch(url, init).pipe(
    Effect.retry({ schedule: Schedule.exponential("50 millis", 3), times: 2 }),
  );

const proxyRequest = Effect.fn("desktop.protocol.proxyRequest")(function* (
  request: Request,
  targetOrigin: URL,
  contentSecurityPolicy: string,
  isCustom: boolean,
) {
  const requestUrl = new URL(request.url);
  if (requestUrl.host !== DESKTOP_HOST) {
    return new Response(null, { status: 404 });
  }

  // Assign the path so leading slashes cannot replace the configured host.
  const targetUrl = new URL(targetOrigin);
  targetUrl.pathname = requestUrl.pathname;
  targetUrl.search = requestUrl.search;
  if (
    isCustom &&
    ((request.method !== "GET" && request.method !== "HEAD") ||
      isDevProxiedPath(targetUrl.pathname))
  ) {
    return new Response(null, { status: 404 });
  }
  const headers = new Headers(request.headers);
  const headersToRemove: string[] = [];
  for (const name of headers.keys()) {
    if (
      name === "host" ||
      name === "origin" ||
      name === "referer" ||
      name === "connection" ||
      name === "content-length" ||
      name === "accept-encoding" ||
      name === "upgrade-insecure-requests" ||
      name.startsWith("sec-fetch-")
    ) {
      headersToRemove.push(name);
    }
  }
  for (const name of headersToRemove) {
    headers.delete(name);
  }
  const init: RequestInit = {
    method: request.method,
    headers,
    ...(isCustom ? { credentials: "omit", redirect: "error", cache: "no-store" } : {}),
  };
  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = request.body;
    (init as RequestInit & { duplex: "half" }).duplex = "half";
  }
  const response =
    request.method === "GET" || request.method === "HEAD"
      ? yield* fetchWithTransientRetry(targetUrl.toString(), init)
      : yield* netFetch(targetUrl.toString(), init);

  // Vite normally derives HMR from import.meta.url (t3code://app here) and falls back to the
  // server's loopback address, which can be a different machine.
  const isViteClient =
    isCustom &&
    request.method === "GET" &&
    response.ok &&
    (targetUrl.pathname === "/@vite/client" || targetUrl.pathname === "/bundledDevClient.mjs");
  if (isViteClient) {
    const source = yield* Effect.tryPromise({
      try: () => response.text(),
      catch: (cause) => new ElectronProtocolFetchError({ cause }),
    });
    const rewritten = source
      .replaceAll("import.meta.url", `"${targetUrl.origin}${targetUrl.pathname}"`)
      .replace(/const directSocketHost = .*?;/, "const directSocketHost = socketHost;");
    const responseHeaders = new Headers(response.headers);
    responseHeaders.delete("content-length");
    responseHeaders.delete("content-encoding");
    responseHeaders.set("Content-Security-Policy", contentSecurityPolicy);
    return new Response(rewritten, {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders,
    });
  }

  return withContentSecurityPolicy(response, contentSecurityPolicy);
});

const serveDesktopAsset = Effect.fn("desktop.protocol.serveAsset")(function* (
  request: Request,
  assetDirectory: string,
  enforceContainment: boolean,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const url = new URL(request.url);
  if (url.host !== DESKTOP_HOST) return new Response(null, { status: 404 });
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405 });
  }
  const pathname = Option.getOrNull(Option.liftThrowable(decodeURIComponent)(url.pathname));
  if (pathname === null || pathname.includes("\0")) return new Response(null, { status: 400 });
  const root = path.resolve(assetDirectory);
  const assetPath = path.resolve(root, `.${pathname}`);
  if (assetPath !== root && !assetPath.startsWith(root + path.sep)) {
    return new Response(null, { status: 404 });
  }
  // Only app routes fall back to index.html; bundled chunks can skip stat and rely on readFile.
  const mayFallbackToIndex =
    path.extname(assetPath) === "" || request.headers.get("accept")?.includes("text/html") === true;
  let filePath = assetPath;
  if (mayFallbackToIndex) {
    const stat = yield* fileSystem.stat(assetPath).pipe(Effect.orElseSucceed(() => null));
    if (stat?.type !== "File") filePath = path.join(root, "index.html");
  }
  if (enforceContainment) {
    const resolvedRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => null));
    const resolvedFile = yield* fileSystem
      .realPath(filePath)
      .pipe(Effect.orElseSucceed(() => null));
    if (
      resolvedRoot === null ||
      resolvedFile === null ||
      !resolvedFile.startsWith(resolvedRoot + path.sep)
    ) {
      return new Response(null, { status: 404 });
    }
    filePath = resolvedFile;
  }
  const contents = yield* fileSystem.readFile(filePath).pipe(Effect.orElseSucceed(() => null));
  if (contents === null) return new Response(null, { status: 404 });
  // Slice the exact view instead of copying, without exposing the rest of a pooled Buffer slab.
  const body =
    contents.buffer instanceof ArrayBuffer
      ? new Uint8Array(contents.buffer, contents.byteOffset, contents.byteLength)
      : new Uint8Array(contents);
  return new Response(request.method === "HEAD" ? null : body, {
    headers: {
      "content-type": Option.getOrElse(Mime.getType(filePath), () => "application/octet-stream"),
    },
  });
});

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char,
  );

function describeFrontendSource(source: DesktopFrontendSource): string {
  return source._tag === "DevServer" ? source.origin.origin : source.path;
}

/** Shown instead of a blank window, so a stopped dev server or missing build always has a way out. */
function customFrontendUnavailablePage(source: DesktopFrontendSource): Response {
  const detail =
    source._tag === "DevServer"
      ? m(msg("Start the dev server, then try again."))
      : m(msg("Build the web app into this folder. The window reloads when index.html appears."));
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>${escapeHtml(m(msg("Custom frontend unavailable")))}</title>
<style>
:root{color-scheme:light dark;font:14px/1.5 system-ui,sans-serif}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:Canvas;color:CanvasText}
main{max-width:480px;padding:24px}
h1{font-size:16px;margin:0 0 8px}
code{font-size:12px;word-break:break-all;opacity:.8}
.actions{display:flex;gap:8px;margin-top:16px}
button{font:inherit;padding:6px 12px;border-radius:6px;border:1px solid color-mix(in srgb,CanvasText 25%,transparent);background:transparent;color:inherit;cursor:pointer}
</style></head>
<body><main>
<h1>${escapeHtml(m(msg("Custom frontend unavailable")))}</h1>
<p>${escapeHtml(detail)}</p>
<code>${escapeHtml(describeFrontendSource(source))}</code>
<div class="actions">
<button onclick="location.reload()">${escapeHtml(m(msg("Try again")))}</button>
<button onclick="window.desktopBridge?.customFrontend?.restoreBundled()">${escapeHtml(m(msg("Use bundled frontend")))}</button>
</div>
</main></body></html>`;
  return new Response(html, {
    status: 503,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

const isDocumentRequest = (request: Request) =>
  request.headers.get("sec-fetch-dest") === "document" ||
  request.headers.get("accept")?.includes("text/html") === true;

const serveFrontendSource = Effect.fn("desktop.protocol.serveFrontendSource")(function* (
  request: Request,
  source: DesktopFrontendSource,
  contentSecurityPolicy: string,
  isCustom: boolean,
) {
  if (source._tag === "Directory") {
    const response = yield* serveDesktopAsset(request, source.path, isCustom);
    if (isCustom && response.status === 404 && isDocumentRequest(request)) {
      return customFrontendUnavailablePage(source);
    }
    response.headers.set("Content-Security-Policy", contentSecurityPolicy);
    return response;
  }
  return yield* proxyRequest(request, source.origin, contentSecurityPolicy, isCustom).pipe(
    Effect.catchTags({
      ElectronProtocolFetchError: (error) =>
        isCustom
          ? Effect.succeed(
              isDocumentRequest(request)
                ? customFrontendUnavailablePage(source)
                : new Response(null, { status: 502 }),
            )
          : Effect.die(error.cause),
    }),
  );
});

/** @public */
export const make = Effect.gen(function* () {
  const registered = yield* Ref.make(false);
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const runPromise = Effect.runPromiseWith(context);

  const registerDesktopProtocol = Effect.fn("desktop.electron.protocol.registerDesktopProtocol")(
    function* (input: DesktopProtocolRegistrationInput) {
      if (yield* Ref.get(registered)) return;

      const contentSecurityPolicy = makeDesktopContentSecurityPolicy(input);

      yield* Effect.acquireRelease(
        Effect.try({
          try: () => {
            Electron.protocol.handle(input.scheme, (request) => {
              const custom = input.custom();
              return runPromise(
                serveFrontendSource(
                  request,
                  custom ?? input.bundled,
                  contentSecurityPolicy,
                  custom !== null,
                ),
              );
            });
          },
          catch: (cause) => new ElectronProtocolRegistrationError({ scheme: input.scheme, cause }),
        }).pipe(Effect.andThen(Ref.set(registered, true))),
        () =>
          Effect.try({
            try: () => Electron.protocol.unhandle(input.scheme),
            catch: (cause) =>
              new ElectronProtocolUnregistrationError({
                scheme: input.scheme,
                cause,
              }),
          }).pipe(Effect.andThen(Ref.set(registered, false)), Effect.orDie),
      );
    },
  );

  return ElectronProtocol.of({ registerDesktopProtocol });
});

export const layer = Layer.effect(ElectronProtocol, make);
