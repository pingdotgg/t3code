import { lazyPanel } from "~/lib/lazyPanel";
import { FileSurfaceLoading } from "./fileSurfaceChrome";

export const PreviewImage = lazyPanel(
  () => import("./PreviewImageContent"),
  <FileSurfaceLoading />,
);
