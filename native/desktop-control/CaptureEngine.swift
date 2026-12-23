// CaptureEngine.swift: persistent live ScreenCaptureKit SCStream ring buffer for <15 ms frame reads
// with clean SCScreenshotManager fallback for zoomed rects or cold starts.

import AppKit
import CoreImage
import ScreenCaptureKit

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

  private func excludedWindowIDs() -> Set<CGWindowID> {
    onMain {
      var ids: [Int] = launcher.ownWindowNumbers + inkEngine.excludedFromCaptureWindowNumbers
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
