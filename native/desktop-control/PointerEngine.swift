// PointerEngine.swift: private cursor/focus bindings, per-turn pointer borrowing with 60 Hz
// keep-hidden re-assertion, parked user cursor panel, PointerPassthrough + delivery verification,
// physical user-input takeover & quiet periods, UCKeyTranslate typing, pixel scrolling, and HID
// event construction with full Skydive behavioral parity.

import AppKit
import ApplicationServices
import Carbon.HIToolbox

// MARK: - Private macOS bindings (all optional; missing symbols degrade gracefully)

final class PrivateAPI {
  typealias MainConnectionID = @convention(c) () -> Int32
  typealias SetConnectionProperty = @convention(c) (Int32, Int32, CFString, CFTypeRef) -> Int32
  typealias SetWindowProperty = @convention(c) (Int32, UInt32, CFString, CFTypeRef) -> Int32
  typealias CursorIsVisible = @convention(c) () -> Bool
  typealias CoreCursorSet = @convention(c) (Int32, Int32, UnsafeMutablePointer<Int32>) -> Int32
  typealias GetSymbolicHotKeyValue = @convention(c) (
    Int32, UnsafeMutablePointer<UInt16>, UnsafeMutablePointer<UInt16>, UnsafeMutablePointer<UInt32>
  ) -> Int32
  typealias IsSymbolicHotKeyEnabled = @convention(c) (Int32) -> Bool
  typealias StealKeyFocus = @convention(c) (Int32, UInt32, UnsafeMutablePointer<UInt32>) -> Int32
  typealias ReleaseKeyFocus = @convention(c) (UInt32) -> Int32

  static let shared = PrivateAPI()

  let mainConnectionID: MainConnectionID?
  let setConnectionProperty: SetConnectionProperty?
  let setWindowProperty: SetWindowProperty?
  let cursorIsVisible: CursorIsVisible?
  let coreCursorSet: CoreCursorSet?
  let getSymbolicHotKeyValue: GetSymbolicHotKeyValue?
  let isSymbolicHotKeyEnabled: IsSymbolicHotKeyEnabled?
  let stealKeyFocus: StealKeyFocus?
  let releaseKeyFocus: ReleaseKeyFocus?

  private init() {
    let global = dlopen(nil, RTLD_NOW)
    let skyLight = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_NOW)
    let hiServices = dlopen(
      "/System/Library/Frameworks/ApplicationServices.framework/Frameworks/HIServices.framework/HIServices",
      RTLD_NOW)

    func resolve<T>(_ name: String, in handles: [UnsafeMutableRawPointer?], as type: T.Type) -> T? {
      for handle in handles {
        if let sym = dlsym(handle, name) { return unsafeBitCast(sym, to: type) }
      }
      return nil
    }

    mainConnectionID = resolve("CGSMainConnectionID", in: [global, skyLight], as: MainConnectionID.self)
      ?? resolve("SLSMainConnectionID", in: [skyLight], as: MainConnectionID.self)
    setConnectionProperty = resolve("CGSSetConnectionProperty", in: [global, skyLight], as: SetConnectionProperty.self)
      ?? resolve("SLSSetConnectionProperty", in: [skyLight], as: SetConnectionProperty.self)
    setWindowProperty = resolve("CGSSetWindowProperty", in: [global, skyLight], as: SetWindowProperty.self)
      ?? resolve("SLSSetWindowProperty", in: [skyLight], as: SetWindowProperty.self)
    cursorIsVisible = resolve("CGCursorIsVisible", in: [global, skyLight], as: CursorIsVisible.self)
    coreCursorSet = resolve("CoreCursorSetAndReturnSeed", in: [global, hiServices], as: CoreCursorSet.self)
    getSymbolicHotKeyValue = resolve("CGSGetSymbolicHotKeyValue", in: [skyLight, global], as: GetSymbolicHotKeyValue.self)
      ?? resolve("SLSGetSymbolicHotKeyValue", in: [skyLight], as: GetSymbolicHotKeyValue.self)
    isSymbolicHotKeyEnabled = resolve("CGSIsSymbolicHotKeyEnabled", in: [skyLight, global], as: IsSymbolicHotKeyEnabled.self)
      ?? resolve("SLSIsSymbolicHotKeyEnabled", in: [skyLight], as: IsSymbolicHotKeyEnabled.self)
    stealKeyFocus = resolve("CPSStealKeyFocusReturningID", in: [global, skyLight], as: StealKeyFocus.self)
    releaseKeyFocus = resolve("CPSReleaseKeyFocusWithID", in: [global, skyLight], as: ReleaseKeyFocus.self)
  }

  func setCursorInBackground(_ on: Bool) -> Bool {
    guard let mainConnectionID, let setConnectionProperty else { return false }
    let cid = mainConnectionID()
    return setConnectionProperty(
      cid, cid, "SetsCursorInBackground" as CFString, NSNumber(value: on ? 1 : 0)) == 0
  }

  func markIgnoreForCapturePicker(windowNumber: Int) {
    guard windowNumber > 0, let mainConnectionID, let setWindowProperty else { return }
    let cid = mainConnectionID()
    _ = setWindowProperty(
      cid, UInt32(windowNumber), "IgnoreForScreencaptureWindowSelection" as CFString, kCFBooleanTrue)
  }

  func isSystemCursorVisible() -> Bool? {
    cursorIsVisible?()
  }

  /// Sets the macOS system cursor shape even while Tandem is not the frontmost app.
  func setBackgroundCursor(_ cursor: NSCursor) {
    guard let mainConnectionID, let coreCursorSet else {
      cursor.set()
      return
    }
    let selector = NSSelectorFromString("_coreCursorType")
    guard cursor.responds(to: selector),
      let imp = cursor.method(for: selector)
    else {
      cursor.set()
      return
    }
    typealias CoreTypeFn = @convention(c) (AnyObject, Selector) -> Int
    let fn = unsafeBitCast(imp, to: CoreTypeFn.self)
    let coreType = fn(cursor, selector)
    guard coreType != NSNotFound else {
      cursor.set()
      return
    }
    backgroundCursorAccess.withAccess {
      var seed: Int32 = 0
      _ = coreCursorSet(mainConnectionID(), Int32(coreType), &seed)
    }
  }

  func symbolicHotKey(_ id: Int32) -> (key: CGKeyCode, flags: UInt64)? {
    guard let getSymbolicHotKeyValue, let isSymbolicHotKeyEnabled else { return nil }
    var character: UInt16 = 0
    var code: UInt16 = 0
    var modifiers: UInt32 = 0
    guard isSymbolicHotKeyEnabled(id),
      getSymbolicHotKeyValue(id, &character, &code, &modifiers) == 0,
      code != 0xFFFF
    else { return nil }
    return (CGKeyCode(code), UInt64(modifiers))
  }
}

/// Refcounted RAII access to `SetsCursorInBackground`, shared by cursor hiding and pill hover cursors.
final class BackgroundCursorAccess {
  private let lock = NSLock()
  private var refCount = 0

  @discardableResult
  func acquire() -> Bool {
    lock.withLock {
      if refCount == 0 {
        _ = PrivateAPI.shared.setCursorInBackground(true)
      }
      refCount += 1
      return true
    }
  }

  func release() {
    lock.withLock {
      guard refCount > 0 else { return }
      refCount -= 1
      if refCount == 0 {
        _ = PrivateAPI.shared.setCursorInBackground(false)
      }
    }
  }

  func withAccess(_ body: () -> Void) {
    acquire()
    defer { release() }
    body()
  }
}

let backgroundCursorAccess = BackgroundCursorAccess()

// MARK: - PointerHover: post-warp hover re-sync for interactive ink platters & close buttons

final class PointerHover {
  private let lock = NSLock()
  private var observers: [(CGPoint) -> Void] = []
  private var scheduled = false

  func addObserver(_ handler: @escaping (CGPoint) -> Void) {
    lock.withLock { observers.append(handler) }
  }

  func notify(at point: CGPoint) {
    let handlers = lock.withLock { observers }
    guard !handlers.isEmpty else { return }
    if Thread.isMainThread {
      for h in handlers { h(point) }
    } else {
      DispatchQueue.main.async { for h in handlers { h(point) } }
    }
  }

  /// Coalesces one main-queue hover re-sync after programmatic warps (which emit no mouseMoved).
  func notifyWarp() {
    let shouldSchedule = lock.withLock { () -> Bool in
      guard !observers.isEmpty, !scheduled else { return false }
      scheduled = true
      return true
    }
    guard shouldSchedule else { return }
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      let handlers = self.lock.withLock { () -> [(CGPoint) -> Void] in
        self.scheduled = false
        return self.observers
      }
      let p = pointerLocation()
      for h in handlers { h(p) }
    }
  }
}

let pointerHover = PointerHover()

// MARK: - Parked user cursor panel (frozen user pointer while agent borrows real hardware pointer)

final class ParkedCursorPanel: NSObject {
  private var panel: NSPanel?
  private let imageView = NSImageView()
  private var cursorScale: CGFloat = 1.0
  private var currentCursor: NSCursor = .arrow
  private var parkedPoint: CGPoint?
  private var visible = false
  private let uaDefaults = UserDefaults(suiteName: "com.apple.universalaccess")
  private var kvoContext = 0

  override init() {
    super.init()
    readAccessibilityScale()
    uaDefaults?.addObserver(self, forKeyPath: "mouseDriverCursorSize", options: [.new], context: &kvoContext)
  }

  deinit {
    uaDefaults?.removeObserver(self, forKeyPath: "mouseDriverCursorSize", context: &kvoContext)
  }

  override func observeValue(
    forKeyPath keyPath: String?, of object: Any?, change: [NSKeyValueChangeKey: Any]?,
    context: UnsafeMutableRawPointer?
  ) {
    guard context == &kvoContext else {
      super.observeValue(forKeyPath: keyPath, of: object, change: change, context: context)
      return
    }
    DispatchQueue.main.async { [weak self] in
      self?.readAccessibilityScale()
      if let self, self.visible, let p = self.parkedPoint {
        self.show(at: p, cursor: self.currentCursor)
      }
    }
  }

  private func readAccessibilityScale() {
    let raw = uaDefaults?.double(forKey: "mouseDriverCursorSize") ?? 1.0
    cursorScale = CGFloat(raw >= 1.0 && raw <= 4.0 ? raw : 1.0)
  }

  private func ensurePanel() -> NSPanel {
    if let panel { return panel }
    let p = overlayPanel(frame: NSRect(x: 0, y: 0, width: 32, height: 32), levelOffset: 2)
    p.setAccessibilityElement(false)
    p.setAccessibilityHidden(true)
    p.isExcludedFromWindowsMenu = true
    imageView.imageScaling = .scaleProportionallyUpOrDown
    p.contentView = imageView
    panel = p
    return p
  }

  func show(at point: CGPoint, cursor: NSCursor? = nil) {
    let chosen = cursor ?? launcher.cursorShape(at: point)
    currentCursor = chosen
    parkedPoint = point
    let p = ensurePanel()
    let img = chosen.image
    let scaledSize = NSSize(width: img.size.width * cursorScale, height: img.size.height * cursorScale)
    let hot = NSPoint(x: chosen.hotSpot.x * cursorScale, y: chosen.hotSpot.y * cursorScale)
    imageView.image = img
    imageView.frame = NSRect(origin: .zero, size: scaledSize)
    let cocoa = cocoaPoint(point)
    let origin = NSPoint(x: cocoa.x - hot.x, y: cocoa.y - (scaledSize.height - hot.y))
    p.setFrame(NSRect(origin: origin, size: scaledSize), display: true)
    if !visible {
      visible = true
      p.alphaValue = 1
      p.orderFrontRegardless()
    }
  }

  /// 64 pt smoothstep proximity fade when the agent cursor nears the user's parked cursor.
  func updateProximity(agentPoint: CGPoint?) {
    guard visible, let p = panel, let parked = parkedPoint else { return }
    guard let agentPoint else {
      p.alphaValue = 1
      return
    }
    let d = hypot(parked.x - agentPoint.x, parked.y - agentPoint.y)
    if d >= 64 {
      if p.alphaValue != 1 { p.alphaValue = 1 }
    } else {
      let t = max(0, min(1, d / 64))
      p.alphaValue = CGFloat(t * t * (3 - 2 * t))
    }
  }

  func hide() {
    guard visible else { return }
    visible = false
    parkedPoint = nil
    panel?.orderOut(nil)
  }
}

let parkedCursor = ParkedCursorPanel()

// MARK: - Pointer borrowing (per-turn hold, 60 Hz keep-hidden, dead-man watchdog, user takeover)

final class Pointer {
  private let lock = NSLock()
  private var held = false
  private var hidden = false
  private var parked = CGPoint.zero
  private var userMoved = false
  private var userFinalPoint: CGPoint?
  private var heartbeat = Date()
  private var _agentLocation: CGPoint?
  private var keepHiddenTimer: DispatchSourceTimer?

  private lazy var watchdog: DispatchSourceTimer = {
    let timer = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "t3.desktop.watchdog"))
    timer.schedule(deadline: .now(), repeating: 0.25)
    timer.setEventHandler { [weak self] in self?.expireLease() }
    timer.resume()
    return timer
  }()

  var isHeld: Bool { lock.withLock { held } }

  /// Where the user's own mouse is: parked while the agent borrows the pointer.
  var userLocation: CGPoint { lock.withLock { held ? parked : nil } ?? pointerLocation() }

  /// Persistent agent cursor position across steps and turns, so glides never teleport back to the user's mouse.
  var agentLocation: CGPoint {
    get { lock.withLock { _agentLocation } ?? pointerLocation() }
    set { lock.withLock { _agentLocation = newValue } }
  }

  var hasAgentLocation: Bool { lock.withLock { _agentLocation != nil } }

  func resetAgentLocation() { lock.withLock { _agentLocation = nil } }

  func renew() { lock.withLock { heartbeat = Date() } }

  /// Acquires pointer control for the turn/reply (no-op if already held).
  func take(initialTarget: CGPoint? = nil) {
    _ = watchdog
    let (didAcquire, parkedPos, warpTarget): (Bool, CGPoint, CGPoint?) = lock.withLock {
      heartbeat = Date()
      if held { return (false, parked, nil) }
      held = true
      parked = pointerLocation()
      userMoved = false
      userFinalPoint = nil
      let target = _agentLocation ?? initialTarget ?? parked
      _agentLocation = target
      return (true, parked, target)
    }
    guard didAcquire else { return }
    hide()
    startKeepHiddenTimer()
    DispatchQueue.main.async { parkedCursor.show(at: parkedPos) }
    if let warpTarget, hypot(warpTarget.x - parkedPos.x, warpTarget.y - parkedPos.y) > 0.5 {
      warp(clampToDisplays(warpTarget))
    }
  }

  /// Immediate hand-back when the user physically moves their mouse > 1 pt mid-action.
  func userTookOver(at physicalPoint: CGPoint) {
    let shouldNotify = lock.withLock { () -> Bool in
      guard held else { return false }
      held = false
      userMoved = true
      userFinalPoint = physicalPoint
      return true
    }
    guard shouldNotify else { return }
    stopKeepHiddenTimer()
    show()
    DispatchQueue.main.async {
      parkedCursor.hide()
      cursorEngine.handBack()
      stopSignal.set("user-input")
    }
  }

  /// Releases pointer control at the end of a turn/reply (warps back unless the user took over).
  func release() {
    let restoreTo: CGPoint? = lock.withLock {
      guard held else { return nil }
      held = false
      return userMoved ? nil : parked
    }
    stopKeepHiddenTimer()
    if let restoreTo { warp(clampToDisplays(restoreTo)) }
    show()
    DispatchQueue.main.async { parkedCursor.hide() }
  }

  /// Warps the real pointer with zero local-event suppression so the user's mouse never freezes.
  func warp(_ p: CGPoint) {
    let source = CGEventSource(stateID: .combinedSessionState)
    let previous = source?.localEventsSuppressionInterval
    source?.localEventsSuppressionInterval = 0
    CGWarpMouseCursorPosition(p)
    if let previous { source?.localEventsSuppressionInterval = previous }
    pointerHover.notifyWarp()
  }

  private func hide() {
    let shouldHide = lock.withLock { () -> Bool in
      guard !hidden else { return false }
      hidden = true
      return true
    }
    guard shouldHide else { return }
    backgroundCursorAccess.acquire()
    if CGDisplayHideCursor(CGMainDisplayID()) != .success {
      backgroundCursorAccess.release()
      lock.withLock { hidden = false }
    }
  }

  private func show() {
    let shouldShow = lock.withLock { () -> Bool in
      guard hidden else { return false }
      hidden = false
      return true
    }
    guard shouldShow else { return }
    CGDisplayShowCursor(CGMainDisplayID())
    backgroundCursorAccess.release()
  }

  /// 60 Hz keep-hidden check (matches Skydive's 0.016 s timer): re-hides if another app un-hid the cursor.
  private func startKeepHiddenTimer() {
    lock.withLock {
      keepHiddenTimer?.cancel()
      let timer = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "t3.desktop.keephidden"))
      timer.schedule(deadline: .now() + 0.016, repeating: 0.016)
      timer.setEventHandler { [weak self] in self?.keepHiddenTick() }
      keepHiddenTimer = timer
      timer.resume()
    }
  }

  private func stopKeepHiddenTimer() {
    lock.withLock {
      keepHiddenTimer?.cancel()
      keepHiddenTimer = nil
    }
  }

  private func keepHiddenTick() {
    let active = lock.withLock { held && hidden }
    guard active else { return }
    // Keep the dead-man lease alive while the session/turn actively holds control.
    if onMain({ session.active }) { renew() }
    if PrivateAPI.shared.isSystemCursorVisible() == true {
      // macOS or an activated app un-hid the cursor; re-balance and hide again.
      CGDisplayShowCursor(CGMainDisplayID())
      _ = CGDisplayHideCursor(CGMainDisplayID())
    }
  }

  private func expireLease() {
    let expired = lock.withLock { hidden && Date().timeIntervalSince(heartbeat) > 1.0 }
    if expired {
      stopKeepHiddenTimer()
      show()
      DispatchQueue.main.async { parkedCursor.hide() }
    }
  }

  func clampToDisplays(_ p: CGPoint) -> CGPoint {
    let all = displays()
    if all.contains(where: { $0.bounds.contains(p) }) { return p }
    guard let nearest = all.min(by: { distance(p, $0.bounds) < distance(p, $1.bounds) }) else { return p }
    let b = nearest.bounds
    return CGPoint(x: min(max(p.x, b.minX), b.maxX - 1), y: min(max(p.y, b.minY), b.maxY - 1))
  }

  private func distance(_ p: CGPoint, _ r: CGRect) -> Double {
    let dx = max(r.minX - p.x, 0, p.x - r.maxX)
    let dy = max(r.minY - p.y, 0, p.y - r.maxY)
    return dx * dx + dy * dy
  }
}

let pointer = Pointer()

// MARK: - PointerPassthrough & Event Delivery Verification

final class PointerPassthrough {
  private let lock = NSLock()
  private var observed: [CGEventType: UInt64] = [:]
  private var deliveryTap: CFMachPort?
  private let ownPid = Int64(getpid())
  private var passthroughActive = false

  func install() {
    let types: [CGEventType] = [
      .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp,
      .mouseMoved, .leftMouseDragged, .rightMouseDragged, .scrollWheel,
      .otherMouseDown, .otherMouseUp, .otherMouseDragged,
    ]
    let mask = types.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << $1.rawValue) }
    deliveryTap = CGEvent.tapCreate(
      tap: .cgAnnotatedSessionEventTap,
      place: .tailAppendEventTap,
      options: .listenOnly,
      eventsOfInterest: mask,
      callback: { _, type, event, refcon in
        guard let refcon else { return Unmanaged.passUnretained(event) }
        let me = Unmanaged<PointerPassthrough>.fromOpaque(refcon).takeUnretainedValue()
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
          if let tap = me.deliveryTap { CGEvent.tapEnable(tap: tap, enable: true) }
        } else if event.getIntegerValueField(.eventSourceUnixProcessID) == me.ownPid
          || event.getIntegerValueField(.eventSourceUserData) == eventTag
        {
          let ts = event.timestamp
          me.lock.withLock {
            if ts >= (me.observed[type] ?? 0) { me.observed[type] = ts }
          }
        }
        return Unmanaged.passUnretained(event)
      },
      userInfo: Unmanaged.passUnretained(self).toOpaque())
    guard let deliveryTap else { return }
    let source = CFMachPortCreateRunLoopSource(nil, deliveryTap, 0)
    CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
    CGEvent.tapEnable(tap: deliveryTap, enable: true)
  }

  /// Makes Tandem's own interactive windows click-through and polls WindowServer (2 ms, up to 1 s)
  /// until the top window at `point` is no longer one of Tandem's own windows.
  func ensureClickThrough(at point: CGPoint) {
    let ownIDs: Set<Int> = onMain {
      if !passthroughActive {
        passthroughActive = true
        launcher.setPointerPassthrough(true)
        inkEngine.setPointerPassthrough(true)
        readerPanel.setPointerPassthrough(true)
        tandemCards.hideCloseButton()
      }
      return Set(
        launcher.ownWindowNumbers + inkEngine.interactiveWindowNumbers
          + readerPanel.interactiveWindowNumbers + tandemCards.interactiveWindowNumbers)
    }
    guard !ownIDs.isEmpty else { return }
    let cocoa = cocoaPoint(point)
    let deadline = Date().addingTimeInterval(1.0)
    while Date() < deadline {
      let topWindow = onMain { NSWindow.windowNumber(at: cocoa, belowWindowWithWindowNumber: 0) }
      if !ownIDs.contains(topWindow) { return }
      Thread.sleep(forTimeInterval: 0.002)
    }
  }

  func endClickThrough() {
    onMain {
      guard passthroughActive else { return }
      passthroughActive = false
      launcher.setPointerPassthrough(false)
      inkEngine.setPointerPassthrough(false)
      readerPanel.setPointerPassthrough(false)
    }
  }

  /// Waits up to `timeout` (polling every 2 ms) until the session tap observes `type` at `>= timestamp`.
  func waitForDelivery(type: CGEventType, timestamp: UInt64, timeout: TimeInterval = 0.25) {
    guard deliveryTap != nil else { return }
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
      let seen = lock.withLock { observed[type] ?? 0 }
      if seen >= timestamp { return }
      if stopRequested() { return }
      Thread.sleep(forTimeInterval: 0.002)
    }
  }
}

let pointerPassthrough = PointerPassthrough()

// MARK: - User Input Monitor (physical classification, takeover, quiet periods, Escape, shortcuts)

enum PhysicalInputKind: Int {
  case pointer = 0
  case keyboard = 1
  case click = 2
}

final class UserInputMonitor {
  private let lock = NSLock()
  private var tap: CFMachPort?
  private var lastEscape = Date.distantPast
  private var lastPhysical: [PhysicalInputKind: TimeInterval] = [:]
  private var heldButtons: Set<Int64> = []
  private var heldKeys: Set<Int64> = []
  // Skydive's extra quiet periods default to 0 ms (waits only during active input / held keys).
  var extraQuietSeconds: [PhysicalInputKind: TimeInterval] = [.pointer: 0, .keyboard: 0, .click: 0]

  func install() {
    let types: [CGEventType] = [
      .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp,
      .mouseMoved, .leftMouseDragged, .rightMouseDragged, .scrollWheel,
      .otherMouseDown, .otherMouseUp, .otherMouseDragged,
      .keyDown, .keyUp, .flagsChanged,
    ]
    let mask = types.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << $1.rawValue) }
    tap = CGEvent.tapCreate(
      tap: .cgAnnotatedSessionEventTap,
      place: .tailAppendEventTap,
      options: .listenOnly,
      eventsOfInterest: mask,
      callback: { _, type, event, refcon in
        guard let refcon else { return Unmanaged.passUnretained(event) }
        let monitor = Unmanaged<UserInputMonitor>.fromOpaque(refcon).takeUnretainedValue()
        monitor.handle(type: type, event: event)
        return Unmanaged.passUnretained(event)
      },
      userInfo: Unmanaged.passUnretained(self).toOpaque())
    guard let tap else { return }
    let source = CFMachPortCreateRunLoopSource(nil, tap, 0)
    CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
    CGEvent.tapEnable(tap: tap, enable: true)
  }

  private func isPhysical(_ type: CGEventType, _ event: CGEvent) -> Bool {
    if event.getIntegerValueField(.eventSourceUnixProcessID) != 0 { return false }
    let ud = event.getIntegerValueField(.eventSourceUserData)
    if ud == eventTag || (ud >> 32) == 0x534B_5942 { return false }
    if [.mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged].contains(type) {
      return event.getIntegerValueField(.mouseEventDeltaX) != 0
        || event.getIntegerValueField(.mouseEventDeltaY) != 0
    }
    return true
  }

  private func handle(type: CGEventType, event: CGEvent) {
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
      if let tap { CGEvent.tapEnable(tap: tap, enable: true) }
      let control: [CGKeyCode] = [59, 62]
      controlKeyWatcher.isBack(
        controlIsDown: control.contains { CGEventSource.keyState(.hidSystemState, key: $0) })
      return
    }
    guard isPhysical(type, event) else { return }

    let now = CACurrentMediaTime()
    controlKeyWatcher.saw(
      type, keyCode: event.getIntegerValueField(.keyboardEventKeycode), flags: event.flags, at: now)

    switch type {
    case .flagsChanged:
      lock.withLock { lastPhysical[.keyboard] = now }
      summonGesture.flagsChanged(event)

    case .keyDown:
      let code = event.getIntegerValueField(.keyboardEventKeycode)
      let autorepeat = event.getIntegerValueField(.keyboardEventAutorepeat)
      lock.withLock {
        lastPhysical[.keyboard] = now
        heldKeys.insert(code)
      }
      if code == Int64(escapeKeyCode), autorepeat == 0 {
        // Skydive double-Escape window: 1.0 second.
        if Date().timeIntervalSince(lastEscape) < 1.0 {
          DispatchQueue.main.async { requestStop("escape") }
        }
        lastEscape = Date()
      }

    case .keyUp:
      let code = event.getIntegerValueField(.keyboardEventKeycode)
      lock.withLock {
        lastPhysical[.keyboard] = now
        heldKeys.remove(code)
      }

    case .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged:
      let loc = event.location
      lock.withLock { lastPhysical[.pointer] = now }
      pointerHover.notify(at: loc)
      // If the agent currently holds the pointer and the user physically moves > 1 pt from the
      // expected agent position, hand the real cursor back immediately.
      if pointer.isHeld {
        let expected = pointer.agentLocation
        if hypot(loc.x - expected.x, loc.y - expected.y) > 1.0 {
          pointer.userTookOver(at: loc)
        }
      } else {
        // Voice-mode lingering cursor: if user approaches within 64 pt, send it back to the Blossom.
        DispatchQueue.main.async { cursorEngine.userMovedRealPointer(to: loc) }
      }

    case .leftMouseDown, .rightMouseDown, .otherMouseDown:
      let btn = event.getIntegerValueField(.mouseEventButtonNumber)
      lock.withLock {
        lastPhysical[.click] = now
        heldButtons.insert(btn)
      }
      if pointer.isHeld { pointer.userTookOver(at: event.location) }

    case .leftMouseUp, .rightMouseUp, .otherMouseUp:
      let btn = event.getIntegerValueField(.mouseEventButtonNumber)
      lock.withLock {
        lastPhysical[.click] = now
        heldButtons.remove(btn)
      }

    case .scrollWheel:
      lock.withLock { lastPhysical[.click] = now }

    default:
      break
    }
  }

  /// How long the user's own mouse and keyboard have been quiet; nil before their first input.
  func idleMs() -> Int? {
    // Asked of the system: a missed mouse-up would leave `heldButtons` held for good.
    let pressed: [CGMouseButton] = [.left, .right, .center]
    if !pointer.isHeld, pressed.contains(where: { CGEventSource.buttonState(.hidSystemState, button: $0) }) {
      return 0
    }
    guard let last = lock.withLock({ lastPhysical.values.max() }) else { return nil }
    return max(0, Int((CACurrentMediaTime() - last) * 1000))
  }

  /// Waits while the user is physically holding a button/key or inside an active quiet window.
  func waitForQuiet(_ kinds: [PhysicalInputKind]) throws {
    let deadline = Date().addingTimeInterval(2.0)
    while Date() < deadline {
      if stopRequested() { throw Stopped() }
      let wait = lock.withLock { () -> TimeInterval in
        if !heldButtons.isEmpty || (kinds.contains(.keyboard) && !heldKeys.isEmpty) {
          return 0.016
        }
        let now = CACurrentMediaTime()
        var needed: TimeInterval = 0
        for kind in kinds {
          if let t = lastPhysical[kind] {
            let extra = extraQuietSeconds[kind] ?? 0
            let until = t + extra
            if until > now { needed = max(needed, until - now) }
          }
        }
        return needed
      }
      if wait <= 0 { return }
      pointer.renew()
      Thread.sleep(forTimeInterval: min(0.02, wait))
    }
  }
}

let userInputMonitor = UserInputMonitor()

// MARK: - Keyboard layout keycode lookup via UCKeyTranslate (for faithful `type`)

final class KeyboardLayout {
  struct Mapping {
    let keyCode: CGKeyCode
    let shift: Bool
    let option: Bool
  }

  static let shared = KeyboardLayout()
  private var table: [Character: Mapping] = [:]

  private init() {
    rebuild()
  }

  func rebuild() {
    var result: [Character: Mapping] = [
      "\n": Mapping(keyCode: 36, shift: false, option: false),
      "\r": Mapping(keyCode: 36, shift: false, option: false),
      "\t": Mapping(keyCode: 48, shift: false, option: false),
      " ": Mapping(keyCode: 49, shift: false, option: false),
    ]
    guard let source = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue(),
      let raw = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData)
    else {
      table = result
      return
    }
    let data = Unmanaged<CFData>.fromOpaque(raw).takeUnretainedValue() as Data
    let kbType = UInt32(LMGetKbdType())
    let combos: [(shift: Bool, option: Bool, modState: UInt32)] = [
      (false, false, 0),
      (true, false, UInt32(shiftKey >> 8)),
      (false, true, UInt32(optionKey >> 8)),
      (true, true, UInt32((shiftKey | optionKey) >> 8)),
    ]
    data.withUnsafeBytes { bytes in
      guard let layoutPtr = bytes.baseAddress?.assumingMemoryBound(to: UCKeyboardLayout.self) else { return }
      for combo in combos {
        for keyCode in UInt16(0)..<128 {
          var deadKeyState: UInt32 = 0
          var chars = [UniChar](repeating: 0, count: 4)
          var length = 0
          let status = UCKeyTranslate(
            layoutPtr,
            keyCode,
            UInt16(kUCKeyActionDisplay),
            combo.modState,
            kbType,
            OptionBits(kUCKeyTranslateNoDeadKeysBit),
            &deadKeyState,
            chars.count,
            &length,
            &chars)
          guard status == noErr, length == 1 else { continue }
          let str = String(utf16CodeUnits: chars, count: length)
          guard let ch = str.first, result[ch] == nil else { continue }
          result[ch] = Mapping(keyCode: CGKeyCode(keyCode), shift: combo.shift, option: combo.option)
        }
      }
    }
    table = result
  }

  func mapping(for ch: Character) -> Mapping? { table[ch] }
}

// MARK: - HID Event Posting, Glides, Clicks, Drags, Pixel Scroll, Typing

let eventSource = CGEventSource(stateID: .privateState)

enum MoveSpeedPreset: String {
  case balanced
  case deliberate
  case fast

  var pointsPerSecond: Double {
    switch self {
    case .balanced: 5200
    case .deliberate: 2600
    case .fast: .infinity
    }
  }
}

final class Held {
  var button: CGMouseButton?
  var keys: [CGKeyCode] = []
  var flags: UInt64 = 0
  var isEmpty: Bool { button == nil && keys.isEmpty && flags == 0 }

  var modifierNames: [String] {
    var names: [String] = []
    if flags & 0x100000 != 0 { names.append("cmd") }
    if flags & 0x20000 != 0 { names.append("shift") }
    if flags & 0x40000 != 0 { names.append("ctrl") }
    if flags & 0x80000 != 0 { names.append("alt") }
    if flags & 0x800000 != 0 { names.append("fn") }
    return names
  }
}

let held = Held()
var currentSpeedPreset: MoveSpeedPreset = .balanced

struct LastClickRecord {
  let button: CGMouseButton
  let point: CGPoint
  let flags: UInt64
  let time: TimeInterval
  let count: Int
}

var lastClickRecord: LastClickRecord?

let modifierKeys: [(flag: UInt64, key: CGKeyCode)] = [
  (0x100000, 55), (0x20000, 56), (0x40000, 59), (0x80000, 58), (0x800000, 63),
]

func mouseTypes(_ button: CGMouseButton) -> (down: CGEventType, up: CGEventType, dragged: CGEventType) {
  switch button {
  case .left: (.leftMouseDown, .leftMouseUp, .leftMouseDragged)
  case .right: (.rightMouseDown, .rightMouseUp, .rightMouseDragged)
  default: (.otherMouseDown, .otherMouseUp, .otherMouseDragged)
  }
}

let unacceleratedDeltaXField = CGEventField(rawValue: 170)!
let unacceleratedDeltaYField = CGEventField(rawValue: 171)!

func setMouseDeltas(_ event: CGEvent?, dx: Double, dy: Double) {
  guard let event else { return }
  let ix = Int64(dx.rounded())
  let iy = Int64(dy.rounded())
  event.setIntegerValueField(.mouseEventDeltaX, value: ix)
  event.setIntegerValueField(.mouseEventDeltaY, value: iy)
  event.setIntegerValueField(unacceleratedDeltaXField, value: ix)
  event.setIntegerValueField(unacceleratedDeltaYField, value: iy)
}

/// When the current `act` batch first posted input, for the timing log.
var firstPostedAt: TimeInterval?

func notePosted() {
  if firstPostedAt == nil { firstPostedAt = ProcessInfo.processInfo.systemUptime }
}

func postMouse(_ event: CGEvent?, waitForDelivery: Bool = true) {
  guard let event else { return }
  notePosted()
  let ts = DispatchTime.now().uptimeNanoseconds
  event.timestamp = ts
  event.setIntegerValueField(.eventSourceUserData, value: eventTag)
  event.post(tap: .cghidEventTap)
  if waitForDelivery {
    pointerPassthrough.waitForDelivery(type: event.type, timestamp: ts)
  }
}

/// Posts a keyboard event; routes to frontmost app PID while the Tandem pill holds keyboard focus.
func postKey(_ event: CGEvent?) {
  guard let event else { return }
  notePosted()
  event.timestamp = DispatchTime.now().uptimeNanoseconds
  event.setIntegerValueField(.eventSourceUserData, value: eventTag)
  let target = onMain { launcher.hasKeyboard ? NSWorkspace.shared.frontmostApplication?.processIdentifier : nil }
  if let target, target != getpid() {
    event.postToPid(target)
  } else {
    event.post(tap: .cghidEventTap)
  }
}

func postModifierFlagsChanged(keyCode: CGKeyCode, flags: UInt64) {
  guard let event = CGEvent(keyboardEventSource: eventSource, virtualKey: keyCode, keyDown: false) else { return }
  event.type = .flagsChanged
  event.flags = CGEventFlags(rawValue: flags)
  postKey(event)
}

func smoothstep(_ t: Double) -> Double { t * t * (3 - 2 * t) }

/// Skydive's critically damped spring easing: (1 - (1 + 7t) * e^(-7t)) / 0.99088.
func springEase(_ t: Double) -> Double {
  let clamped = max(0, min(1, t))
  if clamped >= 1 { return 1 }
  return (1.0 - (1.0 + 7.0 * clamped) * exp(-7.0 * clamped)) / 0.99088
}

/// Skydive's logarithmic duration for preset moves (calibrated at 600 pt), or linear for explicit pt/s.
func moveDuration(
  distance: Double, preset: MoveSpeedPreset? = nil, explicitSpeed: Double? = nil, explicitMs: Double? = nil
) -> Double {
  if distance < 1 { return 0 }
  if let explicitMs { return max(0, explicitMs / 1000.0) }
  if let explicitSpeed {
    if explicitSpeed > 5200 { return 0 }
    return distance / max(1, explicitSpeed)
  }
  let chosen = preset ?? currentSpeedPreset
  if chosen == .fast { return 0 }
  return log1p(distance / 100.0) * 600.0 / log(7.0) / chosen.pointsPerSecond
}

func hold(button: CGMouseButton?, keyCode: CGKeyCode?, flags: UInt64) throws {
  if let button {
    if held.button != nil { return }
    try userInputMonitor.waitForQuiet([.pointer, .click, .keyboard])
    pointer.take()
    let p = pointer.agentLocation
    pointerPassthrough.ensureClickThrough(at: p)
    held.button = button
    lastClickRecord = nil
    DispatchQueue.main.async { cursorEngine.setDragging(true, at: p) }
    let event = CGEvent(
      mouseEventSource: eventSource, mouseType: mouseTypes(button).down, mouseCursorPosition: p, mouseButton: button)
    event?.flags = CGEventFlags(rawValue: held.flags)
    event?.setIntegerValueField(.mouseEventClickState, value: 1)
    setMouseDeltas(event, dx: 0, dy: 0)
    postMouse(event)
    return
  }
  try userInputMonitor.waitForQuiet([.keyboard])
  for (flag, key) in modifierKeys where flags & flag != 0 && held.flags & flag == 0 {
    held.flags |= flag
    postModifierFlagsChanged(keyCode: key, flags: held.flags)
  }
  if let keyCode, !held.keys.contains(keyCode) {
    held.keys.append(keyCode)
    let event = CGEvent(keyboardEventSource: eventSource, virtualKey: keyCode, keyDown: true)
    event?.flags = CGEventFlags(rawValue: held.flags)
    postKey(event)
  }
}

func releaseHeld() {
  lastClickRecord = nil
  if let button = held.button {
    held.button = nil
    let p = pointer.agentLocation
    let event = CGEvent(
      mouseEventSource: eventSource, mouseType: mouseTypes(button).up, mouseCursorPosition: p, mouseButton: button)
    event?.flags = CGEventFlags(rawValue: held.flags)
    event?.setIntegerValueField(.mouseEventClickState, value: 1)
    setMouseDeltas(event, dx: 0, dy: 0)
    postMouse(event)
    DispatchQueue.main.async { cursorEngine.setDragging(false, at: p) }
  }
  for key in held.keys.reversed() {
    let event = CGEvent(keyboardEventSource: eventSource, virtualKey: key, keyDown: false)
    event?.flags = CGEventFlags(rawValue: held.flags)
    postKey(event)
  }
  held.keys = []
  for (flag, key) in modifierKeys.reversed() where held.flags & flag != 0 {
    held.flags &= ~flag
    postModifierFlagsChanged(keyCode: key, flags: held.flags)
  }
  pointerPassthrough.endClickThrough()
}

func glide(
  to rawTarget: CGPoint,
  relativeX: Bool = false,
  relativeY: Bool = false,
  dragging: CGMouseButton? = nil,
  preset: MoveSpeedPreset? = nil,
  speed: Double? = nil,
  ms: Double? = nil
) throws {
  let button = dragging ?? held.button
  let firstAppearance = !cursorEngine.isShown
  let start = pointer.hasAgentLocation ? pointer.agentLocation : pointerLocation()
  let target = pointer.clampToDisplays(
    CGPoint(
      x: relativeX ? start.x + rawTarget.x : rawTarget.x,
      y: relativeY ? start.y + rawTarget.y : rawTarget.y))
  pointer.take(initialTarget: start)
  pointerPassthrough.ensureClickThrough(at: target)

  let dist = hypot(target.x - start.x, target.y - start.y)
  if dist > 0.5 { lastClickRecord = nil }
  let duration = moveDuration(distance: dist, preset: preset, explicitSpeed: speed, explicitMs: ms)
  let type: CGEventType = button.map { mouseTypes($0).dragged } ?? .mouseMoved

  if firstAppearance {
    DispatchQueue.main.async {
      cursorEngine.emergeFromBlossom(to: target, duration: max(0.20, duration))
    }
  }

  let begun = Date()
  var previous = start
  var done = false
  while !done {
    if stopRequested() { throw Stopped() }
    let elapsed = Date().timeIntervalSince(begun)
    let t = duration <= 0 ? 1.0 : min(1.0, elapsed / duration)
    done = t >= 1.0
    let s = button != nil ? smoothstep(t) : springEase(t)
    let p = CGPoint(
      x: (start.x + (target.x - start.x) * s).rounded(),
      y: (start.y + (target.y - start.y) * s).rounded())
    let dx = p.x - previous.x
    let dy = p.y - previous.y
    previous = p
    pointer.agentLocation = p

    // Pure HID event delivery — NO per-tick CGWarpMouseCursorPosition!
    let event = CGEvent(
      mouseEventSource: eventSource, mouseType: type, mouseCursorPosition: p, mouseButton: button ?? .left)
    if held.flags != 0 { event?.flags = CGEventFlags(rawValue: held.flags) }
    event?.setIntegerValueField(.mouseEventClickState, value: 1)
    setMouseDeltas(event, dx: dx, dy: dy)
    postMouse(event, waitForDelivery: done)

    let stepDuration = duration > 0 ? duration : nil
    DispatchQueue.main.async {
      cursorEngine.move(to: p, dragging: button != nil, explicitDuration: done ? nil : stepDuration)
      parkedCursor.updateProximity(agentPoint: p)
    }
    pointer.renew()
    if !done { Thread.sleep(forTimeInterval: 0.008) }
  }
}

func click(at target: CGPoint?, button: CGMouseButton, count: Int) throws {
  try userInputMonitor.waitForQuiet([.pointer, .click, .keyboard])
  if let target {
    try glide(to: target)
  } else {
    pointer.take()
  }
  let p = pointer.agentLocation
  pointerPassthrough.ensureClickThrough(at: p)
  let (down, up, _) = mouseTypes(button)

  for i in 1...count {
    if stopRequested() { throw Stopped() }
    let now = CACurrentMediaTime()
    let clickState: Int
    if i == 1, let prev = lastClickRecord,
      prev.button == button,
      hypot(prev.point.x - p.x, prev.point.y - p.y) < 2.0,
      prev.flags == held.flags,
      now - prev.time <= NSEvent.doubleClickInterval
    {
      clickState = prev.count + 1
    } else if i > 1, let prev = lastClickRecord {
      clickState = prev.count + 1
    } else {
      clickState = i
    }
    lastClickRecord = LastClickRecord(button: button, point: p, flags: held.flags, time: now, count: clickState)

    // Down
    DispatchQueue.main.async { cursorEngine.click(down: true, at: p) }
    let downEvent = CGEvent(
      mouseEventSource: eventSource, mouseType: down, mouseCursorPosition: p, mouseButton: button)
    downEvent?.setIntegerValueField(.mouseEventClickState, value: Int64(clickState))
    if held.flags != 0 { downEvent?.flags = CGEventFlags(rawValue: held.flags) }
    setMouseDeltas(downEvent, dx: 0, dy: 0)
    postMouse(downEvent, waitForDelivery: true)

    // Skydive hold between down and up: 0.25 ms (+ delivery confirmation above).
    Thread.sleep(forTimeInterval: 0.00025)

    // Up
    DispatchQueue.main.async { cursorEngine.click(down: false, at: p) }
    let upEvent = CGEvent(
      mouseEventSource: eventSource, mouseType: up, mouseCursorPosition: p, mouseButton: button)
    upEvent?.setIntegerValueField(.mouseEventClickState, value: Int64(clickState))
    if held.flags != 0 { upEvent?.flags = CGEventFlags(rawValue: held.flags) }
    setMouseDeltas(upEvent, dx: 0, dy: 0)
    postMouse(upEvent, waitForDelivery: true)

    if i < count { Thread.sleep(forTimeInterval: 0.01) }
  }
}

func drag(from a: CGPoint, to b: CGPoint) throws {
  try userInputMonitor.waitForQuiet([.pointer, .click, .keyboard])
  try glide(to: a)
  pointerPassthrough.ensureClickThrough(at: a)
  lastClickRecord = nil
  DispatchQueue.main.async { cursorEngine.setDragging(true, at: a) }
  let down = CGEvent(
    mouseEventSource: eventSource, mouseType: .leftMouseDown, mouseCursorPosition: a, mouseButton: .left)
  if held.flags != 0 { down?.flags = CGEventFlags(rawValue: held.flags) }
  down?.setIntegerValueField(.mouseEventClickState, value: 1)
  setMouseDeltas(down, dx: 0, dy: 0)
  postMouse(down, waitForDelivery: true)
  Thread.sleep(forTimeInterval: 0.016)
  defer {
    let end = pointer.agentLocation
    DispatchQueue.main.async { cursorEngine.setDragging(false, at: end) }
  }
  let moved = Result { try glide(to: b, dragging: .left) }
  // A stopped drag lets go where it got to; the button must never stay down.
  let end = if case .success = moved { b } else { pointer.agentLocation }
  let up = CGEvent(
    mouseEventSource: eventSource, mouseType: .leftMouseUp, mouseCursorPosition: end, mouseButton: .left)
  if held.flags != 0 { up?.flags = CGEventFlags(rawValue: held.flags) }
  up?.setIntegerValueField(.mouseEventClickState, value: 1)
  setMouseDeltas(up, dx: 0, dy: 0)
  postMouse(up, waitForDelivery: true)
  try moved.get()
}

/// Smooth pixel-unit scrolling (`kCGScrollEventUnitPixel`) with location and held modifiers preserved.
func scroll(at target: CGPoint?, dx: Int32, dy: Int32, pixels: Bool) throws {
  try userInputMonitor.waitForQuiet([.click])
  if let target {
    try glide(to: target)
  } else {
    pointer.take()
  }
  let p = pointer.agentLocation
  pointerPassthrough.ensureClickThrough(at: p)

  let totalX = Double(pixels ? dx : dx * 36)
  let totalY = Double(pixels ? dy : dy * 36)
  let steps = max(1, min(14, Int(ceil(max(abs(totalX), abs(totalY)) / 24.0))))
  var sentX = 0
  var sentY = 0
  for step in 1...steps {
    if stopRequested() { throw Stopped() }
    let t = smoothstep(Double(step) / Double(steps))
    let targetX = Int((totalX * t).rounded())
    let targetY = Int((totalY * t).rounded())
    let stepX = Int32(targetX - sentX)
    let stepY = Int32(targetY - sentY)
    sentX = targetX
    sentY = targetY
    guard stepX != 0 || stepY != 0 else { continue }
    let event = CGEvent(
      scrollWheelEvent2Source: eventSource,
      units: .pixel,
      wheelCount: 2,
      wheel1: stepY,
      wheel2: stepX,
      wheel3: 0)
    event?.location = p
    if held.flags != 0 { event?.flags = CGEventFlags(rawValue: held.flags) }
    postMouse(event, waitForDelivery: step == steps)
    pointer.renew()
    if step < steps { Thread.sleep(forTimeInterval: 0.008) }
  }
}

/// Types text using real keyboard-layout keycodes via `UCKeyTranslate` + `CGEventKeyboardSetUnicodeString`.
func type(_ text: String) throws {
  try userInputMonitor.waitForQuiet([.keyboard])
  for character in text {
    if stopRequested() { throw Stopped() }
    let units = Array(String(character).utf16)
    let mapping = KeyboardLayout.shared.mapping(for: character)
    let keyCode = mapping?.keyCode ?? 0
    var tempFlags = held.flags
    let needShift = (mapping?.shift == true) && (tempFlags & 0x20000 == 0)
    let needOpt = (mapping?.option == true) && (tempFlags & 0x80000 == 0)

    if needShift {
      tempFlags |= 0x20000
      postModifierFlagsChanged(keyCode: 56, flags: tempFlags)
    }
    if needOpt {
      tempFlags |= 0x80000
      postModifierFlagsChanged(keyCode: 58, flags: tempFlags)
    }

    for down in [true, false] {
      let event = CGEvent(keyboardEventSource: eventSource, virtualKey: keyCode, keyDown: down)
      event?.flags = CGEventFlags(rawValue: tempFlags)
      // For Return and Tab, let macOS handle the real keycode cleanly; set Unicode for printable characters.
      if character != "\n" && character != "\r" && character != "\t" {
        event?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
      }
      postKey(event)
      Thread.sleep(forTimeInterval: 0.00025)
    }

    if needOpt {
      tempFlags &= ~0x80000
      postModifierFlagsChanged(keyCode: 58, flags: tempFlags)
    }
    if needShift {
      tempFlags &= ~0x20000
      postModifierFlagsChanged(keyCode: 56, flags: tempFlags)
    }
    pointer.renew()
  }
}

func press(keyCode: CGKeyCode, flags: UInt64) throws {
  try userInputMonitor.waitForQuiet([.keyboard])
  let combined = flags | held.flags
  var addedModifiers: [(flag: UInt64, key: CGKeyCode)] = []
  var activeFlags = held.flags
  for entry in modifierKeys where flags & entry.flag != 0 && held.flags & entry.flag == 0 {
    activeFlags |= entry.flag
    addedModifiers.append(entry)
    postModifierFlagsChanged(keyCode: entry.key, flags: activeFlags)
  }
  for down in [true, false] {
    let event = CGEvent(keyboardEventSource: eventSource, virtualKey: keyCode, keyDown: down)
    event?.flags = CGEventFlags(rawValue: combined)
    postKey(event)
    Thread.sleep(forTimeInterval: 0.002)
  }
  for entry in addedModifiers.reversed() {
    activeFlags &= ~entry.flag
    postModifierFlagsChanged(keyCode: entry.key, flags: activeFlags)
  }
}
