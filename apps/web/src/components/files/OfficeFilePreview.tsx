import type { OfficePreviewKind } from "@t3tools/shared/filePreview";
import { useState } from "react";

import { lazyPanel } from "~/lib/lazyPanel";
import { FileSurfaceLoading } from "./fileSurfaceChrome";

const OfficeViewer = lazyPanel(() => import("./OfficeViewer"), <FileSurfaceLoading />);
const OpenXmlOfficeViewer = lazyPanel(
  () => import("./OpenXmlOfficeViewer"),
  <FileSurfaceLoading />,
);

export function OfficeFilePreview(props: {
  readonly src: string;
  readonly name: string;
  readonly kind: OfficePreviewKind;
  readonly sizeBytes?: number;
  readonly isLocalFile?: boolean;
  readonly onRetry?: () => void;
  readonly onLoad?: () => void;
}) {
  const [revision, setRevision] = useState(0);
  const [loadAnyway, setLoadAnyway] = useState(false);
  const allowLargeFile = props.isLocalFile === true || loadAnyway;
  const key = JSON.stringify([props.src, props.kind, props.sizeBytes, allowLargeFile, revision]);
  const source = {
    ...props,
    onRetry: props.onRetry ?? (() => setRevision((value) => value + 1)),
    allowLargeFile,
    onLoadAnyway: () => setLoadAnyway(true),
  };
  return props.kind === "docx" || props.kind === "xlsx" || props.kind === "pptx" ? (
    <OpenXmlOfficeViewer key={key} {...source} kind={props.kind} />
  ) : (
    <OfficeViewer key={key} {...source} kind={props.kind} />
  );
}
