import AVKit
import UIKit

final class T3NativeVideoPresentation: NSObject, AVPlayerViewControllerDelegate,
  UIAdaptivePresentationControllerDelegate {
  let identifier: String
  private let controller = AVPlayerViewController()
  private let completion: (Error?) -> Void
  private var itemObservation: NSKeyValueObservation?
  private var playbackObservation: NSKeyValueObservation?
  private var startupObservations: [NSKeyValueObservation] = []
  private let startupSpinner = UIActivityIndicatorView(style: .large)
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
    self.completion = completion
    super.init()

    let item = AVPlayerItem(url: url)
    let metadata = AVMutableMetadataItem()
    metadata.identifier = .commonIdentifierTitle
    metadata.value = title as NSString
    item.externalMetadata = [metadata]
    let player = AVPlayer(playerItem: item)
    controller.player = player
    playbackObservation = player.observe(\.timeControlStatus, options: [.new]) { player, _ in
      // Waiting keeps the playback request alive through buffering and seeks.
      if player.timeControlStatus != .waitingToPlayAtSpecifiedRate {
        onPlaybackChange(player.timeControlStatus == .playing)
      }
    }
    controller.delegate = self
    controller.overrideUserInterfaceStyle = .dark
    controller.allowsPictureInPicturePlayback = false

    itemObservation = item.observe(\.status, options: [.initial, .new]) { [weak self] item, _ in
      guard item.status == .failed else { return }
      DispatchQueue.main.async {
        guard let self else { return }
        self.playbackError = item.error ?? NSError(
          domain: "T3NativeVideo",
          code: 1,
          userInfo: [NSLocalizedDescriptionKey: "This video couldn't be played on this device."]
        )
        self.dismiss()
      }
    }
    // AVKit shows only a black frame while the first seconds buffer.
    controller.loadViewIfNeeded()
    if let overlay = controller.contentOverlayView {
      startupSpinner.color = .white
      startupSpinner.translatesAutoresizingMaskIntoConstraints = false
      overlay.addSubview(startupSpinner)
      NSLayoutConstraint.activate([
        startupSpinner.centerXAnchor.constraint(equalTo: overlay.centerXAnchor),
        startupSpinner.centerYAnchor.constraint(equalTo: overlay.centerYAnchor),
      ])
    }
    startupObservations = [
      player.observe(\.timeControlStatus, options: [.new]) { [weak self] player, _ in
        let status = player.timeControlStatus
        DispatchQueue.main.async {
          guard let self, !self.startupObservations.isEmpty else { return }
          if status == .waitingToPlayAtSpecifiedRate {
            self.startupSpinner.startAnimating()
          } else {
            self.startupSpinner.stopAnimating()
            if status == .playing { self.startupObservations = [] }
          }
        }
      },
      item.observe(\.loadedTimeRanges) { [weak self] _, _ in
        DispatchQueue.main.async {
          guard let self else { return }
          self.startBufferedPlayback()
        }
      },
      player.observe(\.reasonForWaitingToPlay) { [weak self] _, _ in
        DispatchQueue.main.async {
          guard let self else { return }
          self.startBufferedPlayback()
        }
      },
    ]
    backgroundObserver = NotificationCenter.default.addObserver(
      forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main
    ) { [weak self] _ in self?.controller.player?.pause() }
  }

  // AVPlayer holds the first frame until it expects to play through without stalling, which
  // takes many seconds when the bitrate is above what the link carries. Start once a second
  // is buffered instead. Stalls after playback has started wait as before.
  private func startBufferedPlayback() {
    guard !finished, !startupObservations.isEmpty, let player = controller.player,
      let item = player.currentItem else { return }
    guard UIApplication.shared.applicationState == .active, item.status == .readyToPlay,
      player.timeControlStatus == .waitingToPlayAtSpecifiedRate,
      player.reasonForWaitingToPlay == .toMinimizeStalls else { return }
    let start = item.currentTime().seconds
    guard start.isFinite else { return }
    var end = start
    for value in item.loadedTimeRanges {
      let range = value.timeRangeValue
      // Allows a first timestamp slightly after the start, but not the gap a seek leaves.
      if range.start.seconds > end + 0.05 { break }
      end = max(end, range.end.seconds)
    }
    let duration = item.duration.seconds
    guard end - start >= (duration.isFinite && duration > 0 ? min(1, duration) : 1) else { return }
    startupSpinner.stopAnimating()
    startupObservations = []
    player.playImmediately(atRate: 1)
  }

  func present(from presenter: UIViewController, sources: T3PresentationSources, sourceIdentifier: String) {
    // AVKit exposes programmatic inline-to-full-screen entry through this selector.
    // This is the same guarded entry point used by expo-video's enterFullscreen().
    let enterFullScreen = NSSelectorFromString("enterFullScreenAnimated:completionHandler:")
    let source = sources.view(for: sourceIdentifier).flatMap { view in
      view.window != nil && controller.responds(to: enterFullScreen) ? view : nil
    }
    // UIKit drops a presentation it cannot start without calling back, which would leave
    // the caller waiting for a video that never opens. Checked before the audio session is taken.
    if source == nil,
      presenter.viewIfLoaded?.window == nil || presenter.presentedViewController != nil {
      playbackError = NSError(
        domain: "T3NativeVideo",
        code: 2,
        userInfo: [NSLocalizedDescriptionKey: "The video preview is no longer available."]
      )
      finish()
      return
    }
    let audioSession = AVAudioSession.sharedInstance()
    previousAudioSession = AudioSessionConfiguration(audioSession)
    do {
      try audioSession.setCategory(.playback, mode: .moviePlayback)
    } catch {
      NSLog("T3 video audio session: %@", error.localizedDescription)
    }
    if let source {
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
      // Loading starts with the transition instead of after it.
      let playsDuringTransition = UIApplication.shared.applicationState == .active
      presenter.present(controller, animated: true) { [self] in
        presented = true
        if dismissRequested {
          dismiss()
        } else if !playsDuringTransition, UIApplication.shared.applicationState == .active {
          controller.player?.play()
        }
      }
      controller.presentationController?.delegate = self
      if playsDuringTransition { controller.player?.play() }
    }
  }

  func dismiss() {
    dismissRequested = true
    guard !finished else { return }
    guard presented else {
      if embedded && fullScreenController == nil { finish() }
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
    itemObservation = nil
    playbackObservation = nil
    startupObservations = []
    startupSpinner.removeFromSuperview()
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
