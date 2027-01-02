import { Android, iOS } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/CameraPreviewView";

/**
 * Live camera viewfinder bound to the shared attachment-sheet capture session so tile and
 * full-screen previews swap seamlessly with zero black flash.
 */
@iOS({ language: "swift", implementation: { className: "HybridCameraPreviewView" } })
@Android({ language: "kotlin", implementation: { className: "HybridCameraPreviewView" } })
export declare class CameraPreviewView extends View {
  public constructor();
}
