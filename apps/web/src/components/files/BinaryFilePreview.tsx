import { type ReactNode, useState } from "react";

import { lazyPanel } from "~/lib/lazyPanel";
import { FileSurfaceLoading } from "./fileSurfaceChrome";

const BinaryViewer = lazyPanel(() => import("./BinaryViewer"), <FileSurfaceLoading />);

export function BinaryFilePreview(props: {
  readonly src: string;
  readonly name: string;
  readonly kind: "archive" | "sqlite";
  readonly archiveLimitAction: ReactNode;
  readonly onRetry?: () => void;
  readonly onLoad?: () => void;
  readonly isLocalFile?: boolean;
}) {
  const [loadAnyway, setLoadAnyway] = useState(false);
  const allowLargeFile = props.isLocalFile === true || loadAnyway;
  return (
    <BinaryViewer
      key={JSON.stringify([props.src, allowLargeFile])}
      {...props}
      allowLargeFile={allowLargeFile}
      onLoadAnyway={() => setLoadAnyway(true)}
    />
  );
}
