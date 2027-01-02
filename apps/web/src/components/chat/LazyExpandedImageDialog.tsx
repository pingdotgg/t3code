import { lazy, Suspense, type ComponentProps } from "react";

import type { ExpandedImageDialog } from "./ExpandedImageDialog";

const Dialog = lazy(() =>
  import("./ExpandedImageDialog").then((module) => ({ default: module.ExpandedImageDialog })),
);

/** For surfaces that load with a thread: the viewer and its annotation tools load on first open. */
export function LazyExpandedImageDialog(props: ComponentProps<typeof ExpandedImageDialog>) {
  return (
    <Suspense fallback={null}>
      <Dialog {...props} />
    </Suspense>
  );
}
