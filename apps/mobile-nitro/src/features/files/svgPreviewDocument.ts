import * as Base64 from "effect/encoding/Base64";

const SAFE_BACKGROUND_COLOR =
  /^(?:#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})|(?:rgba?|hsla?)\([\d.,%/+\- ]+\)|[a-z]+)$/i;

/** Builds a strict-CSP HTML document that isolates untrusted SVG markup inside a base64 `<img>`. */
export function svgPreviewDocument(svg: string, backgroundColor: string): string {
  const background = SAFE_BACKGROUND_COLOR.test(backgroundColor) ? backgroundColor : "transparent";
  const encoded = Base64.encode(svg);
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline';"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=6,user-scalable=yes"><style>html,body{margin:0;width:100%;height:100%;display:flex;align-items:center;justify-content:center;background:${background};overflow:auto;}img{max-width:100%;max-height:100%;height:auto;width:auto;display:block;}</style></head><body><img src="data:image/svg+xml;base64,${encoded}" alt=""></body></html>`;
}
