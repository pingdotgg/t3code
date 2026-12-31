internal import Foundation
internal import NitroModules
internal import QuickLook
internal import UIKit

extension HybridT3UIKit {
  func previewCacheFiles(paths: [String], names: [String], index: Double) throws {
    DispatchQueue.main.async {
      CacheFilePreview.present(paths: paths, names: names, index: Int(index))
    }
  }
}

private final class PreviewItem: NSObject, QLPreviewItem {
  let previewItemURL: URL?
  let previewItemTitle: String?

  init(url: URL, title: String) {
    previewItemURL = url
    previewItemTitle = title
  }
}

/// Quick Look over draft attachments in Caches/t3code, the root T3Platform's cache APIs use, or in
/// Documents once `keepCacheFiles` copied them there.
private final class CacheFilePreview: NSObject, QLPreviewControllerDataSource,
  QLPreviewControllerDelegate
{
  /// Keeps the data source alive while its controller is up.
  private static var current: CacheFilePreview?

  private let items: [PreviewItem]

  private init(items: [PreviewItem]) {
    self.items = items
  }

  static func present(paths: [String], names: [String], index: Int) {
    guard
      let root = try? FileManager.default
        .url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: false)
        .appendingPathComponent("t3code", isDirectory: true),
      let presenter = topViewController()
    else { return }
    let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first
    let items = paths.enumerated().map { offset, path in
      let kept =
        path.hasPrefix("composer-attachments/") ? documents?.appendingPathComponent(path) : nil
      let saved = kept.flatMap { FileManager.default.fileExists(atPath: $0.path) ? $0 : nil }
      return PreviewItem(
        url: saved ?? root.appendingPathComponent(path),
        title: offset < names.count ? names[offset] : (path as NSString).lastPathComponent)
    }
    guard !items.isEmpty else { return }
    let preview = CacheFilePreview(items: items)
    current = preview
    let controller = QLPreviewController()
    controller.dataSource = preview
    controller.delegate = preview
    controller.currentPreviewItemIndex = min(max(0, index), items.count - 1)
    presenter.present(controller, animated: true)
  }

  func numberOfPreviewItems(in controller: QLPreviewController) -> Int {
    items.count
  }

  func previewController(
    _ controller: QLPreviewController, previewItemAt index: Int
  ) -> any QLPreviewItem {
    items[index]
  }

  func previewControllerDidDismiss(_ controller: QLPreviewController) {
    Self.current = nil
  }

  private static func topViewController() -> UIViewController? {
    let window = UIApplication.shared.connectedScenes
      .compactMap { ($0 as? UIWindowScene)?.keyWindow }
      .first
    var top = window?.rootViewController
    while let presented = top?.presentedViewController { top = presented }
    return top
  }
}
