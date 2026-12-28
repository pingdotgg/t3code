// CursorSprites.swift: the agent cursor's looks as Core Animation layers. Each sprite's root layer
// has its anchor on the click point, so press, tilt and squash never move where it clicks.
// Idle effects run as Core Animation loops on the render server: no CPU while the cursor rests.

import AppKit
import QuartzCore

/// What the view knows each frame. Speeds are points per second, amounts 0...1.
struct CursorSpriteState {
  var velocity = CGVector.zero
  var press = 0.0
  /// Arrived and slow: the hybrid reads this as "over a target".
  var settled = false
  /// The hand-back exit, 0 = here, 1 = gone.
  var yield = 0.0
  /// Crossing the pill's Blossom orb: 0 inside it, 1 out on the screen.
  var reveal = 1.0
  /// The agent's `angle` step, in radians.
  var tilt = 0.0

  var speed: Double { hypot(velocity.dx, velocity.dy) }
}

protocol CursorSprite: AnyObject {
  var style: CursorStyleKind { get }
  var root: CALayer { get }
  /// Effects that stay where they were born (the named pointer's gas). The view keeps this layer
  /// in screen space, below `root`; nil when the style leaves nothing behind.
  var trail: CALayer? { get }
  func apply(_ palette: CursorPalette, light: Bool)
  /// Poses the sprite with its click point at `hotspot`. True while it still needs frames to settle.
  func update(_ state: CursorSpriteState, dt: Double, hotspot: CGPoint) -> Bool
  /// Starts or stops the idle loops (and gas); off while hidden and under Reduce Motion.
  func setIdle(_ on: Bool)
}

func makeCursorSprite(_ style: CursorStyleKind) -> CursorSprite {
  switch style {
  case .named: NamedPointerSprite()
  case .orb: OrbSprite()
  case .reticle: ReticleSprite()
  case .hybrid: OrbLensSprite()
  }
}

// MARK: - Layer helpers

extension CursorRGB {
  func cg(_ alpha: Double = 1) -> CGColor { CGColor(srgbRed: r, green: g, blue: b, alpha: alpha) }
}

func cursorCircle(_ center: CGPoint, _ radius: CGFloat) -> CGPath {
  CGPath(
    ellipseIn: CGRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2),
    transform: nil)
}

/// An ellipse of radii `rx`, `ry` at `center`, turned by `degrees` (positive is clockwise on screen).
func cursorEllipse(_ center: CGPoint, rx: CGFloat, ry: CGFloat, degrees: CGFloat) -> CGPath {
  var t = CGAffineTransform(translationX: center.x, y: center.y).rotated(by: degrees * .pi / 180)
  return CGPath(ellipseIn: CGRect(x: -rx, y: -ry, width: rx * 2, height: ry * 2), transform: &t)
}

func cursorShape(_ path: CGPath, fill: CGColor? = nil, stroke: CGColor? = nil, width: CGFloat = 0)
  -> CAShapeLayer
{
  let layer = CAShapeLayer()
  layer.path = path
  layer.fillColor = fill
  layer.strokeColor = stroke
  layer.lineWidth = width
  layer.lineCap = .round
  layer.lineJoin = .round
  return layer
}

/// A radial gradient over `frame`, as SVG's objectBoundingBox `cx`, `cy`, `r` describe it.
func cursorRadial(
  _ frame: CGRect, center: CGPoint = CGPoint(x: 0.5, y: 0.5), radius: CGFloat = 0.5,
  stops: [(CGFloat, CGColor)]
) -> CAGradientLayer {
  let layer = CAGradientLayer()
  layer.type = .radial
  layer.frame = frame
  layer.startPoint = center
  layer.endPoint = CGPoint(x: center.x + radius, y: center.y + radius)
  layer.colors = stops.map(\.1)
  layer.locations = stops.map { NSNumber(value: Double($0.0)) }
  return layer
}

/// A circle (or any path) stroked with a diagonal gradient, top-left to bottom-right of `frame`.
func cursorGradientStroke(_ path: CGPath, frame: CGRect, width: CGFloat, colors: [CGColor])
  -> CAGradientLayer
{
  let gradient = CAGradientLayer()
  gradient.frame = frame
  gradient.startPoint = .zero
  gradient.endPoint = CGPoint(x: 1, y: 1)
  gradient.colors = colors
  var shift = CGAffineTransform(translationX: -frame.minX, y: -frame.minY)
  let mask = cursorShape(
    path.copy(using: &shift) ?? path, stroke: CGColor(gray: 0, alpha: 1), width: width)
  mask.frame = gradient.bounds
  gradient.mask = mask
  return gradient
}

func cursorSetScale(_ layer: CALayer, _ scale: CGFloat) {
  layer.contentsScale = scale
  layer.mask.map { cursorSetScale($0, scale) }
  layer.sublayers?.forEach { cursorSetScale($0, scale) }
}

/// Changes a looping layer's speed without a jump in its phase.
func cursorRetime(_ layer: CALayer, speed: Float) {
  guard abs(layer.speed - speed) > 0.01 else { return }
  let local = layer.convertTime(CACurrentMediaTime(), from: nil)
  layer.beginTime = CACurrentMediaTime()
  layer.timeOffset = local
  layer.speed = speed
}

func cursorLoop(_ keyPath: String, from: Any, to: Any, half: Double, linear: Bool = false)
  -> CABasicAnimation
{
  let animation = CABasicAnimation(keyPath: keyPath)
  animation.fromValue = from
  animation.toValue = to
  animation.duration = half
  animation.autoreverses = !linear
  animation.repeatCount = .infinity
  animation.timingFunction = CAMediaTimingFunction(name: linear ? .linear : .easeInEaseOut)
  animation.isRemovedOnCompletion = false
  return animation
}

/// Approaches `target` at a frame-rate independent rate; `rate` is roughly 1 / time constant.
func cursorEase(_ value: Double, to target: Double, rate: Double, dt: Double) -> Double {
  value + (target - value) * min(1, dt * rate)
}

/// cubic-bezier(0.4, 0, 1, 1), the design's decisive exit, near enough for a 260 ms fade.
func cursorExitCurve(_ t: Double) -> Double {
  let u = max(0, min(1, t))
  return u * u * (1.6 - 0.6 * u)
}

private func boxed(_ value: Double) -> NSNumber { NSNumber(value: value) }

/// Shared by the orb and the lens: the halo that breathes while idle.
private func breathe(_ halo: CALayer, on: Bool) {
  if on {
    let group = CAAnimationGroup()
    group.animations = [
      cursorLoop("transform.scale", from: boxed(0.94), to: boxed(1.07), half: 1.6),
      cursorLoop("opacity", from: boxed(0.82), to: boxed(1.0), half: 1.6),
    ]
    group.duration = 3.2
    group.repeatCount = .infinity
    group.isRemovedOnCompletion = false
    halo.add(group, forKey: "idle")
  } else {
    halo.removeAnimation(forKey: "idle")
  }
}

private func spin(_ layer: CALayer, on: Bool, secondsPerTurn: Double) {
  if on {
    layer.add(
      cursorLoop("transform.rotation.z", from: boxed(0), to: boxed(2 * .pi), half: secondsPerTurn, linear: true),
      forKey: "idle")
  } else {
    layer.removeAnimation(forKey: "idle")
  }
}

/// Squash-and-stretch along the travel direction, about the layer's anchor.
private func squash(_ angle: Double, _ along: Double, _ across: Double) -> CATransform3D {
  let a = CGFloat(angle)
  var t = CATransform3DMakeRotation(a, 0, 0, 1)
  t = CATransform3DScale(t, CGFloat(along), CGFloat(across), 1)
  return CATransform3DRotate(t, -a, 0, 0, 1)
}

private let center40 = CGPoint(x: 20, y: 20)

/// The dark guard ring of the dark-mode reticle. The design's 0.5 vanished over white pages, which
/// dark-mode users still open; on dark backdrops the guard is invisible at any strength.
private let guardOnDark = 0.72

private func box40() -> CALayer {
  let layer = CALayer()
  layer.bounds = CGRect(x: 0, y: 0, width: 40, height: 40)
  layer.position = center40
  return layer
}

private func makeRoot(_ style: CursorStyleKind) -> CALayer {
  let root = CALayer()
  root.bounds = CGRect(origin: .zero, size: style.size)
  root.anchorPoint = style.anchorPoint
  root.actions = ["position": NSNull(), "transform": NSNull(), "opacity": NSNull()]
  return root
}

/// The four cardinal ticks of a reticle ring, from radius `inner` to `outer`.
private func ticks(inner: CGFloat, outer: CGFloat) -> CGPath {
  let path = CGMutablePath()
  for (dx, dy) in [(0.0, -1.0), (0.0, 1.0), (-1.0, 0.0), (1.0, 0.0)] {
    path.move(to: CGPoint(x: 20 + dx * inner, y: 20 + dy * inner))
    path.addLine(to: CGPoint(x: 20 + dx * outer, y: 20 + dy * outer))
  }
  return path
}

/// The orbiting arc: from straight up, clockwise by `degrees`, on a ring of `radius`.
private func arcPath(radius: CGFloat, degrees: CGFloat) -> CGPath {
  let path = CGMutablePath()
  path.addArc(
    center: center40, radius: radius, startAngle: -.pi / 2,
    endAngle: -.pi / 2 + degrees * .pi / 180, clockwise: false)
  return path
}

private func arcEnd(radius: CGFloat, degrees: CGFloat) -> CGPoint {
  let a = -.pi / 2 + degrees * .pi / 180
  return CGPoint(x: 20 + radius * cos(a), y: 20 + radius * sin(a))
}

// MARK: - Glass Orb

final class OrbSprite: CursorSprite {
  let style = CursorStyleKind.orb
  let root = makeRoot(.orb)
  var trail: CALayer? { nil }

  private let halo = CALayer()
  private let body = box40()
  private var core = CAShapeLayer()

  init() {
    root.addSublayer(halo)
    root.addSublayer(body)
  }

  func apply(_ p: CursorPalette, light: Bool) {
    halo.sublayers?.forEach { $0.removeFromSuperlayer() }
    body.sublayers?.forEach { $0.removeFromSuperlayer() }
    halo.frame = CGRect(x: 1, y: 1, width: 38, height: 38)
    halo.addSublayer(
      cursorRadial(
        halo.bounds,
        stops: [(0, p.hi.cg(light ? 0.34 : 0.44)), (0.6, p.main.cg(light ? 0.12 : 0.16)), (1, p.main.cg(0))]))

    body.shadowColor = CursorPalette.ink.cg()
    body.shadowOpacity = light ? 0.34 : 0.5
    body.shadowRadius = 2.2
    body.shadowOffset = CGSize(width: 0, height: 2)
    body.shadowPath = cursorCircle(center40, 11.3)

    let sphereFrame = CGRect(x: 9, y: 9, width: 22, height: 22)
    let sphere = cursorRadial(
      sphereFrame, center: CGPoint(x: 0.34, y: 0.28), radius: 0.78,
      stops: [
        (0, CursorPalette.white.cg()), (0.26, p.pale.cg()), (0.58, p.main.cg()), (0.86, p.deep.cg()),
        (1, p.bounce.cg()),
      ])
    sphere.cornerRadius = 11
    sphere.masksToBounds = true
    body.addSublayer(sphere)
    body.addSublayer(
      cursorShape(
        cursorCircle(center40, 11.3),
        stroke: (light ? p.rimDark : CursorPalette.night).cg(light ? 0.52 : 0.45), width: 1.2))
    body.addSublayer(
      cursorGradientStroke(
        cursorCircle(center40, 10.2), frame: CGRect(x: 9.25, y: 9.25, width: 21.5, height: 21.5),
        width: 1.1, colors: [CursorPalette.white.cg(0.95), p.pale.cg(0.35), p.hi.cg(0.8)]))
    body.addSublayer(
      cursorShape(
        cursorEllipse(CGPoint(x: 16.4, y: 15.7), rx: 4.2, ry: 2.3, degrees: -32),
        fill: CursorPalette.white.cg(0.76)))
    body.addSublayer(
      cursorShape(
        cursorEllipse(CGPoint(x: 24.2, y: 25), rx: 3.2, ry: 1.5, degrees: -32), fill: p.pale.cg(0.48)))
    core = cursorShape(
      cursorCircle(.zero, 2.3), fill: CursorPalette.white.cg(),
      stroke: (light ? p.rimDark : p.main).cg(light ? 0.55 : 0.28), width: 0.75)
    core.position = center40
    core.actions = ["transform": NSNull()]
    body.addSublayer(core)
    body.actions = ["transform": NSNull()]
  }

  func update(_ s: CursorSpriteState, dt: Double, hotspot: CGPoint) -> Bool {
    let scale = (1 - s.press * 0.16) * (1 - s.yield * 0.38) * (0.55 + 0.45 * s.reveal)
    let stretch = min(0.36, s.speed / 2300) * (1 - s.press * 0.8)
    let angle = atan2(s.velocity.dy, s.velocity.dx)
    body.transform = squash(angle, scale * (1 + stretch), scale * (1 - stretch * 0.65))
    let coreScale = CGFloat(1 + s.press * 0.48)
    core.transform = CATransform3DMakeScale(coreScale, coreScale, 1)
    // The hand-back drifts it 14 pt; it fades as it goes, so the drift never misplaces a click.
    var t = CATransform3DMakeTranslation(CGFloat(s.yield * 14 * 0.7), CGFloat(s.yield * 14 * 0.7), 0)
    t = CATransform3DRotate(t, CGFloat(s.tilt * s.reveal), 0, 0, 1)
    root.transform = t
    root.position = hotspot
    root.opacity = Float(max(0, 1 - s.yield) * s.reveal)
    return false
  }

  func setIdle(_ on: Bool) { breathe(halo, on: on) }
}

// MARK: - Precision Reticle

final class ReticleSprite: CursorSprite {
  let style = CursorStyleKind.reticle
  let root = makeRoot(.reticle)
  var trail: CALayer? { nil }

  private let ring = box40()
  private let tickLayer = CAShapeLayer()
  private let arc = box40()
  private let jewel = box40()

  init() {
    root.addSublayer(ring)
    root.addSublayer(jewel)
    ring.actions = ["transform": NSNull()]
    jewel.actions = ["transform": NSNull()]
  }

  func apply(_ p: CursorPalette, light: Bool) {
    [ring, arc, jewel].forEach { $0.sublayers?.forEach { $0.removeFromSuperlayer() } }
    let base = light ? p.rimDark : CursorPalette.white
    ring.shadowColor = CursorPalette.ink.cg()
    ring.shadowOpacity = light ? 0.22 : 0.45
    ring.shadowRadius = 1.6
    ring.shadowOffset = CGSize(width: 0, height: 1.2)
    ring.addSublayer(
      cursorShape(
        cursorCircle(center40, 13.5), fill: p.main.cg(0.06),
        stroke: (light ? CursorPalette.white : CursorPalette.ink).cg(light ? 0.82 : guardOnDark), width: 3.2))
    ring.addSublayer(cursorShape(cursorCircle(center40, 13.5), stroke: base.cg(0.92), width: 1.35))
    tickLayer.path = ticks(inner: 13.5, outer: 16.5)
    tickLayer.strokeColor = base.cg()
    tickLayer.lineWidth = 1.3
    tickLayer.lineCap = .round
    tickLayer.frame = ring.bounds
    ring.addSublayer(tickLayer)
    let tip = light ? p.deep : CursorPalette.white
    arc.addSublayer(
      cursorGradientStroke(
        arcPath(radius: 13.5, degrees: 76), frame: CGRect(x: 0, y: 0, width: 40, height: 40), width: 2.7,
        colors: [p.main.cg(0.1), p.hi.cg(), tip.cg()]))
    arc.addSublayer(cursorShape(cursorCircle(arcEnd(radius: 13.5, degrees: 76), 1.5), fill: tip.cg()))
    ring.addSublayer(arc)
    jewel.addSublayer(
      cursorShape(cursorCircle(center40, 3.2), fill: (light ? CursorPalette.white : p.rimDark).cg(light ? 0.75 : 0.95)))
    jewel.addSublayer(cursorShape(cursorCircle(center40, 2.2), fill: (light ? p.deep : CursorPalette.white).cg()))
  }

  func update(_ s: CursorSpriteState, dt: Double, hotspot: CGPoint) -> Bool {
    let ringScale = CGFloat(
      (1 + min(0.12, s.speed / 2600) - s.press * 0.28 + s.yield * 0.45) * (0.55 + 0.45 * s.reveal))
    ring.transform = CATransform3DMakeScale(ringScale, ringScale, 1)
    let jewelScale = CGFloat(max(0, 1 + s.press * 0.35 - min(1, s.yield * 3)))
    jewel.transform = CATransform3DMakeScale(jewelScale, jewelScale, 1)
    cursorRetime(arc, speed: Float((112 + min(270, s.speed * 0.22)) / 112))
    root.transform = CATransform3DMakeRotation(CGFloat(s.tilt * s.reveal), 0, 0, 1)
    root.position = hotspot
    root.opacity = Float(max(0, 1 - s.yield) * s.reveal)
    return false
  }

  func setIdle(_ on: Bool) {
    spin(arc, on: on, secondsPerTurn: 3.2)
    if on {
      tickLayer.add(cursorLoop("opacity", from: boxed(0.62), to: boxed(0.95), half: 1.6), forKey: "idle")
    } else {
      tickLayer.removeAnimation(forKey: "idle")
    }
  }
}

// MARK: - Orb Lens (glides as an orb, clears into a reticle over a target and on press)

final class OrbLensSprite: CursorSprite {
  let style = CursorStyleKind.hybrid
  let root = makeRoot(.hybrid)
  var trail: CALayer? { nil }

  private let halo = CALayer()
  private let orb = box40()
  private var fill = CALayer()
  private var spec = CALayer()
  private let reticle = box40()
  private let arc = box40()
  private var core = CAShapeLayer()
  private var focus = 0.0

  init() {
    root.addSublayer(halo)
    root.addSublayer(orb)
    root.addSublayer(reticle)
    [orb, reticle].forEach { $0.actions = ["transform": NSNull(), "opacity": NSNull()] }
  }

  func apply(_ p: CursorPalette, light: Bool) {
    [halo, orb, reticle, arc].forEach { $0.sublayers?.forEach { $0.removeFromSuperlayer() } }
    core.removeFromSuperlayer()
    halo.frame = CGRect(x: 1.5, y: 1.5, width: 37, height: 37)
    halo.addSublayer(
      cursorRadial(
        halo.bounds,
        stops: [(0, p.hi.cg(light ? 0.3 : 0.42)), (0.68, p.main.cg(0.1)), (1, p.main.cg(0))]))

    orb.shadowColor = CursorPalette.ink.cg()
    orb.shadowOpacity = light ? 0.3 : 0.46
    orb.shadowRadius = 2
    orb.shadowOffset = CGSize(width: 0, height: 1.8)
    orb.shadowPath = cursorCircle(center40, 10.2)
    let sphere = cursorRadial(
      CGRect(x: 10, y: 10, width: 20, height: 20), center: CGPoint(x: 0.34, y: 0.28), radius: 0.78,
      stops: [
        (0, CursorPalette.white.cg()), (0.28, p.pale.cg()), (0.62, p.main.cg()), (0.92, p.deep.cg()),
        (1, p.bounce.cg()),
      ])
    sphere.cornerRadius = 10
    sphere.masksToBounds = true
    sphere.actions = ["opacity": NSNull()]
    fill = sphere
    orb.addSublayer(sphere)
    orb.addSublayer(
      cursorShape(
        cursorCircle(center40, 10.2),
        stroke: (light ? p.rimDark : CursorPalette.white).cg(light ? 0.48 : 0.72), width: 1.15))
    let specular = cursorShape(
      cursorEllipse(CGPoint(x: 16.7, y: 16.1), rx: 3.7, ry: 2, degrees: -32), fill: CursorPalette.white.cg())
    specular.actions = ["opacity": NSNull()]
    spec = specular
    orb.addSublayer(specular)

    let base = light ? p.rimDark : CursorPalette.white
    reticle.addSublayer(
      cursorShape(
        cursorCircle(center40, 13.5),
        stroke: (light ? CursorPalette.white : CursorPalette.ink).cg(light ? 0.78 : guardOnDark), width: 2.8))
    reticle.addSublayer(cursorShape(cursorCircle(center40, 13.5), stroke: base.cg(0.92), width: 1.3))
    reticle.addSublayer(cursorShape(ticks(inner: 13.6, outer: 16.2), stroke: base.cg(), width: 1.25))
    arc.addSublayer(
      cursorGradientStroke(
        arcPath(radius: 13.5, degrees: 72), frame: CGRect(x: 0, y: 0, width: 40, height: 40), width: 2.4,
        colors: [p.hi.cg(0.15), p.hi.cg(), (light ? p.deep : CursorPalette.white).cg()]))
    reticle.addSublayer(arc)

    core = cursorShape(
      cursorCircle(.zero, 2.2), fill: CursorPalette.white.cg(), stroke: (light ? p.rimDark : p.deep).cg(),
      width: 0.9)
    core.position = center40
    core.actions = ["transform": NSNull()]
    root.addSublayer(core)
  }

  func update(_ s: CursorSpriteState, dt: Double, hotspot: CGPoint) -> Bool {
    let want = s.press > 0.5 ? 1.0 : (s.settled && s.speed < 340 ? 0.78 : 0)
    focus = cursorEase(focus, to: want, rate: s.press > 0.5 ? 22 : 10, dt: dt)
    let reveal = 0.55 + 0.45 * s.reveal
    let stretch = min(0.34, s.speed / 2400) * (1 - focus * 0.9)
    let orbScale = (1 - s.press * 0.14 - s.yield * 0.48) * reveal
    orb.transform = squash(
      atan2(s.velocity.dy, s.velocity.dx), orbScale * (1 + stretch), orbScale * (1 - stretch * 0.65))
    fill.opacity = Float(1 - focus * 0.84)
    spec.opacity = Float(0.76 - focus * 0.58)
    reticle.opacity = Float(0.24 + focus * 0.76)
    let ringScale = CGFloat((1.12 - focus * 0.12 - s.press * 0.22 + s.yield * 0.35) * reveal)
    reticle.transform = CATransform3DMakeScale(ringScale, ringScale, 1)
    let coreScale = CGFloat((1.9 + focus * 0.5 + s.press * 0.7) / 2.2 * (1 - s.yield * 0.48))
    core.transform = CATransform3DMakeScale(coreScale, coreScale, 1)
    cursorRetime(arc, speed: Float((95 + focus * 75 + min(200, s.speed * 0.18)) / 95))
    root.transform = CATransform3DMakeRotation(CGFloat(s.tilt * s.reveal), 0, 0, 1)
    root.position = hotspot
    root.opacity = Float(max(0, 1 - s.yield) * s.reveal)
    return abs(focus - want) > 0.01
  }

  func setIdle(_ on: Bool) {
    breathe(halo, on: on)
    spin(arc, on: on, secondsPerTurn: 360 / 95)
  }
}
