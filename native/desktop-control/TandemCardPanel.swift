// How a Tandem card looks: the pill's glass and hairline edge, with words in it. It never takes the
// mouse or the keyboard.

import AppKit

/// Something Tandem keeps beside its target: a card, or the reader.
protocol TandemSurface: AnyObject {
  var size: CGSize { get }
  /// Its own window takes the mouse, so it must not move out from under the pointer.
  var takesMouse: Bool { get }
  /// 0 while it is off the screen.
  var windowNumber: Int { get }
  /// Global points, top-left origin.
  var frame: CGRect { get }
  func move(to rect: CGRect)
  func show()
  func hide()
}

struct TandemCardContent: Equatable {
  struct Approval: Equatable {
    let version: Int
    let action: String
    let what: String
    let to: String
  }

  let kind: String
  let text: String
  let approval: Approval?
}

final class TandemCardPanel: TandemSurface {
  private static let wrap: CGFloat = 360

  private let panel = overlayPanel(frame: .zero, levelOffset: 1)
  private let card = PillBackground(frame: .zero)
  private var labels: [NSTextField] = []
  private(set) var size = CGSize.zero
  let takesMouse = false

  init(_ content: TandemCardContent) {
    panel.hasShadow = true
    panel.isExcludedFromWindowsMenu = true
    panel.contentView = card
    fill(content)
  }

  var windowNumber: Int { panel.isVisible ? panel.windowNumber : 0 }
  var frame: CGRect {
    globalRect(fromCocoa: panel.frame, primaryHeight: CGDisplayBounds(CGMainDisplayID()).height)
  }

  func fill(_ content: TandemCardContent) {
    labels.forEach { $0.removeFromSuperview() }
    let small = content.kind == "status"
    let body = small
      ? NSFont.systemFont(ofSize: 12.5, weight: .semibold) : NSFont.preferredFont(forTextStyle: .title3)
    let note = NSFont.systemFont(ofSize: 12.5, weight: .medium)
    var lines: [(text: String, font: NSFont, color: NSColor)] = []
    if let approval = content.approval {
      lines = [
        (Self.heading(approval), .systemFont(ofSize: 12.5, weight: .semibold), truhubBlue),
        (approval.what, body, .labelColor), (content.text, note, .secondaryLabelColor),
      ]
    } else {
      lines = [(content.text, body, content.kind == "transcript" ? .secondaryLabelColor : .labelColor)]
    }
    let pad = small ? CGSize(width: 12, height: 6) : CGSize(width: 16, height: 11)
    var y = pad.height
    var width: CGFloat = 0
    labels = lines.filter { !$0.text.isEmpty }.map { line in
      let label = NSTextField(wrappingLabelWithString: line.text)
      label.font = line.font
      label.textColor = line.color
      label.isSelectable = false
      let fit = label.sizeThatFits(NSSize(width: Self.wrap, height: 10_000))
      label.frame = NSRect(x: pad.width, y: y, width: ceil(fit.width), height: ceil(fit.height))
      y += ceil(fit.height) + 5
      width = max(width, ceil(fit.width))
      card.addContentSubview(label)
      return label
    }
    size = CGSize(width: width + pad.width * 2, height: y - 5 + pad.height)
    card.rim = content.approval == nil ? .outlined : .asking
    move(to: CGRect(origin: frame.origin, size: size))
    card.needsLayout = true
    card.layoutSubtreeIfNeeded()
    panel.displayIfNeeded()
    panel.invalidateShadow()
  }

  private static func heading(_ approval: TandemCardContent.Approval) -> String {
    switch approval.action {
    case "send": "Send to \(approval.to)"
    case "delete": "Delete · \(approval.to)"
    case "buy": "Buy · \(approval.to)"
    default: "Change access · \(approval.to)"
    }
  }

  func move(to rect: CGRect) {
    let origin = cocoaPoint(CGPoint(x: rect.minX, y: rect.maxY))
    if panel.frame.size == rect.size {
      panel.setFrameOrigin(origin)
    } else {
      panel.setFrame(NSRect(origin: origin, size: rect.size), display: true)
    }
  }

  func show() { if !panel.isVisible { panel.orderFrontRegardless() } }
  func hide() { panel.orderOut(nil) }
}
