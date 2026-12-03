import GhosttyVt
import UIKit

final class VTTerminalViewport: UIView {
  // Swift's C importer omits the casted flag macros declared in ghostty/vt/style.h.
  private struct StyleFlags: OptionSet {
    let rawValue: UInt16
    static let bold = Self(rawValue: 1 << 0)
    static let italic = Self(rawValue: 1 << 1)
    static let faint = Self(rawValue: 1 << 2)
    static let inverse = Self(rawValue: 1 << 4)
    static let invisible = Self(rawValue: 1 << 5)
    static let strikethrough = Self(rawValue: 1 << 6)
    static let underline = Self(rawValue: 7 << 8)
  }

  private var terminal: GhosttyTerminal?
  private var state: GhosttyRenderState?
  private var iterator: GhosttyRenderStateRowIterator?
  private var cells: GhosttyRenderStateRowCells?
  private var mouseEncoder: GhosttyMouseEncoder?
  private var mouseEvent: GhosttyMouseEvent?
  private var grid = CGSize.zero
  private var gridScale: CGFloat = 0
  private var cellSize = CGSize(width: 1, height: 1)
  private var font = UIFont.monospacedSystemFont(ofSize: 10, weight: .regular)
  private var defaultPalette = [GhosttyColorRgb](repeating: GhosttyColorRgb(), count: 256)
  private var graphemeBuffer = [UInt8](repeating: 0, count: 32)
  var onReply: ((String) -> Void)?

  var hasTerminal: Bool { terminal != nil }

  deinit {
    reset()
  }

  func start() -> Bool {
    if terminal != nil { return true }
    guard ghostty_terminal_new(nil, &terminal, 1, 1) == GHOSTTY_SUCCESS,
      ghostty_render_state_new(nil, &state) == GHOSTTY_SUCCESS,
      ghostty_render_state_row_iterator_new(nil, &iterator) == GHOSTTY_SUCCESS,
      ghostty_render_state_row_cells_new(nil, &cells) == GHOSTTY_SUCCESS,
      ghostty_mouse_encoder_new(nil, &mouseEncoder) == GHOSTTY_SUCCESS,
      ghostty_mouse_event_new(nil, &mouseEvent) == GHOSTTY_SUCCESS
    else {
      reset()
      return false
    }
    defaultPalette.withUnsafeMutableBufferPointer {
      _ = ghostty_terminal_get(terminal, GHOSTTY_TERMINAL_DATA_COLOR_PALETTE_DEFAULT, $0.baseAddress)
    }
    // libghostty-vt starts with mode 2027 off, which splits ZWJ and skin-tone emoji into separate
    // cells. The Ghostty app defaults it on.
    var graphemeClusters = GhosttyTerminalModeConfig(mode: ghostty_mode_new(2027, false), value: true)
    ghostty_terminal_set(terminal, GHOSTTY_TERMINAL_OPT_MODE_DEFAULT, &graphemeClusters)
    // Swipes on the alternate screen become cursor keys (pagers like less), as in Ghostty.
    var alternateScroll = GhosttyTerminalModeConfig(mode: ghostty_mode_new(1007, false), value: true)
    ghostty_terminal_set(terminal, GHOSTTY_TERMINAL_OPT_MODE_DEFAULT, &alternateScroll)
    var scrollback = 10_000_000
    ghostty_terminal_set(terminal, GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_BYTES, &scrollback)
    ghostty_terminal_set(terminal, GHOSTTY_TERMINAL_OPT_USERDATA, Unmanaged.passUnretained(self).toOpaque())
    let reply: GhosttyTerminalWritePtyFn = { _, userdata, bytes, count in
      guard let userdata, let bytes, count > 0 else { return }
      let viewport = Unmanaged<VTTerminalViewport>.fromOpaque(userdata).takeUnretainedValue()
      guard let text = String(bytes: UnsafeBufferPointer(start: bytes, count: count), encoding: .utf8) else {
        return
      }
      viewport.onReply?(text)
    }
    ghostty_terminal_set(terminal, GHOSTTY_TERMINAL_OPT_WRITE_PTY, unsafeBitCast(reply, to: UnsafeRawPointer.self))
    return true
  }

  func reset() {
    if let mouseEvent { ghostty_mouse_event_free(mouseEvent) }
    if let mouseEncoder { ghostty_mouse_encoder_free(mouseEncoder) }
    if let cells { ghostty_render_state_row_cells_free(cells) }
    if let iterator { ghostty_render_state_row_iterator_free(iterator) }
    if let state { ghostty_render_state_free(state) }
    if let terminal { ghostty_terminal_free(terminal) }
    mouseEvent = nil
    mouseEncoder = nil
    cells = nil
    iterator = nil
    state = nil
    terminal = nil
    grid = .zero
    setNeedsDisplay()
  }

  func feed(_ data: Data) {
    guard let terminal, !data.isEmpty else { return }
    data.withUnsafeBytes { bytes in
      ghostty_terminal_vt_write(terminal, bytes.bindMemory(to: UInt8.self).baseAddress, bytes.count)
    }
    setNeedsDisplay()
  }

  func scroll(rows: Int) {
    guard let terminal else { return }
    var scroll = GhosttyTerminalScrollViewport()
    scroll.tag = GHOSTTY_TERMINAL_SCROLL_VIEWPORT_DELTA
    scroll.value.delta = rows
    ghostty_terminal_scroll_viewport(terminal, scroll)
    setNeedsDisplay()
  }

  /// Routes a swipe like a wheel: wheel reports when the app tracks the mouse, cursor keys on
  /// the alternate screen (no scrollback; DEC 1007, as Ghostty does), otherwise history.
  /// Returns input for the PTY, or nil after scrolling the viewport.
  func scrollInput(rows: Int, at point: CGPoint) -> String? {
    guard terminal != nil, rows != 0 else { return nil }
    if terminalFlag(GHOSTTY_TERMINAL_DATA_MOUSE_TRACKING), let report = wheelReport(up: rows < 0, at: point) {
      return String(repeating: report, count: abs(rows))
    }
    if isAlternateScreen, modeEnabled(1007) {
      let applicationCursor = modeEnabled(1)
      let key = rows < 0 ? (applicationCursor ? "\u{1B}OA" : "\u{1B}[A") : (applicationCursor ? "\u{1B}OB" : "\u{1B}[B")
      return String(repeating: key, count: abs(rows))
    }
    scroll(rows: rows)
    return nil
  }

  private var isAlternateScreen: Bool {
    var screen = GHOSTTY_TERMINAL_SCREEN_PRIMARY
    return ghostty_terminal_get(terminal, GHOSTTY_TERMINAL_DATA_ACTIVE_SCREEN, &screen) == GHOSTTY_SUCCESS
      && screen == GHOSTTY_TERMINAL_SCREEN_ALTERNATE
  }

  private func terminalFlag(_ data: GhosttyTerminalData) -> Bool {
    var value = false
    return ghostty_terminal_get(terminal, data, &value) == GHOSTTY_SUCCESS && value
  }

  private func modeEnabled(_ mode: UInt16) -> Bool {
    var config = GhosttyTerminalModeConfig(mode: ghostty_mode_new(mode, false), value: false)
    return ghostty_terminal_get(terminal, GHOSTTY_TERMINAL_DATA_MODE, &config) == GHOSTTY_SUCCESS && config.value
  }

  private func wheelReport(up: Bool, at point: CGPoint) -> String? {
    guard let terminal, let mouseEncoder, let mouseEvent, grid.width > 0, grid.height > 0 else { return nil }
    let scale = max(gridScale, 1)
    ghostty_mouse_encoder_set_from_terminal(mouseEncoder, terminal)
    var size = GhosttyMouseEncoderSize()
    size.size = MemoryLayout<GhosttyMouseEncoderSize>.size
    size.cell_width = UInt32((cellSize.width * scale).rounded())
    size.cell_height = UInt32((cellSize.height * scale).rounded())
    size.screen_width = size.cell_width * UInt32(grid.width)
    size.screen_height = size.cell_height * UInt32(grid.height)
    ghostty_mouse_encoder_set(mouseEncoder, GHOSTTY_MOUSE_ENCODER_OPT_SIZE, &size)
    ghostty_mouse_event_set_action(mouseEvent, GHOSTTY_MOUSE_ACTION_PRESS)
    ghostty_mouse_event_set_button(mouseEvent, up ? GHOSTTY_MOUSE_BUTTON_FOUR : GHOSTTY_MOUSE_BUTTON_FIVE)
    ghostty_mouse_event_set_mods(mouseEvent, 0)
    let maxX = Float(size.screen_width) - 1
    let maxY = Float(size.screen_height) - 1
    ghostty_mouse_event_set_position(
      mouseEvent,
      GhosttyMousePosition(
        x: min(max(Float(point.x * scale), 0), maxX), y: min(max(Float(point.y * scale), 0), maxY)))
    var bytes = [UInt8](repeating: 0, count: 64)
    var written = 0
    guard ghostty_mouse_encoder_encode(mouseEncoder, mouseEvent, &bytes, bytes.count, &written) == GHOSTTY_SUCCESS,
      written > 0
    else { return nil }
    return String(bytes: bytes.prefix(written), encoding: .utf8)
  }

  func scrollToBottom() {
    guard let terminal else { return }
    var scroll = GhosttyTerminalScrollViewport()
    scroll.tag = GHOSTTY_TERMINAL_SCROLL_VIEWPORT_BOTTOM
    ghostty_terminal_scroll_viewport(terminal, scroll)
    setNeedsDisplay()
  }

  func resize(font: UIFont, scale: CGFloat, sharedGrid: [Int]) -> (cols: Int, rows: Int) {
    let previousCellSize = cellSize
    self.font = font
    cellSize = CGSize(
      width: ceil(("M" as NSString).size(withAttributes: [.font: font]).width * scale) / scale,
      height: ceil(font.lineHeight * scale) / scale)
    let cols = max(1, min(400, Int(bounds.width / cellSize.width)))
    let rows = max(1, min(200, Int(bounds.height / cellSize.height)))
    let visibleGrid = CGSize(
      width: sharedGrid.count == 2 && sharedGrid[0] > 0 ? min(sharedGrid[0], cols) : cols,
      height: sharedGrid.count == 2 && sharedGrid[1] > 0 ? min(sharedGrid[1], rows) : rows)
    if let terminal, visibleGrid != grid || previousCellSize != cellSize || gridScale != scale {
      contentScaleFactor = scale
      gridScale = scale
      grid = visibleGrid
      ghostty_terminal_resize(
        terminal, UInt16(grid.width), UInt16(grid.height),
        UInt32((cellSize.width * scale).rounded()), UInt32((cellSize.height * scale).rounded()))
    }
    setNeedsDisplay()
    return (cols, rows)
  }

  func applyTheme(foreground: String, background: String, config: String) {
    guard let terminal else { return }
    var fg = Self.rgb(foreground) ?? GhosttyColorRgb(r: 209, g: 213, b: 218)
    var bg = Self.rgb(background) ?? GhosttyColorRgb(r: 36, g: 41, b: 46)
    var cursor: GhosttyColorRgb?
    var palette = defaultPalette
    for line in config.split(separator: "\n") {
      let pair = line.split(separator: "=", maxSplits: 1).map { $0.trimmingCharacters(in: .whitespaces) }
      guard pair.count == 2 else { continue }
      switch pair[0] {
      case "foreground": fg = Self.rgb(pair[1]) ?? fg
      case "background": bg = Self.rgb(pair[1]) ?? bg
      case "cursor-color": cursor = Self.rgb(pair[1])
      case "palette":
        let entry = pair[1].split(separator: "=", maxSplits: 1)
        if entry.count == 2, let index = Int(entry[0].trimmingCharacters(in: .whitespaces)),
          palette.indices.contains(index), let color = Self.rgb(String(entry[1])) {
          palette[index] = color
        }
      default: break
      }
    }
    var cursorColor = cursor ?? fg
    ghostty_terminal_set(terminal, GHOSTTY_TERMINAL_OPT_COLOR_FOREGROUND, &fg)
    ghostty_terminal_set(terminal, GHOSTTY_TERMINAL_OPT_COLOR_BACKGROUND, &bg)
    ghostty_terminal_set(terminal, GHOSTTY_TERMINAL_OPT_COLOR_CURSOR, &cursorColor)
    palette.withUnsafeBufferPointer {
      _ = ghostty_terminal_set(terminal, GHOSTTY_TERMINAL_OPT_COLOR_PALETTE, $0.baseAddress)
    }
    setNeedsDisplay()
  }

  func viewportText() -> String? {
    var rows: [String] = []
    guard visitRows({ _, cells in
      var text = ""
      while ghostty_render_state_row_cells_next(cells) {
        let grapheme = self.readGrapheme(cells)
        if grapheme.isEmpty {
          if !self.isWideSpacer(cells) { text.append(" ") }
        } else {
          text += grapheme
        }
      }
      while text.last == " " { text.removeLast() }
      rows.append(text)
    }) else { return nil }
    return rows.joined(separator: "\n")
  }

  private struct Glyph {
    var text: String
    var rect: CGRect
    var attributes: [NSAttributedString.Key: Any]
  }

  override func draw(_ rect: CGRect) {
    guard let context = UIGraphicsGetCurrentContext(), let state else { return }
    var colors = GhosttyRenderStateColors()
    colors.size = MemoryLayout<GhosttyRenderStateColors>.size
    var cursor = GhosttyRenderStateCursor()
    cursor.size = MemoryLayout<GhosttyRenderStateCursor>.size
    _ = visitRows({ row, cells in
      self.drawRow(row, cells: cells, colors: colors, cursor: cursor, in: context)
    }, prepare: {
      ghostty_render_state_get(state, GHOSTTY_RENDER_STATE_DATA_COLORS, &colors)
      ghostty_render_state_get(state, GHOSTTY_RENDER_STATE_DATA_CURSOR, &cursor)
      context.setFillColor(Self.color(colors.background).cgColor)
      context.fill(rect)
    })
  }

  private func drawRow(
    _ row: Int, cells: GhosttyRenderStateRowCells, colors: GhosttyRenderStateColors,
    cursor: GhosttyRenderStateCursor, in context: CGContext
  ) {
    var glyphs: [Glyph] = []
    var cursorRect = CGRect.zero
    let cursorColor = colors.cursor_has_value ? colors.cursor : colors.foreground
    var column = 0
    while ghostty_render_state_row_cells_next(cells) {
      var fg = colors.foreground
      var bg = colors.background
      var style = GhosttyStyle()
      ghostty_render_state_row_cells_get(cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_FG_COLOR, &fg)
      ghostty_render_state_row_cells_get(cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_BG_COLOR, &bg)
      ghostty_render_state_row_cells_get(cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_STYLE, &style)
      let flags = StyleFlags(rawValue: style.flags)
      if flags.contains(.inverse) { swap(&fg, &bg) }
      var cell = CGRect(
        x: CGFloat(column) * cellSize.width, y: CGFloat(row) * cellSize.height,
        width: cellSize.width, height: cellSize.height)
      if cursor.visible, cursor.viewport_has_value, column == Int(cursor.viewport_x), row == Int(cursor.viewport_y) {
        cursorRect = cell
        if cursor.visual_style == GHOSTTY_CURSOR_STYLE_BLOCK {
          fg = bg
          bg = cursorColor
        }
      }
      if bg.r != colors.background.r || bg.g != colors.background.g || bg.b != colors.background.b {
        context.setFillColor(Self.color(bg).cgColor)
        context.fill(cell)
      }
      column += 1
      guard !flags.contains(.invisible) else { continue }
      let text = readGrapheme(cells)
      guard !text.isEmpty else { continue }
      if cellWidth(cells) == GHOSTTY_CELL_WIDE_WIDE { cell.size.width *= 2 }
      glyphs.append(Glyph(text: text, rect: cell, attributes: glyphAttributes(flags, foreground: fg)))
    }
    for glyph in glyphs {
      context.saveGState()
      context.clip(to: glyph.rect)
      (glyph.text as NSString).draw(at: glyph.rect.origin, withAttributes: glyph.attributes)
      context.restoreGState()
    }
    drawCursor(cursor.visual_style, rect: cursorRect, color: cursorColor, in: context)
  }

  private func glyphAttributes(
    _ flags: StyleFlags, foreground: GhosttyColorRgb
  ) -> [NSAttributedString.Key: Any] {
    var traits: UIFontDescriptor.SymbolicTraits = []
    if flags.contains(.bold) { traits.insert(.traitBold) }
    if flags.contains(.italic) { traits.insert(.traitItalic) }
    let styledFont: UIFont
    if !traits.isEmpty, let descriptor = font.fontDescriptor.withSymbolicTraits(traits) {
      styledFont = UIFont(descriptor: descriptor, size: font.pointSize)
    } else {
      styledFont = font
    }
    let alpha: CGFloat = flags.contains(.faint) ? 0.6 : 1
    var attributes: [NSAttributedString.Key: Any] = [
      .font: styledFont, .foregroundColor: Self.color(foreground).withAlphaComponent(alpha),
    ]
    if !flags.isDisjoint(with: .underline) {
      attributes[.underlineStyle] = NSUnderlineStyle.single.rawValue
    }
    if flags.contains(.strikethrough) {
      attributes[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
    }
    return attributes
  }

  private func drawCursor(
    _ style: GhosttyCursorStyle, rect: CGRect, color: GhosttyColorRgb, in context: CGContext
  ) {
    guard !rect.isEmpty, style != GHOSTTY_CURSOR_STYLE_BLOCK else { return }
    let color = Self.color(color).cgColor
    context.setFillColor(color)
    switch style {
    case GHOSTTY_CURSOR_STYLE_BAR:
      context.fill(CGRect(x: rect.minX, y: rect.minY, width: 1, height: rect.height))
    case GHOSTTY_CURSOR_STYLE_UNDERLINE:
      context.fill(CGRect(x: rect.minX, y: rect.maxY - 1, width: rect.width, height: 1))
    default:
      context.setStrokeColor(color)
      context.stroke(rect.insetBy(dx: 0.5, dy: 0.5))
    }
  }

  private func visitRows(
    _ visit: (Int, GhosttyRenderStateRowCells) -> Void, prepare: () -> Void = {}
  ) -> Bool {
    guard let terminal, let state, var iterator, var cells,
      ghostty_render_state_update(state, terminal) == GHOSTTY_SUCCESS,
      ghostty_render_state_get(state, GHOSTTY_RENDER_STATE_DATA_ROW_ITERATOR, &iterator) == GHOSTTY_SUCCESS
    else { return false }
    prepare()
    var row = 0
    while ghostty_render_state_row_iterator_next(iterator) {
      guard ghostty_render_state_row_get(iterator, GHOSTTY_RENDER_STATE_ROW_DATA_CELLS, &cells) == GHOSTTY_SUCCESS
      else { return false }
      visit(row, cells)
      row += 1
    }
    return true
  }

  private func readGrapheme(_ cells: GhosttyRenderStateRowCells) -> String {
    func read() -> (GhosttyResult, Int) {
      graphemeBuffer.withUnsafeMutableBufferPointer { bytes in
        var buffer = GhosttyBuffer(ptr: bytes.baseAddress, cap: bytes.count, len: 0)
        let result = ghostty_render_state_row_cells_get(
          cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_GRAPHEMES_UTF8, &buffer)
        return (result, buffer.len)
      }
    }

    var (result, length) = read()
    if result == GHOSTTY_OUT_OF_SPACE, length > graphemeBuffer.count {
      graphemeBuffer = [UInt8](repeating: 0, count: length)
      (result, length) = read()
    }
    guard result == GHOSTTY_SUCCESS else { return "" }
    return String(bytes: graphemeBuffer.prefix(length), encoding: .utf8) ?? ""
  }

  private func cellWidth(_ cells: GhosttyRenderStateRowCells) -> GhosttyCellWide {
    var raw = GhosttyCell()
    var width = GHOSTTY_CELL_WIDE_NARROW
    if ghostty_render_state_row_cells_get(cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_RAW, &raw) == GHOSTTY_SUCCESS {
      ghostty_cell_get(raw, GHOSTTY_CELL_DATA_WIDE, &width)
    }
    return width
  }

  private func isWideSpacer(_ cells: GhosttyRenderStateRowCells) -> Bool {
    let width = cellWidth(cells)
    return width == GHOSTTY_CELL_WIDE_SPACER_TAIL || width == GHOSTTY_CELL_WIDE_SPACER_HEAD
  }

  private static func rgb(_ text: String) -> GhosttyColorRgb? {
    let hex = text.trimmingCharacters(in: CharacterSet.whitespaces.union(CharacterSet(charactersIn: "#")))
    guard hex.count == 6, let bits = UInt32(hex, radix: 16) else { return nil }
    return GhosttyColorRgb(
      r: UInt8(truncatingIfNeeded: bits >> 16),
      g: UInt8(truncatingIfNeeded: bits >> 8),
      b: UInt8(truncatingIfNeeded: bits))
  }

  private static func color(_ rgb: GhosttyColorRgb) -> UIColor {
    UIColor(red: CGFloat(rgb.r) / 255, green: CGFloat(rgb.g) / 255, blue: CGFloat(rgb.b) / 255, alpha: 1)
  }
}
