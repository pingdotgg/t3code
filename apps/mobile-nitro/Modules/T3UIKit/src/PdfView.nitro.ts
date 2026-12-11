import { Android, iOS } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/PdfView";

/** Native PDF viewer (PDFKit on iOS, PdfRenderer on Android) with password unlock and page jump. */
@iOS({ language: "swift", implementation: { className: "HybridPdfView" } })
@Android({ language: "kotlin", implementation: { className: "HybridPdfView" } })
export declare class PdfView extends View {
  public constructor();
  /** Remote signed URL or local `file://` URI to render. */
  url: string;
  /** Optional password to unlock an encrypted PDF. */
  password: string;
  /** 1-based page number to open at (clamped to document bounds). */
  initialPage: number;
  setOnLoadEnd(listener: ((pageCount: number) => void) | undefined): void;
  setOnPasswordRequired(listener: ((incorrect: boolean) => void) | undefined): void;
  setOnError(listener: ((message: string) => void) | undefined): void;
  setOnLinkPress(listener: ((url: string) => void) | undefined): void;
}
