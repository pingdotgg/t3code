import { QrScannerView, T3UIKit } from "app-t3uikit";
import { registerView, type SharedViewProps, viewPropsSetters } from "react-nitro-renderer";

interface NativeProps extends SharedViewProps {
  active?: boolean;
}

declare module "react-nitro-renderer" {
  interface ViewDefinitionMap {
    QrScannerView: { view: QrScannerView; props: NativeProps };
  }
}

const NativeQrScanner = registerView("QrScannerView", () => new QrScannerView(), {
  ...viewPropsSetters,
  active: (view, value) => {
    view.active = value ?? false;
  },
});

/** The back camera's preview, filling its frame, reading QR codes while `active` and permitted. */
export function QrScanner(
  props: SharedViewProps & {
    readonly active: boolean;
    readonly onScan: (data: string) => void;
  },
) {
  const { active, onScan, ...viewProps } = props;
  return (
    <NativeQrScanner
      {...viewProps}
      active={active}
      ref={(view) => {
        if (view === null) return;
        view.setOnScan(onScan);
        return () => view.setOnScan(undefined);
      }}
    />
  );
}

export type CameraPermission = "granted" | "denied" | "restricted" | "undetermined";

let native: T3UIKit | undefined;
const uikit = () => (native ??= new T3UIKit());

export function cameraPermission(): CameraPermission {
  const status = uikit().cameraPermission();
  return status === "granted" || status === "denied" || status === "restricted"
    ? status
    : "undetermined";
}

/** Asks for the camera if it was never asked; resolves whether it is granted. */
export function requestCameraPermission(): Promise<boolean> {
  return uikit().requestCameraPermission();
}
