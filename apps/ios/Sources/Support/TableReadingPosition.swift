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
