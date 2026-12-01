/**
 * A page address without the signed token an opened file's `/api/assets/<token>/` URL carries,
 * including one an EPUB viewer holds in its hash. The token grants the whole file until it
 * expires, so annotations, which persist in the thread, record the address without it.
 */
export function withoutPreviewAssetToken(url: string): string {
  return url.replace(/(\/|%2F)api\1assets\1[\w.-]+(?=\1)/gi, "$1api$1assets");
}
