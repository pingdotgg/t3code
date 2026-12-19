// CursorEngine.swift: full-display static overlay panels, 1000 Hz fixed-step SkydiveCursorMotion
// physics (arrow<->orb morphing, inertial squash/stretch, boolean-unioned liquid metaball trails,
// pinned screen-space click ripples), and live Blossom emergence/docking flight.

import AppKit
import QuartzCore

// MARK: - Procedural Skydive dart <-> orb geometry + boolean-unioned liquid trail

private func clamp01(_ x: Double) -> Double { max(0, min(1, x)) }
private func smooth(_ x: Double) -> Double {
  let t = clamp01(x)
  return t * t * (3 - 2 * t)
}

/// Builds Skydive's 3-arc concave-notched dart path (or pure 5.29 pt radius orb at morph == 1),
/// centered at tip arc center (0, 0) in top-left flipped coordinates.
private func buildDartPath(morph: Double, tucked: Double) -> CGMutablePath {
  let m = smooth(morph)
  let t = clamp01(tucked)
  let r = CGFloat(3.45 + 1.84 * m)  // 3.45 pt dart tip -> 5.29 pt pure orb (10.58 pt dia)

  if m >= 0.995 {
    let path = CGMutablePath()
    path.addEllipse(in: CGRect(x: -r, y: -r, width: r * 2, height: r * 2))
    return path
  }

  // Wing lobes pull inward toward (3.712, 3.9875) as `tucked` rises, and collapse to (0, 0) as `morph -> 1`.
  let wingLerp = 1.0 - m
  let tuckedX = 3.712
  let tuckedY = 3.9875
  let rightX = (9.65 * (1 - t) + tuckedX * t) * wingLerp
  let rightY = (3.35 * (1 - t) + tuckedY * t) * wingLerp
  let bottomX = (3.15 * (1 - t) + tuckedX * t) * wingLerp
  let bottomY = (10.40 * (1 - t) + tuckedY * t) * wingLerp

  let tip = CGPoint(x: 0, y: 0)
  let right = CGPoint(x: rightX, y: rightY)
  let bottom = CGPoint(x: bottomX, y: bottomY)

  // Outer tangents connecting the 3 rounded corners + concave back notch.
  let tipR = r * CGFloat(0.45 + 0.55 * m)
  let lobeR = r * CGFloat(0.42 + 0.58 * m)

  let angTR = atan2(right.y - tip.y, right.x - tip.x)
  let angTB = atan2(bottom.y - tip.y, bottom.x - tip.x)
  let angRB = atan2(bottom.y - right.y, bottom.x - right.x)

  let nTR = CGPoint(x: sin(angTR), y: -cos(angTR))   // outward normal of top-right edge
  let nTB = CGPoint(x: -sin(angTB), y: cos(angTB))   // outward normal of left-bottom edge

  // Back notch control point pulled slightly inward along the bisector.
  let midRB = CGPoint(x: (right.x + bottom.x) * 0.5, y: (right.y + bottom.y) * 0.5)
  let notchDepth = CGFloat(0.49 * (1 - t) * (1 - m)) * 6.2
  let bisector = CGPoint(x: cos((angTR + angTB) * 0.5), y: sin((angTR + angTB) * 0.5))
  let notchCtrl = CGPoint(x: midRB.x - bisector.x * notchDepth, y: midRB.y - bisector.y * notchDepth)

  let path = CGMutablePath()
  // Start at top-right tangent off the tip arc
  let tipStartAngle = atan2(nTB.y, nTB.x)
  let tipEndAngle = atan2(nTR.y, nTR.x)
  path.addArc(center: tip, radius: tipR, startAngle: tipStartAngle, endAngle: tipEndAngle, clockwise: false)

  // Right lobe arc
  let rightStartAngle = tipEndAngle
  let rightEndAngle = angRB + .pi * 0.42
  path.addArc(center: right, radius: lobeR, startAngle: rightStartAngle, endAngle: rightEndAngle, clockwise: false)

  // Concave notched back from right lobe to bottom lobe
  let bottomStartAngle = angRB - .pi * 0.42 + .pi
  let bottomEntry = CGPoint(
    x: bottom.x + cos(bottomStartAngle) * lobeR,
    y: bottom.y + sin(bottomStartAngle) * lobeR)
  path.addQuadCurve(to: bottomEntry, control: notchCtrl)

  // Bottom lobe arc back to tip
  let bottomEndAngle = tipStartAngle
  path.addArc(center: bottom, radius: lobeR, startAngle: bottomStartAngle, endAngle: bottomEndAngle, clockwise: false)
  path.closeSubpath()
  return path
}

/// Builds a tapered capsule/blob path behind the cursor from trail nodes, then unions with the head
/// using `CGPath.normalized(using: .winding)` for a single seamless liquid silhouette.
private func unionWithLiquidTrail(
  headPath: CGPath, headCenter: CGPoint, trail: [(point: CGPoint, radius: CGFloat)]
) -> CGPath {
  guard !trail.isEmpty else { return headPath }
  let combined = CGMutablePath()
  combined.addPath(headPath)

  var prevCenter = headCenter
  var prevRadius: CGFloat = 5.0
  for node in trail {
    let dx = node.point.x - prevCenter.x
    let dy = node.point.y - prevCenter.y
    let dist = hypot(dx, dy)
    let r = max(0.8, node.radius)
    combined.addEllipse(in: CGRect(x: node.point.x - r, y: node.point.y - r, width: r * 2, height: r * 2))
    if dist > 0.5 {
      let nx = -dy / dist
      let ny = dx / dist
      let quad = CGMutablePath()
      quad.move(to: CGPoint(x: prevCenter.x + nx * prevRadius, y: prevCenter.y + ny * prevRadius))
      quad.addLine(to: CGPoint(x: node.point.x + nx * r, y: node.point.y + ny * r))
      quad.addLine(to: CGPoint(x: node.point.x - nx * r, y: node.point.y - ny * r))
      quad.addLine(to: CGPoint(x: prevCenter.x - nx * prevRadius, y: prevCenter.y - ny * prevRadius))
      quad.closeSubpath()
      combined.addPath(quad)
    }
    prevCenter = node.point
    prevRadius = r
  }
  return combined.normalized(using: .winding)
}

// MARK: - 1000 Hz Fixed-Step Physics Engine (SkydiveCursorMotion)

struct CursorRipple {
  let id: Int
  let center: CGPoint
  let born: TimeInterval
  let duration: TimeInterval = 0.40
}

struct CursorFrame {
  let position: CGPoint
  let morph: Double
  let tucked: Double
  let scale: Double
  let stretch: Double
  let stretchAxis: Double
  let opacity: Double
  let reveal: Double
  let modelAngle: Double
  let trail: [(point: CGPoint, radius: CGFloat)]
  let ripples: [CursorRipple]
  let isAnimating: Bool
  let arrivedAtDock: Bool
}

enum CursorCrossing {
  case none
  case departure(dock: CGPoint)
  case arrival(dock: CGPoint)
}

final class SkydiveCursorMotion {
  enum SegmentCurve {
    case stationary
    case flight(duration: Double, fades: Bool)
    case approach(duration: Double)
    case tracking(omega: Double, initialVelocity: CGPoint)
    case slow(duration: Double)
  }

  private struct HistorySample {
    let time: TimeInterval
    let point: CGPoint
  }

  private var simulatedTime: TimeInterval = 0
  private var segmentStartTime: TimeInterval = 0
  private var segmentStart: CGPoint = .zero
  private var segmentTarget: CGPoint = .zero
  private var curve: SegmentCurve = .stationary

  // Current integrated state
  private(set) var position: CGPoint = .zero
  private var velocity: CGPoint = .zero
  private var lastTargetTime: TimeInterval = 0

  // Coupled asymmetric springs (`tail` and `shape` for arrow <-> orb morph)
  private var tail: Double = 0
  private var tailVelocity: Double = 0
  private var shape: Double = 0
  private var shapeVelocity: Double = 0
  private var roundUntil: TimeInterval = 0
  private var arrowRecovery: Double = 1

  // 2D inertial squash/stretch spring
  private var centerOffset: CGPoint = .zero
  private var centerVelocity: CGPoint = .zero
  private var stretchAxis: Double = 0

  // Press, TapBurst, drag smear
  private var pressed = false
  private var pressAmount: Double = 0
  private var pressStart: TimeInterval = 0
  private var pressFrom: Double = 0
  private var lastTapTime: TimeInterval = 0
  private var dragging = false
  private var smear: Double = 0

  // Ripples & trail history
  private var ripples: [CursorRipple] = []
  private var nextRippleID = 1
  private var history: [HistorySample] = []

  // Crossing (Blossom departure / arrival)
  private(set) var crossing: CursorCrossing = .none
  var reveal: Double = 1.0
  var modelAngle: Double = 0.0
  var reducedMotion = false
  var displayWidth: Double = 1728

  func reset(at p: CGPoint, now: TimeInterval) {
    simulatedTime = now
    segmentStartTime = now
    segmentStart = p
    segmentTarget = p
    position = p
    velocity = .zero
    curve = .stationary
    tail = 0
    tailVelocity = 0
    shape = 0
    shapeVelocity = 0
    roundUntil = 0
    arrowRecovery = 1
    centerOffset = .zero
    centerVelocity = .zero
    history = [HistorySample(time: now, point: p)]
  }

  /// Launches out of the pill's Blossom orb to `target` with EdgeTiming dilation.
  func depart(from dock: CGPoint, to target: CGPoint, duration: Double?, now: TimeInterval) {
    reset(at: dock, now: now)
    crossing = .departure(dock: dock)
    reveal = 0
    if reducedMotion {
      position = target
      segmentTarget = target
      reveal = 1
      crossing = .none
      return
    }
    segmentStartTime = now
    segmentStart = dock
    segmentTarget = target
    let dist = hypot(target.x - dock.x, target.y - dock.y)
    let dur = duration ?? max(0.20, min(0.275, 0.13 + dist / 4800.0))
    curve = .flight(duration: dur, fades: false)
    shape = 1.0
    tail = 1.0
    arrowRecovery = 0
    lastTargetTime = now
  }

  /// Flies back into the pill's Blossom orb (continuously tracking a moving dock).
  func dock(to dockPoint: CGPoint, now: TimeInterval) {
    if reducedMotion {
      position = dockPoint
      segmentTarget = dockPoint
      reveal = 0
      crossing = .arrival(dock: dockPoint)
      curve = .stationary
      return
    }
    crossing = .arrival(dock: dockPoint)
    segmentStartTime = now
    segmentStart = position
    segmentTarget = dockPoint
    let dist = hypot(dockPoint.x - position.x, dockPoint.y - position.y)
    let dur = max(0.24, min(0.355, 0.16 + dist / 4200.0))
    curve = .flight(duration: dur, fades: false)
    lastTargetTime = now
  }

  func updateArrivalDock(_ dockPoint: CGPoint) {
    if case .arrival = crossing {
      crossing = .arrival(dock: dockPoint)
      segmentTarget = dockPoint
    }
  }

  func pushTarget(_ target: CGPoint, dragging isDragging: Bool, explicitDuration: Double?, now: TimeInterval) {
    dragging = isDragging
    let dt = max(0.001, now - lastTargetTime)
    lastTargetTime = now

    if reducedMotion {
      position = target
      segmentTarget = target
      curve = .stationary
      reveal = 1
      crossing = .none
      return
    }

    if case .arrival = crossing { crossing = .none; reveal = 1 }

    let dist = hypot(target.x - position.x, target.y - position.y)
    if dist < 0.25 { return }

    // Update target smoothly while keeping departure crossing intact if just launched.
    if case .departure = crossing {
      segmentTarget = target
      return
    }

    segmentStartTime = now
    segmentStart = position
    segmentTarget = target

    if let explicitDuration, explicitDuration > 0.02 {
      curve = .slow(duration: explicitDuration)
    } else if !isDragging && dist >= 0.1 * displayWidth
      && (dt > 0.15 || (dt > 0.08 && dist / dt > 3.0 * displayWidth) || dist / dt > 6.2 * displayWidth)
    {
      let dur = dt < 0.05 ? min(dt, 0.016) : (1.0 / 15.0)
      curve = .flight(duration: dur, fades: true)
    } else if !isDragging && dt > 0.08 {
      curve = .approach(duration: 0.16)
    } else {
      var omega = 33.0 + 160.0 * smooth((dist - 6.0) / 25.0)
      if dt < 0.022 && dist / dt > 100.0 { omega += 280.0 }
      curve = .tracking(omega: omega, initialVelocity: velocity)
    }
  }

  func setClick(down: Bool, at point: CGPoint, now: TimeInterval) {
    if down {
      // TapBurst: rapid multi-clicks within 150 ms keep the cursor rounded.
      if now - lastTapTime <= 0.15 {
        roundUntil = max(roundUntil, now + 0.15)
        shape = max(shape, 0.85)
      }
      lastTapTime = now
      ripples.append(CursorRipple(id: nextRippleID, center: point, born: now))
      nextRippleID += 1
    }
    if pressed != down {
      pressed = down
      pressFrom = pressAmount
      pressStart = now
    }
  }

  func setDragging(_ on: Bool) {
    dragging = on
    if pressed != on {
      pressed = on
      pressFrom = pressAmount
      pressStart = simulatedTime
    }
  }

  /// Advances the 1000 Hz deterministic integrator to `now` and returns the rendered frame.
  func evaluate(at now: TimeInterval) -> CursorFrame {
    if simulatedTime == 0 { simulatedTime = now }
    let start = max(simulatedTime, now - 0.12)
    var t = start
    let step = 0.001  // 1 ms fixed step (1000 Hz)
    while t + step <= now {
      t += step
      step1ms(at: t)
    }
    if now > t {
      step1ms(at: now, dt: now - t)
    }
    simulatedTime = now

    // Expire finished ripples
    ripples.removeAll { now - $0.born >= $0.duration }

    // Update crossing reveal + arrival completion
    var arrivedAtDock = false
    switch crossing {
    case .departure(let dock):
      let d = hypot(position.x - dock.x, position.y - dock.y)
      reveal = smooth((d - 8.0) / 28.0)
      if segmentDone(at: now) && d > 36 {
        reveal = 1.0
        crossing = .none
      }
    case .arrival(let dock):
      let d = hypot(position.x - dock.x, position.y - dock.y)
      reveal = smooth((d - 6.0) / 32.0)
      if segmentDone(at: now) || d < 3.0 {
        reveal = 0.0
        arrivedAtDock = true
      }
    case .none:
      reveal = 1.0
    }

    // Mid-flight opacity dip on long jumps (not dock crossings)
    var opacity = 1.0
    if case .flight(let dur, let fades) = curve, fades, dur > 0 {
      let p = clamp01((now - segmentStartTime) / dur)
      opacity = max(1.0 - smooth(p / 0.2), smooth((p - 0.7) / 0.3))
    }

    // Press compression: 50 ms down / 200 ms up -> 1.04 * (1 - 0.125 * press)
    let pressDur = pressed ? 0.050 : 0.200
    let pressTarget = pressed ? 1.0 : 0.0
    let pressP = smooth((now - pressStart) / pressDur)
    pressAmount = pressFrom + (pressTarget - pressFrom) * pressP
    let scale = (1.0 - 0.125 * pressAmount) * 1.04

    // Final morph combines spring `shape` with proactive `arrowRecovery` near touchdown
    let morph: Double
    if case .arrival = crossing {
      morph = max(shape, 1.0 - reveal)
    } else {
      morph = clamp01(shape * (1.0 - arrowRecovery * 0.85))
    }
    let tucked = clamp01(tail * 0.85)

    // Inertial squash/stretch (up to 13%)
    let offsetMag = hypot(centerOffset.x, centerOffset.y)
    let stretch = 0.13 * smooth(morph) * tanh(offsetMag / 14.0)

    // Build tapered trail nodes from history
    let trailNodes = buildTrail(at: now, morph: morph)

    let moving = !segmentDone(at: now) || hypot(velocity.x, velocity.y) > 4.0
    let springActive = abs(shapeVelocity) > 0.0005 || abs(tailVelocity) > 0.0005
      || (shape > 0.005 && !dragging && now >= roundUntil)
    let pressActive = abs(pressAmount - pressTarget) > 0.002
    let smearActive = (dragging && smear < 0.99) || (!dragging && smear > 0.005)
    let crossingActive: Bool
    if case .none = crossing { crossingActive = false } else { crossingActive = !arrivedAtDock }
    let isAnimating = !reducedMotion && (moving || springActive || pressActive || smearActive || !ripples.isEmpty || crossingActive)

    return CursorFrame(
      position: position,
      morph: morph,
      tucked: tucked,
      scale: scale,
      stretch: stretch,
      stretchAxis: stretchAxis,
      opacity: opacity,
      reveal: reveal,
      modelAngle: modelAngle,
      trail: trailNodes,
      ripples: ripples,
      isAnimating: isAnimating,
      arrivedAtDock: arrivedAtDock)
  }

  private func segmentDone(at now: TimeInterval) -> Bool {
    switch curve {
    case .stationary:
      return true
    case .flight(let dur, _), .approach(let dur), .slow(let dur):
      return now - segmentStartTime >= dur
    case .tracking:
      return hypot(segmentTarget.x - position.x, segmentTarget.y - position.y) < 0.35
        && hypot(velocity.x, velocity.y) < 8.0
    }
  }

  private func step1ms(at now: TimeInterval, dt: Double = 0.001) {
    let dtMs = dt * 1000.0
    let prevPos = position

    switch curve {
    case .stationary:
      velocity = .zero
    case .flight(let dur, _):
      let u = dur <= 0 ? 1.0 : clamp01((now - segmentStartTime) / dur)
      let p = smooth(u)
      position = CGPoint(
        x: segmentStart.x + (segmentTarget.x - segmentStart.x) * p,
        y: segmentStart.y + (segmentTarget.y - segmentStart.y) * p)
      velocity = CGPoint(x: (position.x - prevPos.x) / dt, y: (position.y - prevPos.y) / dt)
      if u >= 1.0 { curve = .stationary; position = segmentTarget }
    case .approach(let dur), .slow(let dur):
      let u = dur <= 0 ? 1.0 : clamp01((now - segmentStartTime) / dur)
      let p = springEase(u)
      position = CGPoint(
        x: segmentStart.x + (segmentTarget.x - segmentStart.x) * p,
        y: segmentStart.y + (segmentTarget.y - segmentStart.y) * p)
      velocity = CGPoint(x: (position.x - prevPos.x) / dt, y: (position.y - prevPos.y) / dt)
      if u >= 1.0 { curve = .stationary; position = segmentTarget }
    case .tracking(let omega, _):
      let dx = position.x - segmentTarget.x
      let dy = position.y - segmentTarget.y
      let ax = -omega * omega * dx - 2.0 * omega * velocity.x
      let ay = -omega * omega * dy - 2.0 * omega * velocity.y
      velocity.x += ax * dt
      velocity.y += ay * dt
      position.x += velocity.x * dt
      position.y += velocity.y * dt
      if hypot(position.x - segmentTarget.x, position.y - segmentTarget.y) < 0.25
        && hypot(velocity.x, velocity.y) < 6.0
      {
        position = segmentTarget
        velocity = .zero
        curve = .stationary
      }
    }

    let speedPtPerMs = hypot(velocity.x, velocity.y) / 1000.0
    if speedPtPerMs > 0.08 {
      stretchAxis = atan2(velocity.y, velocity.x)
    }

    // Coupled asymmetric springs for `tail` and `shape` (arrow <-> orb)
    let wantRound = speedPtPerMs > 0.65 || now < roundUntil || dragging
    let targetTail = clamp01((speedPtPerMs - 0.35) / 1.4)
    let tailOmega = targetTail > tail ? 0.24 : 0.0093
    let tailDamp = targetTail > tail ? 2.0 : 1.12
    tailVelocity += (tailOmega * tailOmega * (targetTail - tail) - tailDamp * tailOmega * tailVelocity) * dtMs
    tail = clamp01(tail + tailVelocity * dtMs)

    if tail >= 0.8 && speedPtPerMs < 0.35 {
      roundUntil = max(roundUntil, now + 0.15)
    }

    let targetShape = wantRound ? max(tail, now < roundUntil ? 1.0 : 0.0) : 0.0
    let shapeOmega = targetShape > shape ? 0.24 : 0.0093
    let shapeDamp = targetShape > shape ? 2.0 : 1.12
    shapeVelocity += (shapeOmega * shapeOmega * (targetShape - shape) - shapeDamp * shapeOmega * shapeVelocity) * dtMs
    shape = clamp01(shape + shapeVelocity * dtMs)

    // Proactive arrow recovery within 38 pt of target so the orb snaps back into a crisp dart before landing
    let distToTarget = hypot(segmentTarget.x - position.x, segmentTarget.y - position.y)
    let wantRecovery: Double
    if case .arrival = crossing {
      wantRecovery = 0.0
    } else if distToTarget < 38.0 && now >= roundUntil && !dragging {
      wantRecovery = 1.0 - smooth(distToTarget / 38.0)
    } else {
      wantRecovery = 0.0
    }
    let deltaRec = max(-0.014 * dtMs, min(0.014 * dtMs, wantRecovery - arrowRecovery))
    arrowRecovery = clamp01(arrowRecovery + deltaRec)

    // 2D inertial mass-spring for squash/stretch
    let kick = -0.52
    let damp = pow(0.916, dtMs)
    centerVelocity.x = (centerVelocity.x + velocity.x * 0.001 * kick * dtMs) * damp
    centerVelocity.y = (centerVelocity.y + velocity.y * 0.001 * kick * dtMs) * damp
    centerOffset.x = (centerOffset.x + centerVelocity.x * dtMs) * damp
    centerOffset.y = (centerOffset.y + centerVelocity.y * dtMs) * damp

    // Drag smear: 22 ms ramp in, 105 ms fade out
    if dragging {
      smear = min(1.0, smear + dt / 0.022)
    } else {
      smear = max(0.0, smear - dt / 0.105)
    }

    // Record trail history (keep 180 ms max)
    if history.isEmpty || hypot(position.x - history.last!.point.x, position.y - history.last!.point.y) > 1.0 {
      history.append(HistorySample(time: now, point: position))
    }
    let cutoff = now - 0.18
    if let firstKeep = history.firstIndex(where: { $0.time >= cutoff }), firstKeep > 0 {
      history.removeFirst(firstKeep)
    }
  }

  private func buildTrail(at now: TimeInterval, morph: Double) -> [(point: CGPoint, radius: CGFloat)] {
    let activeSmear = smear > 0.05
    let lookback = activeSmear ? 0.16 : (0.0085 + 0.0042 * morph)
    let maxLen = activeSmear ? 76.0 : 160.0
    guard activeSmear || (morph > 0.18 && hypot(velocity.x, velocity.y) > 380.0) else { return [] }

    let minTime = now - lookback
    var out: [(point: CGPoint, radius: CGFloat)] = []
    var totalLen = 0.0
    var prev = position
    for sample in history.reversed() where sample.time >= minTime {
      let seg = hypot(sample.point.x - prev.x, sample.point.y - prev.y)
      if seg < 1.5 { continue }
      totalLen += seg
      if totalLen > maxLen { break }
      let age = clamp01((now - sample.time) / lookback)
      let baseR = 4.6 * (activeSmear ? smear : morph)
      let r = CGFloat(max(0.9, baseR * (1.0 - age) * (1.0 - totalLen / (maxLen * 1.15))))
      out.append((sample.point, r))
      prev = sample.point
      if out.count >= 10 { break }
    }
    return out
  }
}

// MARK: - Full-Display SkydiveCursorView (zero idle repaints, CADisplayLink on-demand)

final class SkydiveCursorView: NSView {
  override var isFlipped: Bool { true }

  var displayOrigin = CGPoint.zero
  var onBlossomCrossing: ((CGPoint, Double, Bool) -> Void)?
  var onDocked: (() -> Void)?
  var blossomAnchorProvider: (() -> (center: CGPoint, radius: CGFloat)?)?

  let motion = SkydiveCursorMotion()
  private var displayLink: CADisplayLink?
  private let sprite = CALayer()
  private let fill = CAGradientLayer()
  private let silhouette = CAShapeLayer()
  private let ink = CAShapeLayer()
  private let outsideGlass = CAShapeLayer()
  private var ringLayers: [Int: CAShapeLayer] = [:]

  override init(frame: NSRect) {
    super.init(frame: frame)
    layer = CALayer()
    wantsLayer = true
    layer?.isGeometryFlipped = true
    layer?.masksToBounds = false

    // Exact Skydive layer stack: sprite (shadow) -> fill (gradient/black, masked by silhouette) -> ink (2.5 pt white stroke -> 1.25 pt crisp inner rim)
    sprite.isHidden = true
    sprite.shadowColor = NSColor.black.cgColor
    sprite.shadowOpacity = 0.34
    sprite.shadowOffset = CGSize(width: 0, height: 1.3125)
    sprite.shadowRadius = 1.15

    fill.startPoint = CGPoint(x: 0, y: 1)
    fill.endPoint = CGPoint(x: 1, y: 0)
    fill.backgroundColor = NSColor.black.cgColor
    fill.mask = silhouette

    ink.fillColor = nil
    ink.strokeColor = NSColor.white.cgColor
    ink.lineJoin = .round
    ink.lineCap = .round
    ink.lineWidth = 2.5

    outsideGlass.fillRule = .evenOdd

    fill.addSublayer(ink)
    sprite.addSublayer(fill)
    layer?.addSublayer(sprite)

    motion.reducedMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    NSWorkspace.shared.notificationCenter.addObserver(
      self, selector: #selector(accessibilityChanged),
      name: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil)
  }

  required init?(coder: NSCoder) { fatalError() }

  deinit {
    displayLink?.invalidate()
    NSWorkspace.shared.notificationCenter.removeObserver(self)
  }

  @objc private func accessibilityChanged() {
    motion.reducedMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
  }

  override func viewDidChangeBackingProperties() {
    super.viewDidChangeBackingProperties()
    let scale = window?.backingScaleFactor ?? 2
    sprite.contentsScale = scale
    fill.contentsScale = scale
    silhouette.contentsScale = scale
    ink.contentsScale = scale
    outsideGlass.contentsScale = scale
  }

  func ensureDisplayLink() {
    guard displayLink == nil else { return }
    let link = self.displayLink(target: self, selector: #selector(tick(_:)))
    link.add(to: .main, forMode: .common)
    displayLink = link
  }

  func stopDisplayLink() {
    displayLink?.invalidate()
    displayLink = nil
  }

  func hideSprite() {
    stopDisplayLink()
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    sprite.isHidden = true
    for ring in ringLayers.values { ring.removeFromSuperlayer() }
    ringLayers.removeAll()
    CATransaction.commit()
  }

  @objc private func tick(_ link: CADisplayLink) {
    let now = CACurrentMediaTime()
    if let anchor = blossomAnchorProvider?() {
      motion.updateArrivalDock(anchor.center)
    }
    let frame = motion.evaluate(at: now)
    render(frame, now: now)

    switch motion.crossing {
    case .departure(let dock), .arrival(let dock):
      let delta = CGPoint(x: frame.position.x - dock.x, y: frame.position.y - dock.y)
      onBlossomCrossing?(delta, frame.reveal, !frame.arrivedAtDock)
    case .none:
      onBlossomCrossing?(.zero, 1.0, false)
    }

    if frame.arrivedAtDock {
      hideSprite()
      onDocked?()
      return
    }
    if !frame.isAnimating {
      stopDisplayLink()
    }
  }

  func renderNow() {
    let now = CACurrentMediaTime()
    let frame = motion.evaluate(at: now)
    render(frame, now: now)
  }

  private func local(_ globalPoint: CGPoint) -> CGPoint {
    CGPoint(x: globalPoint.x - displayOrigin.x, y: globalPoint.y - displayOrigin.y)
  }

  private func render(_ frame: CursorFrame, now: TimeInterval) {
    CATransaction.begin()
    CATransaction.setDisableActions(true)

    let pos = local(frame.position)
    let rawDart = buildDartPath(morph: frame.morph, tucked: frame.tucked)

    // Transform dart: model angle + inertial squash/stretch + scale + position in view coords.
    let rad = CGFloat(frame.modelAngle * .pi / 180.0 * frame.reveal)
    let sx = CGFloat(frame.scale * (1.0 + frame.stretch))
    let sy = CGFloat(frame.scale * (1.0 - frame.stretch * 0.5))
    var t = CGAffineTransform.identity
    t = t.translatedBy(x: pos.x, y: pos.y)
    if frame.stretch > 0.002 {
      let ax = CGFloat(frame.stretchAxis)
      t = t.rotated(by: ax).scaledBy(x: sx, y: sy).rotated(by: -ax)
    } else {
      t = t.scaledBy(x: CGFloat(frame.scale), y: CGFloat(frame.scale))
    }
    if abs(rad) > 0.0001 {
      t = t.rotated(by: rad)
    }
    let transformedHead = rawDart.copy(using: &t) ?? rawDart

    let localTrail = frame.trail.map { (point: local($0.point), radius: $0.radius) }
    let fullPath = unionWithLiquidTrail(headPath: transformedHead, headCenter: pos, trail: localTrail)

    sprite.frame = bounds
    fill.frame = bounds
    silhouette.frame = bounds
    ink.frame = bounds
    silhouette.path = fullPath
    ink.path = fullPath
    sprite.shadowPath = fullPath
    sprite.opacity = Float(frame.opacity)
    sprite.shadowOpacity = Float(0.34 * frame.reveal)
    sprite.isHidden = false

    // While emerging/docking across Blossom glass (`reveal < 1`), blend translucent Blossom gradient -> solid black.
    if frame.reveal < 0.99 {
      let r = CGFloat(frame.reveal)
      let top = NSColor(srgbRed: 0.28 * (1 - r), green: 0.45 * (1 - r), blue: 0.94 * (1 - r), alpha: 0.65 + 0.35 * r)
      let bot = NSColor(srgbRed: 0.12 * (1 - r), green: 0.22 * (1 - r), blue: 0.58 * (1 - r), alpha: 0.78 + 0.22 * r)
      fill.backgroundColor = nil
      fill.colors = [top.cgColor, bot.cgColor]
    } else {
      fill.colors = nil
      fill.backgroundColor = NSColor.black.cgColor
    }

    // Outside-glass even-odd mask: hides the white rim inside the pill's Blossom orb during launch/dock.
    if frame.reveal < 0.99, let anchor = blossomAnchorProvider?() {
      let c = local(anchor.center)
      let radius = anchor.radius + 1.5
      let maskPath = CGMutablePath()
      maskPath.addRect(bounds)
      maskPath.addEllipse(in: CGRect(x: c.x - radius, y: c.y - radius, width: radius * 2, height: radius * 2))
      outsideGlass.frame = bounds
      outsideGlass.path = maskPath
      ink.mask = outsideGlass
    } else if ink.mask != nil {
      ink.mask = nil
    }

    // Render pinned screen-space white click ripples (400 ms, 3.125 -> 14.375 pt, exp opacity).
    let liveIDs = Set(frame.ripples.map(\.id))
    for (id, layer) in ringLayers where !liveIDs.contains(id) {
      layer.removeFromSuperlayer()
      ringLayers.removeValue(forKey: id)
    }
    let expDenom = expm1(2.0)
    for ripple in frame.ripples {
      let p = clamp01((now - ripple.born) / ripple.duration)
      let easeOut = 1.0 - (1.0 - p) * (1.0 - p)
      let radius = CGFloat(3.125 + (14.375 - 3.125) * easeOut)
      let lineWidth = CGFloat(1.25 - 0.45 * p)
      let alpha = CGFloat(0.80 * expm1(2.0 * (1.0 - p)) / expDenom)
      let ring: CAShapeLayer
      if let existing = ringLayers[ripple.id] {
        ring = existing
      } else {
        ring = CAShapeLayer()
        ring.fillColor = nil
        ring.strokeColor = NSColor.white.cgColor
        ring.contentsScale = window?.backingScaleFactor ?? 2
        layer?.insertSublayer(ring, below: sprite)
        ringLayers[ripple.id] = ring
      }
      let c = local(ripple.center)
      ring.path = CGPath(ellipseIn: CGRect(x: c.x - radius, y: c.y - radius, width: radius * 2, height: radius * 2), transform: nil)
      ring.lineWidth = lineWidth
      ring.opacity = Float(alpha)
    }

    CATransaction.commit()
  }
}

// MARK: - CursorEngine: manages per-display static cursor panels + Blossom docking & voice linger

final class CursorEngine {
  private var boards: [(display: Display, panel: NSPanel, view: SkydiveCursorView)] = []
  private var activeDisplayID: CGDirectDisplayID?
  private(set) var isShown = false
  private var lingeringVoice = false
  private var lingerTimer: DispatchWorkItem?
  private var lastUserDistance: Double = .infinity
  private var modelAngle: Double = 0

  func rebuild() {
    boards.forEach { $0.view.hideSprite(); $0.panel.orderOut(nil) }
    boards = displays().map { display in
      let frame = NSRect(
        origin: cocoaPoint(CGPoint(x: display.bounds.minX, y: display.bounds.maxY)),
        size: display.bounds.size)
      let panel = overlayPanel(frame: frame, levelOffset: 3)
      panel.setAccessibilityElement(false)
      panel.setAccessibilityHidden(true)
      panel.isExcludedFromWindowsMenu = true
      PrivateAPI.shared.markIgnoreForCapturePicker(windowNumber: panel.windowNumber)

      let view = SkydiveCursorView(frame: NSRect(origin: .zero, size: frame.size))
      view.displayOrigin = display.bounds.origin
      view.motion.displayWidth = display.bounds.width
      view.motion.modelAngle = modelAngle
      view.blossomAnchorProvider = { launcher.blossomGlobalAnchor }
      view.onBlossomCrossing = { delta, reveal, active in
        launcher.blossomCrossing(delta: delta, reveal: reveal, active: active)
      }
      view.onDocked = { [weak self] in
        self?.finishDocking()
      }
      panel.contentView = view
      return (display, panel, view)
    }
  }

  private func board(for point: CGPoint) -> (display: Display, panel: NSPanel, view: SkydiveCursorView)? {
    if boards.isEmpty { rebuild() }
    return boards.first(where: { $0.display.bounds.contains(point) }) ?? boards.first
  }

  func setAngle(_ degrees: Double) {
    modelAngle = degrees
    for entry in boards {
      entry.view.motion.modelAngle = degrees
      if entry.display.id == activeDisplayID && isShown {
        entry.view.renderNow()
      }
    }
  }

  /// Launches the agent cursor out of the pill's Blossom orb toward `target`.
  func emergeFromBlossom(to target: CGPoint, duration: Double?) {
    lingerTimer?.cancel()
    lingeringVoice = false
    guard let entry = board(for: target) else { return }
    activate(entry)
    let now = CACurrentMediaTime()
    if let anchor = launcher.blossomGlobalAnchor, entry.display.bounds.contains(anchor.center) {
      entry.view.motion.depart(from: anchor.center, to: target, duration: duration, now: now)
    } else {
      entry.view.motion.reset(at: target, now: now)
    }
    entry.view.ensureDisplayLink()
  }

  func move(to target: CGPoint, dragging: Bool, explicitDuration: Double?) {
    lingerTimer?.cancel()
    lingeringVoice = false
    guard let entry = board(for: target) else { return }
    let switchedDisplay = activeDisplayID != entry.display.id
    activate(entry)
    let now = CACurrentMediaTime()
    if switchedDisplay {
      entry.view.motion.reset(at: target, now: now)
    } else {
      entry.view.motion.pushTarget(target, dragging: dragging, explicitDuration: explicitDuration, now: now)
    }
    entry.view.ensureDisplayLink()
  }

  func click(down: Bool, at point: CGPoint) {
    guard let entry = board(for: point) else { return }
    activate(entry)
    let now = CACurrentMediaTime()
    entry.view.motion.setClick(down: down, at: point, now: now)
    entry.view.ensureDisplayLink()
  }

  func setDragging(_ on: Bool, at point: CGPoint) {
    guard let entry = board(for: point) else { return }
    activate(entry)
    entry.view.motion.setDragging(on)
    entry.view.ensureDisplayLink()
  }

  /// Returns the agent cursor smoothly into the pill's Blossom orb (or fades if pill is closed).
  func dockToBlossom(voiceLinger: Bool = false) {
    guard isShown else { return }
    if voiceLinger {
      // In voice mode, linger for 60 s (fleeing early if user moves mouse within 64 pt).
      lingeringVoice = true
      lastUserDistance = .infinity
      lingerTimer?.cancel()
      let item = DispatchWorkItem { [weak self] in self?.dockToBlossom(voiceLinger: false) }
      lingerTimer = item
      DispatchQueue.main.asyncAfter(deadline: .now() + 60.0, execute: item)
      return
    }
    lingerTimer?.cancel()
    lingeringVoice = false
    guard let activeID = activeDisplayID,
      let entry = boards.first(where: { $0.display.id == activeID })
    else {
      finishDocking()
      return
    }
    if let anchor = launcher.blossomGlobalAnchor, entry.display.bounds.contains(anchor.center) {
      entry.view.motion.dock(to: anchor.center, now: CACurrentMediaTime())
      entry.view.ensureDisplayLink()
    } else {
      finishDocking()
    }
  }

  /// In voice mode, if the user moves their real mouse within 64 pt and closer to the lingering cursor,
  /// the agent cursor immediately flees back into the Blossom!
  func userMovedRealPointer(to physicalPoint: CGPoint) {
    guard isShown, lingeringVoice,
      let activeID = activeDisplayID,
      let entry = boards.first(where: { $0.display.id == activeID })
    else { return }
    let dist = hypot(physicalPoint.x - entry.view.motion.position.x, physicalPoint.y - entry.view.motion.position.y)
    if dist < 64.0 && dist < lastUserDistance {
      dockToBlossom(voiceLinger: false)
    }
    lastUserDistance = dist
  }

  private func activate(_ entry: (display: Display, panel: NSPanel, view: SkydiveCursorView)) {
    if activeDisplayID != entry.display.id {
      for other in boards where other.display.id != entry.display.id {
        other.view.hideSprite()
        other.panel.orderOut(nil)
      }
      activeDisplayID = entry.display.id
    }
    if !isShown || !entry.panel.isVisible {
      isShown = true
      entry.panel.orderFrontRegardless()
    }
  }

  private func finishDocking() {
    isShown = false
    lingeringVoice = false
    lingerTimer?.cancel()
    lingerTimer = nil
    activeDisplayID = nil
    for entry in boards {
      entry.view.hideSprite()
      entry.panel.orderOut(nil)
    }
    launcher.blossomCrossing(delta: .zero, reveal: 0, active: false)
    pointer.resetAgentLocation()
  }
}

let cursorEngine = CursorEngine()
