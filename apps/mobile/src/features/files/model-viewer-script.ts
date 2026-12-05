/** The bundled WebView page script, required on first use: it is large and most sessions never open a model. */
export function modelViewerScript(): string {
  return require("@t3tools/mobile-model-viewer") as string;
}
