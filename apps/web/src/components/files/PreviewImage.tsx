import { lazy, Suspense } from "react";

import type { MediaActionSource } from "../media/MediaActions";
import { FileSurfaceLoading } from "./fileSurfaceChrome";

const PreviewImageContent = lazy(() => import("./PreviewImageContent"));

export function PreviewImage(props: {
  readonly src: string;
  readonly name: string;
  readonly mimeType?: string;
  readonly onError?: (message: string) => void;
  readonly isLocalFile?: boolean;
  /** Lets the expanded image's Save reach the file by identity instead of the loaded URL. */
  readonly asset?: MediaActionSource["asset"];
}) {
  return (
    <Suspense fallback={<FileSurfaceLoading />}>
      <PreviewImageContent {...props} />
    </Suspense>
  );
}
