import UIKit

// The line numbers belong to a frozen screen. Live terminal output may keep scrolling.
final class TerminalContextViewController: UITableViewController {
    var onAttach: ((JSON) throws -> Void)?
    private let terminalID: String
    private let label: String
    private let lines: [String]
    private let instruction = UITableViewHeaderFooterView()
    private var range: ClosedRange<Int>
    private var anchor: Int?
    private var selection: String { lines[range].joined(separator: "\n") }

    init(text: String, terminalID: String, label: String) {
        self.terminalID = terminalID
        self.label = label
        var rows = text.components(separatedBy: "\n")
        while rows.count > 1, rows.last == "" { rows.removeLast() }
        lines = rows
        range = 0...(rows.count - 1)
        super.init(style: .plain)
        title = label
    }

    required init?(coder: NSCoder) { nil }

    static func reader(for record: JSON, in workspace: WorkspaceController?) -> UINavigationController? {
        guard record["kind"] == "terminal", let text = record["text"].string,
              let label = ComposerReference.label(record) else { return nil }
        let font = UIFont.monospacedSystemFont(ofSize: max(14, ReadingPreferences().terminalSize), weight: .regular)
        let page = TerminalTextSelectionViewController(text: text, font: font)
        page.loadViewIfNeeded()
        let heading = UILabel()
        heading.font = .preferredFont(forTextStyle: .subheadline)
        heading.adjustsFontForContentSizeCategory = true
        heading.textAlignment = .center
        heading.numberOfLines = 2
        heading.text = label
        heading.accessibilityTraits = .header
        page.navigationItem.titleView = heading
        let nav = HorizontalNavigation(rootViewController: page)
        workspace?.placeSheet(nav, leading: workspace?.hasInspector == true)
        let bounds = (text as NSString).boundingRect(with: CGSize(width: 320, height: 520),
            options: [.usesLineFragmentOrigin, .usesFontLeading], attributes: [.font: font], context: nil)
        let height = max(200, ceil(bounds.height) + 120)
        nav.preferredContentSize = CGSize(width: 400, height: height)
        nav.sheetPresentationController?.detents = [.custom { min(height, $0.maximumDetentValue) }, .large()]
        nav.sheetPresentationController?.prefersGrabberVisible = true
        return nav
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = .appBackground
        tableView.separatorStyle = .none
        tableView.sectionHeaderHeight = UITableView.automaticDimension
        tableView.estimatedSectionHeaderHeight = 48
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "line")
        navigationItem.largeTitleDisplayMode = .never
        navigationItem.leftBarButtonItem = UIBarButtonItem(title: String(localized: "Cancel"), primaryAction: UIAction { [weak self] _ in
            self?.dismiss(animated: true)
        })
        navigationItem.rightBarButtonItem = UIBarButtonItem(
            title: String(localized: "Attach"), style: .done, target: self, action: #selector(attach))
        updateSelection()
    }

    private func updateSelection() {
        let text = selection
        let tooLong = text.utf16.count > 64_000
        navigationItem.rightBarButtonItem?.isEnabled = !tooLong && text.contains(where: { !$0.isWhitespace })
        let message: String
        if tooLong {
            message = String(localized: "Select fewer lines to fit the context limit.")
        } else if let anchor {
            message = String(localized: "First line \(anchor + 1). Tap the last line.")
        } else {
            message = String(localized: "Tap the first and last line to select a range.")
        }
        guard (instruction.contentConfiguration as? UIListContentConfiguration)?.text != message else { return }
        var config = UIListContentConfiguration.header()
        config.text = message
        config.textProperties.numberOfLines = 0
        config.textProperties.color = tooLong ? .systemOrange : .secondaryLabel
        instruction.contentConfiguration = config
        if instruction.window != nil { tableView.performBatchUpdates(nil) }
    }

    override func tableView(_ tableView: UITableView, viewForHeaderInSection section: Int) -> UIView? { instruction }

    @objc private func attach() {
        guard navigationItem.rightBarButtonItem?.isEnabled == true else { return }
        let record = ComposerReference.terminal(id: terminalID, label: label,
            lines: (range.lowerBound + 1)...(range.upperBound + 1), text: selection)
        do { try onAttach?(record) }
        catch { reportFailure(error) }
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { lines.count }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "line", for: indexPath)
        let row = indexPath.row
        let selected = range.contains(row)
        let number = String(format: "%*d  ", String(lines.count).count, row + 1)
        let content = NSMutableAttributedString(string: number, attributes: [
            .foregroundColor: selected ? UIColor.tintColor : UIColor.secondaryLabel
        ])
        content.append(NSAttributedString(string: lines[row]))
        var config = UIListContentConfiguration.cell()
        config.attributedText = content
        config.textProperties.font = UIFontMetrics(forTextStyle: .body)
            .scaledFont(for: .monospacedSystemFont(ofSize: 14, weight: .regular))
        config.textProperties.lineBreakMode = .byCharWrapping
        config.textProperties.numberOfLines = 0
        cell.contentConfiguration = config
        cell.backgroundColor = selected ? view.tintColor.withAlphaComponent(0.18) : .appBackground
        cell.selectionStyle = .none
        cell.accessibilityTraits = selected ? [.button, .selected] : .button
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: false)
        let row = indexPath.row
        let previous = range
        if let anchor {
            range = min(row, anchor)...max(row, anchor)
            self.anchor = nil
        } else {
            range = row...row
            anchor = row
        }
        updateSelection()
        // The frozen screen includes rows that UIKit has prepared just outside the sheet.
        let changed = lines.indices.filter { previous.contains($0) != range.contains($0) }
        tableView.reconfigureRows(at: changed.map { IndexPath(row: $0, section: 0) })
    }
}
