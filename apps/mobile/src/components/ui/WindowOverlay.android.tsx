import type { ReactNode } from "react";
import { Modal } from "react-native";
import { OverlayPortal } from "./OverlayPortal";

export function WindowOverlay(props: {
  background: ReactNode;
  children: ReactNode;
  onRequestClose: () => void;
}) {
  // CameraX's SurfaceView bleeds outside rounded corners in a translucent window.
  // Keep the preview in the activity and give TalkBack only the modal controls.
  return (
    <>
      <OverlayPortal>{props.background}</OverlayPortal>
      <Modal
        transparent
        statusBarTranslucent
        navigationBarTranslucent
        onRequestClose={props.onRequestClose}
      >
        {props.children}
      </Modal>
    </>
  );
}
