import UIKit

// A Fenwick tree keeps measured heights and estimates in the same coordinate
// system. Resizing a row halfway through a long thread touches logarithmically
// many partial sums instead of shifting every later frame.
struct TimelineFrames {
    private var heights: [CGFloat]
    private var sums: [CGFloat]
    private(set) var height: CGFloat

    init(heights: [CGFloat] = []) {
        self.heights = heights
        height = heights.reduce(0, +)
        sums = [0] + heights
        for i in 1..<sums.count {
            let parent = i + (i & -i)
            if parent < sums.count { sums[parent] += sums[i] }
        }
    }

    var count: Int { heights.count }
    func height(_ index: Int) -> CGFloat { heights[index] }

    func top(_ index: Int) -> CGFloat {
        var result: CGFloat = 0
        var i = index
        while i > 0 {
            result += sums[i]
            i -= i & -i
        }
        return result
    }

    mutating func append(_ value: CGFloat) {
        let i = sums.count
        heights.append(value)
        height += value
        sums.append(height - top(i - (i & -i)))
    }

    mutating func resize(_ changes: [Int: CGFloat]) {
        for (index, value) in changes {
            let delta = value - heights[index]
            heights[index] = value
            height += delta
            var i = index + 1
            while i < sums.count {
                sums[i] += delta
                i += i & -i
            }
        }
    }

    func rows(in rect: CGRect) -> Range<Int> {
        guard rect.height > 0 else { return 0..<0 }
        var low = 0
        var high = count
        while low < high {
            let mid = low + (high - low) / 2
            if top(mid + 1) <= rect.minY { low = mid + 1 } else { high = mid }
        }
        var end = low
        var y = top(low)
        while end < count && y < rect.maxY {
            y += heights[end]
            end += 1
        }
        return low..<end
    }
}

final class TimelineLayout: UICollectionViewLayout {
    var frames = TimelineFrames()
    var historyOffset: CGFloat?
    var minimumHeight: CGFloat = 0
    var height: CGFloat { max(frames.height, minimumHeight) }

    override func targetContentOffset(forProposedContentOffset proposed: CGPoint) -> CGPoint {
        CGPoint(x: proposed.x, y: historyOffset ?? proposed.y)
    }

    override var collectionViewContentSize: CGSize {
        CGSize(width: collectionView?.bounds.width ?? 0, height: height)
    }

    override func layoutAttributesForElements(in rect: CGRect) -> [UICollectionViewLayoutAttributes]? {
        frames.rows(in: rect).compactMap { layoutAttributesForItem(at: IndexPath(item: $0, section: 0)) }
    }

    override func layoutAttributesForItem(at indexPath: IndexPath) -> UICollectionViewLayoutAttributes? {
        let index = indexPath.item
        guard index < frames.count else { return nil }
        let attributes = UICollectionViewLayoutAttributes(forCellWith: indexPath)
        attributes.frame = CGRect(
            x: 0, y: frames.top(index), width: collectionViewContentSize.width, height: frames.height(index)
        )
        return attributes
    }

    override func shouldInvalidateLayout(forBoundsChange newBounds: CGRect) -> Bool {
        newBounds.width != collectionView?.bounds.width
    }

    func adjustOffset(by delta: CGFloat) {
        guard let collectionView else { return }
        if delta != 0 {
            let context = UICollectionViewLayoutInvalidationContext()
            context.contentSizeAdjustment = CGSize(width: 0, height: height - collectionView.contentSize.height)
            context.contentOffsetAdjustment = CGPoint(x: 0, y: delta)
            invalidateLayout(with: context)
        }
        // UIKit caches frames for prefetched cells too. A measurement can
        // move those rows even when the total height stays the same.
        invalidateLayout()
    }
}
