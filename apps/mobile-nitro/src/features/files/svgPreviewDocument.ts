import * as Base64 from "effect/encoding/Base64";

/**
 * Untrusted SVG goes in as an `<img>` data URL under a CSP that only allows data images, so it
 * cannot load remote resources and a DOCTYPE internal subset is not parsed as page text.
 */
export function svgPreviewDocument(svg: string, background: string): string {
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline';"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=6,user-scalable=yes"><style>html,body{margin:0;width:100%;height:100%;display:flex;align-items:center;justify-content:center;background:${background};overflow:auto;}img{max-width:100%;max-height:100%;height:auto;width:auto;display:block;}</style></head><body><img src="data:image/svg+xml;base64,${Base64.encode(svg)}" alt=""></body></html>`;
}
