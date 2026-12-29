// oxlint-disable effecttsgo/global-fetch, effecttsgo/global-timers -- Plain-promise browser clients call this; it is not an Effect service.
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import JSZip from "jszip";
import { parse, type ParseError } from "jsonc-parser";
import { mSource, msg } from "gt-i18n";
import type { M, Msg } from "gt-i18n";

import { themeIdFromName } from "./themeFile.ts";
import type { ThemeDefinition } from "./themePalettes.ts";
import {
  isVsCodeThemeFile,
  numberedThemeName,
  pairVsCodeThemes,
  parseVsCodeThemeFile,
  resolveThemeLabelCollisions,
  truncateThemeName,
} from "./vscodeThemeImport.ts";
import { localizedError } from "./themeColors.ts";

const OPEN_VSX_SEARCH_URL = "https://open-vsx.org/api/-/search";
const MAX_VSIX_BYTES = 20 * 1024 * 1024;
const MAX_SEARCH_BYTES = 512 * 1024;
const MAX_DETAIL_BYTES = 256 * 1024;
const MAX_MANIFEST_BYTES = 256 * 1024;
const SEARCH_REQUEST_TIMEOUT_MS = 10_000;
const MAX_THEME_BYTES = 256 * 1024;
const MAX_ZIP_ENTRIES = 5_000;
const MAX_UNCOMPRESSED_BYTES = 100 * 1024 * 1024;
const MAX_COMPRESSION_RATIO = 200;
const MAX_THEMES_PER_EXTENSION = 40;
const MAX_INCLUDE_DEPTH = 8;
const MAX_PACKAGE_PATH_LENGTH = 1_024;
const MAX_COLOR_VALUE_LENGTH = 128;
const MAX_TOKEN_COLOR_RULES = 2_000;
const MAX_RESOLVED_THEME_FILES = MAX_THEMES_PER_EXTENSION * MAX_INCLUDE_DEPTH;
const SUPPORTED_LICENSES = new Set([
  "0BSD",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "CC0-1.0",
  "ISC",
  "MIT",
  "MPL-2.0",
  "Unlicense",
]);
const USED_WORKBENCH_COLORS = new Set([
  "activityBar.background",
  "activityBarBadge.background",
  "badge.background",
  "button.background",
  "button.foreground",
  "button.hoverBackground",
  "contrastBorder",
  "descriptionForeground",
  "disabledForeground",
  "dropdown.background",
  "dropdown.border",
  "editor.background",
  "editor.foreground",
  "editor.findMatchBackground",
  "editor.findMatchForeground",
  "editor.findMatchHighlightBackground",
  "editor.findMatchHighlightForeground",
  "editor.selectionBackground",
  "editorCursor.foreground",
  "editorError.foreground",
  "editorGroup.border",
  "editorPane.background",
  "editorWarning.foreground",
  "editorWidget.background",
  "errorForeground",
  "focusBorder",
  "foreground",
  "input.background",
  "input.border",
  "input.placeholderForeground",
  "list.activeSelectionBackground",
  "list.hoverBackground",
  "list.inactiveSelectionBackground",
  "menu.background",
  "panel.background",
  "panel.border",
  "progressBar.background",
  "quickInput.background",
  "scrollbarSlider.background",
  "sideBar.background",
  "sideBar.border",
  "sideBar.foreground",
  "terminal.background",
  "terminal.foreground",
  "terminal.selectionBackground",
  "terminalCursor.foreground",
  "textCodeBlock.background",
  "textLink.foreground",
]);

export type OpenVsxThemeSort = "downloadCount" | "rating" | "timestamp" | "relevance";

export type OpenVsxThemeExtension = {
  id: string;
  collectionId: string;
  name: string;
  publisher: string;
  description: string;
  downloadCount: number;
  iconUrl: string | null;
  sourceUrl: string | null;
  manifestUrl: string;
  sha256Url: string;
  vsixUrl: string;
  version: string;
  license: string;
};

export type OpenVsxThemeSearchOptions = {
  signal?: AbortSignal;
  sortBy?: OpenVsxThemeSort;
  /** Resolves error text when it is thrown; defaults to English. */
  resolve?: M;
};

type ThemeContribution = { label?: unknown; uiTheme?: unknown; path?: unknown };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function shortHash(value: string): string {
  return [...sha256(new TextEncoder().encode(value))]
    .slice(0, 6)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function openVsxThemeId(extensionId: string, source: string): string {
  return `ovx-theme-${shortHash(`${extensionId}:${source}`)}`;
}

function openVsxCollectionId(extensionId: string): string {
  const normalized = `open-vsx:${extensionId.toLowerCase()}`;
  return /^[a-z0-9][a-z0-9.:-]{0,127}$/.test(normalized)
    ? normalized
    : `open-vsx:${shortHash(extensionId)}`;
}

function trustedOpenVsxUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname.toLowerCase() === "open-vsx.org"
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}

function publicSourceUrl(value: unknown): string | null {
  const rawValue =
    typeof value === "string"
      ? value
      : isRecord(value) && typeof value.url === "string"
        ? value.url
        : null;
  if (!rawValue) return null;
  try {
    const url = new URL(rawValue);
    return url.protocol === "https:" && !url.username && !url.password ? url.toString() : null;
  } catch {
    return null;
  }
}

function themeContributions(manifest: Record<string, unknown>): ThemeContribution[] {
  const contributes = isRecord(manifest.contributes) ? manifest.contributes : null;
  return Array.isArray(contributes?.themes)
    ? (contributes.themes.filter(isRecord) as ThemeContribution[])
    : [];
}

function manifestLicenseMatches(manifest: Record<string, unknown>, license: string): boolean {
  return (
    typeof manifest.license === "string" &&
    manifest.license.trim().toLowerCase() === license.toLowerCase()
  );
}

function extensionFromDetail(value: unknown, resolve: M): OpenVsxThemeExtension | null {
  if (!isRecord(value) || !isRecord(value.files)) {
    throw localizedError(resolve, msg("Open VSX returned malformed theme details."));
  }
  const namespace = typeof value.namespace === "string" ? value.namespace.trim() : "";
  const extensionName = typeof value.name === "string" ? value.name.trim() : "";
  const displayName =
    (typeof value.displayName === "string" ? value.displayName.trim() : "") || extensionName;
  const version = typeof value.version === "string" ? value.version.trim() : "";
  const license = typeof value.license === "string" ? value.license.trim() : "";
  const manifestUrl = trustedOpenVsxUrl(value.files.manifest);
  const sha256Url = trustedOpenVsxUrl(value.files.sha256);
  const vsixUrl = trustedOpenVsxUrl(value.files.download);
  if (!namespace || !extensionName || !version || !manifestUrl || !sha256Url || !vsixUrl) {
    throw localizedError(resolve, msg("Open VSX returned malformed theme details."));
  }
  if (!SUPPORTED_LICENSES.has(license)) return null;
  const id = `${namespace}.${extensionName}`;
  return {
    id,
    collectionId: openVsxCollectionId(id),
    name: displayName,
    publisher: namespace,
    description: typeof value.description === "string" ? value.description : "",
    downloadCount:
      typeof value.downloadCount === "number" && Number.isFinite(value.downloadCount)
        ? value.downloadCount
        : 0,
    iconUrl: trustedOpenVsxUrl(value.files.icon),
    sourceUrl:
      publicSourceUrl(value.repository) ??
      publicSourceUrl(value.homepage) ??
      publicSourceUrl(value.url),
    manifestUrl,
    sha256Url,
    vsixUrl,
    version,
    license,
  };
}

async function withSearchTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  resolve: M,
  parentSignal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (parentSignal?.aborted) abort();
  else parentSignal?.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(abort, SEARCH_REQUEST_TIMEOUT_MS);
  try {
    return await operation(controller.signal);
  } catch (cause) {
    if (controller.signal.aborted && !parentSignal?.aborted) {
      throw localizedError(resolve, msg("Open VSX took too long to respond."), { cause });
    }
    throw cause;
  } finally {
    clearTimeout(timeout);
    parentSignal?.removeEventListener("abort", abort);
  }
}

export async function searchOpenVsxThemes(
  query: string,
  { signal, sortBy = "downloadCount", resolve = mSource }: OpenVsxThemeSearchOptions = {},
): Promise<OpenVsxThemeExtension[]> {
  const searchText = query.trim();
  if (!searchText) return [];
  const url = new URL(OPEN_VSX_SEARCH_URL);
  url.searchParams.set("query", searchText);
  url.searchParams.set("category", "Themes");
  url.searchParams.set("sortBy", sortBy);
  url.searchParams.set("sortOrder", "desc");
  url.searchParams.set("size", "16");
  const value = await withSearchTimeout(
    async (requestSignal) => {
      const response = await fetch(url, { signal: requestSignal });
      if (!response.ok)
        throw localizedError(resolve, msg("Open VSX search is unavailable right now."));
      const searchBytes = await readCappedResponse(
        response,
        MAX_SEARCH_BYTES,
        resolve,
        msg("Open VSX returned an unexpectedly large response."),
      );
      try {
        return JSON.parse(new TextDecoder().decode(searchBytes)) as unknown;
      } catch {
        throw localizedError(resolve, msg("Open VSX returned an unreadable response."));
      }
    },
    resolve,
    signal,
  );
  if (!isRecord(value) || !Array.isArray(value.extensions)) {
    throw localizedError(resolve, msg("Open VSX returned an unreadable search response."));
  }
  const identities = value.extensions.flatMap((candidate): Array<[string, string]> => {
    if (!isRecord(candidate)) return [];
    const namespace = typeof candidate.namespace === "string" ? candidate.namespace : "";
    const name = typeof candidate.name === "string" ? candidate.name : "";
    return namespace && name ? [[namespace, name]] : [];
  });
  const details = await Promise.allSettled(
    identities.slice(0, 16).map(([namespace, name]) =>
      withSearchTimeout(
        async (requestSignal) => {
          const detailUrl = `https://open-vsx.org/api/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}`;
          const detailResponse = await fetch(detailUrl, { signal: requestSignal });
          if (!detailResponse.ok)
            throw localizedError(resolve, msg("Open VSX theme details are unavailable."));
          const detailBytes = await readCappedResponse(
            detailResponse,
            MAX_DETAIL_BYTES,
            resolve,
            msg("Open VSX returned an unexpectedly large detail response."),
          );
          try {
            const extension = extensionFromDetail(
              JSON.parse(new TextDecoder().decode(detailBytes)),
              resolve,
            );
            if (!extension) return null;
            const [manifestResponse, packageResponse] = await Promise.all([
              fetch(extension.manifestUrl, { signal: requestSignal }),
              fetch(extension.vsixUrl, { method: "HEAD", signal: requestSignal }),
            ]);
            if (!manifestResponse.ok) throw new Error("manifest unavailable");
            if (!packageResponse.ok) return null;
            const packageLength = Number(packageResponse.headers.get("content-length"));
            if (Number.isFinite(packageLength) && packageLength > MAX_VSIX_BYTES) {
              return null;
            }
            const manifestBytes = await readCappedResponse(
              manifestResponse,
              MAX_MANIFEST_BYTES,
              resolve,
              msg("Open VSX returned an unexpectedly large manifest."),
            );
            const manifest = parseJsoncObject(
              new TextDecoder().decode(manifestBytes),
              resolve(msg("Extension manifest")),
              resolve,
            );
            return themeContributions(manifest).length > 0 &&
              manifestLicenseMatches(manifest, extension.license)
              ? extension
              : null;
          } catch {
            throw localizedError(resolve, msg("Open VSX returned unreadable theme details."));
          }
        },
        resolve,
        signal,
      ),
    ),
  );
  if (signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
  const completedDetails = details.filter((result) => result.status === "fulfilled");
  if (identities.length > 0 && completedDetails.length === 0) {
    throw localizedError(resolve, msg("Open VSX theme details are unavailable right now."));
  }
  return completedDetails.flatMap((result) => (result.value ? [result.value] : [])).slice(0, 8);
}

function parseJsoncObject(
  source: string,
  description: string,
  resolve: M,
): Record<string, unknown> {
  const errors: ParseError[] = [];
  const value: unknown = parse(source, errors, { allowTrailingComma: true });
  if (errors.length > 0 || !isRecord(value))
    throw localizedError(resolve, msg`${{ description }} is not valid JSON.`);
  return value;
}

function sanitizeThemeObject(value: Record<string, unknown>): Record<string, unknown> {
  const colors: Record<string, string> = {};
  if (isRecord(value.colors)) {
    for (const [key, color] of Object.entries(value.colors)) {
      if (
        USED_WORKBENCH_COLORS.has(key) &&
        typeof color === "string" &&
        color.length <= MAX_COLOR_VALUE_LENGTH
      ) {
        colors[key] = color;
      }
    }
  }
  return {
    ...(typeof value.include === "string" ? { include: value.include } : {}),
    colors,
    ...(Array.isArray(value.tokenColors)
      ? { tokenColors: value.tokenColors.slice(0, MAX_TOKEN_COLOR_RULES) }
      : typeof value.tokenColors === "string" && value.tokenColors.trim()
        ? { tokenColors: value.tokenColors }
        : {}),
  };
}

function plistValue(element: Element): unknown {
  const children = [...element.children];
  switch (element.tagName) {
    case "dict": {
      const entries: Record<string, unknown> = {};
      for (let index = 0; index + 1 < children.length; index += 2) {
        const key = children[index]!;
        if (key.tagName === "key")
          entries[key.textContent ?? ""] = plistValue(children[index + 1]!);
      }
      return entries;
    }
    case "array":
      return children.map(plistValue);
    case "string":
      return element.textContent ?? "";
    default:
      return undefined;
  }
}

const TEXTMATE_THEME_COLORS = [
  ["background", "editor.background"],
  ["foreground", "editor.foreground"],
  ["caret", "editorCursor.foreground"],
  ["selection", "editor.selectionBackground"],
] as const;

const TEXTMATE_HEX_COLOR = /^#?(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

function isTextMateThemeSource(path: string, source: string): boolean {
  return (
    /\.(?:tmtheme|plist)$/i.test(path) ||
    /^<(?:\?xml|!DOCTYPE\s+plist|plist)\b/i.test(source.trimStart())
  );
}

function isBlankScope(value: unknown): boolean {
  return value == null || (typeof value === "string" && !value.replaceAll(",", "").trim());
}

function isUnscopedTextMateRule(rule: Record<string, unknown>): boolean {
  const { scope } = rule;
  return isBlankScope(scope) || (Array.isArray(scope) && scope.every(isBlankScope));
}

function extractTextMateColors(tokenColors: ReadonlyArray<unknown>): Record<string, string> {
  const colors: Record<string, string> = {};
  for (const rule of tokenColors) {
    if (!isRecord(rule) || !isUnscopedTextMateRule(rule) || !isRecord(rule.settings)) continue;
    for (const [textMateKey, workbenchKey] of TEXTMATE_THEME_COLORS) {
      const raw = rule.settings[textMateKey];
      if (typeof raw !== "string" || raw.length > MAX_COLOR_VALUE_LENGTH) continue;
      const trimmed = raw.trim();
      if (TEXTMATE_HEX_COLOR.test(trimmed)) colors[workbenchKey] = trimmed;
    }
  }
  return colors;
}

function parseTextMateTokenColors(source: string): unknown[] {
  const document = new DOMParser().parseFromString(source.trimStart(), "application/xml");
  const root = document.querySelector("parsererror")
    ? null
    : document.documentElement.tagName === "plist"
      ? document.documentElement.firstElementChild
      : null;
  const theme = root ? plistValue(root) : null;
  if (!isRecord(theme) || !Array.isArray(theme.settings)) {
    throw new Error("not a TextMate theme");
  }
  return theme.settings.slice(0, MAX_TOKEN_COLOR_RULES);
}

function normalizePackagePath(path: string, resolve: M, relativeTo = "extension/"): string {
  if (
    path.length > MAX_PACKAGE_PATH_LENGTH ||
    path.includes("\0") ||
    path.startsWith("/") ||
    /^[a-zA-Z]:/.test(path)
  ) {
    throw localizedError(resolve, msg("Theme path is not a safe relative package path."));
  }
  const normalizedInput = path.replaceAll("\\", "/");
  const baseSegments = relativeTo.split("/").slice(0, -1);
  const segments = baseSegments;
  for (const segment of normalizedInput.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (segments.length <= 1)
        throw localizedError(resolve, msg("Theme path escapes the extension package."));
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  if (segments[0] !== "extension") segments.unshift("extension");
  return segments.join("/");
}

function contributionType(uiTheme: unknown): string | null {
  if (uiTheme === "vs") return "light";
  if (uiTheme === "vs-dark") return "dark";
  if (uiTheme === "hc-black" || uiTheme === "hc-light") return uiTheme;
  return null;
}

type ZipEntrySizes = {
  uncompressedSize?: unknown;
};

type InspectableZipObject = JSZip.JSZipObject & {
  _data?: ZipEntrySizes;
  unsafeOriginalName?: string;
  internalStream?: (type: "uint8array") => JSZip.JSZipStreamHelper<Uint8Array>;
};

const extensionPackageErrors = new WeakSet<Error>();

function extensionPackageError(resolve: M, message: string | Msg): Error {
  const error = localizedError(resolve, message);
  extensionPackageErrors.add(error);
  return error;
}

function inspectZipDirectory(bytes: Uint8Array, resolve: M): Uint8Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const minimumOffset = Math.max(0, bytes.byteLength - 65_557);
  let endOffset = bytes.byteLength - 22;
  while (
    endOffset >= minimumOffset &&
    (view.getUint32(endOffset, true) !== 0x06054b50 ||
      endOffset + 22 + view.getUint16(endOffset + 20, true) !== bytes.byteLength)
  ) {
    endOffset -= 1;
  }
  if (endOffset < minimumOffset)
    throw extensionPackageError(resolve, msg("That extension package has no ZIP directory."));

  const directorySize = view.getUint32(endOffset + 12, true);
  const directoryOffset = view.getUint32(endOffset + 16, true);
  const directoryEnd = directoryOffset + directorySize;
  if (directoryEnd !== endOffset || directoryEnd > bytes.byteLength) {
    throw extensionPackageError(
      resolve,
      msg("That extension package has an invalid ZIP directory."),
    );
  }

  let entryCount = 0;
  let totalUncompressed = 0;
  let offset = directoryOffset;
  while (offset < directoryEnd) {
    if (offset + 46 > directoryEnd || view.getUint32(offset, true) !== 0x02014b50) {
      throw extensionPackageError(
        resolve,
        msg("That extension package has an invalid ZIP directory."),
      );
    }
    entryCount += 1;
    if (entryCount > MAX_ZIP_ENTRIES) {
      throw extensionPackageError(resolve, msg("That extension package has too many files."));
    }
    const compressed = view.getUint32(offset + 20, true);
    const uncompressed = view.getUint32(offset + 24, true);
    if (compressed === 0xffffffff || uncompressed === 0xffffffff) {
      throw extensionPackageError(
        resolve,
        msg("That extension package has unsupported ZIP64 metadata."),
      );
    }
    totalUncompressed += uncompressed;
    if (totalUncompressed > MAX_UNCOMPRESSED_BYTES) {
      throw extensionPackageError(
        resolve,
        msg("That extension package expands beyond the safe import limit."),
      );
    }
    if (
      uncompressed > 0 &&
      (compressed === 0 || uncompressed / compressed > MAX_COMPRESSION_RATIO)
    ) {
      throw extensionPackageError(
        resolve,
        msg("That extension package has an unsafe compression ratio."),
      );
    }
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    offset += 46 + nameLength + extraLength + commentLength;
  }
  if (offset !== directoryEnd)
    throw extensionPackageError(
      resolve,
      msg("That extension package has an invalid ZIP directory."),
    );

  const commentLength = view.getUint16(endOffset + 20, true);
  if (commentLength === 0) return bytes;

  // Strip ZIP comments; JSZip can mistake EOCD-like comment bytes for the real record.
  const withoutComment = bytes.slice(0, endOffset + 22);
  withoutComment[endOffset + 20] = 0;
  withoutComment[endOffset + 21] = 0;
  return withoutComment;
}

function inspectZip(zip: JSZip, resolve: M): void {
  const entries = Object.values(zip.files) as InspectableZipObject[];
  if (entries.length > MAX_ZIP_ENTRIES)
    throw extensionPackageError(resolve, msg("That extension package has too many files."));

  for (const entry of entries) {
    if (entry.unsafeOriginalName) normalizePackagePath(entry.unsafeOriginalName, resolve);
  }
}

async function readZipText(
  zip: JSZip,
  path: string,
  description: string,
  resolve: M,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  const file = zip.file(path) as InspectableZipObject | null;
  if (!file)
    throw localizedError(resolve, msg`${{ description }} is missing from the extension package.`);
  if (typeof file._data?.uncompressedSize !== "number" || !file.internalStream) {
    throw localizedError(resolve, msg`${{ description }} has unreadable size metadata.`);
  }
  if (file._data.uncompressedSize > MAX_THEME_BYTES) {
    throw localizedError(resolve, msg`${{ description }} is too large.`);
  }

  return new Promise((resolvePromise, reject) => {
    const chunks: Uint8Array[] = [];
    let byteLength = 0;
    let settled = false;
    const stream = file.internalStream!("uint8array");
    const cleanup = () => signal?.removeEventListener("abort", handleAbort);
    const handleAbort = () => {
      if (settled) return;
      settled = true;
      stream.pause();
      cleanup();
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", handleAbort, { once: true });
    stream
      .on("data", (chunk) => {
        if (settled) return;
        byteLength += chunk.byteLength;
        if (byteLength > MAX_THEME_BYTES) {
          settled = true;
          stream.pause();
          cleanup();
          reject(localizedError(resolve, msg`${{ description }} is too large.`));
          return;
        }
        chunks.push(chunk);
      })
      .on("error", (cause) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(cause);
      })
      .on("end", () => {
        if (settled) return;
        settled = true;
        cleanup();
        const bytes = new Uint8Array(byteLength);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        resolvePromise(new TextDecoder().decode(bytes));
      })
      .resume();
  });
}

async function loadThemeObject(
  zip: JSZip,
  path: string,
  cache: Map<string, Record<string, unknown>>,
  textMateCache: Map<string, unknown[]>,
  budget: { files: number },
  resolve: M,
  ancestors: ReadonlySet<string> = new Set(),
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  signal?.throwIfAborted();
  if (ancestors.size >= MAX_INCLUDE_DEPTH)
    throw localizedError(resolve, msg("Theme includes are nested too deeply."));
  if (ancestors.has(path)) throw localizedError(resolve, msg("Theme includes contain a cycle."));
  const cached = cache.get(path);
  if (cached) return cached;
  const cacheTextMateTheme = (tokenColors: unknown[]) => {
    const themeObject = { colors: extractTextMateColors(tokenColors), tokenColors };
    cache.set(path, themeObject);
    return themeObject;
  };
  const cachedTextMate = textMateCache.get(path);
  if (cachedTextMate) return cacheTextMateTheme(cachedTextMate);
  budget.files += 1;
  if (budget.files > MAX_RESOLVED_THEME_FILES) {
    throw localizedError(resolve, msg("That extension references too many theme files."));
  }

  const source = await readZipText(zip, path, path, resolve, signal);
  if (isTextMateThemeSource(path, source)) {
    const tokenColors = parseTextMateTokenColors(source);
    textMateCache.set(path, tokenColors);
    return cacheTextMateTheme(tokenColors);
  }

  const value = sanitizeThemeObject(parseJsoncObject(source, path, resolve));
  if (typeof value.tokenColors === "string") {
    const tokenColorsPath = normalizePackagePath(value.tokenColors, resolve, path);
    let tokenColors = textMateCache.get(tokenColorsPath);
    if (!tokenColors) {
      budget.files += 1;
      if (budget.files > MAX_RESOLVED_THEME_FILES) {
        throw localizedError(resolve, msg("That extension references too many theme files."));
      }
      tokenColors = parseTextMateTokenColors(
        await readZipText(zip, tokenColorsPath, tokenColorsPath, resolve, signal),
      );
      textMateCache.set(tokenColorsPath, tokenColors);
    }
    value.tokenColors = tokenColors;
    // VS Code applies a TextMate file's unscoped background, foreground,
    // caret, and selection colors after this file's own workbench colors.
    value.colors = {
      ...(isRecord(value.colors) ? value.colors : {}),
      ...extractTextMateColors(tokenColors),
    };
  }
  if (typeof value.include !== "string") {
    cache.set(path, value);
    return value;
  }

  const includePath = normalizePackagePath(value.include, resolve, path);
  const nextAncestors = new Set(ancestors);
  nextAncestors.add(path);
  const base = await loadThemeObject(
    zip,
    includePath,
    cache,
    textMateCache,
    budget,
    resolve,
    nextAncestors,
    signal,
  );
  const resolved = {
    ...base,
    ...value,
    colors: {
      ...(isRecord(base.colors) ? base.colors : {}),
      ...(isRecord(value.colors) ? value.colors : {}),
    },
    // Later rules win ties, so the including theme's rules follow its base's.
    tokenColors: [base.tokenColors, value.tokenColors].flatMap((rules) =>
      Array.isArray(rules) ? rules : [],
    ),
  };
  cache.set(path, resolved);
  return resolved;
}

async function readCappedResponse(
  response: Response,
  limit: number,
  resolve: M,
  tooLargeMessage: string | Msg,
): Promise<Uint8Array<ArrayBuffer>> {
  const contentLength = response.headers.get("content-length");
  if (contentLength && Number(contentLength) > limit)
    throw localizedError(resolve, tooLargeMessage);
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > limit) throw localizedError(resolve, tooLargeMessage);
    return bytes;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      byteLength += value.byteLength;
      if (byteLength > limit) {
        await reader.cancel();
        throw localizedError(resolve, tooLargeMessage);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const result = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

async function fetchPackage(url: string, resolve: M, signal?: AbortSignal) {
  const response = await fetch(url, signal ? { signal } : {});
  if (!response.ok)
    throw localizedError(resolve, msg("That Open VSX theme could not be downloaded."));
  return readCappedResponse(
    response,
    MAX_VSIX_BYTES,
    resolve,
    msg("That theme extension is too large to import safely."),
  );
}

export async function importOpenVsxThemeExtension(
  extension: OpenVsxThemeExtension,
  signal?: AbortSignal,
  resolve: M = mSource,
): Promise<ReadonlyArray<ThemeDefinition>> {
  const manifestResponse = await fetch(extension.manifestUrl, signal ? { signal } : {});
  if (!manifestResponse.ok)
    throw localizedError(resolve, msg("That Open VSX extension has no readable manifest."));
  const manifestBytes = await readCappedResponse(
    manifestResponse,
    MAX_MANIFEST_BYTES,
    resolve,
    msg("That Open VSX extension manifest is too large."),
  );
  const manifest = parseJsoncObject(
    new TextDecoder().decode(manifestBytes),
    resolve(msg("Extension manifest")),
    resolve,
  );
  const advertisedContributions = themeContributions(manifest);
  if (advertisedContributions.length === 0) {
    throw localizedError(resolve, msg("That extension does not contain color themes."));
  }
  if (advertisedContributions.length > MAX_THEMES_PER_EXTENSION) {
    throw localizedError(
      resolve,
      msg("That extension contains too many color themes to import safely."),
    );
  }

  const packageBytes = await fetchPackage(extension.vsixUrl, resolve, signal);
  signal?.throwIfAborted();
  const checksumResponse = await fetch(extension.sha256Url, signal ? { signal } : {});
  if (!checksumResponse.ok)
    throw localizedError(resolve, msg("That Open VSX theme has no readable checksum."));
  const expectedChecksum = new TextDecoder()
    .decode(
      await readCappedResponse(
        checksumResponse,
        256,
        resolve,
        msg("That Open VSX checksum response is invalid."),
      ),
    )
    .trim()
    .split(/\s+/)[0];
  if (!expectedChecksum || !/^[a-f\d]{64}$/i.test(expectedChecksum)) {
    throw localizedError(resolve, msg("That Open VSX theme has an invalid checksum."));
  }
  // Web Crypto is absent on plain-http remote origins and React Native.
  const subtle = (globalThis as { crypto?: { subtle?: SubtleCrypto } }).crypto?.subtle;
  signal?.throwIfAborted();
  const actualDigest =
    subtle !== undefined
      ? new Uint8Array(await subtle.digest("SHA-256", packageBytes))
      : sha256(packageBytes);
  signal?.throwIfAborted();
  if (bytesToHex(actualDigest) !== expectedChecksum.toLowerCase()) {
    throw localizedError(resolve, msg("That Open VSX theme failed its integrity check."));
  }
  let zip: JSZip;
  try {
    const inspectedPackageBytes = inspectZipDirectory(packageBytes, resolve);
    zip = await JSZip.loadAsync(inspectedPackageBytes);
    signal?.throwIfAborted();
    inspectZip(zip, resolve);
  } catch (cause) {
    if (signal?.aborted) signal.throwIfAborted();
    if (cause instanceof Error && extensionPackageErrors.has(cause)) throw cause;
    throw localizedError(resolve, msg("That Open VSX extension package could not be opened."), {
      cause,
    });
  }

  const packagedManifest = parseJsoncObject(
    await readZipText(
      zip,
      "extension/package.json",
      resolve(msg("Extension manifest")),
      resolve,
      signal,
    ),
    resolve(msg("Extension manifest")),
    resolve,
  );
  if (
    typeof packagedManifest.publisher !== "string" ||
    packagedManifest.publisher.toLowerCase() !== extension.publisher.toLowerCase() ||
    typeof packagedManifest.name !== "string" ||
    `${packagedManifest.publisher}.${packagedManifest.name}`.toLowerCase() !==
      extension.id.toLowerCase() ||
    packagedManifest.version !== extension.version
  ) {
    throw localizedError(
      resolve,
      msg("That extension package does not match the selected Open VSX theme."),
    );
  }
  if (!manifestLicenseMatches(packagedManifest, extension.license)) {
    throw localizedError(
      resolve,
      msg("That extension package does not match its advertised license."),
    );
  }
  const contributions = themeContributions(packagedManifest);
  if (contributions.length === 0)
    throw localizedError(resolve, msg("That extension does not contain color themes."));
  if (contributions.length > MAX_THEMES_PER_EXTENSION) {
    throw localizedError(
      resolve,
      msg("That extension contains too many color themes to import safely."),
    );
  }

  const parsed: Array<{ theme: ThemeDefinition; sourceName: string; sourcePath: string }> = [];
  const failures: string[] = [];
  const themeCache = new Map<string, Record<string, unknown>>();
  const textMateCache = new Map<string, unknown[]>();
  const themeBudget = { files: 0 };
  for (const contribution of contributions) {
    signal?.throwIfAborted();
    if (typeof contribution.path !== "string") {
      failures.push("theme path is missing");
      continue;
    }
    try {
      const path = normalizePackagePath(contribution.path, resolve);
      const themeValue = await loadThemeObject(
        zip,
        path,
        themeCache,
        textMateCache,
        themeBudget,
        resolve,
        new Set(),
        signal,
      );
      const type = contributionType(contribution.uiTheme);
      const label =
        typeof contribution.label === "string" && contribution.label.trim()
          ? contribution.label.trim()
          : extension.name;
      const decorated = {
        ...themeValue,
        displayName: label,
        ...(type ? { type } : {}),
      };
      if (!isVsCodeThemeFile(decorated)) throw new Error("not a VS Code color theme");
      parsed.push({
        theme: parseVsCodeThemeFile(decorated, resolve),
        sourceName: path.split("/").at(-1)!,
        sourcePath: path,
      });
    } catch (cause) {
      signal?.throwIfAborted();
      failures.push(cause instanceof Error ? cause.message : "theme could not be read");
    }
  }
  if (failures.length > 0) {
    throw localizedError(
      resolve,
      msg("One or more color themes in that extension could not be imported safely."),
    );
  }
  if (parsed.length === 0) {
    throw localizedError(resolve, msg("That extension has no compatible color themes."));
  }
  const extensionId = extension.id.toLowerCase();
  const sourcePathCounts = new Map<string, number>();
  for (const { sourcePath } of parsed) {
    sourcePathCounts.set(sourcePath, (sourcePathCounts.get(sourcePath) ?? 0) + 1);
  }
  const sourcePathOccurrences = new Map<string, number>();
  const sourceIdentities = parsed.map(({ sourcePath }) => {
    if (sourcePathCounts.get(sourcePath) === 1) return sourcePath;
    const occurrence = sourcePathOccurrences.get(sourcePath) ?? 0;
    sourcePathOccurrences.set(sourcePath, occurrence + 1);
    return occurrence === 0 ? sourcePath : `${sourcePath}\0${occurrence}`;
  });
  const resolved = resolveThemeLabelCollisions(parsed).map((theme, index) => ({
    ...theme,
    id: openVsxThemeId(extensionId, sourceIdentities[index]!),
  }));
  const paired = pairVsCodeThemes(resolved, {
    pairedId: (light, dark) => openVsxThemeId(extensionId, [light.id, dark.id].sort().join(":")),
  });
  // Open VSX themes already have unique hash IDs here, so disambiguate post-pairing by label.
  const inputLabelIds = new Set(paired.map(({ label }) => themeIdFromName(label)));
  const seenLabelIds = new Set<string>();
  const themes = paired.map((theme) => {
    const labelId = themeIdFromName(theme.label);
    if (!seenLabelIds.has(labelId)) {
      seenLabelIds.add(labelId);
      return theme;
    }
    for (let suffix = 2; suffix < 100; suffix += 1) {
      const label = numberedThemeName(theme.label, ` ${suffix}`);
      const candidateId = themeIdFromName(label);
      if (!inputLabelIds.has(candidateId) && !seenLabelIds.has(candidateId)) {
        seenLabelIds.add(candidateId);
        return { ...theme, label };
      }
    }
    return theme;
  });
  const collection = {
    id: extension.collectionId,
    label: truncateThemeName(extension.name).trim() || extension.collectionId.slice(0, 48),
  };
  return themes.map((theme) => ({ ...theme, collection }));
}
