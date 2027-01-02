import AVFoundation
import ExpoModulesCore
import PDFKit
import UIKit
import VisionKit
import os

struct T3ScanDocumentOptions: Record {
  @Field var maxDimension: Double?
  @Field var compressionQuality: Double?
  @Field var maxPages: Int?
  @Field var allowGalleryImport: Bool?
}

struct T3ScannedDocumentResult: Record {
  @Field var canceled: Bool = false
  @Field var uri: String?
  @Field var fileName: String?
  @Field var mimeType: String?
  @Field var size: Int?
  @Field var pageCount: Int?
}

private struct T3ScanSettings: Sendable {
  let maxDimension: CGFloat
  let compressionQuality: Double
  let maxPages: Int?

  init(_ options: T3ScanDocumentOptions?) {
    maxDimension = min(max(CGFloat(options?.maxDimension ?? 1800), 600), 4000)
    compressionQuality = min(max(options?.compressionQuality ?? 0.82, 0.2), 0.95)
    maxPages = options?.maxPages.flatMap { $0 >= 1 ? $0 : nil }
  }
}

final class T3DocumentScanner: @unchecked Sendable {
  static let shared = T3DocumentScanner()

  private static let pageLongSide: CGFloat = 792
  private static let staleAfter: TimeInterval = 24 * 60 * 60

  private let encoder = DispatchQueue(label: "com.t3tools.attachment-picker.document-scanner", qos: .userInitiated)
  private let supported = OSAllocatedUnfairLock<Bool?>(initialState: nil)
  @MainActor private var active: T3DocumentScanSession?

  private init() {}

  func warmSupportCheck() {
    Task { @MainActor in _ = self.isSupported() }
  }

  func isSupportedSync() -> Bool {
    if let known = supported.withLock({ $0 }) { return known }
    if Thread.isMainThread { return MainActor.assumeIsolated { isSupported() } }
    return Self.hasCameraReason && Self.hasCamera
  }

  @MainActor
  func isSupported() -> Bool {
    let answer = Self.hasCameraReason && VNDocumentCameraViewController.isSupported
    supported.withLock { $0 = answer }
    return answer
  }

  private static var hasCameraReason: Bool {
    Bundle.main.object(forInfoDictionaryKey: "NSCameraUsageDescription") != nil
  }

  private static var hasCamera: Bool {
    #if targetEnvironment(simulator)
      return false
    #else
      return AVCaptureDevice.default(for: .video) != nil
    #endif
  }

  func scan(
    options: T3ScanDocumentOptions?,
    presenter: @escaping @MainActor () -> UIViewController?
  ) async throws -> T3ScannedDocumentResult {
    guard await isSupported() else {
      throw T3AttachmentPickerError("This device can’t scan documents.")
    }
    let settings = T3ScanSettings(options)
    let camera = T3CameraSession.shared
    let resumeCamera = await camera.suspendForExternalCamera()
    var saved = false
    defer {
      if resumeCamera { camera.resumeAfterExternalCamera(delayMilliseconds: saved ? 250 : 0) }
    }
    await Self.waitForDismissals()
    let result = try await present(settings: settings, presenter: presenter)
    saved = !result.canceled
    return result
  }

  func cancelActiveScan() {
    Task { @MainActor in
      guard let session = self.active else { return }
      self.active = nil
      session.cancel()
    }
  }

  @MainActor
  private func present(
    settings: T3ScanSettings,
    presenter: @MainActor () -> UIViewController?
  ) async throws -> T3ScannedDocumentResult {
    if let previous = active {
      guard !previous.isOnScreen else {
        throw T3AttachmentPickerError("A scan is already open.")
      }
      previous.finish(.success(Self.canceled()))
      active = nil
    }
    guard let host = Self.topmost(from: presenter()), host.view.window != nil else {
      throw T3AttachmentPickerError("There is no screen to open the scanner on.")
    }
    let result = try await withCheckedThrowingContinuation { continuation in
      let scanner = VNDocumentCameraViewController()
      scanner.modalPresentationStyle = .fullScreen
      let session = T3DocumentScanSession(
        scanner: scanner,
        settings: settings,
        encoder: encoder,
        continuation: continuation
      )
      scanner.delegate = session
      active = session
      host.present(scanner, animated: true)
    }
    active = nil
    return result
  }

  fileprivate static func canceled() -> T3ScannedDocumentResult {
    let result = T3ScannedDocumentResult()
    result.canceled = true
    return result
  }

  fileprivate static func writePDF(
    of scan: VNDocumentCameraScan,
    settings: T3ScanSettings
  ) throws -> T3ScannedDocumentResult {
    let count = min(scan.pageCount, settings.maxPages ?? Int.max)
    guard count > 0 else { return canceled() }

    let document = PDFDocument()
    for index in 0..<count {
      try autoreleasepool {
        let image = page(scan.imageOfPage(at: index), longSide: settings.maxDimension)
        let options: [PDFPage.ImageInitializationOption: Any] = [
          .compressionQuality: settings.compressionQuality,
          .mediaBox: NSValue(cgRect: mediaBox(for: image.size)),
        ]
        guard let pdfPage = PDFPage(image: image, options: options) else {
          throw T3AttachmentPickerError("Page \(index + 1) of the scan could not be added.")
        }
        document.insert(pdfPage, at: index)
      }
    }

    let root = FileManager.default.temporaryDirectory
      .appendingPathComponent("t3-attachment-picker", isDirectory: true)
    removeStaleFolders(in: root)
    let folder = root.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let fileName = "Scan-\(fileNameDate.string(from: Date())).pdf"
    let file = folder.appendingPathComponent(fileName)
    guard document.write(to: file) else {
      try? FileManager.default.removeItem(at: folder)
      throw T3AttachmentPickerError("The scan could not be saved.")
    }
    let size = (try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
    guard size > 0 else {
      try? FileManager.default.removeItem(at: folder)
      throw T3AttachmentPickerError("The scan could not be saved.")
    }

    let result = T3ScannedDocumentResult()
    result.uri = file.absoluteString
    result.fileName = fileName
    result.mimeType = "application/pdf"
    result.size = size
    result.pageCount = count
    return result
  }

  private static let fileNameDate: DateFormatter = {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.dateFormat = "yyyy-MM-dd-HHmmss"
    return formatter
  }()

  private static func page(_ image: UIImage, longSide: CGFloat) -> UIImage {
    let pixels = CGSize(width: image.size.width * image.scale, height: image.size.height * image.scale)
    let longest = max(pixels.width, pixels.height)
    guard longest > 0 else { return image }
    let scale = min(1, longSide / longest)
    let size = CGSize(
      width: max(1, (pixels.width * scale).rounded()),
      height: max(1, (pixels.height * scale).rounded())
    )
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    format.opaque = true
    return UIGraphicsImageRenderer(size: size, format: format).image { context in
      UIColor.white.setFill()
      context.fill(CGRect(origin: .zero, size: size))
      image.draw(in: CGRect(origin: .zero, size: size))
    }
  }

  private static func mediaBox(for size: CGSize) -> CGRect {
    let longest = max(size.width, size.height)
    guard longest > 0 else { return CGRect(x: 0, y: 0, width: 612, height: pageLongSide) }
    let points = pageLongSide / longest
    return CGRect(
      x: 0,
      y: 0,
      width: (size.width * points).rounded(),
      height: (size.height * points).rounded()
    )
  }

  private static func removeStaleFolders(in root: URL) {
    let manager = FileManager.default
    guard let folders = try? manager.contentsOfDirectory(
      at: root,
      includingPropertiesForKeys: [.contentModificationDateKey],
      options: [.skipsHiddenFiles]
    ) else { return }
    let cutoff = Date().addingTimeInterval(-staleAfter)
    for folder in folders {
      let modified =
        (try? folder.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate)
        ?? .distantFuture
      if modified < cutoff {
        try? manager.removeItem(at: folder)
      }
    }
  }

  @MainActor
  private static func topmost(from preferred: UIViewController?) -> UIViewController? {
    var top = preferred ?? UIApplication.shared.connectedScenes
      .compactMap { ($0 as? UIWindowScene)?.keyWindow?.rootViewController }
      .first
    while let presented = top?.presentedViewController, !presented.isBeingDismissed {
      top = presented
    }
    return top
  }

  private static func waitForDismissals() async {
    for _ in 0..<20 {
      guard await isDismissing() else { return }
      try? await Task.sleep(for: .milliseconds(50))
    }
  }

  @MainActor
  private static func isDismissing() -> Bool {
    UIApplication.shared.connectedScenes
      .compactMap { ($0 as? UIWindowScene)?.keyWindow?.rootViewController }
      .contains { root in
        sequence(first: root, next: \.presentedViewController).contains(where: \.isBeingDismissed)
      }
  }
}

private final class T3DocumentScanSession: NSObject, VNDocumentCameraViewControllerDelegate, @unchecked Sendable {
  private weak var scanner: VNDocumentCameraViewController?
  private let settings: T3ScanSettings
  private let encoder: DispatchQueue
  private let continuation: OSAllocatedUnfairLock<CheckedContinuation<T3ScannedDocumentResult, any Error>?>

  init(
    scanner: VNDocumentCameraViewController,
    settings: T3ScanSettings,
    encoder: DispatchQueue,
    continuation: CheckedContinuation<T3ScannedDocumentResult, any Error>
  ) {
    self.scanner = scanner
    self.settings = settings
    self.encoder = encoder
    self.continuation = OSAllocatedUnfairLock(uncheckedState: continuation)
  }

  deinit {
    finish(.success(T3DocumentScanner.canceled()))
  }

  @MainActor
  var isOnScreen: Bool {
    guard let scanner else { return false }
    return scanner.presentingViewController != nil || scanner.isBeingPresented
  }

  func finish(_ result: Result<T3ScannedDocumentResult, any Error>) {
    let waiting = continuation.withLockUnchecked { slot in
      defer { slot = nil }
      return slot
    }
    waiting?.resume(with: result)
  }

  @MainActor
  func cancel() {
    guard let scanner, scanner.presentingViewController != nil else {
      finish(.success(T3DocumentScanner.canceled()))
      return
    }
    scanner.dismiss(animated: false) { self.finish(.success(T3DocumentScanner.canceled())) }
  }

  func documentCameraViewControllerDidCancel(_ controller: VNDocumentCameraViewController) {
    MainActor.assumeIsolated {
      controller.dismiss(animated: true) { self.finish(.success(T3DocumentScanner.canceled())) }
    }
  }

  func documentCameraViewController(
    _ controller: VNDocumentCameraViewController,
    didFailWithError error: any Error
  ) {
    MainActor.assumeIsolated {
      controller.dismiss(animated: true) { self.finish(.failure(error)) }
    }
  }

  func documentCameraViewController(
    _ controller: VNDocumentCameraViewController,
    didFinishWith scan: VNDocumentCameraScan
  ) {
    let written = OSAllocatedUnfairLock<Result<T3ScannedDocumentResult, any Error>?>(uncheckedState: nil)
    let both = DispatchGroup()
    both.enter()
    nonisolated(unsafe) let scan = scan
    encoder.async { [settings] in
      let result = Result { try T3DocumentScanner.writePDF(of: scan, settings: settings) }
      written.withLockUnchecked { $0 = result }
      both.leave()
    }
    both.enter()
    MainActor.assumeIsolated {
      controller.dismiss(animated: true) { both.leave() }
    }
    both.notify(queue: .main) {
      self.finish(written.withLockUnchecked { $0 } ?? .success(T3DocumentScanner.canceled()))
    }
  }
}
