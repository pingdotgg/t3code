import UIKit

struct MarkdownTable {
    let id: Int
    private let columns: [PresentationIntent.TableColumn]
    private var lastRow: Int?
    private var header: [Int: NSAttributedString] = [:]
    private var rows: [[Int: NSAttributedString]] = []

    init(id: Int, columns: [PresentationIntent.TableColumn]) {
        self.id = id
        self.columns = columns
    }

    mutating func add(_ value: NSAttributedString, row: PresentationIntent.IntentType, column: Int) {
        guard columns.indices.contains(column) else { return }
        if row.kind == .tableHeaderRow {
            header[column] = value
            return
        }
        if row.identity != lastRow {
            rows.append([:])
            lastRow = row.identity
        }
        rows[rows.count - 1][column] = value
    }

    func render(width: CGFloat, font: UIFont) -> NSAttributedString {
        // Tabs keep small tables selectable. Wider tables stack labeled values so that
        // long cells can wrap without crossing a column or shrinking Dynamic Type.
        let gap = font.pointSize
        let all = header.isEmpty ? rows : [header] + rows
        var widths = Array(repeating: CGFloat.zero, count: columns.count)
        var fits = true
        for row in all {
            for (column, value) in row {
                widths[column] = max(widths[column], ceil(value.size().width))
                if value.string.contains("\u{2028}") { fits = false }
            }
        }
        fits = fits && widths.reduce(0, +) + CGFloat(columns.count - 1) * gap <= width
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineSpacing = 3
        paragraph.paragraphSpacing = 6
        var x: CGFloat = 0
        paragraph.tabStops = columns.indices.compactMap { column in
            let width = widths[column]
            defer { x += width + gap }
            switch columns[column].alignment {
            case .right: return NSTextTab(textAlignment: .right, location: x + width)
            case .center: return NSTextTab(textAlignment: .center, location: x + width / 2)
            default: return column == 0 ? nil : NSTextTab(textAlignment: .left, location: x)
            }
        }
        let result = NSMutableAttributedString()
        let separator: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: UIColor.secondaryLabel]
        for row in fits || rows.isEmpty ? all : rows {
            if result.length > 0 { result.append(NSAttributedString(string: "\n", attributes: separator)) }
            if fits {
                for column in columns.indices {
                    if column > 0 || columns[column].alignment != .left {
                        result.append(NSAttributedString(string: "\t", attributes: separator))
                    }
                    if let value = row[column] { result.append(value) }
                }
            } else {
                for (index, column) in row.keys.sorted().enumerated() {
                    if index > 0 { result.append(NSAttributedString(string: "\u{2028}", attributes: separator)) }
                    if !rows.isEmpty, let title = header[column] {
                        result.append(title)
                        result.append(NSAttributedString(string: "  ", attributes: separator))
                    }
                    if let value = row[column] { result.append(value) }
                }
            }
        }
        result.addAttribute(.paragraphStyle, value: paragraph, range: NSRange(location: 0, length: result.length))
        return result
    }
}
