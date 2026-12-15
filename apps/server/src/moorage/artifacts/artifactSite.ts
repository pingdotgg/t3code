import { MOORAGE_ARTIFACT_MAX_UPLOAD_BYTES } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { makeIsServerInternalPath } from "../../auth/serverInternalPaths.ts";
import { isWithinRoot } from "../../workspace/KnownWorkspaces.ts";
import { cutTitle } from "./artifactKind.ts";

/** What a website may hold, and the type each is served as: bytes are kept without a name. */
const SITE_FILE_TYPES = new Map([
  [".html", "text/html"],
  [".htm", "text/html"],
  [".css", "text/css"],
  [".js", "text/javascript"],
  [".mjs", "text/javascript"],
  [".json", "application/json"],
  [".txt", "text/plain"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".avif", "image/avif"],
  [".ico", "image/x-icon"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
  [".ttf", "font/ttf"],
  [".otf", "font/otf"],
  [".mp3", "audio/mpeg"],
  [".wav", "audio/wav"],
  [".ogg", "audio/ogg"],
  [".mp4", "video/mp4"],
  [".webm", "video/webm"],
]);

export const SITE_ENTRY = /^index\.html?$/i;
const MAX_FILES = 500;
const MAX_DEPTH = 8;
/** Folders that hold what a build or a package manager brought, never the site itself. */
const SKIPPED_FOLDERS = new Set(["node_modules"]);

export interface SiteFile {
  /** Its path in the site, with `/` between folders. */
  readonly path: string;
  readonly filePath: string;
  readonly mimeType: string;
}

/**
 * A path in a site as an address names it, or null for one that could leave it. A folder's address
 * opens its `index.html`, as a web server does.
 */
export function sitePathOf(addressPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(addressPath);
  } catch {
    return null;
  }
  const path = decoded === "" || decoded.endsWith("/") ? `${decoded}index.html` : decoded;
  if (/[\0\\]/.test(path)) return null;
  return path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..")
    ? path
    : null;
}

const titleOf = (html: string) => /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1] ?? "";

/**
 * The files of the static website in `folder`, or null when it is not one this keeps: it has to
 * stand inside the thread's workspace, start at an `index.html`, and need no server of its own (a
 * folder with a `package.json` is a project's app). Hidden files, files no browser shows and links
 * that point out of the folder are left out.
 */
export const makeReadSiteFolder = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isServerInternalPath = yield* makeIsServerInternalPath;
  return Effect.fn("ArtifactSite.readFolder")(function* (folder: string, workspaceRoot: string) {
    const realOrNull = (filePath: string) =>
      fileSystem.realPath(filePath).pipe(Effect.orElseSucceed(() => null));

    const root = yield* realOrNull(folder);
    const workspace = yield* realOrNull(workspaceRoot);
    if (root === null || workspace === null || !isWithinRoot(path, root, workspace)) return null;
    if (yield* fileSystem.exists(path.join(root, "package.json"))) return null;

    const files: Array<SiteFile> = [];
    let sizeBytes = 0;
    const walk = Effect.fnUntraced(function* (
      dir: string,
      prefix: string,
      depth: number,
    ): Effect.fn.Return<boolean, never, never> {
      const names = yield* fileSystem.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
      for (const name of names.toSorted()) {
        if (name.startsWith(".") || SKIPPED_FOLDERS.has(name)) continue;
        const real = yield* realOrNull(path.join(dir, name));
        if (real === null || !isWithinRoot(path, real, root)) continue;
        const info = yield* fileSystem.stat(real).pipe(Effect.orElseSucceed(() => null));
        if (info?.type === "Directory") {
          if (depth < MAX_DEPTH && !(yield* walk(real, `${prefix}${name}/`, depth + 1)))
            return false;
          continue;
        }
        const mimeType = SITE_FILE_TYPES.get(path.extname(name).toLowerCase());
        if (info?.type !== "File" || mimeType === undefined) continue;
        if (yield* isServerInternalPath(real)) continue;
        sizeBytes += Number(info.size);
        files.push({ path: `${prefix}${name}`, filePath: real, mimeType });
        if (files.length > MAX_FILES || sizeBytes > MOORAGE_ARTIFACT_MAX_UPLOAD_BYTES) return false;
      }
      return true;
    });
    if (!(yield* walk(root, "", 0))) return null;

    const entry = files.find((file) => SITE_ENTRY.test(file.path));
    if (entry === undefined) return null;
    const html = yield* fileSystem
      .readFileString(entry.filePath)
      .pipe(Effect.orElseSucceed(() => ""));
    return {
      entry: entry.path,
      title: cutTitle(titleOf(html), cutTitle(path.basename(root), "Website")),
      files,
    };
  });
});
