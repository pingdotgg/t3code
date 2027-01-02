@preconcurrency import AVFoundation
import ExpoModulesCore
import UIKit
import os

struct T3CameraStateRecord: Record {
  @Field var status: String = "off"
  @Field var position: String = "back"
  @Field var canFlip: Bool = false
  @Field var reason: String?
}

final class T3CameraSession: @unchecked Sendable {
  static let shared = T3CameraSession()

  private static let captureTimeout: TimeInterval = 5

  private let session = AVCaptureSession()
  private let queue = DispatchQueue(label: "com.t3tools.attachment-picker.camera", qos: .userInitiated)
  private let listener = OSAllocatedUnfairLock<(@Sendable (T3CameraStateRecord) -> Void)?>(initialState: nil)
  private let captureAngle = OSAllocatedUnfairLock<CGFloat?>(initialState: nil)
  @MainActor private lazy var rotation = T3CameraRotation { [captureAngle] angle in
    captureAngle.withLock { $0 = angle }
  }

  private let output = AVCapturePhotoOutput()
  private var input: AVCaptureDeviceInput?
  private var isWanted = false
  private var captures: [Int64: T3PhotoCapture] = [:]
  private var observers: [any NSObjectProtocol] = []

  private init() {
    // Video-only: leave the app audio session untouched so voice input and music continue uninterrupted.
    session.usesApplicationAudioSession = false
    session.automaticallyConfiguresApplicationAudioSession = false
  }

  func observe(_ onState: (@Sendable (T3CameraStateRecord) -> Void)?) {
    listener.withLock { $0 = onState }
  }

  static func access() -> String {
    guard
      Bundle.main.object(forInfoDictionaryKey: "NSCameraUsageDescription") != nil,
      device(.back) != nil || device(.front) != nil
    else { return "unavailable" }
    switch AVCaptureDevice.authorizationStatus(for: .video) {
    case .authorized: return "granted"
    case .notDetermined: return "undetermined"
    case .restricted: return "restricted"
    case .denied: return "denied"
    @unknown default: return "denied"
    }
  }

  static func requestAccess() async -> String {
    if access() == "undetermined" {
      _ = await AVCaptureDevice.requestAccess(for: .video)
    }
    return access()
  }

  func start(_ position: AVCaptureDevice.Position) {
    queue.async { [self] in
      guard Self.access() == "granted" else { return }
      isWanted = true
      if !session.isRunning { publish("starting", at: position) }
      do {
        try use(position)
        observeSession()
        if !session.isRunning { session.startRunning() }
        if session.isRunning {
          publish("running")
        } else if session.isInterrupted {
          publish("paused", reason: "paused by the system.")
        } else {
          publish("failed", reason: "The camera did not start.")
        }
      } catch {
        publish("failed", reason: error.localizedDescription)
      }
    }
  }

  func stop() {
    queue.async { [self] in
      isWanted = false
      observers.forEach(NotificationCenter.default.removeObserver)
      observers = []
      if session.isRunning { session.stopRunning() }
      publish("off")
    }
  }

  func suspendForExternalCamera() async -> Bool {
    await withCheckedContinuation { continuation in
      queue.async { [self] in
        let shouldResume = isWanted
        if session.isRunning {
          session.stopRunning()
        }
        continuation.resume(returning: shouldResume)
      }
    }
  }

  func resumeAfterExternalCamera(delayMilliseconds: Int = 0) {
    let work: @Sendable () -> Void = { [self] in
      guard isWanted, Self.access() == "granted" else { return }
      if !session.isRunning {
        session.startRunning()
      }
      if session.isRunning {
        publish("running")
      }
    }
    if delayMilliseconds > 0 {
      queue.asyncAfter(deadline: .now() + .milliseconds(delayMilliseconds), execute: work)
    } else {
      queue.async(execute: work)
    }
  }

  func takePhoto() async throws -> T3ExportedImageRecord {
    let angle = captureAngle.withLock { $0 }
    let data: Data = try await withCheckedThrowingContinuation { continuation in
      queue.async { [self] in
        guard session.isRunning else {
          continuation.resume(throwing: T3AttachmentPickerError("The camera is not running."))
          return
        }
        if let angle,
          let connection = output.connection(with: .video),
          connection.isVideoRotationAngleSupported(angle) {
          connection.videoRotationAngle = angle
        }
        let settings = AVCapturePhotoSettings(format: [
          AVVideoCodecKey: AVVideoCodecType.jpeg,
          AVVideoCompressionPropertiesKey: [AVVideoQualityKey: 0.8],
        ])
        settings.photoQualityPrioritization = .speed
        let id = settings.uniqueID
        let capture = T3PhotoCapture { [self] result in
          queue.async { self.captures[id] = nil }
          continuation.resume(with: result)
        }
        captures[id] = capture
        output.capturePhoto(with: settings, delegate: capture)
        queue.asyncAfter(deadline: .now() + Self.captureTimeout) {
          capture.finish(.failure(T3AttachmentPickerError("The camera did not answer.")))
        }
      }
    }
    return try T3PhotoLibrary.write(
      data,
      type: .jpeg,
      name: "photo-\(Int(Date().timeIntervalSince1970 * 1000))"
    )
  }

  @MainActor
  func attach(_ layer: AVCaptureVideoPreviewLayer) {
    rotation.add(layer)
    link(layer, to: session)
  }

  @MainActor
  func detach(_ layer: AVCaptureVideoPreviewLayer) {
    rotation.remove(layer)
    link(layer, to: nil)
  }

  private func link(_ layer: AVCaptureVideoPreviewLayer, to target: AVCaptureSession?) {
    queue.async { [self] in
      session.beginConfiguration()
      layer.session = target
      session.commitConfiguration()
      Task { @MainActor in rotation.apply() }
    }
  }

  private func use(_ position: AVCaptureDevice.Position) throws {
    guard let device = Self.device(position) ?? Self.device(position == .back ? .front : .back) else {
      throw T3AttachmentPickerError("This device has no camera.")
    }
    guard input?.device != device else { return }
    let next = try AVCaptureDeviceInput(device: device)

    session.beginConfiguration()
    defer { session.commitConfiguration() }
    if session.canSetSessionPreset(.photo) { session.sessionPreset = .photo }
    let previous = input
    if let previous { session.removeInput(previous) }
    guard session.canAddInput(next) else {
      if let previous { session.addInput(previous) }
      throw T3AttachmentPickerError("The camera could not be used.")
    }
    session.addInput(next)
    input = next
    if session.outputs.isEmpty {
      guard session.canAddOutput(output) else {
        throw T3AttachmentPickerError("The camera could not be used.")
      }
      session.addOutput(output)
    }
    configurePhotoOutput()
    if session.isMultitaskingCameraAccessSupported { session.isMultitaskingCameraAccessEnabled = true }
    Self.zoomToMainLens(device)
    Task { @MainActor in rotation.device = device }
  }

  private func configurePhotoOutput() {
    output.maxPhotoQualityPrioritization = .speed
    if output.isZeroShutterLagSupported { output.isZeroShutterLagEnabled = true }
    if output.isResponsiveCaptureSupported { output.isResponsiveCaptureEnabled = true }
    if output.isFastCapturePrioritizationSupported { output.isFastCapturePrioritizationEnabled = true }
  }

  private static func device(_ position: AVCaptureDevice.Position) -> AVCaptureDevice? {
    let types: [AVCaptureDevice.DeviceType] =
      position == .back
      ? [.builtInTripleCamera, .builtInDualWideCamera, .builtInDualCamera, .builtInWideAngleCamera]
      : [.builtInTrueDepthCamera, .builtInWideAngleCamera]
    return types.lazy.compactMap { AVCaptureDevice.default($0, for: .video, position: position) }.first
  }

  private static func zoomToMainLens(_ device: AVCaptureDevice) {
    guard
      device.constituentDevices.contains(where: { $0.deviceType == .builtInUltraWideCamera }),
      let main = device.virtualDeviceSwitchOverVideoZoomFactors.first,
      (try? device.lockForConfiguration()) != nil
    else { return }
    device.videoZoomFactor = min(CGFloat(truncating: main), device.maxAvailableVideoZoomFactor)
    device.unlockForConfiguration()
  }

  private func publish(
    _ status: String,
    at position: AVCaptureDevice.Position? = nil,
    reason: String? = nil
  ) {
    let resolvedPosition = position ?? input?.device.position ?? .back
    let state = T3CameraStateRecord()
    state.status = status
    state.position = resolvedPosition == .front ? "front" : "back"
    state.canFlip = Self.device(.back) != nil && Self.device(.front) != nil
    state.reason = reason
    listener.withLock { $0 }?(state)
  }

  private func observeSession() {
    guard observers.isEmpty else { return }
    observers = [
      observe(AVCaptureSession.wasInterruptedNotification) { [self] notification in
        let raw = notification.userInfo?[AVCaptureSessionInterruptionReasonKey] as? Int
        publish("paused", reason: Self.sentence(for: raw.flatMap(AVCaptureSession.InterruptionReason.init)))
      },
      observe(AVCaptureSession.interruptionEndedNotification) { [self] _ in publish("running") },
      observe(AVCaptureSession.runtimeErrorNotification) { [self] notification in
        let error = notification.userInfo?[AVCaptureSessionErrorKey] as? AVError
        if error?.code == .mediaServicesWereReset { session.startRunning() }
        if session.isRunning {
          publish("running")
        } else {
          publish("failed", reason: error?.localizedDescription ?? "The camera stopped.")
        }
      },
    ]
  }

  private func observe(
    _ name: Notification.Name,
    _ handle: @escaping @Sendable (Notification) -> Void
  ) -> any NSObjectProtocol {
    NotificationCenter.default.addObserver(forName: name, object: session, queue: nil) { [weak self] notification in
      nonisolated(unsafe) let notification = notification
      self?.queue.async {
        if self?.isWanted == true { handle(notification) }
      }
    }
  }

  private static func sentence(for reason: AVCaptureSession.InterruptionReason?) -> String {
    switch reason {
    case .videoDeviceInUseByAnotherClient: return "another app is using the camera."
    case .videoDeviceNotAvailableWithMultipleForegroundApps: return "paused while another app shares the screen."
    case .videoDeviceNotAvailableDueToSystemPressure: return "paused while the device is too hot."
    default: return "paused by the system."
    }
  }
}

private final class T3PhotoCapture: NSObject, AVCapturePhotoCaptureDelegate, Sendable {
  private let answer: @Sendable (Result<Data, any Error>) -> Void
  private let isAnswered = OSAllocatedUnfairLock(initialState: false)

  init(answer: @escaping @Sendable (Result<Data, any Error>) -> Void) {
    self.answer = answer
  }

  func finish(_ result: Result<Data, any Error>) {
    let first = isAnswered.withLock { answered in
      defer { answered = true }
      return !answered
    }
    if first { answer(result) }
  }

  func photoOutput(
    _ output: AVCapturePhotoOutput,
    didFinishProcessingPhoto photo: AVCapturePhoto,
    error: (any Error)?
  ) {
    if let error {
      finish(.failure(error))
    } else if let data = photo.fileDataRepresentation() {
      finish(.success(data))
    } else {
      finish(.failure(T3AttachmentPickerError("The camera returned no photo.")))
    }
  }
}

@MainActor
private final class T3CameraRotation {
  private let layers = NSHashTable<AVCaptureVideoPreviewLayer>.weakObjects()
  private let onCaptureAngle: @Sendable (CGFloat?) -> Void
  private var coordinator: AVCaptureDevice.RotationCoordinator?
  private var previewObservation: NSKeyValueObservation?
  private var captureObservation: NSKeyValueObservation?

  init(onCaptureAngle: @escaping @Sendable (CGFloat?) -> Void) {
    self.onCaptureAngle = onCaptureAngle
  }

  var device: AVCaptureDevice? {
    didSet {
      if device != oldValue { follow() }
    }
  }

  func add(_ layer: AVCaptureVideoPreviewLayer) {
    layers.add(layer)
    follow()
  }

  func remove(_ layer: AVCaptureVideoPreviewLayer) {
    layers.remove(layer)
    follow()
  }

  func apply() {
    guard let angle = coordinator?.videoRotationAngleForHorizonLevelPreview else { return }
    for layer in layers.allObjects {
      if let connection = layer.connection, connection.isVideoRotationAngleSupported(angle) {
        connection.videoRotationAngle = angle
      }
    }
  }

  private func follow() {
    previewObservation = nil
    captureObservation = nil
    coordinator = device.map {
      AVCaptureDevice.RotationCoordinator(device: $0, previewLayer: layers.anyObject)
    }
    onCaptureAngle(coordinator?.videoRotationAngleForHorizonLevelCapture)
    previewObservation = coordinator?.observe(\.videoRotationAngleForHorizonLevelPreview) { _, _ in
      Task { @MainActor [weak self] in self?.apply() }
    }
    captureObservation = coordinator?.observe(\.videoRotationAngleForHorizonLevelCapture) { [onCaptureAngle] coordinator, _ in
      onCaptureAngle(coordinator.videoRotationAngleForHorizonLevelCapture)
    }
    apply()
  }
}
