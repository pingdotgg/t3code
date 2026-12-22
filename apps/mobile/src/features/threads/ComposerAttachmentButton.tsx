import type { ReactNode } from "react";

import type { ComposerMediaSource } from "../../lib/composerImages";
import { ComposerAttachmentTrigger } from "./ComposerAttachmentTrigger";
import { useComposerCamera } from "./ComposerCamera";

export function ComposerAttachmentButton(props: {
  readonly disabled?: boolean;
  readonly size?: "regular" | "large";
  readonly supportsFiles?: boolean;
  readonly children?: ReactNode;
  readonly onPickMedia: (source: ComposerMediaSource) => Promise<void>;
  readonly onPickFiles?: () => Promise<void>;
  /** Present when the environment can keep a key out of chat. */
  readonly onAddSecret?: () => void;
}) {
  const { camera, takePhoto } = useComposerCamera();

  return (
    <>
      {camera}
      <ComposerAttachmentTrigger
        disabled={props.disabled}
        size={props.size}
        supportsFiles={props.supportsFiles}
        onTakePhoto={takePhoto}
        onPickMedia={props.onPickMedia}
        onPickFiles={props.onPickFiles}
        onAddSecret={props.onAddSecret}
      >
        {props.children}
      </ComposerAttachmentTrigger>
    </>
  );
}
