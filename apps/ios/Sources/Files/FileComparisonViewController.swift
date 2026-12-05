import UIKit

final class FileComparisonViewController: UITableViewController {
    private typealias Choice = FileComparison.Choice

    private enum Row: Sendable {
        case instructions
        case choice(Choice)
        case line(Int, Choice?, String)
    }

    private let path: String
    private let canResolve: Bool
    private let onApply: (FileComparisonViewController, String) -> Void
    private var comparison = FileComparison(server: "", draft: "")
    private var sections: [[Row]] = []
    private var choices: [Choice?] = []
    private var task: Task<Void, Never>?
    private lazy var action = UIBarButtonItem(title: nil, style: .done, target: self, action: #selector(advance))
    private lazy var codeFont = currentFont()

    init(path: String, server: String, draft: String, canResolve: Bool,
         onApply: @escaping (FileComparisonViewController, String) -> Void) {
        self.path = path
        self.canResolve = canResolve
        self.onApply = onApply
        super.init(style: .plain)
        title = (path as NSString).lastPathComponent
        navigationItem.largeTitleDisplayMode = .never
        navigationItem.titleMenuProvider = { [weak self] _ in
            var items = [UIAction(title: String(localized: "Copy path"), image: UIImage(systemName: "folder")) { _ in
                UIPasteboard.general.string = path
            }]
            if let close = self?.navigationItem.leftBarButtonItem, close.isHidden, let action = close.primaryAction {
                items.insert(action, at: 0)
            }
            return UIMenu(title: path, children: items)
        }
        task = Task { [weak self] in
            let (diff, sections) = await Self.review(server: server, draft: draft, canResolve: canResolve)
            guard let self, !Task.isCancelled else { return }
            comparison = diff
            self.sections = sections
            choices = Array(repeating: nil, count: sections.count)
            task = nil
            if isViewLoaded { display() }
        }
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }
    deinit { task?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = .black
        tableView.separatorStyle = .none
        tableView.sectionHeaderTopPadding = 0
        tableView.estimatedRowHeight = 36
        tableView.register(GitLineCell.self, forCellReuseIdentifier: "line")
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "label")
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (self: Self, _) in self.updateFont() }
        NotificationCenter.default.addObserver(self, selector: #selector(updateFont), name: ReadingSizes.didChange, object: nil)
        if task == nil { display() }
        else { contentUnavailableConfiguration = UIContentUnavailableConfiguration.loading() }
    }

    private func currentFont() -> UIFont {
        ReadingSizes.current.codeFont(for: traitCollection.preferredContentSizeCategory, base: 13, style: .footnote)
    }

    @objc private func updateFont() {
        codeFont = currentFont()
        tableView.reloadData()
    }

    @concurrent private static func review(server: String, draft: String, canResolve: Bool) async -> (FileComparison, [[Row]]) {
        let diff = FileComparison(server: server, draft: draft)
        var sections: [[Row]] = []
        for (index, change) in diff.changes.enumerated() {
            var rows: [Row] = []
            func appendLine(_ number: Int, _ side: Choice?) {
                var bytes = (side == .server ? diff.server[number] : diff.draft[number]).bytes
                let terminated = bytes.last == 10
                if terminated { bytes.removeLast() }
                var text = String(decoding: bytes, as: UTF8.self).replacingOccurrences(of: "\r", with: "␍")
                if !terminated { text += "  [" + String(localized: "No final newline") + "]" }
                // A differing suffix may be past the Git cell's preview limit.
                var rest = text[...]
                repeat {
                    let part = rest.prefix(GitLineCell.previewLimit)
                    rows.append(.line(number, side, String(part)))
                    rest = rest[part.endIndex...]
                } while !rest.isEmpty
            }
            if canResolve, index == 0 { rows.append(.instructions) }
            let previousEnd = index == 0 ? -1 : diff.changes[index - 1].draft.upperBound
            if change.draft.lowerBound > previousEnd + 1 {
                appendLine(change.draft.lowerBound - 1, nil)
            }
            rows.append(.choice(.draft))
            for line in change.draft { appendLine(line, .draft) }
            rows.append(.choice(.server))
            for line in change.server { appendLine(line, .server) }
            if canResolve, change.canKeepBoth { rows.append(.choice(.both)) }
            if change.draft.upperBound < diff.draft.count { appendLine(change.draft.upperBound, nil) }
            sections.append(rows)
        }
        return (diff, sections)
    }

    private func display() {
        contentUnavailableConfiguration = nil
        if comparison.changes.isEmpty {
            var empty = UIContentUnavailableConfiguration.empty()
            empty.text = String(localized: "No changes")
            contentUnavailableConfiguration = empty
        } else if canResolve {
            navigationItem.pinnedTrailingGroup = UIBarButtonItemGroup(barButtonItems: [action], representativeItem: nil)
            updateAction()
        }
        tableView.reloadData()
    }

    private func updateAction() {
        let pending = choices.contains(nil)
        action.title = pending && choices.count > 1 ? String(localized: "Next") : String(localized: "Apply")
        action.isEnabled = !pending || choices.count > 1
    }

    @objc private func advance() {
        if let index = choices.firstIndex(of: nil) {
            tableView.scrollToRow(at: IndexPath(row: 0, section: index), at: .top, animated: !UIAccessibility.isReduceMotionEnabled)
            return
        }
        guard task == nil else { return }
        action.isEnabled = false
        tableView.isUserInteractionEnabled = false
        task = Task { [weak self, comparison, choices] in
            let result = await Self.merged(comparison, choices)
            guard let self, !Task.isCancelled else { return }
            task = nil
            action.isEnabled = true
            tableView.isUserInteractionEnabled = true
            if let result, navigationController?.topViewController === self { onApply(self, result) }
        }
    }

    @concurrent private static func merged(_ comparison: FileComparison, _ choices: [Choice?]) async -> String? {
        comparison.merge(choices)
    }

    override func numberOfSections(in tableView: UITableView) -> Int { sections.count }
    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { sections[section].count }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        sections.count > 1 ? "\(section + 1) / \(sections.count)" : nil
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let section = indexPath.section
        let row = sections[section][indexPath.row]
        let selected = choices[section]
        if case let .line(number, side, text) = row {
            let cell = tableView.dequeueReusableCell(withIdentifier: "line", for: indexPath) as! GitLineCell
            cell.display(.init(kind: .context, number: number + 1, text: text[...]),
                         fonts: (codeFont, codeFont.withSize(codeFont.pointSize * 11 / 13)))
            let kept = side != nil && (selected == side || selected == .both)
            cell.backgroundColor = kept ? UIColor.systemBlue.withAlphaComponent(0.16) : .black
            cell.selectionStyle = .none
            if cell.needsHighlight {
                let language = (path as NSString).pathExtension
                Task { [weak cell] in await cell?.highlight(language) }
            }
            return cell
        }
        let cell = tableView.dequeueReusableCell(withIdentifier: "label", for: indexPath)
        var content = cell.defaultContentConfiguration()
        content.textProperties.numberOfLines = 0
        cell.backgroundColor = .black
        cell.selectionStyle = .none
        cell.accessibilityTraits = .staticText
        if case .choice(let choice) = row {
            let change = comparison.changes[section]
            switch choice {
            case .draft:
                content.text = canResolve ? String(localized: "Keep draft") : String(localized: "Draft")
                if change.draft.isEmpty { content.secondaryText = String(localized: "No lines") }
            case .server:
                content.text = canResolve ? String(localized: "Replace with server version") : String(localized: "Server file")
                if change.server.isEmpty { content.secondaryText = String(localized: "No lines") }
            case .both:
                content.text = String(localized: "Keep both, draft first")
            }
            content.textProperties.font = .preferredFont(forTextStyle: .headline)
            if canResolve {
                content.directionalLayoutMargins.top = 12
                content.directionalLayoutMargins.bottom = 12
                content.image = UIImage(systemName: selected == choice ? "checkmark.circle.fill" : "circle")
                content.imageProperties.tintColor = selected == choice ? .systemBlue : .secondaryLabel
                cell.selectionStyle = .default
                cell.accessibilityTraits = selected == choice ? [.button, .selected] : .button
            }
        } else {
            content.text = String(localized: "Choose what to keep for each change. Apply updates only your draft.")
            content.textProperties.font = .preferredFont(forTextStyle: .subheadline)
        }
        cell.contentConfiguration = content
        return cell
    }

    override func tableView(_ tableView: UITableView, willSelectRowAt indexPath: IndexPath) -> IndexPath? {
        guard canResolve, case .choice = sections[indexPath.section][indexPath.row] else { return nil }
        return indexPath
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        guard canResolve, case .choice(let choice) = sections[indexPath.section][indexPath.row] else { return }
        tableView.deselectRow(at: indexPath, animated: false)
        choices[indexPath.section] = choice
        updateAction()
        tableView.reconfigureRows(at: (tableView.indexPathsForVisibleRows ?? []).filter { $0.section == indexPath.section })
    }

    override func tableView(_ tableView: UITableView, contextMenuConfigurationForRowAt indexPath: IndexPath,
                            point: CGPoint) -> UIContextMenuConfiguration? {
        guard case let .line(number, side, _) = sections[indexPath.section][indexPath.row] else { return nil }
        let source = side == .server ? comparison.server[number] : comparison.draft[number]
        return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { _ in
            UIMenu(children: [
                UIAction(title: String(localized: "Copy line"), image: UIImage(systemName: "doc.on.doc")) { _ in
                    UIPasteboard.general.string = source.text
                }
            ])
        }
    }
}
