internal import NitroModules
internal import QuartzCore
internal import NitroUIRenderer
internal import UIKit

private struct SymbolRasterKey: Hashable {
  let name: String
  let sizeHalfPt: Int
  let colorKey: String
  let scale: Int
  let dark: Bool
}

final class HybridSymbolIconView: HybridSymbolIconViewSpec {
  typealias AllowedChildrenType = Never

  let view = UIView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  private static let fallbackName = "circle.dashed"
  nonisolated(unsafe) private static var rasterCache: [SymbolRasterKey: CGImage] = [:]
  nonisolated(unsafe) private static var colorCache: [String: UIColor] = [:]
  private var needsImageUpdate = false
  private var appliedKey: SymbolRasterKey?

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
    view.layer.contentsGravity = .resizeAspect
  }

  func afterUpdate() {
    guard needsImageUpdate else { return }
    needsImageUpdate = false
    updateImage()
  }

  private func setLayerContents(_ contents: Any?, scale: CGFloat? = nil) {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    if let scale, view.layer.contentsScale != scale {
      view.layer.contentsScale = scale
    }
    view.layer.contents = contents
    CATransaction.commit()
  }

  private func updateImage() {
    guard !name.isEmpty, size > 0 else {
      if appliedKey != nil {
        appliedKey = nil
        setLayerContents(nil)
      }
      return
    }
    let displayScale = view.traitCollection.displayScale
    let scale = displayScale > 0 ? displayScale : 3.0
    let isDark = color.isEmpty && view.traitCollection.userInterfaceStyle == .dark
    let key = SymbolRasterKey(
      name: name,
      sizeHalfPt: Int((size * 2).rounded()),
      colorKey: color,
      scale: Int(scale.rounded()),
      dark: isDark
    )
    guard appliedKey != key else { return }
    appliedKey = key

    if let cached = Self.rasterCache[key] {
      setLayerContents(cached, scale: scale)
      return
    }

    let tint: UIColor
    if let cachedColor = Self.colorCache[color] {
      tint = cachedColor
    } else if let parsed = cssColor(color) {
      if Self.colorCache.count > 128 { Self.colorCache.removeAll() }
      Self.colorCache[color] = parsed
      tint = parsed
    } else {
      tint = UIColor.label.resolvedColor(with: view.traitCollection)
    }

    guard let cgImage = Self.rasterize(name: name, size: size, tint: tint, scale: scale) else {
      setLayerContents(nil)
      return
    }
    if Self.rasterCache.count >= 512 { Self.rasterCache.removeAll(keepingCapacity: true) }
    Self.rasterCache[key] = cgImage
    setLayerContents(cgImage, scale: scale)
  }

  nonisolated private static func rasterize(name: String, size: Double, tint: UIColor, scale: CGFloat) -> CGImage? {
    let config = UIImage.SymbolConfiguration(pointSize: CGFloat(size), weight: .regular)
    guard let symbol =
      UIImage(systemName: name, withConfiguration: config)
      ?? UIImage(systemName: fallbackName, withConfiguration: config)
    else { return nil }
    let tinted = symbol.withTintColor(tint, renderingMode: .alwaysOriginal)
    let format = UIGraphicsImageRendererFormat()
    format.scale = scale
    format.opaque = false
    let targetSize = CGSize(
      width: max(tinted.size.width, 1),
      height: max(tinted.size.height, 1)
    )
    return UIGraphicsImageRenderer(size: targetSize, format: format).image { _ in
      tinted.draw(in: CGRect(origin: .zero, size: targetSize))
    }.cgImage
  }

  /// Draws what rows are about to show on a background queue. Drawing a symbol for the first
  /// time takes milliseconds, which a row would otherwise spend inside its bind.
  @MainActor
  static func preload(_ symbols: [SymbolPreload]) {
    // The scale rows draw at: `UITraitCollection.current` is undefined outside a UIKit callback.
    let screenScale = UIApplication.shared.connectedScenes
      .compactMap { ($0 as? UIWindowScene)?.screen.scale }.first
    guard let scale = screenScale, scale > 0 else { return }
    var pending: [SymbolRasterKey: Double] = [:]
    for symbol in symbols {
      guard !symbol.name.isEmpty, symbol.size > 0, !symbol.color.isEmpty else { continue }
      let key = SymbolRasterKey(
        name: symbol.name,
        sizeHalfPt: Int((symbol.size * 2).rounded()),
        colorKey: symbol.color,
        scale: Int(scale.rounded()),
        dark: false
      )
      if rasterCache[key] == nil { pending[key] = symbol.size }
    }
    guard !pending.isEmpty else { return }
    DispatchQueue.global(qos: .userInitiated).async {
      for (key, size) in pending {
        guard let tint = cssColor(key.colorKey),
          let image = rasterize(name: key.name, size: size, tint: tint, scale: scale)
        else { continue }
        DispatchQueue.main.async {
          if rasterCache.count < 512, rasterCache[key] == nil { rasterCache[key] = image }
        }
      }
    }
  }
}
