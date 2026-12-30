// Window placement math for Tandem's core tools, apart from AppKit so tests/run.sh can check it.
// Global points with a top-left origin, as CGDisplayBounds and the Accessibility API use.

import CoreGraphics

enum TandemTile: String {
  case left = "tile_left"
  case right = "tile_right"
  case maximize
}

/// Where a tile puts a window inside a display's visible area. The right half takes the odd point.
func tileRect(_ tile: TandemTile, in visible: CGRect) -> CGRect {
  let half = (visible.width / 2).rounded(.down)
  switch tile {
  case .left:
    return CGRect(x: visible.minX, y: visible.minY, width: half, height: visible.height)
  case .right:
    return CGRect(
      x: visible.minX + half, y: visible.minY, width: visible.width - half, height: visible.height)
  case .maximize:
    return visible
  }
}

/// Cocoa rectangles start at the bottom-left of the primary display, `primaryHeight` points tall.
func globalRect(fromCocoa rect: CGRect, primaryHeight: CGFloat) -> CGRect {
  CGRect(
    x: rect.minX, y: primaryHeight - rect.maxY, width: rect.width, height: rect.height)
}

/// Keeps a window's size and relative place when it moves to another display's visible area.
func movedRect(_ window: CGRect, from source: CGRect, to target: CGRect) -> CGRect {
  let width = min(window.width, target.width)
  let height = min(window.height, target.height)
  func place(_ offset: CGFloat, _ room: CGFloat, _ targetRoom: CGFloat) -> CGFloat {
    guard room > 0 else { return 0 }
    return (min(max(offset / room, 0), 1) * targetRoom).rounded()
  }
  return CGRect(
    x: target.minX + place(window.minX - source.minX, source.width - window.width, target.width - width),
    y: target.minY + place(window.minY - source.minY, source.height - window.height, target.height - height),
    width: width, height: height
  )
}

/// The index of the display the user works on: the focused window's, else their pointer's. The focused
/// window comes first because the pointer often stays by the pill, on another display.
func workingDisplayIndex(focused: CGPoint?, pointer: CGPoint, in displays: [CGRect]) -> Int? {
  focused.flatMap { point in displays.firstIndex { $0.contains(point) } }
    ?? displays.firstIndex { $0.contains(pointer) }
}

/// Whether a reply goes into the open answer card. A card already answered in stays on its display,
/// so a reply only reuses it there; one the agent just drew is where it wants this reply.
func reusesAnswerCard(
  id: Int, display: CGDirectDisplayID, lastAnswered: Int?, working: CGDirectDisplayID
) -> Bool {
  id != lastAnswered || display == working
}

/// The index of the rectangle covering most of `window`; the nearest one when none does.
func displayIndex(of window: CGRect, in displays: [CGRect]) -> Int {
  let areas = displays.map { display -> CGFloat in
    let overlap = display.intersection(window)
    return overlap.isNull ? 0 : overlap.width * overlap.height
  }
  if let best = areas.indices.max(by: { areas[$0] < areas[$1] }), areas[best] > 0 { return best }
  let distances = displays.map { hypot($0.midX - window.midX, $0.midY - window.midY) }
  return distances.indices.min(by: { distances[$0] < distances[$1] }) ?? 0
}

/// Where a callout card goes: beside its anchor (right, then left, then below, then above),
/// never covering it, kept on the display.
func calloutFrame(
  card: CGSize, beside anchor: CGRect, within bounds: CGRect, keeping side: Int? = nil
) -> (rect: CGRect, side: Int) {
  let gap: CGFloat = 16
  let margin: CGFloat = 8
  let usable = bounds.insetBy(dx: margin, dy: margin)
  let candidates = [
    CGRect(x: anchor.maxX + gap, y: anchor.midY - card.height / 2, width: card.width, height: card.height),
    CGRect(x: anchor.minX - gap - card.width, y: anchor.midY - card.height / 2, width: card.width, height: card.height),
    CGRect(x: anchor.midX - card.width / 2, y: anchor.maxY + gap, width: card.width, height: card.height),
    CGRect(x: anchor.midX - card.width / 2, y: anchor.minY - gap - card.height, width: card.width, height: card.height),
  ]
  let clamp = { (r: CGRect) -> CGRect in
    CGRect(
      x: min(max(r.minX, usable.minX), usable.maxX - r.width),
      y: min(max(r.minY, usable.minY), usable.maxY - r.height),
      width: r.width, height: r.height)
  }
  // A card growing as its answer streams in keeps its side, so it never jumps across the anchor.
  if let side, candidates.indices.contains(side) { return (clamp(candidates[side]), side) }
  // Prefer a side that fits as-is; otherwise the side that covers the least of the anchor once clamped.
  if let fits = candidates.firstIndex(where: { usable.contains($0) }) { return (candidates[fits], fits) }
  let covered = { (r: CGRect) -> CGFloat in r.intersection(anchor).width * r.intersection(anchor).height }
  let best = candidates.indices.min { covered(clamp(candidates[$0])) < covered(clamp(candidates[$1])) } ?? 0
  return (clamp(candidates[best]), best)
}

/// The bubble's frame beside the cursor. `side` bit 0 puts it left of the cursor, bit 1 below it;
/// a growing bubble keeps its side and the corner nearest the cursor.
func bubbleFrame(card: CGSize, cursor: CGPoint, within bounds: CGRect, keeping side: Int? = nil) -> (
  rect: CGRect, side: Int
) {
  let gap: CGFloat = 14
  let usable = bounds.insetBy(dx: 8, dy: 8)
  let chosen =
    side
    ?? ((cursor.x + gap + card.width > usable.maxX ? 1 : 0)
      | (cursor.y - gap - card.height < usable.minY ? 2 : 0))
  let x = chosen & 1 == 0 ? cursor.x + gap : cursor.x - gap - card.width
  let y = chosen & 2 == 0 ? cursor.y - gap - card.height : cursor.y + gap
  let rect = CGRect(
    x: min(max(x, usable.minX), usable.maxX - card.width),
    y: min(max(y, usable.minY), usable.maxY - card.height),
    width: card.width, height: card.height)
  return (rect, chosen)
}
