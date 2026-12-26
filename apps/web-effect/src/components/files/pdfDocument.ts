import { getDocument, GlobalWorkerOptions, PDFWorker } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import fallbackUrl from "pdfjs-dist/wasm/openjpeg_nowasm_fallback.js?url";

GlobalWorkerOptions.workerSrc = workerUrl;

const standardFonts = import.meta.glob<string>(
  "../../../node_modules/pdfjs-dist/standard_fonts/*",
  { query: "?url", import: "default", eager: true },
);
const cMaps = import.meta.glob<string>("../../../node_modules/pdfjs-dist/cmaps/*.bcmap", {
  query: "?url",
  import: "default",
  eager: true,
});
const wasm = import.meta.glob<string>("../../../node_modules/pdfjs-dist/wasm/*.{wasm,js}", {
  query: "?url",
  import: "default",
  eager: true,
});
// The app's ES2023 types predate Uint8Array.fromBase64, which older browsers also lack.
const Bytes: typeof Uint8Array & { fromBase64?(input: string): Uint8Array<ArrayBuffer> } =
  Uint8Array;

const base64Bytes = (base64: string) => {
  if (Bytes.fromBase64) return Bytes.fromBase64(base64);
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
};

export async function readPdfBinaryAsset(
  url: string,
  directory: string,
): Promise<Uint8Array<ArrayBuffer>> {
  if (/^data:/i.test(url)) {
    // Vite inlines small pdf.js assets as data URLs; desktop connect-src omits `data:`, so fetch() fails.
    const match = /^data:[^,]*;base64,/i.exec(url);
    if (!match) throw new Error(`PDF ${directory} asset unavailable.`);
    try {
      return base64Bytes(url.slice(match[0].length));
    } catch (cause) {
      throw new Error(`PDF ${directory} asset unavailable.`, { cause });
    }
  }
  const response = await fetch(url);
  if (!response.ok || response.headers.get("content-type")?.startsWith("text/html"))
    throw new Error(`PDF ${directory} asset unavailable.`);
  return new Uint8Array(await response.arrayBuffer());
}

export class BinaryDataFactory {
  async fetch({ kind, filename }: { kind: string; filename: string }) {
    const assets = kind === "cMapUrl" ? cMaps : kind === "wasmUrl" ? wasm : standardFonts;
    const directory = kind === "cMapUrl" ? "cmaps" : kind === "wasmUrl" ? "wasm" : "standard_fonts";
    const url = assets[`../../../node_modules/pdfjs-dist/${directory}/${filename}`];
    if (!url) throw new Error(`Unsupported PDF ${directory} asset.`);
    return readPdfBinaryAsset(url, directory);
  }
}

// Without a shared worker, pdf.js starts a worker and recompiles its 1.3 MB script for every document.
let worker: PDFWorker | undefined;

export function openPdf(bytes: ArrayBuffer) {
  worker ??= new PDFWorker();
  return getDocument({
    worker,
    data: new Uint8Array(bytes),
    useSystemFonts: true,
    useWorkerFetch: false,
    BinaryDataFactory,
    // PDF.js imports JavaScript decoders directly, bypassing BinaryDataFactory.
    wasmUrl: new URL(".", new URL(fallbackUrl, window.location.href)).href,
    canvasMaxAreaInBytes: 32 * 1024 * 1024,
    useWasm: true,
  });
}
