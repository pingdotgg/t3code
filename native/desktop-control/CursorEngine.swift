// CursorEngine.swift: full-display static overlay panels, 1000 Hz fixed-step cursor glide physics,
// pinned screen-space click ripples, live Blossom emergence/docking flight, and the hand-back
// exit. What the cursor looks like is the user's choice: see CursorStyle.swift and CursorSprites.swift.

import AppKit
import QuartzCore

private func clamp01(_ x: Double) -> Double { max(0, min(1, x)) }
private func smooth(_ x: Double) -> Double {
  let t = clamp01(x)
  return t * t * (3 - 2 * t)
}

// MARK: - 1000 Hz Fixed-Step Glide Physics

struct CursorFrame {
  let position: CGPoint
  let velocity: CGPoint
  let press: Double
  let opacity: Double
  let reveal: Double
  let modelAngle: Double
  /// Arrived at its target and slow.
  let settled: Bool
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
    case tracking(omega: Double)
    case slow(duration: Double)
  }

  private var simulatedTime: TimeInterval = 0
  private var segmentStartTime: TimeInterval = 0
  private var segmentStart: CGPoint = .zero
  private var segmentTarget: CGPoint = .zero
  private var curve: SegmentCurve = .stationary

  private(set) var position: CGPoint = .zero
  private var velocity: CGPoint = .zero
  private var lastTargetTime: TimeInterval = 0

  // Press: 50 ms down, 200 ms up. A drag holds it pressed.
  private var pressed = false
  private var pressAmount: Double = 0
  private var pressStart: TimeInterval = 0
  private var pressFrom: Double = 0
  private var dragging = false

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
    // A board that docked before still holds its arrival, which would hide the cursor on the next frame.
    crossing = .none
    reveal = 1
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
      curve = .tracking(omega: omega)
    }
  }

  func setClick(down: Bool, now: TimeInterval) {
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

    let pressDur = pressed ? 0.050 : 0.200
    let pressTarget = pressed ? 1.0 : 0.0
    let pressP = smooth((now - pressStart) / pressDur)
    pressAmount = pressFrom + (pressTarget - pressFrom) * pressP

    let speed = hypot(velocity.x, velocity.y)
    let moving = !segmentDone(at: now) || speed > 4.0
    let pressActive = abs(pressAmount - pressTarget) > 0.002
    let crossingActive: Bool
    if case .none = crossing { crossingActive = false } else { crossingActive = !arrivedAtDock }
    let isAnimating = !reducedMotion && (moving || pressActive || crossingActive)

    return CursorFrame(
      position: position,
      velocity: velocity,
      press: pressAmount,
      opacity: opacity,
      reveal: reveal,
      modelAngle: modelAngle,
      settled: segmentDone(at: now) && speed < 340,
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
    case .tracking(let omega):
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
  }
}

// MARK: - Full-Display cursor view (zero idle repaints, CADisplayLink on-demand)

final class SkydiveCursorView: NSView {
  override var isFlipped: Bool { true }

  var displayOrigin = CGPoint.zero
  var onBlossomCrossing: ((CGPoint, Double, Bool) -> Void)?
  var onDocked: (() -> Void)?
  var blossomAnchorProvider: (() -> (center: CGPoint, radius: CGFloat)?)?

  let motion = SkydiveCursorMotion()
  private var displayLink: CADisplayLink?
  /// Holds the sprite; masked outside the Blossom glass while crossing it.
  private let stage = CALayer()
  private let outsideGlass = CAShapeLayer()
  private(set) var sprite: CursorSprite = makeCursorSprite(.named)
  private var palette = CursorPalette(hex: CursorPalette.defaultHex)
  private var light = false
  private var shown = false
  private var lastTick: TimeInterval = 0
  private var spriteSettling = false
  private var handBackStart: TimeInterval?
  private var handBackDone: (() -> Void)?

  override init(frame: NSRect) {
    super.init(frame: frame)
    layer = CALayer()
    wantsLayer = true
    layer?.isGeometryFlipped = true
    layer?.masksToBounds = false
    stage.isHidden = true
    stage.actions = ["hidden": NSNull()]
    outsideGlass.fillRule = .evenOdd
    layer?.addSublayer(stage)
    install(sprite)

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
    if shown { sprite.setIdle(!motion.reducedMotion) }
  }

  override func viewDidChangeBackingProperties() {
    super.viewDidChangeBackingProperties()
    let scale = window?.backingScaleFactor ?? 2
    cursorSetScale(stage, scale)
    sprite.trail.map { cursorSetScale($0, scale) }
    outsideGlass.contentsScale = scale
  }

  private func install(_ next: CursorSprite) {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    sprite.setIdle(false)
    sprite.root.removeFromSuperlayer()
    sprite.trail?.removeFromSuperlayer()
    sprite = next
    sprite.apply(palette, light: light)
    if let trail = sprite.trail {
      trail.frame = bounds
      layer?.insertSublayer(trail, below: stage)
    }
    stage.addSublayer(sprite.root)
    let scale = window?.backingScaleFactor ?? 2
    cursorSetScale(stage, scale)
    sprite.trail.map { cursorSetScale($0, scale) }
    if shown { sprite.setIdle(!motion.reducedMotion) }
    CATransaction.commit()
  }

  /// Applies Settings' style and colour; `light` picks the variant drawn for light backdrops.
  func setLook(_ prefs: CursorPrefs, light: Bool) {
    palette = prefs.palette
    self.light = light
    if sprite.style != prefs.style {
      install(makeCursorSprite(prefs.style))
    } else {
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      sprite.apply(palette, light: light)
      cursorSetScale(stage, window?.backingScaleFactor ?? 2)
      CATransaction.commit()
    }
    if shown { renderNow() }
  }

  func ensureDisplayLink() {
    guard displayLink == nil else { return }
    lastTick = CACurrentMediaTime()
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
    handBackStart = nil
    handBackDone = nil
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    shown = false
    sprite.setIdle(false)
    stage.isHidden = true
    CATransaction.commit()
  }

  /// The hand-back exit: the sprite steps aside and fades (about 270 ms), then `done` runs.
  func handBack(then done: @escaping () -> Void) {
    guard shown, !motion.reducedMotion else { return done() }
    ripple(at: motion.position, yielding: true)
    handBackStart = CACurrentMediaTime()
    handBackDone = done
    ensureDisplayLink()
  }

  /// A new move during the exit keeps the cursor.
  func cancelHandBack() {
    handBackStart = nil
    handBackDone = nil
  }

  @objc private func tick(_ link: CADisplayLink) {
    let now = CACurrentMediaTime()
    if let anchor = blossomAnchorProvider?() {
      motion.updateArrivalDock(anchor.center)
    }
    let frame = motion.evaluate(at: now)
    let exit = handBackStart.map { cursorExitCurve((now - $0) / 0.27) } ?? 0
    render(frame, now: now, yield: exit)

    switch motion.crossing {
    case .departure(let dock), .arrival(let dock):
      let delta = CGPoint(x: frame.position.x - dock.x, y: frame.position.y - dock.y)
      onBlossomCrossing?(delta, frame.reveal, !frame.arrivedAtDock)
    case .none:
      onBlossomCrossing?(.zero, 1.0, false)
    }

    if exit >= 1, let done = handBackDone {
      hideSprite()
      done()
      return
    }
    if frame.arrivedAtDock {
      hideSprite()
      onDocked?()
      return
    }
    if !frame.isAnimating && !spriteSettling && handBackStart == nil {
      stopDisplayLink()
    }
  }

  func renderNow() {
    let now = CACurrentMediaTime()
    let frame = motion.evaluate(at: now)
    render(frame, now: now, yield: 0)
  }

  private func local(_ globalPoint: CGPoint) -> CGPoint {
    CGPoint(x: globalPoint.x - displayOrigin.x, y: globalPoint.y - displayOrigin.y)
  }

  private func render(_ frame: CursorFrame, now: TimeInterval, yield: Double) {
    let dt = max(0, min(0.05, now - lastTick))
    lastTick = now
    CATransaction.begin()
    CATransaction.setDisableActions(true)

    if !shown {
      shown = true
      stage.isHidden = false
      sprite.setIdle(!motion.reducedMotion)
    }
    stage.frame = bounds
    sprite.trail?.frame = bounds
    stage.opacity = Float(frame.opacity)
    var state = CursorSpriteState()
    state.velocity = CGVector(dx: frame.velocity.x, dy: frame.velocity.y)
    state.press = frame.press
    state.settled = frame.settled
    state.yield = yield
    state.reveal = frame.reveal
    state.tilt = frame.modelAngle * .pi / 180
    spriteSettling = sprite.update(state, dt: dt, hotspot: local(frame.position))

    // Outside-glass even-odd mask: hides the cursor inside the pill's Blossom orb during launch/dock.
    if frame.reveal < 0.99, let anchor = blossomAnchorProvider?() {
      let c = local(anchor.center)
      let radius = anchor.radius + 1.5
      let maskPath = CGMutablePath()
      maskPath.addRect(bounds)
      maskPath.addEllipse(in: CGRect(x: c.x - radius, y: c.y - radius, width: radius * 2, height: radius * 2))
      outsideGlass.frame = bounds
      outsideGlass.path = maskPath
      stage.mask = outsideGlass
    } else if stage.mask != nil {
      stage.mask = nil
    }

    CATransaction.commit()
  }

  /// A click ripple pinned to the screen where it happened (or the grey ring of a hand-back).
  func ripple(at globalPoint: CGPoint, yielding: Bool = false) {
    let c = local(globalPoint)
    let spec = sprite.style.ripple
    if yielding {
      ring(
        at: c, from: 4, to: 24, width: 1.5,
        color: (light ? CursorPalette.yieldLight : CursorPalette.yieldDark).cg(), alpha: 0.95,
        duration: 0.34, delay: 0, curve: CAMediaTimingFunction(controlPoints: 0.16, 1, 0.3, 1))
      return
    }
    // The rings take the two tones, so one of them reads whatever the backdrop is.
    let color = palette.ripple(light: light).cg()
    let echo = palette.ripple(light: !light).cg()
    ring(
      at: c, from: 4, to: spec.end / 2, width: 2, color: color, alpha: 0.95, duration: spec.duration,
      delay: 0, curve: CAMediaTimingFunction(controlPoints: 0.16, 1, 0.3, 1))
    ring(
      at: c, from: 6, to: spec.end / 2 * 1.25, width: 1, color: echo, alpha: 0.55,
      duration: spec.duration + 0.08, delay: 0.06, curve: CAMediaTimingFunction(controlPoints: 0.22, 1, 0.36, 1))
  }

  private func ring(
    at c: CGPoint, from r0: CGFloat, to r1: CGFloat, width: CGFloat, color: CGColor, alpha: Float,
    duration: Double, delay: Double, curve: CAMediaTimingFunction
  ) {
    let ring = CAShapeLayer()
    ring.fillColor = nil
    ring.strokeColor = color
    ring.lineWidth = width
    ring.contentsScale = window?.backingScaleFactor ?? 2
    ring.path = cursorCircle(c, r1)
    ring.opacity = 0
    // Without this, adding a sublayer cross-fades the whole view, ghosting the cursor's last pose.
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    layer?.insertSublayer(ring, below: stage)
    CATransaction.commit()
    let grow = CABasicAnimation(keyPath: "path")
    grow.fromValue = cursorCircle(c, r0)
    grow.toValue = cursorCircle(c, r1)
    let fade = CABasicAnimation(keyPath: "opacity")
    fade.fromValue = alpha
    fade.toValue = 0
    let group = CAAnimationGroup()
    group.animations = [grow, fade]
    group.duration = duration
    group.timingFunction = curve
    group.beginTime = CACurrentMediaTime() + delay
    group.fillMode = .backwards
    CATransaction.begin()
    CATransaction.setCompletionBlock { ring.removeFromSuperlayer() }
    ring.add(group, forKey: "ripple")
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
  private var handingBack = false
  private var prefs = CursorPrefs()
  private var light = CursorEngine.lightAppearance()

  /// Dark mode gets the variant drawn for dark backdrops; most windows follow the system's mode.
  private static func lightAppearance() -> Bool {
    NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) != .darkAqua
  }

  /// Settings' style and colour, from the server's `cursor` op; applies to a cursor already on screen.
  func setLook(_ next: CursorPrefs) {
    prefs = next
    light = Self.lightAppearance()
    for entry in boards { entry.view.setLook(prefs, light: light) }
  }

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
      view.setLook(prefs, light: light)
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
    entry.view.cancelHandBack()
    handingBack = false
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
    entry.view.cancelHandBack()
    handingBack = false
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
    entry.view.motion.setClick(down: down, now: now)
    if down { entry.view.ripple(at: point) }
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
    guard isShown, !handingBack else { return }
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
      handingBack = true
      entry.view.handBack { [weak self] in self?.finishDocking() }
    }
  }

  /// The user took the mouse back: the cursor steps aside where it is instead of flying home, and
  /// the dock that ends the stopped turn leaves it to finish.
  func handBack() {
    guard isShown, !handingBack, let activeID = activeDisplayID,
      let entry = boards.first(where: { $0.display.id == activeID })
    else { return }
    lingerTimer?.cancel()
    lingeringVoice = false
    handingBack = true
    entry.view.handBack { [weak self] in self?.finishDocking() }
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
    if !isShown, Self.lightAppearance() != light {
      setLook(prefs)
    }
    if !isShown || !entry.panel.isVisible {
      isShown = true
      entry.panel.orderFrontRegardless()
    }
  }

  private func finishDocking() {
    isShown = false
    handingBack = false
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
