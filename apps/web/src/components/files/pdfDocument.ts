import { getDocument, GlobalWorkerOptions, PDFWorker } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import fallbackUrl from "pdfjs-dist/wasm/openjpeg_nowasm_fallback.js?url";
import { base64Bytes } from "../../lib/base64";
import { createSharedWorker } from "../../lib/sharedWorker";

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
const pdfWorker = createSharedWorker(
  () => new PDFWorker(),
  (worker) => worker.destroy(),
);

export function openPdf(bytes: ArrayBuffer) {
  const worker = pdfWorker.acquire();
  try {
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
  } catch (error) {
    pdfWorker.release();
    throw error;
  }
}

export async function closePdf(task: ReturnType<typeof openPdf> | undefined) {
  // A timed-out load can also be torn down when the viewer unmounts.
  if (!task || task.destroyed) return;
  try {
    await task.destroy();
  } finally {
    pdfWorker.release();
  }
}
