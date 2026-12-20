internal import AVFoundation
internal import CoreMedia
internal import Foundation
internal import NitroModules
internal import UIKit

/// Matches apps/mobile's CameraPanel. Each presentation owns its capture session and its result.
final class ComposerCamera: UIViewController, AVCapturePhotoCaptureDelegate,
  AVCaptureFileOutputRecordingDelegate
{
  enum Capture: Equatable, Sendable {
    case photo(Data), movie(URL)
  }

  private enum Event {
    case ready, tap(CGSize), photo(Data)
    case hold(AVAuthorizationStatus), permission(Bool), release, prepared, recording
    case stopped, sizeLimit, emptyMovie, movie(URL)
    case cancelVideo, cancel, failure
  }

  private enum Phase: Equatable {
    case starting, ready, capturing(CGSize)
    case asking, preparing, restoringPhoto, startingMovie, discardingMovie, recording, stopping, validating
    case captured(Capture), cancelled, denied, failed

    func transition(_ event: Event) -> Phase? {
      switch (self, event) {
      case (.captured, _), (.cancelled, _), (.denied, _), (.failed, _): return nil
      case (_, .cancel): return .cancelled
      case (_, .failure): return .failed
      case (.starting, .ready), (.restoringPhoto, .ready): return .ready
      case (.ready, .tap(let size)): return .capturing(size)
      case (.capturing, .photo(let data)): return .captured(.photo(data))
      case (.ready, .hold(.authorized)): return .preparing
      case (.ready, .hold(.notDetermined)): return .asking
      case (.ready, .hold): return .denied
      // The system permission sheet cancels the original touch. Require a fresh hold.
      case (.asking, .permission(let granted)): return granted ? .ready : .denied
      case (.preparing, .cancelVideo), (.startingMovie, .cancelVideo), (.recording, .cancelVideo):
        return .cancelled
      case (.preparing, .release): return .restoringPhoto
      case (.preparing, .prepared): return .startingMovie
      case (.startingMovie, .recording): return .recording
      case (.startingMovie, .release): return .discardingMovie
      case (.discardingMovie, .stopped): return .restoringPhoto
      case (.recording, .release): return .stopping
      case (.stopping, .emptyMovie), (.validating, .emptyMovie): return .restoringPhoto
      case (.recording, .emptyMovie), (.startingMovie, .emptyMovie): return .failed
      case (.recording, .sizeLimit), (.stopping, .sizeLimit), (.stopping, .stopped): return .validating
      case (.recording, .stopped): return .cancelled
      case (.validating, .movie(let url)): return .captured(.movie(url))
      default: return nil
      }
    }
  }

  private let session = AVCaptureSession()
  private let output = AVCapturePhotoOutput()
  private let movie = AVCaptureMovieFileOutput()
  private let movieWrites = DispatchGroup()
  private var movieURL = FileManager.default.temporaryDirectory
    .appendingPathComponent("\(UUID().uuidString).mov")
  private let options: AttachmentPickerOptions
  private let queue = DispatchQueue(label: "t3.composer-camera")
  private let panel = UIView()
  private let cancel = UIButton()
  private let shutter = UIButton()
  private let disk = CALayer()
  private lazy var preview = AVCaptureVideoPreviewLayer(session: session)
  private let completion: CheckedContinuation<Capture?, Error>
  private var phase = Phase.starting
  private var deadline: DispatchWorkItem?

  init(options: AttachmentPickerOptions, completion: CheckedContinuation<Capture?, Error>) {
    self.completion = completion
    self.options = options
    super.init(nibName: nil, bundle: nil)
    modalPresentationStyle = .overFullScreen
    shutter.accessibilityLabel = options.shutterLabel
    if options.includeVideos, options.maxVideoBytes > 0 {
      // AVFoundation's size stop is approximate and the MOV still needs its final metadata.
      movie.maxRecordedFileSize = max(1, Int64(options.maxVideoBytes * 0.95))
      let hold = UILongPressGestureRecognizer(target: self, action: #selector(holdShutter(_:)))
      hold.minimumPressDuration = 0.4
      // Check the shutter bounds at recognition instead of failing after UIKit's 10-point drift.
      hold.allowableMovement = .greatestFiniteMagnitude
      shutter.addGestureRecognizer(hold)
    }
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
      self.send(failed ? .failure : .cancel)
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
    if phase == .ready || phase == .preparing { align() }
  }

  @objc private func sceneWillDeactivate(_ notification: Notification) { send(.cancelVideo) }

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    guard phase == .starting else { return }
    // VoiceOver can start a recording without a touch for UIKit to cancel.
    NotificationCenter.default.addObserver(
      self, selector: #selector(sceneWillDeactivate(_:)), name: UIScene.willDeactivateNotification,
      object: view.window?.windowScene)
    queue.async { [session, output] in
      if Self.configure(session, output) { session.startRunning() }
      let started = session.isRunning
      DispatchQueue.main.async {
        guard self.phase == .starting else { return }
        guard started else { return self.send(.failure) }
        let notifications = [
          AVCaptureSession.runtimeErrorNotification, AVCaptureSession.wasInterruptedNotification,
        ]
        for name in notifications {
          NotificationCenter.default.addObserver(
            self, selector: #selector(ComposerCamera.sessionEnded(_:)), name: name, object: session)
        }
        self.send(.ready)
      }
    }
    timeout(.starting)
  }

  private nonisolated static func configure(
    _ session: AVCaptureSession, _ output: AVCapturePhotoOutput
  ) -> Bool {
    // Keep capture from changing the shared session used by voice input and playback.
    session.usesApplicationAudioSession = false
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
    send(phase == .recording ? .release : .tap(preview.bounds.size))
  }

  private func videoActions(for phase: Phase) -> [UIAccessibilityCustomAction]? {
    guard options.includeVideos, options.maxVideoBytes > 0,
      phase == .ready || phase == .recording
    else { return nil }
    let label = phase == .ready ? options.startVideoLabel : options.stopVideoLabel
    return [
      UIAccessibilityCustomAction(name: label) { [weak self] _ in
        guard let self, self.phase == phase else { return false }
        self.send(phase == .ready ? .hold(AVCaptureDevice.authorizationStatus(for: .audio)) : .release)
        return true
      }
    ]
  }

  @objc private func holdShutter(_ hold: UILongPressGestureRecognizer) {
    switch hold.state {
    case .began:
      guard shutter.bounds.contains(hold.location(in: shutter)) else { return }
      send(.hold(AVCaptureDevice.authorizationStatus(for: .audio)))
    case .ended: send(.release)
    case .cancelled: send(.cancelVideo)
    default: break
    }
  }

  private func timeout(_ expected: Phase) {
    let work = DispatchWorkItem { [weak self] in
      guard let self, self.phase == expected else { return }
      self.send(expected == .discardingMovie ? .stopped : .failure)
    }
    deadline = work
    DispatchQueue.main.asyncAfter(deadline: .now() + 15, execute: work)
  }

  private func send(_ event: Event) {
    guard let next = phase.transition(event) else { return }
    deadline?.cancel()
    phase = next
    disk.backgroundColor = (next == .recording ? UIColor.systemRed : UIColor.white).cgColor
    shutter.accessibilityLabel = next == .recording ? options.recordingLabel : options.shutterLabel
    shutter.accessibilityCustomActions = videoActions(for: next)
    switch next {
    case .starting: break
    case .ready:
      view.setNeedsLayout()
      shutter.isEnabled = true
      shutter.alpha = 1
    case .capturing:
      guard session.isRunning else { return send(.failure) }
      shutter.isEnabled = false
      shutter.alpha = 0.5
      align(output)
      output.capturePhoto(with: AVCapturePhotoSettings(), delegate: self)
      timeout(next)
    case .asking:
      AVCaptureDevice.requestAccess(for: .audio) { [weak self] granted in
        DispatchQueue.main.async { self?.send(.permission(granted)) }
      }
    case .preparing:
      queue.async { [session, output, movie] in
        let ready = Self.configureMovie(session, output, movie)
        DispatchQueue.main.async {
          guard self.phase == .preparing else { return }
          self.send(ready ? .prepared : .failure)
        }
      }
      timeout(next)
    case .restoringPhoto:
      shutter.isEnabled = false
      let discardedURL = movieURL
      movieURL = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).mov")
      queue.async { [session, output, movie] in
        // Movie setup runs on this same queue. Restore photo capture before accepting another press.
        if movie.isRecording { movie.stopRecording() }
        session.beginConfiguration()
        if session.outputs.contains(movie) { session.removeOutput(movie) }
        for input in session.inputs where input.ports.contains(where: { $0.mediaType == .audio }) {
          session.removeInput(input)
        }
        if session.canSetSessionPreset(.photo) { session.sessionPreset = .photo }
        if session.canAddOutput(output) { session.addOutput(output) }
        session.commitConfiguration()
        try? FileManager.default.removeItem(at: discardedURL)
        let ready = session.isRunning && session.outputs.contains(output)
        DispatchQueue.main.async { self.send(ready ? .ready : .failure) }
      }
      timeout(next)
    case .startingMovie:
      guard session.isRunning, movie.connection(with: .audio)?.isActive == true,
        movie.connection(with: .video)?.isActive == true
      else { return send(.failure) }
      align(movie)
      movieWrites.enter()
      movie.startRecording(to: movieURL, recordingDelegate: self)
      timeout(next)
    case .discardingMovie:
      shutter.isEnabled = false
      if movie.isRecording { movie.stopRecording() }
      timeout(next)
    case .recording: break
    case .stopping:
      movie.stopRecording()
      timeout(next)
    case .validating:
      queue.async { [movieURL] in
        let asset = AVURLAsset(url: movieURL)
        let valid = [AVMediaType.audio, .video].allSatisfy { type in
          asset.tracks(withMediaType: type).contains { $0.timeRange.duration.seconds > 0 }
        }
        DispatchQueue.main.async { self.send(valid ? .movie(movieURL) : .emptyMovie) }
      }
      timeout(next)
    case .captured(let capture): finish(.success(capture))
    case .cancelled: finish(.success(nil))
    case .denied: finish(.failure(RuntimeError("Microphone access was denied.")))
    case .failed: finish(.failure(RuntimeError("Could not capture a photo or video.")))
    }
  }

  private func align(_ output: AVCaptureOutput? = nil) {
    let rotation: (angle: CGFloat, orientation: AVCaptureVideoOrientation)
    switch view.window?.windowScene?.interfaceOrientation {
    case .landscapeLeft: rotation = (180, .landscapeLeft)
    case .landscapeRight: rotation = (0, .landscapeRight)
    case .portraitUpsideDown: rotation = (270, .portraitUpsideDown)
    default: rotation = (90, .portrait)
    }
    for case let connection? in [preview.connection, output?.connection(with: .video)] {
      if #available(iOS 17, *) {
        if connection.isVideoRotationAngleSupported(rotation.angle) {
          connection.videoRotationAngle = rotation.angle
        }
      } else if connection.isVideoOrientationSupported {
        connection.videoOrientation = rotation.orientation
      }
    }
  }

  private nonisolated static func configureMovie(
    _ session: AVCaptureSession, _ photo: AVCapturePhotoOutput, _ movie: AVCaptureMovieFileOutput
  ) -> Bool {
    guard let microphone = AVCaptureDevice.default(for: .audio),
      let input = try? AVCaptureDeviceInput(device: microphone)
    else { return false }
    session.beginConfiguration()
    defer { session.commitConfiguration() }
    session.removeOutput(photo)
    if session.canSetSessionPreset(.hd1280x720) { session.sessionPreset = .hd1280x720 }
    guard session.canAddInput(input) else { return false }
    session.addInput(input)
    guard session.canAddOutput(movie) else { return false }
    session.addOutput(movie)
    return true
  }

  nonisolated func fileOutput(
    _ output: AVCaptureFileOutput, didStartRecordingTo fileURL: URL,
    from connections: [AVCaptureConnection]
  ) {
    DispatchQueue.main.async {
      guard fileURL.lastPathComponent == self.movieURL.lastPathComponent else { return }
      if self.phase == .discardingMovie {
        if self.movie.isRecording { self.movie.stopRecording() }
        return
      }
      self.send(.recording)
    }
  }

  nonisolated func fileOutput(
    _ output: AVCaptureFileOutput, didFinishRecordingTo fileURL: URL,
    from connections: [AVCaptureConnection], error: Error?
  ) {
    let reachedLimit = (error as? AVError)?.code == .maximumFileSizeReached
      && ((error as NSError?)?.userInfo[AVErrorRecordingSuccessfullyFinishedKey] as? Bool) == true
    let event: Event
    if (error as? AVError)?.code == .noDataCaptured {
      event = .emptyMovie
    } else {
      event = error == nil ? .stopped : (reachedLimit ? .sizeLimit : .failure)
    }
    DispatchQueue.main.async {
      self.movieWrites.leave()
      if fileURL.lastPathComponent != self.movieURL.lastPathComponent {
        self.queue.async { try? FileManager.default.removeItem(at: fileURL) }
        return
      }
      self.send(self.phase == .discardingMovie ? .stopped : event)
    }
  }

  nonisolated func photoOutput(
    _ output: AVCapturePhotoOutput, didFinishProcessingPhoto photo: AVCapturePhoto, error: Error?
  ) {
    let data = error == nil ? photo.fileDataRepresentation() : nil
    DispatchQueue.main.async {
      guard case .capturing(let size) = self.phase else { return }
      guard let data else { return self.send(.failure) }
      self.queue.async {
        let jpeg = Self.croppedJPEG(data, previewSize: size)
        DispatchQueue.main.async {
          guard let jpeg else { return self.send(.failure) }
          self.send(.photo(jpeg))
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

  @objc private func close() { send(.cancel) }

  private func finish(_ result: Result<Capture?, Error>) {
    NotificationCenter.default.removeObserver(self)
    queue.async { [session, movie] in
      if movie.isRecording { movie.stopRecording() }
      session.stopRunning()
    }
    // Keep the recording delegate alive after dismissal. AVFoundation can finish writing
    // after stopRunning() and sends one finish callback per start, even for an empty movie.
    movieWrites.notify(queue: queue) { [self, movieURL] in
      withExtendedLifetime(self) {
        if case .success(.some) = result { return }
        try? FileManager.default.removeItem(at: movieURL)
      }
    }
    if presentingViewController != nil {
      dismiss(animated: false) { [completion] in completion.resume(with: result) }
    } else {
      completion.resume(with: result)
    }
  }
}
