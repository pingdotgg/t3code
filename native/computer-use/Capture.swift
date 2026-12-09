import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit

struct Capture {
  let png: Data
  let width: Int
  let height: Int
  let frame: CGRect

  private static let maxEdge = 1280

  private static let deadlineSeconds: Double = 10

  // Callers must have checked CGPreflightScreenCaptureAccess(); ScreenCaptureKit prompts otherwise.
  // ScreenCaptureKit can leave a capture unanswered, and requests are served one at a time, so a
  // capture that does not finish in time fails instead of holding every later request.
  static func window(pid: pid_t, matching frame: CGRect) async throws -> Capture {
    try await withCheckedThrowingContinuation { continuation in
      let once = Once()
      Task {
        do {
          let capture = try await capture(pid: pid, matching: frame)
          if once.claim() { continuation.resume(returning: capture) }
        } catch {
          if once.claim() { continuation.resume(throwing: error) }
        }
      }
      Task {
        try? await Task.sleep(nanoseconds: UInt64(deadlineSeconds * 1_000_000_000))
        if once.claim() { continuation.resume(throwing: CaptureError.failed("Screen capture timed out.")) }
      }
    }
  }

  private static func capture(pid: pid_t, matching frame: CGRect) async throws -> Capture {
    let content: SCShareableContent
    do {
      content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
    } catch {
      throw CaptureError.failed(error.localizedDescription)
    }
    let owned = content.windows.filter { $0.owningApplication?.processID == pid }
    let target =
      owned.first { matches($0.frame, frame) }
      ?? owned.filter { $0.windowLayer == 0 && $0.frame.width > 0 && $0.frame.height > 0 }
      .max { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }
    guard let target else { throw CaptureError.noWindow }

    let filter = SCContentFilter(desktopIndependentWindow: target)
    let scale = CGFloat(filter.pointPixelScale)
    let configuration = SCStreamConfiguration()
    configuration.width = max(1, Int((target.frame.width * scale).rounded()))
    configuration.height = max(1, Int((target.frame.height * scale).rounded()))
    configuration.showsCursor = false
    configuration.ignoreShadowsSingleWindow = true
    let image: CGImage
    do {
      image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
    } catch {
      let code = (error as NSError).code
      let hint = target.isOnScreen ? "" : "; the window is not on screen (hidden, minimized or on another Space)"
      throw CaptureError.failed("\(error.localizedDescription) (\(code))\(hint)")
    }
    let scaled = downscale(image)
    guard let png = encodePNG(scaled) else { throw CaptureError.failed("PNG encoding failed.") }
    return Capture(png: png, width: scaled.width, height: scaled.height, frame: target.frame)
  }

  private static func matches(_ a: CGRect, _ b: CGRect) -> Bool {
    abs(a.minX - b.minX) <= 2 && abs(a.minY - b.minY) <= 2 && abs(a.width - b.width) <= 2
      && abs(a.height - b.height) <= 2
  }

  private static func downscale(_ image: CGImage) -> CGImage {
    let longest = max(image.width, image.height)
    guard longest > maxEdge else { return image }
    let ratio = Double(maxEdge) / Double(longest)
    let width = max(1, Int((Double(image.width) * ratio).rounded()))
    let height = max(1, Int((Double(image.height) * ratio).rounded()))
    let space =
      image.colorSpace.flatMap { $0.model == .rgb ? $0 : nil } ?? CGColorSpace(name: CGColorSpace.sRGB)
      ?? CGColorSpaceCreateDeviceRGB()
    guard
      let context = CGContext(
        data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: space,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    else { return image }
    context.interpolationQuality = .high
    context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    return context.makeImage() ?? image
  }

  private static func encodePNG(_ image: CGImage) -> Data? {
    let data = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(data as CFMutableData, "public.png" as CFString, 1, nil)
    else { return nil }
    CGImageDestinationAddImage(destination, image, nil)
    return CGImageDestinationFinalize(destination) ? data as Data : nil
  }
}

private final class Once: @unchecked Sendable {
  private let lock = NSLock()
  private var done = false

  func claim() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    if done { return false }
    done = true
    return true
  }
}

enum CaptureError: Error {
  case noWindow
  case failed(String)
}
