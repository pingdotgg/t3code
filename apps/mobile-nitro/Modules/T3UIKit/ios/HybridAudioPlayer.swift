internal import AVFoundation
internal import CoreMedia
internal import Foundation
internal import NitroModules

final class HybridAudioPlayer: HybridAudioPlayerSpec {
  private var player: AVPlayer?
  private var playbackRate: Float = 1
  private var timeObserver: Any?
  private var statusObservation: NSKeyValueObservation?
  private var rateObservation: NSKeyValueObservation?
  private var endObserver: NSObjectProtocol?
  private var listener: (any Callback<(AudioPlayerStatus), Void>)?
  private var didJustFinish = false
  private var errorMessage = ""

  deinit {
    cleanup()
  }

  func load(url: String) throws {
    DispatchQueue.main.async { [weak self] in
      self?.loadOnMain(url)
    }
  }

  func setPlaybackRate(rate: Double) throws {
    guard rate.isFinite, (0.5...2).contains(rate) else { return }
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.playbackRate = Float(rate)
      self.player?.defaultRate = self.playbackRate
      if let player = self.player, player.rate != 0 {
        player.rate = self.playbackRate
      }
      self.emitStatus()
    }
  }

  func play() throws {
    DispatchQueue.main.async { [weak self] in
      guard let self, let player = self.player else { return }
      self.didJustFinish = false
      try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .default)
      try? AVAudioSession.sharedInstance().setActive(true)
      player.play()
      self.emitStatus()
    }
  }

  func pause() throws {
    DispatchQueue.main.async { [weak self] in
      guard let self, let player = self.player else { return }
      player.pause()
      self.emitStatus()
    }
  }

  func seek(seconds: Double) throws {
    DispatchQueue.main.async { [weak self] in
      guard let self, let player = self.player else { return }
      self.didJustFinish = false
      let target = CMTime(seconds: max(0, seconds), preferredTimescale: 600)
      player.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
        DispatchQueue.main.async { self?.emitStatus() }
      }
    }
  }

  func release() throws {
    DispatchQueue.main.async { [weak self] in
      self?.cleanup()
    }
  }

  func setOnStatus(listener: (any Callback<(AudioPlayerStatus), Void>)?) throws {
    DispatchQueue.main.async { [weak self] in
      self?.listener = listener
      self?.emitStatus()
    }
  }

  private func loadOnMain(_ urlString: String) {
    cleanup()
    guard !urlString.isEmpty, let url = URL(string: urlString) else { return }
    let item = AVPlayerItem(url: url)
    item.audioTimePitchAlgorithm = .timeDomain
    let newPlayer = AVPlayer(playerItem: item)
    newPlayer.defaultRate = playbackRate
    player = newPlayer

    statusObservation = item.observe(\.status, options: [.new]) { [weak self] item, _ in
      DispatchQueue.main.async {
        guard let self else { return }
        if item.status == .failed {
          self.errorMessage = item.error?.localizedDescription ?? "This audio could not be played."
        }
        self.emitStatus()
      }
    }

    let owner = ObjectIdentifier(self)
    rateObservation = newPlayer.observe(\.timeControlStatus, options: [.new]) { [weak self] player, _ in
      if player.timeControlStatus != .waitingToPlayAtSpecifiedRate {
        PlaybackAudioSession.setPlaying(player.timeControlStatus == .playing, owner: owner)
      }
      DispatchQueue.main.async { self?.emitStatus() }
    }

    let interval = CMTime(seconds: 0.25, preferredTimescale: 600)
    timeObserver = newPlayer.addPeriodicTimeObserver(forInterval: interval, queue: .main) {
      [weak self] _ in
      self?.emitStatus()
    }

    endObserver = NotificationCenter.default.addObserver(
      forName: .AVPlayerItemDidPlayToEndTime,
      object: item,
      queue: .main
    ) { [weak self] _ in
      guard let self else { return }
      self.didJustFinish = true
      self.player?.pause()
      self.emitStatus()
    }

    emitStatus()
  }

  private func emitStatus() {
    guard let listener else { return }
    let item = player?.currentItem
    let isLoaded = item?.status == .readyToPlay
    let playing = player?.timeControlStatus == .playing
    let current = player?.currentTime().seconds ?? 0
    let duration = item?.duration.seconds ?? 0
    listener.callAndForget(
      AudioPlayerStatus(
        isLoaded: isLoaded,
        playing: playing,
        playbackRate: Double(playbackRate),
        currentTime: current.isFinite && current >= 0 ? current : 0,
        duration: duration.isFinite && duration > 0 ? duration : 0,
        didJustFinish: didJustFinish,
        error: errorMessage
      ))
  }

  private func cleanup() {
    if let timeObserver, let player {
      player.removeTimeObserver(timeObserver)
    }
    timeObserver = nil
    statusObservation?.invalidate()
    statusObservation = nil
    rateObservation?.invalidate()
    rateObservation = nil
    if let endObserver {
      NotificationCenter.default.removeObserver(endObserver)
      self.endObserver = nil
    }
    player?.pause()
    player = nil
    PlaybackAudioSession.setPlaying(false, owner: ObjectIdentifier(self))
    didJustFinish = false
    errorMessage = ""
  }
}
