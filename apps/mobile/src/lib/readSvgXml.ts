import { fetch } from "expo/fetch";

import { decodeDataUriComponent, INLINE_SVG_DATA_URL, SVG_BASE64_MARKER } from "./svgDataUrl";

export async function readSvgXml(uri: string, signal: AbortSignal): Promise<string> {
  if (INLINE_SVG_DATA_URL.test(uri)) {
    const comma = uri.indexOf(",");
    const content = uri.slice(comma + 1);
    if (!SVG_BASE64_MARKER.test(uri.slice(0, comma))) return decodeDataUriComponent(content);
    const base64 = decodeURIComponent(content.split("#", 1)[0]!);
    return new TextDecoder().decode(
      Uint8Array.from(atob(base64), (character) => character.charCodeAt(0)),
    );
  }
  // expo/fetch, not the runtime HttpClient: it is the one that reads file:// URIs.
  const response = await fetch(uri, { signal });
  if (!response.ok && !(response.status === 0 && uri.startsWith("file://")))
    throw new Error(`SVG request failed: ${response.status}`);
  return response.text();
}
