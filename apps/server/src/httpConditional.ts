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

// The coarsest timestamp step a filesystem keeps (FAT: two seconds).
const SETTLED_FILE_NS = 2_000_000_000n;

/**
 * The validator of a download: its size and both times, since a tool can put the modified time back
 * but never the changed time. It is strong, so an interrupted download can resume against it, only
 * once the file has gone unwritten for a whole timestamp step; before that a second write could
 * still land on the same times, and a resumed download starts again.
 */
export function downloadFileEtag(
  info: { readonly size: bigint; readonly mtimeNs: bigint; readonly ctimeNs: bigint },
  nowMs: number,
): string {
  const tag = `"${info.size.toString(16)}-${info.mtimeNs.toString(16)}-${info.ctimeNs.toString(16)}"`;
  const writtenNs = info.mtimeNs > info.ctimeNs ? info.mtimeNs : info.ctimeNs;
  return BigInt(Math.trunc(nowMs)) * 1_000_000n - writtenNs >= SETTLED_FILE_NS ? tag : `W/${tag}`;
}

/** RFC 9110 §13.1.5: If-Range compares strongly, so a weak tag on either side never matches. */
export function matchesIfRange(ifRange: string | undefined, etag: string | undefined): boolean {
  return etag !== undefined && !etag.startsWith("W/") && ifRange?.trim() === etag;
}
