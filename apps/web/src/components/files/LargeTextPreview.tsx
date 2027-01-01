import { lazyPanel } from "~/lib/lazyPanel";
import { FileSurfaceLoading } from "./fileSurfaceChrome";

export const LargeTextPreview = lazyPanel(
  () => import("./LargeTextViewer"),
  <FileSurfaceLoading />,
);
