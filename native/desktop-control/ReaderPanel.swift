// ReaderPanel.swift: a floating, draggable Liquid Glass card for text too long for a speech bubble
// (the `reader` op behind `tandem_show`). Only the card itself takes the mouse; it opens scrolled to
// the top, beside what it is about when the op says, else near the top right of the display in use.

import AppKit

/// Takes the keyboard without activating the helper. The helper has no menu bar menu to carry
/// Escape, ⌘C or ⌘A, so the window handles them.
private final class ReaderWindow: NSPanel {
  var onEscape: () -> Void = {}
  override var canBecomeKey: Bool { true }

  override func sendEvent(_ event: NSEvent) {
    if event.type == .keyDown, event.keyCode == UInt16(escapeKeyCode) { return onEscape() }
    super.sendEvent(event)
  }

  override func performKeyEquivalent(with event: NSEvent) -> Bool {
    guard event.modifierFlags.intersection(.deviceIndependentFlagsMask) == .command,
      let text = firstResponder as? NSTextView
    else { return super.performKeyEquivalent(with: event) }
    switch event.charactersIgnoringModifiers {
    case "c": text.copy(nil)
    case "a": text.selectAll(nil)
    default: return super.performKeyEquivalent(with: event)
    }
    return true
  }
}

private final class ReaderHeader: NSView {
  var onDrag: () -> Void = {}
  override var isFlipped: Bool { true }
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
  override func mouseDown(with event: NSEvent) {
    if event.cgEvent?.getIntegerValueField(.eventSourceUserData) == eventTag { return }
    onDrag()
    window?.performDrag(with: event)
  }
}

private final class ReaderContent: NSView {
  override var isFlipped: Bool { true }
}

final class ReaderPanel: TandemSurface {
  private static let width: CGFloat = 460
  private static let maxHeight: CGFloat = 420
  private static let minHeight: CGFloat = 140
  private static let headerHeight: CGFloat = 40
  private static let pad: CGFloat = 16
  private static let margin: CGFloat = 20
  private static let font = NSFont.systemFont(ofSize: 14)

  private let window = ReaderWindow(
    contentRect: NSRect(x: 0, y: 0, width: width, height: maxHeight),
    styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
  private let glass = NSGlassEffectView()
  private let content = ReaderContent()
  private let header = ReaderHeader()
  private let title = NSTextField(labelWithString: "")
  private let copyButton = PillButton(symbol: "doc.on.doc")
  private let closeButton = PillButton(symbol: "xmark")
  private let scroll = NSTextView.scrollableTextView()
  private(set) var size = CGSize(width: width, height: maxHeight)
  /// Its place is the user's until it closes.
  private var dragged = false
  let takesMouse = true
  private var body: NSTextView { scroll.documentView as! NSTextView }

  init() {
    window.isOpaque = false
    window.backgroundColor = .clear
    window.hasShadow = true
    window.hidesOnDeactivate = false
    window.animationBehavior = .none
    window.isExcludedFromWindowsMenu = true
    window.becomesKeyOnlyIfNeeded = true
    window.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.popUpMenuWindow)) + 2)
    window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
    window.onEscape = { [weak self] in self?.dismiss() }

    header.onDrag = { [weak self] in
      guard let self else { return }
      self.dragged = true
      tandemCards.release(self)
    }

    title.font = .boldSystemFont(ofSize: 14)
    title.lineBreakMode = .byTruncatingTail
    copyButton.toolTip = "Copy"
    copyButton.action = { [weak self] in self?.copyText() }
    closeButton.style = .bare
    closeButton.toolTip = "Close (Escape)"
    closeButton.action = { [weak self] in self?.dismiss() }
    for view in [title, copyButton, closeButton] as [NSView] { header.addSubview(view) }

    scroll.drawsBackground = false
    scroll.autohidesScrollers = true
    scroll.scrollerStyle = .overlay
    body.isEditable = false
    body.isSelectable = true
    body.isRichText = false
    body.drawsBackground = false
    body.font = Self.font
    body.textColor = .labelColor
    body.textContainerInset = .zero
    body.textContainer?.lineFragmentPadding = 0

    content.addSubview(header)
    content.addSubview(scroll)
    glass.style = .regular
    glass.cornerRadius = 18
    glass.contentView = content
    window.contentView = glass
  }

  var interactiveWindowNumbers: [Int] { window.isVisible ? [window.windowNumber] : [] }

  func setPointerPassthrough(_ on: Bool) { window.ignoresMouseEvents = on }

  /// Opens or replaces the card; empty text takes it away.
  func show(title heading: String, text: String, anchor: CardAnchor? = nil) {
    guard !text.isEmpty else { return dismiss() }
    title.stringValue = heading
    body.string = text

    let textWidth = Self.width - Self.pad * 2
    let measured = (text as NSString).boundingRect(
      with: NSSize(width: textWidth, height: 10_000), options: [.usesLineFragmentOrigin, .usesFontLeading],
      attributes: [.font: Self.font])
    let display = activeDisplay()
    let screen = NSScreen.screens.first {
      $0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID == display.id
    }
    let room = (screen ?? NSScreen.screens[0]).visibleFrame.insetBy(dx: Self.margin, dy: Self.margin)
    let height = min(
      Self.maxHeight, room.height,
      max(Self.minHeight, ceil(measured.height) + Self.headerHeight + Self.pad + 4))
    size = CGSize(width: Self.width, height: height)
    if let anchor, !dragged {
      layout(width: Self.width, height: height)
      tandemCards.place(self, id: "reader", anchor: anchor)
      return body.scroll(.zero)
    }
    tandemCards.forget(self)
    // An open card on this display stays where the user left it, growing downward.
    let stays = window.isVisible && room.intersects(window.frame) && window.screen == screen
    let left = stays ? window.frame.minX : room.maxX - Self.width
    let top = stays ? window.frame.maxY : room.maxY
    window.setFrame(
      NSRect(x: left, y: max(room.minY, top - height), width: Self.width, height: height), display: true)
    layout(width: Self.width, height: height)
    window.orderFrontRegardless()
    body.scroll(.zero)
  }

  func dismiss() {
    window.orderOut(nil)
    body.string = ""
    dragged = false
    tandemCards.forget(self)
  }

  var windowNumber: Int { window.isVisible ? window.windowNumber : 0 }
  var frame: CGRect {
    globalRect(fromCocoa: window.frame, primaryHeight: CGDisplayBounds(CGMainDisplayID()).height)
  }

  func move(to rect: CGRect) {
    window.setFrame(NSRect(origin: cocoaPoint(CGPoint(x: rect.minX, y: rect.maxY)), size: rect.size), display: true)
  }

  func show() { if !window.isVisible { window.orderFrontRegardless() } }
  func hide() { window.orderOut(nil) }

  private func layout(width: CGFloat, height: CGFloat) {
    glass.frame = NSRect(x: 0, y: 0, width: width, height: height)
    content.frame = glass.bounds
    header.frame = NSRect(x: 0, y: 0, width: width, height: Self.headerHeight)
    closeButton.frame = NSRect(x: width - 34, y: 8, width: 24, height: 24)
    copyButton.frame = NSRect(x: width - 68, y: 6, width: 28, height: 28)
    title.frame = NSRect(x: Self.pad, y: 11, width: width - Self.pad - 76, height: 18)
    scroll.frame = NSRect(
      x: Self.pad, y: Self.headerHeight, width: width - Self.pad * 2,
      height: height - Self.headerHeight - Self.pad)
  }

  private func copyText() {
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(body.string, forType: .string)
    copyButton.symbol = "checkmark"
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { [weak self] in
      self?.copyButton.symbol = "doc.on.doc"
    }
  }
}

let readerPanel = ReaderPanel()
