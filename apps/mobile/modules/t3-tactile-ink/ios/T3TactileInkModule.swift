import ExpoModulesCore
import UIKit

public final class T3TactileInkModule: Module {
  @MainActor private static let previewEngine = T3TactileInkHapticsEngine(configureRecordingSession: false)

  public func definition() -> ModuleDefinition {
    Name("T3TactileInk")

    Function("playPreviewTap") {
      DispatchQueue.main.async { Self.previewEngine.playPreviewTap() }
    }

    Function("stopHaptics") {
      DispatchQueue.main.async { Self.previewEngine.stop() }
    }

    View(T3TactileInkSurfaceView.self) {
      Events("onStrokeBegin", "onStrokeMove", "onStrokeEnd", "onStrokeCancel")

      Prop("hapticsEnabled") { (view: T3TactileInkSurfaceView, enabled: Bool) in
        view.hapticsEnabled = enabled
      }

      Prop("enabled") { (view: T3TactileInkSurfaceView, enabled: Bool) in
        view.drawingEnabled = enabled
      }
    }
  }
}
