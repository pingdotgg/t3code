// CaptureEngine.swift: persistent live ScreenCaptureKit SCStream ring buffer for <15 ms frame reads
// with clean SCScreenshotManager fallback for zoomed rects or cold starts, and the click
// finder's listening stream (changed tiles of the active display, held in memory only).

import AppKit
import CoreImage
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

final class CaptureEngine: NSObject, SCStreamOutput, SCStreamDelegate {
  private let lock = NSLock()
  private let queue = DispatchQueue(label: "t3.desktop.capture", qos: .userInteractive)
  private let ciContext = CIContext(options: [.useSoftwareRenderer: false])
  private var stream: SCStream?
  private var streamDisplayID: CGDirectDisplayID = 0
  private var streamWidth = 0
  private var streamHeight = 0
  private var latestBuffer: CVPixelBuffer?
  private var latestTimestamp: TimeInterval = 0
  /// When the screen looked like `latestBuffer`, on the `systemUptime` clock.
  private var latestCapturedAt: TimeInterval = 0
  private var idleWork: DispatchWorkItem?

  /// Captures a display (or sub-rect) as base64 JPEG/PNG. Uses the live SCStream buffer when fresh.
  func capture(
    display id: CGDirectDisplayID, width: Int, height: Int, jpeg: Bool, rect: CGRect?
  ) async throws -> (data: String, capturedAt: TimeInterval) {
    if rect == nil {
      scheduleIdleStop()
      // Try serving directly from the live SCStream ring buffer if it matches display & dimensions.
      if let frame = freshStreamImage(display: id, width: width, height: height) {
        return (try encode(cgImage: frame.image, jpeg: jpeg), frame.capturedAt)
      }
      // Warm up or retarget the persistent SCStream in the background for subsequent calls.
      Task.detached { [weak self] in
        try? await self?.ensureStream(display: id, width: width, height: height)
      }
    }
    // Immediate one-shot capture via SCScreenshotManager (used for zoomed rects or cold first frame).
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    guard let display = content.displays.first(where: { $0.displayID == id }) else {
      throw NSError(domain: "t3", code: 1, userInfo: [NSLocalizedDescriptionKey: "no-such-display"])
    }
    let excludedIDs = excludedWindowIDs()
    let hidden = content.windows.filter { excludedIDs.contains($0.windowID) }
    let config = SCStreamConfiguration()
    config.width = width
    config.height = height
    config.showsCursor = false
    config.colorSpaceName = CGColorSpace.sRGB
    if let rect { config.sourceRect = rect }
    let requestedAt = ProcessInfo.processInfo.systemUptime
    let image = try await SCScreenshotManager.captureImage(
      contentFilter: SCContentFilter(display: display, excludingWindows: hidden),
      configuration: config)
    return (try encode(cgImage: image, jpeg: jpeg), requestedAt)
  }

  /// Updates the live stream's excluded window list (e.g., when the pill or hover-close panel appears).
  func refreshFilter() {
    frameStreamer.refreshFilter()
    let active = lock.withLock { (stream, streamDisplayID) }
    guard let activeStream = active.0, active.1 != 0 else { return }
    Task.detached { [weak self] in
      guard let self else { return }
      guard let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true),
        let display = content.displays.first(where: { $0.displayID == active.1 })
      else { return }
      let excludedIDs = self.excludedWindowIDs()
      let hidden = content.windows.filter { excludedIDs.contains($0.windowID) }
      try? await activeStream.updateContentFilter(SCContentFilter(display: display, excludingWindows: hidden))
    }
  }

  func stopStream() {
    let existing = lock.withLock { () -> SCStream? in
      let s = stream
      stream = nil
      streamDisplayID = 0
      latestBuffer = nil
      latestTimestamp = 0
      idleWork?.cancel()
      idleWork = nil
      return s
    }
    if let existing {
      Task.detached { try? await existing.stopCapture() }
    }
  }

  fileprivate func excludedWindowIDs() -> Set<CGWindowID> {
    onMain {
      var ids: [Int] = launcher.ownWindowNumbers + inkEngine.excludedFromCaptureWindowNumbers + tandemCards.ownWindowNumbers
      if let confirmWin = confirmPill.windowNumber { ids.append(confirmWin) }
      return Set(ids.filter { $0 > 0 }.map { CGWindowID($0) })
    }
  }

  private func freshStreamImage(
    display id: CGDirectDisplayID, width: Int, height: Int
  ) -> (image: CGImage, capturedAt: TimeInterval)? {
    let snapshot: (buffer: CVPixelBuffer?, capturedAt: TimeInterval)? = lock.withLock {
      guard streamDisplayID == id, streamWidth == width, streamHeight == height,
        CACurrentMediaTime() - latestTimestamp < 0.75
      else { return nil }
      return (latestBuffer, latestCapturedAt)
    }
    guard let snapshot, let pixelBuffer = snapshot.buffer else { return nil }
    let ciImage = CIImage(cvPixelBuffer: pixelBuffer)
    return ciContext.createCGImage(ciImage, from: ciImage.extent).map { ($0, snapshot.capturedAt) }
  }

  private func ensureStream(display id: CGDirectDisplayID, width: Int, height: Int) async throws {
    let alreadyMatching = lock.withLock {
      stream != nil && streamDisplayID == id && streamWidth == width && streamHeight == height
    }
    if alreadyMatching { return }
    stopStream()

    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    guard let display = content.displays.first(where: { $0.displayID == id }) else { return }
    let excludedIDs = excludedWindowIDs()
    let hidden = content.windows.filter { excludedIDs.contains($0.windowID) }
    let filter = SCContentFilter(display: display, excludingWindows: hidden)
    let config = SCStreamConfiguration()
    config.width = width
    config.height = height
    config.minimumFrameInterval = CMTime(value: 1, timescale: 15)
    config.queueDepth = 4
    config.showsCursor = false
    config.capturesAudio = false
    config.colorSpaceName = CGColorSpace.sRGB
    config.pixelFormat = kCVPixelFormatType_32BGRA

    let newStream = SCStream(filter: filter, configuration: config, delegate: self)
    try newStream.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
    try await newStream.startCapture()

    lock.withLock {
      stream = newStream
      streamDisplayID = id
      streamWidth = width
      streamHeight = height
    }
  }

  private func scheduleIdleStop() {
    lock.withLock {
      idleWork?.cancel()
      let item = DispatchWorkItem { [weak self] in self?.stopStream() }
      idleWork = item
      queue.asyncAfter(deadline: .now() + 25.0, execute: item)
    }
  }

  func stream(
    _ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of outputType: SCStreamOutputType
  ) {
    guard outputType == .screen, sampleBuffer.isValid,
      let buffer = CMSampleBufferGetImageBuffer(sampleBuffer)
    else { return }
    // The presentation time is on the host clock, the same one as `systemUptime`.
    let shown = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
    lock.withLock {
      latestBuffer = buffer
      latestTimestamp = CACurrentMediaTime()
      latestCapturedAt = shown.isNumeric ? shown.seconds : latestTimestamp
    }
  }

  func stream(_ stream: SCStream, didStopWithError error: Error) {
    lock.withLock {
      if self.stream === stream {
        self.stream = nil
        self.latestBuffer = nil
      }
    }
  }

  private func encode(cgImage: CGImage, jpeg: Bool) throws -> String {
    let bitmap = NSBitmapImageRep(cgImage: cgImage)
    let encoded =
      jpeg
      ? bitmap.representation(using: .jpeg, properties: [.compressionFactor: 0.8])
      : bitmap.representation(using: .png, properties: [:])
    guard let encoded else {
      throw NSError(domain: "t3", code: 2, userInfo: [NSLocalizedDescriptionKey: "encoding-failed"])
    }
    return encoded.base64EncodedString()
  }
}

let captureEngine = CaptureEngine()

/// While the mic is on, sends each tile of the active display that changed, at 1 or 2 fps. A still
/// screen encodes and sends nothing. All state belongs to `queue`.
final class FrameStreamer: NSObject, SCStreamOutput, SCStreamDelegate {
  private let queue = DispatchQueue(label: "t3.desktop.frames", qos: .utility)
  private let ciContext = CIContext(options: [.useSoftwareRenderer: false])
  private var fps = 0
  private var listening = false
  private var runningFps = 0
  private var timer: DispatchSourceTimer?
  private var stream: SCStream?
  private var displayID: CGDirectDisplayID = 0
  private var generation = 0
  private var pending: (buffer: CVPixelBuffer, capturedAt: TimeInterval)?
  private var hashes: [String: UInt64] = [:]

  func configure(fps: Int) {
    queue.async {
      self.fps = min(max(fps, 0), 2)
      self.update()
    }
  }

  func setListening(_ listening: Bool) {
    queue.async {
      self.listening = listening
      self.update()
    }
  }

  func refreshFilter() {
    queue.async {
      guard let active = self.stream else { return }
      let id = self.displayID
      SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { content, _ in
        guard let content, let display = content.displays.first(where: { $0.displayID == id }) else { return }
        active.updateContentFilter(self.filter(display, content)) { _ in }
      }
    }
  }

  private func update() {
    let wanted = listening ? fps : 0
    guard wanted != runningFps else { return }
    if runningFps > 0 {
      timer?.cancel()
      timer = nil
      stopCapture()
      reply(["event": "stream-stopped"])
    }
    runningFps = wanted
    guard wanted > 0 else { return }
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now(), repeating: 1 / Double(wanted), leeway: .milliseconds(50))
    timer.setEventHandler { [weak self] in self?.tick() }
    timer.resume()
    self.timer = timer
  }

  private func stopCapture() {
    generation += 1
    stream?.stopCapture { _ in }
    stream = nil
    displayID = 0
    pending = nil
    hashes = [:]
  }

  private func tick() {
    guard CGPreflightScreenCaptureAccess() else { return }
    let at = pointer.isHeld ? pointer.agentLocation : pointerLocation()
    let screens = displays()
    guard let active = screens.first(where: { $0.bounds.contains(at) }) ?? screens.first(where: \.main)
    else { return }
    if active.id != displayID {
      stopCapture()
      startCapture(active)
    } else if let frame = pending {
      pending = nil
      send(frame.buffer, capturedAt: frame.capturedAt, bounds: active.bounds)
    }
  }

  private func startCapture(_ target: Display) {
    displayID = target.id
    let started = generation
    SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { content, _ in
      self.queue.async {
        guard started == self.generation else { return }
        guard let content, let display = content.displays.first(where: { $0.displayID == target.id }) else {
          self.displayID = 0
          return
        }
        let size = target.bounds.size
        let scale = frameScale(frameTiles(width: size.width, height: size.height))
        let config = SCStreamConfiguration()
        config.width = Int((size.width * scale).rounded())
        config.height = Int((size.height * scale).rounded())
        config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(self.runningFps))
        config.queueDepth = 3
        config.showsCursor = false
        config.capturesAudio = false
        config.colorSpaceName = CGColorSpace.sRGB
        config.pixelFormat = kCVPixelFormatType_32BGRA
        let stream = SCStream(
          filter: self.filter(display, content), configuration: config, delegate: self)
        do {
          try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: self.queue)
        } catch {
          self.displayID = 0
          return
        }
        // Set before starting: a still screen delivers its only frame right away.
        self.stream = stream
        stream.startCapture { error in
          guard error != nil else { return }
          self.queue.async { self.lost(stream) }
        }
      }
    }
  }

  private func filter(_ display: SCDisplay, _ content: SCShareableContent) -> SCContentFilter {
    let excluded = captureEngine.excludedWindowIDs()
    return SCContentFilter(
      display: display, excludingWindows: content.windows.filter { excluded.contains($0.windowID) })
  }

  /// The next tick starts over.
  private func lost(_ stream: SCStream) {
    guard self.stream === stream else { return }
    stopCapture()
  }

  func stream(
    _ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of outputType: SCStreamOutputType
  ) {
    guard self.stream === stream, outputType == .screen, sampleBuffer.isValid,
      let buffer = CMSampleBufferGetImageBuffer(sampleBuffer)
    else { return }
    let shown = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
    pending = (buffer, shown.isNumeric ? shown.seconds : ProcessInfo.processInfo.systemUptime)
  }

  func stream(_ stream: SCStream, didStopWithError error: Error) {
    queue.async { self.lost(stream) }
  }

  private func send(_ buffer: CVPixelBuffer, capturedAt: TimeInterval, bounds: CGRect) {
    let tiles = frameTiles(width: bounds.width, height: bounds.height)
    let scale = frameScale(tiles)
    let whole = CGRect(
      x: 0, y: 0, width: CVPixelBufferGetWidth(buffer), height: CVPixelBufferGetHeight(buffer))
    CVPixelBufferLockBaseAddress(buffer, .readOnly)
    let changed = tiles.compactMap { tile -> (tile: FrameTile, pixels: CGRect)? in
      guard let base = CVPixelBufferGetBaseAddress(buffer) else { return nil }
      let pixels = framePixelRect(tile.rect, scale: scale).intersection(whole)
      let hash = frameTileHash(
        base: base, bytesPerRow: CVPixelBufferGetBytesPerRow(buffer), rect: pixels)
      guard hashes.updateValue(hash, forKey: tile.id) != hash else { return nil }
      return (tile, pixels)
    }
    CVPixelBufferUnlockBaseAddress(buffer, .readOnly)
    guard !changed.isEmpty else { return }
    let ciImage = CIImage(cvPixelBuffer: buffer)
    guard let image = ciContext.createCGImage(ciImage, from: ciImage.extent) else {
      hashes = [:]
      return
    }
    for (tile, pixels) in changed {
      guard let part = image.cropping(to: pixels), let jpeg = Self.jpeg(part) else {
        hashes[tile.id] = nil
        continue
      }
      reply([
        "event": "frame", "displayId": Int(displayID), "tileId": tile.id,
        "frameId": UUID().uuidString,
        "rect": [
          "x": tile.rect.minX, "y": tile.rect.minY, "w": tile.rect.width, "h": tile.rect.height,
        ],
        "width": part.width, "height": part.height, "capturedAt": capturedAt,
        "jpeg": jpeg.base64EncodedString(),
      ])
    }
  }

  private static func jpeg(_ image: CGImage) -> Data? {
    let data = NSMutableData()
    guard
      let destination = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil)
    else { return nil }
    CGImageDestinationAddImage(
      destination, image, [kCGImageDestinationLossyCompressionQuality: 0.75] as CFDictionary)
    return CGImageDestinationFinalize(destination) ? data as Data : nil
  }
}

let frameStreamer = FrameStreamer()
