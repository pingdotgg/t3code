import UIKit

extension UITableView {
    // Match the first visible row after a live update. At the top, let new rows appear first.
    var readingRow: (index: IndexPath, y: CGFloat)? {
        guard contentOffset.y > -adjustedContentInset.top, let first = indexPathsForVisibleRows?.first else { return nil }
        return (first, rectForRow(at: first).minY - contentOffset.y)
    }

    func restoreReadingRow(_ index: IndexPath, at y: CGFloat) {
        layoutIfNeeded()
        let offset = rectForRow(at: index).minY - y
        let bottom = contentSize.height - bounds.height + adjustedContentInset.bottom
        contentOffset.y = max(-adjustedContentInset.top, min(offset, bottom))
    }
}

class ReadingTableView: UITableView {
    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil { setNeedsLayout() }
    }

    // A pop or Duo resize can schedule another layout after the list leaves the window.
    // Wait for real insets and rows before measuring or recording a position.
    final override func layoutSubviews() {
        guard window != nil else { return }
        super.layoutSubviews()
        didLayoutRows()
    }

    func didLayoutRows() {}

    var anchor: (path: IndexPath, y: CGFloat, height: CGFloat, viewport: CGSize, atEnd: Bool)?

    func keepReadingPosition(where matches: (UITableViewCell) -> Bool) {
        let viewport = bounds.inset(by: adjustedContentInset)
        // Accessibility can measure offscreen rows long after the last snapshot.
        // UIKit may then animate a second correction past the row being read.
        if let previous = anchor, previous.viewport.width == viewport.width,
           previous.height != contentSize.height || (previous.atEnd && previous.viewport.height != viewport.height),
           previous.path.section < numberOfSections, previous.path.row < numberOfRows(inSection: previous.path.section) {
            anchor = nil
            let bottom = contentSize.height - bounds.height + adjustedContentInset.bottom
            // The toolbar reappears after the sidebar. Keep the last row above it.
            let position = previous.atEnd ? bottom : rectForRow(at: previous.path).minY - previous.y
            let target = max(-adjustedContentInset.top, min(bottom, position))
            stopScrollingAndZooming()
            if abs(contentOffset.y - target) > 0.5 { contentOffset.y = target }
        }
        let area = bounds.inset(by: adjustedContentInset)
        if !isScrollAnimating, let cell = visibleCells.first(where: { matches($0) && area.contains($0.frame) }),
           let path = indexPath(for: cell) {
            anchor = (path, cell.frame.minY - contentOffset.y, contentSize.height, area.size, abs(area.maxY - contentSize.height) < 0.5)
        } else {
            anchor = nil
        }
    }
}
