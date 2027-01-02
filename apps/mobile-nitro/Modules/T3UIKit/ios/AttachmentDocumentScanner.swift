internal import AVFoundation
internal import Foundation
internal import NitroModules
internal import PDFKit
internal import UIKit
internal import VisionKit
internal import os

final class T3NitroDocumentScanner: @unchecked Sendable {
  static let shared = T3NitroDocumentScanner()

  private let encoder = DispatchQueue(label: "com.t3tools.nitro.document-scanner", qos: .userInitiated)
  private let supported = OSAllocatedUnfairLock<Bool?>(initialState: nil)
  @MainActor private var activeDelegate: ScanDelegate?

  func isSupportedSync() -> Bool {
    if let known = supported.withLock({ $0 }) { return known }
    if Thread.isMainThread { return MainActor.assumeIsolated { checkSupported() } }
    #if targetEnvironment(simulator)
      return false
    #else
      return Bundle.main.object(forInfoDictionaryKey: "NSCameraUsageDescription") != nil
        && AVCaptureDevice.default(for: .video) != nil
    #endif
  }

  @MainActor
  private func checkSupported() -> Bool {
    let answer =
      Bundle.main.object(forInfoDictionaryKey: "NSCameraUsageDescription") != nil
      && VNDocumentCameraViewController.isSupported
    supported.withLock { $0 = answer }
    return answer
  }

  func scanToPDF() async throws -> URL? {
    guard await MainActor.run(body: { self.checkSupported() }) else {
      throw RuntimeError("Document scanning is not supported on this device.")
    }
    let resumeCamera = await T3NitroAttachmentCamera.shared.suspendForExternalCamera()
    var saved = false
    defer {
      if resumeCamera {
        T3NitroAttachmentCamera.shared.resumeAfterExternalCamera(delayMilliseconds: saved ? 250 : 0)
      }
    }
    let url = try await presentScanner()
    saved = url != nil
    return url
  }

  @MainActor
  private func presentScanner() async throws -> URL? {
    guard let host = topViewController() else { return nil }
    return try await withCheckedThrowingContinuation { continuation in
      let scanner = VNDocumentCameraViewController()
      scanner.modalPresentationStyle = .fullScreen
      let delegate = ScanDelegate(encoder: encoder) { [weak self] result in
        self?.activeDelegate = nil
        continuation.resume(with: result)
      }
      scanner.delegate = delegate
      activeDelegate = delegate
      host.present(scanner, animated: true)
    }
  }

  private final class ScanDelegate: NSObject, VNDocumentCameraViewControllerDelegate, @unchecked Sendable {
    private let encoder: DispatchQueue
    private var finish: ((Result<URL?, any Error>) -> Void)?

    init(encoder: DispatchQueue, finish: @escaping (Result<URL?, any Error>) -> Void) {
      self.encoder = encoder
      self.finish = finish
    }

    private func complete(_ result: Result<URL?, any Error>) {
      let callback = finish
      finish = nil
      callback?(result)
    }

    func documentCameraViewControllerDidCancel(_ controller: VNDocumentCameraViewController) {
      controller.dismiss(animated: true) { self.complete(.success(nil)) }
    }

    func documentCameraViewController(
      _ controller: VNDocumentCameraViewController,
      didFailWithError error: any Error
    ) {
      controller.dismiss(animated: true) { self.complete(.failure(error)) }
    }

    func documentCameraViewController(
      _ controller: VNDocumentCameraViewController,
      didFinishWith scan: VNDocumentCameraScan
    ) {
      nonisolated(unsafe) let scan = scan
      let both = DispatchGroup()
      var outcome: Result<URL?, any Error> = .success(nil)
      both.enter()
      encoder.async {
        outcome = Result { try Self.writePDF(of: scan) }
        both.leave()
      }
      both.enter()
      controller.dismiss(animated: true) { both.leave() }
      both.notify(queue: .main) { self.complete(outcome) }
    }

    private static func writePDF(of scan: VNDocumentCameraScan) throws -> URL? {
      guard scan.pageCount > 0 else { return nil }
      let document = PDFDocument()
      for index in 0..<scan.pageCount {
        try autoreleasepool {
          let raw = scan.imageOfPage(at: index)
          let pixels = CGSize(width: raw.size.width * raw.scale, height: raw.size.height * raw.scale)
          let longest = max(pixels.width, pixels.height)
          let scale = longest > 0 ? min(1, 1800 / longest) : 1
          let size = CGSize(
            width: max(1, (pixels.width * scale).rounded()),
            height: max(1, (pixels.height * scale).rounded())
          )
          let format = UIGraphicsImageRendererFormat()
          format.scale = 1
          format.opaque = true
          let image = UIGraphicsImageRenderer(size: size, format: format).image { context in
            UIColor.white.setFill()
            context.fill(CGRect(origin: .zero, size: size))
            raw.draw(in: CGRect(origin: .zero, size: size))
          }
          let points = 792 / max(1, max(image.size.width, image.size.height))
          let box = CGRect(
            x: 0,
            y: 0,
            width: (image.size.width * points).rounded(),
            height: (image.size.height * points).rounded()
          )
          guard let page = PDFPage(
            image: image,
            options: [.compressionQuality: 0.82, .mediaBox: NSValue(cgRect: box)]
          ) else {
            throw RuntimeError("The scan could not be saved.")
          }
          document.insert(page, at: index)
        }
      }
      let formatter = DateFormatter()
      formatter.locale = Locale(identifier: "en_US_POSIX")
      formatter.dateFormat = "yyyy-MM-dd-HHmmss"
      let file = FileManager.default.temporaryDirectory
        .appendingPathComponent("Scan-\(formatter.string(from: Date())).pdf")
      guard document.write(to: file) else {
        throw RuntimeError("The scan could not be saved.")
      }
      return file
    }
  }
}
