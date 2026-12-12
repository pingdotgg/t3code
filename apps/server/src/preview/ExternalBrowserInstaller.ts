// oxlint-disable effecttsgo/node-builtin-import -- Uses node:zlib/node:os/node:child_process for zero-dependency ZIP assembly and local extension install.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodeURL from "node:url";
import * as NodeZlib from "node:zlib";

import {
  ExternalBrowserError,
  type ExternalBrowserInstallResult,
  type ExternalBrowserTarget,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { requestUrl } from "../requestUrl.ts";

const EXTERNAL_BROWSER_EXTENSION_ZIP_ROUTE = "/api/preview/external/extension.zip";
const EXTERNAL_BROWSER_INSTALL_SCRIPT_ROUTE = "/api/preview/external/install.sh";
const EXTERNAL_BROWSER_FIREFOX_ZIP_ROUTE = "/api/preview/external/firefox.zip";
const EXTERNAL_BROWSER_FIREFOX_INSTALL_SCRIPT_ROUTE = "/api/preview/external/install-firefox.sh";
const EXTERNAL_BROWSER_SAFARI_ZIP_ROUTE = "/api/preview/external/safari.zip";
const EXTERNAL_BROWSER_SAFARI_INSTALL_SCRIPT_ROUTE = "/api/preview/external/install-safari.sh";

type ExtensionTarget = ExternalBrowserTarget;

const INSTALL_DIR_NAME_BY_TARGET: Record<ExtensionTarget, string> = {
  chromium: "browser-extension",
  firefox: "browser-extension-firefox",
  safari: "browser-extension-safari",
};

const DIST_DIR_BY_TARGET: Record<ExtensionTarget, string> = {
  chromium: "dist",
  firefox: "dist-firefox",
  safari: "dist-safari",
};

const ZIP_FILENAME_BY_TARGET: Record<ExtensionTarget, string> = {
  chromium: "t3-browser-extension.zip",
  firefox: "t3-browser-extension-firefox.zip",
  safari: "t3-browser-extension-safari.zip",
};

const SAFE_ORIGIN_RE = /^https?:\/\/[A-Za-z0-9._-]+(?::\d{1,5})?$/;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

const crc32 = (data: Uint8Array): number => {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
};

interface ZipEntry {
  readonly name: string;
  readonly data: Uint8Array;
}

const buildZipBuffer = (entries: ReadonlyArray<ZipEntry>): Uint8Array => {
  const encoder = new TextEncoder();
  const localParts: Array<Uint8Array> = [];
  const centralParts: Array<Uint8Array> = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const compressed = NodeZlib.deflateRawSync(entry.data);
    const checksum = crc32(entry.data);

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8 filename
    lv.setUint16(8, 8, true); // deflate
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0, true);
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, compressed.byteLength, true);
    lv.setUint32(22, entry.data.byteLength, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 8, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, compressed.byteLength, true);
    cv.setUint32(24, entry.data.byteLength, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);

    localParts.push(localHeader, compressed);
    centralParts.push(centralHeader);
    offset += localHeader.byteLength + compressed.byteLength;
  }

  let centralSize = 0;
  for (const part of centralParts) centralSize += part.byteLength;

  const endRecord = new Uint8Array(22);
  const ev = new DataView(endRecord.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalSize = offset + centralSize + endRecord.byteLength;
  const out = new Uint8Array(totalSize);
  let cursor = 0;
  for (const part of localParts) {
    out.set(part, cursor);
    cursor += part.byteLength;
  }
  for (const part of centralParts) {
    out.set(part, cursor);
    cursor += part.byteLength;
  }
  out.set(endRecord, cursor);
  return out;
};

const resolveExtensionDistDir = Effect.fn("ExternalBrowserInstaller.resolveDistDir")(function* (
  target: ExtensionTarget = "chromium",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const here = path.dirname(NodeURL.fileURLToPath(import.meta.url));
  const distName = DIST_DIR_BY_TARGET[target];
  const candidates = [
    // Packaged server layout: apps/server/dist/browser-extension/<target>
    path.resolve(here, `browser-extension/${target}`),
    path.resolve(here, `../browser-extension/${target}`),
    // Source layout: apps/server/src/preview -> apps/browser-extension/<distName>
    path.resolve(here, `../../../browser-extension/${distName}`),
    path.resolve(here, `../../browser-extension/${distName}`),
  ];
  for (const candidate of candidates) {
    const manifest = path.join(candidate, "manifest.json");
    if (yield* fs.exists(manifest).pipe(Effect.orElseSucceed(() => false))) {
      return Option.some(candidate);
    }
  }
  return Option.none<string>();
});

const collectFiles = Effect.fn("ExternalBrowserInstaller.collectFiles")(function* (
  rootDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries: Array<ZipEntry> = [];
  const queue: Array<{ readonly dir: string; readonly relPrefix: string }> = [
    { dir: rootDir, relPrefix: "" },
  ];

  while (queue.length > 0) {
    const current = queue.shift()!;
    const names = yield* fs.readDirectory(current.dir).pipe(Effect.orElseSucceed(() => []));
    for (const name of [...names].sort()) {
      const abs = path.join(current.dir, name);
      const rel = current.relPrefix ? `${current.relPrefix}/${name}` : name;
      const stat = yield* fs.stat(abs).pipe(Effect.orElseSucceed(() => null));
      if (!stat) continue;
      if (stat.type === "Directory") {
        queue.push({ dir: abs, relPrefix: rel });
      } else if (stat.type === "File") {
        const data = yield* fs.readFile(abs).pipe(Effect.orElseSucceed(() => null));
        if (data) entries.push({ name: rel, data });
      }
    }
  }
  return entries;
});

const packExtensionZip = Effect.fn("ExternalBrowserInstaller.packExtensionZip")(function* (
  target: ExtensionTarget = "chromium",
) {
  const distDir = yield* resolveExtensionDistDir(target);
  if (Option.isNone(distDir)) return Option.none<Uint8Array>();
  const entries = yield* collectFiles(distDir.value);
  if (entries.length === 0) return Option.none<Uint8Array>();
  return Option.some(buildZipBuffer(entries));
});

const resolveSafeRequestOrigin = (request: HttpServerRequest.HttpServerRequest): string | null => {
  const parsed = requestUrl(request);
  if (Option.isNone(parsed)) return null;
  const forwardedProto = request.headers["x-forwarded-proto"]?.split(",")[0]?.trim();
  const forwardedHost = request.headers["x-forwarded-host"]?.split(",")[0]?.trim();
  const proto =
    forwardedProto === "https" || forwardedProto === "http"
      ? `${forwardedProto}:`
      : parsed.value.protocol;
  const host = forwardedHost && forwardedHost.length > 0 ? forwardedHost : parsed.value.host;
  const origin = `${proto}//${host}`;
  return SAFE_ORIGIN_RE.test(origin) ? origin : null;
};

const buildInstallShellScript = (origin: string): string => `#!/bin/sh
set -eu

DEST="\${T3_BROWSER_EXTENSION_DIR:-$HOME/.t3/browser-extension}"
TMP_ZIP="$(mktemp "\${TMPDIR:-/tmp}/t3-browser-extension.XXXXXX.zip")"
trap 'rm -f "$TMP_ZIP"' EXIT

echo "Downloading T3 Code browser extension from ${origin}..."
curl -fsSL "${origin}${EXTERNAL_BROWSER_EXTENSION_ZIP_ROUTE}" -o "$TMP_ZIP"

mkdir -p "$DEST"
# Extract in-place without deleting $DEST so Chromium reload keeps the same directory inode.
unzip -oq "$TMP_ZIP" -d "$DEST"

echo ""
echo "Installed T3 Code browser extension to:"
echo "  $DEST"
if command -v pbcopy >/dev/null 2>&1; then
  printf '%s' "$DEST" | pbcopy || true
  echo "(Path copied to your clipboard.)"
fi
echo ""
echo "Next:"
echo "  1. Open chrome://extensions (or your Chromium browser's Extensions page)"
echo "  2. Enable Developer mode -> click 'Load unpacked' -> select $DEST"
echo "     (On macOS: press Cmd+Shift+G in the picker and paste the path from your clipboard.)"
echo "     (If already installed from $DEST, just click Reload on the T3 Code card.)"
echo "  3. Click the T3 toolbar icon in your browser (or open ${origin}/settings/control/browser) to connect."
`;

const buildFirefoxInstallShellScript = (origin: string): string => `#!/bin/sh
set -eu

DEST="\${T3_BROWSER_FIREFOX_EXTENSION_DIR:-$HOME/.t3/browser-extension-firefox}"
TMP_ZIP="$(mktemp "\${TMPDIR:-/tmp}/t3-browser-extension-firefox.XXXXXX.zip")"
trap 'rm -f "$TMP_ZIP"' EXIT

echo "Downloading T3 Code Firefox / Zen extension from ${origin}..."
curl -fsSL "${origin}${EXTERNAL_BROWSER_FIREFOX_ZIP_ROUTE}" -o "$TMP_ZIP"

mkdir -p "$DEST"
unzip -oq "$TMP_ZIP" -d "$DEST"
cp "$TMP_ZIP" "$DEST/t3-code-firefox.xpi"

MANIFEST="$DEST/manifest.json"
echo ""
echo "Installed T3 Code Firefox / Zen extension to:"
echo "  $DEST"
echo "  XPI package: $DEST/t3-code-firefox.xpi"
if command -v pbcopy >/dev/null 2>&1; then
  printf '%s' "$MANIFEST" | pbcopy || true
  echo "(Path to manifest.json copied to your clipboard.)"
fi
echo ""
echo "Next:"
echo "  1. Open about:debugging#/runtime/this-firefox in Firefox or Zen"
echo "  2. Click 'Load Temporary Add-on...' and select:"
echo "     $MANIFEST"
echo "     (On macOS: press Cmd+Shift+G in the picker and paste from your clipboard.)"
echo "     (Or install $DEST/t3-code-firefox.xpi.)"
echo "  3. Click the T3 toolbar icon in Firefox / Zen to connect to ${origin}."
`;

const buildSafariInstallShellScript = (origin: string): string => `#!/bin/sh
set -eu

DEST="\${T3_BROWSER_SAFARI_EXTENSION_DIR:-$HOME/.t3/browser-extension-safari}"
TMP_WORK="$(mktemp -d "\${TMPDIR:-/tmp}/t3-browser-extension-safari.XXXXXX")"
trap 'rm -rf "$TMP_WORK"' EXIT
TMP_ZIP="$TMP_WORK/safari.zip"

echo "Downloading T3 Code Safari extension from ${origin}..."
curl -fsSL "${origin}${EXTERNAL_BROWSER_SAFARI_ZIP_ROUTE}" -o "$TMP_ZIP"

mkdir -p "$DEST"
unzip -oq "$TMP_ZIP" -d "$DEST"

echo ""
echo "Extracted T3 Code Safari extension files to:"
echo "  $DEST"

if [ "$(uname -s)" != "Darwin" ]; then
  echo ""
  echo "Safari WebExtensions require macOS with Xcode to build and install."
  exit 0
fi

if command -v xcrun >/dev/null 2>&1 \\
  && command -v xcodebuild >/dev/null 2>&1 \\
  && xcrun --find safari-web-extension-converter >/dev/null 2>&1 \\
  && xcodebuild -version >/dev/null 2>&1; then
  BUILD_DIR="$TMP_WORK/project"
  OUT_DIR="$TMP_WORK/out"
  mkdir -p "$BUILD_DIR" "$OUT_DIR"

  echo "Converting Safari WebExtension with Xcode..."
  xcrun safari-web-extension-converter "$DEST" \\
    --project-location "$BUILD_DIR" \\
    --app-name "T3 Code for Safari" \\
    --bundle-identifier codes.t3.safari-extension \\
    --macos-only \\
    --no-open \\
    --no-prompt \\
    --force

  XCODEPROJ="$BUILD_DIR/T3 Code for Safari/T3 Code for Safari.xcodeproj"
  if [ ! -d "$XCODEPROJ" ]; then
    XCODEPROJ="$(find "$BUILD_DIR" -maxdepth 2 -name "*.xcodeproj" | head -n1)"
  fi

  echo "Building T3 Code for Safari.app..."
  xcodebuild \\
    -project "$XCODEPROJ" \\
    -scheme "T3 Code for Safari" \\
    -configuration Release \\
    CONFIGURATION_BUILD_DIR="$OUT_DIR" \\
    CODE_SIGN_IDENTITY="-" \\
    CODE_SIGNING_REQUIRED=NO \\
    build

  APP_SRC="$OUT_DIR/T3 Code for Safari.app"
  APP_DEST="$HOME/Applications/T3 Code for Safari.app"
  mkdir -p "$HOME/Applications"
  rm -rf "$APP_DEST"
  ditto "$APP_SRC" "$APP_DEST"
  open "$APP_DEST" || true

  echo ""
  echo "Installed T3 Code for Safari.app to:"
  echo "  $APP_DEST"
  echo ""
  echo "Next:"
  echo "  1. In Safari -> Settings -> Advanced, enable \\"Show features for web developers\\" (if not already)."
  echo "  2. In Safari -> Develop -> Allow Unsigned Extensions."
  echo "  3. In Safari -> Settings -> Extensions, enable T3 Code for Safari and click Always Allow on Every Website."
  echo "  4. Click the T3 toolbar icon in Safari to connect!"
else
  echo ""
  echo "Xcode (with safari-web-extension-converter and xcodebuild) was not found."
  echo "Install Xcode from the Mac App Store, then re-run:"
  echo "  curl -fsSL ${origin}${EXTERNAL_BROWSER_SAFARI_INSTALL_SCRIPT_ROUTE} | sh"
fi
`;

const handleExtensionZip = Effect.fn("ExternalBrowserInstaller.handleExtensionZip")(function* (
  target: ExtensionTarget,
) {
  const zip = yield* packExtensionZip(target);
  if (Option.isNone(zip)) {
    return HttpServerResponse.text(
      `Browser extension bundle (${target}) not built yet. Run \`node apps/browser-extension/build.mjs\`.`,
      {
        status: 404,
        headers: {
          "Cache-Control": "no-store",
        },
      },
    );
  }
  return HttpServerResponse.uint8Array(zip.value, {
    contentType: "application/zip",
    headers: {
      "Content-Disposition": `attachment; filename="${ZIP_FILENAME_BY_TARGET[target]}"`,
      "Cache-Control": "no-store",
    },
  });
});

const handleInstallScript = Effect.fn("ExternalBrowserInstaller.handleInstallScript")(function* (
  buildScript: (origin: string) => string,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const origin = resolveSafeRequestOrigin(request);
  if (!origin) {
    return HttpServerResponse.text("Invalid request origin.", {
      status: 400,
      headers: {
        "Cache-Control": "no-store",
      },
    });
  }
  return HttpServerResponse.text(buildScript(origin), {
    contentType: "text/plain; charset=utf-8",
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
});

const execFileAsync = (
  command: string,
  args: ReadonlyArray<string>,
  timeoutMs = 120_000,
): Effect.Effect<string, ExternalBrowserError> =>
  Effect.tryPromise({
    try: () =>
      new Promise<string>((resolve, reject) => {
        NodeChildProcess.execFile(
          command,
          [...args],
          { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
          (error, stdout, stderr) => {
            if (error) {
              const detail = (stderr || stdout || error.message).trim();
              reject(new Error(detail || `${command} failed`));
              return;
            }
            resolve(stdout.trim());
          },
        );
      }),
    catch: (cause) =>
      new ExternalBrowserError({
        message: cause instanceof Error ? cause.message : String(cause),
      }),
  });

export const installExtension = Effect.fn("ExternalBrowserInstaller.installExtension")(function* (
  target: ExternalBrowserTarget,
): Effect.fn.Return<
  ExternalBrowserInstallResult,
  ExternalBrowserError,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const distDir = yield* resolveExtensionDistDir(target);
  if (Option.isNone(distDir)) {
    return yield* new ExternalBrowserError({
      message: `Browser extension bundle (${target}) is not built yet.`,
    });
  }
  const entries = yield* collectFiles(distDir.value);
  if (entries.length === 0) {
    return yield* new ExternalBrowserError({
      message: `Browser extension bundle (${target}) is empty.`,
    });
  }
  const installDir = path.join(NodeOS.homedir(), ".t3", INSTALL_DIR_NAME_BY_TARGET[target]);
  // Write files in place without removing installDir so browser reload keeps the same directory inode.
  yield* fs.makeDirectory(installDir, { recursive: true }).pipe(
    Effect.mapError(
      (cause) =>
        new ExternalBrowserError({
          message: `Could not create ${installDir}: ${String(cause)}`,
        }),
    ),
  );
  for (const entry of entries) {
    const destPath = path.join(installDir, entry.name);
    const parent = path.dirname(destPath);
    if (parent !== installDir) {
      yield* fs.makeDirectory(parent, { recursive: true }).pipe(
        Effect.mapError(
          (cause) =>
            new ExternalBrowserError({
              message: `Could not create ${parent}: ${String(cause)}`,
            }),
        ),
      );
    }
    yield* fs.writeFile(destPath, entry.data).pipe(
      Effect.mapError(
        (cause) =>
          new ExternalBrowserError({
            message: `Could not write ${destPath}: ${String(cause)}`,
          }),
      ),
    );
  }

  if (target === "firefox") {
    const zip = buildZipBuffer(entries);
    yield* fs.writeFile(path.join(installDir, "t3-code-firefox.xpi"), zip).pipe(
      Effect.mapError(
        (cause) =>
          new ExternalBrowserError({
            message: `Could not write Firefox .xpi package: ${String(cause)}`,
          }),
      ),
    );
    return {
      target,
      installDir,
      nextStep: `Open about:debugging#/runtime/this-firefox, click Load Temporary Add-on, select ${path.join(installDir, "manifest.json")}, then click the T3 toolbar icon.`,
    };
  }

  if (target === "safari") {
    const platform = yield* HostProcess.Platform;
    if (platform !== "darwin") {
      return {
        target,
        installDir,
        nextStep: `Extracted to ${installDir}. Safari WebExtensions require macOS with Xcode to build and install.`,
      };
    }
    const hasXcode = yield* execFileAsync("xcrun", [
      "--find",
      "safari-web-extension-converter",
    ]).pipe(
      Effect.flatMap(() => execFileAsync("xcodebuild", ["-version"])),
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (!hasXcode) {
      return {
        target,
        installDir,
        nextStep: `Extracted to ${installDir}. Install Xcode from the Mac App Store, then run Install again to build T3 Code for Safari.app.`,
      };
    }
    const tmpWork = yield* fs.makeTempDirectory({ prefix: "t3-safari-ext-" }).pipe(
      Effect.mapError(
        (cause) =>
          new ExternalBrowserError({
            message: `Could not create temp directory for Safari build: ${String(cause)}`,
          }),
      ),
    );
    return yield* Effect.gen(function* () {
      const buildDir = path.join(tmpWork, "project");
      const outDir = path.join(tmpWork, "out");
      yield* fs.makeDirectory(buildDir, { recursive: true }).pipe(
        Effect.mapError(
          (cause) =>
            new ExternalBrowserError({
              message: `Could not prepare build dir: ${String(cause)}`,
            }),
        ),
      );
      yield* fs
        .makeDirectory(outDir, { recursive: true })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ExternalBrowserError({ message: `Could not prepare out dir: ${String(cause)}` }),
          ),
        );
      yield* execFileAsync("xcrun", [
        "safari-web-extension-converter",
        installDir,
        "--project-location",
        buildDir,
        "--app-name",
        "T3 Code for Safari",
        "--bundle-identifier",
        "codes.t3.safari-extension",
        "--macos-only",
        "--no-open",
        "--no-prompt",
        "--force",
      ]);
      const xcodeproj = path.join(buildDir, "T3 Code for Safari", "T3 Code for Safari.xcodeproj");
      yield* execFileAsync("xcodebuild", [
        "-project",
        xcodeproj,
        "-scheme",
        "T3 Code for Safari",
        "-configuration",
        "Release",
        `CONFIGURATION_BUILD_DIR=${outDir}`,
        "CODE_SIGN_IDENTITY=-",
        "CODE_SIGNING_REQUIRED=NO",
        "build",
      ]);
      const appSrc = path.join(outDir, "T3 Code for Safari.app");
      const appsDir = path.join(NodeOS.homedir(), "Applications");
      const appDest = path.join(appsDir, "T3 Code for Safari.app");
      yield* fs.makeDirectory(appsDir, { recursive: true }).pipe(
        Effect.mapError(
          (cause) =>
            new ExternalBrowserError({
              message: `Could not create ~/Applications: ${String(cause)}`,
            }),
        ),
      );
      yield* fs.remove(appDest, { recursive: true, force: true }).pipe(Effect.ignore);
      yield* execFileAsync("ditto", [appSrc, appDest]);
      yield* execFileAsync("open", [appDest]).pipe(Effect.ignore);
      return {
        target,
        installDir,
        appPath: appDest,
        nextStep:
          "Enable Allow Unsigned Extensions in Safari Develop, turn on T3 Code for Safari in Safari Settings -> Extensions, then click the T3 toolbar icon.",
      };
    }).pipe(
      Effect.ensuring(fs.remove(tmpWork, { recursive: true, force: true }).pipe(Effect.ignore)),
    );
  }

  return {
    target,
    installDir,
    nextStep: `Open chrome://extensions (or your Chromium browser's Extensions page), enable Developer mode, click Load unpacked, select ${installDir}, then click the T3 toolbar icon.`,
  };
});

export const routeLayer = Layer.mergeAll(
  HttpRouter.add("GET", EXTERNAL_BROWSER_EXTENSION_ZIP_ROUTE, handleExtensionZip("chromium")),
  HttpRouter.add(
    "GET",
    EXTERNAL_BROWSER_INSTALL_SCRIPT_ROUTE,
    handleInstallScript(buildInstallShellScript),
  ),
  HttpRouter.add("GET", EXTERNAL_BROWSER_FIREFOX_ZIP_ROUTE, handleExtensionZip("firefox")),
  HttpRouter.add(
    "GET",
    EXTERNAL_BROWSER_FIREFOX_INSTALL_SCRIPT_ROUTE,
    handleInstallScript(buildFirefoxInstallShellScript),
  ),
  HttpRouter.add("GET", EXTERNAL_BROWSER_SAFARI_ZIP_ROUTE, handleExtensionZip("safari")),
  HttpRouter.add(
    "GET",
    EXTERNAL_BROWSER_SAFARI_INSTALL_SCRIPT_ROUTE,
    handleInstallScript(buildSafariInstallShellScript),
  ),
);
