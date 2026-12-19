import AVFoundation
import CoreHaptics
import UIKit

@MainActor
final class T3TactileInkHapticsEngine: NSObject {
  private let configureRecordingSession: Bool
  private var enabled = true
  private nonisolated(unsafe) var engine: CHHapticEngine?
  private var engineGeneration: UInt64 = 0
  private nonisolated(unsafe) var savedRecordingHapticsPreference: Bool?
  private var transient: (any CHHapticPatternPlayer)?
  private var strokeActive = false
  private var lastGrain: TimeInterval = 0
  private var distance: Double = 0

  init(configureRecordingSession: Bool) {
    self.configureRecordingSession = configureRecordingSession
    super.init()
    for name in [UIApplication.didEnterBackgroundNotification, UIApplication.willResignActiveNotification] {
      NotificationCenter.default.addObserver(self, selector: #selector(suspendHaptics(_:)), name: name, object: nil)
    }
  }

  deinit {
    NotificationCenter.default.removeObserver(self)
    engine?.stop(completionHandler: nil)
    if let saved = savedRecordingHapticsPreference {
      try? AVAudioSession.sharedInstance().setAllowHapticsAndSystemSoundsDuringRecording(saved)
      savedRecordingHapticsPreference = nil
    }
  }

  func setEnabled(_ enabled: Bool) {
    self.enabled = enabled
    if !enabled { stop() }
  }

  func prewarm() {
    #if !targetEnvironment(simulator)
    guard enabled, CHHapticEngine.capabilitiesForHardware().supportsHaptics,
          UIApplication.shared.applicationState == .active else { return }
    if engine == nil {
      _ = createEngine()
    }
    let generation = engineGeneration
    engine?.start(completionHandler: { @Sendable [weak self] error in
      guard error != nil else { return }
      Task { @MainActor [weak self] in
        guard let self, self.engineGeneration == generation else { return }
        self.stop()
      }
    })
    #endif
  }

  func beginStroke() {
    cancelStroke()
    guard startEngine() != nil else { return }
    strokeActive = true
    lastGrain = CACurrentMediaTime()
    distance = 0
    tap(intensity: 0.10, sharpness: 0.18)
  }

  func updateMotion(speedPointsPerSecond speed: Double, travelDistancePoints travel: Double, pressure: Double?) {
    guard strokeActive, engine != nil else { return }
    guard speed >= 18 else { return }

    distance += travel
    let now = CACurrentMediaTime()
    guard distance >= 16 && now - lastGrain >= 0.042 else { return }

    distance.formTruncatingRemainder(dividingBy: 16)
    lastGrain = now
    let speedFactor = Float(speed / (speed + 420))
    let pressureFactor = Float(pressure ?? 0.35)
    let weight = 0.55 * speedFactor + 0.45 * pressureFactor
    tap(intensity: 0.06 + 0.06 * weight, sharpness: 0.14 + 0.08 * weight)
  }

  func endStroke() {
    cancelStroke()
  }

  func cancelStroke() {
    strokeActive = false
    distance = 0
    try? transient?.stop(atTime: CHHapticTimeImmediate)
    transient = nil
  }

  func playPreviewTap() {
    guard startEngine() != nil else { return }
    tap(intensity: 0.12, sharpness: 0.20)
  }

  @objc private func suspendHaptics(_ notification: Notification) {
    stop()
  }

  func stop() {
    cancelStroke()
    engineGeneration &+= 1
    engine?.stop(completionHandler: nil)
    engine = nil
    restoreRecordingSessionIfNeeded()
  }

  private func restoreRecordingSessionIfNeeded() {
    guard let saved = savedRecordingHapticsPreference else { return }
    savedRecordingHapticsPreference = nil
    try? AVAudioSession.sharedInstance().setAllowHapticsAndSystemSoundsDuringRecording(saved)
  }

  private func createEngine() -> CHHapticEngine? {
    #if targetEnvironment(simulator)
    return nil
    #else
    let session = AVAudioSession.sharedInstance()
    if configureRecordingSession {
      if savedRecordingHapticsPreference == nil {
        savedRecordingHapticsPreference = session.allowHapticsAndSystemSoundsDuringRecording
      }
      try? session.setAllowHapticsAndSystemSoundsDuringRecording(true)
    }
    do {
      let engine = configureRecordingSession
        ? try CHHapticEngine(audioSession: session)
        : try CHHapticEngine()
      engine.playsHapticsOnly = true
      engine.isAutoShutdownEnabled = true
      engineGeneration &+= 1
      let generation = engineGeneration
      let invalidate: @Sendable () -> Void = { [weak self] in
        Task { @MainActor [weak self] in
          guard let self, self.engineGeneration == generation else { return }
          self.stop()
        }
      }
      engine.stoppedHandler = { @Sendable _ in invalidate() }
      engine.resetHandler = { @Sendable in invalidate() }
      self.engine = engine
      return engine
    } catch {
      restoreRecordingSessionIfNeeded()
      return nil
    }
    #endif
  }

  private func startEngine() -> CHHapticEngine? {
    #if targetEnvironment(simulator)
    return nil
    #else
    guard enabled, CHHapticEngine.capabilitiesForHardware().supportsHaptics,
          UIApplication.shared.applicationState == .active else { return nil }
    if let existing = engine {
      do {
        try existing.start()
        return existing
      } catch {
        stop()
      }
    }
    guard let created = createEngine() else { return nil }
    do {
      try created.start()
      return created
    } catch {
      stop()
      return nil
    }
    #endif
  }

  private func tap(intensity: Float, sharpness: Float) {
    guard let engine else { return }
    let event = CHHapticEvent(
      eventType: .hapticTransient,
      parameters: [
        CHHapticEventParameter(parameterID: .hapticIntensity, value: intensity),
        CHHapticEventParameter(parameterID: .hapticSharpness, value: sharpness),
      ],
      relativeTime: 0
    )
    do {
      let pattern = try CHHapticPattern(events: [event], parameters: [])
      transient = try engine.makePlayer(with: pattern)
      try transient?.start(atTime: CHHapticTimeImmediate)
    } catch {
      transient = nil
    }
  }
}
