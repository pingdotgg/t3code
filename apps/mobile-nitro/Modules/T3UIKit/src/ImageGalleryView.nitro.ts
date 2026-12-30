import { Android, iOS } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/ImageGalleryView";

/**
 * Native horizontal swipe gallery with per-image pinch-to-zoom and double-tap zoom.
 * Works for both single zoomable images (`urls.length === 1`) and multi-image galleries.
 */
@iOS({ language: "swift", implementation: { className: "HybridImageGalleryView" } })
@Android({ language: "kotlin", implementation: { className: "HybridImageGalleryView" } })
export declare class ImageGalleryView extends View {
  public constructor();
  /** Ordered image URLs (HTTP/HTTPS, file://, or data:). */
  urls: string[];
  /** Zero-based initial page index. */
  initialIndex: number;
  setOnPageChange(listener: ((index: number) => void) | undefined): void;
  /** Called with the URL of a page whose image cannot be shown. */
  setOnImageFailed(listener: ((url: string) => void) | undefined): void;
}
