// Where a Tandem card sits and whether its target can be seen, apart from AppKit so tests/run.sh can
// check it. Global points with a top-left origin.

import CoreGraphics
import Foundation

/// A window in the window list, which goes front to back.
struct ListedWindow {
  let id: CGWindowID
  let pid: pid_t
  let layer: Int
  let bounds: CGRect
  let alpha: Double
}

/// What the user is working on near the cursor, which a card must leave in view.
struct WorkSpot {
  var cursor: CGPoint
  var caret: CGRect?
  var field: CGRect?
  /// The control or text under the pointer.
  var hovered: CGRect?

  /// The caret with the words around it.
  var line: CGRect? { caret.map { $0.insetBy(dx: -60, dy: -10) } }
}

struct CardSpot: Equatable {
  var rect: CGRect
  /// Which of its places the card took, so it keeps it while its target moves.
  var side: Int
}

private func overlap(_ a: CGRect, _ b: CGRect) -> CGFloat {
  let shared = a.intersection(b)
  return shared.isNull ? 0 : shared.width * shared.height
}

private func overlap(_ a: CGRect, _ others: [CGRect]) -> CGFloat {
  others.reduce(0) { $0 + overlap(a, $1) }
}

private func pushed(_ rect: CGRect, into room: CGRect) -> CGRect {
  CGRect(
    x: max(room.minX, min(rect.minX, room.maxX - rect.width)),
    y: max(room.minY, min(rect.minY, room.maxY - rect.height)),
    width: rect.width, height: rect.height)
}

/// Beside a control or a spot, never over it while a side has room.
func cardBeside(
  _ card: CGSize, target: CGRect, room: CGRect, avoiding: [CGRect], keeping side: Int? = nil
) -> CardSpot {
  func at(_ side: Int) -> CGRect {
    calloutFrame(card: card, beside: target, within: room, keeping: side).rect
  }
  if let side, overlap(at(side), target) == 0 { return CardSpot(rect: at(side), side: side) }
  let best = (0..<4).min {
    (overlap(at($0), target), overlap(at($0), avoiding), $0)
      < (overlap(at($1), target), overlap(at($1), avoiding), $1)
  }!
  return CardSpot(rect: at(best), side: best)
}

/// Next to a window where the display has room, else in the corner of it that hides least.
func cardByWindow(
  _ card: CGSize, window: CGRect, room: CGRect, avoiding: [CGRect], keeping side: Int? = nil
) -> CardSpot {
  let gap: CGFloat = 12
  // Below a title bar and toolbar, which people reach for.
  let top = window.minY + 56
  let right = window.maxX - 16 - card.width
  let bottom = window.maxY - 16 - card.height
  let places = [
    CGPoint(x: window.maxX + gap, y: window.minY + gap),
    CGPoint(x: window.minX - gap - card.width, y: window.minY + gap),
    CGPoint(x: right, y: top), CGPoint(x: right, y: bottom),
    CGPoint(x: window.minX + 16, y: top), CGPoint(x: window.minX + 16, y: bottom),
  ].map { CGRect(origin: $0, size: card) }
  let usable = room.insetBy(dx: 8, dy: 8)
  let open = places.indices.filter { $0 > 1 || usable.contains(places[$0]) }
  if let side, open.contains(side) {
    return CardSpot(rect: pushed(places[side], into: usable), side: side)
  }
  let best = open.min {
    (overlap(places[$0], avoiding), $0) < (overlap(places[$1], avoiding), $1)
  }!
  return CardSpot(rect: pushed(places[best], into: usable), side: best)
}

/// At the edge of `view` that its target scrolled past; at the nearest side when the target is gone.
func cardAtEdge(_ card: CGSize, target: CGRect, view: CGRect, room: CGRect) -> CGRect {
  var origin = CGPoint(x: target.midX - card.width / 2, y: target.midY - card.height / 2)
  if target.height <= 1 {
    origin.y = target.midY < view.midY ? target.midY + 12 : target.midY - 12 - card.height
  } else if target.width <= 1 {
    origin.x = target.midX < view.midX ? target.midX + 12 : target.midX - 12 - card.width
  } else if target.midY < view.minY {
    origin.y = view.minY
  } else if target.midY > view.maxY {
    origin.y = view.maxY
  } else {
    origin.x = target.midX - view.minX < view.maxX - target.midX ? view.minX : view.maxX
  }
  let inside = pushed(CGRect(origin: origin, size: card), into: view.insetBy(dx: 12, dy: 12))
  return pushed(inside, into: room.insetBy(dx: 8, dy: 8))
}

/// Near the cursor, leaving in view what is under it, the caret and the field being typed in.
func cardNearCursor(_ card: CGSize, work: WorkSpot, room: CGRect, avoiding: [CGRect]) -> CGRect {
  var places = (0..<4).map { bubbleFrame(card: card, cursor: work.cursor, within: room, keeping: $0).rect }
  for box in [work.hovered, work.field, work.line].compactMap({ $0 }) {
    places += (0..<4).map { calloutFrame(card: card, beside: box, within: room, keeping: $0).rect }
  }
  let pointer = CGRect(x: work.cursor.x - 12, y: work.cursor.y - 12, width: 24, height: 24)
  func cost(_ rect: CGRect) -> (CGFloat, CGFloat, CGFloat, CGFloat) {
    let nearest = CGPoint(
      x: min(max(work.cursor.x, rect.minX), rect.maxX), y: min(max(work.cursor.y, rect.minY), rect.maxY))
    return (
      overlap(rect, pointer) + overlap(rect, avoiding), work.line.map { overlap(rect, $0) } ?? 0,
      overlap(rect, [work.field, work.hovered].compactMap { $0 }),
      hypot(nearest.x - work.cursor.x, nearest.y - work.cursor.y)
    )
  }
  return places.min { cost($0) < cost($1) }!
}

/// Whether other windows hide `target`. Menus, the Dock and overlays float over everything for a
/// moment or all the time, so only ordinary and floating windows count.
func isCovered(_ target: CGRect, of window: CGWindowID, by windows: [ListedWindow], own: pid_t) -> Bool {
  let above = windows.prefix { $0.id != window }.filter {
    $0.pid != own && (0..<20).contains($0.layer) && $0.alpha > 0.1 && $0.bounds.intersects(target)
  }
  if above.isEmpty { return false }
  let steps = 8
  var seen = 0
  for row in 0..<steps {
    for column in 0..<steps {
      let point = CGPoint(
        x: target.minX + target.width * (CGFloat(column) + 0.5) / CGFloat(steps),
        y: target.minY + target.height * (CGFloat(row) + 0.5) / CGFloat(steps))
      if !above.contains(where: { $0.bounds.contains(point) }) { seen += 1 }
    }
  }
  return seen * 4 < steps * steps
}

/// Whether an element has left the part of its window that shows it. Chromium cuts a control to what
/// shows of it, which leaves a line at the edge it went past.
func isScrolledAway(_ target: CGRect, from view: CGRect) -> Bool {
  target.width <= 1 || target.height <= 1 || !view.contains(CGPoint(x: target.midX, y: target.midY))
}
