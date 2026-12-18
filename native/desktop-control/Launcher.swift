// The pill: TruHub's launcher on the Mac, as OpenAI Skydive's composer is. The user summons it
// (hold Control and press Shift twice, or from TruHub), types or speaks a request, and it stays up
// showing what the agent is doing until they dismiss it. A request while the agent works steers it:
// the running batch stops and the words go to that agent's thread.

import AppKit
import AVFoundation
import Speech

// TruHub's mark (apps/web/public/truly-free-mark.svg).
let markSVG = """
  <svg width="383" height="383" viewBox="0 0 383 383" xmlns="http://www.w3.org/2000/svg"><path fill-rule="evenodd" \
  d="M352.815 66.3309C326.962 102.261 312.935 119.783 276.55 119.783C240.165 119.783 203.684 119.712 167.227 119.712C148.436 96.9709 114.756 93.7633 92.0156 112.554L106.45 130.029C70.0889 130.029 56.0615 147.575 30.209 183.481C70.4719 183.481 110.711 183.505 150.998 183.505L193.87 234.707C213.403 258.764 212.134 294.91 200.931 316.741C239.902 287.083 265.251 236.91 228.459 192.984L220.632 183.649L242.726 183.553C279.111 183.553 293.138 166.031 318.991 130.1C271.284 130.1 223.576 130.076 175.845 130.053L167.203 119.735C167.203 90.2205 191.117 66.307 220.632 66.307C220.632 66.2591 341.756 66.3309 352.815 66.3309Z" \
  fill="#4D8EFF"/></svg>
  """

/// A borderless panel that can take the keyboard without activating the helper, as Spotlight does.
final class KeyPanel: NSPanel {
  override var canBecomeKey: Bool { true }
}

enum Rim { case plain, focused, listening, error }

/// The pill with the agent's answer under it. Empty space between them lets clicks through.
final class PillStack: NSView {
  override var isFlipped: Bool { true }
  override func hitTest(_ point: NSPoint) -> NSView? {
    let hit = super.hitTest(point)
    return hit === self ? nil : hit
  }
}

/// Frosted dark glass with a thin rim, after Skydive's composer. Drawn once per state change.
final class PillBackground: NSView {
  private let glass = NSVisualEffectView()
  private let chrome = PillChrome()
  var rim: Rim = .plain { didSet { if rim != oldValue { chrome.needsDisplay = true } } }

  override init(frame: NSRect) {
    super.init(frame: frame)
    glass.material = .hudWindow
    glass.blendingMode = .behindWindow
    glass.state = .active
    glass.appearance = NSAppearance(named: .darkAqua)
    glass.wantsLayer = true
    glass.layer?.masksToBounds = true
    chrome.owner = self
    addSubview(glass)
    addSubview(chrome)
  }
  required init?(coder: NSCoder) { fatalError() }

  override var isFlipped: Bool { true }
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
  var onReset: (() -> Void)?

  /// Everything but the text field and the buttons drags the pill.
  override func hitTest(_ point: NSPoint) -> NSView? {
    let hit = super.hitTest(point)
    if let field = hit as? NSTextField, field.isEditable { return field }
    if hit is PillButton || hit is NSTextView || hit is NSScroller { return hit }
    return hit == nil ? nil : self
  }

  override func mouseDown(with event: NSEvent) {
    if event.clickCount == 2 { onReset?() } else { window?.performDrag(with: event) }
  }

  var radius: CGFloat { bounds.height > 50 ? 18 : bounds.height / 2 }

  override func layout() {
    super.layout()
    glass.frame = bounds
    glass.isHidden = NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency
    glass.layer?.cornerRadius = radius
    chrome.frame = bounds
    chrome.needsDisplay = true
  }
}

final class PillChrome: NSView {
  weak var owner: PillBackground?
  override var isFlipped: Bool { true }
  override func hitTest(_ point: NSPoint) -> NSView? { nil }

  override func draw(_ dirtyRect: NSRect) {
    guard let owner else { return }
    let r = owner.radius
    let outer = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.25, dy: 0.25), xRadius: r, yRadius: r)
    let solid = NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency
    (solid ? srgb(0x14151A) : srgb(0x101116, 0.8)).setFill()
    outer.fill()
    srgb(0x000000, 0.3).setStroke()
    outer.lineWidth = 0.5
    outer.stroke()
    let inner = NSBezierPath(roundedRect: bounds.insetBy(dx: 1, dy: 1), xRadius: r - 0.75, yRadius: r - 0.75)
    let rim: NSColor =
      switch owner.rim {
      case .plain: srgb(0xFFFFFF, 0.14)
      case .focused: srgb(0x4D8EFF, 0.35)
      case .listening: srgb(0x4D8EFF, 0.4)
      case .error: srgb(0xFF6B6B, 0.32)
      }
    rim.setStroke()
    inner.lineWidth = 1
    inner.stroke()
  }
}

/// A round button in the pill's style; the agent's own clicks never press it.
final class PillButton: NSView {
  enum Style { case quiet, accent, danger, bare }
  var symbol: String { didSet { if symbol != oldValue { needsDisplay = true } } }
  var style: Style = .quiet { didSet { if style != oldValue { needsDisplay = true } } }
  var action: () -> Void = {}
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
    let circle = bounds.insetBy(dx: 0.5, dy: 0.5)
    let fill: NSColor? =
      switch style {
      case .quiet: srgb(0xFFFFFF, hovering ? 0.12 : 0.06)
      case .accent: hovering ? srgb(0x5E9BFF) : truhubBlue
      case .danger: hovering ? srgb(0xE5484D) : srgb(0xDC353B)
      case .bare: hovering ? srgb(0xFFFFFF, 0.08) : nil
      }
    if let fill {
      fill.setFill()
      NSBezierPath(ovalIn: circle).fill()
    }
    if symbol == "stop" {
      let side: CGFloat = bounds.width > 26 ? 8.5 : 8
      NSColor.white.setFill()
      NSBezierPath(
        roundedRect: NSRect(x: bounds.midX - side / 2, y: bounds.midY - side / 2, width: side, height: side),
        xRadius: 1.8, yRadius: 1.8
      ).fill()
      return
    }
    let tint: NSColor =
      switch style {
      case .quiet: hovering ? srgb(0xF5F7FA) : srgb(0xC8CDD8)
      case .accent, .danger: .white
      case .bare: hovering ? srgb(0xC8CDD8) : srgb(0x7C8394)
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

/// An SF Symbol in one colour; a filled symbol's inner glyph stays cut out.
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

/// Four bars that move with the voice and rest as dots in silence. Nothing changes while it's quiet.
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
      bar.backgroundColor = srgb(0x4D8EFF, 0.55).cgColor
      layer?.addSublayer(bar)
    }
  }
  required init?(coder: NSCoder) { fatalError() }

  /// 0...1 per audio buffer; under 0.05 (about -48 dBFS) is silence.
  func level(_ value: CGFloat) {
    let now = CACurrentMediaTime()
    if value > 0.05 {
      lastLoud = now
      resting = false
      CATransaction.begin()
      CATransaction.setAnimationDuration(0.06)
      for (index, bar) in bars.enumerated() {
        bar.bounds.size.height = 3 + 11 * min(1, value * Self.weights[index] * 1.4)
        bar.backgroundColor = truhubBlue.cgColor
      }
      CATransaction.commit()
    } else if !resting && now - lastLoud > 0.25 {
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
      bar.backgroundColor = srgb(0x4D8EFF, 0.55).cgColor
    }
    CATransaction.commit()
  }
}

final class Launcher: NSObject, NSTextFieldDelegate {
  static let height: CGFloat = 32
  static let composerHeight: CGFloat = 42
  static let composerWidth: CGFloat = 368
  private static let font = NSFont.systemFont(ofSize: 12.5, weight: .medium)
  private static let composerFont = NSFont.systemFont(ofSize: 13, weight: .medium)

  private lazy var panel: KeyPanel = {
    let panel = KeyPanel(
      contentRect: NSRect(x: 0, y: 0, width: 160, height: Self.height),
      styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = true
    panel.animationBehavior = .none
    panel.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.popUpMenuWindow)) + 3)
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
    panel.hidesOnDeactivate = false
    panel.isFloatingPanel = true
    panel.becomesKeyOnlyIfNeeded = false
    panel.contentView = stack
    return panel
  }()
  private let stack = PillStack()
  private let background = PillBackground()
  /// The agent's answer, typed out under the pill as it arrives, as Skydive's are.
  private let card = PillBackground()
  private let answerScroll = NSScrollView()
  private let answerView = NSTextView()
  private var answer: [Character] = []
  private var answerShown = 0
  private var typing: Timer?
  private let mark = NSImageView(image: NSImage(data: Data(markSVG.utf8)) ?? NSImage())
  private let badge = NSImageView()
  private let label = NSTextField(labelWithString: "")
  private let divider = NSView()
  private let meter = LevelMeter(frame: NSRect(x: 0, y: 0, width: 14, height: 14))
  private let field = NSTextField()
  private let mic = PillButton(symbol: "mic.fill")
  private let send = PillButton(symbol: "arrow.up")
  private let stop = PillButton(symbol: "stop")
  private let close = PillButton(symbol: "xmark")
  private var failed = false

  private var top: CGPoint?
  /// Where the user or the agent put the pill: its top centre as a fraction of the screen's
  /// visible frame, kept when it follows the pointer to another screen. Nil: above the front window.
  private var pinned: CGPoint?
  private var pointerScreen: NSScreen?
  private var pointerMonitors: [Any] = []
  private var placing = false
  private var generation = 0
  private(set) var composing = false
  private var status = ""
  private var working = false
  private let listener = Listener()
  private var listening = false
  private var heard: [String] = []
  private var heardPartial = ""
  private var sendHeard: DispatchWorkItem?
  /// Words that leave a sentence hanging: after one, the pill waits longer before sending.
  private static let unfinished: Set<String> = [
    "a", "an", "the", "and", "or", "but", "so", "because", "for", "to", "of", "with", "in", "on", "at",
    "from", "about", "like", "is", "was", "are", "if", "that", "which", "my", "your", "um", "uh",
  ]
  private var heardText = ""
  /// The app that had the keyboard before the pill took it; it gets it back after a send.
  private var previousApp: NSRunningApplication?

  override init() {
    super.init()
    label.font = Self.font
    label.textColor = NSColor(white: 1, alpha: 0.92)
    label.lineBreakMode = .byTruncatingTail
    field.isBordered = false
    field.isBezeled = false
    field.drawsBackground = false
    field.focusRingType = .none
    field.font = NSFont.systemFont(ofSize: 13.5)
    field.textColor = srgb(0xF5F7FA)
    field.delegate = self
    field.cell?.isScrollable = true
    field.cell?.wraps = false
    divider.wantsLayer = true
    divider.layer?.backgroundColor = srgb(0xFFFFFF, 0.1).cgColor
    mic.action = { [weak self] in self?.toggleListening() }
    send.style = .accent
    send.action = { [weak self] in self?.submit() }
    stop.style = .danger
    stop.action = { requestStop("button") }
    stop.toolTip = "Stop agent (⌃⌥⎋ or ⎋⎋)"
    close.style = .bare
    close.action = { [weak self] in self?.dismiss() }
    close.toolTip = "Hide Tandem (⌃ then ⇧⇧)"
    for view in [mark, badge, label, divider, meter, field, mic, send, stop, close] as [NSView] {
      background.addSubview(view)
    }
    background.onReset = { [weak self] in self?.place(at: nil) }
    card.onReset = { [weak self] in self?.place(at: nil) }
    answerView.isEditable = false
    answerView.isSelectable = true
    answerView.drawsBackground = false
    answerView.font = NSFont.systemFont(ofSize: 13.5)
    answerView.textColor = srgb(0xF5F7FA)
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
    card.addSubview(answerScroll)
    stack.addSubview(background)
    stack.addSubview(card)
    NotificationCenter.default.addObserver(
      forName: NSWindow.didMoveNotification, object: panel, queue: .main
    ) { [weak self] _ in self?.userMoved() }
  }

  /// Zero when the pill isn't up; screenshots leave this window out.
  var windowNumber: Int { panel.isVisible ? panel.windowNumber : 0 }
  /// While the user types into the pill, the agent's keys go straight to the app it works in.
  var hasKeyboard: Bool { panel.isKeyWindow }
  var isUp: Bool { panel.isVisible && panel.alphaValue > 0 }

  // MARK: Showing

  /// Opens the composer with the keyboard in it, or closes it if it already has the keyboard.
  func toggle() {
    if composing && panel.isKeyWindow { dismiss() } else { summon() }
  }

  func summon() {
    if !composing {
      previousApp = NSWorkspace.shared.frontmostApplication
      reply(["event": "opened"])
    }
    composing = true
    present(anchorAgain: !panel.isVisible)
    panel.makeKeyAndOrderFront(nil)
    panel.makeFirstResponder(field)
  }

  /// The user closes the pill, which ends its session: the next request starts a new thread.
  /// It stays as a status line while the agent works or listens.
  func dismiss() {
    reply(["event": "closed"])
    clearAnswer()
    composing = false
    field.stringValue = ""
    giveBackKeyboard()
    if working || listening { layout() } else { fadeOut(after: 0) }
  }

  /// The agent started on the desktop: show what it's doing.
  func agentWorking(_ words: String) {
    working = true
    failed = false
    status = words
    present(anchorAgain: !panel.isVisible)
  }

  func say(_ words: String) {
    status = words
    if panel.isVisible { layout() }
  }

  /// The agent's turn is over. The pill keeps the word; it leaves unless the user is using it.
  func agentFinished(_ word: String) {
    working = false
    failed = word == "Failed"
    status = word
    guard panel.isVisible else { return }
    layout()
    if !composing && !listening && answer.isEmpty { fadeOut(after: 2.5) }
  }

  func problem(_ text: String) {
    status = text
    failed = true
    present(anchorAgain: !panel.isVisible)
  }

  private func present(anchorAgain: Bool) {
    generation += 1
    if anchorAgain {
      let screen = screenUnderPointer()
      top = pinned.map { spot($0, on: screen) } ?? workingWindowTop(on: screen)
    }
    followPointer(true)
    let appearing = !panel.isVisible || panel.alphaValue < 1
    layout()
    panel.orderFrontRegardless()
    guard appearing else { return }
    NSAnimationContext.runAnimationGroup { context in
      context.duration = 0.18
      context.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1.12, 0.36, 1)
      panel.animator().alphaValue = 1
    }
  }

  private func fadeOut(after delay: TimeInterval) {
    generation += 1
    let mine = generation
    DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [self] in
      guard generation == mine, !composing, !listening, !working, answer.isEmpty else { return }
      NSAnimationContext.runAnimationGroup({ context in
        context.duration = delay == 0 ? 0.14 : 0.3
        context.timingFunction = CAMediaTimingFunction(controlPoints: 0.4, 0, 1, 1)
        panel.animator().alphaValue = 0
      }) { [self] in
        if generation == mine {
          panel.orderOut(nil)
          followPointer(false)
        }
      }
    }
  }

  private func giveBackKeyboard() {
    guard panel.isKeyWindow else { return }
    let app = previousApp ?? NSWorkspace.shared.frontmostApplication
    if let app, app.processIdentifier != getpid() { app.activate() }
  }

  private var typed: Bool { !field.stringValue.trimmingCharacters(in: .whitespaces).isEmpty }

  private func layout() {
    let h = composing ? Self.composerHeight : Self.height
    let big = composing
    let done = !working && status == "Done"
    let stopped = !working && status == "Stopped"
    let shownStatus = listening && !composing && heardText.isEmpty ? "Listening…" : listening ? heardText : status
    let font = big ? Self.composerFont : Self.font
    func width(_ text: String) -> CGFloat {
      // A label's cell pads its text by a few points on each side.
      text.isEmpty ? 0 : ceil((text as NSString).size(withAttributes: [.font: font]).width) + 8
    }

    // Right side, from the edge in.
    var right: [PillButton] = []
    if big {
      if working { right = typed ? [stop, send] : [stop, mic] } else { right = typed ? [send, mic] : [close, mic] }
    } else if working {
      right = listening ? [stop, mic] : [stop]
    } else if listening {
      right = [mic]
    } else if !answer.isEmpty {
      right = [close]
    }
    let inset: CGFloat = big ? 7 : 4
    let gap: CGFloat = big ? 6 : 6
    func side(_ button: PillButton) -> CGFloat { big ? (button === close ? 24 : 28) : 24 }
    let buttonsWidth = right.reduce(0) { $0 + side($1) } + gap * CGFloat(max(0, right.count - 1))

    let markSize: CGFloat = big ? 18 : 16
    let left: CGFloat = big ? 12 : 10
    let textLeft = left + markSize + (big ? 10 : 7)
    let badgeName: String? = failed ? "exclamationmark.triangle.fill" : done ? "checkmark.circle.fill"
      : stopped ? "stop.circle.fill" : nil
    let badgeWidth: CGFloat = badgeName == nil ? 0 : 13 + 5
    let meterWidth: CGFloat = listening ? 14 + 8 : 0
    let w: CGFloat =
      big
      ? Self.composerWidth
      : min(320, max(92, textLeft + meterWidth + badgeWidth + width(shownStatus)
        + (right.isEmpty ? 11 : 9 + buttonsWidth + inset)))

    var x = w - inset
    for button in [mic, send, stop, close] { button.isHidden = !right.contains { $0 === button } }
    for button in right {
      let size = side(button)
      x -= size
      button.frame = NSRect(x: x, y: (h - size) / 2, width: size, height: size)
      x -= gap
    }
    let textRight = (right.isEmpty ? w - 11 : x + gap - 8)

    mark.frame = NSRect(x: left, y: (h - markSize) / 2, width: markSize, height: markSize)
    mark.alphaValue = stopped ? 0.55 : 1
    mic.style = listening ? .accent : .quiet
    mic.toolTip = listening ? "Stop voice listening" : "Start voice listening"
    send.toolTip = working ? "Stop current step and steer (↩)" : "Send (↩)"
    background.rim = failed ? .error : listening ? .listening : composing && panel.isKeyWindow ? .focused : .plain

    var cursor = textLeft
    meter.isHidden = !listening
    if listening {
      meter.frame = NSRect(x: cursor, y: (h - 14) / 2, width: 14, height: 14)
      cursor += 14 + 8
    } else {
      meter.rest()
    }
    badge.isHidden = badgeName == nil || (big && typed)
    if let badgeName, !badge.isHidden {
      let color = failed ? srgb(0xFF6B6B) : done ? srgb(0x34D399) : srgb(0x9DA5B8)
      badge.image = symbolImage(badgeName, size: 13, weight: .medium, tint: color)
      badge.frame = NSRect(x: cursor, y: (h - 14) / 2, width: 14, height: 14)
      cursor += 14 + 5
    }

    label.font = font
    label.textColor = failed ? srgb(0xFFB4B4) : stopped ? srgb(0xC8CDD8) : srgb(0xF5F7FA)
    label.stringValue = shownStatus
    let labelHeight = ceil(font.boundingRectForFont.height)
    if big {
      let prefix = typed || listening || shownStatus.isEmpty ? 0 : min(width(shownStatus), 150)
      label.isHidden = prefix == 0
      label.frame = NSRect(x: cursor, y: (h - labelHeight) / 2, width: prefix, height: labelHeight)
      if prefix > 0 { cursor += prefix + 8 }
      divider.isHidden = prefix == 0
      divider.frame = NSRect(x: cursor, y: (h - 14) / 2, width: 1, height: 14)
      if prefix > 0 { cursor += 1 + 8 }
      field.isHidden = false
      let placeholder =
        listening ? "Listening…" : working ? "Type to steer…" : done ? "Ask next…" : "Tell Tandem what to do…"
      if field.placeholderString != placeholder {
        field.placeholderAttributedString = NSAttributedString(
          string: placeholder,
          attributes: [
            .foregroundColor: prefix > 0 ? srgb(0x7C8394) : srgb(0x8E95A5),
            .font: NSFont.systemFont(ofSize: prefix > 0 ? 13 : 13.5),
          ])
      }
      field.frame = NSRect(x: cursor, y: (h - 18) / 2, width: max(40, textRight - cursor), height: 18)
    } else {
      label.isHidden = false
      divider.isHidden = true
      field.isHidden = true
      label.frame = NSRect(x: cursor, y: (h - labelHeight) / 2, width: max(0, textRight - cursor), height: labelHeight)
    }

    // The answer card hangs under the pill, as wide as the composer, up to a scrolling height.
    let answering = answerShown > 0
    let cardWidth = Self.composerWidth
    let pad: CGFloat = 14
    var cardHeight: CGFloat = 0
    if answering, let container = answerView.textContainer, let manager = answerView.layoutManager {
      container.containerSize = NSSize(width: cardWidth - pad * 2, height: .greatestFiniteMagnitude)
      manager.ensureLayout(for: container)
      cardHeight = min(260, ceil(manager.usedRect(for: container).height) + pad * 2 - 4)
    }
    card.isHidden = !answering
    let fullWidth = answering ? max(w, cardWidth) : w
    let fullHeight = answering ? h + 8 + cardHeight : h

    let anchor = top ?? workingWindowTop(on: screenUnderPointer())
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
      answerScroll.frame = card.bounds.insetBy(dx: pad, dy: pad - 2)
      answerView.frame.size.width = answerScroll.contentSize.width
      card.needsLayout = true
    }
    panel.invalidateShadow()
  }

  // MARK: Typing

  func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
    switch selector {
    case #selector(NSResponder.insertNewline(_:)):
      submit()
      return true
    case #selector(NSResponder.cancelOperation(_:)):
      if field.stringValue.isEmpty { dismiss() } else { field.stringValue = "" }
      return true
    default:
      return false
    }
  }

  func controlTextDidChange(_ notification: Notification) { layout() }

  private func submit() {
    let text = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return }
    field.stringValue = ""
    send(text)
    // The pill stays open for the next request in this session until the user closes it.
    giveBackKeyboard()
    layout()
  }

  /// Hands the user's words to the server. Mid-batch, they stop the batch first: that is steering.
  private func send(_ text: String) {
    failed = false
    if session.busy { stopSignal.set("steer") }
    clearAnswer()
    reply(["event": "prompt", "text": text])
    working = true
    status = "Sending"
    present(anchorAgain: false)
  }

  // MARK: Answering

  /// The agent's answer so far. It types out from where the last one left off, faster the further
  /// behind it is, so it never trails the agent by more than a moment.
  func agentAnswered(_ text: String) {
    let next = Array(text)
    if answerShown > next.count || Array(next.prefix(answerShown)) != Array(answer.prefix(answerShown)) {
      answerShown = 0
    }
    answer = next
    if answer.isEmpty { return clearAnswer() }
    present(anchorAgain: !panel.isVisible)
    guard typing == nil else { return }
    typing = Timer.scheduledTimer(withTimeInterval: 1.0 / 60, repeats: true) { [weak self] _ in self?.typeMore() }
  }

  private func typeMore() {
    let left = answer.count - answerShown
    guard left > 0 else {
      typing?.invalidate()
      typing = nil
      return
    }
    answerShown += max(2, left / 18)
    answerShown = min(answerShown, answer.count)
    answerView.string = String(answer.prefix(answerShown))
    layout()
    answerView.scrollToEndOfDocument(nil)
  }

  private func clearAnswer() {
    typing?.invalidate()
    typing = nil
    answer = []
    answerShown = 0
    answerView.string = ""
    if panel.isVisible { layout() }
  }

  // MARK: Listening

  func toggleListening() {
    if listening {
      stopListening()
    } else {
      listening = true
      heard = []
      heardPartial = ""
      heardText = ""
      present(anchorAgain: !panel.isVisible)
      listener.start(
        onLevel: { [weak self] level in DispatchQueue.main.async { self?.meter.level(level) } },
        onText: { [weak self] text, final in DispatchQueue.main.async { self?.heard(text, final: final) } },
        onFailure: { [weak self] message in
          DispatchQueue.main.async {
            self?.listening = false
            self?.problem(message)
          }
        })
    }
  }

  private func stopListening() {
    listening = false
    listener.stop()
    flushHeard()
    heardText = ""
    if !working && !composing { agentFinished(status) } else { layout() }
  }

  /// Finished phrases gather until the user pauses; then they go as one request.
  private func heard(_ text: String, final: Bool) {
    guard listening else { return }
    if final {
      let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
      if !words.isEmpty { heard.append(words) }
      heardPartial = ""
    } else {
      heardPartial = text
    }
    let shown = (heard + [heardPartial]).joined(separator: " ").trimmingCharacters(in: .whitespaces)
    if !shown.isEmpty {
      heardText = String(shown.suffix(48))
      layout()
    }
    sendHeard?.cancel()
    let item = DispatchWorkItem { [weak self] in self?.flushHeard() }
    sendHeard = item
    DispatchQueue.main.asyncAfter(deadline: .now() + pause(after: shown), execute: item)
  }

  /// How long a silence ends the request. Mid-phrase, or on a word that leaves the sentence
  /// hanging ("the question was for…"), the user is still thinking, so the pill waits longer.
  private func pause(after words: String) -> TimeInterval {
    let last = words.lowercased().split(whereSeparator: { !$0.isLetter && $0 != "'" }).last.map(String.init) ?? ""
    let ended = words.last.map { ".?!".contains($0) } ?? false
    if !heardPartial.isEmpty || Self.unfinished.contains(last) || words.hasSuffix(",") || words.hasSuffix("…") {
      return 4
    }
    return ended ? 2 : 2.8
  }

  private func flushHeard() {
    sendHeard?.cancel()
    let text = heard.joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
    heard = []
    guard !text.isEmpty else { return }
    send(text)
  }

  // MARK: Placement

  /// Puts the pill's top centre at a global point, or back above the front window when nil.
  /// It stays where it's put, at the same spot on whichever screen the pointer goes to.
  func place(at p: CGPoint?) {
    if let p {
      let screen = screen(containing: p) ?? screenUnderPointer()
      pinned = fraction(of: p, on: screen)
      top = p
    } else {
      pinned = nil
      top = workingWindowTop(on: screenUnderPointer())
    }
    if panel.isVisible { layout() }
  }

  /// The user dragged the pill.
  private func userMoved() {
    guard !placing, panel.isVisible else { return }
    let mainHeight = CGDisplayBounds(CGMainDisplayID()).height
    let p = CGPoint(x: panel.frame.midX, y: mainHeight - panel.frame.maxY)
    top = p
    pinned = fraction(of: p, on: panel.screen ?? screenUnderPointer())
  }

  /// While the pill is up, it moves to the screen the pointer moves to.
  private func followPointer(_ on: Bool) {
    guard on != !pointerMonitors.isEmpty else { return }
    if !on {
      pointerMonitors.forEach(NSEvent.removeMonitor)
      pointerMonitors = []
      return
    }
    pointerScreen = screenUnderPointer()
    let check: (NSEvent) -> Void = { [weak self] _ in self?.pointerMoved() }
    let kinds: NSEvent.EventTypeMask = [.mouseMoved, .leftMouseDragged, .rightMouseDragged]
    pointerMonitors = [
      NSEvent.addGlobalMonitorForEvents(matching: kinds, handler: check) as Any,
      NSEvent.addLocalMonitorForEvents(matching: kinds) { check($0); return $0 } as Any,
    ]
  }

  private func pointerMoved() {
    let screen = screenUnderPointer()
    guard screen.frame != pointerScreen?.frame else { return }
    pointerScreen = screen
    // Dragging the pill itself carries it across; it lands where it's dropped.
    guard NSEvent.pressedMouseButtons == 0 || !panel.frame.contains(NSEvent.mouseLocation) else { return }
    guard panel.isVisible else { return }
    top = pinned.map { spot($0, on: screen) } ?? workingWindowTop(on: screen)
    layout()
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

  /// A screen's visible frame in global points, top-left origin.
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

  /// The top centre of the front app's window if it's on this screen, else of the screen.
  private func workingWindowTop(on screen: NSScreen) -> CGPoint {
    let area = visibleRect(of: screen)
    let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier
    let windows =
      CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
      as? [[String: Any]] ?? []
    for window in windows
    where (window[kCGWindowOwnerPID as String] as? pid_t) == pid && (window[kCGWindowLayer as String] as? Int) == 0 {
      if let bounds = window[kCGWindowBounds as String] as? NSDictionary,
        let rect = CGRect(dictionaryRepresentation: bounds), rect.width > 200, rect.height > 100,
        area.contains(CGPoint(x: rect.midX, y: rect.midY))
      {
        return CGPoint(x: rect.midX, y: max(rect.minY, safeTop(at: CGPoint(x: rect.midX, y: rect.midY))) + 12)
      }
    }
    return CGPoint(x: area.midX, y: safeTop(at: CGPoint(x: area.midX, y: area.midY)) + 12)
  }

  /// The highest y on that point's screen clear of the menu bar and the camera notch.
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

// MARK: - Summoning: hold Control, press Shift twice

final class SummonGesture {
  private var lastShift = Date.distantPast
  private var shiftDown = false

  /// Fed every flagsChanged the user makes. Shift pressed twice within 0.45 s, with Control held.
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

// MARK: - Listening: on-device transcription of the microphone, until turned off

final class Listener {
  private var engine: AVAudioEngine?
  private var continuation: AsyncStream<AnalyzerInput>.Continuation?
  private var analyzer: SpeechAnalyzer?
  private var task: Task<Void, Never>?

  func start(
    onLevel: @escaping (CGFloat) -> Void, onText: @escaping (String, Bool) -> Void,
    onFailure: @escaping (String) -> Void
  ) {
    stop()
    task = Task { [weak self] in
      do {
        guard SpeechTranscriber.isAvailable else { throw ListenFailure("Speech recognition isn't available") }
        guard await AVCaptureDevice.requestAccess(for: .audio) else {
          throw ListenFailure("Allow the microphone for TruHub")
        }
        let locale =
          await SpeechTranscriber.supportedLocale(equivalentTo: Locale.current) ?? Locale(identifier: "en-US")
        let transcriber = SpeechTranscriber(
          locale: locale, transcriptionOptions: [], reportingOptions: [.volatileResults], attributeOptions: [])
        if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
          try await request.downloadAndInstall()
        }
        guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]) else {
          throw ListenFailure("No audio format for speech")
        }
        let analyzer = SpeechAnalyzer(modules: [transcriber])
        let (stream, continuation) = AsyncStream<AnalyzerInput>.makeStream()
        let engine = AVAudioEngine()
        let input = engine.inputNode
        let inputFormat = input.outputFormat(forBus: 0)
        guard let converter = AVAudioConverter(from: inputFormat, to: format) else {
          throw ListenFailure("Can't read the microphone")
        }
        input.installTap(onBus: 0, bufferSize: 4096, format: inputFormat) { buffer, _ in
          onLevel(Listener.level(of: buffer))
          let ratio = format.sampleRate / inputFormat.sampleRate
          let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 16
          guard let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { return }
          var fed = false
          var error: NSError?
          converter.convert(to: out, error: &error) { _, status in
            if fed {
              status.pointee = .noDataNow
              return nil
            }
            fed = true
            status.pointee = .haveData
            return buffer
          }
          if error == nil, out.frameLength > 0 { continuation.yield(AnalyzerInput(buffer: out)) }
        }
        engine.prepare()
        try engine.start()
        self?.engine = engine
        self?.continuation = continuation
        self?.analyzer = analyzer
        try await analyzer.start(inputSequence: stream)
        for try await result in transcriber.results {
          onText(String(result.text.characters), result.isFinal)
        }
      } catch is CancellationError {
      } catch let failure as ListenFailure {
        onFailure(failure.message)
      } catch {
        onFailure("Listening stopped: \(error.localizedDescription)")
      }
    }
  }

  func stop() {
    engine?.inputNode.removeTap(onBus: 0)
    engine?.stop()
    engine = nil
    continuation?.finish()
    continuation = nil
    if let analyzer { Task { try? await analyzer.finalizeAndFinishThroughEndOfInput() } }
    analyzer = nil
    task?.cancel()
    task = nil
  }

  private static func level(of buffer: AVAudioPCMBuffer) -> CGFloat {
    guard let samples = buffer.floatChannelData?[0] else { return 0 }
    let count = Int(buffer.frameLength)
    guard count > 0 else { return 0 }
    var sum: Float = 0
    for index in 0..<count { sum += samples[index] * samples[index] }
    let rms = sqrt(sum / Float(count))
    return CGFloat(min(1, max(0, (20 * log10(max(rms, 1e-6)) + 50) / 40)))
  }
}

struct ListenFailure: Error {
  let message: String
  init(_ message: String) { self.message = message }
}
