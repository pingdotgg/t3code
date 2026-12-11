// @effect-diagnostics nodeBuiltinImport:off - Serves static desktop renderer assets directly from disk without per-request Effect fiber overhead.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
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

export type DesktopProtocolRegistrationInput = {
  readonly scheme: string;
  readonly clerkFrontendApiHostname: string | undefined;
  readonly custom: () => CustomFrontendSource | undefined;
} & ({ readonly assetDirectory: string } | { readonly targetOrigin: URL });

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

const HOT_ASSET_MIME_TYPES: Readonly<Record<string, string>> = {
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".webp": "image/webp",
};

const IMMUTABLE_ASSET_CACHE_CONTROL = "public, max-age=31536000, immutable";
const MAX_PRELOADED_BOOT_ASSETS = 32;
const PRELOADED_BOOT_ASSETS_TTL = Duration.seconds(5);
const INTER_WOFF2_BASENAME_PATTERN = /^inter(?:[-._]|variable)/;

const ViteManifestEntrySchema = Schema.Struct({
  file: Schema.optionalKey(Schema.String),
  css: Schema.optionalKey(Schema.Array(Schema.String)),
  assets: Schema.optionalKey(Schema.Array(Schema.String)),
  imports: Schema.optionalKey(Schema.Array(Schema.String)),
});
const decodeViteManifestJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, ViteManifestEntrySchema)),
);

function isInterWoff2Asset(relativePath: string): boolean {
  const lower = relativePath.toLowerCase();
  return lower.endsWith(".woff2") && INTER_WOFF2_BASENAME_PATTERN.test(NodePath.basename(lower));
}

function isBootManifestEntryKey(key: string): boolean {
  return (
    key === "index.html" ||
    key === "src/main.tsx" ||
    key.startsWith("src/routes/_chat.tsx") ||
    key.startsWith("src/routes/_chat.index.tsx") ||
    key.startsWith("src/routes/_chat.draft.$draftId.tsx")
  );
}

function collectBootAssetPathsFromManifest(
  rawManifest: string,
  root: string,
  rootWithSep: string,
): readonly string[] {
  const decoded = decodeViteManifestJson(rawManifest);
  if (Option.isNone(decoded)) return [];
  const manifest = decoded.value;
  const visitedKeys = new Set<string>();
  const assetPaths: string[] = [];
  const seenPaths = new Set<string>();

  const addFile = (relativePath: string) => {
    if (assetPaths.length >= MAX_PRELOADED_BOOT_ASSETS) return;
    if (
      !relativePath.endsWith(".js") &&
      !relativePath.endsWith(".css") &&
      !isInterWoff2Asset(relativePath)
    ) {
      return;
    }
    const resolved = NodePath.resolve(root, relativePath);
    if (!resolved.startsWith(rootWithSep) || seenPaths.has(resolved)) return;
    seenPaths.add(resolved);
    assetPaths.push(resolved);
  };

  const visit = (key: string) => {
    if (visitedKeys.has(key) || assetPaths.length >= MAX_PRELOADED_BOOT_ASSETS) return;
    visitedKeys.add(key);
    const entry = manifest[key];
    if (entry === undefined) return;
    if (entry.file !== undefined) {
      addFile(entry.file);
    }
    for (const cssFile of entry.css ?? []) {
      addFile(cssFile);
    }
    for (const assetFile of entry.assets ?? []) {
      if (isInterWoff2Asset(assetFile) && assetFile.toLowerCase().includes("inter-latin-")) {
        addFile(assetFile);
      }
    }
    for (const assetFile of entry.assets ?? []) {
      if (isInterWoff2Asset(assetFile)) {
        addFile(assetFile);
      }
    }
    for (const importedKey of entry.imports ?? []) {
      visit(importedKey);
    }
  };

  for (const key of Object.keys(manifest)) {
    if (isBootManifestEntryKey(key)) {
      visit(key);
    }
  }
  const interWoff2Files: string[] = [];
  for (const [key, entry] of Object.entries(manifest)) {
    if (entry.file !== undefined && (isInterWoff2Asset(entry.file) || isInterWoff2Asset(key))) {
      interWoff2Files.push(entry.file);
    }
  }
  for (const file of interWoff2Files) {
    if (file.toLowerCase().includes("inter-latin-")) addFile(file);
  }
  for (const file of interWoff2Files) {
    addFile(file);
  }
  return assetPaths;
}

function resolveAssetContentType(filePath: string): string {
  const ext = NodePath.extname(filePath).toLowerCase();
  const hot = HOT_ASSET_MIME_TYPES[ext];
  if (hot !== undefined) return hot;
  return Option.getOrElse(Mime.getType(filePath), () => "application/octet-stream");
}

function readAssetFileOrNull(filePath: string): Promise<Buffer | null> {
  return NodeFSP.readFile(filePath).then(
    (buffer) => buffer,
    () => null,
  );
}

async function serveDesktopAssetFast(input: {
  readonly request: Request;
  readonly root: string;
  readonly rootWithSep: string;
  readonly indexPath: string;
  readonly local: boolean;
  readonly contentSecurityPolicy: string;
  readonly cspHeaders: Readonly<Record<string, string>>;
  readonly consumePreloadedIndexHtml: (() => Promise<Buffer | null> | null) | null;
  readonly consumePreloadedAsset: ((assetPath: string) => Promise<Buffer | null> | null) | null;
}): Promise<Response> {
  const { request, root, rootWithSep, indexPath, local, contentSecurityPolicy, cspHeaders } = input;
  const url = new URL(request.url);
  if (url.host !== DESKTOP_HOST) return new Response(null, { status: 404, headers: cspHeaders });
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405, headers: cspHeaders });
  }
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return new Response(null, { status: 400, headers: cspHeaders });
  }
  if (pathname.includes("\0")) {
    return new Response(null, { status: 400, headers: cspHeaders });
  }
  const assetPath = NodePath.resolve(root, `.${pathname}`);
  if (assetPath !== root && !assetPath.startsWith(rootWithSep)) {
    return new Response(null, { status: 404, headers: cspHeaders });
  }
  const mayFallbackToIndex = NodePath.extname(assetPath) === "" || isDocumentRequest(request);
  let filePath = assetPath;
  let contents: Buffer | null = null;
  const readValidated = async (candidate: string): Promise<Buffer | "forbidden" | null> => {
    if (local) {
      const resolved = await NodeFSP.realpath(candidate).catch(() => null);
      if (resolved === null) {
        return null;
      }
      if (!resolved.startsWith(rootWithSep)) {
        return "forbidden";
      }
      return readAssetFileOrNull(resolved);
    }
    return readAssetFileOrNull(candidate);
  };
  if (assetPath !== root) {
    const preloadedAsset =
      !local && input.consumePreloadedAsset !== null
        ? input.consumePreloadedAsset(assetPath)
        : null;
    const loaded = preloadedAsset !== null ? await preloadedAsset : await readValidated(assetPath);
    if (loaded === "forbidden") {
      return new Response(null, { status: 404, headers: cspHeaders });
    }
    contents = loaded;
  }
  if (contents === null) {
    if (assetPath !== root && !mayFallbackToIndex) {
      return new Response(null, { status: 404, headers: cspHeaders });
    }
    filePath = indexPath;
    const preloaded =
      !local && input.consumePreloadedIndexHtml !== null ? input.consumePreloadedIndexHtml() : null;
    const loaded = preloaded !== null ? await preloaded : await readValidated(indexPath);
    if (loaded === "forbidden") {
      return new Response(null, { status: 404, headers: cspHeaders });
    }
    contents = loaded;
  }
  if (contents === null) return new Response(null, { status: 404, headers: cspHeaders });
  const headers: Record<string, string> = {
    "content-type": resolveAssetContentType(filePath),
    "content-security-policy": contentSecurityPolicy,
  };
  if (!local && filePath === assetPath && pathname.startsWith("/assets/")) {
    headers["cache-control"] = IMMUTABLE_ASSET_CACHE_CONTROL;
  }
  // Slice the exact view instead of copying, without exposing the rest of a pooled Buffer slab.
  const body =
    contents.buffer instanceof ArrayBuffer
      ? new Uint8Array(contents.buffer, contents.byteOffset, contents.byteLength)
      : new Uint8Array(contents);
  return new Response(request.method === "HEAD" ? null : body, { headers });
}

function isDocumentRequest(request: Request) {
  const destination = request.headers.get("sec-fetch-dest");
  return destination === null
    ? request.headers.get("accept")?.includes("text/html") === true
    : destination === "document";
}

/** @public */
export const make = Effect.gen(function* () {
  const registered = yield* Ref.make(false);
  const path = yield* Path.Path;
  const context = yield* Effect.context<Path.Path>();
  const runPromise = Effect.runPromiseWith(context);

  const registerDesktopProtocol = Effect.fn("desktop.electron.protocol.registerDesktopProtocol")(
    function* (input: DesktopProtocolRegistrationInput) {
      if (yield* Ref.get(registered)) return;

      const contentSecurityPolicy = makeDesktopContentSecurityPolicy(input);
      const cspHeaders = { "content-security-policy": contentSecurityPolicy };
      const resolvedInput =
        "assetDirectory" in input
          ? (() => {
              const root = path.resolve(input.assetDirectory);
              const indexPath = NodePath.join(root, "index.html");
              return {
                kind: "assets" as const,
                root,
                rootWithSep: root + NodePath.sep,
                indexPath,
              };
            })()
          : { kind: "proxy" as const, targetOrigin: input.targetOrigin };
      // Pre-warm index.html and critical boot JS/CSS/font assets while the window initializes,
      // consuming each entry once and expiring the map past boot so zero heap is retained.
      let preloadedIndexHtml: Promise<Buffer | null> | null =
        resolvedInput.kind === "assets" ? readAssetFileOrNull(resolvedInput.indexPath) : null;
      const preloadedAssets = new Map<string, Promise<Buffer | null>>();
      let preloadedAssetsExpired = false;
      const expirePreloadedAssets = () => {
        preloadedAssetsExpired = true;
        preloadedIndexHtml = null;
        preloadedAssets.clear();
      };
      if (resolvedInput.kind === "assets") {
        const manifestPath = NodePath.join(resolvedInput.root, ".vite", "manifest.json");
        void readAssetFileOrNull(manifestPath).then((manifestBytes) => {
          if (preloadedAssetsExpired || manifestBytes === null) return;
          const bootPaths = collectBootAssetPathsFromManifest(
            manifestBytes.toString("utf8"),
            resolvedInput.root,
            resolvedInput.rootWithSep,
          );
          for (const assetPath of bootPaths) {
            if (!preloadedAssets.has(assetPath)) {
              preloadedAssets.set(assetPath, readAssetFileOrNull(assetPath));
            }
          }
        });
        yield* Effect.sleep(PRELOADED_BOOT_ASSETS_TTL).pipe(
          Effect.andThen(Effect.sync(expirePreloadedAssets)),
          Effect.forkScoped,
        );
      }
      const consumePreloadedIndexHtml = () => {
        const pending = preloadedIndexHtml;
        preloadedIndexHtml = null;
        return pending;
      };
      const consumePreloadedAsset = (assetPath: string) => {
        const pending = preloadedAssets.get(assetPath) ?? null;
        if (pending !== null) {
          preloadedAssets.delete(assetPath);
        }
        return pending;
      };

      yield* Effect.acquireRelease(
        Effect.try({
          try: () => {
            Electron.protocol.handle(input.scheme, async (request) => {
              const custom = input.custom();
              if (!custom && resolvedInput.kind === "assets") {
                return serveDesktopAssetFast({
                  request,
                  root: resolvedInput.root,
                  rootWithSep: resolvedInput.rootWithSep,
                  indexPath: resolvedInput.indexPath,
                  local: false,
                  contentSecurityPolicy,
                  cspHeaders,
                  consumePreloadedIndexHtml,
                  consumePreloadedAsset,
                });
              }
              const source = custom ?? input;
              const response =
                "assetDirectory" in source
                  ? await serveDesktopAssetFast({
                      request,
                      root: NodePath.resolve(source.assetDirectory),
                      rootWithSep: NodePath.resolve(source.assetDirectory) + NodePath.sep,
                      indexPath: NodePath.join(
                        NodePath.resolve(source.assetDirectory),
                        "index.html",
                      ),
                      local: !!custom,
                      contentSecurityPolicy,
                      cspHeaders,
                      consumePreloadedIndexHtml: null,
                      consumePreloadedAsset: null,
                    })
                  : await runPromise(
                      proxyRequest(request, source, DESKTOP_HOST).pipe(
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
              if ("assetDirectory" in source) {
                return response;
              }
              return withContentSecurityPolicy(response, contentSecurityPolicy);
            });
          },
          catch: (cause) => new ElectronProtocolRegistrationError({ scheme: input.scheme, cause }),
        }).pipe(Effect.andThen(Ref.set(registered, true))),
        () =>
          Effect.sync(expirePreloadedAssets).pipe(
            Effect.andThen(
              Effect.try({
                try: () => Electron.protocol.unhandle(input.scheme),
                catch: (cause) =>
                  new ElectronProtocolUnregistrationError({
                    scheme: input.scheme,
                    cause,
                  }),
              }),
            ),
            Effect.andThen(Ref.set(registered, false)),
            Effect.orDie,
          ),
      );
    },
  );

  return ElectronProtocol.of({ registerDesktopProtocol });
});

export const layer = Layer.effect(ElectronProtocol, make);
