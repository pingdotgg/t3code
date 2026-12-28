import AppKit
import QuartzCore

// The cursor's click point and colours. Palette values come from derivePalette in the Antigravity
// prototype, the same vectors packages/client-runtime/src/tandemCursorPalette.test.ts pins.

func cursorStyleTests() -> Int {
  var failed = 0
  func check(_ ok: Bool, _ name: String, _ detail: @autoclosure () -> String = "") {
    if ok {
      print("ok - \(name)")
    } else {
      failed += 1
      print("FAIL - \(name) \(detail())")
    }
  }

  let hotspots: [CursorStyleKind: (CGPoint, CGSize)] = [
    .named: (CGPoint(x: 4, y: 4), CGSize(width: 96, height: 42)),
    .orb: (CGPoint(x: 20, y: 20), CGSize(width: 40, height: 40)),
    .reticle: (CGPoint(x: 20, y: 20), CGSize(width: 40, height: 40)),
    .hybrid: (CGPoint(x: 20, y: 20), CGSize(width: 40, height: 40)),
  ]
  for style in CursorStyleKind.allCases {
    let (hot, size) = hotspots[style]!
    check(style.hotspot == hot && style.size == size, "\(style) hotspot and size")
    // The anchor point, read back in the layer box, lands on the hotspot exactly.
    let anchor = style.anchorPoint
    check(
      anchor.x * size.width == hot.x && anchor.y * size.height == hot.y,
      "\(style) anchor point is the hotspot", "\(anchor)")
    // Placing at a fractional screen point puts the hotspot on it, on any display origin.
    for target in [CGPoint(x: 0, y: 0), CGPoint(x: 1234.5, y: 77.25), CGPoint(x: -1720, y: 313)] {
      let frame = style.frame(placingHotspotAt: target)
      let landed = CGPoint(
        x: frame.minX + anchor.x * frame.width, y: frame.minY + anchor.y * frame.height)
      check(landed == target, "\(style) clicks at \(target)", "landed \(landed)")
    }
  }

  // Through the real sprite layers: pressed, moving fast and tilted, the click point stays put.
  var posed = CursorSpriteState()
  posed.press = 1
  posed.velocity = CGVector(dx: 900, dy: -300)
  posed.tilt = 0.4
  posed.settled = true
  for style in CursorStyleKind.allCases {
    for state in [CursorSpriteState(), posed] {
      let parent = CALayer()
      parent.frame = CGRect(x: 0, y: 0, width: 800, height: 600)
      let sprite = makeCursorSprite(style)
      sprite.apply(CursorPalette(hex: "#6366f1"), light: false)
      parent.addSublayer(sprite.root)
      let target = CGPoint(x: 321.5, y: 207.25)
      for _ in 0..<5 { _ = sprite.update(state, dt: 1.0 / 60, hotspot: target) }
      let landed = sprite.root.convert(style.hotspot, to: parent)
      check(
        abs(landed.x - target.x) < 1e-6 && abs(landed.y - target.y) < 1e-6,
        "\(style) layer clicks on target \(state.press > 0 ? "pressed, moving, tilted" : "at rest")",
        "landed \(landed)")
    }
  }

  let vectors: [[String]] = [
    ["#6366f1", "#999bf8", "#d6d7fa", "#1217f1", "#1418b1", "#965ef2", "#7ce2f3"],
    ["#0ea5e9", "#3dbdf7", "#84d0f3", "#0570a0", "#084560", "#1354f3", "#78f7b5"],
    ["#10b981", "#17efa8", "#5eeabc", "#077450", "#084531", "#0fbcc9", "#8ff47c"],
    ["#f43f5e", "#fa768d", "#f8bac5", "#db062b", "#980d24", "#f7734c", "#f778f7"],
    ["#f59e0b", "#fbb642", "#f5cd8a", "#ac6d02", "#6a4507", "#f1f817", "#f97691"],
    ["#64748b", "#8493a8", "#acb5c2", "#414c5c", "#292f38", "#6a6a94", "#89e6cf"],
    ["#808080", "#9f9f9f", "#c0c0c0", "#575757", "#393939", "#888888", "#e2e8f0"],
  ]
  for v in vectors {
    let p = CursorPalette(hex: v[0])
    let got = [p.main, p.hi, p.pale, p.deep, p.rimDark, p.bounce, p.dot].map(\.hex)
    check(got == v, "palette from \(v[0])", "got \(got)")
  }

  check(CursorPalette(hex: "#6366F1") == CursorPalette(hex: "#6366f1"), "upper-case colour reads")
  check(CursorPalette(hex: "indigo").main.hex == "#6366f1", "a bad colour falls back to indigo")
  check(CursorPrefs(style: nil, color: nil) == CursorPrefs(), "missing prefs are named + indigo")
  check(CursorPrefs().style == .named, "the default style is the named pointer")
  let odd = CursorPrefs(style: "dart", color: "#10B981")
  check(odd.style == .named && odd.colorHex == "#10b981", "an unknown style keeps the colour")
  return failed
}
