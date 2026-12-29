// FrameTiling.swift: pure geometry and change detection for the click finder's listening stream.
// apps/server/src/desktopControl/ClickFinder.ts mirrors the mapping math.

import Foundation

/// A part of one display, in display-local points from its top-left corner.
struct FrameTile: Equatable {
  let id: String
  let rect: CGRect
}

/// The longest edge the click finder gets for one tile, in pixels.
let frameTileMaxEdge: CGFloat = 1568
/// Points that neighbouring tiles share, so a target on the seam is whole in one of them.
let frameTileSeam: CGFloat = 240

/// Up to this shrink the click finder reads a whole display well, and a click's first look needs the
/// whole display. Matches ZOOM_ABOVE_SHRINK in apps/server/src/desktopControl/DesktopControl.ts.
let frameTileMaxShrink: CGFloat = 2.5

func frameTiles(width: CGFloat, height: CGFloat) -> [FrameTile] {
  if width / frameTileMaxEdge >= frameTileMaxShrink, width / height > 1.85 {
    let w = ((width + frameTileSeam) / 2).rounded()
    return [
      FrameTile(id: "left", rect: CGRect(x: 0, y: 0, width: w, height: height)),
      FrameTile(id: "right", rect: CGRect(x: width - w, y: 0, width: w, height: height)),
    ]
  }
  return [FrameTile(id: "full", rect: CGRect(x: 0, y: 0, width: width, height: height))]
}

/// How much a display is shrunk so no tile's long edge passes the cap. Never enlarges.
func frameScale(_ tiles: [FrameTile]) -> CGFloat {
  let longest = tiles.map { max($0.rect.width, $0.rect.height) }.max() ?? frameTileMaxEdge
  return min(1, frameTileMaxEdge / longest)
}

/// A tile's pixels within a capture of the whole display at `scale`.
func framePixelRect(_ tile: CGRect, scale: CGFloat) -> CGRect {
  CGRect(
    x: (tile.minX * scale).rounded(), y: (tile.minY * scale).rounded(),
    width: (tile.width * scale).rounded(), height: (tile.height * scale).rounded())
}

/// The click finder's 0...1000 answer on a tile, as a global display point.
func frameGlobalPoint(display: CGRect, tile: CGRect, x: Double, y: Double) -> CGPoint {
  CGPoint(
    x: display.minX + tile.minX + CGFloat(x / 1000) * tile.width,
    y: display.minY + tile.minY + CGFloat(y / 1000) * tile.height)
}

/// FNV-1a over every third pixel of every second row of a 32-bit buffer: cheap, and fine enough
/// that a changed character shows.
func frameTileHash(base: UnsafeRawPointer, bytesPerRow: Int, rect: CGRect) -> UInt64 {
  var hash: UInt64 = 0xcbf2_9ce4_8422_2325
  for row in stride(from: Int(rect.minY), to: Int(rect.maxY), by: 2) {
    let line = base + row * bytesPerRow
    for column in stride(from: Int(rect.minX), to: Int(rect.maxX), by: 3) {
      hash = (hash ^ UInt64(line.load(fromByteOffset: column * 4, as: UInt32.self))) &* 0x100_0000_01b3
    }
  }
  return hash
}
