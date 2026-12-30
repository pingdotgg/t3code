// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

import CoreGraphics

/// The facts about one display the island needs, read from `NSScreen` by the
/// controller and kept as plain values so the placement math stays testable
/// without AppKit. Rects are Cocoa global coordinates (bottom-left origin).
struct NotchIslandScreenMetrics: Equatable {
    let frame: CGRect
    let visibleFrame: CGRect
    /// `NSScreen.safeAreaInsets.top`; non-zero only on a display with a camera housing.
    let safeAreaTop: CGFloat
    /// Widths of `auxiliaryTopLeftArea` / `auxiliaryTopRightArea`, the menu-bar
    /// strips either side of the notch. Nil on displays without one.
    let auxiliaryTopLeftWidth: CGFloat?
    let auxiliaryTopRightWidth: CGFloat?
    let isBuiltIn: Bool
    /// `NSStatusBar.system.thickness`, used when the menu bar auto-hides and
    /// the visible frame no longer reserves its height.
    let statusBarThickness: CGFloat
}

enum NotchIslandPlacementKind: String {
    /// Sits on the hardware notch; the closed island is the notch itself.
    case notch
    /// No notch: a black pill drawn at the top center of the menu bar.
    case pill
}

/// What the island shows right now; each one has a fixed size.
enum NotchIslandPresence: Equatable {
    /// Nothing drawn: a pill with no activity, or a pill over a fullscreen Space.
    case hidden
    /// The notch plus an ear either side: the AK Code mark, and the status icon
    /// and count. A notch shows it at rest too, with a count of 0.
    case compact
    /// A temporary, clickable request below the camera housing.
    case alert
    /// Open under the pointer.
    case expanded
    /// One chat, open in the island until it is closed.
    case chat
}

/// What the open island's height depends on: its chat rows and the section
/// labels they sit under.
struct NotchIslandListShape: Equatable {
    var rows: Int
    /// Distinct state groups among the rows, one label each.
    var sections: Int
    var subagents = 0
    var mediaControls = false
    var sonyControls = false

    static let empty = NotchIslandListShape(rows: 0, sections: 0)
    /// The tallest list the island ever shows.
    static let tallest = NotchIslandListShape(rows: 4, sections: 4, subagents: 24, mediaControls: true, sonyControls: true)
}

struct NotchIslandPlacement: Equatable {
    let kind: NotchIslandPlacementKind
    /// Index into the screen list the placement was chosen from.
    let screenIndex: Int
    let screenFrame: CGRect
    /// The hardware notch, or the pill's resting body, in global coordinates.
    let notch: CGRect
}

enum NotchIslandGeometry {
    /// Width of the pill's resting body; the ears grow either side of it.
    static let pillBodyWidth: CGFloat = 96
    static let minimumPillHeight: CGFloat = 22
    /// Room either side of the notch for the closed island's icon and count.
    static let earWidth: CGFloat = 40
    static let expandedWidth: CGFloat = 440
    static let alertWidth: CGFloat = 346
    static let alertHeight: CGFloat = 56
    /// A chat docked in the island: wider than the list so lines of text read well.
    static let chatWidth: CGFloat = 500
    static let chatContentHeight: CGFloat = 440
    /// Open island layout (points), like the sidebar: rows of a title over a
    /// muted meta line, grouped under muted section labels.
    static let maxRows = 4
    static let contentInset: CGFloat = 12
    static let contentTop: CGFloat = 4
    static let bottomPadding: CGFloat = 12
    static let emptyHeight: CGFloat = 44
    static let rowHeight: CGFloat = 46
    static let sectionLabelHeight: CGFloat = 26
    static let mediaHeight: CGFloat = 112
    static let sonyHeight: CGFloat = 32
    static let maxListHeight: CGFloat = 356
    /// Outline radii. The ears flare outward past the body into the bezel.
    static let closedEarRadius: CGFloat = 6
    static let closedBottomRadius: CGFloat = 14
    static let openEarRadius: CGFloat = 18
    static let openBottomRadius: CGFloat = 30
    /// Spare room around the island inside the panel so spring overshoot and
    /// the shadow never clip against the window edge.
    static let panelMargin: CGFloat = 32

    /// The hardware notch on this display, or nil when it has none.
    static func notchRect(for screen: NotchIslandScreenMetrics) -> CGRect? {
        guard screen.safeAreaTop > 0,
              let left = screen.auxiliaryTopLeftWidth,
              let right = screen.auxiliaryTopRightWidth
        else { return nil }
        let width = screen.frame.width - left - right
        guard width > 0 else { return nil }
        return CGRect(
            x: screen.frame.minX + left,
            y: screen.frame.maxY - screen.safeAreaTop,
            width: width,
            height: screen.safeAreaTop
        )
    }

    /// Height of the menu bar on a display without a notch.
    static func menuBarHeight(for screen: NotchIslandScreenMetrics) -> CGFloat {
        let reserved = screen.frame.maxY - screen.visibleFrame.maxY
        let height = reserved > 0 ? reserved : screen.statusBarThickness
        return max(minimumPillHeight, height)
    }

    /// The built-in notched display wins, then any notched display, then the
    /// menu-bar display (`NSScreen.screens.first`) as a pill.
    static func placement(for screens: [NotchIslandScreenMetrics]) -> NotchIslandPlacement? {
        let notched = screens.indices.compactMap { index -> (Int, CGRect)? in
            notchRect(for: screens[index]).map { (index, $0) }
        }
        if let (index, notch) = notched.first(where: { screens[$0.0].isBuiltIn }) ?? notched.first {
            return NotchIslandPlacement(
                kind: .notch,
                screenIndex: index,
                screenFrame: screens[index].frame,
                notch: notch
            )
        }
        guard let screen = screens.first else { return nil }
        let height = menuBarHeight(for: screen)
        return NotchIslandPlacement(
            kind: .pill,
            screenIndex: 0,
            screenFrame: screen.frame,
            notch: CGRect(
                x: screen.frame.midX - pillBodyWidth / 2,
                y: screen.frame.maxY - height,
                width: pillBodyWidth,
                height: height
            )
        )
    }

    /// A fixed panel, top-centered on the notch, big enough for the expanded
    /// island. Its top edge is the top of the screen.
    static func panelFrame(for placement: NotchIslandPlacement) -> CGRect {
        let width = max(expandedWidth, chatWidth, placement.notch.width + earWidth * 2) + panelMargin * 2
        let height = placement.notch.height
            + max(expandedContentHeight(list: .tallest), chatContentHeight) + panelMargin
        return CGRect(
            x: (placement.notch.midX - width / 2).rounded(),
            y: placement.screenFrame.maxY - height,
            width: width.rounded(),
            height: height.rounded()
        )
    }

    static func presence(
        kind: NotchIslandPlacementKind,
        hasActivity: Bool,
        isExpanded: Bool,
        isSuppressed: Bool,
        isChatDocked: Bool = false,
        hasAlert: Bool = false
    ) -> NotchIslandPresence {
        if isSuppressed { return .hidden }
        if isChatDocked { return .chat }
        if isExpanded { return .expanded }
        if hasAlert { return .alert }
        // A notch always shows its ears, so the count is there to glance at
        // even at 0; a pill with nothing to say stays out of the menu bar.
        return hasActivity || kind == .notch ? .compact : .hidden
    }

    static func listHeight(_ list: NotchIslandListShape) -> CGFloat {
        let rows = max(0, min(list.rows, maxRows))
        guard rows > 0 else { return list.mediaControls || list.sonyControls ? 0 : emptyHeight }
        let labels = CGFloat(max(1, min(list.sections, rows))) * sectionLabelHeight
        return min(maxListHeight, labels + CGFloat(rows + list.subagents) * rowHeight)
    }

    /// Height below the notch row of the open island for this list.
    static func expandedContentHeight(list: NotchIslandListShape) -> CGFloat {
        contentTop + listHeight(list) + (list.mediaControls ? mediaHeight : 0)
            + (list.sonyControls ? sonyHeight : 0) + bottomPadding
    }

    static func islandSize(
        for presence: NotchIslandPresence,
        notch: CGSize,
        list: NotchIslandListShape
    ) -> CGSize {
        switch presence {
        case .hidden:
            return notch
        case .compact:
            return CGSize(width: notch.width + earWidth * 2, height: notch.height)
        case .alert:
            return CGSize(width: max(alertWidth, notch.width + earWidth * 2), height: notch.height + alertHeight)
        case .expanded:
            return CGSize(
                width: max(expandedWidth, notch.width + earWidth * 2),
                height: notch.height + expandedContentHeight(list: list)
            )
        case .chat:
            return CGSize(
                width: max(chatWidth, notch.width + earWidth * 2),
                height: notch.height + chatContentHeight
            )
        }
    }

    /// Where the pointer opens (or keeps open) the island. A hidden island
    /// has none, so an idle pill never opens on its own.
    static func hoverZone(presence: NotchIslandPresence, island: CGRect) -> CGRect {
        switch presence {
        case .hidden, .alert:
            // An alert must stay under the pointer until clicked or timed out.
            return .null
        case .compact:
            return island.insetBy(dx: -6, dy: -4)
        case .expanded, .chat:
            return island.insetBy(dx: -10, dy: -10)
        }
    }

    /// Whether a window's CG bounds (top-left origin) cover a whole display,
    /// which is how a fullscreen Space looks from `CGWindowListCopyWindowInfo`.
    static func coversDisplay(windowBounds: CGRect, displayBounds: CGRect) -> Bool {
        abs(windowBounds.minX - displayBounds.minX) < 1
            && abs(windowBounds.minY - displayBounds.minY) < 1
            && abs(windowBounds.width - displayBounds.width) < 1
            && abs(windowBounds.height - displayBounds.height) < 1
    }
}
