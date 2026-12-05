import UIKit

extension FileEdits.Draft {
    var backupExports: [(title: String, suffix: String, bytes: Data)] {
        guard let backup else { return [] }
        var copies = [(title: String(localized: "Save first backup to Files"), suffix: ".backup", bytes: backup)]
        if let textBackup {
            copies.append((String(localized: "Save latest text backup to Files"), ".text-backup", textBackup))
        }
        if let repairBackup {
            copies.append((String(localized: "Save latest repair backup to Files"), ".repair-backup", repairBackup))
        }
        return copies
    }

    func repairExports(_ damage: DamagedFile) -> [(title: String, suffix: String, bytes: Data)] {
        [(String(localized: "Save damaged file to Files"), ".damaged", damage.bytes)]
            + backupExports.filter { $0.bytes != damage.bytes }
    }
}

final class FileComparisonViewController: UITableViewController {
    private typealias Choice = FileComparison.Choice

    private enum Row: Sendable, Equatable {
        case instructions, damage, result
        case export(title: String, suffix: String, bytes: Data)
        case choice(Choice)
        case line(Int, Choice?, FileComparison.Line, String)
    }

    private let path: String
    enum Mode {
        case inspect
        case merge((FileComparisonViewController, String) -> Void)
        case repair(DamagedFile, draft: FileEdits.Draft, (FileComparisonViewController) -> Void)
    }
    private let mode: Mode
    private var canResolve: Bool { if case .merge = mode { return true }; return false }
    private var firstChangeSection: Int { if case .repair = mode { return 1 }; return 0 }
    private var comparison = FileComparison(server: "", draft: "")
    private var sections: [[Row]] = []
    private var choices: [Choice?] = []
    private var resultOffsets: [Int] = []
    private var choiceRevision = 0
    private var task: Task<Void, Never>?
    private lazy var action = UIBarButtonItem(title: nil, style: .done, target: self, action: #selector(advance))
    private lazy var codeFont = currentFont()

    init(path: String, server: String, draft: String, mode: Mode) {
        self.path = path
        self.mode = mode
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
        let canResolve = self.canResolve
        task = Task { [weak self] in
            let (diff, sections) = await Self.review(server: server, draft: draft, canResolve: canResolve)
            guard let self, !Task.isCancelled else { return }
            comparison = diff
            self.sections = sections
            if case let .repair(damage, draft, _) = mode {
                var rows: [Row] = [.damage]
                for copy in draft.repairExports(damage) {
                    rows.append(.export(title: copy.title, suffix: copy.suffix, bytes: copy.bytes))
                }
                self.sections.insert(rows, at: 0)
            }
            choices = Array(repeating: nil, count: diff.changes.count)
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
        for index in diff.changes.indices {
            sections.append(await rows(in: diff, index: index, canResolve: canResolve, combined: false))
        }
        return (diff, sections)
    }

    @concurrent private static func rows(in diff: FileComparison, index: Int, canResolve: Bool, combined: Bool) async -> [Row] {
        let change = diff.changes[index]
        var rows: [Row] = []
        func appendLine(_ number: Int, _ side: Choice?, _ source: FileComparison.Line) {
            var bytes = source.bytes
            let terminated = bytes.last == 10
            if terminated { bytes.removeLast() }
            var text = String(decoding: bytes, as: UTF8.self).replacingOccurrences(of: "\r", with: "␍")
            if !terminated { text += "  [" + String(localized: "No final newline") + "]" }
            // A differing suffix may be past the Git cell's preview limit.
            var rest = text[...]
            repeat {
                let part = rest.prefix(GitLineCell.previewLimit)
                rows.append(.line(number, side, source, String(part)))
                rest = rest[part.endIndex...]
            } while !rest.isEmpty
        }
        if canResolve, index == 0 { rows.append(.instructions) }
        let start = change.draft.lowerBound, end = change.draft.upperBound
        let result = combined ? diff.combined(change) : nil
        if result != nil { rows += [.choice(.draft), .choice(.server), .choice(.both), .result] }
        let previousEnd = index == 0 ? -1 : diff.changes[index - 1].draft.upperBound
        if start > previousEnd + 1 { appendLine(start - 1, nil, diff.draft[start - 1]) }
        if let lines = result {
            for (offset, line) in lines.enumerated() { appendLine(start + offset, .both, line) }
        } else {
            rows.append(.choice(.draft))
            for line in change.draft { appendLine(line, .draft, diff.draft[line]) }
            rows.append(.choice(.server))
            for line in change.server { appendLine(line, .server, diff.server[line]) }
            if canResolve, change.canKeepBoth { rows.append(.choice(.both)) }
        }
        if end < diff.draft.count { appendLine(start + (result?.count ?? change.draft.count), nil, diff.draft[end]) }
        return rows
    }

    private func display() {
        contentUnavailableConfiguration = nil
        if case .repair = mode {
            action.title = String(localized: "Repair")
            navigationItem.pinnedTrailingGroup = UIBarButtonItemGroup(barButtonItems: [action], representativeItem: nil)
        } else if comparison.changes.isEmpty {
            var empty = UIContentUnavailableConfiguration.empty()
            empty.text = String(localized: "No changes")
            contentUnavailableConfiguration = empty
        } else if canResolve {
            navigationItem.pinnedTrailingGroup = UIBarButtonItemGroup(barButtonItems: [action], representativeItem: nil)
            updateChoices()
        }
        tableView.reloadData()
    }

    private func updateChoices() {
        choiceRevision += 1
        var offset = 0
        resultOffsets = zip(comparison.changes, choices).map { change, choice in
            let start = offset
            switch choice {
            case .server: offset += change.server.count - change.draft.count
            case .both: offset += change.server.count
            case .draft, nil: break
            }
            return start
        }
        let pending = choices.contains(nil)
        action.title = pending && choices.count > 1 ? String(localized: "Next") : String(localized: "Apply")
        action.isEnabled = !pending || choices.count > 1
    }

    @objc private func advance() {
        if case .repair(_, _, let confirm) = mode { confirm(self); return }
        guard case .merge(let onApply) = mode else { return }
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
        guard section >= firstChangeSection, comparison.changes.count > 1 else { return nil }
        return "\(section - firstChangeSection + 1) / \(comparison.changes.count)"
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let identifier: String
        if case .line = sections[indexPath.section][indexPath.row] { identifier = "line" }
        else { identifier = "label" }
        let cell = tableView.dequeueReusableCell(withIdentifier: identifier, for: indexPath)
        configure(cell, at: indexPath)
        return cell
    }

    override func tableView(_ tableView: UITableView, willDisplay cell: UITableViewCell, forRowAt indexPath: IndexPath) {
        // A choice can shift result numbers after UIKit has prepared an offscreen cell.
        if cell.tag != choiceRevision { configure(cell, at: indexPath) }
    }

    private func configure(_ cell: UITableViewCell, at indexPath: IndexPath) {
        cell.tag = choiceRevision
        let section = indexPath.section
        let row = sections[section][indexPath.row]
        let selected = canResolve ? choices[section] : nil
        if case let .line(number, side, _, text) = row {
            let cell = cell as! GitLineCell
            let offset = selected == .both ? resultOffsets[section] : 0
            cell.display(.init(kind: .context, number: number + offset + 1, text: text[...]),
                         fonts: (codeFont, codeFont.withSize(codeFont.pointSize * 11 / 13)))
            let kept = side != nil && selected == side
            cell.backgroundColor = kept ? UIColor.systemBlue.withAlphaComponent(0.16) : .black
            cell.selectionStyle = .none
            if cell.needsHighlight {
                let language = (path as NSString).pathExtension
                Task { [weak cell] in await cell?.highlight(language) }
            }
            return
        }
        var content = cell.defaultContentConfiguration()
        content.textProperties.numberOfLines = 0
        cell.backgroundColor = .black
        cell.selectionStyle = .none
        cell.accessibilityTraits = .staticText
        if case .choice(let choice) = row {
            let change = comparison.changes[section - firstChangeSection]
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
        } else if case .damage = row {
            content.image = UIImage(systemName: "exclamationmark.triangle")
            content.imageProperties.tintColor = .systemOrange
            content.text = String(localized: "The server file contains invalid UTF-8. This preview shows unreadable bytes as �. Repair replaces the entire file with your draft.")
        } else if case .export(let title, _, _) = row {
            content.image = UIImage(systemName: "square.and.arrow.down")
            content.text = title
            content.textProperties.color = .systemBlue
            content.directionalLayoutMargins.top = 12
            content.directionalLayoutMargins.bottom = 12
            cell.selectionStyle = .default
            cell.accessibilityTraits = .button
        } else if case .result = row {
            content.text = String(localized: "Result")
            content.textProperties.font = .preferredFont(forTextStyle: .headline)
            cell.accessibilityTraits = .header
        } else {
            content.text = String(localized: "Choose what to keep for each change. Apply updates only your draft.")
            content.textProperties.font = .preferredFont(forTextStyle: .subheadline)
        }
        cell.contentConfiguration = content
    }

    override func tableView(_ tableView: UITableView, willSelectRowAt indexPath: IndexPath) -> IndexPath? {
        if case .export = sections[indexPath.section][indexPath.row] { return indexPath }
        guard canResolve, case .choice = sections[indexPath.section][indexPath.row] else { return nil }
        return indexPath
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        let index = indexPath.section
        if case let .export(_, suffix, bytes) = sections[index][indexPath.row] {
            tableView.deselectRow(at: indexPath, animated: true)
            let name = (path as NSString).lastPathComponent + suffix
            performAction { try await OutputActions(self).save([(name, bytes)]) }
            return
        }
        guard canResolve, task == nil, case .choice(let choice) = sections[index][indexPath.row] else { return }
        tableView.deselectRow(at: indexPath, animated: false)
        guard choices[index] != choice else { return }
        if choices[index] != .both, choice != .both {
            let previousOffsets = resultOffsets
            choices[index] = choice
            updateChoices()
            let visible = tableView.indexPathsForVisibleRows ?? []
            tableView.reconfigureRows(at: visible.filter { path in
                let section = path.section
                return section == index || (choices[section] == .both && previousOffsets[section] != resultOffsets[section])
            })
            return
        }
        action.isEnabled = false
        tableView.isUserInteractionEnabled = false
        task = Task { [weak self, comparison] in
            let rows = await Self.rows(in: comparison, index: index, canResolve: true, combined: choice == .both)
            guard let self, !Task.isCancelled else { return }
            task = nil
            sections[index] = rows
            choices[index] = choice
            updateChoices()
            tableView.isUserInteractionEnabled = true
            tableView.reloadData()
            if let row = rows.firstIndex(of: .choice(choice)) {
                let target = IndexPath(row: row, section: index)
                tableView.scrollToRow(at: target, at: choice == .both ? .top : .none, animated: false)
                UIAccessibility.post(notification: .layoutChanged, argument: tableView.cellForRow(at: target))
            }
        }
    }

    override func tableView(_ tableView: UITableView, contextMenuConfigurationForRowAt indexPath: IndexPath,
                            point: CGPoint) -> UIContextMenuConfiguration? {
        guard case let .line(_, _, source, _) = sections[indexPath.section][indexPath.row] else { return nil }
        return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { _ in
            UIMenu(children: [
                UIAction(title: String(localized: "Copy line"), image: UIImage(systemName: "doc.on.doc")) { _ in
                    UIPasteboard.general.string = source.text
                }
            ])
        }
    }
}
