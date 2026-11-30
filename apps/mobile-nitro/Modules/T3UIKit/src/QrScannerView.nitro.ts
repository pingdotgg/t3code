import { Android, iOS } from "nitro-core";
import type { View } from "react-nitro-renderer/hybrids";

export * from "#nitro/QrScannerView";

/**
 * The back camera's live preview, filling its frame, reporting each QR code it reads. It runs
 * only while `active` and on screen; check {@linkcode T3UIKit.cameraPermission} first.
 */
@iOS({ language: "swift", implementation: { className: "HybridQrScannerView" } })
@Android({ language: "kotlin", implementation: { className: "HybridQrScannerView" } })
export declare class QrScannerView extends View {
  public constructor();
  active: boolean;
  setOnScan(listener: ((data: string) => void) | undefined): void;
}
