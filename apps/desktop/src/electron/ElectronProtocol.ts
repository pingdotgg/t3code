import { projectBrowserSelection, remoteWebOrigins } from "@t3tools/plugin-api/browser-selection";
import type { ProviderPluginSelection } from "@t3tools/plugin-api/release";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Mime from "effect/http/Mime";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as Electron from "electron";

import type { CustomFrontendSource } from "../app/DesktopCustomFrontend.ts";
import { unavailableHtml } from "../window/DesktopFrontendPages.ts";
import { proxyRequest } from "./FrontendServer.ts";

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

interface DesktopAssets {
  readonly assetDirectory: string;
  readonly providers?:
    | {
        readonly selection: ProviderPluginSelection;
        readonly webFiles: ReadonlyMap<string, Uint8Array>;
      }
    | undefined;
}

export type DesktopProtocolRegistrationInput = {
  readonly scheme: string;
  readonly clerkFrontendApiHostname: string | undefined;
  readonly custom: () => CustomFrontendSource | undefined;
} & (DesktopAssets | { readonly targetOrigin: URL });

export class ElectronProtocol extends Context.Service<
  ElectronProtocol,
  {
    readonly registerDesktopProtocol: (
      input: DesktopProtocolRegistrationInput,
    ) => Effect.Effect<void, ElectronProtocolRegistrationError, Scope.Scope>;
  }
>()("@t3tools/desktop/electron/ElectronProtocol") {}

function makeDesktopContentSecurityPolicy(
  input: DesktopProtocolRegistrationInput,
  providerOrigins: ReadonlyArray<string> = [],
): string {
  const clerkOrigin = input.clerkFrontendApiHostname
    ? `https://${input.clerkFrontendApiHostname}`
    : undefined;
  const scriptSources = [
    "'self'",
    "'unsafe-inline'",
    "'wasm-unsafe-eval'",
    ...(clerkOrigin ? [clerkOrigin] : []),
    "https://challenges.cloudflare.com",
    ...providerOrigins,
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

const serveDesktopAsset = Effect.fn("desktop.protocol.serveAsset")(function* (
  request: Request,
  { assetDirectory, providers }: DesktopAssets,
  local: boolean,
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
  if (!local && pathname === "/federation/provider-plugins.json") {
    const headers = { "content-type": "application/json", "cache-control": "no-store" };
    if (!providers) return new Response(null, { status: 204, headers });
    return request.method === "HEAD"
      ? new Response(null, { headers })
      : Response.json(projectBrowserSelection(providers.selection), { headers });
  }
  if (providers && pathname.startsWith("/federation/installed/")) {
    const bytes = providers.webFiles.get(pathname);
    if (!bytes) return new Response(null, { status: 404 });
    return new Response(request.method === "HEAD" ? null : new Uint8Array(bytes), {
      headers: {
        "content-type": Option.getOrElse(Mime.getType(pathname), () => "application/octet-stream"),
        "x-content-type-options": "nosniff",
        "cache-control": "public, max-age=31536000, immutable",
      },
    });
  }
  const root = path.resolve(assetDirectory);
  const assetPath = path.resolve(root, `.${pathname}`);
  if (assetPath !== root && !assetPath.startsWith(root + path.sep)) {
    return new Response(null, { status: 404 });
  }
  // Only app routes fall back to index.html; bundled chunks can skip stat and rely on readFile.
  const mayFallbackToIndex =
    !pathname.startsWith("/federation/") &&
    (path.extname(assetPath) === "" || isDocumentRequest(request));
  let filePath = assetPath;
  if (mayFallbackToIndex) {
    const stat = yield* fileSystem.stat(assetPath).pipe(Effect.orElseSucceed(() => null));
    if (stat?.type !== "File") filePath = path.join(root, "index.html");
  }
  let readPath = filePath;
  if (local) {
    const resolved = yield* fileSystem.realPath(filePath).pipe(Effect.orElseSucceed(() => null));
    if (resolved === null || !resolved.startsWith(root + path.sep)) {
      return new Response(null, { status: 404 });
    }
    readPath = resolved;
  }
  const contents = yield* fileSystem.readFile(readPath).pipe(Effect.orElseSucceed(() => null));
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

function isDocumentRequest(request: Request) {
  const destination = request.headers.get("sec-fetch-dest");
  return destination === null
    ? request.headers.get("accept")?.includes("text/html") === true
    : destination === "document";
}

/** @public */
export const make = Effect.gen(function* () {
  const registered = yield* Ref.make(false);
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const runPromise = Effect.runPromiseWith(context);

  const registerDesktopProtocol = Effect.fn("desktop.electron.protocol.registerDesktopProtocol")(
    function* (input: DesktopProtocolRegistrationInput) {
      if (yield* Ref.get(registered)) return;

      const contentSecurityPolicy = makeDesktopContentSecurityPolicy(input);
      const bundledContentSecurityPolicy =
        "providers" in input && input.providers
          ? makeDesktopContentSecurityPolicy(input, remoteWebOrigins(input.providers.selection))
          : contentSecurityPolicy;

      yield* Effect.acquireRelease(
        Effect.try({
          try: () => {
            Electron.protocol.handle(input.scheme, async (request) => {
              const custom = input.custom();
              const source = custom ?? input;
              const response = await runPromise(
                "assetDirectory" in source
                  ? serveDesktopAsset(request, source, !!custom)
                  : proxyRequest(request, source, DESKTOP_HOST).pipe(
                      Effect.catchTags({
                        ElectronProtocolFetchError: (error) =>
                          custom
                            ? Effect.succeed(new Response(null, { status: 502 }))
                            : Effect.die(error.cause),
                      }),
                    ),
              );
              if (
                custom &&
                !response.ok &&
                request.method === "GET" &&
                isDocumentRequest(request)
              ) {
                await response.body?.cancel().catch(() => {});
                return new Response(unavailableHtml(custom), {
                  status: 503,
                  headers: {
                    "Content-Type": "text/html; charset=utf-8",
                    "Cache-Control": "no-store",
                    "Content-Security-Policy": contentSecurityPolicy,
                  },
                });
              }
              const policy = custom ? contentSecurityPolicy : bundledContentSecurityPolicy;
              if ("assetDirectory" in source) {
                response.headers.set("Content-Security-Policy", policy);
                return response;
              }
              return withContentSecurityPolicy(response, policy);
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
