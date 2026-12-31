const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The ways a page's text spells `/` and `.` in an asset address: plain, percent-encoded (the EPUB
// viewer's hash), and backslash-escaped by `CSS.escape` (ids in a picked element's selector).
const FORMS = [
  { separator: "/", dot: ".", origin: (origin: string) => origin },
  { separator: "%2F", dot: ".", origin: encodeURIComponent },
  { separator: "\\/", dot: "\\.", origin: (origin: string) => origin.replace(/[^\w-]/g, "\\$&") },
] as const;

/**
 * Text with each opened file's `/api/assets/<token>/` address shortened to `/api/assets/`. Only
 * Dum-E's own addresses change: root-relative paths, and absolute or scheme-relative URLs on
 * `origin`, the Dum-E server that serves the previewed file. Annotations persist in the thread, so they record the file's path
 * rather than its short-lived access URL.
 */
export function withoutPreviewAssetToken(text: string, origin: string): string {
  const absolute = /^https?:(\/\/[^/]+)$/i.exec(origin);
  return FORMS.reduce((result, form) => {
    const separator = escapeRegExp(form.separator);
    // `//host:port` is the same server when the page's scheme matches the origin's.
    const before = absolute
      ? `|${escapeRegExp(form.origin(origin))}|${escapeRegExp(form.origin(absolute[1]!))}`
      : "";
    // Tokens are `<base64url payload>.<base64url HMAC-SHA256>` (`AssetAccess.ts`), so other
    // `/api/assets/` paths stay intact. A relative path starts the text or follows a delimiter.
    const address = new RegExp(
      `(^|[\\s"'(=,;>#\`]${before})${separator}api${separator}assets${separator}` +
        `[\\w-]+${escapeRegExp(form.dot)}[\\w-]{43}(?=${separator}|$)`,
      "gi",
    );
    return result.replace(address, `$1${form.separator}api${form.separator}assets`);
  }, text);
}
