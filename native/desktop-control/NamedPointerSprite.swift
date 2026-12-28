// NamedPointerSprite.swift: the default agent cursor, an arrow with a "Tandem" tag, a faint
// thermal aura and short-lived wisps of gas. The owner asked for the gas to stay a whisper: it
// peaks under 10% opacity and is gone within half a second and about 20 pt of the arrow.

import AppKit
import QuartzCore

final class NamedPointerSprite: CursorSprite {
  let style = CursorStyleKind.named
  let root: CALayer
  var trail: CALayer? { gas }

  private let aura = CALayer()
  private let pill = CALayer()
  private let dot = CAShapeLayer()
  private let arrow = CALayer()
  private let gas = CAEmitterLayer()
  private let wisp = CAEmitterCell()
  private var palette = CursorPalette(hex: CursorPalette.defaultHex)
  private var light = false
  private var idle = false
  private var gasOpacity: Float = 0.1
  private var lag = CGPoint.zero
  private var dotColor: CGColor?

  /// The arrow, tip on the click point (4, 4) of the 96 x 42 box.
  private static let arrowPath: CGPath = {
    let p = CGMutablePath()
    p.move(to: CGPoint(x: 4, y: 4))
    p.addLine(to: CGPoint(x: 22.2, y: 12.2))
    p.addQuadCurve(to: CGPoint(x: 22.1, y: 14.3), control: CGPoint(x: 24.4, y: 13.2))
    p.addLine(to: CGPoint(x: 15.2, y: 16.9))
    p.addQuadCurve(to: CGPoint(x: 13.4, y: 18.7), control: CGPoint(x: 13.9, y: 17.4))
    p.addLine(to: CGPoint(x: 10.7, y: 25.6))
    p.addQuadCurve(to: CGPoint(x: 8.6, y: 25.6), control: CGPoint(x: 9.7, y: 27.9))
    p.closeSubpath()
    return p
  }()

  /// The arrow's visual middle, which the aura and the gas centre on.
  private static let heart = CGPoint(x: 12.5, y: 14.5)

  init() {
    root = CALayer()
    root.bounds = CGRect(origin: .zero, size: style.size)
    root.anchorPoint = style.anchorPoint
    root.actions = ["position": NSNull(), "transform": NSNull(), "opacity": NSNull()]
    aura.bounds = CGRect(x: 0, y: 0, width: 36, height: 36)
    aura.position = Self.heart
    aura.actions = ["transform": NSNull()]
    pill.frame = CGRect(x: 20, y: 20, width: 66, height: 19)
    pill.actions = ["transform": NSNull()]
    dot.actions = ["fillColor": NSNull()]
    arrow.frame = root.bounds
    root.addSublayer(aura)
    root.addSublayer(pill)
    root.addSublayer(arrow)

    gas.emitterShape = .circle
    gas.emitterMode = .outline
    gas.emitterSize = CGSize(width: 17, height: 17)
    gas.birthRate = 0
    gas.actions = ["emitterPosition": NSNull(), "opacity": NSNull(), "birthRate": NSNull()]
    wisp.contents = Self.puff
    wisp.contentsScale = 2
    wisp.birthRate = 22
    wisp.lifetime = 0.33
    wisp.lifetimeRange = 0.11
    wisp.velocity = 17.5
    wisp.velocityRange = 7.5
    wisp.emissionRange = 2 * .pi
    wisp.yAcceleration = -24
    wisp.alphaSpeed = -3.2
    wisp.scale = 0.42
    wisp.scaleRange = 0.1
    wisp.scaleSpeed = 0.8
  }

  /// A soft round puff; tinted per particle by the cell colour.
  private static let puff: CGImage? = {
    let size = 32
    guard
      let ctx = CGContext(
        data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0,
        space: CGColorSpace(name: CGColorSpace.sRGB)!,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue),
      let gradient = CGGradient(
        colorsSpace: CGColorSpace(name: CGColorSpace.sRGB),
        colors: [CGColor(gray: 1, alpha: 1), CGColor(gray: 1, alpha: 0.45), CGColor(gray: 1, alpha: 0)] as CFArray,
        locations: [0, 0.55, 1])
    else { return nil }
    let c = CGPoint(x: 16, y: 16)
    ctx.drawRadialGradient(gradient, startCenter: c, startRadius: 0, endCenter: c, endRadius: 16, options: [])
    return ctx.makeImage()
  }()

  func apply(_ p: CursorPalette, light: Bool) {
    palette = p
    self.light = light
    [aura, pill, arrow].forEach { $0.sublayers?.forEach { $0.removeFromSuperlayer() } }

    // On dark backdrops the aura glows in the tag dot's hue; on light ones in the chosen colour.
    let glow = light ? p.hi : p.dot
    let haze = light ? p.main : p.pale
    aura.addSublayer(
      cursorRadial(
        aura.bounds,
        stops: [(0, glow.cg(light ? 0.075 : 0.09)), (0.55, haze.cg(light ? 0.04 : 0.05)), (1, haze.cg(0))]))

    let shadowAlpha: Float = light ? 0.34 : 0.48
    pill.shadowColor = CursorPalette.ink.cg()
    pill.shadowOpacity = shadowAlpha
    pill.shadowRadius = 2
    pill.shadowOffset = CGSize(width: 0, height: 2)
    pill.shadowPath = CGPath(
      roundedRect: pill.bounds, cornerWidth: 9.5, cornerHeight: 9.5, transform: nil)
    let body = CAGradientLayer()
    body.frame = pill.bounds
    body.colors = [p.deep.cg(), p.rimDark.cg()]
    body.startPoint = .zero
    body.endPoint = CGPoint(x: 1, y: 1)
    body.cornerRadius = 9.5
    body.masksToBounds = true
    pill.addSublayer(body)
    let gloss = CAGradientLayer()
    gloss.frame = CGRect(x: 0.6, y: 0.6, width: 64.8, height: 9)
    gloss.cornerRadius = 5
    gloss.masksToBounds = true
    gloss.colors = [CursorPalette.white.cg(0.4), CursorPalette.white.cg(0)]
    gloss.startPoint = CGPoint(x: 0.5, y: 0)
    gloss.endPoint = CGPoint(x: 0.5, y: 1)
    pill.addSublayer(gloss)
    pill.addSublayer(
      cursorShape(
        CGPath(roundedRect: pill.bounds, cornerWidth: 9.5, cornerHeight: 9.5, transform: nil),
        stroke: light ? p.rimDark.cg(0.45) : CursorPalette.white.cg(0.55), width: 1))
    dot.path = cursorCircle(CGPoint(x: 10, y: 9.5), 2.5)
    dotColor = nil
    pill.addSublayer(dot)
    let label = CATextLayer()
    let font = NSFont.systemFont(ofSize: 10.5, weight: .semibold)
    label.string = NSAttributedString(
      string: "Tandem",
      attributes: [.font: font, .foregroundColor: NSColor.white, .kern: -0.105])
    label.alignmentMode = .center
    // Baseline at 13.1 pt in the tag, centred on x = 38, as the design places it.
    label.frame = CGRect(x: 14, y: 13.1 - font.ascender, width: 48, height: ceil(font.ascender - font.descender))
    pill.addSublayer(label)

    arrow.shadowColor = CursorPalette.ink.cg()
    arrow.shadowOpacity = shadowAlpha
    arrow.shadowRadius = 2
    arrow.shadowOffset = CGSize(width: 0, height: 2)
    arrow.shadowPath = Self.arrowPath.copy(strokingWithWidth: 1.8, lineCap: .round, lineJoin: .round, miterLimit: 4)
    let bounds = Self.arrowPath.boundingBoxOfPath
    let fill = CAGradientLayer()
    fill.frame = bounds
    fill.colors = [p.hi.cg(), p.main.cg(), p.deep.cg()]
    fill.locations = [0, 0.52, 1]
    fill.startPoint = .zero
    fill.endPoint = CGPoint(x: 0.9, y: 1)
    var shift = CGAffineTransform(translationX: -bounds.minX, y: -bounds.minY)
    let mask = cursorShape(Self.arrowPath.copy(using: &shift)!, fill: CGColor(gray: 0, alpha: 1))
    mask.frame = fill.bounds
    fill.mask = mask
    arrow.addSublayer(fill)
    arrow.addSublayer(cursorShape(Self.arrowPath, stroke: CursorPalette.white.cg(), width: 1.8))
    let facet = CGMutablePath()
    facet.addLines(between: [CGPoint(x: 5.6, y: 5.6), CGPoint(x: 20.4, y: 12.4), CGPoint(x: 13.4, y: 15.2)])
    facet.closeSubpath()
    arrow.addSublayer(cursorShape(facet, fill: CursorPalette.white.cg(0.26)))

    wisp.color = haze.cg()
    gas.emitterCells = [wisp]
    gas.renderMode = light ? .unordered : .additive
    gasOpacity = light ? 0.075 : 0.09
  }

  func update(_ s: CursorSpriteState, dt: Double, hotspot: CGPoint) -> Bool {
    let scale = CGFloat((1 - s.press * 0.14) * (1 - s.yield * 0.22) * (0.55 + 0.45 * s.reveal))
    let bank = max(-7, min(7, s.velocity.dx / 140)) * (1 - s.press) * .pi / 180
    let turn = CGFloat(bank + s.tilt * s.reveal)
    var t = CATransform3DMakeTranslation(CGFloat(s.yield * 12), CGFloat(s.yield * 8), 0)
    t = CATransform3DRotate(t, turn, 0, 0, 1)
    t = CATransform3DScale(t, scale, scale, 1)
    root.transform = t
    root.position = hotspot
    root.opacity = Float(max(0, 1 - s.yield) * s.reveal)

    // The tag trails the arrow a little, and tucks in on a press.
    let wantX = max(-5, min(5, -s.velocity.dx / 260)) - s.press * 2.2
    let wantY = max(-4, min(4, -s.velocity.dy / 260)) - s.press * 1.8
    lag = CGPoint(
      x: cursorEase(lag.x, to: wantX, rate: 14, dt: dt), y: cursorEase(lag.y, to: wantY, rate: 14, dt: dt))
    pill.transform = CATransform3DMakeTranslation(lag.x, lag.y, 0)
    let pulse = CGFloat(1 + s.press * 0.19)
    aura.transform = CATransform3DMakeScale(pulse, pulse, 1)

    let color =
      s.yield > 0.2 ? CursorPalette.yieldDark.cg() : s.press > 0.3 ? CursorPalette.white.cg() : palette.dot.cg()
    if dotColor != color {
      dot.fillColor = color
      dotColor = color
    }

    // Gas leaves from around the arrow's middle wherever it is now; what was born stays behind.
    let heart = CGPoint(x: Self.heart.x - 4, y: Self.heart.y - 4).applying(
      CGAffineTransform(rotationAngle: turn).scaledBy(x: scale, y: scale))
    gas.emitterPosition = CGPoint(x: hotspot.x + heart.x, y: hotspot.y + heart.y)
    let flowing = idle && s.yield == 0
    gas.birthRate = flowing ? Float((22 + min(33, s.speed * 0.03)) / 22 * s.reveal) : 0
    // On the hand-back the gas still in the air is gone in about 150 ms.
    gas.opacity = gasOpacity * Float(max(0, 1 - s.yield * 1.9))

    let settling = hypot(lag.x - wantX, lag.y - wantY) > 0.05
    return settling
  }

  func setIdle(_ on: Bool) {
    idle = on
    if on {
      gas.beginTime = CACurrentMediaTime()
      dot.add(cursorLoop("opacity", from: NSNumber(value: 0.55), to: NSNumber(value: 1.0), half: 1.2), forKey: "idle")
      aura.add(cursorLoop("opacity", from: NSNumber(value: 0.82), to: NSNumber(value: 1.0), half: 0.1), forKey: "idle")
    } else {
      gas.birthRate = 0
      dot.removeAnimation(forKey: "idle")
      aura.removeAnimation(forKey: "idle")
    }
  }
}
