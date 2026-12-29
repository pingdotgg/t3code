// InkEngine.swift: per-display LocalAnnotationBoard with GPU-composited vector shapes,
// native macOS 26 NSGlassEffectView draggable Liquid Glass platters, Dynamic Type + inline SF Symbol
// labels, CPU physics-brushed RasterInk (pen..pen7, marker, eraser), dedicated InkCursor tracing nib
// with cubic Bezier flight, blur-dissolve removal, and hover-to-close InkClosePanel.

import AppKit
import QuartzCore

// MARK: - Colors (23 adaptive semantic AppKit NSColors + #RRGGBB / #RRGGBBAA hex)

let inkColor = NSColor(srgbRed: 0x4D / 255, green: 0x8E / 255, blue: 0xFF / 255, alpha: 1)

func srgb(_ hex: UInt32, _ alpha: CGFloat = 1) -> NSColor {
  NSColor(
    srgbRed: CGFloat(hex >> 16 & 0xFF) / 255,
    green: CGFloat(hex >> 8 & 0xFF) / 255,
    blue: CGFloat(hex & 0xFF) / 255,
    alpha: alpha)
}

func resolveColor(_ spec: String?) -> NSColor? {
  guard let spec, !spec.isEmpty else { return nil }
  let lower = spec.lowercased()
  if lower == "none" { return nil }
  switch lower {
  case "primary": return .labelColor
  case "secondary": return .secondaryLabelColor
  case "tertiary": return .tertiaryLabelColor
  case "quaternary": return .quaternaryLabelColor
  case "primaryfill": return .systemFill
  case "secondaryfill": return .secondarySystemFill
  case "tertiaryfill": return .tertiarySystemFill
  case "quaternaryfill": return .quaternarySystemFill
  case "accent": return .controlAccentColor
  case "link": return .linkColor
  case "separator": return .separatorColor
  case "placeholder": return .placeholderTextColor
  default: break
  }
  guard spec.hasPrefix("#") else { return nil }
  let hex = String(spec.dropFirst())
  if hex.count == 6, let value = UInt32(hex, radix: 16) {
    return NSColor(
      srgbRed: CGFloat((value >> 16) & 0xFF) / 255,
      green: CGFloat((value >> 8) & 0xFF) / 255,
      blue: CGFloat(value & 0xFF) / 255,
      alpha: 1)
  }
  if hex.count == 8, let value = UInt32(hex, radix: 16) {
    return NSColor(
      srgbRed: CGFloat((value >> 24) & 0xFF) / 255,
      green: CGFloat((value >> 16) & 0xFF) / 255,
      blue: CGFloat((value >> 8) & 0xFF) / 255,
      alpha: CGFloat(value & 0xFF) / 255)
  }
  return nil
}

func contrasting(_ background: NSColor) -> NSColor {
  guard let c = background.usingColorSpace(.sRGB) else { return .white }
  let luminance = 0.2126 * c.redComponent + 0.7152 * c.greenComponent + 0.0722 * c.blueComponent
  return luminance > 0.6 ? .black : .white
}

// MARK: - Inline SF Symbols (`[[sf:<name>]]`) & Dynamic Type Styles

private func dynamicTextStyle(_ name: String?) -> NSFont.TextStyle? {
  guard let name else { return nil }
  switch name {
  case "largeTitle": return .largeTitle
  case "title1": return .title1
  case "title2": return .title2
  case "title3": return .title3
  case "headline": return .headline
  case "body": return .body
  case "callout": return .callout
  case "subheadline": return .subheadline
  case "footnote": return .footnote
  case "caption1": return .caption1
  case "caption2": return .caption2
  default: return nil
  }
}

private func buildRichAttributedString(
  _ text: String, font: NSFont, foreground: NSColor, shadow: NSShadow?, outline: NSColor? = nil
) -> NSAttributedString {
  var baseAttrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: foreground]
  if let shadow { baseAttrs[.shadow] = shadow }
  // A negative width fills and strokes, so the words keep their colour inside the outline.
  if let outline { baseAttrs[.strokeColor] = outline; baseAttrs[.strokeWidth] = -4.0 }

  guard text.contains("[[sf:") else {
    return NSAttributedString(string: text, attributes: baseAttrs)
  }

  let out = NSMutableAttributedString()
  let ns = text as NSString
  let regex = try? NSRegularExpression(pattern: #"\[\[sf:([a-zA-Z0-9.\-]+)\]\]"#)
  let matches = regex?.matches(in: text, range: NSRange(location: 0, length: ns.length)) ?? []
  var cursor = 0
  let symConfig = NSImage.SymbolConfiguration(pointSize: font.pointSize * 0.95, weight: .medium)

  for match in matches {
    if match.range.location > cursor {
      let chunk = ns.substring(with: NSRange(location: cursor, length: match.range.location - cursor))
      out.append(NSAttributedString(string: chunk, attributes: baseAttrs))
    }
    let symName = ns.substring(with: match.range(at: 1))
    if let img = symbolImage(symName, size: font.pointSize * 0.92, weight: .medium, tint: foreground) {
      let attachment = NSTextAttachment()
      attachment.image = img
      let yOffset = (font.capHeight - img.size.height) * 0.5
      attachment.bounds = CGRect(x: 0, y: yOffset, width: img.size.width, height: img.size.height)
      out.append(NSAttributedString(attachment: attachment))
    } else if let raw = NSImage(systemSymbolName: symName, accessibilityDescription: nil)?
      .withSymbolConfiguration(symConfig)
    {
      let attachment = NSTextAttachment()
      attachment.image = raw
      out.append(NSAttributedString(attachment: attachment))
    } else {
      out.append(NSAttributedString(string: ns.substring(with: match.range), attributes: baseAttrs))
    }
    cursor = match.range.location + match.range.length
  }
  if cursor < ns.length {
    out.append(NSAttributedString(string: ns.substring(from: cursor), attributes: baseAttrs))
  }
  return out
}

// MARK: - Mark Model

struct Mark {
  let id: Int
  let displayID: CGDirectDisplayID
  let shape: String
  var points: [CGPoint]
  let radius: Double
  let size: CGSize
  var text: String?
  let color: String?
  let fill: String?
  let background: String?
  let name: String?
  let start: Double?
  let end: Double?
  let stroke: Double?
  let fontSize: Double?
  let textStyle: String?
  let font: String?
  let bold: Bool
  let outline: Bool
  /// A bubble that hangs below its anchor, such as a reply under the pill.
  let below: Bool
  let wrap: Double?
  let corner: Double?
  let born: CFTimeInterval
  let duration: CFTimeInterval

  init(id: Int, displayID: CGDirectDisplayID, step: [String: Any], points: [CGPoint]) {
    self.id = id
    self.displayID = displayID
    self.points = points
    shape = step["shape"] as? String ?? ""
    radius = step["radius"] as? Double ?? 0
    size = CGSize(width: step["width"] as? Double ?? 0, height: step["height"] as? Double ?? 0)
    text = step["text"] as? String
    color = step["color"] as? String
    fill = step["fill"] as? String
    background = step["background"] as? String
    name = step["name"] as? String
    start = step["start"] as? Double
    end = step["end"] as? Double
    stroke = step["stroke"] as? Double
    fontSize = step["size"] as? Double
    textStyle = step["textStyle"] as? String
    font = step["font"] as? String
    bold = step["bold"] as? Bool ?? false
    outline = step["outline"] as? Bool ?? false
    below = step["below"] as? Bool ?? false
    wrap = step["wrap"] as? Double
    corner = step["corner"] as? Double
    born = CACurrentMediaTime()
    duration = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
      ? 0
      : Mark.drawTime(shape: shape, points: points, radius: radius, size: size, text: text, start: start, end: end)
  }

  private static func drawTime(
    shape: String, points: [CGPoint], radius: Double, size: CGSize, text: String?, start: Double?, end: Double?
  ) -> CFTimeInterval {
    let length: Double =
      switch shape {
      case "line", "arrow", "polyline": pathLength(points)
      case "circle": 2 * .pi * radius
      case "arc": abs((end ?? 0) - (start ?? 0)) / 180 * .pi * radius
      case "rect", "highlight": 2 * (size.width + size.height)
      default: 0
      }
    if length > 0 { return min(0.65, max(0.18, length / 1600)) }
    if let text, !text.isEmpty { return min(1.0, max(0.15, Double(text.count) / 75)) }
    return 0.18
  }

  var globalBounds: CGRect {
    switch shape {
    case "circle", "arc":
      guard let c = points.first else { return .zero }
      let r = radius + (stroke ?? 4)
      return CGRect(x: c.x - r, y: c.y - r, width: r * 2, height: r * 2)
    case "rect", "highlight", "platter":
      guard let o = points.first else { return .zero }
      return CGRect(origin: o, size: size).insetBy(dx: -6, dy: -6)
    case "point":
      guard let c = points.first else { return .zero }
      return CGRect(x: c.x - 16, y: c.y - 16, width: text == nil ? 32 : 160, height: 32)
    case "text", "label":
      guard let o = points.first else { return .zero }
      return CGRect(x: o.x, y: o.y, width: min(wrap ?? 260, 320), height: max(28, (fontSize ?? 16) * 2.2))
    case "callout":
      // The card sits beside the anchor on any side, so the anchor's surroundings bound it.
      guard let o = points.first else { return .zero }
      return CGRect(origin: o, size: size).insetBy(dx: -(wrap ?? 360) - 60, dy: -120)
    default:
      guard let first = points.first else { return .zero }
      var minX = first.x, maxX = first.x, minY = first.y, maxY = first.y
      for p in points {
        minX = min(minX, p.x); maxX = max(maxX, p.x)
        minY = min(minY, p.y); maxY = max(maxY, p.y)
      }
      return CGRect(x: minX - 10, y: minY - 10, width: max(20, maxX - minX + 20), height: max(20, maxY - minY + 20))
    }
  }

  var json: [String: Any] {
    var out: [String: Any] = [
      "id": id, "shape": shape, "points": points.map { ["x": $0.x, "y": $0.y] },
    ]
    if shape == "circle" || shape == "arc" { out["radius"] = radius }
    if ["highlight", "rect", "platter", "callout"].contains(shape) {
      out["width"] = size.width; out["height"] = size.height
    }
    let optional: [String: Any?] = [
      "text": text, "color": color, "fill": fill, "background": background, "name": name,
      "start": start, "end": end, "stroke": stroke, "size": fontSize, "textStyle": textStyle,
      "font": font, "bold": bold ? true : nil, "outline": outline ? true : nil, "wrap": wrap,
      "corner": corner,
    ]
    for (key, value) in optional { if let value { out[key] = value } }
    return out
  }
}

func pathLength(_ points: [CGPoint]) -> Double {
  zip(points, points.dropFirst()).reduce(0) { $0 + hypot($1.1.x - $1.0.x, $1.1.y - $1.0.y) }
}

private func pointAlongPolyline(_ points: [CGPoint], fraction t: Double) -> CGPoint {
  guard let first = points.first else { return .zero }
  guard points.count > 1 else { return first }
  let total = pathLength(points)
  if total <= 0 { return points.last ?? first }
  var left = total * max(0, min(1, t))
  for (a, b) in zip(points, points.dropFirst()) {
    let seg = hypot(b.x - a.x, b.y - a.y)
    if left <= seg {
      let f = seg == 0 ? 0 : left / seg
      return CGPoint(x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f)
    }
    left -= seg
  }
  return points.last ?? first
}

// MARK: - Dedicated InkCursor Tracing Nib + Cubic Bezier Flight

final class InkCursorLayer {
  let root = CALayer()
  private let dot = CAShapeLayer()
  private let halo = CAShapeLayer()
  private(set) var visible = false
  private(set) var currentPosition = CGPoint.zero
  private var flight: (from: CGPoint, ctrl1: CGPoint, ctrl2: CGPoint, to: CGPoint, born: CFTimeInterval, dur: CFTimeInterval)?

  init() {
    root.isHidden = true
    halo.fillColor = NSColor.white.withAlphaComponent(0.9).cgColor
    dot.fillColor = inkColor.cgColor
    root.shadowColor = NSColor.black.cgColor
    root.shadowOpacity = 0.3
    root.shadowOffset = CGSize(width: 0, height: 1)
    root.shadowRadius = 2.5
    root.addSublayer(halo)
    root.addSublayer(dot)
  }

  func show(at point: CGPoint, color: NSColor, radius: CGFloat = 5.5) {
    let wasVisible = visible
    let previous = currentPosition
    currentPosition = point
    visible = true
    let r = max(3.5, min(14, radius))
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    halo.path = CGPath(ellipseIn: CGRect(x: -(r + 1.5), y: -(r + 1.5), width: (r + 1.5) * 2, height: (r + 1.5) * 2), transform: nil)
    dot.path = CGPath(ellipseIn: CGRect(x: -r, y: -r, width: r * 2, height: r * 2), transform: nil)
    dot.fillColor = color.cgColor
    root.isHidden = false
    root.opacity = 1
    if !wasVisible {
      root.position = point
      root.transform = CATransform3DIdentity
    }
    CATransaction.commit()

    if !wasVisible && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
      // Skydive InkCursor pop-in: 0.15 -> 1.0 over 0.15 s.
      let pop = CABasicAnimation(keyPath: "transform.scale")
      pop.fromValue = 0.15
      pop.toValue = 1.0
      pop.duration = 0.15
      pop.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1.2, 0.36, 1)
      root.add(pop, forKey: "pop")
    } else if wasVisible && hypot(point.x - previous.x, point.y - previous.y) > 40 {
      // Start a smooth cubic Bezier arc from previous nib spot to new spot.
      let mid = CGPoint(x: (previous.x + point.x) * 0.5, y: (previous.y + point.y) * 0.5)
      let dx = point.x - previous.x
      let dy = point.y - previous.y
      let perp = CGPoint(x: -dy * 0.18, y: dx * 0.18)
      flight = (
        from: previous,
        ctrl1: CGPoint(x: previous.x + dx * 0.33 + perp.x, y: previous.y + dy * 0.33 + perp.y),
        ctrl2: CGPoint(x: mid.x + dx * 0.17 + perp.x, y: mid.y + dy * 0.17 + perp.y),
        to: point,
        born: CACurrentMediaTime(),
        dur: 0.285
      )
    } else {
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      root.position = point
      CATransaction.commit()
    }
  }

  func stepFlight(now: CFTimeInterval) -> Bool {
    guard let f = flight else { return false }
    let u = max(0, min(1, (now - f.born) / f.dur))
    let t = u * u * (3 - 2 * u)
    let omt = 1 - t
    let x = omt * omt * omt * f.from.x + 3 * omt * omt * t * f.ctrl1.x + 3 * omt * t * t * f.ctrl2.x + t * t * t * f.to.x
    let y = omt * omt * omt * f.from.y + 3 * omt * omt * t * f.ctrl1.y + 3 * omt * t * t * f.ctrl2.y + t * t * t * f.to.y
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    root.position = CGPoint(x: x, y: y)
    CATransaction.commit()
    if u >= 1 {
      flight = nil
      return false
    }
    return true
  }

  func move(to point: CGPoint) {
    flight = nil
    currentPosition = point
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    root.position = point
    CATransaction.commit()
  }

  func fadeOut() {
    guard visible else { return }
    visible = false
    flight = nil
    CATransaction.begin()
    CATransaction.setCompletionBlock { [weak self] in
      if self?.visible == false {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        self?.root.isHidden = true
        CATransaction.commit()
      }
    }
    let fade = CABasicAnimation(keyPath: "opacity")
    fade.fromValue = root.opacity
    fade.toValue = 0
    fade.duration = 0.16
    root.add(fade, forKey: "fade")
    let shrink = CABasicAnimation(keyPath: "transform.scale")
    shrink.fromValue = 1.0
    shrink.toValue = 0.2
    shrink.duration = 0.16
    root.add(shrink, forKey: "shrink")
    CATransaction.setDisableActions(true)
    root.opacity = 0
    CATransaction.commit()
  }
}

/// Where a callout card goes: beside its anchor (right, then left, then below, then above),
/// never covering it, kept on the display.
func calloutFrame(
  card: NSSize, beside anchor: NSRect, within bounds: NSRect, keeping side: Int? = nil
) -> (rect: NSRect, side: Int) {
  let gap: CGFloat = 16
  let margin: CGFloat = 8
  let usable = bounds.insetBy(dx: margin, dy: margin)
  let candidates = [
    NSRect(x: anchor.maxX + gap, y: anchor.midY - card.height / 2, width: card.width, height: card.height),
    NSRect(x: anchor.minX - gap - card.width, y: anchor.midY - card.height / 2, width: card.width, height: card.height),
    NSRect(x: anchor.midX - card.width / 2, y: anchor.maxY + gap, width: card.width, height: card.height),
    NSRect(x: anchor.midX - card.width / 2, y: anchor.minY - gap - card.height, width: card.width, height: card.height),
  ]
  let clamp = { (r: NSRect) -> NSRect in
    NSRect(
      x: min(max(r.minX, usable.minX), usable.maxX - r.width),
      y: min(max(r.minY, usable.minY), usable.maxY - r.height),
      width: r.width, height: r.height)
  }
  // A card growing as its answer streams in keeps its side, so it never jumps across the anchor.
  if let side, candidates.indices.contains(side) { return (clamp(candidates[side]), side) }
  // Prefer a side that fits as-is; otherwise the side that covers the least of the anchor once clamped.
  if let fits = candidates.firstIndex(where: { usable.contains($0) }) { return (candidates[fits], fits) }
  let covered = { (r: NSRect) -> CGFloat in r.intersection(anchor).width * r.intersection(anchor).height }
  let best = candidates.indices.min { covered(clamp(candidates[$0])) < covered(clamp(candidates[$1])) } ?? 0
  return (clamp(candidates[best]), best)
}

/// A callout's words and the card that fits them.
func calloutLayout(_ mark: Mark, text: String) -> (
  attributed: NSAttributedString, textOrigin: CGPoint, textSize: CGSize, card: NSSize
) {
  var font = NSFont.preferredFont(forTextStyle: dynamicTextStyle(mark.textStyle) ?? .title3)
  if let pt = mark.fontSize { font = NSFont.systemFont(ofSize: CGFloat(pt), weight: .semibold) }
  if let customName = mark.font, let custom = NSFont(name: customName, size: font.pointSize) {
    font = custom
  }
  if mark.bold { font = NSFontManager.shared.convert(font, toHaveTrait: .boldFontMask) }
  let attributed = buildRichAttributedString(
    text, font: font, foreground: resolveColor(mark.color) ?? .labelColor, shadow: nil)
  let measured = attributed.boundingRect(
    with: NSSize(width: CGFloat(mark.wrap ?? 360), height: 10_000),
    options: [.usesLineFragmentOrigin, .usesFontLeading])
  let padX = max(14, font.pointSize * 0.8)
  let padY = max(10, font.pointSize * 0.55)
  let textSize = CGSize(width: ceil(measured.width) + 4, height: ceil(measured.height) + 4)
  return (
    attributed, CGPoint(x: padX, y: padY), textSize,
    NSSize(width: textSize.width + padX * 2, height: textSize.height + padY * 2)
  )
}

/// Skydive answers in a solid white speech bubble at its cursor: dark words, readable over anything.
func bubbleLayout(_ text: String) -> (attributed: NSAttributedString, textSize: CGSize, card: NSSize) {
  let font = NSFont.systemFont(ofSize: 22, weight: .medium)
  let attributed = buildRichAttributedString(
    text, font: font, foreground: NSColor(white: 0.08, alpha: 1), shadow: nil)
  let measured = attributed.boundingRect(
    with: NSSize(width: 420, height: 10_000), options: [.usesLineFragmentOrigin, .usesFontLeading])
  let textSize = CGSize(width: ceil(measured.width) + 4, height: ceil(measured.height) + 4)
  return (attributed, textSize, NSSize(width: textSize.width + 36, height: textSize.height + 20))
}

/// The bubble's frame beside the cursor. `side` bit 0 puts it left of the cursor, bit 1 below it;
/// a growing bubble keeps its side and the corner nearest the cursor.
func bubbleFrame(card: NSSize, cursor: CGPoint, within bounds: NSRect, keeping side: Int? = nil) -> (
  rect: NSRect, side: Int
) {
  let gap: CGFloat = 14
  let usable = bounds.insetBy(dx: 8, dy: 8)
  let chosen =
    side
    ?? ((cursor.x + gap + card.width > usable.maxX ? 1 : 0)
      | (cursor.y - gap - card.height < usable.minY ? 2 : 0))
  let x = chosen & 1 == 0 ? cursor.x + gap : cursor.x - gap - card.width
  let y = chosen & 2 == 0 ? cursor.y - gap - card.height : cursor.y + gap
  let rect = NSRect(
    x: min(max(x, usable.minX), usable.maxX - card.width),
    y: min(max(y, usable.minY), usable.maxY - card.height),
    width: card.width, height: card.height)
  return (rect, chosen)
}

// MARK: - Interactive Liquid Glass Platter View (draggable + hover-dismissable)

final class InteractivePlatterView: NSView {
  let markID: Int
  let glass = NSGlassEffectView()
  /** The glass's content view: layers added here draw on top of the glass, not under it. */
  let inner = NSView()
  var onDragged: ((CGPoint) -> Void)?
  private var lastDragScreen: NSPoint = .zero

  init(markID: Int, size: NSSize, tint: NSColor?, cornerRadius: CGFloat) {
    self.markID = markID
    super.init(frame: NSRect(origin: .zero, size: size))
    wantsLayer = true
    glass.frame = bounds
    glass.style = .regular
    glass.cornerRadius = min(cornerRadius, min(size.width, size.height) / 2)
    glass.tintColor = tint
    inner.frame = glass.bounds
    inner.wantsLayer = true
    glass.contentView = inner
    addSubview(glass)
  }

  required init?(coder: NSCoder) { fatalError() }

  /// Resizes the glass without animating, for a card whose words grow in place.
  func reshape(to size: NSSize, cornerRadius: CGFloat) {
    frame = NSRect(origin: .zero, size: size)
    glass.frame = bounds
    glass.cornerRadius = min(cornerRadius, min(size.width, size.height) / 2)
    inner.frame = glass.bounds
  }

  override var isFlipped: Bool { true }
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

  override func mouseDown(with event: NSEvent) {
    if event.cgEvent?.getIntegerValueField(.eventSourceUserData) == eventTag { return }
    lastDragScreen = NSEvent.mouseLocation
  }

  override func mouseDragged(with event: NSEvent) {
    if event.cgEvent?.getIntegerValueField(.eventSourceUserData) == eventTag { return }
    let cur = NSEvent.mouseLocation
    let dx = cur.x - lastDragScreen.x
    let dyCocoa = cur.y - lastDragScreen.y
    lastDragScreen = cur
    if let window {
      window.setFrameOrigin(
        NSPoint(x: window.frame.origin.x + dx, y: window.frame.origin.y + dyCocoa))
    }
    onDragged?(CGPoint(x: dx, y: -dyCocoa))
  }
}

// MARK: - Floating Liquid Glass Hover Close Pill (`InkClosePanel`, excluded from capture)

final class InkClosePanel {
  private lazy var panel: NSPanel = {
    let p = overlayPanel(frame: NSRect(x: 0, y: 0, width: 26, height: 26), levelOffset: 2)
    p.ignoresMouseEvents = false
    p.isExcludedFromWindowsMenu = true
    let glass = NSGlassEffectView(frame: NSRect(x: 0, y: 0, width: 26, height: 26))
    glass.style = .regular
    glass.cornerRadius = 13
    button.frame = glass.bounds
    button.style = .bare
    button.toolTip = "Erase this drawing"
    button.action = { [weak self] in
      if let id = self?.targetMarkID {
        _ = inkEngine.clear(id: id)
      }
      self?.hide()
    }
    glass.contentView = button
    p.contentView = glass
    return p
  }()

  private let button = PillButton(symbol: "xmark")
  private(set) var targetMarkID: Int?
  private var shown = false

  var windowNumber: Int { shown ? panel.windowNumber : 0 }

  func show(for mark: Mark, bounds: CGRect? = nil) {
    targetMarkID = mark.id
    let b = bounds ?? mark.globalBounds
    let topRight = CGPoint(x: b.maxX - 10, y: b.minY - 10)
    let cocoa = cocoaPoint(topRight)
    panel.setFrameOrigin(NSPoint(x: cocoa.x - 13, y: cocoa.y - 13))
    if !shown {
      shown = true
      panel.alphaValue = 1
      panel.orderFrontRegardless()
      captureEngine.refreshFilter()
    }
  }

  func hide() {
    guard shown else { return }
    shown = false
    targetMarkID = nil
    panel.orderOut(nil)
    captureEngine.refreshFilter()
  }

  func contains(_ globalPoint: CGPoint) -> Bool {
    guard shown else { return false }
    let cocoa = cocoaPoint(globalPoint)
    return panel.frame.insetBy(dx: -8, dy: -8).contains(cocoa)
  }
}

// MARK: - CPU Physics-Brushed Raster Ink Canvas (pen..pen7, marker, eraser)

final class RasterInkCanvas {
  let layer = CALayer()
  private var bitmap: CGContext?
  private var widthPx = 0
  private var heightPx = 0
  private var scale: CGFloat = 2
  private var sizePt: CGSize = .zero
  private(set) var hasInk = false

  // Per-tool brush physics state (`pen`..`pen7`, `marker`, `eraser`)
  private var toolLastPoint: [String: CGPoint] = [:]
  private var toolSmoothVel: [String: Double] = [:]
  private var toolSmoothPressure: [String: Double] = [:]

  func configure(size: CGSize, scale: CGFloat) {
    self.sizePt = size
    self.scale = scale
    layer.frame = CGRect(origin: .zero, size: size)
    layer.contentsScale = scale
    widthPx = max(1, Int(size.width * scale))
    heightPx = max(1, Int(size.height * scale))
  }

  private func ensureContext() -> CGContext? {
    if let bitmap { return bitmap }
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let info = CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
    guard let ctx = CGContext(
      data: nil, width: widthPx, height: heightPx, bitsPerComponent: 8,
      bytesPerRow: widthPx * 4, space: colorSpace, bitmapInfo: info)
    else { return nil }
    // Flip so (0,0) is top-left in points.
    ctx.translateBy(x: 0, y: CGFloat(heightPx))
    ctx.scaleBy(x: scale, y: -scale)
    ctx.setAllowsAntialiasing(true)
    ctx.setShouldAntialias(true)
    bitmap = ctx
    return ctx
  }

  func resetTool(_ tool: String) {
    toolLastPoint.removeValue(forKey: tool)
    toolSmoothVel.removeValue(forKey: tool)
    toolSmoothPressure.removeValue(forKey: tool)
  }

  /// Stamps one physics-modeled dab segment from previous point to `point`.
  func stamp(tool: String, to point: CGPoint, color: NSColor, baseSize: Double, dt: Double, liftOff: Bool) {
    guard let ctx = ensureContext() else { return }
    let from = toolLastPoint[tool] ?? point
    toolLastPoint[tool] = point

    let dist = hypot(point.x - from.x, point.y - from.y)
    let rawVel = dist / max(0.004, dt) / max(1.0, Double(sizePt.height))
    let prevVel = toolSmoothVel[tool] ?? rawVel
    let smoothVel = prevVel + (rawVel - prevVel) * (1.0 - exp(-10.0 * dt))
    toolSmoothVel[tool] = smoothVel

    // Skydive RasterInkPen pressure law: clamp(-0.95 * v + 1.18, 0.12, 1.0) smoothed with exp(-6*dt).
    let rawPressure = max(0.12, min(1.0, -0.95 * smoothVel + 1.18))
    let prevP = toolSmoothPressure[tool] ?? rawPressure
    let pressure = prevP + (rawPressure - prevP) * (1.0 - exp(-6.0 * dt))
    toolSmoothPressure[tool] = pressure

    ctx.saveGState()
    if tool == "eraser" {
      ctx.setBlendMode(.clear)
      ctx.setLineCap(.round)
      ctx.setLineJoin(.round)
      ctx.setLineWidth(CGFloat(max(4, baseSize)))
      ctx.move(to: from)
      ctx.addLine(to: point)
      ctx.strokePath()
    } else if tool == "marker" {
      // Translucent highlighter pass without harsh dab seams.
      ctx.setBlendMode(.normal)
      ctx.setStrokeColor(color.withAlphaComponent(0.28).cgColor)
      ctx.setLineCap(.round)
      ctx.setLineJoin(.round)
      ctx.setLineWidth(CGFloat(max(12, baseSize)))
      ctx.move(to: from)
      ctx.addLine(to: point)
      ctx.strokePath()
    } else {
      // Physics-modeled RasterInkPen: variable radius & alpha dabs spaced at max(0.15, r * 0.6).
      let r = max(1.2, baseSize * 0.5 * (0.55 + 0.55 * pressure) * (liftOff ? 0.55 : 1.0))
      let spacing = max(0.15, r * 0.6)
      let steps = max(1, Int(ceil(dist / spacing)))
      let alpha = CGFloat(min(1.0, 0.72 + 0.28 * pressure))
      ctx.setFillColor(color.withAlphaComponent(alpha).cgColor)
      for i in 0...steps {
        let f = steps == 0 ? 1.0 : Double(i) / Double(steps)
        let x = from.x + (point.x - from.x) * f
        let y = from.y + (point.y - from.y) * f
        let taper = liftOff ? max(0.25, 1.0 - 0.65 * f) : 1.0
        let dr = CGFloat(r * taper)
        ctx.fillEllipse(in: CGRect(x: x - dr, y: y - dr, width: dr * 2, height: dr * 2))
      }
    }
    ctx.restoreGState()

    hasInk = true
    if let img = ctx.makeImage() {
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      layer.contents = img
      CATransaction.commit()
    }
  }

  func clear() {
    guard hasInk else { return }
    hasInk = false
    bitmap = nil
    toolLastPoint.removeAll()
    toolSmoothVel.removeAll()
    toolSmoothPressure.removeAll()
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    layer.contents = nil
    CATransaction.commit()
  }
}

// MARK: - Per-Display LocalAnnotationBoard

final class LocalAnnotationBoard {
  let display: Display
  let panel: NSPanel
  let rootView: NSView
  let raster = RasterInkCanvas()
  let inkCursor = InkCursorLayer()

  fileprivate struct MarkNode {
    var mark: Mark
    let layer: CALayer
    let strokeLayer: CAShapeLayer?
    let strokePathPoints: [CGPoint]
    let platterView: InteractivePlatterView?
    /// Each interactive platter gets its own card-sized panel so the full-display ink panel stays
    /// `ignoresMouseEvents = true` and never swallows clicks outside the card.
    var platterPanel: NSPanel? = nil
    let textLayer: CATextLayer?
    var fullAttributed: NSAttributedString?
    /// Which side of its anchor a callout chose (see calloutFrame).
    var calloutSide = 0
  }

  fileprivate var nodes: [MarkNode] = []
  private var pointerPassthroughActive = false
  private var displayLink: CADisplayLink?
  private var activeRasterJob: (
    tool: String, points: [CGPoint], color: NSColor, size: Double, speed: Double,
    progress: Double, lastTime: CFTimeInterval, liftAtEnd: Bool
  )?

  init(display: Display) {
    self.display = display
    let frame = NSRect(
      origin: cocoaPoint(CGPoint(x: display.bounds.minX, y: display.bounds.maxY)),
      size: display.bounds.size)
    panel = overlayPanel(frame: frame, levelOffset: 1)
    panel.isExcludedFromWindowsMenu = true

    rootView = FlippedPassthroughView(frame: NSRect(origin: .zero, size: frame.size))
    rootView.layer = CALayer()
    rootView.wantsLayer = true
    rootView.layer?.isGeometryFlipped = true
    panel.contentView = rootView

    let scale = panel.backingScaleFactor
    raster.configure(size: frame.size, scale: scale)
    rootView.layer?.addSublayer(raster.layer)
    rootView.layer?.addSublayer(inkCursor.root)
  }

  var isEmpty: Bool { nodes.isEmpty && !raster.hasInk && activeRasterJob == nil }
  var platterWindowNumbers: [Int] {
    nodes.compactMap { node in
      guard let p = node.platterPanel, p.windowNumber > 0 else { return nil }
      return p.windowNumber
    }
  }

  private func local(_ p: CGPoint) -> CGPoint {
    CGPoint(x: p.x - display.bounds.origin.x, y: p.y - display.bounds.origin.y)
  }

  private func cocoaFrame(forLocal rect: NSRect) -> NSRect {
    let globalMinX = display.bounds.origin.x + rect.minX
    let globalMaxY = display.bounds.origin.y + rect.maxY
    return NSRect(origin: cocoaPoint(CGPoint(x: globalMinX, y: globalMaxY)), size: rect.size)
  }

  private func globalBounds(of panel: NSPanel) -> CGRect {
    let mainHeight = CGDisplayBounds(CGMainDisplayID()).height
    let f = panel.frame
    return CGRect(x: f.minX, y: mainHeight - f.maxY, width: f.width, height: f.height)
  }

  private func makePlatterPanel(localRect: NSRect, view: InteractivePlatterView, levelOffset: Int) -> NSPanel {
    let p = overlayPanel(frame: cocoaFrame(forLocal: localRect), levelOffset: levelOffset)
    p.isExcludedFromWindowsMenu = true
    p.ignoresMouseEvents = pointerPassthroughActive
    p.contentView = view
    return p
  }

  func setPointerPassthrough(_ on: Bool) {
    pointerPassthroughActive = on
    // Full-display ink panel stays `ignoresMouseEvents = true` unconditionally; only card panels toggle.
    for node in nodes {
      node.platterPanel?.ignoresMouseEvents = on
    }
  }

  func closeAllPanels() {
    panel.orderOut(nil)
    for node in nodes {
      node.platterPanel?.orderOut(nil)
    }
  }

  func add(mark: Mark) {
    // Replace existing mark with same `name` (with smooth blur-dissolve on old node).
    if let name = mark.name, let idx = nodes.firstIndex(where: { $0.mark.name == name }) {
      retireNode(at: idx, animated: true)
    }

    let node = buildNode(for: mark)
    nodes.append(node)
    // Typing and tracing run on rootView's display link, which only fires while this panel is on
    // screen. Ordered before a card's own panel, so the card stays on top.
    panel.orderFrontRegardless()
    if let platterPanel = node.platterPanel {
      platterPanel.ignoresMouseEvents = pointerPassthroughActive
      platterPanel.orderFrontRegardless()
      if mark.duration > 0 {
        platterPanel.alphaValue = 0
        NSAnimationContext.runAnimationGroup { ctx in
          ctx.duration = 0.20
          ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1.12, 0.36, 1)
          platterPanel.animator().alphaValue = 1
        }
      }
    } else {
      rootView.layer?.insertSublayer(node.layer, below: inkCursor.root)
    }

    // Start InkCursor nib tracing if the mark has an animated stroke or label.
    if mark.duration > 0 {
      if node.platterPanel == nil {
        let nibColor = resolveColor(mark.color) ?? inkColor
        if let first = node.strokePathPoints.first {
          inkCursor.show(at: first, color: nibColor, radius: CGFloat(max(4, (mark.stroke ?? 4) * 0.75)))
        } else if let first = mark.points.first {
          inkCursor.show(at: local(first), color: nibColor, radius: 5.5)
        }
      }
      ensureDisplayLink()
    }
  }

  func addRaster(
    tool: String, phase: String, points: [CGPoint], color: String?, size: Double?, speed: Double?
  ) {
    let resolvedColor = resolveColor(color) ?? (tool == "marker" ? srgb(0xFFCC00) : inkColor)
    let defaultSize = tool == "marker" ? 24.0 : tool == "eraser" ? 28.0 : 5.5
    let brushSize = size ?? defaultSize
    let localPts = points.map(local)

    if phase == "up" {
      if let last = localPts.last {
        raster.stamp(tool: tool, to: last, color: resolvedColor, baseSize: brushSize, dt: 0.016, liftOff: true)
      }
      raster.resetTool(tool)
      inkCursor.fadeOut()
      return
    }
    guard !localPts.isEmpty else { return }
    panel.orderFrontRegardless()

    // If only 1 point or Reduce Motion, stamp immediately.
    if localPts.count == 1 || NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
      for (i, pt) in localPts.enumerated() {
        raster.stamp(
          tool: tool, to: pt, color: resolvedColor, baseSize: brushSize, dt: 0.016,
          liftOff: phase == "stroke" && i == localPts.count - 1)
      }
      if phase == "stroke" { raster.resetTool(tool) }
      return
    }

    // Queue paced CADisplayLink raster tracing with InkCursor nib!
    let pace = (speed ?? 1400.0) * 1.0  // points/sec
    activeRasterJob = (
      tool: tool, points: localPts, color: resolvedColor, size: brushSize, speed: max(60, pace),
      progress: 0, lastTime: CACurrentMediaTime(), liftAtEnd: phase == "stroke"
    )
    inkCursor.show(at: localPts[0], color: tool == "eraser" ? .white : resolvedColor, radius: CGFloat(max(4, brushSize * 0.45)))
    ensureDisplayLink()
  }

  /// New words for the named callout, grown in place: same card, same side, no new animation.
  func updateCallout(name: String, text: String) -> Bool {
    if let idx = nodes.lastIndex(where: { $0.mark.name == name && $0.mark.shape == "bubble" }),
      let tl = nodes[idx].textLayer
    {
      let layout = bubbleLayout(text)
      let (rect, _) = bubbleFrame(
        card: layout.card, cursor: local(nodes[idx].mark.points[0]),
        within: NSRect(origin: .zero, size: display.bounds.size), keeping: nodes[idx].calloutSide)
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      nodes[idx].layer.frame = rect
      nodes[idx].layer.cornerRadius = min(22, rect.height / 2)
      tl.frame = CGRect(origin: CGPoint(x: 18, y: 10), size: layout.textSize)
      tl.string = layout.attributed
      CATransaction.commit()
      nodes[idx].mark.text = text
      nodes[idx].fullAttributed = layout.attributed
      return true
    }
    guard let idx = nodes.lastIndex(where: { $0.mark.name == name && $0.mark.shape == "callout" }),
      let platter = nodes[idx].platterView, let platterPanel = nodes[idx].platterPanel,
      let tl = nodes[idx].textLayer
    else { return false }
    let mark = nodes[idx].mark
    let layout = calloutLayout(mark, text: text)
    let anchor = NSRect(origin: local(mark.points[0]), size: mark.size)
    let (rect, _) = calloutFrame(
      card: layout.card, beside: anchor, within: NSRect(origin: .zero, size: display.bounds.size),
      keeping: nodes[idx].calloutSide)
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    platterPanel.setFrame(cocoaFrame(forLocal: rect), display: true)
    platter.reshape(to: rect.size, cornerRadius: CGFloat(mark.corner ?? 18))
    tl.frame = CGRect(origin: layout.textOrigin, size: layout.textSize)
    tl.string = layout.attributed
    CATransaction.commit()
    nodes[idx].mark.text = text
    nodes[idx].fullAttributed = layout.attributed
    return true
  }

  func clear(id: Int?, name: String?) -> Bool {
    var removed = false
    if id == nil && name == nil {
      if !nodes.isEmpty || raster.hasInk { removed = true }
      for idx in nodes.indices.reversed() { retireNode(at: idx, animated: true) }
      if raster.hasInk {
        dissolveLayerSnapshot(raster.layer)
        raster.clear()
      }
      activeRasterJob = nil
      inkCursor.fadeOut()
    } else {
      for idx in nodes.indices.reversed() {
        let m = nodes[idx].mark
        if (id != nil && m.id == id) || (name != nil && m.name == name) {
          retireNode(at: idx, animated: true)
          removed = true
        }
      }
    }
    if isEmpty {
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.28) { [weak self] in
        if self?.isEmpty == true { self?.panel.orderOut(nil) }
      }
    }
    return removed
  }

  func mark(at globalPoint: CGPoint) -> (mark: Mark, bounds: CGRect)? {
    for node in nodes.reversed() {
      let bounds = node.platterPanel.map { globalBounds(of: $0) } ?? node.mark.globalBounds
      if bounds.contains(globalPoint) {
        return (node.mark, bounds)
      }
    }
    return nil
  }

  /// Blur-dissolve removal (`DrawingRemovalContent` parity): snapshots retiring layer and dissolves with blur+fade.
  private func retireNode(at index: Int, animated: Bool) {
    let node = nodes.remove(at: index)
    if let platterPanel = node.platterPanel {
      platterPanel.ignoresMouseEvents = true
      if animated && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
        NSAnimationContext.runAnimationGroup({ ctx in
          ctx.duration = 0.22
          ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.4, 0, 1, 1)
          platterPanel.animator().alphaValue = 0
        }) {
          platterPanel.orderOut(nil)
        }
      } else {
        platterPanel.orderOut(nil)
      }
      return
    }
    if animated && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
      dissolveLayerSnapshot(node.layer)
    }
    node.layer.removeFromSuperlayer()
  }

  private func dissolveLayerSnapshot(_ target: CALayer) {
    let ghost = CALayer()
    ghost.frame = target.frame
    ghost.contents = snapshot(layer: target)
    ghost.contentsScale = panel.backingScaleFactor
    guard ghost.contents != nil else { return }
    rootView.layer?.addSublayer(ghost)

    // Attach Gaussian blur CAFilter if available for Skydive's BlurReplaceTransition feel.
    if let filterClass = NSClassFromString("CAFilter") as? NSObject.Type,
      filterClass.responds(to: NSSelectorFromString("filterWithName:")),
      let blur = filterClass.perform(NSSelectorFromString("filterWithName:"), with: "gaussianBlur")?.takeUnretainedValue() as? NSObject
    {
      blur.setValue(0.0, forKey: "inputRadius")
      ghost.filters = [blur]
      let blurAnim = CABasicAnimation(keyPath: "filters.gaussianBlur.inputRadius")
      blurAnim.fromValue = 0.0
      blurAnim.toValue = 14.0
      blurAnim.duration = 0.24
      ghost.add(blurAnim, forKey: "blur")
    }

    CATransaction.begin()
    CATransaction.setCompletionBlock { ghost.removeFromSuperlayer() }
    let fade = CABasicAnimation(keyPath: "opacity")
    fade.fromValue = 1.0
    fade.toValue = 0.0
    fade.duration = 0.24
    fade.timingFunction = CAMediaTimingFunction(controlPoints: 0.4, 0, 1, 1)
    ghost.add(fade, forKey: "fade")
    let scale = CABasicAnimation(keyPath: "transform.scale")
    scale.fromValue = 1.0
    scale.toValue = 0.96
    scale.duration = 0.24
    ghost.add(scale, forKey: "scale")
    CATransaction.setDisableActions(true)
    ghost.opacity = 0
    CATransaction.commit()
  }

  private func snapshot(layer target: CALayer) -> CGImage? {
    let scale = panel.backingScaleFactor
    let w = max(1, Int(target.bounds.width * scale))
    let h = max(1, Int(target.bounds.height * scale))
    guard w * h <= 16_777_216 else { return nil }
    let cs = CGColorSpaceCreateDeviceRGB()
    let info = CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
    guard let ctx = CGContext(
      data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4, space: cs, bitmapInfo: info)
    else { return nil }
    ctx.scaleBy(x: scale, y: scale)
    target.render(in: ctx)
    return ctx.makeImage()
  }

  // MARK: - Build GPU Layer Node per Mark

  private func buildNode(for mark: Mark) -> MarkNode {
    let scale = panel.backingScaleFactor
    let strokeColor = resolveColor(mark.color) ?? inkColor
    let fillColor = resolveColor(mark.fill)
    let width = CGFloat(mark.stroke ?? (mark.shape == "highlight" ? 3 : 4))

    switch mark.shape {
    case "platter":
      let o = local(mark.points[0])
      let rect = NSRect(origin: o, size: mark.size)
      let tint = mark.background == "none" ? nil : resolveColor(mark.background)
      let corner = CGFloat(mark.corner ?? 16)
      let platter = InteractivePlatterView(markID: mark.id, size: rect.size, tint: tint, cornerRadius: corner)
      // Sits one level below the full-display ink panel (levelOffset 1) so labels/arrows draw on top.
      let platterPanel = makePlatterPanel(localRect: rect, view: platter, levelOffset: 0)
      platter.onDragged = { [weak self] delta in
        guard let self, let idx = self.nodes.firstIndex(where: { $0.mark.id == mark.id }) else { return }
        let old = self.nodes[idx].mark.points[0]
        self.nodes[idx].mark.points[0] = CGPoint(x: old.x + delta.x, y: old.y + delta.y)
      }
      return MarkNode(
        mark: mark, layer: platter.layer ?? CALayer(), strokeLayer: nil,
        strokePathPoints: [], platterView: platter, platterPanel: platterPanel,
        textLayer: nil, fullAttributed: nil)

    case "callout":
      let anchor = NSRect(origin: local(mark.points[0]), size: mark.size)
      let layout = calloutLayout(mark, text: mark.text ?? "")
      let (rect, side) = calloutFrame(
        card: layout.card, beside: anchor, within: NSRect(origin: .zero, size: display.bounds.size))
      let attributed = layout.attributed
      let tint = mark.background == "none" ? nil : resolveColor(mark.background)
      let platter = InteractivePlatterView(
        markID: mark.id, size: rect.size, tint: tint, cornerRadius: CGFloat(mark.corner ?? 18))
      let tl = CATextLayer()
      tl.frame = CGRect(origin: layout.textOrigin, size: layout.textSize)
      tl.isWrapped = true
      tl.truncationMode = .none
      tl.contentsScale = scale
      tl.string = mark.duration > 0 ? NSAttributedString(string: "") : attributed
      platter.inner.layer?.addSublayer(tl)
      let platterPanel = makePlatterPanel(localRect: rect, view: platter, levelOffset: 1)
      platter.onDragged = { [weak self] delta in
        guard let self, let idx = self.nodes.firstIndex(where: { $0.mark.id == mark.id }) else { return }
        let old = self.nodes[idx].mark.points[0]
        self.nodes[idx].mark.points[0] = CGPoint(x: old.x + delta.x, y: old.y + delta.y)
      }
      return MarkNode(
        mark: mark, layer: platter.layer ?? CALayer(), strokeLayer: nil,
        strokePathPoints: [], platterView: platter, platterPanel: platterPanel,
        textLayer: tl, fullAttributed: attributed, calloutSide: side)

    case "bubble":
      let layout = bubbleLayout(mark.text ?? "")
      let (rect, side) = bubbleFrame(
        card: layout.card, cursor: local(mark.points[0]),
        within: NSRect(origin: .zero, size: display.bounds.size), keeping: mark.below ? 2 : nil)
      let bubble = CALayer()
      bubble.frame = rect
      bubble.backgroundColor = NSColor.white.cgColor
      bubble.cornerRadius = min(22, rect.height / 2)
      bubble.shadowColor = NSColor.black.cgColor
      bubble.shadowOpacity = 0.25
      bubble.shadowRadius = 8
      bubble.shadowOffset = CGSize(width: 0, height: 2)
      let tl = CATextLayer()
      tl.frame = CGRect(origin: CGPoint(x: 18, y: 10), size: layout.textSize)
      tl.isWrapped = true
      tl.truncationMode = .none
      tl.contentsScale = scale
      tl.string = mark.duration > 0 ? NSAttributedString(string: "") : layout.attributed
      bubble.addSublayer(tl)
      return MarkNode(
        mark: mark, layer: bubble, strokeLayer: nil, strokePathPoints: [], platterView: nil,
        textLayer: tl, fullAttributed: layout.attributed, calloutSide: side)

    case "circle", "arc":
      let c = local(mark.points[0])
      let fromDeg = mark.start ?? -90
      let toDeg = mark.end ?? 270
      let from = fromDeg * .pi / 180
      let to = toDeg * .pi / 180
      let steps = max(24, Int(abs(to - from) * mark.radius / 3))
      let path = CGMutablePath()
      var pts: [CGPoint] = []
      for i in 0...steps {
        let a = from + (to - from) * Double(i) / Double(steps)
        let p = CGPoint(x: c.x + mark.radius * cos(a), y: c.y + mark.radius * sin(a))
        pts.append(p)
        if i == 0 { path.move(to: p) } else { path.addLine(to: p) }
      }
      let sl = CAShapeLayer()
      sl.frame = rootView.bounds
      sl.path = path
      sl.fillColor = (mark.shape == "circle" ? fillColor : nil)?.cgColor
      sl.strokeColor = strokeColor.cgColor
      sl.lineWidth = width
      sl.lineCap = .round
      sl.lineJoin = .round
      sl.strokeEnd = mark.duration > 0 ? 0 : 1
      sl.contentsScale = scale
      return MarkNode(mark: mark, layer: sl, strokeLayer: sl, strokePathPoints: pts, platterView: nil, textLayer: nil, fullAttributed: nil)

    case "line", "polyline", "arrow":
      let pts = mark.points.map(local)
      let path = CGMutablePath()
      if let first = pts.first {
        path.move(to: first)
        for p in pts.dropFirst() { path.addLine(to: p) }
      }
      if mark.shape == "arrow", pts.count >= 2 {
        let a = pts[pts.count - 2]
        let b = pts[pts.count - 1]
        let angle = atan2(b.y - a.y, b.x - a.x)
        let head = 18 * max(1, width / 4)
        for side in [2.6, -2.6] {
          path.move(to: b)
          path.addLine(to: CGPoint(x: b.x + head * cos(angle + side), y: b.y + head * sin(angle + side)))
        }
      }
      let sl = CAShapeLayer()
      sl.frame = rootView.bounds
      sl.path = path
      sl.fillColor = nil
      sl.strokeColor = strokeColor.cgColor
      sl.lineWidth = width
      sl.lineCap = .round
      sl.lineJoin = .round
      sl.strokeEnd = mark.duration > 0 ? 0 : 1
      sl.contentsScale = scale
      return MarkNode(mark: mark, layer: sl, strokeLayer: sl, strokePathPoints: pts, platterView: nil, textLayer: nil, fullAttributed: nil)

    case "rect", "highlight":
      let o = local(mark.points[0])
      let rect = CGRect(origin: o, size: mark.size)
      let r: CGFloat = mark.shape == "highlight" ? 6 : 0
      let path = CGPath(roundedRect: rect, cornerWidth: r, cornerHeight: r, transform: nil)
      let corners = [
        o, CGPoint(x: o.x + mark.size.width, y: o.y),
        CGPoint(x: o.x + mark.size.width, y: o.y + mark.size.height),
        CGPoint(x: o.x, y: o.y + mark.size.height), o,
      ]
      let sl = CAShapeLayer()
      sl.frame = rootView.bounds
      sl.path = path
      sl.fillColor = mark.shape == "highlight"
        ? strokeColor.withAlphaComponent(0.18).cgColor
        : fillColor?.cgColor
      sl.strokeColor = strokeColor.cgColor
      sl.lineWidth = width
      sl.lineCap = .round
      sl.lineJoin = .round
      sl.strokeEnd = mark.duration > 0 ? 0 : 1
      sl.contentsScale = scale
      return MarkNode(mark: mark, layer: sl, strokeLayer: sl, strokePathPoints: corners, platterView: nil, textLayer: nil, fullAttributed: nil)

    case "point":
      let c = local(mark.points[0])
      let container = CALayer()
      container.frame = rootView.bounds
      let dot = CAShapeLayer()
      dot.path = CGPath(ellipseIn: CGRect(x: c.x - 6, y: c.y - 6, width: 12, height: 12), transform: nil)
      dot.fillColor = strokeColor.cgColor
      let ring = CAShapeLayer()
      ring.path = CGPath(ellipseIn: CGRect(x: c.x - 14, y: c.y - 14, width: 28, height: 28), transform: nil)
      ring.fillColor = nil
      ring.strokeColor = strokeColor.cgColor
      ring.lineWidth = 3
      container.addSublayer(ring)
      container.addSublayer(dot)
      if let text = mark.text {
        let boxColor = resolveColor(mark.background) ?? strokeColor
        let wordsColor = contrasting(boxColor)
        let badge = buildBadgeLayer(text: text, at: CGPoint(x: c.x + 18, y: c.y - 14), box: boxColor, words: wordsColor, scale: scale)
        container.addSublayer(badge)
      }
      return MarkNode(mark: mark, layer: container, strokeLayer: nil, strokePathPoints: [c], platterView: nil, textLayer: nil, fullAttributed: nil)

    case "text", "label":
      let o = local(mark.points[0])
      let text = mark.text ?? ""
      let boxColor = resolveColor(mark.background)
      let wordsColor: NSColor
      if mark.shape == "text" {
        wordsColor = resolveColor(mark.color) ?? (boxColor.map(contrasting) ?? .white)
      } else {
        wordsColor = resolveColor(mark.color) ?? (boxColor.map(contrasting) ?? .labelColor)
      }
      let effectiveBox =
        mark.shape == "text" && mark.color == nil && mark.background == nil && !mark.outline
        ? inkColor : boxColor

      var font: NSFont
      if let ts = dynamicTextStyle(mark.textStyle) {
        font = NSFont.preferredFont(forTextStyle: ts)
        if let customName = mark.font, let custom = NSFont(name: customName, size: font.pointSize) {
          font = custom
        }
        if mark.bold {
          font = NSFontManager.shared.convert(font, toHaveTrait: .boldFontMask)
        }
      } else {
        let pt = CGFloat(mark.fontSize ?? (mark.shape == "text" ? 15 : 16))
        font = mark.font.flatMap { NSFont(name: $0, size: pt) }
          ?? NSFont.systemFont(ofSize: pt, weight: (mark.bold || mark.shape == "text") ? .bold : .medium)
        if mark.bold && mark.font != nil {
          font = NSFontManager.shared.convert(font, toHaveTrait: .boldFontMask)
        }
      }

      var shadow: NSShadow?
      let outlined = mark.outline && effectiveBox == nil
      if effectiveBox == nil {
        let s = NSShadow()
        s.shadowColor = contrasting(wordsColor).withAlphaComponent(outlined ? 0.95 : 0.7)
        s.shadowBlurRadius = outlined ? 6 : 3
        s.shadowOffset = .zero
        shadow = s
      }

      let attributed = buildRichAttributedString(
        text, font: font, foreground: wordsColor, shadow: shadow,
        outline: outlined ? contrasting(wordsColor) : nil)
      let wrapLimit = mark.wrap.map { CGFloat($0) } ?? 10_000
      let measured = attributed.boundingRect(
        with: NSSize(width: wrapLimit, height: 10_000),
        options: [.usesLineFragmentOrigin, .usesFontLeading])
      let padX: CGFloat = effectiveBox == nil ? 0 : max(8, font.pointSize * 0.55)
      let padY: CGFloat = effectiveBox == nil ? 0 : max(4, font.pointSize * 0.3)

      let container = CALayer()
      container.frame = CGRect(
        x: o.x, y: o.y,
        width: ceil(measured.width) + padX * 2 + 4,
        height: ceil(measured.height) + padY * 2 + 4)
      if let effectiveBox {
        container.backgroundColor = effectiveBox.cgColor
        container.cornerRadius = min(10, font.pointSize * 0.45)
      }
      let tl = CATextLayer()
      tl.frame = CGRect(x: padX, y: padY, width: ceil(measured.width) + 4, height: ceil(measured.height) + 4)
      tl.isWrapped = mark.wrap != nil || text.contains("\n")
      tl.truncationMode = .none
      tl.contentsScale = scale
      tl.string = mark.duration > 0 ? NSAttributedString(string: "") : attributed
      container.addSublayer(tl)

      return MarkNode(
        mark: mark, layer: container, strokeLayer: nil, strokePathPoints: [o],
        platterView: nil, textLayer: tl, fullAttributed: attributed)

    default:
      return MarkNode(mark: mark, layer: CALayer(), strokeLayer: nil, strokePathPoints: [], platterView: nil, textLayer: nil, fullAttributed: nil)
    }
  }

  private func buildBadgeLayer(text: String, at origin: CGPoint, box: NSColor, words: NSColor, scale: CGFloat) -> CALayer {
    let font = NSFont.boldSystemFont(ofSize: 15)
    let attr = buildRichAttributedString(text, font: font, foreground: words, shadow: nil)
    let sz = attr.size()
    let bg = CALayer()
    bg.frame = CGRect(x: origin.x, y: origin.y, width: ceil(sz.width) + 16, height: ceil(sz.height) + 8)
    bg.backgroundColor = box.cgColor
    bg.cornerRadius = 6
    let tl = CATextLayer()
    tl.frame = CGRect(x: 8, y: 4, width: ceil(sz.width) + 2, height: ceil(sz.height) + 2)
    tl.string = attr
    tl.contentsScale = scale
    bg.addSublayer(tl)
    return bg
  }

  // MARK: - On-Demand CADisplayLink for Stroke Tracing, Label Typewriter & Raster Ink

  private func ensureDisplayLink() {
    guard displayLink == nil else { return }
    let link = rootView.displayLink(target: self, selector: #selector(tick(_:)))
    link.add(to: .main, forMode: .common)
    displayLink = link
  }

  @objc private func tick(_ link: CADisplayLink) {
    let now = CACurrentMediaTime()
    var anyActive = inkCursor.stepFlight(now: now)

    CATransaction.begin()
    CATransaction.setDisableActions(true)

    for node in nodes {
      let dur = node.mark.duration
      guard dur > 0 else { continue }
      let p = min(1.0, max(0.0, (now - node.mark.born) / dur))
      if p < 1.0 { anyActive = true }

      if let sl = node.strokeLayer {
        if Double(sl.strokeEnd) < 1.0 {
          sl.strokeEnd = CGFloat(p)
          if p < 1.0 && !node.strokePathPoints.isEmpty {
            let tip = pointAlongPolyline(node.strokePathPoints, fraction: p)
            inkCursor.move(to: tip)
          }
        }
      }
      if let tl = node.textLayer, let full = node.fullAttributed {
        let targetLen = p >= 1.0 ? full.length : Int((Double(full.length) * p).rounded(.up))
        let currentLen = (tl.string as? NSAttributedString)?.length ?? 0
        if targetLen != currentLen {
          tl.string = full.attributedSubstring(from: NSRange(location: 0, length: min(full.length, targetLen)))
        }
      }
    }

    CATransaction.commit()

    // Step active raster ink stroke
    if var job = activeRasterJob {
      let dt = max(0.004, min(0.05, now - job.lastTime))
      job.lastTime = now
      let totalLen = max(1.0, pathLength(job.points))
      let advance = (job.speed * dt) / totalLen
      let nextProgress = min(1.0, job.progress + advance)
      let subSteps = max(1, Int(ceil(advance * totalLen / 4.0)))
      for i in 1...subSteps {
        let frac = job.progress + (nextProgress - job.progress) * (Double(i) / Double(subSteps))
        let pt = pointAlongPolyline(job.points, fraction: frac)
        raster.stamp(
          tool: job.tool, to: pt, color: job.color, baseSize: job.size, dt: dt / Double(subSteps),
          liftOff: job.liftAtEnd && nextProgress >= 1.0 && i == subSteps)
        inkCursor.move(to: pt)
      }
      job.progress = nextProgress
      if nextProgress >= 1.0 {
        if job.liftAtEnd { raster.resetTool(job.tool) }
        activeRasterJob = nil
      } else {
        activeRasterJob = job
        anyActive = true
      }
    }

    if !anyActive {
      inkCursor.fadeOut()
      displayLink?.invalidate()
      displayLink = nil
    }
  }
}

/// Flipped root view for the click-through full-display ink panel.
private final class FlippedPassthroughView: NSView {
  override var isFlipped: Bool { true }
  override func hitTest(_ point: NSPoint) -> NSView? {
    let hit = super.hitTest(point)
    return hit === self ? nil : hit
  }
}

// MARK: - InkEngine Coordinator

final class InkEngine {
  private var boards: [CGDirectDisplayID: LocalAnnotationBoard] = [:]
  private let closePanel = InkClosePanel()
  private var nextID = 1
  /// The card the last reply went into.
  private var lastAnswered: Int?

  init() {
    pointerHover.addObserver { [weak self] globalPoint in
      self?.handleHover(at: globalPoint)
    }
  }

  var marks: [Mark] {
    boards.values.flatMap { $0.nodes.map(\.mark) }.sorted { $0.id < $1.id }
  }

  var interactiveWindowNumbers: [Int] {
    var ids: [Int] = boards.values.flatMap(\.platterWindowNumbers)
    let cw = closePanel.windowNumber
    if cw > 0 { ids.append(cw) }
    return ids
  }

  /// Close panel is excluded from ScreenCaptureKit screenshots so the model never sees the hover × button.
  var excludedFromCaptureWindowNumbers: [Int] {
    let cw = closePanel.windowNumber
    return cw > 0 ? [cw] : []
  }

  func rebuild() {
    let existingMarks = marks
    for board in boards.values { board.closeAllPanels() }
    boards.removeAll()
    for display in displays() {
      boards[display.id] = LocalAnnotationBoard(display: display)
    }
    for mark in existingMarks {
      let target = board(for: mark.points.first ?? .zero)
      target?.add(mark: mark)
    }
    menuBar.refresh()
  }

  private func board(for globalPoint: CGPoint) -> LocalAnnotationBoard? {
    if boards.isEmpty {
      for d in displays() { boards[d.id] = LocalAnnotationBoard(display: d) }
    }
    if let match = boards.values.first(where: { $0.display.bounds.contains(globalPoint) }) {
      return match
    }
    return boards[CGMainDisplayID()] ?? boards.values.first
  }

  func add(_ step: [String: Any], points: [CGPoint]) -> Int {
    let targetBoard = board(for: points.first ?? .zero)
    let id = nextID
    nextID += 1
    let mark = Mark(id: id, displayID: targetBoard?.display.id ?? CGMainDisplayID(), step: step, points: points)
    targetBoard?.add(mark: mark)
    menuBar.refresh()
    return id
  }

  func addRaster(_ step: [String: Any], points: [CGPoint]) {
    let tool = step["tool"] as? String ?? "pen"
    let phase = step["phase"] as? String ?? "stroke"
    let color = step["color"] as? String
    let size = step["size"] as? Double
    let speed = step["speed"] as? Double
    let targetBoard = board(for: points.first ?? pointer.agentLocation)
    targetBoard?.addRaster(tool: tool, phase: phase, points: points, color: color, size: size, speed: speed)
    menuBar.refresh()
  }

  func clear(id: Int?, name: String? = nil) -> Bool {
    var removed = false
    for board in boards.values {
      if board.clear(id: id, name: name) { removed = true }
    }
    if id == nil && name == nil {
      closePanel.hide()
      removed = true
    } else if let closeID = closePanel.targetMarkID, closeID == id {
      closePanel.hide()
    }
    menuBar.refresh()
    return removed
  }

  /// The agent's reply in words: into the callout it opened with this name, else a white bubble
  /// below the pill, grown in place as words arrive. Empty text takes it away. `working` is the
  /// display the user is on; a card from an earlier reply elsewhere closes.
  func answer(_ text: String, name: String, below anchor: CGPoint, on working: CGDirectDisplayID) {
    if text.isEmpty {
      _ = clear(id: nil, name: name)
      return
    }
    let card = marks.last { $0.name == name && ["bubble", "callout"].contains($0.shape) }
    if let card,
      reusesAnswerCard(
        id: card.id, display: card.displayID, lastAnswered: lastAnswered, working: working),
      boards[card.displayID]?.updateCallout(name: name, text: text) == true
    {
      for (display, board) in boards where display != card.displayID {
        _ = board.clear(id: nil, name: name)
      }
      lastAnswered = card.id
      return
    }
    if card != nil { _ = clear(id: nil, name: name) }
    lastAnswered = add(
      ["shape": "bubble", "text": text, "name": name, "below": true], points: [anchor])
  }

  func setPointerPassthrough(_ on: Bool) {
    for board in boards.values { board.setPointerPassthrough(on) }
    if on { closePanel.hide() }
  }

  private func handleHover(at globalPoint: CGPoint) {
    guard !pointer.isHeld else {
      closePanel.hide()
      return
    }
    if closePanel.contains(globalPoint) { return }
    if let board = board(for: globalPoint), let hit = board.mark(at: globalPoint) {
      closePanel.show(for: hit.mark, bounds: hit.bounds)
    } else {
      closePanel.hide()
    }
  }
}

let inkEngine = InkEngine()
