export function matchesIfNoneMatch(
  ifNoneMatch: string | undefined,
  etag: string | undefined,
): boolean {
  if (ifNoneMatch === undefined || etag === undefined) return false;
  const target = etag.trim().replace(/^W\//i, "");
  if (target.length === 0) return false;
  return ifNoneMatch.split(",").some((value) => {
    const candidate = value.trim();
    return candidate === "*" || candidate.replace(/^W\//i, "") === target;
  });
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
