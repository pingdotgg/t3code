import AVFoundation
import AVKit
import CoreMedia
import UIKit

final class T3NativeVideoPresentation: NSObject, AVPlayerViewControllerDelegate,
  UIAdaptivePresentationControllerDelegate {
  let identifier: String
  private let controller = AVPlayerViewController()
  private let onPlaybackChange: (Bool) -> Void
  private let completion: (Error?) -> Void
  private let spinner = UIActivityIndicatorView(style: .large)
  private var observations: [NSKeyValueObservation] = []
  private var bufferObservation: NSKeyValueObservation?
  private var didStartInitialPlayback = false
  private var didNudgeInitialPlayback = false
  private var backgroundObserver: NSObjectProtocol?
  private var playbackError: Error?
  private var presented = false
  private var dismissRequested = false
  private var finished = false
  private struct AudioSessionConfiguration {
    let category: AVAudioSession.Category
    let mode: AVAudioSession.Mode
    let options: AVAudioSession.CategoryOptions

    init(_ session: AVAudioSession) {
      category = session.category
      mode = session.mode
      options = session.categoryOptions
    }
  }
  private var previousAudioSession: AudioSessionConfiguration?
  private weak var fullScreenController: UIViewController?
  private var embedded = false

  init(identifier: String, url: URL, title: String,
       onPlaybackChange: @escaping (Bool) -> Void, completion: @escaping (Error?) -> Void) {
    self.identifier = identifier
    self.onPlaybackChange = onPlaybackChange
    self.completion = completion
    super.init()

    let item = AVPlayerItem(url: url)
    let metadata = AVMutableMetadataItem()
    metadata.identifier = .commonIdentifierTitle
    metadata.value = title as NSString
    item.externalMetadata = [metadata]
    let player = AVPlayer(playerItem: item)
    controller.player = player
    controller.delegate = self
    controller.overrideUserInterfaceStyle = .dark
    controller.allowsPictureInPicturePlayback = false

    controller.loadViewIfNeeded()
    if let overlay = controller.contentOverlayView {
      spinner.color = .white
      spinner.isUserInteractionEnabled = false
      spinner.hidesWhenStopped = true
      spinner.translatesAutoresizingMaskIntoConstraints = false
      overlay.addSubview(spinner)
      NSLayoutConstraint.activate([
        spinner.centerXAnchor.constraint(equalTo: overlay.centerXAnchor),
        spinner.centerYAnchor.constraint(equalTo: overlay.centerYAnchor),
      ])
    }

    observations = [
      item.observe(\.status, options: [.initial, .new]) { [weak self] _, _ in
        DispatchQueue.main.async { [weak self] in self?.updateStartup() }
      },
      player.observe(\.reasonForWaitingToPlay) { [weak self] _, _ in
        DispatchQueue.main.async { [weak self] in self?.updateStartup() }
      },
      player.observe(\.timeControlStatus, options: [.old, .new]) { [weak self] _, change in
        guard let status = change.newValue, status != change.oldValue else { return }
        DispatchQueue.main.async { [weak self] in
          guard let self, !self.finished else { return }
          if status == .paused, self.controller.player?.currentItem?.status == .failed {
            self.updateStartup()
            return
          }
          // Waiting keeps the playback request alive through buffering and seeks.
          if status != .waitingToPlayAtSpecifiedRate {
            self.didStartInitialPlayback = true
            self.onPlaybackChange(status == .playing)
          }
          self.updateStartup()
        }
      }
    ]
    bufferObservation = item.observe(\.loadedTimeRanges) { [weak self] _, _ in
      DispatchQueue.main.async { [weak self] in self?.updateStartup() }
    }
    backgroundObserver = NotificationCenter.default.addObserver(
      forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main
    ) { [weak self] _ in
      MainActor.assumeIsolated {
        self?.didStartInitialPlayback = true
        self?.controller.player?.pause()
        self?.updateStartup()
      }
    }
  }

  private func updateStartup() {
    guard !finished, !dismissRequested, let player = controller.player,
      let item = player.currentItem else { return }
    if item.status == .failed {
      spinner.stopAnimating()
      playbackError = item.error ?? NSError(
        domain: "T3NativeVideo",
        code: 1,
        userInfo: [NSLocalizedDescriptionKey: "This video couldn't be played on this device."]
      )
      dismiss()
      return
    }
    if player.timeControlStatus == .playing { didStartInitialPlayback = true }
    // AVKit can display a black first frame long before playback starts.
    let isBuffering = player.timeControlStatus == .waitingToPlayAtSpecifiedRate
      || (item.status == .unknown && !didStartInitialPlayback)
    if isBuffering {
      spinner.startAnimating()
    } else {
      spinner.stopAnimating()
    }
    if didStartInitialPlayback || didNudgeInitialPlayback {
      bufferObservation?.invalidate()
      bufferObservation = nil
      return
    }
    guard UIApplication.shared.applicationState == .active, item.status == .readyToPlay,
      player.timeControlStatus == .waitingToPlayAtSpecifiedRate,
      player.reasonForWaitingToPlay == .toMinimizeStalls else { return }

    let duration = item.duration.seconds
    let required = duration.isFinite && duration > 0 ? min(1.0, duration) : 1.0
    guard contiguousBufferedSeconds(for: item) >= required else { return }
    didNudgeInitialPlayback = true
    player.playImmediately(atRate: 1.0)
  }

  private func contiguousBufferedSeconds(for item: AVPlayerItem) -> Double {
    let start = item.currentTime().seconds
    guard start.isFinite else { return 0 }
    var end = start
    for value in item.loadedTimeRanges {
      let range = value.timeRangeValue
      // Allow small presentation timestamp offsets, but not gaps after a seek.
      if range.start.seconds > end + 0.05 { break }
      end = max(end, range.end.seconds)
    }
    return end - start
  }

  func present(from presenter: UIViewController, sources: T3PresentationSources, sourceIdentifier: String) {
    let audioSession = AVAudioSession.sharedInstance()
    previousAudioSession = AudioSessionConfiguration(audioSession)
    do {
      try audioSession.setCategory(.playback, mode: .moviePlayback)
    } catch {
      NSLog("T3 video audio session: %@", error.localizedDescription)
    }
    // AVKit exposes programmatic inline-to-full-screen entry through this selector.
    // This is the same guarded entry point used by expo-video's enterFullscreen().
    let enterFullScreen = NSSelectorFromString("enterFullScreenAnimated:completionHandler:")
    if let source = sources.view(for: sourceIdentifier), source.window != nil,
      controller.responds(to: enterFullScreen) {
      // AVKit owns the transition from its inline view to full screen. Using a
      // separate UIKit zoom transition prevents its native Close action from exiting.
      var responder: UIResponder? = source
      while let current = responder, !(current is UIViewController) { responder = current.next }
      let parent = responder as? UIViewController ?? presenter
      embedded = true
      parent.addChild(controller)
      controller.view.frame = source.bounds
      controller.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
      source.addSubview(controller.view)
      controller.didMove(toParent: parent)
      controller.view.layoutIfNeeded()
      controller.perform(enterFullScreen, with: true, with: nil)
      controller.player?.play()
    } else {
      guard presenter.viewIfLoaded?.window != nil, presenter.presentedViewController == nil else {
        playbackError = NSError(
          domain: "T3NativeVideo",
          code: 2,
          userInfo: [NSLocalizedDescriptionKey: "The video preview is no longer available."]
        )
        finish()
        return
      }
      presenter.present(controller, animated: true) { [self] in
        presented = true
        if dismissRequested {
          dismiss()
        } else if !didStartInitialPlayback, controller.player?.timeControlStatus == .paused,
          UIApplication.shared.applicationState == .active {
          controller.player?.play()
        }
      }
      controller.presentationController?.delegate = self
      if UIApplication.shared.applicationState == .active { controller.player?.play() }
    }
  }

  func dismiss() {
    dismissRequested = true
    guard !finished else { return }
    guard presented else {
      let neverPresented = embedded
        ? fullScreenController == nil
        : controller.presentingViewController == nil && !controller.isBeingPresented
      if neverPresented { finish() }
      return
    }
    (fullScreenController ?? controller).dismiss(animated: true) { [self] in finish() }
  }

  func playerViewController(
    _ playerViewController: AVPlayerViewController,
    willBeginFullScreenPresentationWithAnimationCoordinator coordinator: UIViewControllerTransitionCoordinator
  ) {
    fullScreenController = coordinator.viewController(forKey: .to)
    coordinator.animate(alongsideTransition: nil) { [weak self] context in
      guard let self else { return }
      if context.isCancelled {
        finish()
      } else {
        presented = true
        if dismissRequested { dismiss() }
      }
    }
  }

  func playerViewController(
    _ playerViewController: AVPlayerViewController,
    willEndFullScreenPresentationWithAnimationCoordinator coordinator: UIViewControllerTransitionCoordinator
  ) {
    coordinator.animate(alongsideTransition: nil) { [weak self] context in
      if !context.isCancelled { self?.finish() }
    }
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    finish()
  }

  private func finish() {
    guard !finished else { return }
    finished = true
    controller.player?.pause()
    if embedded {
      controller.willMove(toParent: nil)
      controller.view.removeFromSuperview()
      controller.removeFromParent()
    }
    observations.forEach { $0.invalidate() }
    observations.removeAll()
    bufferObservation?.invalidate()
    bufferObservation = nil
    spinner.stopAnimating()
    spinner.removeFromSuperview()
    controller.player = nil
    if let backgroundObserver { NotificationCenter.default.removeObserver(backgroundObserver) }
    backgroundObserver = nil
    let audioSession = AVAudioSession.sharedInstance()
    // Still what present() set, allowing the .mixWithOthers flip expo-video
    // makes when the inline players pause under this preview. A recorder that
    // claimed the session since owns it.
    if let previousAudioSession, audioSession.category == .playback,
      audioSession.mode == .moviePlayback,
      audioSession.categoryOptions.isSubset(of: [.mixWithOthers]) {
      try? audioSession.setCategory(
        previousAudioSession.category,
        mode: previousAudioSession.mode,
        options: previousAudioSession.options
      )
      // Deactivating with notification lets interrupted apps resume.
      try? audioSession.setActive(false, options: [.notifyOthersOnDeactivation])
    }
    completion(playbackError)
  }
}
