import * as Function from "effect/Function";
import type { CDPSession } from "playwright-core";
import { rawAsset } from "../rawAsset.ts";

const pdfDocumentTemplate = rawAsset("preview/pdfDocument.raw.html");

const escapeHtml = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");

export const isPdfAssetUrl = (url: string) => {
  const { pathname } = new URL(url);
  return pathname.startsWith("/api/assets/") && /\.pdf$/i.test(pathname);
};

/**
 * A session has one `Fetch.enable`, so HTTP auth challenges share it. Chromium
 * raises `Fetch.authRequired` only for requests a pattern intercepts.
 */
export async function installPdfDocumentNavigation(
  cdp: CDPSession,
  {
    handleAuthRequests,
    documentOrigin,
  }: {
    readonly handleAuthRequests: boolean;
    readonly documentOrigin?: string | undefined;
  },
) {
  const nativeViewer = await cdp.send("Runtime.evaluate", {
    expression: "navigator.pdfViewerEnabled",
    returnByValue: true,
  });
  const interceptPdfs = nativeViewer.result?.value !== true;
  const interceptDocuments = handleAuthRequests || documentOrigin !== undefined;
  if (!interceptPdfs && !interceptDocuments) return;
  const { frameTree } = await cdp.send("Page.getFrameTree");
  // The shell cannot open PDFs. Commit a document at the original URL so the
  // client can embed its signed bytes while Back and Forward keep working.
  cdp.on("Fetch.requestPaused", (event) => {
    const { requestId, request, frameId } = event;
    // Check every document before commit, including redirects and frames. Never fail open here.
    if (documentOrigin && URL.parse(request.url)?.origin !== documentOrigin) {
      void cdp
        .send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" })
        .catch(Function.constVoid);
      return;
    }
    const proceed = () => cdp.send("Fetch.continueRequest", { requestId });
    void (async () => {
      if (
        !interceptPdfs ||
        request.method !== "GET" ||
        frameId !== frameTree.frame.id ||
        !isPdfAssetUrl(request.url)
      ) {
        await proceed();
        return;
      }
      const status = event.responseStatusCode;
      if (status === undefined || (status >= 300 && status < 400)) {
        await proceed();
        return;
      }
      const contentType = event.responseHeaders
        ?.find((header) => header.name.toLowerCase() === "content-type")
        ?.value.split(";", 1)[0]
        ?.trim()
        .toLowerCase();
      if (status < 200 || status >= 300 || contentType !== "application/pdf") {
        // Reach the browser's requestfailed path instead of committing a successful PDF tab.
        await cdp.send("Fetch.failRequest", { requestId, errorReason: "Failed" });
        return;
      }
      const name = escapeHtml(
        decodeURIComponent(new URL(request.url).pathname.split("/").at(-1) ?? "PDF"),
      );
      await cdp.send("Fetch.fulfillRequest", {
        requestId,
        responseCode: 200,
        responseHeaders: [
          { name: "Content-Type", value: "text/html; charset=utf-8" },
          { name: "Cache-Control", value: "no-store" },
          { name: "Content-Security-Policy", value: "default-src 'none'; sandbox" },
          { name: "X-Content-Type-Options", value: "nosniff" },
        ],
        body: Buffer.from(pdfDocumentTemplate.replaceAll("__name__", () => name)).toString(
          "base64",
        ),
      });
    })().catch(() => proceed().catch(Function.constVoid));
  });
  // Only document navigations pause; the client's PDF fetch gets the original bytes.
  await cdp.send("Fetch.enable", {
    patterns: [
      ...(interceptPdfs
        ? [
            {
              urlPattern: "*/api/assets/*",
              resourceType: "Document",
              requestStage: "Response",
            } as const,
          ]
        : []),
      ...(interceptDocuments
        ? [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" } as const]
        : []),
    ],
    handleAuthRequests,
  });
}
