// @effect-diagnostics nodeBuiltinImport:off - readdir with file types avoids an lstat per child
import * as NodeFSP from "node:fs/promises";

import { isProjectFaviconPath } from "@t3tools/shared/projectFavicon";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

// Covers Android modules nested two folders deep (seats/android/app/src/main/res/mipmap-*).
const SCAN_MAX_DEPTH = 6;
// The user's largest Android/web monorepos read under 300 folders to that depth in ~15 ms.
const SCAN_MAX_DIRECTORIES = 400;
const SCAN_CONCURRENCY = 16;
const MANIFEST_SCAN_BYTES = 64 * 1024;
const MANIFEST_MAX_FILES = 8;

// Build output, dependencies and test material hold copies of icons or icons of other products.
const SKIPPED_DIRECTORIES = new Set([
  "__fixtures__",
  "__mocks__",
  "__snapshots__",
  "__tests__",
  "bower_components",
  "build",
  "coverage",
  "deriveddata",
  "dist",
  "e2e",
  "fixtures",
  "generated",
  "mocks",
  "node_modules",
  "out",
  "pods",
  "snapshots",
  "target",
  "temp",
  "test",
  "tests",
  "tmp",
  "vendor",
  "venv",
]);

const GENERIC_ICON_STEMS = new Set([
  "app-icon",
  "app_icon",
  "appicon",
  "apple-touch-icon",
  "favicon",
  "icon",
  "logo",
]);

const ANDROID_LAUNCHER_STEMS = new Set(["ic_launcher", "ic_launcher_round"]);
const ANDROID_DENSITIES: Readonly<Record<string, number>> = {
  ldpi: 36,
  mdpi: 48,
  hdpi: 72,
  xhdpi: 96,
  xxhdpi: 144,
  xxxhdpi: 192,
};

const MANIFEST_FILE_RE = /^(?:manifest\.json|[^/]*\.webmanifest)$/i;
// `icon-192`, `icon_512x512`, `logo@3x`: size suffixes name a rendition, not the image. Each part
// starts with a separator, so a run of digits never splits two ways.
const SIZE_SUFFIX_RE = /(?:[-_.@](?:\d+(?:x\d+)?|\dx))+$/;

/** Lower ranks win; the order says how surely an image is this project's own icon. */
const Rank = {
  NamedAfterProject: 0,
  DeclaredByManifest: 1,
  AppLauncher: 2,
  GenericName: 3,
} as const;

interface IconCandidate {
  readonly relativePath: string;
  readonly rank: (typeof Rank)[keyof typeof Rank];
  readonly depth: number;
  /** Rendered edge in pixels; vectors outrank every raster. */
  readonly quality: number;
}

const VECTOR_QUALITY = Number.MAX_SAFE_INTEGER;
const UNKNOWN_RASTER_QUALITY = 256;
// Icon containers hold several renditions; a same-named PNG beside one is the simpler serve.
const UNKNOWN_CONTAINER_QUALITY = 128;

function pixelsFromName(name: string): number | undefined {
  let best: number | undefined;
  for (const [, width, scale] of name.matchAll(/(\d+)(?:x\d+)?(?:@(\d)x)?/g)) {
    const pixels = Number(width) * (scale === undefined ? 1 : Number(scale));
    if (best === undefined || pixels > best) best = pixels;
  }
  return best;
}

function imageQuality(fileName: string): number {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".svg")) return VECTOR_QUALITY;
  return (
    pixelsFromName(fileName) ??
    (lower.endsWith(".ico") || lower.endsWith(".icns")
      ? UNKNOWN_CONTAINER_QUALITY
      : UNKNOWN_RASTER_QUALITY)
  );
}

/** `neuland-t3-pilot` names a checkout of `neuland`: every leading dash/underscore/dot run counts. */
function projectNameTokens(workspaceName: string): ReadonlySet<string> {
  const base = workspaceName.toLowerCase();
  const tokens = new Set<string>();
  for (const match of base.matchAll(/[-_.]/g)) {
    tokens.add(base.slice(0, match.index));
  }
  tokens.add(base);
  return new Set(Array.from(tokens).filter((token) => token.length >= 3));
}

function classifyImage(
  relativeDirectory: string,
  fileName: string,
  depth: number,
  projectNames: ReadonlySet<string>,
): IconCandidate | null {
  if (!isProjectFaviconPath(fileName)) return null;
  const relativePath = relativeDirectory ? `${relativeDirectory}/${fileName}` : fileName;
  const dot = fileName.lastIndexOf(".");
  const stem = (dot > 0 ? fileName.slice(0, dot) : fileName).toLowerCase();
  const directories = relativeDirectory.split("/");
  const parent = directories.at(-1)?.toLowerCase() ?? "";

  // Adaptive launcher icons are XML vectors browsers cannot draw; the density PNG/WebP is the image.
  const resourceMatch = /^(?:mipmap|drawable)-(.+)$/.exec(parent);
  if (resourceMatch && directories.at(-2) === "res") {
    if (!ANDROID_LAUNCHER_STEMS.has(stem)) return null;
    const density = resourceMatch[1]!
      .split("-")
      .find((qualifier) => qualifier in ANDROID_DENSITIES);
    return {
      relativePath,
      rank: Rank.AppLauncher,
      depth,
      quality: (density ? ANDROID_DENSITIES[density]! : 0) * (stem === "ic_launcher" ? 2 : 1),
    };
  }
  if (parent.endsWith(".appiconset")) {
    return { relativePath, rank: Rank.AppLauncher, depth, quality: imageQuality(fileName) };
  }

  const bareStem = stem.replace(SIZE_SUFFIX_RE, "");
  if (projectNames.has(bareStem)) {
    return { relativePath, rank: Rank.NamedAfterProject, depth, quality: imageQuality(fileName) };
  }
  // `opentagviewer_icon.png` at the root is the project's; deeper, such names are mostly UI glyphs.
  if (GENERIC_ICON_STEMS.has(bareStem) || (depth === 0 && /[-_](?:icon|logo)$/.test(bareStem))) {
    return { relativePath, rank: Rank.GenericName, depth, quality: imageQuality(fileName) };
  }
  return null;
}

function iconPurposeIsAny(purpose: unknown): boolean {
  return typeof purpose !== "string" || purpose.split(/\s+/).includes("any");
}

function sizesQuality(sizes: unknown, src: string): number {
  if (typeof sizes === "string") {
    if (/\bany\b/i.test(sizes)) return VECTOR_QUALITY;
    const declared = pixelsFromName(sizes);
    if (declared !== undefined) return declared;
  }
  return imageQuality(src);
}

/** Icons a web app manifest (`icons: [{ src, sizes }]`) or a browser extension manifest
 * (`icons: { "128": path }`) declares, paths as written. */
function manifestIcons(
  source: string,
): ReadonlyArray<{ readonly src: string; readonly quality: number }> {
  let manifest: unknown;
  try {
    manifest = JSON.parse(source);
  } catch {
    return [];
  }
  if (typeof manifest !== "object" || manifest === null || !("icons" in manifest)) return [];
  const icons = manifest.icons;
  if (Array.isArray(icons)) {
    return icons.flatMap((icon: unknown) => {
      if (typeof icon !== "object" || icon === null) return [];
      const { src, sizes, purpose } = icon as Record<string, unknown>;
      // Maskable and monochrome renditions carry safe-zone padding or a single colour.
      if (typeof src !== "string" || !iconPurposeIsAny(purpose)) return [];
      return [{ src, quality: sizesQuality(sizes, src) }];
    });
  }
  if (typeof icons === "object" && icons !== null) {
    return Object.entries(icons).flatMap(([size, src]) =>
      typeof src === "string" ? [{ src, quality: Number(size) || imageQuality(src) }] : [],
    );
  }
  return [];
}

/** Joins a manifest's `src` onto its folder, which a root-relative `/icon.png` also means when the
 * manifest is served from its own folder; null when it leaves the workspace. */
function manifestIconPath(manifestDirectory: string, src: string): string | null {
  const trimmed = src.trim();
  if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(trimmed)) return null;
  const clean = trimmed.split(/[?#]/, 1)[0]!;
  if (clean.includes("\0") || !isProjectFaviconPath(clean)) return null;
  const segments = manifestDirectory ? manifestDirectory.split("/") : [];
  for (const segment of clean.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment !== "..") segments.push(segment);
    else if (segments.pop() === undefined) return null;
  }
  return segments.length > 0 ? segments.join("/") : null;
}

const readDirectory = (absolutePath: string) =>
  // An unreadable folder holds no icon we could serve; the scan goes on with its siblings.
  Effect.promise(() => NodeFSP.readdir(absolutePath, { withFileTypes: true }).catch(() => []));

/**
 * Workspace-relative paths of images that look like the project's own icon, best first.
 * Reads at most {@link SCAN_MAX_DIRECTORIES} folders breadth-first, never follows symlinks, and
 * skips hidden, build, dependency and test folders.
 */
export const scanWorkspaceIcons = Effect.fn("ProjectFaviconResolver.scanWorkspaceIcons")(function* (
  workspaceRoot: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projectNames = projectNameTokens(path.basename(workspaceRoot));
  // A manifest that vanished or cannot be read declares nothing.
  const readManifestHead = (relativePath: string) =>
    fileSystem.open(path.join(workspaceRoot, relativePath), { flag: "r" }).pipe(
      Effect.flatMap((file) => file.readAlloc(MANIFEST_SCAN_BYTES)),
      Effect.scoped,
      Effect.map(
        Option.match({ onNone: () => "", onSome: (bytes) => new TextDecoder().decode(bytes) }),
      ),
      Effect.orElseSucceed(() => ""),
    );
  const candidates: IconCandidate[] = [];
  const manifests: Array<{ readonly relativePath: string; readonly depth: number }> = [];
  let level: ReadonlyArray<string> = [""];
  let directoriesRead = 0;

  for (let depth = 0; depth <= SCAN_MAX_DEPTH && level.length > 0; depth += 1) {
    const batch = level.slice(0, SCAN_MAX_DIRECTORIES - directoriesRead);
    directoriesRead += batch.length;
    const listings = yield* Effect.forEach(
      batch,
      (relativeDirectory) =>
        readDirectory(path.join(workspaceRoot, relativeDirectory)).pipe(
          Effect.map((entries) => ({ relativeDirectory, entries })),
        ),
      { concurrency: SCAN_CONCURRENCY },
    );
    const next: string[] = [];
    for (const { relativeDirectory, entries } of listings) {
      for (const entry of entries) {
        const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          const name = entry.name.toLowerCase();
          const skipped =
            (name.startsWith(".") && name !== ".github") ||
            SKIPPED_DIRECTORIES.has(name) ||
            name.endsWith("-snapshots");
          if (!skipped) next.push(relativePath);
        } else if (entry.isFile()) {
          if (MANIFEST_FILE_RE.test(entry.name)) {
            manifests.push({ relativePath, depth });
            continue;
          }
          const candidate = classifyImage(relativeDirectory, entry.name, depth, projectNames);
          if (candidate) candidates.push(candidate);
        }
      }
    }
    if (directoriesRead >= SCAN_MAX_DIRECTORIES) break;
    level = next;
  }

  const declared = yield* Effect.forEach(
    manifests.slice(0, MANIFEST_MAX_FILES),
    ({ relativePath, depth }) =>
      readManifestHead(relativePath).pipe(
        Effect.map((source) =>
          manifestIcons(source).flatMap(({ src, quality }): IconCandidate[] => {
            const iconPath = manifestIconPath(
              relativePath.slice(0, Math.max(0, relativePath.lastIndexOf("/"))),
              src,
            );
            return iconPath
              ? [{ relativePath: iconPath, rank: Rank.DeclaredByManifest, depth, quality }]
              : [];
          }),
        ),
      ),
    { concurrency: SCAN_CONCURRENCY },
  );

  return [...candidates, ...declared.flat()]
    .toSorted((a, b) => a.rank - b.rank || a.depth - b.depth || b.quality - a.quality)
    .map((candidate) => candidate.relativePath);
});
