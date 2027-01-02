internal import AVFoundation
internal import AVKit
internal import CoreGraphics
internal import CoreMedia
internal import Foundation
internal import NitroModules
internal import NitroUIRenderer
internal import UIKit
internal import os

final class HybridVideoPlayerView: HybridVideoPlayerViewSpec {
  typealias AllowedChildrenType = Never

  let view = VideoPlayerHostView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  var url: String = ""
  var autoplay: Bool = false
  var muted: Bool = false { didSet { view.isMuted = muted } }
  var loop: Bool = false { didSet { view.isLooping = loop } }
  var showsControls: Bool = true { didSet { view.showsControls = showsControls } }

  private var loadedURL = ""

  func afterUpdate() throws {
    view.isMuted = muted
    view.isLooping = loop
    view.showsControls = showsControls
    if url != loadedURL {
      loadedURL = url
      view.load(urlString: url, autoplay: autoplay)
    }
  }

  func play() throws {
    view.play()
  }

  func pause() throws {
    view.pause()
  }

  private let frameCopyGeneration = OSAllocatedUnfairLock(initialState: 0)

  func cancelVideoFrameCopy() throws {
    frameCopyGeneration.withLock { $0 += 1 }
  }

  func copyVideoFrame() throws -> any Promise<Void> {
    let generation = frameCopyGeneration.withLock { $0 }
    let host = view
    return .async { @MainActor in
      guard let item = host.currentItem, item.status == .readyToPlay else {
        throw URLError(.resourceUnavailable)
      }
      var time = item.currentTime()
      if item.duration.isNumeric && time >= item.duration {
        time = max(.zero, item.duration - CMTime(value: 1, timescale: 1000))
      }
      let generator = AVAssetImageGenerator(asset: item.asset)
      generator.appliesPreferredTrackTransform = true
      generator.requestedTimeToleranceAfter = .zero
      generator.requestedTimeToleranceBefore = .zero
      let (image, _) = try await generator.image(at: time)
      guard self.frameCopyGeneration.withLock({ $0 == generation }) else { return }
      UIPasteboard.general.image = UIImage(cgImage: image)
    }
  }

  func setOnReady(listener: (any Callback<(Double, Double, Double), Void>)?) throws {
    view.onReady = listener
  }

  func setOnError(listener: (any Callback<(String), Void>)?) throws {
    view.onError = listener
  }
}

final class VideoPlayerHostView: UIView {
  private let controller = AVPlayerViewController()
  private var player: AVPlayer?
  var currentItem: AVPlayerItem? { player?.currentItem }
  private var statusObservation: NSKeyValueObservation?
  private var playbackObservation: NSKeyValueObservation?
  private var endObserver: NSObjectProtocol?
  private var attachedToParent = false

  var isMuted = false { didSet { player?.isMuted = isMuted } }
  var isLooping = false
  var showsControls = true { didSet { controller.showsPlaybackControls = showsControls } }
  var onReady: (any Callback<(Double, Double, Double), Void>)?
  var onError: (any Callback<(String), Void>)?

  override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = .black
    controller.showsPlaybackControls = true
    controller.allowsPictureInPicturePlayback = true
    controller.entersFullScreenWhenPlaybackBegins = false
    controller.exitsFullScreenWhenPlaybackEnds = true
    controller.view.backgroundColor = .black
    addSubview(controller.view)
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  deinit {
    teardownPlayer()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    controller.view.frame = bounds
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window != nil {
      attachControllerIfNeeded()
    } else {
      player?.pause()
      detachControllerIfNeeded()
    }
  }

  func load(urlString: String, autoplay: Bool) {
    teardownPlayer()
    guard !urlString.isEmpty, let url = URL(string: urlString) else { return }

    let item = AVPlayerItem(url: url)
    let newPlayer = AVPlayer(playerItem: item)
    newPlayer.isMuted = isMuted
    player = newPlayer
    controller.player = newPlayer

    statusObservation = item.observe(\.status, options: [.new]) { [weak self] item, _ in
      DispatchQueue.main.async {
        guard let self else { return }
        switch item.status {
        case .readyToPlay:
          let size = item.presentationSize
          let duration = item.duration.seconds
          let safeDuration = duration.isFinite && duration > 0 ? duration : 0
          self.onReady?.callAndForget(Double(size.width), Double(size.height), safeDuration)
        case .failed:
          self.onError?.callAndForget(
            item.error?.localizedDescription ?? "This video could not be played.")
        default:
          break
        }
      }
    }

    let owner = ObjectIdentifier(self)
    // AVKit's own controls start playback too, so follow the player rather than play().
    playbackObservation = newPlayer.observe(\.timeControlStatus, options: [.new]) { player, _ in
      guard player.timeControlStatus != .waitingToPlayAtSpecifiedRate else { return }
      PlaybackAudioSession.setPlaying(player.timeControlStatus == .playing, owner: owner)
    }

    endObserver = NotificationCenter.default.addObserver(
      forName: .AVPlayerItemDidPlayToEndTime,
      object: item,
      queue: .main
    ) { [weak self] _ in
      guard let self, self.isLooping else { return }
      self.player?.seek(to: .zero)
      self.player?.play()
    }

    if autoplay {
      play()
    }
  }

  func play() {
    if !isMuted {
      try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
      try? AVAudioSession.sharedInstance().setActive(true)
    }
    player?.play()
  }

  func pause() {
    player?.pause()
  }

  private func teardownPlayer() {
    statusObservation?.invalidate()
    statusObservation = nil
    playbackObservation?.invalidate()
    playbackObservation = nil
    if let endObserver {
      NotificationCenter.default.removeObserver(endObserver)
      self.endObserver = nil
    }
    player?.pause()
    player = nil
    controller.player = nil
    PlaybackAudioSession.setPlaying(false, owner: ObjectIdentifier(self))
  }

  private func attachControllerIfNeeded() {
    guard !attachedToParent, let parent = findParentViewController() else { return }
    parent.addChild(controller)
    controller.didMove(toParent: parent)
    attachedToParent = true
  }

  private func detachControllerIfNeeded() {
    guard attachedToParent else { return }
    controller.willMove(toParent: nil)
    controller.removeFromParent()
    attachedToParent = false
  }

  private func findParentViewController() -> UIViewController? {
    var responder: UIResponder? = next
    while let current = responder {
      if let vc = current as? UIViewController { return vc }
      responder = current.next
    }
    return nil
  }
}
