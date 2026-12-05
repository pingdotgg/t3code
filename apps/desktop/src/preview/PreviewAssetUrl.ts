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
 * T3's own addresses change: root-relative paths and absolute URLs on `origin`, the T3 server that
 * serves the previewed file. Annotations persist in the thread, so they record the file's path
 * rather than its short-lived access URL.
 */
export function withoutPreviewAssetToken(text: string, origin: string): string {
  const absolute = /^https?:\/\/[^/]+$/i.test(origin);
  return FORMS.reduce((result, form) => {
    const separator = escapeRegExp(form.separator);
    const before = absolute ? `|${escapeRegExp(form.origin(origin))}` : "";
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
