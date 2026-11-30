internal import AVFoundation
internal import NitroModules
internal import ReactNitroRenderer
internal import UIKit

final class HybridQrScannerView: HybridQrScannerViewSpec {
  typealias AllowedChildrenType = Never

  let view = QrScannerHostView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  var active: Bool = false {
    didSet { view.active = active }
  }

  func setOnScan(listener: (any Callback<(String), Void>)?) throws {
    view.onScan = listener
  }
}

/// An AVCaptureSession on the back camera, previewed aspect-fill, reading QR codes. It runs only
/// while active, on screen and permitted; starting and stopping happen off the main thread.
final class QrScannerHostView: UIView, AVCaptureMetadataOutputObjectsDelegate {
  var active = false { didSet { update() } }
  var onScan: (any Callback<(String), Void>)?

  private let session = AVCaptureSession()
  private let queue = DispatchQueue(label: "t3.qr-scanner")
  private var configured = false
  private lazy var preview: AVCaptureVideoPreviewLayer = {
    let layer = AVCaptureVideoPreviewLayer(session: session)
    layer.videoGravity = .resizeAspectFill
    return layer
  }()

  override init(frame: CGRect) {
    super.init(frame: frame)
    clipsToBounds = true
    layer.addSublayer(preview)
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    preview.frame = bounds
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    update()
  }

  private func update() {
    let run = active && window != nil
      && AVCaptureDevice.authorizationStatus(for: .video) == .authorized
    queue.async { [weak self] in
      guard let self else { return }
      if run {
        if !self.configured { self.configure() }
        if self.configured, !self.session.isRunning { self.session.startRunning() }
      } else if self.session.isRunning {
        self.session.stopRunning()
      }
    }
  }

  private func configure() {
    guard let device = AVCaptureDevice.default(for: .video),
      let input = try? AVCaptureDeviceInput(device: device)
    else { return }
    session.beginConfiguration()
    defer { session.commitConfiguration() }
    guard session.canAddInput(input) else { return }
    session.addInput(input)
    let output = AVCaptureMetadataOutput()
    guard session.canAddOutput(output) else { return }
    session.addOutput(output)
    output.setMetadataObjectsDelegate(self, queue: .main)
    if output.availableMetadataObjectTypes.contains(.qr) { output.metadataObjectTypes = [.qr] }
    configured = true
  }

  func metadataOutput(
    _ output: AVCaptureMetadataOutput, didOutput metadataObjects: [AVMetadataObject],
    from connection: AVCaptureConnection
  ) {
    guard active,
      let code = metadataObjects.compactMap({ $0 as? AVMetadataMachineReadableCodeObject }).first,
      let value = code.stringValue
    else { return }
    onScan?.callAndForget(value)
  }
}
