import { lazyPanel } from "~/lib/lazyPanel";
import { FileSurfaceLoading } from "./fileSurfaceChrome";

const MermaidViewer = lazyPanel(() => import("./MermaidViewer"), <FileSurfaceLoading />);

export function MermaidFilePreview(props: { readonly text: string }) {
  return <MermaidViewer key={props.text} {...props} />;
}
