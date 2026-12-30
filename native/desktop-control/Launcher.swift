// Launcher.swift: Tandem's native macOS 26 Liquid Glass pill (NSGlassEffectView + sibling
// shadowPanel), Metal BlossomView orb, multiline growing NSTextView with 100-entry persistent
// prompt history, Option+Space / Cmd+Shift+. shortcuts, top-rail 3-anchor snap, Mission Control
// awareness, background hover cursors (CoreCursorSetAndReturnSeed), synthesized voice chimes,
// FFT SpeechEnvelope, and PointerPassthrough support.

import Accelerate
import AppKit
import AVFoundation
import Carbon.HIToolbox
import CoreAudio
import CoreMedia
import Speech

// Tandem's mark (apps/web/public/truly-free-mark.svg), used for the menu bar icon.
let markSVG = """
  <svg width="383" height="383" viewBox="0 0 383 383" xmlns="http://www.w3.org/2000/svg"><path fill-rule="evenodd" \
  d="M352.815 66.3309C326.962 102.261 312.935 119.783 276.55 119.783C240.165 119.783 203.684 119.712 167.227 119.712C148.436 96.9709 114.756 93.7633 92.0156 112.554L106.45 130.029C70.0889 130.029 56.0615 147.575 30.209 183.481C70.4719 183.481 110.711 183.505 150.998 183.505L193.87 234.707C213.403 258.764 212.134 294.91 200.931 316.741C239.902 287.083 265.251 236.91 228.459 192.984L220.632 183.649L242.726 183.553C279.111 183.553 293.138 166.031 318.991 130.1C271.284 130.1 223.576 130.076 175.845 130.053L167.203 119.735C167.203 90.2205 191.117 66.307 220.632 66.307C220.632 66.2591 341.756 66.3309 352.815 66.3309Z" \
  fill="#4D8EFF"/></svg>
  """

let truhubBlue = srgb(0x4D8EFF)

/// A borderless panel that can take the keyboard without activating the helper, as Spotlight/Skydive does.
final class KeyPanel: NSPanel {
  override var canBecomeKey: Bool { true }
}

/// Seen against anything the glass sits on, light or dark.
let hairline = NSColor.gray.withAlphaComponent(0.4)

enum Rim { case plain, outlined, focused, listening, asking, error }

/// The pill with the optional answer card under it. Empty space between them lets clicks through.
final class PillStack: NSView {
  override var isFlipped: Bool { true }
  override func hitTest(_ point: NSPoint) -> NSView? {
    let hit = super.hitTest(point)
    return hit === self ? nil : hit
  }
}

/// Separate sibling shadow view rendered in a click-through `shadowPanel` behind the Liquid Glass pill.
final class GlassShadowView: NSView {
  override var isFlipped: Bool { true }
  var pillRect: NSRect = .zero { didSet { needsDisplay = true } }
  var pillRadius: CGFloat = 18
  var cardRect: NSRect = .zero { didSet { needsDisplay = true } }
  var cardRadius: CGFloat = 18

  override func draw(_ dirtyRect: NSRect) {
    let shadow = NSShadow()
    shadow.shadowColor = NSColor.black.withAlphaComponent(0.28)
    shadow.shadowBlurRadius = 18
    shadow.shadowOffset = NSSize(width: 0, height: -6)

    NSGraphicsContext.saveGraphicsState()
    shadow.set()
    NSColor.black.withAlphaComponent(0.01).setFill()
    if !pillRect.isEmpty {
      NSBezierPath(roundedRect: pillRect, xRadius: pillRadius, yRadius: pillRadius).fill()
    }
    if !cardRect.isEmpty {
      NSBezierPath(roundedRect: cardRect, xRadius: cardRadius, yRadius: cardRadius).fill()
    }
    NSGraphicsContext.restoreGraphicsState()
  }
}

/// Native macOS 26 Liquid Glass (`NSGlassEffectView`) adapting automatically to Light & Dark Aqua.
final class PillBackground: NSView {
  private let glass = NSGlassEffectView()
  let content = FlippedDragContainer()
  private let focusRim = CAShapeLayer()
  var rim: Rim = .plain { didSet { if rim != oldValue { updateRim() } } }
  var onReset: (() -> Void)? {
    get { content.onReset }
    set { content.onReset = newValue }
  }
  var onDragStateChanged: ((Bool) -> Void)? {
    get { content.onDragStateChanged }
    set { content.onDragStateChanged = newValue }
  }
  var onDragMove: ((NSPoint) -> Void)? {
    get { content.onDragMove }
    set { content.onDragMove = newValue }
  }
  var onClick: (() -> Bool)? {
    get { content.onClick }
    set { content.onClick = newValue }
  }

  override init(frame: NSRect) {
    super.init(frame: frame)
    wantsLayer = true
    glass.style = .regular
    glass.contentView = content
    addSubview(glass)

    focusRim.fillColor = nil
    focusRim.lineWidth = 1.25
    content.wantsLayer = true
    content.layer?.isGeometryFlipped = true
    content.layer?.addSublayer(focusRim)
  }
  required init?(coder: NSCoder) { fatalError() }

  override var isFlipped: Bool { true }
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

  func addContentSubview(_ view: NSView) {
    content.addSubview(view)
  }

  var radius: CGFloat { bounds.height > 54 ? 20 : bounds.height / 2 }

  override func layout() {
    super.layout()
    let r = radius
    glass.frame = bounds
    glass.cornerRadius = r
    let reduced = NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency
    glass.tintColor = reduced ? NSColor.windowBackgroundColor.withAlphaComponent(0.95) : nil
    content.frame = bounds
    updateRim()
  }

  private func updateRim() {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    let r = max(0, radius - 0.75)
    focusRim.frame = bounds
    focusRim.path = CGPath(roundedRect: bounds.insetBy(dx: 0.75, dy: 0.75), cornerWidth: r, cornerHeight: r, transform: nil)
    let stroke: NSColor? =
      switch rim {
      case .plain: nil
      case .outlined: hairline
      case .focused: truhubBlue.withAlphaComponent(0.42)
      case .listening: truhubBlue.withAlphaComponent(0.55)
      case .asking: srgb(0xFFC857)
      case .error: srgb(0xFF6B6B, 0.45)
      }
    focusRim.lineWidth = rim == .asking ? 2 : 1.25
    focusRim.strokeColor = stroke?.cgColor
    CATransaction.commit()
  }
}

final class FlippedDragContainer: NSView {
  override var isFlipped: Bool { true }
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
  var onReset: (() -> Void)?
  var onDragStateChanged: ((Bool) -> Void)?
  var onDragMove: ((NSPoint) -> Void)?
  /// A click that was not a drag; returns whether it changed the pill.
  var onClick: (() -> Bool)?
  private var clickedAt: TimeInterval?
  private var dragStartScreen: NSPoint = .zero
  private var dragOriginWindow: NSPoint = .zero
  private var trackingDrag = false
  private var dragging = false

  override func hitTest(_ point: NSPoint) -> NSView? {
    let hit = super.hitTest(point)
    if hit is PillButton || hit is ScreenStreamBadge { return hit }
    // The first click can put the editor under the pointer; the second still resets the position.
    if hit != nil, let clickedAt, let event = NSApp.currentEvent, event.type == .leftMouseDown,
      event.clickCount == 2, event.timestamp - clickedAt < NSEvent.doubleClickInterval
    {
      return self
    }
    if hit is NSTextView || hit is NSScroller { return hit }
    return hit == nil ? nil : self
  }

  override func mouseDown(with event: NSEvent) {
    if event.cgEvent?.getIntegerValueField(.eventSourceUserData) == eventTag { return }
    if event.clickCount == 2 {
      trackingDrag = false
      dragging = false
      onReset?()
      return
    }
    guard let window else { return }
    dragStartScreen = NSEvent.mouseLocation
    dragOriginWindow = window.frame.origin
    trackingDrag = true
    dragging = false
  }

  override func mouseDragged(with event: NSEvent) {
    if event.cgEvent?.getIntegerValueField(.eventSourceUserData) == eventTag { return }
    guard trackingDrag else { return }
    let cur = NSEvent.mouseLocation
    if !dragging {
      guard hypot(cur.x - dragStartScreen.x, cur.y - dragStartScreen.y) >= 3 else { return }
      dragging = true
      onDragStateChanged?(true)
    }
    onDragMove?(NSPoint(
      x: dragOriginWindow.x + (cur.x - dragStartScreen.x),
      y: dragOriginWindow.y + (cur.y - dragStartScreen.y)))
  }

  override func mouseUp(with event: NSEvent) {
    if event.cgEvent?.getIntegerValueField(.eventSourceUserData) == eventTag { return }
    let tracked = trackingDrag
    trackingDrag = false
    guard dragging else {
      if tracked, event.clickCount == 1, onClick?() == true { clickedAt = event.timestamp }
      return
    }
    dragging = false
    onDragStateChanged?(false)
  }
}

/// Static display glyph with a small teal dot shown on the pill while screen frames stream.
final class ScreenStreamBadge: NSView {
  override init(frame: NSRect) {
    super.init(frame: frame)
    toolTip = "Sending screen frames to click finder"
    setAccessibilityElement(true)
    setAccessibilityRole(.image)
    setAccessibilityLabel("Sending screen frames to click finder")
  }
  required init?(coder: NSCoder) { fatalError() }

  override func draw(_ dirtyRect: NSRect) {
    let tint = srgb(0x30B0C7)
    symbolImage("display", size: 12, weight: .medium, tint: tint)?
      .drawCentered(in: NSRect(x: 0, y: 0, width: 14, height: bounds.height))
    tint.setFill()
    NSBezierPath(ovalIn: NSRect(x: bounds.maxX - 4.5, y: bounds.maxY - 5.5, width: 4, height: 4)).fill()
  }
}

/// A round button in the pill's style; the agent's own clicks never press it.
final class PillButton: NSView {
  enum Style { case quiet, accent, danger, bare, inverse }
  var symbol: String { didSet { if symbol != oldValue { needsDisplay = true } } }
  var style: Style = .quiet { didSet { if style != oldValue { needsDisplay = true } } }
  var action: () -> Void = {}
  /// Set to draw a text link instead of a round symbol button.
  var title: String? { didSet { if title != oldValue { needsDisplay = true } } }
  private var hovering = false { didSet { if hovering != oldValue { needsDisplay = true } } }

  init(symbol: String) {
    self.symbol = symbol
    super.init(frame: .zero)
  }
  required init?(coder: NSCoder) { fatalError() }

  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

  override func updateTrackingAreas() {
    super.updateTrackingAreas()
    trackingAreas.forEach(removeTrackingArea)
    addTrackingArea(
      NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
  }
  override func mouseEntered(with event: NSEvent) { hovering = true }
  override func mouseExited(with event: NSEvent) { hovering = false }

  override func draw(_ dirtyRect: NSRect) {
    if let title {
      var attributes: [NSAttributedString.Key: Any] = [
        .font: NSFont.systemFont(ofSize: 11.5, weight: .medium), .foregroundColor: truhubBlue,
      ]
      if hovering { attributes[.underlineStyle] = NSUnderlineStyle.single.rawValue }
      (title as NSString).draw(at: NSPoint(x: 0, y: 1), withAttributes: attributes)
      return
    }
    let circle = bounds.insetBy(dx: 0.5, dy: 0.5)
    let fill: NSColor? =
      switch style {
      case .quiet: NSColor.labelColor.withAlphaComponent(hovering ? 0.14 : 0.07)
      case .accent: hovering ? srgb(0x5E9BFF) : truhubBlue
      case .danger: hovering ? srgb(0xE5484D) : srgb(0xDC353B)
      case .bare: hovering ? NSColor.labelColor.withAlphaComponent(0.10) : nil
      case .inverse: NSColor.labelColor.withAlphaComponent(hovering ? 0.8 : 1)
      }
    if let fill {
      fill.setFill()
      NSBezierPath(ovalIn: circle).fill()
    }
    if symbol == "stop" {
      let side: CGFloat = bounds.width > 26 ? 8.5 : 8
      (style == .inverse ? NSColor.windowBackgroundColor : .white).setFill()
      NSBezierPath(
        roundedRect: NSRect(x: bounds.midX - side / 2, y: bounds.midY - side / 2, width: side, height: side),
        xRadius: 1.8, yRadius: 1.8
      ).fill()
      return
    }
    let tint: NSColor =
      switch style {
      case .quiet: hovering ? .labelColor : .secondaryLabelColor
      case .accent, .danger: .white
      case .inverse: .windowBackgroundColor
      case .bare: hovering ? .labelColor : .tertiaryLabelColor
      }
    let weight: NSFont.Weight = symbol == "arrow.up" ? .bold : symbol == "xmark" ? .semibold : .medium
    let size: CGFloat = symbol == "xmark" ? 10.5 : 13
    symbolImage(symbol, size: size, weight: weight, tint: tint)?.drawCentered(in: bounds)
  }

  override func mouseDown(with event: NSEvent) {
    if event.cgEvent?.getIntegerValueField(.eventSourceUserData) == eventTag { return }
    action()
  }
}

func symbolImage(_ name: String, size: CGFloat, weight: NSFont.Weight, tint: NSColor) -> NSImage? {
  let configuration = NSImage.SymbolConfiguration(pointSize: size, weight: weight)
  guard let image = NSImage(systemSymbolName: name, accessibilityDescription: nil)?
    .withSymbolConfiguration(configuration)
  else { return nil }
  return NSImage(size: image.size, flipped: false) { frame in
    image.draw(in: frame)
    tint.set()
    frame.fill(using: .sourceAtop)
    return true
  }
}

extension NSImage {
  func drawCentered(in rect: NSRect) {
    draw(in: NSRect(
      x: rect.midX - size.width / 2, y: rect.midY - size.height / 2, width: size.width, height: size.height))
  }
}

// MARK: - Persistent 100-entry Prompt History (`tandem.launcherHistory`)

/// Typed requests only: what is said is never saved here.
final class LauncherHistory {
  private static let key = "tandem.launcherHistory"
  private static let maxEntries = 100
  private var entries: [String]
  private var position: Int?
  private var draft: String = ""

  init() {
    entries = UserDefaults.standard.stringArray(forKey: Self.key) ?? []
  }

  func record(_ prompt: String) {
    let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    if entries.last != trimmed {
      entries.append(trimmed)
      if entries.count > Self.maxEntries {
        entries.removeFirst(entries.count - Self.maxEntries)
      }
      UserDefaults.standard.set(entries, forKey: Self.key)
    }
    position = nil
    draft = ""
  }

  func resetNavigation() {
    position = nil
    draft = ""
  }

  func previous(currentText: String) -> String? {
    guard !entries.isEmpty else { return nil }
    if let pos = position {
      guard pos > 0 else { return nil }
      position = pos - 1
      return entries[pos - 1]
    }
    draft = currentText
    position = entries.count - 1
    return entries[entries.count - 1]
  }

  func next() -> String? {
    guard let pos = position else { return nil }
    if pos + 1 < entries.count {
      position = pos + 1
      return entries[pos + 1]
    }
    position = nil
    return draft
  }
}

// MARK: - Multiline Growing Composer NSTextView (Return submits, Shift+Return newline, Up/Down history)

final class ComposerTextView: NSTextView {
  var placeholderString: String = "" { didSet { if placeholderString != oldValue { needsDisplay = true } } }
  var onSubmit: (() -> Void)?
  var onCancel: (() -> Void)?
  var onHistoryPrevious: (() -> Void)?
  var onHistoryNext: (() -> Void)?

  override func draw(_ dirtyRect: NSRect) {
    super.draw(dirtyRect)
    if string.isEmpty && !placeholderString.isEmpty {
      let attrs: [NSAttributedString.Key: Any] = [
        .font: font ?? NSFont.systemFont(ofSize: 13.5),
        .foregroundColor: NSColor.placeholderTextColor,
      ]
      (placeholderString as NSString).draw(at: NSPoint(x: 2, y: textContainerInset.height), withAttributes: attrs)
    }
  }

  override func keyDown(with event: NSEvent) {
    switch event.keyCode {
    case 36, 76:  // Return / keypad Enter
      if event.modifierFlags.contains(.shift) {
        insertNewline(nil)
      } else {
        onSubmit?()
      }
    case 53:  // Escape
      onCancel?()
    case 126:  // Up arrow (navigate history when on first line or empty)
      let sel = selectedRange()
      let prefix = (string as NSString).substring(to: min(sel.location, (string as NSString).length))
      if !prefix.contains("\n") {
        onHistoryPrevious?()
      } else {
        super.keyDown(with: event)
      }
    case 125:  // Down arrow (navigate history when on last line or empty)
      let sel = selectedRange()
      let suffix = (string as NSString).substring(from: min(sel.location + sel.length, (string as NSString).length))
      if !suffix.contains("\n") {
        onHistoryNext?()
      } else {
        super.keyDown(with: event)
      }
    default:
      super.keyDown(with: event)
    }
  }
}

// MARK: - Voice Waveform Meter & Synthesized Voice Chimes

final class LevelMeter: NSView {
  private let bars = (0..<4).map { _ in CALayer() }
  private static let weights: [CGFloat] = [0.72, 1, 0.92, 0.65]
  private var resting = true
  private var lastLoud: TimeInterval = 0

  override init(frame: NSRect) {
    super.init(frame: frame)
    layer = CALayer()
    wantsLayer = true
    for (index, bar) in bars.enumerated() {
      bar.cornerRadius = 1
      bar.bounds = CGRect(x: 0, y: 0, width: 2, height: 3)
      bar.position = CGPoint(x: 1 + CGFloat(index) * 4, y: 7)
      bar.backgroundColor = truhubBlue.withAlphaComponent(0.55).cgColor
      layer?.addSublayer(bar)
    }
  }
  required init?(coder: NSCoder) { fatalError() }

  func level(_ value: CGFloat) {
    let now = CACurrentMediaTime()
    if value > 0.04 {
      lastLoud = now
      resting = false
      CATransaction.begin()
      CATransaction.setAnimationDuration(0.055)
      for (index, bar) in bars.enumerated() {
        bar.bounds.size.height = 3 + 11 * min(1, value * Self.weights[index] * 1.45)
        bar.backgroundColor = truhubBlue.cgColor
      }
      CATransaction.commit()
    } else if !resting && now - lastLoud > 0.22 {
      rest()
    }
  }

  func rest() {
    guard !resting else { return }
    resting = true
    CATransaction.begin()
    CATransaction.setAnimationDuration(0.18)
    CATransaction.setAnimationTimingFunction(CAMediaTimingFunction(controlPoints: 0.16, 1, 0.3, 1))
    for bar in bars {
      bar.bounds.size.height = 3
      bar.backgroundColor = truhubBlue.withAlphaComponent(0.55).cgColor
    }
    CATransaction.commit()
  }
}

/// Synthesizes crisp, short macOS-style start/end voice chimes in memory (zero external asset files).
final class VoiceSounds {
  static let shared = VoiceSounds()
  private var player: AVAudioPlayer?
  private lazy var startWav: Data = VoiceSounds.makeChime(notes: [(523.25, 0.0, 0.11), (659.25, 0.06, 0.16)])
  private lazy var endWav: Data = VoiceSounds.makeChime(notes: [(659.25, 0.0, 0.10), (493.88, 0.06, 0.15)])

  func playStart() { play(startWav) }
  func playEnd() { play(endWav) }

  private func play(_ data: Data) {
    DispatchQueue.global(qos: .userInteractive).async { [weak self] in
      guard let p = try? AVAudioPlayer(data: data) else { return }
      p.volume = 0.28
      p.prepareToPlay()
      p.play()
      self?.player = p
    }
  }

  private static func makeChime(notes: [(freq: Double, start: Double, dur: Double)]) -> Data {
    let sampleRate = 48_000
    let totalDur = notes.map { $0.start + $0.dur }.max() ?? 0.22
    let count = Int(Double(sampleRate) * totalDur)
    var samples = [Int16](repeating: 0, count: count)
    for i in 0..<count {
      let t = Double(i) / Double(sampleRate)
      var val = 0.0
      for note in notes where t >= note.start && t <= note.start + note.dur {
        let local = t - note.start
        let env = sin(.pi * min(1, local / 0.012) * 0.5) * exp(-local * 14.0)
        val += env * (0.75 * sin(2 * .pi * note.freq * local) + 0.25 * sin(4 * .pi * note.freq * local))
      }
      samples[i] = Int16(max(-32767, min(32767, val * 18000)))
    }
    var data = Data()
    func append<T>(_ value: T) {
      var v = value
      withUnsafeBytes(of: &v) { data.append(contentsOf: $0) }
    }
    let dataSize = UInt32(count * 2)
    data.append("RIFF".data(using: .ascii)!)
    append(UInt32(36 + dataSize).littleEndian)
    data.append("WAVEfmt ".data(using: .ascii)!)
    append(UInt32(16).littleEndian)
    append(UInt16(1).littleEndian)
    append(UInt16(1).littleEndian)
    append(UInt32(sampleRate).littleEndian)
    append(UInt32(sampleRate * 2).littleEndian)
    append(UInt16(2).littleEndian)
    append(UInt16(16).littleEndian)
    data.append("data".data(using: .ascii)!)
    append(dataSize.littleEndian)
    samples.withUnsafeBufferPointer { buf in
      data.append(UnsafeBufferPointer(start: UnsafeRawPointer(buf.baseAddress)?.assumingMemoryBound(to: UInt8.self), count: Int(dataSize)))
    }
    return data
  }
}

// MARK: - FFT SpeechEnvelope (Accelerate/vDSP adaptive noise floor + voice band energy)

final class SpeechEnvelope {
  private var noiseFloor: Float = 0.015
  private var smoothed: Float = 0

  func reset() {
    noiseFloor = 0.015
    smoothed = 0
  }

  func process(_ buffer: AVAudioPCMBuffer) -> CGFloat {
    guard let samples = buffer.floatChannelData?[0] else { return 0 }
    let count = Int(buffer.frameLength)
    guard count >= 256 else { return 0 }

    let n = 1 << Int(floor(log2(Double(min(count, 2048)))))
    let half = n / 2
    guard let setup = vDSP_create_fftsetup(vDSP_Length(log2(Float(n))), FFTRadix(kFFTRadix2)) else {
      return 0
    }
    defer { vDSP_destroy_fftsetup(setup) }

    var window = [Float](repeating: 0, count: n)
    vDSP_hann_window(&window, vDSP_Length(n), Int32(vDSP_HANN_NORM))
    var windowed = [Float](repeating: 0, count: n)
    vDSP_vmul(samples, 1, window, 1, &windowed, 1, vDSP_Length(n))

    var real = [Float](repeating: 0, count: half)
    var imag = [Float](repeating: 0, count: half)
    var magnitudes = [Float](repeating: 0, count: half)
    real.withUnsafeMutableBufferPointer { rBuf in
      imag.withUnsafeMutableBufferPointer { iBuf in
        var split = DSPSplitComplex(realp: rBuf.baseAddress!, imagp: iBuf.baseAddress!)
        windowed.withUnsafeBytes { raw in
          let typed = raw.bindMemory(to: DSPComplex.self)
          vDSP_ctoz(typed.baseAddress!, 2, &split, 1, vDSP_Length(half))
        }
        vDSP_fft_zrip(setup, &split, 1, vDSP_Length(log2(Float(n))), FFTDirection(FFT_FORWARD))
        vDSP_zvmags(&split, 1, &magnitudes, 1, vDSP_Length(half))
      }
    }

    // Speech band (~120 Hz .. 3400 Hz)
    let sr = Float(buffer.format.sampleRate)
    let binHz = sr / Float(n)
    let lo = max(1, Int(120 / binHz))
    let hi = min(half - 1, Int(3400 / binHz))
    guard hi > lo else { return 0 }
    var bandEnergy: Float = 0
    for i in lo...hi { bandEnergy += sqrt(magnitudes[i]) }
    let avg = bandEnergy / Float(hi - lo + 1) / Float(n) * 14.0

    // Adaptive noise floor (rises slowly during silence, falls faster when quieter)
    if avg < noiseFloor {
      noiseFloor = noiseFloor * 0.88 + avg * 0.12
    } else if avg < noiseFloor * 1.8 {
      noiseFloor = noiseFloor * 0.992 + avg * 0.008
    }

    let above = max(0, avg - noiseFloor * 1.35)
    let normalized = min(1.0, above * 4.5)
    let alpha: Float = normalized > smoothed ? 0.55 : 0.22
    smoothed += (normalized - smoothed) * alpha
    return CGFloat(smoothed)
  }
}

// MARK: - Mission Control Detector (`ComposerOverview` parity)

final class MissionControlMonitor {
  private var hiddenForMissionControl = false
  private var timer: Timer?

  func start() {
    guard timer == nil else { return }
    timer = Timer.scheduledTimer(withTimeInterval: 0.35, repeats: true) { [weak self] _ in
      self?.check()
    }
  }

  private func check() {
    let active = isMissionControlOpen()
    if active != hiddenForMissionControl {
      hiddenForMissionControl = active
      launcher.setMissionControlHidden(active)
    }
  }

  private func isMissionControlOpen() -> Bool {
    guard let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] else {
      return false
    }
    let mainW = CGDisplayBounds(CGMainDisplayID()).width
    for w in windows {
      guard (w[kCGWindowLayer as String] as? Int) == 14,
        let owner = w[kCGWindowOwnerName as String] as? String,
        owner == "WindowManager" || owner == "Dock",
        let dict = w[kCGWindowBounds as String] as? NSDictionary,
        let rect = CGRect(dictionaryRepresentation: dict),
        rect.width >= mainW * 0.9, rect.minY <= 40, rect.height > 20, rect.height < 400
      else { continue }
      return true
    }
    return false
  }
}

let missionControlMonitor = MissionControlMonitor()

// MARK: - Launcher Pill

final class Launcher: NSObject, NSTextViewDelegate {
  static let compactHeight: CGFloat = 36
  static let activityHeight: CGFloat = 38
  static let composerMinHeight: CGFloat = 44
  static let composerMaxEditorHeight: CGFloat = 116
  static let composerWidth: CGFloat = 429
  static let shadowBleed: CGFloat = 28
  static let listeningMinWidth: CGFloat = 108
  static let listeningMaxWidth: CGFloat = 220
  static let cardMaxHeight: CGFloat = 110
  private static let morphSeconds: TimeInterval = 0.2

  private static let font = NSFont.systemFont(ofSize: 12.5, weight: .medium)
  private static let composerFont = NSFont.systemFont(ofSize: 13.5)

  private lazy var shadowPanel: NSPanel = {
    let p = overlayPanel(frame: NSRect(x: 0, y: 0, width: 200, height: 80), levelOffset: 1)
    p.isExcludedFromWindowsMenu = true
    p.setAccessibilityHidden(true)
    p.contentView = shadowView
    return p
  }()
  private let shadowView = GlassShadowView()

  /// Where a reply in words hangs, in global top-left points: below the pill's left end when the pill
  /// is on the display in use, else near the top centre of that display.
  var replyAnchor: CGPoint {
    let bounds = activeDisplay().bounds
    if panel.isVisible {
      let frame = panel.frame
      let primaryHeight = CGDisplayBounds(CGMainDisplayID()).height
      if bounds.contains(CGPoint(x: frame.midX, y: primaryHeight - frame.midY)) {
        return CGPoint(x: frame.minX + 4, y: primaryHeight - frame.minY - 6)
      }
    }
    return CGPoint(x: bounds.midX, y: bounds.minY + 64)
  }

  private lazy var panel: KeyPanel = {
    let panel = KeyPanel(
      contentRect: NSRect(x: 0, y: 0, width: 240, height: Self.compactHeight),
      styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = false  // Rendered by sibling shadowPanel
    panel.animationBehavior = .none
    panel.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.popUpMenuWindow)) + 2)
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
    panel.hidesOnDeactivate = false
    panel.isFloatingPanel = true
    panel.becomesKeyOnlyIfNeeded = true
    panel.acceptsMouseMovedEvents = true
    panel.isExcludedFromWindowsMenu = true
    panel.contentView = stack
    return panel
  }()

  private let stack = PillStack()
  private let background = PillBackground()
  private let card = PillBackground()
  private let answerScroll = NSScrollView()
  private let answerView = NSTextView()
  private var answer: [Character] = []
  private var answerShown = 0
  private var typingTimer: Timer?
  private let showAnswer = PillButton(symbol: "")
  private var answerExpanded = false
  /// The mic shrank the composer, so turning the mic off brings it back.
  private var collapsedForVoice = false
  private var morph: (from: NSSize, start: TimeInterval)?
  private var morphTimer: Timer?

  private let blossom = BlossomView(frame: NSRect(x: 0, y: 0, width: 24, height: 24))
  private let badge = NSImageView()
  private let label = NSTextField(labelWithString: "")
  private let divider = NSView()
  private let meter = LevelMeter(frame: NSRect(x: 0, y: 0, width: 14, height: 14))
  private let streamBadge = ScreenStreamBadge(frame: NSRect(x: 0, y: 0, width: 16, height: 14))
  /// Says where the audio goes for as long as it goes there.
  private let liveBadge = NSTextField(labelWithString: "To Google")
  private let editorScroll = NSScrollView()
  private let editor = ComposerTextView()
  private let mic = PillButton(symbol: "mic.fill")
  private let send = PillButton(symbol: "arrow.up")
  private let stop = PillButton(symbol: "stop")
  private let close = PillButton(symbol: "xmark")
  let history = LauncherHistory()
  var screenLock = ScreenLock()

  /// Tandem's live session listens: it gets every change of the words and decides what they mean.
  /// Its pill is one size and stays up.
  var sessionVoice = false {
    didSet {
      guard sessionVoice != oldValue else { return }
      if sessionVoice {
        present(anchorAgain: !panel.isVisible)
        reportListening()
        return
      }
      call.close()
      letGoOfControl()
      // Asleep, nobody was meant to hear what is said next.
      if listening && sessionMood.sleeping { stopListening() }
      if panel.isVisible {
        layout()
        if !composing && !listening && !working { fadeOut(after: 0) }
      }
    }
  }
  /// What only the server knows about the session: whether it sleeps, and whether an approval waits.
  var sessionMood = (sleeping: false, asking: false) {
    didSet {
      guard sessionMood != oldValue else { return }
      if panel.isVisible { layout() }
      guard sessionMood.sleeping != oldValue.sleeping, listening else { return }
      frameStreamer.setListening(!asleep)
      resetHeard()
      // What was said while it slept must not reach the session with the first words after it.
      if !asleep, !call.joined { openMicrophone() }
      reportListening()
    }
  }
  /// The microphone is open, but the session takes no words.
  var asleep: Bool { sessionVoice && listening && sessionMood.sleeping }
  /// Push-to-talk: `armed` keeps what is said during the second that tells a hold from a press.
  enum Talk { case none, armed, holding }
  private(set) var talk = Talk.none
  private(set) var pushToTalk = false
  /// Control was let go, and the last words are still on their way.
  private(set) var closing = false
  private var microphoneTurn = 0
  private var speechParts = SpeechParts()
  /// The orchestrator on our cluster, which hears and decides while it is there (TandemCallPill.swift).
  let call = TandemCall()
  var callAsked = false
  /// The call that was another account's when that changed.
  var othersCall = ""
  /// The Mac hears again what a call that ended left.
  var isCatchingUp: Bool { listener.catchUp.isOn }
  private(set) var lastLoud: TimeInterval = 0
  let sessionMark = SessionPillMark()
  private var hearingGate = HearingGate()
  private var sessionState: SessionPillState {
    SessionPillState(
      listening: listening, sleeping: asleep, working: working,
      asking: sessionMood.asking, failed: failed && !listening, toGoogle: liveListening, status: status)
  }

  private var failed = false {
    didSet { if !failed && oldValue { tandemCards.clear("problem") } }
  }
  private var draggingPill = false
  private var layoutDeferredDuringDrag = false
  private var hoveringPill = false
  private var hiddenForMissionControl = false
  private var passthroughActive = false

  private var top: CGPoint?
  private var pinned: CGPoint?
  private var placing = false
  private var snapGeneration = 0
  private var generation = 0
  private(set) var composing = false
  private var status = ""
  private var working = false

  let listener = Listener()
  private(set) var listening = false {
    didSet {
      frameStreamer.setListening(listening && !asleep)
      if listening != oldValue { reportListening() }
    }
  }
  /// Frames a second configured for the click finder's listening stream (0 when off or unset).
  var streamFps = 0 {
    didSet {
      if streamFps != oldValue, listening, panel.isVisible { layout() }
    }
  }
  private var streamingFrames: Bool {
    listening && streamFps > 0 && CGPreflightScreenCaptureAccess()
  }
  private var endpointer = VoiceEndpointer(careful: false)
  private var realtimeActive = false
  private var sentTranscript = ""
  var realtimeEndpointer = RealtimeVoiceEndpointer()
  private var unacked: [String: (payload: [String: Any], sentAt: TimeInterval, attempts: Int)] = [:]
  private var endpointTimer: Timer?
  private var toldStillTalking: TimeInterval = 0
  /// The server's "Wait for finished sentences" setting; it applies from the next time listening starts.
  var carefulVoice = false
  /// The server's "Real-time voice (experimental)" setting; applies from the next time listening starts.
  var realtimeVoice = false
  /// The server's voice setting: `apple`, or a live voice provider such as `gemini_live`.
  var voiceProvider = "apple"
  private let live = LiveVoiceController()
  /// Listening through the live provider rather than on this Mac.
  private var liveListening = false
  private var heardText = ""
  private var previousApp: NSRunningApplication?
  private var lastBackgroundCursor: NSCursor?

  override init() {
    super.init()
    label.font = Self.font
    label.textColor = .labelColor
    label.lineBreakMode = .byTruncatingTail

    editor.font = Self.composerFont
    editor.textColor = .labelColor
    editor.insertionPointColor = truhubBlue
    editor.drawsBackground = false
    editor.isRichText = false
    editor.isVerticallyResizable = true
    editor.isHorizontallyResizable = false
    editor.textContainer?.widthTracksTextView = true
    editor.textContainer?.lineFragmentPadding = 2
    editor.textContainerInset = NSSize(width: 0, height: 4)
    editor.delegate = self
    editor.onSubmit = { [weak self] in self?.submit() }
    editor.onCancel = { [weak self] in self?.handleEscapeInEditor() }
    editor.onHistoryPrevious = { [weak self] in self?.recallPreviousPrompt() }
    editor.onHistoryNext = { [weak self] in self?.recallNextPrompt() }

    editorScroll.documentView = editor
    editorScroll.drawsBackground = false
    editorScroll.hasVerticalScroller = true
    editorScroll.autohidesScrollers = true
    editorScroll.scrollerStyle = .overlay

    liveBadge.font = NSFont.systemFont(ofSize: 10, weight: .semibold)
    liveBadge.textColor = truhubBlue
    liveBadge.toolTip = "Your voice is sent to Google while the mic is on"

    divider.wantsLayer = true
    divider.layer?.backgroundColor = NSColor.separatorColor.cgColor

    mic.action = { [weak self] in self?.toggleListening() }
    send.style = .accent
    send.action = { [weak self] in self?.submit() }
    stop.style = .danger
    stop.action = { requestStop("button") }
    stop.toolTip = "Stop agent (⌘⇧., ⌃⌥⎋, or ⎋⎋)"
    close.style = .bare
    close.action = { [weak self] in self?.dismiss() }
    close.toolTip = "Hide Tandem (⌥Space)"

    for view in [blossom, sessionMark, badge, label, divider, meter, streamBadge, liveBadge, editorScroll, mic, send, stop, close] as [NSView] {
      background.addContentSubview(view)
    }
    let handleDragState: (Bool) -> Void = { [weak self] dragging in
      guard let self else { return }
      self.draggingPill = dragging
      if dragging {
        self.snapGeneration += 1
        self.placing = false
        PrivateAPI.shared.setBackgroundCursor(.closedHand)
      } else {
        if self.layoutDeferredDuringDrag {
          self.layoutDeferredDuringDrag = false
          self.layout()
        }
        self.snapToTopRailIfClose()
        PrivateAPI.shared.setBackgroundCursor(.arrow)
      }
    }
    let handleDragMove: (NSPoint) -> Void = { [weak self] origin in
      self?.dragMoved(to: origin)
    }
    background.onReset = { [weak self] in self?.place(at: nil) }
    background.onDragStateChanged = handleDragState
    background.onDragMove = handleDragMove
    card.onReset = { [weak self] in self?.place(at: nil) }
    card.onDragStateChanged = handleDragState
    card.onDragMove = handleDragMove

    answerView.isEditable = false
    answerView.isSelectable = true
    answerView.drawsBackground = false
    answerView.font = Self.composerFont
    answerView.textColor = .labelColor
    answerView.textContainerInset = .zero
    answerView.textContainer?.lineFragmentPadding = 0
    answerView.isVerticallyResizable = true
    answerView.isHorizontallyResizable = false
    answerView.textContainer?.widthTracksTextView = true
    answerScroll.documentView = answerView
    answerScroll.drawsBackground = false
    answerScroll.hasVerticalScroller = true
    answerScroll.autohidesScrollers = true
    answerScroll.scrollerStyle = .overlay
    card.addContentSubview(answerScroll)
    showAnswer.action = { [weak self] in
      guard let self else { return }
      self.answerExpanded.toggle()
      self.answerView.scroll(.zero)
      self.layout()
    }
    card.addContentSubview(showAnswer)
    background.onClick = { [weak self] in
      guard let self, !self.composing else { return false }
      if self.sessionVoice, !self.listening {
        self.toggleListening()
        return true
      }
      self.morphing { self.summon() }
      return true
    }

    stack.addSubview(background)
    stack.addSubview(card)

    NotificationCenter.default.addObserver(
      forName: NSWindow.didMoveNotification, object: panel, queue: .main
    ) { [weak self] _ in self?.userMoved() }
    NotificationCenter.default.addObserver(
      forName: NSWindow.didResignKeyNotification, object: panel, queue: .main
    ) { [weak self] _ in
      guard let self, self.composing, self.listening, !self.typed else { return }
      self.collapse()
    }

    pointerHover.addObserver { [weak self] p in self?.updateBackgroundHoverCursor(at: p) }
  }

  /// Window numbers owned by the launcher (pill + sibling shadow panel), excluded from capture & passthrough.
  var ownWindowNumbers: [Int] {
    var ids: [Int] = []
    if panel.isVisible { ids.append(panel.windowNumber) }
    if shadowPanel.isVisible { ids.append(shadowPanel.windowNumber) }
    return ids
  }

  var windowNumber: Int { panel.isVisible ? panel.windowNumber : 0 }
  var hasKeyboard: Bool { panel.isKeyWindow }
  var isUp: Bool { panel.isVisible && panel.alphaValue > 0 }

  /// Global top-left display center + radius of the Metal Blossom orb (CursorDock anchor).
  var blossomGlobalAnchor: (center: CGPoint, radius: CGFloat)? {
    guard panel.isVisible, !hiddenForMissionControl else { return nil }
    let inPanel = blossom.convert(
      NSPoint(x: blossom.bounds.midX, y: blossom.bounds.midY), to: nil)
    let onScreen = panel.convertPoint(toScreen: inPanel)
    let mainH = CGDisplayBounds(CGMainDisplayID()).height
    return (CGPoint(x: onScreen.x, y: mainH - onScreen.y), blossom.bounds.width * 0.5)
  }

  func blossomCrossing(delta: CGPoint, reveal: Double, active: Bool) {
    blossom.setCrossing(delta: delta, reveal: reveal, active: active)
  }

  /// Toggles click-through on the pill + shadow panel so agent clicks pass straight underneath.
  func setPointerPassthrough(_ on: Bool) {
    passthroughActive = on
    panel.ignoresMouseEvents = on
    shadowPanel.ignoresMouseEvents = true
  }

  /// Cursor shape appropriate if the user's cursor is parked or hovering over the pill.
  func cursorShape(at globalPoint: CGPoint) -> NSCursor {
    guard panel.isVisible, !passthroughActive else { return .arrow }
    if draggingPill { return .closedHand }
    let cocoa = cocoaPoint(globalPoint)
    guard panel.frame.contains(cocoa) else { return .arrow }
    let inWin = panel.convertPoint(fromScreen: cocoa)
    let inEditor = editorScroll.convert(inWin, from: nil)
    if composing && !editorScroll.isHidden && editorScroll.bounds.contains(inEditor) {
      return .iBeam
    }
    return .arrow
  }

  private func updateBackgroundHoverCursor(at globalPoint: CGPoint) {
    guard panel.isVisible, !pointer.isHeld, !passthroughActive else { return }
    let cocoa = cocoaPoint(globalPoint)
    let inside = panel.frame.contains(cocoa)
    if inside != hoveringPill {
      hoveringPill = inside
      if !composing && !draggingPill { layout() }
    }
    if inside {
      let desired = cursorShape(at: globalPoint)
      if desired !== lastBackgroundCursor {
        lastBackgroundCursor = desired
        PrivateAPI.shared.setBackgroundCursor(desired)
      }
    } else if lastBackgroundCursor != nil {
      lastBackgroundCursor = nil
      PrivateAPI.shared.setBackgroundCursor(.arrow)
    }
  }

  func setMissionControlHidden(_ hidden: Bool) {
    hiddenForMissionControl = hidden
    tandemCards.setHidden(hidden)
    if hidden {
      panel.orderOut(nil)
      shadowPanel.orderOut(nil)
    } else if composing || working || listening || sessionVoice || !answer.isEmpty {
      shadowPanel.orderFrontRegardless()
      panel.orderFrontRegardless()
    }
  }

  // MARK: Showing & Lifecycle

  func toggle() {
    if composing && panel.isKeyWindow { dismiss() } else { summon() }
  }

  func summon() {
    if !composing {
      previousApp = NSWorkspace.shared.frontmostApplication
      reply(["event": "opened"])
    }
    composing = true
    collapsedForVoice = false
    history.resetNavigation()
    present(anchorAgain: !panel.isVisible)
    panel.makeKeyAndOrderFront(nil)
    panel.makeFirstResponder(editor)
  }

  func dismiss() {
    hush()
    reply(["event": "closed"])
    clearAnswer()
    composing = false
    collapsedForVoice = false
    editor.string = ""
    history.resetNavigation()
    giveBackKeyboard()
    if working || listening || sessionVoice { layout() } else { fadeOut(after: 0) }
  }

  func agentWorking(_ words: String) {
    working = true
    failed = false
    status = words
    blossom.setState(voice: listening, thinking: true, speech: 0)
    present(anchorAgain: !panel.isVisible)
  }

  func say(_ words: String) {
    guard words != status else { return }
    status = words
    if panel.isVisible {
      // Subtle TitleShimmer cross-fade on activity updates.
      let fade = CATransition()
      fade.duration = 0.14
      label.layer?.add(fade, forKey: "shimmer")
      layout()
    }
  }

  func agentFinished(_ word: String) {
    working = false
    failed = word == "Failed"
    status = word
    blossom.setState(voice: listening, thinking: false, speech: 0)
    guard panel.isVisible else { return }
    layout()
    // An answer in the pill's line needs time to be read; a bare "Done" does not.
    let answered = !["Done", "Stopped", "Failed", "Mic off", ""].contains(word)
    if !composing && !listening && answer.isEmpty { fadeOut(after: answered ? 10 : 2.5) }
  }

  func problem(_ text: String) {
    status = text
    failed = true
    present(anchorAgain: !panel.isVisible)
    // The session's pill says only "Problem", so the reason goes in a card by the cursor.
    if sessionVoice { tandemCards.tell(text, id: "problem") }
  }

  private func present(anchorAgain: Bool) {
    guard !hiddenForMissionControl else { return }
    generation += 1
    if anchorAgain {
      let screen = screenUnderPointer()
      top = pinned.map { spot($0, on: screen) } ?? topRailCenter(on: screen)
    }
    let appearing = !panel.isVisible || panel.alphaValue < 1
    layout()
    shadowPanel.orderFrontRegardless()
    panel.orderFrontRegardless()
    captureEngine.refreshFilter()
    guard appearing else { return }
    shadowPanel.alphaValue = 0
    panel.alphaValue = 0
    NSAnimationContext.runAnimationGroup { context in
      context.duration = 0.18
      context.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1.12, 0.36, 1)
      panel.animator().alphaValue = 1
      shadowPanel.animator().alphaValue = 1
    }
  }

  private func fadeOut(after delay: TimeInterval) {
    generation += 1
    let mine = generation
    DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [self] in
      guard generation == mine, !composing, !listening, !working, !sessionVoice, answer.isEmpty else { return }
      NSAnimationContext.runAnimationGroup({ context in
        context.duration = delay == 0 ? 0.14 : 0.3
        context.timingFunction = CAMediaTimingFunction(controlPoints: 0.4, 0, 1, 1)
        panel.animator().alphaValue = 0
        shadowPanel.animator().alphaValue = 0
      }) { [self] in
        if generation == mine {
          panel.orderOut(nil)
          shadowPanel.orderOut(nil)
          captureEngine.refreshFilter()
        }
      }
    }
  }

  private func giveBackKeyboard() {
    guard panel.isKeyWindow else { return }
    let app = previousApp ?? NSWorkspace.shared.frontmostApplication
    if let app, app.processIdentifier != getpid() { app.activate() }
  }

  private var typed: Bool { !editor.string.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

  /// Shrinks the composer to the listening pill; listening carries on.
  private func collapse() {
    morphing {
      composing = false
      collapsedForVoice = true
      editor.string = ""
      history.resetNavigation()
      panel.makeFirstResponder(nil)
      giveBackKeyboard()
      layout()
    }
  }

  private func restoreComposer() {
    guard collapsedForVoice else { return }
    collapsedForVoice = false
    composing = true
  }

  /// Runs `change` with the pill springing from its current size to the one it lays out.
  private func morphing(_ change: () -> Void) {
    if panel.isVisible && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
      morph = (background.frame.size, CACurrentMediaTime())
      morphTimer?.invalidate()
      morphTimer = Timer.scheduledTimer(withTimeInterval: 1.0 / 120, repeats: true) { [weak self] timer in
        guard let self else { return timer.invalidate() }
        if let morph = self.morph, CACurrentMediaTime() - morph.start >= Self.morphSeconds {
          self.morph = nil
          timer.invalidate()
        }
        self.layout()
      }
    }
    change()
  }

  private func morphed(_ target: NSSize) -> NSSize {
    guard let morph else { return target }
    let t = min(1, (CACurrentMediaTime() - morph.start) / Self.morphSeconds) - 1
    let spring = 1 + 1.8 * t * t * t + 0.8 * t * t  // ease out with a slight overshoot
    return NSSize(
      width: morph.from.width + (target.width - morph.from.width) * spring,
      height: morph.from.height + (target.height - morph.from.height) * spring)
  }

  // MARK: Layout

  private func measureEditorHeight(width: CGFloat) -> CGFloat {
    guard let container = editor.textContainer, let lm = editor.layoutManager else { return 22 }
    container.containerSize = NSSize(width: max(40, width), height: .greatestFiniteMagnitude)
    lm.ensureLayout(for: container)
    let used = ceil(lm.usedRect(for: container).height) + 8
    return min(Self.composerMaxEditorHeight - 16, max(24, used))
  }

  private func layout() {
    // Never fight the user's pointer by rewriting panel.frame while a drag is active.
    if draggingPill {
      layoutDeferredDuringDrag = true
      return
    }
    let big = composing
    let session = sessionVoice && !big ? sessionState : nil
    let failed = session?.failed ?? self.failed
    let done = !working && status == "Done"
    let stopped = !working && status == "Stopped"
    // While listening, the pill still shows what it is working on or its answer until new words arrive.
    let saysSomething = !status.isEmpty && !done && !stopped
    let shownStatus =
      session != nil ? session!.words : listening && !composing && heardText.isEmpty
      ? (saysSomething && status != "Listening" ? status : "") : listening ? heardText : status
    let font = big ? Self.composerFont : Self.font
    func width(_ text: String) -> CGFloat {
      text.isEmpty ? 0 : ceil((text as NSString).size(withAttributes: [.font: font]).width) + 8
    }

    // Right-side buttons
    var right: [PillButton] = []
    // Careful listening waits for a pause; the send button sends what was said right away.
    let sayable = listening && endpointer.careful && !heardText.isEmpty
    if session != nil {
      right = [mic]
    } else if big {
      if working {
        right = typed ? [stop, send] : sayable ? [stop, send, mic] : [stop, mic]
      } else {
        right = typed || sayable ? [send, mic] : [close, mic]
      }
    } else if working {
      right = listening ? (sayable ? [stop, send, mic] : [stop, mic]) : (hoveringPill ? [close, stop] : [stop])
    } else if listening {
      right = (hoveringPill ? [close] : []) + (sayable ? [send] : []) + [mic]
    } else if !answer.isEmpty || hoveringPill {
      right = [close]
    }

    let inset: CGFloat = big ? 8 : 5
    let gap: CGFloat = 6
    func side(_ button: PillButton) -> CGFloat {
      session != nil ? SessionPillMark.side : big ? (button === close ? 24 : 28) : 24
    }
    let buttonsWidth = right.reduce(0) { $0 + side($1) } + gap * CGFloat(max(0, right.count - 1))

    let blossomSize: CGFloat = session != nil ? SessionPillMark.side : big ? 26 : 22
    let left: CGFloat = session != nil ? inset : big ? 10 : 8
    let textLeft = left + blossomSize + (big ? 10 : 8)
    let badgeName: String? = session != nil ? nil : failed ? "exclamationmark.triangle.fill" : done ? "checkmark.circle.fill"
      : stopped ? "stop.circle.fill" : nil
    let badgeWidth: CGFloat = badgeName == nil ? 0 : 14 + 5
    let showsMeter = listening && session == nil
    let showsStream = streamingFrames && session == nil
    let showsLive = liveListening && session == nil
    let meterWidth: CGFloat = showsMeter ? 14 + 8 : 0
    let streamWidth: CGFloat = showsStream ? 16 + 6 : 0

    let liveWidth: CGFloat = showsLive ? ceil(liveBadge.intrinsicContentSize.width) + 6 : 0

    let targetWidth: CGFloat =
      session != nil
      ? SessionPillState.width
      : big
      ? Self.composerWidth
      : listening
        ? min(Self.listeningMaxWidth + liveWidth, max(Self.listeningMinWidth, textLeft + meterWidth + streamWidth + liveWidth + badgeWidth
          + width(shownStatus) + (shownStatus.isEmpty ? 0 : 10) + buttonsWidth + inset))
        : min(320, max(120, textLeft + meterWidth + streamWidth + badgeWidth + width(shownStatus)
          + (right.isEmpty ? 12 : 10 + buttonsWidth + inset)))

    // Compute multiline height when composing
    let prefixWidth: CGFloat = big && !(typed || listening || shownStatus.isEmpty) ? min(width(shownStatus), 130) : 0
    var textRight = right.isEmpty ? targetWidth - 12 : (targetWidth - inset - buttonsWidth - 8)
    let editorLeft = textLeft + meterWidth + streamWidth + liveWidth + (badgeName != nil && !typed ? badgeWidth : 0)
      + (prefixWidth > 0 ? prefixWidth + 17 : 0)
    let editorW = max(80, textRight - editorLeft)
    let editorH = big ? measureEditorHeight(width: editorW) : 0
    let targetHeight: CGFloat = big
      ? max(Self.composerMinHeight, min(Self.composerMaxEditorHeight, editorH + 18))
      : (working && session == nil ? Self.activityHeight : Self.compactHeight)
    let size = morphed(NSSize(width: targetWidth, height: targetHeight))
    let w = size.width
    let h = size.height
    textRight += w - targetWidth

    var x = w - inset
    for button in [mic, send, stop, close] { button.isHidden = !right.contains { $0 === button } }
    for button in right {
      let size = side(button)
      x -= size
      button.frame = NSRect(x: x, y: (h - size) / 2, width: size, height: size)
      x -= gap
    }

    blossom.frame = NSRect(x: left, y: (h - blossomSize) / 2, width: blossomSize, height: blossomSize)
    // The composer shows the logo too, so the pill's face doesn't change as it opens.
    blossom.isHidden = sessionVoice
    sessionMark.isHidden = !sessionVoice
    if sessionVoice {
      let state = sessionState
      sessionMark.frame = SessionPillMark.frame(aroundDisc: blossom.frame)
      sessionMark.mark = big && state.mark == .stop ? .logo : state.mark
      sessionMark.streaming = streamingFrames
      sessionMark.onCall = call.live && listening
      sessionMark.toolTip = streamingFrames ? "Sending screen frames to click finder" : nil
      if !listening || state.sleeping { sessionMark.hearing = false }
    }
    if session?.mark == .stop {
      stop.isHidden = false
      stop.frame = blossom.frame
    }
    stop.style = session == nil ? .danger : .inverse
    mic.symbol = session?.mic == .crossed ? "mic.slash.fill" : "mic.fill"
    mic.style = session.map { $0.mic == .open } ?? listening ? .accent : .quiet
    mic.toolTip = asleep ? "Wake Tandem" : listening ? "Stop voice listening" : "Start voice listening"
    send.toolTip = working ? "Stop current step and steer (↩)" : "Send (↩, ⇧↩ newline)"
    background.rim = failed ? .error : session != nil ? (session!.asking ? .asking : .outlined) : listening ? .listening : composing && panel.isKeyWindow ? .focused : .plain

    var cursor = textLeft
    meter.isHidden = !showsMeter
    if showsMeter {
      meter.frame = NSRect(x: cursor, y: (h - 14) / 2, width: 14, height: 14)
      cursor += 14 + 8
    } else {
      meter.rest()
    }
    streamBadge.isHidden = !showsStream
    if showsStream {
      streamBadge.frame = NSRect(x: cursor, y: (h - 14) / 2, width: 16, height: 14)
      cursor += 16 + 6
    }
    liveBadge.isHidden = !showsLive
    if showsLive {
      liveBadge.frame = NSRect(x: cursor, y: (h - 14) / 2, width: liveWidth - 6, height: 14)
      cursor += liveWidth
    }
    badge.isHidden = badgeName == nil || (big && typed)
    if let badgeName, !badge.isHidden {
      let color = failed ? srgb(0xFF6B6B) : done ? srgb(0x34D399) : .secondaryLabelColor
      badge.image = symbolImage(badgeName, size: 13, weight: .medium, tint: color)
      badge.frame = NSRect(x: cursor, y: (h - 14) / 2, width: 14, height: 14)
      cursor += 14 + 5
    }

    label.font = font
    label.textColor = failed ? srgb(0xFF6B6B) : session?.dimmed ?? stopped ? .secondaryLabelColor : .labelColor
    label.stringValue = shownStatus
    let labelHeight = ceil(font.boundingRectForFont.height)
    if big {
      label.isHidden = prefixWidth == 0
      label.frame = NSRect(x: cursor, y: (h - labelHeight) / 2, width: prefixWidth, height: labelHeight)
      if prefixWidth > 0 { cursor += prefixWidth + 8 }
      divider.isHidden = prefixWidth == 0
      divider.frame = NSRect(x: cursor, y: (h - 14) / 2, width: 1, height: 14)
      if prefixWidth > 0 { cursor += 1 + 8 }
      editorScroll.isHidden = false
      editor.placeholderString = listening
        ? "Listening…"
        : working ? "Type to steer… (⌘⇧. to stop)" : done ? "Ask next…" : "Tell Tandem what to do…"
      let eW = max(60, textRight - cursor)
      editorScroll.frame = NSRect(x: cursor, y: (h - editorH) / 2, width: eW, height: editorH)
      editor.frame.size.width = editorScroll.contentSize.width
      editor.needsDisplay = true
    } else {
      label.isHidden = shownStatus.isEmpty
      divider.isHidden = true
      editorScroll.isHidden = true
      label.frame = NSRect(x: cursor, y: (h - labelHeight) / 2, width: max(0, textRight - cursor), height: labelHeight)
    }

    // Optional answer card hanging 8 pt below the pill
    let answering = answerShown > 0
    let cardWidth = Self.composerWidth
    let pad: CGFloat = 14
    var cardHeight: CGFloat = 0
    var overflows = false
    let linkHeight: CGFloat = 18
    if answering, let container = answerView.textContainer, let manager = answerView.layoutManager {
      container.containerSize = NSSize(width: cardWidth - pad * 2, height: .greatestFiniteMagnitude)
      manager.ensureLayout(for: container)
      let full = ceil(manager.usedRect(for: container).height) + pad * 2 - 4
      overflows = full > Self.cardMaxHeight
      if !overflows {
        cardHeight = full
      } else if answerExpanded {
        let room = (panel.screen ?? screenUnderPointer()).visibleFrame.height - h - 16
        cardHeight = min(full + linkHeight, room)
      } else {
        cardHeight = Self.cardMaxHeight
      }
    }
    card.isHidden = !answering
    let fullWidth = answering ? max(w, cardWidth) : w
    let fullHeight = answering ? h + 8 + cardHeight : h

    let anchor = top ?? topRailCenter(on: screenUnderPointer())
    var frame = NSRect(
      origin: cocoaPoint(CGPoint(x: anchor.x - fullWidth / 2, y: anchor.y + fullHeight)),
      size: NSSize(width: fullWidth, height: fullHeight))
    if let screen = NSScreen.screens.first(where: { $0.frame.intersects(frame) }) ?? panel.screen {
      let room = screen.visibleFrame.insetBy(dx: 4, dy: 4)
      frame.origin.x = min(max(frame.minX, room.minX), room.maxX - fullWidth)
      frame.origin.y = min(max(frame.minY, room.minY), room.maxY - fullHeight)
    }
    placing = true
    panel.setFrame(frame, display: true)
    placing = false

    stack.frame = NSRect(x: 0, y: 0, width: fullWidth, height: fullHeight)
    background.frame = NSRect(x: (fullWidth - w) / 2, y: 0, width: w, height: h)
    background.needsLayout = true
    if answering {
      card.frame = NSRect(x: (fullWidth - cardWidth) / 2, y: h + 8, width: cardWidth, height: cardHeight)
      answerScroll.frame = NSRect(
        x: pad, y: pad - 2, width: cardWidth - pad * 2,
        height: cardHeight - (pad - 2) * 2 - (overflows ? linkHeight : 0))
      showAnswer.isHidden = !overflows
      showAnswer.title = answerExpanded ? "Show less" : "Show full answer"
      showAnswer.frame = NSRect(x: pad, y: cardHeight - linkHeight - 6, width: 110, height: linkHeight)
      answerView.frame.size.width = answerScroll.contentSize.width
      card.needsLayout = true
    }

    // Sync sibling shadowPanel frame & shapes
    let bleed = Self.shadowBleed
    shadowPanel.setFrame(frame.insetBy(dx: -bleed, dy: -bleed), display: true)
    shadowView.frame = NSRect(origin: .zero, size: shadowPanel.frame.size)
    shadowView.pillRect = background.frame.offsetBy(dx: bleed, dy: bleed)
    shadowView.pillRadius = background.radius
    shadowView.cardRect = answering ? card.frame.offsetBy(dx: bleed, dy: bleed) : .zero
    shadowView.cardRadius = card.radius
  }

  // MARK: Typing & History

  func textDidChange(_ notification: Notification) {
    layout()
  }

  private func handleEscapeInEditor() {
    if editor.string.isEmpty { listening ? collapse() : dismiss() } else { editor.string = ""; history.resetNavigation(); layout() }
  }

  private func recallPreviousPrompt() {
    if let prev = history.previous(currentText: editor.string) {
      editor.string = prev
      editor.setSelectedRange(NSRange(location: (prev as NSString).length, length: 0))
      layout()
    }
  }

  private func recallNextPrompt() {
    if let next = history.next() {
      editor.string = next
      editor.setSelectedRange(NSRange(location: (next as NSString).length, length: 0))
      layout()
    }
  }

  private func submit() {
    let text = editor.string.trimmingCharacters(in: .whitespacesAndNewlines)
    // Return with nothing typed sends what has been said so far, without waiting for a pause.
    if text.isEmpty, listening, (endpointer.careful || realtimeActive) {
      flushHeard()
      collapse()
      return
    }
    guard !text.isEmpty else { return }
    history.record(text)
    editor.string = ""
    // Subtle Skydive submit recoil pulse
    if !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
      let pulse = CABasicAnimation(keyPath: "transform.scale")
      pulse.fromValue = 0.985
      pulse.toValue = 1.0
      pulse.duration = 0.16
      pulse.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1.2, 0.36, 1)
      background.layer?.add(pulse, forKey: "recoil")
    }
    sendPrompt(text)
    giveBackKeyboard()
    if listening { collapse() } else { layout() }
  }

  private func sendPrompt(_ text: String, revises: Bool = false, voice: (start: TimeInterval, end: TimeInterval)? = nil) {
    failed = false
    hush()
    let interrupt = VoiceIntent.interrupts(text, revises: revises)
    var event: [String: Any] = [
      "event": "prompt",
      "text": text,
      "interrupt": interrupt,
      "generation": stopSignal.request(interrupt: interrupt),
      "sentAt": ProcessInfo.processInfo.systemUptime,
    ]
    if revises { event["revises"] = true }
    if let voice {
      event["voiceStart"] = voice.start
      event["voiceEnd"] = voice.end
    }
    clearAnswer()
    reply(event)
    heardText = ""
    working = true
    status = "Sending"
    blossom.setState(voice: listening, thinking: true, speech: 0)
    present(anchorAgain: false)
  }

  func sendUtterance(_ utterance: RealtimeVoiceEndpointer.Utterance, heard: [String: Any] = [:]) {
    failed = false
    hush()
    let now = ProcessInfo.processInfo.systemUptime
    let interrupt = sessionVoice ? VoiceIntent.standaloneStop(utterance.text) : utterance.interrupt
    var event: [String: Any] = [
      "event": "utterance",
      "id": utterance.id,
      "rev": utterance.rev,
      "final": utterance.final,
      "continuation": utterance.continuation,
      "text": utterance.text,
      "interrupt": interrupt,
      "generation": stopSignal.request(interrupt: interrupt),
      "sentAt": now,
    ]
    if let start = utterance.voiceStart { event["voiceStart"] = start }
    if let end = utterance.voiceEnd { event["voiceEnd"] = end }
    if utterance.otherAccount || isOthers(utterance.id) { event["otherAccount"] = true }
    event.merge(heard) { _, new in new }
    unacked["\(utterance.id):\(utterance.rev)"] = (event, now, 1)
    if sessionVoice {
      // The session decides what the words mean, and shows it.
      if utterance.final { sentTranscript = "" }
      reply(event)
      return
    }
    if !utterance.continuation { clearAnswer() }
    reply(event)
    working = true
    status = "Listening"
    blossom.setState(voice: listening, thinking: true, speech: 0)
    present(anchorAgain: false)
  }

  func acked(id: String, rev: Int) {
    unacked.removeValue(forKey: "\(id):\(rev)")
  }

  private func resendUnacked(at now: TimeInterval) {
    for (key, entry) in unacked {
      guard now - entry.sentAt >= 2.0 else { continue }
      if entry.attempts >= 4 {
        unacked.removeValue(forKey: key)
        continue
      }
      unacked[key] = (entry.payload, now, entry.attempts + 1)
      reply(entry.payload)
    }
  }

  // MARK: Answering

  func agentAnswered(_ text: String) {
    let next = Array(text)
    if answerShown > next.count || Array(next.prefix(answerShown)) != Array(answer.prefix(answerShown)) {
      answerShown = 0
      answerView.scroll(.zero)
    }
    answer = next
    if answer.isEmpty { return clearAnswer() }
    present(anchorAgain: !panel.isVisible)
    guard typingTimer == nil else { return }
    typingTimer = Timer.scheduledTimer(withTimeInterval: 1.0 / 60, repeats: true) { [weak self] _ in
      self?.typeMore()
    }
  }

  private func typeMore() {
    let left = answer.count - answerShown
    guard left > 0 else {
      typingTimer?.invalidate()
      typingTimer = nil
      return
    }
    answerShown += max(2, left / 14)
    answerShown = min(answerShown, answer.count)
    answerView.string = String(answer.prefix(answerShown))
    layout()
  }

  private func clearAnswer() {
    typingTimer?.invalidate()
    typingTimer = nil
    answer = []
    answerShown = 0
    answerExpanded = false
    answerView.string = ""
    answerView.scroll(.zero)
    if panel.isVisible { layout() }
  }

  // MARK: Speaking

  private let speaker = {
    let speaker = AVSpeechSynthesizer()
    speaker.delegate = replyPlayer.turn
    return speaker
  }()
  /// Which reply Apple's voice is on; audio still being made for an older one is dropped.
  private var speechTurn = 0
  /// Replies are read aloud in the live session, so its microphone has to leave them out.
  var cancelsEcho = false {
    didSet {
      matchEcho()
    }
  }
  /// How the microphone was last opened.
  private var cancelledEcho = false

  /// Opened anew, the recognizer forgets what it was still to hear of what a call left, so that comes
  /// first.
  func matchEcho() {
    guard cancelsEcho != cancelledEcho, !isCatchingUp, !closing, !liveListening,
      listening || talk == .armed
    else { return }
    openMicrophone()
  }

  /// Stops a reply being read aloud, in Apple's voice or Kokoro's.
  func hush(by cause: SpokenTurn.Cut = .user) {
    speechTurn += 1
    speaker.stopSpeaking(at: .immediate)
    replyPlayer.stop(by: cause)
  }

  /// Reads a reply aloud, cutting off the one before. Empty only cuts it off, for Stop.
  func speak(_ text: String, turn id: Int? = nil) {
    hush(by: text.isEmpty ? .stop : .next)
    if liveListening, live.isActive { return live.speak(text) }
    if text.isEmpty { return }
    let utterance = AVSpeechUtterance(string: text)
    if let id { replyPlayer.begin(id, speech: utterance) }
    guard cancelsEcho else { return speaker.speak(utterance) }
    // Spoken directly, it would play outside the microphone's engine and be heard.
    let turn = speechTurn
    var first = true
    speaker.write(utterance) { [weak self] audio in
      guard let audio = (audio as? AVAudioPCMBuffer).flatMap(floatMono) else {
        // The last buffer is empty.
        return replyPlayer.turn.spoke(utterance)
      }
      DispatchQueue.main.async {
        guard let self, self.speechTurn == turn else { return }
        replyPlayer.play(audio, first: first)
        first = false
      }
    }
  }

  // MARK: Listening (Audio Chimes + FFT SpeechEnvelope + Responsive Silence Heuristic)

  func toggleListening() {
    if screenLock.isLocked { return }
    if asleep {
      sessionMood.sleeping = false
    } else if listening {
      stopListening()
    } else if voiceProvider != "apple" {
      startLiveListening()
    } else {
      startListening()
    }
  }

  private func startListening() {
    // The microphone would hear a reply being read aloud.
    hush()
    talk = .none
    pushToTalk = false
    resetHeard()
    routeMicrophone()
    showListening()
    openMicrophone()
  }

  func resetHeard() {
    realtimeActive = realtimeVoice
    endpointer = VoiceEndpointer(careful: carefulVoice)
    realtimeEndpointer = RealtimeVoiceEndpointer()
    sentTranscript = ""
    heardText = ""
    let wasCatchingUp = isCatchingUp
    listener.forgetReplay()
    if wasCatchingUp { matchEcho() }
  }

  private func showListening() {
    listening = true
    VoiceSounds.shared.playStart()
    blossom.setState(voice: true, thinking: working, speech: 0)
    present(anchorAgain: !panel.isVisible)
    if composing && !typed { collapse() }
    endpointTimer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
      self?.endpoint()
    }
  }

  private func openMicrophone() {
    microphoneTurn += 1
    speechParts = SpeechParts()
    cancelledEcho = cancelsEcho
    let turn = microphoneTurn
    listener.start(
      fast: realtimeActive || endpointer.careful, waitsForSound: sessionVoice,
      divert: sessionVoice ? call.audio.hears : nil,
      onLevel: { [weak self] level in
        DispatchQueue.main.async {
          guard let self else { return }
          let now = ProcessInfo.processInfo.systemUptime
          if Double(level) >= RealtimeVoiceEndpointer.speakingLevel {
            self.lastLoud = now
            self.callAsked = self.callAsked && self.call.audio.isHeld
          }
          if self.realtimeActive {
            self.realtimeEndpointer.level(Double(level), at: now)
          } else {
            self.endpointer.level(Double(level), at: now)
            if Double(level) >= VoiceEndpointer.speakingLevel { self.stillTalking() }
          }
          guard self.talk != .armed else { return }
          self.meter.level(level)
          self.sessionHears(Double(level), at: now)
          self.blossom.setState(voice: true, thinking: self.working, speech: Float(level))
        }
      },
      onText: { [weak self] words, part in
        DispatchQueue.main.async {
          // Words still queued from before it was reopened.
          guard let self, self.microphoneTurn == turn else { return }
          for one in self.speechParts.heard(words, from: part) {
            self.heard(one.text, final: one.final, otherAccount: one.otherAccount)
          }
        }
      },
      onFailure: { [weak self] message in
        DispatchQueue.main.async {
          let armed = self?.talk == .armed
          self?.talk = .none
          if armed { return }
          let now = ProcessInfo.processInfo.systemUptime
          if let action = self?.realtimeEndpointer.callStands(at: now) { self?.performRealtime(action) }
          self?.closing = false
          self?.listening = false
          self?.sessionMood.sleeping = false
          self?.endpointTimer?.invalidate()
          self?.endpointTimer = nil
          self?.blossom.setState(voice: false, thinking: self?.working ?? false, speech: 0)
          self?.restoreComposer()
          self?.problem(message)
        }
      },
      onTalkOver: cancelsEcho
        ? { [weak self] in
          DispatchQueue.main.async {
            // Asleep, the talk in the room is not for Tandem.
            if self?.asleep == false { replyPlayer.talkedOver() }
          }
        } : nil)
  }

  private func sessionHears(_ level: Double, at now: TimeInterval) {
    let hears = hearingGate.hears(level, at: now)
    sessionMark.hearing = hears && listening && !asleep
  }

  // MARK: Control-key gestures (live session)

  func controlKey(_ action: ControlKeyGesture.Action) {
    if screenLock.isLocked { return }
    switch action {
    case .pressed:
      guard !listening, !hiddenForMissionControl else { return }
      hush()
      resetHeard()
      routeMicrophone()
      talk = .armed
      openMicrophone()
    case .abandoned:
      letGoOfControl()
    case .doublePress:
      letGoOfControl()
      if listening || !hiddenForMissionControl { toggleListening() }
    case .hold:
      if asleep { return toggleListening() }
      guard !listening, !hiddenForMissionControl else { return }
      // Not armed when the microphone failed; starting over shows why.
      if talk == .armed {
        pushToTalk = true
        showListening()
      } else {
        startListening()
      }
      talk = .holding
    case .holdEnded:
      letGoOfControl()
    }
  }

  private func letGoOfControl() {
    let was = talk
    talk = .none
    switch was {
    case .none: break
    case .armed:
      listener.stop()
      call.audio.forget()
    case .holding:
      closing = true
      if call.joined {
        listener.closeMicrophone()
        return call.letGo(pushToTalk: pushToTalk)
      }
      finishListening()
    }
  }

  /// Tells the server what the session's microphone does, whoever changed it.
  private func reportListening() {
    guard sessionVoice else { return }
    defer { tellCall() }
    reply(["event": "listening", "state": asleep ? "sleeping" : listening ? "listening" : "off"])
  }

  // MARK: Listening through a live voice provider

  private func startLiveListening() {
    hush()
    listening = true
    liveListening = true
    realtimeActive = false
    endpointer = VoiceEndpointer(careful: false)
    heardText = ""
    status = "Connecting"
    failed = false
    VoiceSounds.shared.playStart()
    blossom.setState(voice: true, thinking: working, speech: 0)
    present(anchorAgain: !panel.isVisible)
    if composing && !typed { collapse() }

    live.onLevel = { [weak self] level in
      guard let self, self.liveListening else { return }
      self.meter.level(CGFloat(level))
      self.sessionHears(Double(level), at: ProcessInfo.processInfo.systemUptime)
      self.blossom.setState(voice: true, thinking: self.working, speech: level)
    }
    live.onConnected = { [weak self] in
      guard let self, self.status == "Connecting" else { return }
      self.status = ""
      self.layout()
    }
    live.onUserTranscript = { [weak self] text, final in
      guard let self, self.liveListening else { return }
      self.heardText = final ? "" : String(text.suffix(48))
      self.layout()
    }
    live.onHandoff = { [weak self] in self?.sendHandoff(callId: $0, request: $1, verbatim: $2) }
    live.onReconnectRequested = { handle in
      var event: [String: Any] = ["event": "live-start"]
      if let handle { event["resumptionHandle"] = handle }
      reply(event)
    }
    live.onUsage = { reply($0.toEventDict()) }
    live.onEnded = { [weak self] error in
      guard let self, self.liveListening else { return }
      self.stopListening()
      if let error { self.problem("Voice stopped: \(error)") }
    }
    AVCaptureDevice.requestAccess(for: .audio) { [weak self] allowed in
      DispatchQueue.main.async {
        guard let self, self.liveListening else { return }
        if allowed { return reply(["event": "live-start"]) }
        self.stopListening()
        self.problem("Allow the microphone for TruHub")
      }
    }
  }

  func liveSession(_ config: LiveVoiceSessionConfig) {
    // The mic went off while TruSphere was answering.
    guard liveListening else {
      return reply(LiveVoiceUsageSnapshot.unused(sessionId: config.sessionId, closeReason: "user_stopped").toEventDict())
    }
    live.use(config)
  }

  /// No session: listen on this Mac instead. A failed reconnect leaves the running one to end itself.
  func liveUnavailable(_ message: String) {
    guard liveListening, !live.isActive else { return }
    liveListening = false
    status = message
    startListening()
  }

  func liveResult(callId: String, summary: String) {
    live.deliverHandoffResult(callId: callId, summary: summary)
  }

  private func sendHandoff(callId: String, request: String, verbatim: String) {
    guard liveListening else { return }
    let interrupt = VoiceIntent.interrupts(verbatim, revises: false)
    failed = false
    clearAnswer()
    reply([
      "event": "live-handoff",
      "callId": callId,
      "request": request,
      "verbatim": verbatim,
      "interrupt": interrupt,
      "generation": stopSignal.request(interrupt: interrupt),
      "sentAt": ProcessInfo.processInfo.systemUptime,
    ])
    heardText = ""
    working = true
    status = "Sending"
    blossom.setState(voice: true, thinking: true, speech: 0)
    present(anchorAgain: false)
  }

  /// Turns listening on or off for an agent, as the microphone button does, chimes included. Returns
  /// whether it is listening now, or nil when the pill can't show it.
  func setListening(_ on: Bool, sleeping: Bool = false) -> Bool? {
    if screenLock.isLocked { return screenLock.sets(on ? sleeping ? .sleeping : .listening : .off) }
    if sleeping, talk == .holding || closing {
      // A held key opened it, so it goes back to off and not to waiting for its name.
      resetHeard()
      stopListening()
      return false
    }
    // First, so that no word is taken before it sleeps.
    if on { sessionMood.sleeping = sleeping }
    switch ListeningChange.from(
      listening: listening, to: on, pillCanShow: !hiddenForMissionControl)
    {
    case .none: break
    case .refuse:
      sessionMood.sleeping = false
      return nil
    case .start:
      toggleListening()
      guard panel.isVisible else {
        stopListening()
        return nil
      }
    case .stop:
      stopListening()
      if !working { composing ? say("Mic off") : agentFinished("Mic off") }
    }
    // A key that was just let go still closes it.
    return listening && !closing
  }

  func stopListening() {
    if liveListening {
      liveListening = false
      live.stop(reason: "user_stopped")
      if status == "Connecting" { status = "" }
    }
    listening = false
    talk = .none
    closing = false
    sessionMood.sleeping = false
    endpointTimer?.invalidate()
    endpointTimer = nil
    VoiceSounds.shared.playEnd()
    blossom.setState(voice: false, thinking: working, speech: 0)
    listener.stop()
    flushHeard()
    heardText = ""
    restoreComposer()
    if !working && !composing { agentFinished(status) } else { layout() }
  }

  /// Tells the server the user is mid-request, so an agent waiting for the rest doesn't ask yet.
  private func stillTalking() {
    let now = ProcessInfo.processInfo.systemUptime
    guard !realtimeActive, endpointer.careful, now - toldStillTalking >= 1 else { return }
    toldStillTalking = now
    reply(["event": "heard"])
  }

  private func heard(_ text: String, final: Bool, otherAccount: Bool) {
    guard listening || talk == .armed, !asleep else { return }
    let now = ProcessInfo.processInfo.systemUptime
    if realtimeActive {
      realtimeEndpointer.heard(text, final: final, at: now)
      if otherAccount { realtimeEndpointer.accountChanged() }
      return
    }
    endpointer.heard(text, final: final, at: now)
    if isMeaningfulUtterance(text) { stillTalking() }
    let shown = endpointer.shown
    if !shown.isEmpty {
      heardText = String(shown.suffix(48))
      layout()
    }
  }

  private func endpoint() {
    if asleep { return }
    let now = ProcessInfo.processInfo.systemUptime
    if realtimeActive {
      resendUnacked(at: now)
      if sessionVoice {
        guard caughtUp(at: now) else { return }
        joinInPause(at: now)
        sendTranscript(at: now)
      }
      if let action = realtimeEndpointer.tick(at: now) { performRealtime(action) }
      return
    }
    if let action = endpointer.tick(at: now) { perform(action) }
  }

  private func sendTranscript(at now: TimeInterval) {
    let text = realtimeEndpointer.shown
    guard text != sentTranscript, VoiceIntent.hasContent(text) else { return }
    sentTranscript = text
    let id = realtimeEndpointer.currentId()
    var event: [String: Any] = ["event": "transcript", "id": id, "text": text]
    if let quiet = realtimeEndpointer.quiet(at: now) { event["quietMs"] = Int(quiet * 1000) }
    if realtimeEndpointer.isOthers || isOthers(id) { event["otherAccount"] = true }
    reply(event)
  }

  /// Today's Tandem still asks its one recognizer; without `sessionVoice` here, it changes over as well.
  private func finishWords() {
    guard sessionVoice else { return listener.finalize() }
    if let newest = listener.handOver() { speechParts.newest = newest }
  }

  func performRealtime(_ action: RealtimeVoiceEndpointer.Action) {
    switch action {
    case .finalize:
      finishWords()
    case .send(let utterance):
      if utterance.final { speechParts.sent() }
      guard isMeaningfulUtterance(utterance.text) else { return }
      let said = sessionVoice ? utterance.voiceEnd : nil
      let quiet = said.map { ProcessInfo.processInfo.systemUptime - $0 }
      sendUtterance(utterance, heard: quiet.map { ["quietMs": Int($0 * 1000)] } ?? [:])
    }
  }

  private func perform(_ action: VoiceEndpointer.Action) {
    switch action {
    case .finalize:
      finishWords()
    case .send(let text, let revises):
      speechParts.sent()
      guard isMeaningfulUtterance(text) else { return }
      if endpointer.careful { heardText = "" }
      sendPrompt(text, revises: revises, voice: endpointer.sentVoice)
    }
  }

  private func flushHeard() {
    let now = ProcessInfo.processInfo.systemUptime
    if realtimeActive {
      if let action = realtimeEndpointer.flush(at: now) { performRealtime(action) }
      return
    }
    if let action = endpointer.flush(at: now) { perform(action) }
  }

  // MARK: Placement (Top-Rail 3-Anchor Spring Snap + Free Drag)

  func place(at p: CGPoint?) {
    if let p {
      let screen = screen(containing: p) ?? screenUnderPointer()
      pinned = fraction(of: p, on: screen)
      top = p
    } else {
      pinned = nil
      top = topRailCenter(on: screenUnderPointer())
    }
    if panel.isVisible { layout() }
  }

  private func dragMoved(to origin: NSPoint) {
    snapGeneration += 1
    placing = true
    panel.setFrameOrigin(origin)
    shadowPanel.setFrameOrigin(NSPoint(x: origin.x - Self.shadowBleed, y: origin.y - Self.shadowBleed))
    placing = false
    let mainHeight = CGDisplayBounds(CGMainDisplayID()).height
    let p = CGPoint(x: panel.frame.midX, y: mainHeight - panel.frame.maxY)
    top = p
    pinned = fraction(of: p, on: panel.screen ?? screenUnderPointer())
  }

  private func userMoved() {
    guard !placing, !draggingPill, panel.isVisible else { return }
    let mainHeight = CGDisplayBounds(CGMainDisplayID()).height
    let p = CGPoint(x: panel.frame.midX, y: mainHeight - panel.frame.maxY)
    top = p
    pinned = fraction(of: p, on: panel.screen ?? screenUnderPointer())
    let bleed = Self.shadowBleed
    shadowPanel.setFrame(panel.frame.insetBy(dx: -bleed, dy: -bleed), display: true)
  }

  /// Snaps cleanly to Skydive's 3 top-rail anchors (left / center / right, 12 pt below menu bar, 20 pt side inset)
  /// whenever the user drops the pill near the top edge.
  private func snapToTopRailIfClose() {
    guard let p = top, let screen = panel.screen ?? screen(containing: p) else { return }
    let area = visibleRect(of: screen)
    let railY = safeTop(at: p) + 12
    guard abs(p.y - railY) < 72 else { return }
    let halfW = background.frame.width / 2
    let leftX = area.minX + halfW + 20
    let rightX = area.maxX - halfW - 20
    let centerX = min(max(area.midX, leftX), rightX)
    let candidates = [leftX, centerX, rightX]
    let snappedX = candidates.min(by: { abs($0 - p.x) < abs($1 - p.x) }) ?? centerX
    let target = CGPoint(x: snappedX, y: railY)
    top = target
    pinned = fraction(of: target, on: screen)
    snapGeneration += 1
    let mine = snapGeneration
    placing = true
    NSAnimationContext.runAnimationGroup({ ctx in
      ctx.duration = 0.22
      ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1.15, 0.36, 1)
      let fullW = panel.frame.width
      let fullH = panel.frame.height
      let dest = NSRect(
        origin: cocoaPoint(CGPoint(x: target.x - fullW / 2, y: target.y + fullH)),
        size: NSSize(width: fullW, height: fullH))
      panel.animator().setFrame(dest, display: true)
      shadowPanel.animator().setFrame(dest.insetBy(dx: -Self.shadowBleed, dy: -Self.shadowBleed), display: true)
    }) { [weak self] in
      if self?.snapGeneration == mine { self?.placing = false }
    }
  }

  private func screenUnderPointer() -> NSScreen {
    let mouse = NSEvent.mouseLocation
    return NSScreen.screens.first(where: { NSMouseInRect(mouse, $0.frame, false) }) ?? NSScreen.main
      ?? NSScreen.screens[0]
  }

  private func screen(containing p: CGPoint) -> NSScreen? {
    let mainHeight = CGDisplayBounds(CGMainDisplayID()).height
    let cocoa = NSPoint(x: p.x, y: mainHeight - p.y)
    return NSScreen.screens.first(where: { NSMouseInRect(cocoa, $0.frame, false) })
  }

  private func visibleRect(of screen: NSScreen) -> CGRect {
    let mainHeight = CGDisplayBounds(CGMainDisplayID()).height
    let v = screen.visibleFrame
    return CGRect(x: v.minX, y: mainHeight - v.maxY, width: v.width, height: v.height)
  }

  private func fraction(of p: CGPoint, on screen: NSScreen) -> CGPoint {
    let r = visibleRect(of: screen)
    return CGPoint(x: (p.x - r.minX) / r.width, y: (p.y - r.minY) / r.height)
  }

  private func spot(_ f: CGPoint, on screen: NSScreen) -> CGPoint {
    let r = visibleRect(of: screen)
    return CGPoint(x: r.minX + f.x * r.width, y: r.minY + f.y * r.height)
  }

  /// Skydive default top rail: 12 pt below the menu bar / notch, horizontally centered on the active screen.
  private func topRailCenter(on screen: NSScreen) -> CGPoint {
    let area = visibleRect(of: screen)
    return CGPoint(x: area.midX, y: safeTop(at: CGPoint(x: area.midX, y: area.midY)) + 12)
  }

  private func safeTop(at p: CGPoint) -> CGFloat {
    let mainHeight = CGDisplayBounds(CGMainDisplayID()).height
    let cocoa = NSPoint(x: p.x, y: mainHeight - p.y)
    guard let screen = NSScreen.screens.first(where: { NSMouseInRect(cocoa, $0.frame, false) }) ?? NSScreen.main
    else { return p.y }
    let inset = max(screen.safeAreaInsets.top, screen.frame.maxY - screen.visibleFrame.maxY)
    return mainHeight - screen.frame.maxY + inset
  }
}

let launcher = Launcher()

// MARK: - Summoning: Option+Space (Skydive default) + Control then Shift twice

final class SummonGesture {
  private var lastShift = Date.distantPast
  private var shiftDown = false

  func flagsChanged(_ event: CGEvent) {
    let code = event.getIntegerValueField(.keyboardEventKeycode)
    guard code == 56 || code == 60 else { return }
    let flags = event.flags
    let pressed = flags.contains(.maskShift)
    defer { shiftDown = pressed }
    guard pressed, !shiftDown, flags.contains(.maskControl) else { return }
    let now = Date()
    if now.timeIntervalSince(lastShift) < 0.45 {
      lastShift = .distantPast
      DispatchQueue.main.async { launcher.toggle() }
    } else {
      lastShift = now
    }
  }
}

let summonGesture = SummonGesture()

let controlKeyWatcher = ControlKeyWatcher(
  enabled: { launcher.sessionVoice }, perform: { launcher.controlKey($0) })

/// Global Carbon hotkeys: Option+Space to summon Tandem, plus Cmd+Shift+. and Ctrl+Opt+Esc to stop.
final class GlobalHotkeys {
  private var installed = false
  private var summonRef: EventHotKeyRef?
  private var stopCmdShiftDotRef: EventHotKeyRef?
  private var stopCtrlOptEscRef: EventHotKeyRef?

  private func ensureHandler() {
    guard !installed else { return }
    installed = true
    var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
    InstallEventHandler(
      GetApplicationEventTarget(),
      { _, event, _ in
        var hkID = EventHotKeyID()
        GetEventParameter(
          event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID), nil,
          MemoryLayout<EventHotKeyID>.size, nil, &hkID)
        DispatchQueue.main.async {
          switch hkID.id {
          case 1: launcher.toggle()
          case 2, 3: requestStop("shortcut")
          default: break
          }
        }
        return noErr
      },
      1, &spec, nil, nil)
  }

  func registerSummon() {
    ensureHandler()
    guard summonRef == nil else { return }
    // Option+Space (Skydive's default launcherShortcut)
    RegisterEventHotKey(
      UInt32(kVK_Space), UInt32(optionKey), EventHotKeyID(signature: 0x5441_4E44, id: 1),
      GetApplicationEventTarget(), 0, &summonRef)
  }

  func registerStop() {
    ensureHandler()
    if stopCmdShiftDotRef == nil {
      // Command+Shift+Period (Skydive's default stopShortcut)
      RegisterEventHotKey(
        UInt32(kVK_ANSI_Period), UInt32(cmdKey | shiftKey), EventHotKeyID(signature: 0x5441_4E44, id: 2),
        GetApplicationEventTarget(), 0, &stopCmdShiftDotRef)
    }
    if stopCtrlOptEscRef == nil {
      // Control+Option+Escape (Tandem legacy shortcut)
      RegisterEventHotKey(
        UInt32(kVK_Escape), UInt32(controlKey | optionKey), EventHotKeyID(signature: 0x5441_4E44, id: 3),
        GetApplicationEventTarget(), 0, &stopCtrlOptEscRef)
    }
  }

  func unregisterStop() {
    if let ref = stopCmdShiftDotRef { UnregisterEventHotKey(ref) }
    stopCmdShiftDotRef = nil
    if let ref = stopCtrlOptEscRef { UnregisterEventHotKey(ref) }
    stopCtrlOptEscRef = nil
  }
}

let globalHotkeys = GlobalHotkeys()

// MARK: - Listening: On-Device SpeechAnalyzer + FFT SpeechEnvelope

final class Listener {
  private static let rebuildDebounceSeconds: TimeInterval = 0.15
  private static let rebuildRetryDelays: [TimeInterval] = [0.2, 0.4, 0.8, 1.2]

  private let audioQueue = voiceAudioQueue
  private var engine: AVAudioEngine?
  private var configObserver: NSObjectProtocol?
  private var defaultInputListener: AudioObjectPropertyListenerBlock?
  private var pendingRebuild: DispatchWorkItem?
  private var targetFormat: AVAudioFormat?
  private var onLevelCallback: ((CGFloat) -> Void)?
  private var onFailureCallback: ((String) -> Void)?
  private var onTalkOver: (() -> Void)?
  private var speech: SpeechRelay?
  private var task: Task<Void, Never>?
  private let envelope = SpeechEnvelope()
  private var divert: ((Data) -> TandemCallAudio.Taken)?
  private let stateLock = NSLock()
  private var sessionID: Int = 0
  private var fedSamples: Int64 = 0
  private var sampleRate: Double = 0
  private var otherAccount = OtherAccountAudio()
  /// Where the audio that a call left ends in what was fed.
  private var replayEnd: Int64?
  /// For the main thread. It hears of words after they are shown.
  var catchUp = TandemCatchUp()
  var given: TandemCatchUp.Given {
    stateLock.withLock {
      guard sampleRate > 0 else { return (0, nil) }
      return (Double(fedSamples) / sampleRate, replayEnd.map { Double($0) / sampleRate })
    }
  }

  /// `divert` offers every buffer to the cluster call before it is heard here. `onTalkOver` asks for
  /// echo cancellation, and hears the user speak up in what is left.
  func start(
    fast: Bool, waitsForSound: Bool, divert: ((Data) -> TandemCallAudio.Taken)?, onLevel: @escaping (CGFloat) -> Void, onText: @escaping (SpeechParts.Words, Int) -> Void,
    onFailure: @escaping (String) -> Void, onTalkOver: (() -> Void)? = nil
  ) {
    stop()
    catchUp = TandemCatchUp()
    let currentSession: Int = stateLock.withLock {
      sessionID += 1
      fedSamples = 0
      sampleRate = 0
      otherAccount = OtherAccountAudio()
      replayEnd = nil
      return sessionID
    }
    task = Task { [weak self] in
      do {
        guard SpeechTranscriber.isAvailable else { throw ListenFailure("Speech recognition isn't available") }
        guard await AVCaptureDevice.requestAccess(for: .audio) else {
          throw ListenFailure("Allow the microphone for TruHub")
        }
        try Task.checkCancellation()
        let locale =
          await SpeechTranscriber.supportedLocale(equivalentTo: Locale.current) ?? Locale(identifier: "en-US")
        let makeTranscriber = {
          SpeechTranscriber(
            locale: locale, transcriptionOptions: [],
            reportingOptions: fast ? [.volatileResults, .fastResults] : [.volatileResults], attributeOptions: [])
        }
        let transcriber = makeTranscriber()
        if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
          try await request.downloadAndInstall()
        }
        guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]) else {
          throw ListenFailure("No audio format for speech")
        }
        try Task.checkCancellation()
        guard let self else { return }
        let speech = SpeechRelay(
          makeTranscriber, firstWaitsForSound: waitsForSound,
          onWords: { [weak self] result, start, part in
            guard let self, self.isActive(currentSession) else { return }
            let text = String(result.text.characters)
            onText(
              .init(
                text: text, final: result.isFinal,
                otherAccount: self.isOthers(start)), part)
            DispatchQueue.main.async {
              guard self.isActive(currentSession) else { return }
              self.catchUp.result(
                from: start.seconds, through: result.range.end.seconds, final: result.isFinal,
                isSpeech: isMeaningfulUtterance(text), given: self.given)
            }
          },
          onFailure: { [weak self] error in
            guard self?.isActive(currentSession) == true else { return }
            onFailure("Listening stopped: \(error.localizedDescription)")
          })

        let started: Result<Void, Error> = self.audioQueue.sync {
          guard self.isActive(currentSession) else { return .failure(CancellationError()) }
          self.targetFormat = format
          self.divert = divert
          self.onLevelCallback = onLevel
          self.onFailureCallback = onFailure
          self.onTalkOver = onTalkOver
          self.speech = speech
          self.installDefaultInputListener(for: currentSession)
          do {
            try self.openEngineOnAudioQueue(for: currentSession)
            return .success(())
          } catch {
            self.teardownOnAudioQueue()
            return .failure(error)
          }
        }
        try started.get()
      } catch is CancellationError {
      } catch let failure as ListenFailure {
        if self?.isActive(currentSession) == true { onFailure(failure.message) }
      } catch {
        if self?.isActive(currentSession) == true {
          onFailure("Listening stopped: \(error.localizedDescription)")
        }
      }
    }
  }

  private func isActive(_ session: Int) -> Bool {
    stateLock.withLock { sessionID == session }
  }

  private func installDefaultInputListener(for session: Int) {
    removeDefaultInputListener()
    var address = AudioObjectPropertyAddress(
      mSelector: kAudioHardwarePropertyDefaultInputDevice,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain)
    let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
      self?.scheduleRebuildOnAudioQueue(for: session, delay: Self.rebuildDebounceSeconds, attempt: 0)
    }
    if AudioObjectAddPropertyListenerBlock(
      AudioObjectID(kAudioObjectSystemObject), &address, audioQueue, block) == noErr
    {
      defaultInputListener = block
    }
  }

  private func removeDefaultInputListener() {
    guard let block = defaultInputListener else { return }
    defaultInputListener = nil
    var address = AudioObjectPropertyAddress(
      mSelector: kAudioHardwarePropertyDefaultInputDevice,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain)
    AudioObjectRemovePropertyListenerBlock(
      AudioObjectID(kAudioObjectSystemObject), &address, audioQueue, block)
  }

  private func teardownEngineOnAudioQueue() {
    if let observer = configObserver {
      NotificationCenter.default.removeObserver(observer)
      configObserver = nil
    }
    replyPlayer.move(to: nil)
    engine?.inputNode.removeTap(onBus: 0)
    engine?.stop()
    engine = nil
  }

  /// Creates a fresh AVAudioEngine bound to the current default input device so channel count and
  /// sample rate always match hardware (an existing engine caches its old inputNode outputFormat).
  private func openEngineOnAudioQueue(for session: Int) throws {
    // macOS refuses echo cancellation for some pairs of devices, such as AirPods' microphone with
    // the Mac's speakers. The server still leaves out words Tandem just said.
    if let onTalkOver, (try? openEngine(for: session, onTalkOver: onTalkOver)) != nil { return }
    try openEngine(for: session, onTalkOver: nil)
  }

  private func openEngine(for session: Int, onTalkOver: (() -> Void)?) throws {
    guard let format = targetFormat, let speech, let onLevel = onLevelCallback else {
      throw CancellationError()
    }
    teardownEngineOnAudioQueue()
    envelope.reset()

    let engine = AVAudioEngine()
    let input = engine.inputNode
    let cancelsEcho = onTalkOver != nil
    if cancelsEcho {
      try input.setVoiceProcessingEnabled(true)
      // Other apps' sound is turned down as little as macOS allows, and only while someone speaks.
      input.voiceProcessingOtherAudioDuckingConfiguration = .init(
        enableAdvancedDucking: true, duckingLevel: .min)
      _ = engine.mainMixerNode
    }
    let inputFormat = input.outputFormat(forBus: 0)
    guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0,
      let converter = AVAudioConverter(from: inputFormat, to: format)
    else {
      throw ListenFailure("Can't read the microphone")
    }
    // Voice processing can report several channels; the first is the cleaned-up voice.
    if cancelsEcho { converter.channelMap = [0] }
    let callConverter = divert == nil ? nil : AVAudioConverter(from: inputFormat, to: callAudioFormat)
    if cancelsEcho { callConverter?.channelMap = [0] }
    let divert = divert
    var talkOver = TalkOver()
    input.installTap(onBus: 0, bufferSize: 2048, format: inputFormat) { [weak self] buffer, _ in
      guard let self, self.isActive(session), buffer.format == converter.inputFormat else { return }
      let level = self.envelope.process(buffer)
      onLevel(level)
      if let onTalkOver, talkOver.hears(loudness(of: buffer), for: seconds(of: buffer)) {
        onTalkOver()
      }
      if let divert, let callConverter, let pcm = converted(buffer, by: callConverter).flatMap(pcmData) {
        guard case .local(let replay) = divert(pcm) else { return }
        self.hear(replay, as: format, by: speech)
      }
      if let out = converted(buffer, by: converter) { self.feed(out, to: speech) }
    }
    engine.prepare()
    do { try engine.start() } catch {
      input.removeTap(onBus: 0)
      throw error
    }
    if cancelsEcho { replyPlayer.move(to: engine) }
    configObserver = NotificationCenter.default.addObserver(
      forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil
    ) { [weak self] _ in
      self?.audioQueue.async {
        // Voice processing also reports the changes it makes itself, with the engine running.
        if cancelsEcho, self?.engine?.isRunning == true { return }
        self?.scheduleRebuildOnAudioQueue(for: session, delay: Self.rebuildDebounceSeconds, attempt: 0)
      }
    }
    self.engine = engine
  }

  private func feed(_ audio: AVAudioPCMBuffer, to speech: SpeechRelay) {
    let rate = audio.format.sampleRate
    let startSample: Int64 = stateLock.withLock {
      let s = fedSamples
      fedSamples = s + Int64(audio.frameLength)
      sampleRate = rate
      return s
    }
    let startTime = CMTime(value: startSample, timescale: CMTimeScale(rate))
    speech.hear(AnalyzerInput(buffer: audio, bufferStartTime: startTime))
  }

  func forgetReplay() {
    stateLock.withLock { replayEnd = nil }
    catchUp.stop()
  }

  func accountChanged() {
    stateLock.withLock { otherAccount.changed(at: fedSamples) }
  }

  func callJoined() {
    stateLock.withLock { otherAccount.joined() }
  }

  private func isOthers(_ start: CMTime) -> Bool {
    stateLock.withLock { otherAccount.holds(start.convertScale(CMTimeScale(sampleRate), method: .default).value) }
  }

  /// Hears 16 kHz audio that a call left, before any that follows.
  func hear(_ pcm: Data) {
    let (format, speech) = audioQueue.sync { (targetFormat, self.speech) }
    if let format, let speech { hear(pcm, as: format, by: speech) }
  }

  /// The microphone's thread brings its own two: `audioQueue` can be waiting for that thread.
  private func hear(
    _ pcm: Data, as format: AVAudioFormat, by speech: SpeechRelay
  ) {
    guard !pcm.isEmpty, let audio = pcmBuffer(pcm), let converter = AVAudioConverter(from: callAudioFormat, to: format),
      let out = converted(audio, by: converter)
    else { return }
    feed(out, to: speech)
    stateLock.withLock { otherAccount.replayed(through: fedSamples) }
    stateLock.withLock { replayEnd = fedSamples }
  }

  private func scheduleRebuildOnAudioQueue(for session: Int, delay: TimeInterval, attempt: Int) {
    guard isActive(session), speech != nil else { return }
    pendingRebuild?.cancel()
    let work = DispatchWorkItem { [weak self] in
      self?.performRebuildOnAudioQueue(for: session, attempt: attempt)
    }
    pendingRebuild = work
    audioQueue.asyncAfter(deadline: .now() + delay, execute: work)
  }

  private func performRebuildOnAudioQueue(for session: Int, attempt: Int) {
    pendingRebuild = nil
    guard isActive(session), speech != nil else { return }
    do {
      try openEngineOnAudioQueue(for: session)
    } catch {
      if attempt < Self.rebuildRetryDelays.count {
        scheduleRebuildOnAudioQueue(
          for: session, delay: Self.rebuildRetryDelays[attempt], attempt: attempt + 1)
        return
      }
      let onFailure = onFailureCallback
      teardownOnAudioQueue()
      if let onFailure {
        let message = (error as? ListenFailure)?.message
          ?? "Microphone switched and couldn't restart: \(error.localizedDescription)"
        DispatchQueue.global(qos: .userInitiated).async { onFailure(message) }
      }
    }
  }

  private func teardownOnAudioQueue() {
    pendingRebuild?.cancel()
    pendingRebuild = nil
    removeDefaultInputListener()
    teardownEngineOnAudioQueue()
    targetFormat = nil
    divert = nil
    onLevelCallback = nil
    onFailureCallback = nil
    onTalkOver = nil
    if let speech {
      speech.close()
      Task { await speech.end() }
    }
    speech = nil
  }

  /// Makes the volatile text heard so far final through the last audio sample fed to the analyzer.
  func finalize() {
    guard let speech = audioQueue.sync(execute: { speech }) else { return }
    let through: CMTime? = stateLock.withLock {
      fedSamples > 0 && sampleRate > 0
        ? CMTime(value: fedSamples, timescale: CMTimeScale(sampleRate))
        : nil
    }
    speech.finalize(through: through)
  }

  /// The same, for which another recognizer takes over. Returns which one it is.
  func handOver() -> Int? { audioQueue.sync { speech }?.handOver() }

  /// Closes only the microphone; `hear` and `finish` still work.
  func closeMicrophone() {
    audioQueue.sync {
      pendingRebuild?.cancel()
      pendingRebuild = nil
      removeDefaultInputListener()
      teardownEngineOnAudioQueue()
    }
  }

  /// Closes the microphone, then calls `done` on the main thread once every word it heard is out.
  func finish(_ done: @escaping () -> Void) {
    let ending: SpeechRelay? = audioQueue.sync {
      let speech = speech
      speech?.close()
      self.speech = nil
      teardownOnAudioQueue()
      return speech
    }
    Task {
      await ending?.end()
      DispatchQueue.main.async(execute: done)
    }
  }

  func stop() {
    stateLock.withLock { sessionID += 1 }
    task?.cancel()
    task = nil
    audioQueue.sync { teardownOnAudioQueue() }
  }
}

struct ListenFailure: Error {
  let message: String
  init(_ message: String) { self.message = message }
}
