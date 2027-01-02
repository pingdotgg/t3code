@preconcurrency internal import AVFoundation
internal import Foundation
internal import NitroModules
internal import UIKit
internal import os

final class T3NitroAttachmentCamera: @unchecked Sendable {
  static let shared = T3NitroAttachmentCamera()

  private static let captureTimeout: TimeInterval = 5

  private let session = AVCaptureSession()
  private let queue = DispatchQueue(label: "com.t3tools.nitro.attachment-camera", qos: .userInitiated)
  private let listener = OSAllocatedUnfairLock<(@Sendable (AttachmentCameraState) -> Void)?>(initialState: nil)
  private let captureAngle = OSAllocatedUnfairLock<CGFloat?>(initialState: nil)
  @MainActor private lazy var rotation = T3NitroCameraRotation { [captureAngle] angle in
    captureAngle.withLock { $0 = angle }
  }

  private let output = AVCapturePhotoOutput()
  private var input: AVCaptureDeviceInput?
  private var isWanted = false
  private var captures: [Int64: T3NitroPhotoCapture] = [:]
  private var observers: [any NSObjectProtocol] = []

  private init() {
    session.usesApplicationAudioSession = false
    session.automaticallyConfiguresApplicationAudioSession = false
  }

  func observe(_ onState: (@Sendable (AttachmentCameraState) -> Void)?) {
    listener.withLock { $0 = onState }
  }

  func start(_ position: AVCaptureDevice.Position) {
    queue.async { [self] in
      guard AVCaptureDevice.authorizationStatus(for: .video) == .authorized else { return }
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
        if session.isRunning { session.stopRunning() }
        continuation.resume(returning: shouldResume)
      }
    }
  }

  func resumeAfterExternalCamera(delayMilliseconds: Int = 0) {
    let work: @Sendable () -> Void = { [self] in
      guard isWanted, AVCaptureDevice.authorizationStatus(for: .video) == .authorized else { return }
      if !session.isRunning { session.startRunning() }
      if session.isRunning { publish("running") }
    }
    if delayMilliseconds > 0 {
      queue.asyncAfter(deadline: .now() + .milliseconds(delayMilliseconds), execute: work)
    } else {
      queue.async(execute: work)
    }
  }

  func takePhotoData() async throws -> Data {
    let angle = captureAngle.withLock { $0 }
    return try await withCheckedThrowingContinuation { continuation in
      queue.async { [self] in
        guard session.isRunning else {
          continuation.resume(throwing: RuntimeError("The camera is not running."))
          return
        }
        if let angle,
          let connection = output.connection(with: .video),
          connection.isVideoRotationAngleSupported(angle) {
          connection.videoRotationAngle = angle
        }
        let settings = AVCapturePhotoSettings(format: [
          AVVideoCodecKey: AVVideoCodecType.jpeg,
          AVVideoCompressionPropertiesKey: [AVVideoQualityKey: 0.85]
        ])
        settings.photoQualityPrioritization = .speed
        let id = settings.uniqueID
        let capture = T3NitroPhotoCapture { [self] result in
          queue.async { self.captures[id] = nil }
          continuation.resume(with: result)
        }
        captures[id] = capture
        output.capturePhoto(with: settings, delegate: capture)
        queue.asyncAfter(deadline: .now() + Self.captureTimeout) {
          capture.finish(.failure(RuntimeError("The camera did not answer.")))
        }
      }
    }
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
      throw RuntimeError("This device has no camera.")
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
      throw RuntimeError("The camera could not be used.")
    }
    session.addInput(next)
    input = next
    if session.outputs.isEmpty {
      guard session.canAddOutput(output) else { throw RuntimeError("The camera could not be used.") }
      session.addOutput(output)
    }
    configurePhotoOutput()
    if session.isMultitaskingCameraAccessSupported { session.isMultitaskingCameraAccessEnabled = true }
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

  private func publish(
    _ status: String,
    at position: AVCaptureDevice.Position? = nil,
    reason: String = ""
  ) {
    let resolvedPosition = position ?? input?.device.position ?? .back
    let state = AttachmentCameraState(
      status: status,
      position: resolvedPosition == .front ? "front" : "back",
      canFlip: Self.device(.back) != nil && Self.device(.front) != nil,
      reason: reason
    )
    listener.withLock { $0 }?(state)
  }

  private func observeSession() {
    guard observers.isEmpty else { return }
    observers = [
      observe(AVCaptureSession.wasInterruptedNotification) { [self] _ in
        publish("paused", reason: "paused by the system.")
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
      }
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
}

private final class T3NitroPhotoCapture: NSObject, AVCapturePhotoCaptureDelegate, Sendable {
  private let answer: @Sendable (Result<Data, any Error>) -> Void
  private let isAnswered = OSAllocatedUnfairLock(initialState: false)

  init(answer: @escaping @Sendable (Result<Data, any Error>) -> Void) {
    self.answer = answer
  }

  func finish(_ result: Result<Data, any Error>) {
    let first = isAnswered.withLock { done in
      defer { done = true }
      return !done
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
      finish(.failure(RuntimeError("The camera returned no photo.")))
    }
  }
}

@MainActor
private final class T3NitroCameraRotation {
  private let layers = NSHashTable<AVCaptureVideoPreviewLayer>.weakObjects()
  private let onCaptureAngle: @Sendable (CGFloat?) -> Void
  private var coordinator: AVCaptureDevice.RotationCoordinator?
  private var previewObservation: NSKeyValueObservation?
  private var captureObservation: NSKeyValueObservation?

  init(onCaptureAngle: @escaping @Sendable (CGFloat?) -> Void) {
    self.onCaptureAngle = onCaptureAngle
  }

  var device: AVCaptureDevice? {
    didSet { if device != oldValue { follow() } }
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
    captureObservation = coordinator?.observe(
      \.videoRotationAngleForHorizonLevelCapture
    ) { [onCaptureAngle] coordinator, _ in
      onCaptureAngle(coordinator.videoRotationAngleForHorizonLevelCapture)
    }
    apply()
  }
}
