// CursorStyle.swift: the agent cursor's four looks, where each one clicks, and every shade derived
// from the one colour the user picks in Settings. No AppKit, so tests/run.sh can check it alone.

import CoreGraphics
import Foundation

enum CursorStyleKind: String, CaseIterable {
  case named, orb, reticle, hybrid

  /// The style's layer box in points; the sprite is drawn in this box with y pointing down.
  var size: CGSize {
    switch self {
    case .named: CGSize(width: 96, height: 42)
    case .orb, .reticle, .hybrid: CGSize(width: 40, height: 40)
    }
  }

  /// The click point inside `size`. The layer's anchor sits here, so scale and rotation never move it.
  var hotspot: CGPoint {
    switch self {
    case .named: CGPoint(x: 4, y: 4)
    case .orb, .reticle, .hybrid: CGPoint(x: 20, y: 20)
    }
  }

  var anchorPoint: CGPoint {
    CGPoint(x: hotspot.x / size.width, y: hotspot.y / size.height)
  }

  /// The layer frame that puts the hotspot exactly on `point`, at scale 1 and no rotation.
  func frame(placingHotspotAt point: CGPoint) -> CGRect {
    CGRect(origin: CGPoint(x: point.x - hotspot.x, y: point.y - hotspot.y), size: size)
  }

  /// Click ripple: final diameter in points and duration in seconds.
  var ripple: (end: CGFloat, duration: Double) {
    switch self {
    case .named: (52, 0.42)
    case .orb: (62, 0.46)
    case .reticle: (58, 0.44)
    case .hybrid: (64, 0.48)
    }
  }
}

struct CursorRGB: Equatable, CustomStringConvertible {
  var r: Double
  var g: Double
  var b: Double

  init(r: Double, g: Double, b: Double) {
    self.r = r
    self.g = g
    self.b = b
  }

  /// `#rrggbb`, either case; nil for anything else.
  init?(hex: String) {
    let digits = hex.hasPrefix("#") ? String(hex.dropFirst()) : ""
    guard digits.count == 6, digits.allSatisfy(\.isHexDigit), let value = UInt32(digits, radix: 16)
    else { return nil }
    r = Double((value >> 16) & 0xFF) / 255
    g = Double((value >> 8) & 0xFF) / 255
    b = Double(value & 0xFF) / 255
  }

  var hex: String {
    func byte(_ v: Double) -> String {
      let n = Int((max(0, min(1, v)) * 255).rounded())
      return String(n, radix: 16).leftPadded(to: 2)
    }
    return "#\(byte(r))\(byte(g))\(byte(b))"
  }

  var description: String { hex }

  var hsl: (h: Double, s: Double, l: Double) {
    let maxV = max(r, g, b)
    let minV = min(r, g, b)
    let l = (maxV + minV) / 2
    guard maxV != minV else { return (0, 0, l) }
    let d = maxV - minV
    let s = l > 0.5 ? d / (2 - maxV - minV) : d / (maxV + minV)
    var h: Double
    if maxV == r {
      h = (g - b) / d + (g < b ? 6 : 0)
    } else if maxV == g {
      h = (b - r) / d + 2
    } else {
      h = (r - g) / d + 4
    }
    h *= 60
    return (h, s, l)
  }

  /// Rounded to whole bytes, as the design's hex derivation does.
  init(h hue: Double, s saturation: Double, l lightness: Double) {
    let h = (hue.truncatingRemainder(dividingBy: 360) + 360).truncatingRemainder(dividingBy: 360)
    let s = max(0, min(1, saturation))
    let l = max(0, min(1, lightness))
    let c = (1 - abs(2 * l - 1)) * s
    let x = c * (1 - abs((h / 60).truncatingRemainder(dividingBy: 2) - 1))
    let m = l - c / 2
    let (r1, g1, b1): (Double, Double, Double) =
      h < 60 ? (c, x, 0) : h < 120 ? (x, c, 0) : h < 180 ? (0, c, x)
      : h < 240 ? (0, x, c) : h < 300 ? (x, 0, c) : (c, 0, x)
    func snap(_ v: Double) -> Double { ((v + m) * 255).rounded() / 255 }
    self.init(r: snap(r1), g: snap(g1), b: snap(b1))
  }
}

private extension String {
  func leftPadded(to width: Int) -> String {
    count >= width ? self : String(repeating: "0", count: width - count) + self
  }
}

/// Every shade of the cursor. packages/client-runtime/src/tandemCursorPalette.ts is its TypeScript twin.
struct CursorPalette: Equatable {
  static let defaultHex = "#6366f1"

  let main: CursorRGB
  /// Upper bevel and orbiting arc.
  let hi: CursorRGB
  /// Glass refraction and the ripple on dark backdrops.
  let pale: CursorRGB
  /// Shadow side and the ripple on light backdrops.
  let deep: CursorRGB
  /// Outer contrast edge on white.
  let rimDark: CursorRGB
  /// Warm underside of the orb.
  let bounce: CursorRGB
  /// The live dot in the named pointer's tag.
  let dot: CursorRGB

  static let white = CursorRGB(r: 1, g: 1, b: 1)
  static let ink = CursorRGB(hex: "#0f172a")!
  static let night = CursorRGB(hex: "#1e1b4b")!
  static let yieldDark = CursorRGB(hex: "#94a3b8")!
  static let yieldLight = CursorRGB(hex: "#64748b")!

  /// Anything that is not `#rrggbb` falls back to indigo, so a bad setting never hides the cursor.
  init(hex: String) {
    let main = CursorRGB(hex: hex) ?? CursorRGB(hex: CursorPalette.defaultHex)!
    let (h, s, l) = main.hsl
    self.main = CursorRGB(hex: main.hex)!
    hi = CursorRGB(h: h, s: min(1, s * 1.04), l: min(0.80, l + 0.12))
    pale = CursorRGB(h: h, s: min(1, s * 0.92), l: min(0.91, l + 0.25))
    deep = CursorRGB(h: h, s: min(1, s * 1.06), l: max(0.24, l - 0.16))
    rimDark = CursorRGB(h: h, s: min(1, s * 0.95), l: max(0.15, l - 0.28))
    bounce = CursorRGB(h: h + 24, s: min(1, s * 1.02), l: min(0.66, l + 0.03))
    dot = s < 0.15 ? CursorRGB(hex: "#e2e8f0")! : CursorRGB(h: h - 50, s: min(1, max(0.65, s)), l: 0.72)
  }

  /// The click ripple's colour: pale on dark backdrops, deep on light ones.
  func ripple(light: Bool) -> CursorRGB { light ? deep : pale }
}

/// What Settings chose, as the server sends it in the helper's `cursor` op.
struct CursorPrefs: Equatable {
  var style: CursorStyleKind = .named
  var colorHex: String = CursorPalette.defaultHex

  /// Unknown styles and colours fall back to the defaults, field by field.
  init(style: String?, color: String?) {
    self.style = style.flatMap(CursorStyleKind.init(rawValue:)) ?? .named
    self.colorHex = color.flatMap { CursorRGB(hex: $0)?.hex } ?? CursorPalette.defaultHex
  }

  init() {}

  var palette: CursorPalette { CursorPalette(hex: colorHex) }
}
