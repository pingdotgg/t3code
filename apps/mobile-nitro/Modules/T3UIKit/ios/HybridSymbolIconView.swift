internal import NitroModules
internal import NitroUIRenderer
internal import UIKit

private struct SymbolKey: Hashable {
  let name: String
  let sizeHalfPt: Int
}

final class HybridSymbolIconView: HybridSymbolIconViewSpec {
  typealias AllowedChildrenType = Never

  let view = UIImageView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  private static let fallbackName = "circle.dashed"
  nonisolated(unsafe) private static var symbolCache: [SymbolKey: UIImage] = [:]
  nonisolated(unsafe) private static var colorCache: [String: UIColor] = [:]
  private var needsImageUpdate = false
  private var appliedSymbolKey: SymbolKey?
  private var appliedColor: String?

  var name: String = "" {
    didSet {
      guard name != oldValue else { return }
      needsImageUpdate = true
    }
  }

  var size: Double = 18 {
    didSet {
      guard size != oldValue else { return }
      needsImageUpdate = true
    }
  }

  var color: String = "" {
    didSet {
      guard color != oldValue else { return }
      needsImageUpdate = true
    }
  }

  override init() throws {
    try super.init()
    view.isUserInteractionEnabled = false
    view.isOpaque = false
    view.contentMode = .scaleAspectFit
    view.tintAdjustmentMode = .normal
  }

  func afterUpdate() {
    guard needsImageUpdate else { return }
    needsImageUpdate = false
    updateImage()
  }

  private func updateImage() {
    guard !name.isEmpty, size > 0 else {
      if appliedSymbolKey != nil {
        appliedSymbolKey = nil
        view.image = nil
      }
      return
    }

    if appliedColor != color {
      appliedColor = color
      view.tintColor = Self.resolveColor(color)
    }

    let key = SymbolKey(name: name, sizeHalfPt: Int((size * 2).rounded()))
    guard appliedSymbolKey != key else { return }
    appliedSymbolKey = key

    if let cached = Self.symbolCache[key] {
      view.image = cached
      return
    }

    guard let image = Self.loadSymbol(name: name, size: size) else {
      view.image = nil
      return
    }
    if Self.symbolCache.count >= 512 { Self.symbolCache.removeAll(keepingCapacity: true) }
    Self.symbolCache[key] = image
    view.image = image
  }

  private static func resolveColor(_ color: String) -> UIColor {
    if color.isEmpty { return .label }
    if let cached = colorCache[color] { return cached }
    guard let parsed = cssColor(color) else { return .label }
    if colorCache.count > 128 { colorCache.removeAll() }
    colorCache[color] = parsed
    return parsed
  }

  nonisolated private static func loadSymbol(name: String, size: Double) -> UIImage? {
    let config = UIImage.SymbolConfiguration(pointSize: CGFloat(size), weight: .regular)
    guard let symbol =
      UIImage(systemName: name, withConfiguration: config)
      ?? UIImage(systemName: fallbackName, withConfiguration: config)
    else { return nil }
    return symbol.withRenderingMode(.alwaysTemplate)
  }

  /// Resolves SF Symbols ahead of the rows that show them on a background queue.
  @MainActor
  static func preload(_ symbols: [SymbolPreload]) {
    var pending: [SymbolKey: Double] = [:]
    for symbol in symbols {
      guard !symbol.name.isEmpty, symbol.size > 0 else { continue }
      let key = SymbolKey(name: symbol.name, sizeHalfPt: Int((symbol.size * 2).rounded()))
      if symbolCache[key] == nil { pending[key] = symbol.size }
    }
    guard !pending.isEmpty else { return }
    DispatchQueue.global(qos: .userInitiated).async {
      var loaded: [(SymbolKey, UIImage)] = []
      loaded.reserveCapacity(pending.count)
      for (key, size) in pending {
        if let image = loadSymbol(name: key.name, size: size) {
          loaded.append((key, image))
        }
      }
      guard !loaded.isEmpty else { return }
      DispatchQueue.main.async {
        for (key, image) in loaded {
          if symbolCache.count < 512, symbolCache[key] == nil { symbolCache[key] = image }
        }
      }
    }
  }
}
