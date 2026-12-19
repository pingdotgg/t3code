export function matchesIfNoneMatch(
  ifNoneMatch: string | undefined,
  etag: string | undefined,
): boolean {
  if (ifNoneMatch === undefined || etag === undefined) return false;
  const target = etag.trim().replace(/^W\//i, "");
  if (target.length === 0) return false;
  if (ifNoneMatch.trim() === "*") return true;
  for (const [, tag] of ifNoneMatch.matchAll(/(?:^|,)[ \t]*(?:W\/)?("[^"]*")[ \t]*(?=,|$)/gi)) {
    if (tag === target) return true;
  }
  return false;
}

export function matchesConditionalHeaders(input: {
  readonly ifNoneMatch?: string | undefined;
  readonly ifModifiedSince?: string | undefined;
  readonly etag?: string | undefined;
  readonly lastModified?: string | undefined;
}): boolean {
  // RFC 9110 §13.1.3: If-None-Match takes precedence over If-Modified-Since.
  if (input.ifNoneMatch !== undefined) {
    return matchesIfNoneMatch(input.ifNoneMatch, input.etag);
  }
  if (input.ifModifiedSince === undefined || input.lastModified === undefined) {
    return false;
  }
  const modifiedAt = Date.parse(input.lastModified);
  const since = Date.parse(input.ifModifiedSince);
  return Number.isFinite(modifiedAt) && Number.isFinite(since) && modifiedAt <= since;
}

export function weakFileEtag(size: bigint, mtimeMs: bigint | number, prefix = ""): string {
  const mtimeHex = (typeof mtimeMs === "bigint" ? mtimeMs : Math.trunc(mtimeMs)).toString(16);
  return `W/"${prefix}${size.toString(16)}-${mtimeHex}"`;
}

// Longer than the coarsest timestamp step a filesystem keeps (FAT: two seconds).
const SETTLED_FILE_MS = 2_000;

/**
 * The validator of a download. Once the file has gone unwritten for longer than a filesystem's
 * timestamp step, any later write moves the tag, so it is strong and an interrupted download can
 * resume against it. Until then it is weak and a resumed download starts again.
 */
export function downloadFileEtag(size: bigint, mtimeMs: bigint | number, nowMs: number): string {
  const weak = weakFileEtag(size, mtimeMs);
  return nowMs - Number(mtimeMs) >= SETTLED_FILE_MS ? weak.slice(2) : weak;
}

/** RFC 9110 §13.1.5: If-Range compares strongly, so a weak tag on either side never matches. */
export function matchesIfRange(ifRange: string | undefined, etag: string | undefined): boolean {
  return etag !== undefined && !etag.startsWith("W/") && ifRange?.trim() === etag;
}
