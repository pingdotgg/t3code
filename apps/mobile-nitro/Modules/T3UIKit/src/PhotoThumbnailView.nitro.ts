import { Android, iOS } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/PhotoThumbnailView";

/**
 * Native PhotoKit thumbnail tile (iOS): requests cropped square images directly from PHImageManager
 * with zero JavaScript transfer or disk copy while scrolling.
 */
@iOS({ language: "swift", implementation: { className: "HybridPhotoThumbnailView" } })
@Android({ language: "kotlin", implementation: { className: "HybridPhotoThumbnailView" } })
export declare class PhotoThumbnailView extends View {
  public constructor();
  photoId: string;
}
