export function canShowBrowserPictureInPicture(
  platformOS: string,
  state: { readonly supported: boolean; readonly active: boolean },
  pdfUri: string | null,
): boolean {
  // Android WebView cannot play video in picture in picture.
  return platformOS === "ios" && state.supported && (state.active || pdfUri === null);
}
