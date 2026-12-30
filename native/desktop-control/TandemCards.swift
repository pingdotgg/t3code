// The cards Tandem's live session puts on screen (docs/internals/26_tandem-turns-redesign.md): each
// sits beside its target and moves with it, or near the cursor when it is about nothing on screen.
// The server decides what a card says and what it is about; this file only keeps it in place and
// reports what became of its target.

import AppKit
import ApplicationServices

enum CardAnchor {
  case element(id: String, AXUIElement?, window: CGWindowID, rect: CGRect)
  case window(CGWindowID, rect: CGRect?)
  case cursor

  /// On the request thread, which owns the element handles.
  init?(_ json: Any?) {
    guard let json = json as? [String: Any] else { return nil }
    func rect(_ value: Any?) -> CGRect? {
      guard let box = value as? [String: Any], let x = box["x"] as? Double, let y = box["y"] as? Double,
        let width = box["width"] as? Double, let height = box["height"] as? Double
      else { return nil }
      return CGRect(x: x, y: y, width: width, height: height)
    }
    let window = (json["windowId"] as? Int).map { CGWindowID($0) }
    switch json["kind"] as? String {
    case "cursor": self = .cursor
    case "window":
      guard let window else { return nil }
      self = .window(window, rect: rect(json["rect"]))
    case "element":
      guard let window, let id = json["elementId"] as? String, let rect = rect(json["rect"]) else { return nil }
      self = .element(id: id, tandemElement(id), window: window, rect: rect)
    default: return nil
    }
  }

  func isSame(as other: CardAnchor) -> Bool {
    switch (self, other) {
    case (.element(let a, _, let window, _), .element(let b, _, let other, _)): a == b && window == other
    case (.window(let a, let rect), .window(let b, let other)): a == b && rect == other
    case (.cursor, .cursor): true
    default: false
    }
  }
}

enum CardTargetState: String {
  case visible, covered, closed, crashed
  case scrolledAway = "scrolled-away"
}

/// A card and the window or control it follows. Main thread only.
private final class PlacedCard {
  let id: String
  let surface: TandemSurface
  var anchor: CardAnchor
  var approval = false
  /// Goes up when the anchor changes, so an older look at the old target is dropped.
  var round = 0

  /// Whether where the control is reported to be can be trusted now.
  var readsControl: Bool { !web || CACurrentMediaTime() - windowMoved > TandemCards.webSettle }

  // The target. `target` and `view` are offsets inside the window, so a move needs only its bounds.
  var windowId: CGWindowID?
  var window: CGRect?
  var pid: pid_t = 0
  var app: String?
  var executable = ""
  var element: AXUIElement?
  var views: [AXUIElement] = []
  /// Chromium says where a control is only about twice a second while its page scrolls, too seldom
  /// to follow, so the card steps aside until the page is still.
  var web = false
  var scrolling = false
  /// When its window last moved. Chromium's positions trail the window's too.
  var windowMoved: TimeInterval = 0
  var target: CGRect?
  var view: CGRect?
  var found = false

  var state = CardTargetState.visible
  var side: Int?
  /// Where a card about nothing on screen sits.
  var spot: CGRect?
  /// It got out of the pointer's way once, so now it stays put for the user to close.
  var movedAside = false
  /// Shown reports still to send, with the approval version each is for.
  var unreported: Int??
  /// Dragged by the user, so its place is theirs.
  var released = false

  init(id: String, surface: TandemSurface, anchor: CardAnchor) {
    self.id = id
    self.surface = surface
    self.anchor = anchor
  }
}

/// What one look at a card's target found.
private struct Seen {
  var window: CGRect?
  var pid: pid_t = 0
  var onScreen = false
  var canReturn = false
  var covered = false
  var target: CGRect?
  var view: CGRect?
  var element: AXUIElement?
  var views: [AXUIElement] = []
  var web = false
  var elementGone = false
}

final class TandemCards {
  private static let lookEvery: TimeInterval = 0.25
  /// How long after the last movement a scrolled card is still read every frame.
  private static let settle: TimeInterval = 0.4
  /// Longer than Chromium takes between two positions.
  fileprivate static let webSettle: TimeInterval = 0.6

  private var cards: [PlacedCard] = []
  private let notices = WindowNotices()
  /// Reads of other apps, which can be slow.
  private let reading = DispatchQueue(label: "tandem.cards", qos: .userInteractive)
  private var timer: Timer?
  private var looking = false
  private var lookAgain = false
  private var frames: CADisplayLink?
  private var framesUntil: TimeInterval = 0
  private var readingFrame = false
  private var monitor: Any?
  private var checkingWork = false
  private var hidden = false
  private lazy var closeButton: InkClosePanel = {
    let button = InkClosePanel()
    button.nameButton("Close")
    button.onClose = { [weak self] in self?.closing.map { self?.clear($0) } }
    return button
  }()
  private var closing: String?

  init() {
    pointerHover.addObserver { [weak self] in self?.pointerMoved(to: $0) }
    let center = NSWorkspace.shared.notificationCenter
    for name in [NSWorkspace.activeSpaceDidChangeNotification, NSWorkspace.didActivateApplicationNotification] {
      center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
        self?.look()
        self?.checkWork(after: 0.1)
      }
    }
  }

  // MARK: Showing

  func show(_ content: TandemCardContent, id: String, anchor: CardAnchor) {
    if let known = card(id), let panel = known.surface as? TandemCardPanel {
      panel.fill(content)
      put(known, anchor: anchor, version: content.approval?.version)
    } else {
      clear(id)
      let added = PlacedCard(id: id, surface: TandemCardPanel(content), anchor: anchor)
      added.approval = content.approval != nil
      cards.append(added)
      put(added, anchor: nil, version: content.approval?.version)
    }
  }

  /// Keeps a window of Tandem's own, the reader, beside what it is about.
  func place(_ surface: TandemSurface, id: String, anchor: CardAnchor) {
    if let known = cards.first(where: { $0.surface === surface }) {
      if known.id == id { return put(known, anchor: anchor, version: nil) }
      forget(known.id)
    }
    let added = PlacedCard(id: id, surface: surface, anchor: anchor)
    cards.append(added)
    put(added, anchor: nil, version: nil)
  }

  /// One of the helper's own messages, near the cursor.
  func tell(_ text: String, id: String) {
    show(TandemCardContent(kind: "notice", text: text, approval: nil), id: id, anchor: .cursor)
  }

  func clear(_ id: String) {
    guard let card = card(id) else { return }
    card.surface.hide()
    forget(id)
  }

  /// Leaves the reader up: it is the user's to close.
  func clearAll() { cards.forEach { $0.surface.takesMouse ? forget($0.id) : clear($0.id) } }

  func screensChanged() {
    look()
    checkWork(after: 0.1)
  }

  /// Leaves a surface where it is and stops following.
  func release(_ surface: TandemSurface) {
    cards.first { $0.surface === surface }?.released = true
    watch()
  }

  func forget(_ surface: TandemSurface) {
    cards.first { $0.surface === surface }.map { forget($0.id) }
  }

  func setHidden(_ hide: Bool) {
    hidden = hide
    for card in cards { hide ? card.surface.hide() : settle(card) }
  }

  var ownWindowNumbers: [Int] {
    cards.filter { !$0.surface.takesMouse }.map(\.surface.windowNumber).filter { $0 > 0 } + interactiveWindowNumbers
  }

  var interactiveWindowNumbers: [Int] { closing == nil ? [] : [closeButton.windowNumber].filter { $0 > 0 } }

  func hideCloseButton() {
    guard closing != nil else { return }
    closing = nil
    closeButton.hide()
  }

  private func card(_ id: String) -> PlacedCard? { cards.first { $0.id == id } }

  private func forget(_ id: String) {
    if closing == id { hideCloseButton() }
    cards.removeAll { $0.id == id }
    watch()
    captureEngine.refreshFilter()
  }

  /// `anchor` is nil for a card just added with its own.
  private func put(_ card: PlacedCard, anchor: CardAnchor?, version: Int?) {
    card.unreported = .some(version)
    if let anchor {
      if anchor.isSame(as: card.anchor), card.found {
        // Same target: the new words take the same place at once.
        if card.windowId == nil { return checkWork(after: 0, placing: card.id) }
        return settle(card)
      }
      card.anchor = anchor
    }
    card.round += 1
    card.found = false
    card.released = false
    card.movedAside = false
    card.side = nil
    card.spot = nil
    card.state = .visible
    card.element = nil
    card.views = []
    card.web = false
    card.scrolling = false
    card.target = nil
    card.view = nil
    card.window = nil
    switch card.anchor {
    case .cursor: card.windowId = nil
    case .window(let id, _): card.windowId = id
    case .element(_, _, let id, _): card.windowId = id
    }
    watch()
    if card.windowId == nil { checkWork(after: 0, placing: card.id) } else { look() }
  }

  /// Follows what is anchored and nothing else: no timer runs without a card beside a window.
  private func watch() {
    let ids = Set(cards.filter { !$0.released }.compactMap(\.windowId))
    notices.watch(ids)
    if ids.isEmpty {
      timer?.invalidate()
      timer = nil
      frames?.invalidate()
      frames = nil
    } else if timer == nil {
      let every = Timer(timeInterval: Self.lookEvery, repeats: true) { [weak self] _ in self?.look() }
      every.tolerance = 0.05
      RunLoop.main.add(every, forMode: .common)
      timer = every
    }
    if cards.isEmpty {
      monitor.map(NSEvent.removeMonitor)
      monitor = nil
    } else if monitor == nil {
      monitor = NSEvent.addGlobalMonitorForEvents(
        matching: [.scrollWheel, .keyDown, .leftMouseUp, .leftMouseDragged]
      ) { [weak self] event in
        guard let self else { return }
        switch event.type {
        case .scrollWheel:
          self.scrolled(at: pointer.userLocation)
          self.readEveryFrame()
        case .leftMouseDragged: self.readEveryFrame()
        default: self.checkWork(after: 0.15)
        }
      }
    }
  }

  // MARK: Looking at targets

  /// Looks at every target once, off the main thread.
  private func look() {
    let following = cards.filter { $0.windowId != nil && !$0.released && ![.closed, .crashed].contains($0.state) }
    guard !following.isEmpty else { return }
    if looking {
      lookAgain = true
      return
    }
    looking = true
    let asked = following.map { (card: $0, round: $0.round, look: reader(of: $0)) }
    reading.async { [weak self] in
      let windows = listedWindows()
      let answers = asked.map { ($0.card, $0.round, $0.look(windows)) }
      let app = answers.map { NSRunningApplication(processIdentifier: $0.2.pid) }
      DispatchQueue.main.async {
        guard let self else { return }
        self.looking = false
        for ((card, round, seen), app) in zip(answers, app) where card.round == round && self.card(card.id) === card {
          self.take(seen, app: app, for: card)
        }
        if self.lookAgain {
          self.lookAgain = false
          self.look()
        }
      }
    }
  }

  /// Everything a look needs, copied so it can run off the main thread.
  private func reader(of card: PlacedCard) -> ([ListedWindow]) -> Seen {
    let id = card.windowId!
    let pid = card.pid
    let first = !card.found
    let anchor = card.anchor
    var element = card.element
    var views = card.views
    var web = card.web
    let target = card.target
    let view = card.view
    return { windows in
      var seen = Seen()
      let listed = windows.first { $0.id == id }
      guard let window = listed ?? describedWindow(id) else {
        seen.pid = pid
        return seen
      }
      seen.window = window.bounds
      seen.pid = window.pid
      seen.onScreen = listed != nil
      seen.canReturn = listed != nil || canReturn(id, of: window.pid)
      seen.target = target
      seen.view = view
      guard seen.onScreen else { return seen }
      if first {
        switch anchor {
        case .element(_, let known, _, let rect):
          element = known ?? elementAt(rect, in: window.pid)
          seen.target = rect.offsetBy(dx: -window.bounds.minX, dy: -window.bounds.minY)
        case .window(_, let rect?):
          element = elementAt(rect, in: window.pid)
          seen.target = rect.offsetBy(dx: -window.bounds.minX, dy: -window.bounds.minY)
        default: break
        }
        if let element { (views, web) = scrollViews(around: element) }
      }
      if let element {
        if let frame = axFrame(element), frame.width > 0 || frame.height > 0 {
          let shown = views.compactMap(axFrame).reduce(window.bounds) { $0.intersection($1) }
          // A window moving during the read would put the control in the wrong place inside it.
          if describedWindow(id)?.bounds == window.bounds {
            seen.target = frame.offsetBy(dx: -window.bounds.minX, dy: -window.bounds.minY)
            if !shown.isNull { seen.view = shown.offsetBy(dx: -window.bounds.minX, dy: -window.bounds.minY) }
          }
        } else {
          seen.elementGone = !isAlive(element)
        }
      }
      seen.element = element
      seen.views = views
      seen.web = web
      let box = (seen.target ?? CGRect(origin: .zero, size: window.bounds.size))
        .offsetBy(dx: window.bounds.minX, dy: window.bounds.minY)
      seen.covered = isCovered(box.intersection(window.bounds).isEmpty ? window.bounds : box, of: id, by: windows, own: getpid())
      return seen
    }
  }

  private func take(_ seen: Seen, app: NSRunningApplication?, for card: PlacedCard) {
    if seen.pid != 0 { card.pid = seen.pid }
    if let app {
      card.app = app.localizedName
      card.executable = app.executableURL?.lastPathComponent ?? ""
    }
    guard let window = seen.window, seen.canReturn else { return targetGone(card) }
    var seen = seen
    if card.found {
      if card.window?.origin != window.origin { card.windowMoved = CACurrentMediaTime() }
      if !card.readsControl { (seen.target, seen.view) = (card.target, card.view) }
    }
    let moved = card.found && (card.window != window || card.target != seen.target)
    if card.web && card.found && card.target != seen.target { card.scrolling = true }
    card.found = true
    card.window = window
    card.target = seen.target
    card.view = seen.view
    if seen.onScreen {
      card.element = seen.element
      card.views = seen.views
      card.web = seen.web
    }
    let view = seen.view ?? CGRect(origin: .zero, size: window.size)
    set(
      !seen.onScreen || seen.covered ? .covered
        : seen.elementGone || (seen.element != nil && seen.target.map { isScrolledAway($0, from: view) } == true)
          ? .scrolledAway : .visible, of: card)
    if moved { readEveryFrame() }
    settle(card)
  }

  /// WindowServer says a watched window moved or changed.
  func windowChanged(_ id: CGWindowID, moved: Bool) {
    let following = cards.filter { $0.windowId == id && $0.found && !$0.released }
    guard !following.isEmpty else { return }
    guard moved, let window = describedWindow(id) else {
      look()
      return readEveryFrame()
    }
    for card in following {
      card.window = window.bounds
      card.windowMoved = CACurrentMediaTime()
      settle(card)
    }
  }

  /// The user scrolls at a point, which takes what a card is about with it.
  private func scrolled(at point: CGPoint) {
    for card in cards where card.found && !card.released {
      guard let window = card.window, window.contains(point), card.target != nil else { continue }
      if card.element == nil {
        // A spot found by sight is lost once it scrolls; its window is still right.
        card.target = nil
        card.side = nil
        settle(card)
      } else if card.web, card.view?.offsetBy(dx: window.minX, dy: window.minY).contains(point) != false {
        card.scrolling = true
        settle(card)
      }
    }
  }

  /// Reads the moving targets on every frame until they have been still for a moment.
  private func readEveryFrame() {
    guard cards.contains(where: { $0.found && $0.windowId != nil && !$0.released }) else { return }
    stayAwake()
    guard frames == nil else { return }
    let link = NSScreen.main?.displayLink(target: self, selector: #selector(frame(_:)))
    link?.add(to: .main, forMode: .common)
    frames = link
  }

  private func stayAwake() {
    framesUntil = CACurrentMediaTime() + (cards.contains(where: \.web) ? Self.webSettle : Self.settle)
  }

  @objc private func frame(_ link: CADisplayLink) {
    if CACurrentMediaTime() > framesUntil {
      link.invalidate()
      frames = nil
      for card in cards where card.scrolling {
        card.scrolling = false
        settle(card)
      }
      return look()
    }
    guard !readingFrame else { return }
    let following = cards.filter { $0.found && !$0.released && [.visible, .scrolledAway].contains($0.state) }
      .compactMap { card in card.windowId.map { (card: card, round: card.round, id: $0, element: card.element) } }
    guard !following.isEmpty else { return }
    readingFrame = true
    reading.async { [weak self] in
      let answers = following.map { one -> (PlacedCard, Int, CGRect?, CGRect?) in
        let before = describedWindow(one.id)?.bounds
        let frame = one.element.flatMap(axFrame)
        guard let before, one.element == nil || describedWindow(one.id)?.bounds == before else {
          return (one.card, one.round, before, nil)
        }
        return (one.card, one.round, before, frame?.offsetBy(dx: -before.minX, dy: -before.minY))
      }
      DispatchQueue.main.async {
        guard let self else { return }
        self.readingFrame = false
        for (card, round, window, target) in answers where card.round == round && card.found {
          guard let window else { continue }
          if card.window?.origin != window.origin { card.windowMoved = CACurrentMediaTime() }
          let next = (card.readsControl ? target : nil) ?? card.target
          if card.window == window && card.target == next { continue }
          if card.web && card.target != next { card.scrolling = true }
          self.stayAwake()
          card.window = window
          card.target = next
          if target != nil, card.readsControl, let next {
            let view = card.view ?? CGRect(origin: .zero, size: window.size)
            self.set(isScrolledAway(next, from: view) ? .scrolledAway : .visible, of: card)
          }
          self.settle(card)
        }
      }
    }
  }

  /// The window is gone for good: the user closed it, or its app crashed.
  private func targetGone(_ card: PlacedCard) {
    guard card.state != .closed else { return }
    // Hidden from here on; the server says whether anything takes its place.
    card.state = .closed
    card.surface.hide()
    watch()
    let (round, pid, executable, id, window) = (card.round, card.pid, card.executable, card.id, card.windowId)
    func check(_ tries: Int) {
      // An app can take its window off the screen before it says it is hidden.
      if pid != 0, tries < 2, let window {
        if canReturn(window, of: pid) {
          return DispatchQueue.main.async { [weak self] in
            guard let self, let card = self.card(id), card.round == round else { return }
            card.state = .visible
            self.watch()
            self.look()
          }
        }
        return reading.asyncAfter(deadline: .now() + 0.15) { check(tries + 1) }
      }
      let answers = pid != 0 && isAlive(application(pid))
      let crashed = !answers && !executable.isEmpty && hasCrashReport(of: executable, pid: pid)
      if !answers && !crashed && pid != 0 && tries < 20 {
        return reading.asyncAfter(deadline: .now() + 0.25) { check(tries + 1) }
      }
      DispatchQueue.main.async { [weak self] in
        guard let self, let card = self.card(id), card.round == round else { return }
        card.state = crashed ? .crashed : .closed
        self.report(card)
        if !crashed { self.clear(id) }
      }
    }
    reading.async { check(0) }
  }

  private func set(_ state: CardTargetState, of card: PlacedCard) {
    guard card.state != state else { return }
    card.state = state
    card.side = nil
    report(card)
  }

  private func report(_ card: PlacedCard) {
    var event: [String: Any] = [
      "event": "card-target", "cardId": card.id, "state": card.state.rawValue, "at": Self.now,
    ]
    if let app = card.app { event["app"] = app }
    reply(event)
  }

  private static var now: Double { ProcessInfo.processInfo.systemUptime * 1000 }

  // MARK: Placing

  /// Puts the card where its target now is, or hides it while the target can't be seen.
  private func settle(_ card: PlacedCard) {
    guard !card.released, !hidden else { return }
    if card.windowId == nil {
      guard let spot = card.spot else { return }
      card.surface.move(to: spot)
      return appear(card)
    }
    guard card.found, let window = card.window else { return }
    guard !card.scrolling, card.state == .visible || card.state == .scrolledAway else {
      if closing == card.id { hideCloseButton() }
      return card.surface.hide()
    }
    let target = card.target?.offsetBy(dx: window.minX, dy: window.minY)
    let size = card.surface.size
    let room = Self.room(around: target ?? window)
    let others = others(than: card)
    if let target, card.state == .scrolledAway {
      let view = (card.view ?? CGRect(origin: .zero, size: window.size)).offsetBy(dx: window.minX, dy: window.minY)
      card.surface.move(to: cardAtEdge(size, target: target, view: view, room: room))
    } else {
      let spot =
        target.map { cardBeside(size, target: $0, room: room, avoiding: others, keeping: card.side) }
        ?? cardByWindow(size, window: window, room: room, avoiding: others, keeping: card.side)
      card.side = spot.side
      card.surface.move(to: spot.rect)
    }
    if closing == card.id { closeButton.show(over: card.surface.frame) }
    appear(card)
  }

  private func others(than card: PlacedCard) -> [CGRect] {
    cards.filter { $0 !== card && $0.surface.windowNumber > 0 }.map(\.surface.frame)
  }

  private static func room(around target: CGRect) -> CGRect {
    let primaryHeight = CGDisplayBounds(CGMainDisplayID()).height
    let screens = NSScreen.screens
    let index = displayIndex(of: target, in: screens.map { globalRect(fromCocoa: $0.frame, primaryHeight: primaryHeight) })
    return globalRect(fromCocoa: screens[index].visibleFrame, primaryHeight: primaryHeight)
  }

  private func appear(_ card: PlacedCard) {
    card.surface.show()
    guard let version = card.unreported else { return }
    card.unreported = nil
    captureEngine.refreshFilter()
    let (id, round) = (card.id, card.round)
    AfterNextFrame.run { [weak self] in
      guard let self, let card = self.card(id), card.round == round else { return }
      var event: [String: Any] = ["event": "card-shown", "cardId": id, "at": Self.now]
      if let version { event["approvalVersion"] = version }
      reply(event)
    }
  }

  // MARK: Near the cursor

  /// Finds a place for the card being put up, and moves the ones the user's typing or a change of
  /// display has caught up with.
  private func checkWork(after delay: TimeInterval, placing id: String? = nil) {
    let waiting = cards.filter { $0.windowId == nil && !$0.released }
    guard !waiting.isEmpty else { return }
    if id == nil {
      if checkingWork { return }
      checkingWork = true
    }
    reading.asyncAfter(deadline: .now() + delay) { [weak self] in
      let (work, display) = readWorkSpot()
      DispatchQueue.main.async {
        guard let self else { return }
        if id == nil { self.checkingWork = false }
        for card in self.cards where card.windowId == nil && !card.released {
          let inTheWay = card.spot.map { spot in
            !display.bounds.intersects(spot) || work.line.map(spot.intersects) == true
          }
          if card.id == id || inTheWay == true { self.placeNearCursor(card, work: work, display: display) }
        }
      }
    }
  }

  private func placeNearCursor(_ card: PlacedCard, work: WorkSpot, display: Display) {
    let size = card.surface.size
    // New words in a card that is up keep its place when they still fit there.
    if let spot = card.spot, card.unreported != nil, display.bounds.intersects(spot) {
      let grown = CGRect(origin: spot.origin, size: size)
      if display.bounds.contains(grown), work.line.map(grown.intersects) != true, !grown.contains(work.cursor) {
        card.spot = grown
        return settle(card)
      }
    }
    let others = others(than: card)
    card.found = true
    card.spot = cardNearCursor(size, work: work, room: Self.room(around: display.bounds), avoiding: others)
    settle(card)
  }

  /// The pointer came onto a card: one that is only near it moves out of its way, once; any other
  /// offers to close.
  private func pointerMoved(to point: CGPoint) {
    guard !cards.isEmpty, !pointer.isHeld else { return hideCloseButton() }
    if closing != nil, closeButton.contains(point) { return }
    guard let card = cards.first(where: { !$0.surface.takesMouse && $0.surface.windowNumber > 0 && $0.surface.frame.contains(point) })
    else { return hideCloseButton() }
    if card.windowId == nil && !card.movedAside {
      card.movedAside = true
      return checkWork(after: 0, placing: card.id)
    }
    if card.approval || closing == card.id { return }
    closing = card.id
    closeButton.show(over: card.surface.frame)
  }
}

/// Runs once the frame being drawn now has been on screen.
private final class AfterNextFrame: NSObject {
  private let body: () -> Void
  private var frames = 0

  private init(_ body: @escaping () -> Void) { self.body = body }

  static func run(_ body: @escaping () -> Void) {
    CATransaction.flush()
    // The display link keeps its target alive until it is invalidated.
    NSScreen.main?.displayLink(target: AfterNextFrame(body), selector: #selector(tick(_:)))
      .add(to: .main, forMode: .common)
  }

  @objc private func tick(_ link: CADisplayLink) {
    frames += 1
    guard frames > 1 else { return }
    link.invalidate()
    body()
  }
}

let tandemCards = TandemCards()

/// The card in a `card` request.
func cardContent(_ json: [String: Any]) -> TandemCardContent? {
  guard let kind = json["kind"] as? String, let text = json["text"] as? String else { return nil }
  let approval = (json["approval"] as? [String: Any]).flatMap { json -> TandemCardContent.Approval? in
    guard let version = json["version"] as? Int, let action = json["action"] as? String,
      let what = json["what"] as? String, let to = json["to"] as? String
    else { return nil }
    return .init(version: version, action: action, what: what, to: to)
  }
  return TandemCardContent(kind: kind, text: text, approval: approval)
}
