internal import NitroModules
internal import ReactNitroRenderer
internal import UIKit

final class HybridSymbolIconView: HybridSymbolIconViewSpec {
  typealias AllowedChildrenType = Never

  let view = UIImageView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  private static let fallbackName = "circle.dashed"
  private static var imageCache: [String: UIImage] = [:]

  var name: String = "" {
    didSet {
      guard name != oldValue else { return }
      updateImage()
    }
  }

  var size: Double = 18 {
    didSet {
      guard size != oldValue else { return }
      updateImage()
    }
  }

  var color: String = "" {
    didSet {
      guard color != oldValue else { return }
      view.tintColor = cssColor(color) ?? .label
    }
  }

  override init() throws {
    try super.init()
    view.contentMode = .scaleAspectFit
    view.isUserInteractionEnabled = false
  }

  private func updateImage() {
    guard !name.isEmpty else {
      view.image = nil
      return
    }
    let key = "\(name)@\(Int((size * 2).rounded()))"
    if let cached = Self.imageCache[key] {
      view.image = cached
      return
    }
    let config = UIImage.SymbolConfiguration(pointSize: CGFloat(size), weight: .regular)
    let symbol =
      UIImage(systemName: name, withConfiguration: config)
      ?? UIImage(systemName: Self.fallbackName, withConfiguration: config)
    let template = symbol?.withRenderingMode(.alwaysTemplate)
    if let template {
      if Self.imageCache.count > 256 { Self.imageCache.removeAll() }
      Self.imageCache[key] = template
    }
    view.image = template
  }
}
