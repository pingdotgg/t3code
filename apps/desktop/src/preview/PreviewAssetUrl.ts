/**
 * Text with each opened file's `/api/assets/<token>/` address shortened to `/api/assets/`,
 * including the form an EPUB viewer holds in its hash. Annotations persist in the thread, so they
 * record the file's path rather than its short-lived access URL.
 */
export function withoutPreviewAssetToken(url: string): string {
  // Tokens are `<base64url payload>.<base64url HMAC-SHA256>` (`AssetAccess.ts`), so other sites'
  // `/api/assets/` paths stay intact.
  return url.replace(/(\/|%2F)api\1assets\1[\w-]+\.[\w-]{43}(?=\1|$)/gi, "$1api$1assets");
}
