internal import AVFoundation
internal import Foundation
internal import NitroModules
internal import UIKit

/// Matches apps/mobile's CameraPanel. Each presentation owns its capture session and its result.
final class ComposerCamera: UIViewController, AVCapturePhotoCaptureDelegate {
  private enum Phase {
    case starting, ready, capturing(CGSize), finished
  }

  private let session = AVCaptureSession()
  private let output = AVCapturePhotoOutput()
  private let queue = DispatchQueue(label: "t3.composer-camera")
  private let panel = UIView()
  private let cancel = UIButton()
  private let shutter = UIButton()
  private lazy var preview = AVCaptureVideoPreviewLayer(session: session)
  private let completion: CheckedContinuation<Data?, Error>
  private var phase = Phase.starting

  init(shutterLabel: String, completion: CheckedContinuation<Data?, Error>) {
    self.completion = completion
    super.init(nibName: nil, bundle: nil)
    modalPresentationStyle = .overFullScreen
    shutter.accessibilityLabel = shutterLabel
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.accessibilityViewIsModal = true
    cancel.accessibilityLabel = HybridT3UIKit.cancelTitle
    cancel.addTarget(self, action: #selector(close), for: .touchUpInside)
    view.addSubview(cancel)

    panel.backgroundColor = .black
    panel.clipsToBounds = true
    panel.layer.cornerRadius = 32
    panel.layer.maskedCorners = [.layerMinXMinYCorner, .layerMaxXMinYCorner]
    preview.videoGravity = .resizeAspectFill
    panel.layer.addSublayer(preview)
    view.addSubview(panel)

    shutter.bounds.size = CGSize(width: 80, height: 80)
    shutter.layer.cornerRadius = 40
    shutter.layer.borderWidth = 4
    shutter.layer.borderColor = UIColor.white.cgColor
    shutter.backgroundColor = UIColor.black.withAlphaComponent(0.25)
    let disk = CALayer()
    disk.frame = shutter.bounds.insetBy(dx: 8, dy: 8)
    disk.cornerRadius = 32
    disk.backgroundColor = UIColor.white.cgColor
    shutter.layer.addSublayer(disk)
    shutter.isEnabled = false
    shutter.alpha = 0.5
    shutter.addTarget(self, action: #selector(shoot), for: .touchUpInside)
    panel.addSubview(shutter)

    let center = NotificationCenter.default
    center.addObserver(
      self, selector: #selector(close), name: UIApplication.didEnterBackgroundNotification, object: nil)
  }

  @objc private nonisolated func sessionEnded(_ notification: Notification) {
    let failed = notification.name == AVCaptureSession.runtimeErrorNotification
    DispatchQueue.main.async {
      if failed && self.session.isRunning { return }
      if failed { self.fail() } else { self.close() }
    }
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    let bounds = view.bounds
    let height = bounds.height * 0.47
    cancel.frame = CGRect(x: 0, y: 0, width: bounds.width, height: bounds.height - height)
    panel.frame = CGRect(x: 0, y: cancel.frame.maxY, width: bounds.width, height: height)
    preview.frame = panel.bounds
    shutter.center = CGPoint(
      x: bounds.midX, y: height - max(view.safeAreaInsets.bottom + 8, 32) - 40)
    guard case .ready = phase, let connection = preview.connection else { return }
    let angle: CGFloat
    switch view.window?.windowScene?.interfaceOrientation {
    case .landscapeLeft: angle = 180
    case .landscapeRight: angle = 0
    case .portraitUpsideDown: angle = 270
    default: angle = 90
    }
    if connection.isVideoRotationAngleSupported(angle) { connection.videoRotationAngle = angle }
  }

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    guard case .starting = phase else { return }
    queue.async { [session, output] in
      if Self.configure(session, output) { session.startRunning() }
      let started = session.isRunning
      DispatchQueue.main.async {
        guard case .starting = self.phase else { return }
        guard started else { return self.fail() }
        let notifications = [
          AVCaptureSession.runtimeErrorNotification, AVCaptureSession.wasInterruptedNotification,
        ]
        for name in notifications {
          NotificationCenter.default.addObserver(
            self, selector: #selector(ComposerCamera.sessionEnded(_:)), name: name, object: session)
        }
        self.phase = .ready
        self.view.setNeedsLayout()
        self.shutter.isEnabled = true
        self.shutter.alpha = 1
      }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak self] in
      guard let self, case .starting = self.phase else { return }
      self.fail()
    }
  }

  private nonisolated static func configure(
    _ session: AVCaptureSession, _ output: AVCapturePhotoOutput
  ) -> Bool {
    session.beginConfiguration()
    defer { session.commitConfiguration() }
    let cameras = [
      AVCaptureDevice.default(for: .video),
      AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .front),
    ]
    for case let device? in cameras {
      guard let input = try? AVCaptureDeviceInput(device: device), session.canAddInput(input)
      else { continue }
      session.addInput(input)
      if session.canSetSessionPreset(.photo) { session.sessionPreset = .photo }
      if session.canAddOutput(output) {
        session.addOutput(output)
        return true
      }
      session.removeInput(input)
    }
    return false
  }

  @objc private func shoot() {
    guard case .ready = phase else { return }
    guard session.isRunning else { return fail() }
    phase = .capturing(preview.bounds.size)
    shutter.isEnabled = false
    shutter.alpha = 0.5
    if let camera = output.connection(with: .video), let angle = preview.connection?.videoRotationAngle,
      camera.isVideoRotationAngleSupported(angle)
    {
      camera.videoRotationAngle = angle
    }
    output.capturePhoto(with: AVCapturePhotoSettings(), delegate: self)
    DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak self] in
      guard let self, case .capturing = self.phase else { return }
      self.fail()
    }
  }

  nonisolated func photoOutput(
    _ output: AVCapturePhotoOutput, didFinishProcessingPhoto photo: AVCapturePhoto, error: Error?
  ) {
    let data = error == nil ? photo.fileDataRepresentation() : nil
    DispatchQueue.main.async {
      guard case .capturing(let size) = self.phase else { return }
      guard let data else { return self.fail() }
      self.queue.async {
        let jpeg = Self.croppedJPEG(data, previewSize: size)
        DispatchQueue.main.async {
          guard let jpeg else { return self.fail() }
          self.finish(.success(jpeg))
        }
      }
    }
  }

  private nonisolated static func croppedJPEG(_ data: Data, previewSize: CGSize) -> Data? {
    guard let image = UIImage(data: data), let raw = image.cgImage else { return nil }
    // Crop in sensor coordinates, before applying the JPEG's orientation.
    let size: CGSize
    switch image.imageOrientation {
    case .left, .right, .leftMirrored, .rightMirrored:
      size = CGSize(width: previewSize.height, height: previewSize.width)
    default: size = previewSize
    }
    let frame = CGRect(x: 0, y: 0, width: raw.width, height: raw.height)
    guard let cropped = raw.cropping(to: AVMakeRect(aspectRatio: size, insideRect: frame)) else {
      return nil
    }
    return UIImage(cgImage: cropped, scale: 1, orientation: image.imageOrientation)
      .jpegData(compressionQuality: 0.9)
  }

  override func viewDidDisappear(_ animated: Bool) {
    super.viewDidDisappear(animated)
    close()
  }

  override func accessibilityPerformEscape() -> Bool {
    close()
    return true
  }

  @objc private func close() { finish(.success(nil)) }
  private func fail() { finish(.failure(RuntimeError("Could not capture a photo."))) }

  private func finish(_ result: Result<Data?, Error>) {
    if case .finished = phase { return }
    phase = .finished
    NotificationCenter.default.removeObserver(self)
    queue.async { [session] in session.stopRunning() }
    if presentingViewController != nil {
      dismiss(animated: false) { [completion] in completion.resume(with: result) }
    } else {
      completion.resume(with: result)
    }
  }
}
