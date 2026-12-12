import UIKit

final class DelimitedTable: UICollectionView, UICollectionViewDataSource, UICollectionViewDelegate {
    struct Content: Sendable {
        let preview: DelimitedPreview
        let widths: [CGFloat]
        let heights: [CGFloat]
        let font: UIFont
        let heading: UIFont
    }

    @concurrent static func read(_ text: String, tsv: Bool, complete: Bool, font: UIFont) async -> Content {
        let preview = DelimitedPreview(text, tsv: tsv, complete: complete)
        let heading = UIFont.systemFont(ofSize: font.pointSize, weight: .semibold)
        let limit = ceil(font.pointSize * 16)
        var widths = Array(repeating: CGFloat(80), count: preview.rows.map(\.count).max() ?? 0)
        var heights: [CGFloat] = []
        for (index, row) in preview.rows.enumerated() {
            let face = index == 0 ? heading : font
            var height = face.lineHeight
            for (column, value) in row.enumerated() {
                guard !value.isEmpty else { continue }
                let size = (value as NSString).boundingRect(
                    with: CGSize(width: limit, height: face.lineHeight * 3),
                    options: .usesLineFragmentOrigin, attributes: [.font: face], context: nil).size
                widths[column] = max(widths[column], min(limit, ceil(size.width)) + 24)
                height = max(height, min(size.height, face.lineHeight * 3))
            }
            heights.append(max(44, ceil(height) + 18))
        }
        return Content(preview: preview, widths: widths, heights: heights, font: font, heading: heading)
    }

    var open: ((String?, String) -> Void)?
    var didStop: (() -> Void)?
    private let grid = Grid()
    private var content: Content?
    private var pending: SourceScroll?
    var readingLocation: SourceScroll? { pending ?? grid.readingLocation }
    var limited: Bool { content?.preview.truncated == true }
    private var rows: [[String]] { content?.preview.rows ?? [] }

    init() {
        super.init(frame: .zero, collectionViewLayout: grid)
        backgroundColor = .appBackground
        contentInsetAdjustmentBehavior = .never
        dataSource = self
        delegate = self
        register(Cell.self, forCellWithReuseIdentifier: "field")
        accessibilityIdentifier = "file.table"
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    // UICollectionView otherwise keeps the center of the old viewport on resize.
    override var frame: CGRect {
        willSet {
            if frame.size != newValue.size, !bounds.isEmpty, !isDragging {
                pending = readingLocation
            }
        }
    }

    func show(_ next: Content, restoring saved: SourceScroll? = nil) {
        pending = saved ?? readingLocation
        content = next
        grid.set(widths: next.widths, heights: next.heights)
        reloadData()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard let pending, !bounds.isEmpty else { return }
        self.pending = nil
        if let point = grid.offset(for: pending, size: bounds.size) { contentOffset = point }
    }

    func openCells(in page: UIViewController) {
        open = { [weak page] heading, contents in
            guard let page else { return }
            let value = AgentTextController(title: heading ?? page.title ?? "", text: contents)
            page.navigationController?.pushViewController(value, animated: true)
        }
    }

    func numberOfSections(in collectionView: UICollectionView) -> Int { rows.count }

    func collectionView(_ collectionView: UICollectionView, numberOfItemsInSection section: Int) -> Int {
        content?.widths.count ?? 0
    }

    private func value(_ index: IndexPath) -> String {
        let row = rows[index.section]
        return row.indices.contains(index.item) ? row[index.item] : ""
    }

    func collectionView(_ collectionView: UICollectionView, cellForItemAt index: IndexPath) -> UICollectionViewCell {
        let cell = collectionView.dequeueReusableCell(withReuseIdentifier: "field", for: index) as! Cell
        let heading = index.section == 0
        let text = value(index)
        cell.label.font = heading ? content?.heading : content?.font
        cell.label.text = text
        cell.contentView.backgroundColor = heading ? .appPanel : .appBackground
        cell.accessibilityLabel = heading ? text : value(IndexPath(item: index.item, section: 0))
        cell.accessibilityValue = heading ? nil : text
        cell.accessibilityTraits = heading ? [.header, .button] : .button
        cell.isAccessibilityElement = !text.isEmpty
        return cell
    }

    func collectionView(_ collectionView: UICollectionView, didSelectItemAt index: IndexPath) {
        collectionView.deselectItem(at: index, animated: false)
        let text = value(index)
        guard !text.isEmpty else { return }
        let heading = value(IndexPath(item: index.item, section: 0))
        open?(index.section == 0 || heading.isEmpty ? nil : heading, text)
    }

    func collectionView(_ collectionView: UICollectionView, contextMenuConfigurationForItemAt index: IndexPath,
                        point: CGPoint) -> UIContextMenuConfiguration? {
        let text = value(index)
        guard !text.isEmpty else { return nil }
        return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { _ in
            UIMenu(children: [UIAction(title: String(localized: "Copy"), image: UIImage(systemName: "doc.on.doc")) { _ in
                UIPasteboard.general.string = text
            }])
        }
    }

    func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) { didStop?() }
    func scrollViewDidScrollToTop(_ scrollView: UIScrollView) { didStop?() }
    func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        if !decelerate { didStop?() }
    }

    private final class Cell: UICollectionViewCell {
        let label = UILabel()

        override init(frame: CGRect) {
            super.init(frame: frame)
            label.numberOfLines = 3
            label.textColor = .label
            contentView.addSubview(label)
            backgroundColor = .separator
        }

        @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

        override func layoutSubviews() {
            super.layoutSubviews()
            let line = 1 / max(1, traitCollection.displayScale)
            contentView.frame = bounds.inset(by: UIEdgeInsets(top: 0, left: 0, bottom: line, right: line))
            label.frame = contentView.bounds.insetBy(dx: 10, dy: 6)
        }
    }

    // Keep the first row in view. Only the visible cells need layout attributes.
    private final class Grid: UICollectionViewLayout {
        private var widths: [CGFloat] = []
        private var x: [CGFloat] = [0]
        private var y: [CGFloat] = [0]
        private var width: CGFloat = -1

        func set(widths: [CGFloat], heights: [CGFloat]) {
            self.widths = widths
            y = [0]
            for height in heights { y.append((y.last ?? 0) + height) }
            width = -1
            invalidateLayout()
        }

        override func prepare() {
            super.prepare()
            guard let view = collectionView, width != view.bounds.width else { return }
            width = view.bounds.width
            let extra = max(0, width - widths.reduce(0, +)) / CGFloat(max(1, widths.count))
            x = [0]
            for column in widths { x.append((x.last ?? 0) + column + extra) }
        }

        override var collectionViewContentSize: CGSize { CGSize(width: x.last ?? 0, height: y.last ?? 0) }

        // The first readable row starts below the pinned header. Keep its position
        // within the cell when different fonts or refreshed data change the grid.
        var readingLocation: SourceScroll? {
            guard let view = collectionView, y.count > 2, x.count > 1 else { return nil }
            let top = view.bounds.minY + y[1]
            let row = min(y.count - 2, max(1, y.lastIndex { $0 <= top } ?? 1))
            let column = min(x.count - 2, x.lastIndex { $0 <= view.bounds.minX } ?? 0)
            return SourceScroll(column: column, distance: top - y[row],
                                horizontalOffset: view.bounds.minX - x[column], view: .table(row: row))
        }

        func offset(for saved: SourceScroll, size: CGSize) -> CGPoint? {
            guard case .table(let row) = saved.view, y.count > 2, x.count > 1 else { return nil }
            let r = min(y.count - 2, max(1, row))
            let c = min(x.count - 2, max(0, saved.column))
            let left = min(x[c + 1] - 1, x[c] + max(0, saved.horizontalOffset ?? 0))
            let top = min(y[r + 1] - 1, y[r] + max(0, saved.distance)) - y[1]
            return CGPoint(x: max(0, min(left, collectionViewContentSize.width - size.width)),
                           y: max(0, min(top, collectionViewContentSize.height - size.height)))
        }

        override func shouldInvalidateLayout(forBoundsChange bounds: CGRect) -> Bool {
            bounds.width != width || bounds.minY != collectionView?.bounds.minY
        }

        override func layoutAttributesForElements(in rect: CGRect) -> [UICollectionViewLayoutAttributes]? {
            var visible: [UICollectionViewLayoutAttributes] = []
            for row in 0..<(y.count - 1) {
                if y[row] > rect.maxY { break }
                if row > 0, y[row + 1] < rect.minY { continue }
                for column in 0..<(x.count - 1) {
                    if x[column] > rect.maxX { break }
                    if x[column + 1] < rect.minX { continue }
                    if let item = layoutAttributesForItem(at: IndexPath(item: column, section: row)) {
                        visible.append(item)
                    }
                }
            }
            return visible
        }

        override func layoutAttributesForItem(at index: IndexPath) -> UICollectionViewLayoutAttributes? {
            let row = index.section, column = index.item
            guard y.indices.contains(row + 1), x.indices.contains(column + 1) else { return nil }
            let item = UICollectionViewLayoutAttributes(forCellWith: index)
            let top = row == 0 ? max(0, collectionView?.bounds.minY ?? 0) : y[row]
            item.frame = CGRect(x: x[column], y: top, width: x[column + 1] - x[column], height: y[row + 1] - y[row])
            item.zIndex = row == 0 ? 1 : 0
            return item
        }
    }
}
