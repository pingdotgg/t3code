internal import AVFoundation
internal import NitroModules
internal import NitroUIRenderer
internal import UIKit

final class HybridCameraPreviewView: HybridCameraPreviewViewSpec {
  typealias AllowedChildrenType = Never

  let view = NitroCameraPreviewHostView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []
}

final class NitroCameraPreviewHostView: UIView {
  // swiftlint:disable:next static_over_final_class
  override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }

  private var previewLayer: AVCaptureVideoPreviewLayer {
    // swiftlint:disable:next force_cast
    layer as! AVCaptureVideoPreviewLayer
  }

  override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = .black
    previewLayer.videoGravity = .resizeAspectFill
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window != nil {
      T3NitroAttachmentCamera.shared.attach(previewLayer)
    } else {
      T3NitroAttachmentCamera.shared.detach(previewLayer)
    }
  }
}
