// ConfirmPill.swift: Skydive's interactive ClickPausePill + active HID pacingTabTap.
// Displays a floating Liquid Glass countdown pill (+12 pt right / -13 pt below target) with a
// 32x32 circular progress ring and "Tab to <label> now". Pressing physical Tab is swallowed so
// the underlying app never sees it, and immediately continues the batch.

import AppKit
import QuartzCore

final class ConfirmPillView: NSView {
  override var isFlipped: Bool { true }

  private let glass = NSGlassEffectView()
  private let content = NSView()
  private let trackLayer = CAShapeLayer()
  private let progressLayer = CAShapeLayer()
  private let textLabel = NSTextField(labelWithString: "")

  override init(frame: NSRect) {
    super.init(frame: frame)
    wantsLayer = true
    glass.style = .regular
    glass.cornerRadius = 16
    content.wantsLayer = true
    content.layer?.isGeometryFlipped = true
    glass.contentView = content
    addSubview(glass)

    // 18x18 circular countdown track + progress arc centered in 32x32 leading box.
    let ringRect = CGRect(x: 7, y: 7, width: 18, height: 18)
    let center = CGPoint(x: ringRect.midX, y: ringRect.midY)
    let circlePath = CGMutablePath()
    circlePath.addArc(center: center, radius: 9, startAngle: -.pi / 2, endAngle: 1.5 * .pi, clockwise: false)

    trackLayer.path = circlePath
    trackLayer.fillColor = nil
    trackLayer.strokeColor = NSColor.labelColor.withAlphaComponent(0.28).cgColor
    trackLayer.lineWidth = 2.2
    content.layer?.addSublayer(trackLayer)

    progressLayer.path = circlePath
    progressLayer.fillColor = nil
    progressLayer.strokeColor = NSColor.labelColor.cgColor
    progressLayer.lineWidth = 2.2
    progressLayer.lineCap = .round
    progressLayer.strokeEnd = 0
    content.layer?.addSublayer(progressLayer)

    textLabel.font = NSFont.systemFont(ofSize: 12.5, weight: .semibold)
    textLabel.textColor = .labelColor
    textLabel.lineBreakMode = .byTruncatingTail
    content.addSubview(textLabel)
  }

  required init?(coder: NSCoder) { fatalError() }

  func configure(label: String) -> NSSize {
    let text = "Tab to \(label) now"
    textLabel.stringValue = text
    let textWidth = ceil((text as NSString).size(withAttributes: [.font: textLabel.font!]).width) + 4
    let width = 32 + textWidth + 13
    let size = NSSize(width: max(120, min(320, width)), height: 32)
    frame = NSRect(origin: .zero, size: size)
    glass.frame = bounds
    content.frame = bounds
    let textH = ceil(textLabel.font!.boundingRectForFont.height)
    textLabel.frame = NSRect(x: 32, y: (32 - textH) / 2, width: size.width - 32 - 13, height: textH)
    return size
  }

  func setProgress(_ value: Double) {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    progressLayer.strokeEnd = CGFloat(max(0, min(1, value)))
    CATransaction.commit()
  }
}

final class ConfirmPill {
  enum Outcome {
    case elapsed
    case continuedByTab
    case cancelled
    case stopped
  }

  private let lock = NSLock()
  private var panel: NSPanel?
  private let pillView = ConfirmPillView(frame: NSRect(x: 0, y: 0, width: 180, height: 32))
  private var displayLink: CADisplayLink?
  private var tabTap: CFMachPort?
  private var tabSource: CFRunLoopSource?
  private var active = false
  private var outcome: Outcome?
  private var startTime: CFTimeInterval = 0
  private var duration: CFTimeInterval = 1.0
  private var semaphore: DispatchSemaphore?

  var windowNumber: Int? {
    guard let p = panel, p.isVisible else { return nil }
    return p.windowNumber
  }

  func cancel() {
    finish(with: .cancelled)
  }

  /// Presents ClickPausePill at `point` for `seconds` and waits until elapsed, Tab pressed, cancelled, or stopped.
  func run(at point: CGPoint, seconds: Double, label: String) throws -> Outcome {
    let sem = DispatchSemaphore(value: 0)
    lock.withLock {
      active = true
      outcome = nil
      duration = max(0.05, seconds)
      startTime = CACurrentMediaTime()
      semaphore = sem
    }

    onMain {
      let size = self.pillView.configure(label: label)
      self.pillView.setProgress(0)
      let p = self.panel ?? {
        let p = overlayPanel(frame: NSRect(origin: .zero, size: size), levelOffset: 3)
        p.setAccessibilityElement(false)
        p.setAccessibilityHidden(true)
        p.isExcludedFromWindowsMenu = true
        p.contentView = self.pillView
        self.panel = p
        return p
      }()

      // Skydive ClickPausePill offset: +12 pt right, -13 pt below target, flipping cleanly inside visibleFrame.
      let cocoa = cocoaPoint(point)
      var origin = NSPoint(x: cocoa.x + 12, y: cocoa.y - 13 - size.height)
      let screen = NSScreen.screens.first(where: { NSMouseInRect(cocoa, $0.frame, false) }) ?? NSScreen.main
      if let room = screen?.visibleFrame.insetBy(dx: 16, dy: 16) {
        if origin.x + size.width > room.maxX { origin.x = cocoa.x - 12 - size.width }
        if origin.y < room.minY { origin.y = cocoa.y + 13 }
        origin.x = min(max(origin.x, room.minX), room.maxX - size.width)
        origin.y = min(max(origin.y, room.minY), room.maxY - size.height)
      }
      p.setFrame(NSRect(origin: origin, size: size), display: true)
      p.alphaValue = 1
      p.orderFrontRegardless()
      captureEngine.refreshFilter()

      self.installTabTap()
      let link = self.pillView.displayLink(target: self, selector: #selector(self.tick(_:)))
      link.add(to: .main, forMode: .common)
      self.displayLink = link
    }

    while true {
      if stopRequested() {
        finish(with: .stopped)
        throw Stopped()
      }
      pointer.renew()
      if sem.wait(timeout: .now() + 0.04) == .success {
        break
      }
    }

    let result = lock.withLock { outcome ?? .elapsed }
    if result == .stopped { throw Stopped() }
    return result
  }

  @objc private func tick(_ link: CADisplayLink) {
    let now = CACurrentMediaTime()
    let (isActive, start, dur) = lock.withLock { (active, startTime, duration) }
    guard isActive else { return }
    let p = min(1.0, max(0.0, (now - start) / dur))
    pillView.setProgress(p)
    if p >= 1.0 {
      finish(with: .elapsed)
    }
  }

  /// Active HID EventTap that swallows physical Tab (`keyCode == 48`) to continue immediately.
  private func installTabTap() {
    removeTabTap()
    let mask = (CGEventMask(1) << CGEventType.keyDown.rawValue) | (CGEventMask(1) << CGEventType.keyUp.rawValue)
    tabTap = CGEvent.tapCreate(
      tap: .cghidEventTap,
      place: .headInsertEventTap,
      options: .defaultTap,
      eventsOfInterest: mask,
      callback: { _, type, event, refcon in
        guard let refcon else { return Unmanaged.passUnretained(event) }
        let me = Unmanaged<ConfirmPill>.fromOpaque(refcon).takeUnretainedValue()
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
          if let tap = me.tabTap { CGEvent.tapEnable(tap: tap, enable: true) }
          return Unmanaged.passUnretained(event)
        }
        if event.getIntegerValueField(.eventSourceUnixProcessID) == 0,
          event.getIntegerValueField(.keyboardEventKeycode) == 48  // Tab
        {
          if type == .keyDown {
            me.finish(with: .continuedByTab)
          }
          return nil  // Swallow Tab so underlying app never sees it
        }
        return Unmanaged.passUnretained(event)
      },
      userInfo: Unmanaged.passUnretained(self).toOpaque())
    guard let tabTap else { return }
    let src = CFMachPortCreateRunLoopSource(nil, tabTap, 0)
    tabSource = src
    CFRunLoopAddSource(CFRunLoopGetMain(), src, .commonModes)
    CGEvent.tapEnable(tap: tabTap, enable: true)
  }

  private func removeTabTap() {
    if let tabTap {
      CGEvent.tapEnable(tap: tabTap, enable: false)
      CFMachPortInvalidate(tabTap)
    }
    if let tabSource {
      CFRunLoopRemoveSource(CFRunLoopGetMain(), tabSource, .commonModes)
    }
    tabTap = nil
    tabSource = nil
  }

  private func finish(with result: Outcome) {
    let sem: DispatchSemaphore? = lock.withLock {
      guard active else { return nil }
      active = false
      outcome = result
      let s = semaphore
      semaphore = nil
      return s
    }
    guard let sem else { return }
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.displayLink?.invalidate()
      self.displayLink = nil
      self.removeTabTap()
      self.panel?.orderOut(nil)
      captureEngine.refreshFilter()
    }
    sem.signal()
  }
}

let confirmPill = ConfirmPill()
