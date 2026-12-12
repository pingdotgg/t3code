import CryptoKit
import UIKit

@MainActor func exportLabel() -> UILabel {
    let label = UILabel()
    label.font = .preferredFont(forTextStyle: .headline)
    label.adjustsFontForContentSizeCategory = true
    label.textAlignment = .center
    label.numberOfLines = 0
    label.accessibilityIdentifier = "file.exportResult"
    return label
}

private final class ExportHeader: UIView {
    private weak var table: UITableView?
    private let label = exportLabel()

    init(_ message: String, in table: UITableView) {
        self.table = table
        super.init(frame: CGRect(x: 0, y: 0, width: table.bounds.width, height: 44))
        label.text = message
        addSubview(label)
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (self: Self, _) in self.setNeedsLayout() }
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard let table, table.tableHeaderView === self else { return }
        let left = safeAreaInsets.left + 16
        let width = max(1, bounds.width - left - safeAreaInsets.right - 16)
        let height = ceil(label.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height)
        label.frame = CGRect(x: left, y: 12, width: width, height: height)
        // UITableView caches the header height across folds and text size changes.
        guard frame.height != height + 24 else { return }
        frame.size.height = height + 24
        table.tableHeaderView = self
    }
}

@MainActor private func exportCopies(_ files: [(String, Data)], from page: UIViewController) {
    let editor = page as? SourceFileViewController
    let table = (page as? FileComparisonViewController)?.tableView ?? (page as? UITableViewController)?.tableView
    editor?.exportResult.text = nil
    table?.tableHeaderView = nil
    page.performAction {
        try await OutputActions(page).save(files) { message in
            guard page.navigationController?.topViewController === page else { return }
            // On Duo a navigation prompt can reserve space without drawing the result.
            editor?.exportResult.text = message
            if let table {
                table.tableHeaderView = ExportHeader(message, in: table)
                table.layoutIfNeeded()
                table.setContentOffset(CGPoint(x: 0, y: -table.adjustedContentInset.top), animated: false)
            }
            UIAccessibility.post(notification: .announcement, argument: message)
        }
    }
}

struct FileBackup: Equatable, Sendable {
    let title: String
    let label: String?
    let bytes: Data

    fileprivate static func source(_ text: String, label: String, hasBOM: Bool) -> FileBackup {
        let prefix = hasBOM && !text.utf8.starts(with: WorkspaceDocument.bom) ? WorkspaceDocument.bom : Data()
        let bytes = prefix + Data(text.utf8)
        return FileBackup(title: String(localized: "Save to Files"), label: label, bytes: bytes)
    }

    private var version: String {
        SHA256.hash(data: bytes).prefix(5).map { String(format: "%02x", $0) }.joined()
    }

    var size: String { bytes.count.formatted(.byteCount(style: .file, allowedUnits: .bytes)) }

    var detail: String { "\(size) · \(version)" }

    func filename(for path: String) -> String {
        let name = LocalAsset.filename(path, mime: nil) as NSString
        // The first backup can come from a repair. Keep invalid bytes out of text previews.
        let text = String(data: bytes, encoding: .utf8) != nil
        let ext = text ? name.pathExtension : "damaged"
        var stem = text ? name.deletingPathExtension : name as String
        if stem.hasPrefix(".") { stem = "File " + stem }
        // Files can truncate the middle of a damaged filename, including its version.
        let prefix = text ? "" : version + " "
        let tags = [label, text ? version : nil].compactMap { $0 }.joined(separator: " ")
        let marker = tags.isEmpty ? "" : " (\(tags))"
        let suffix = marker + "." + (ext.isEmpty || ext.utf8.count > 100 ? "txt" : ext)
        if prefix.utf8.count + stem.utf8.count + suffix.utf8.count > 255 { stem = "File" }
        return prefix + stem + suffix
    }

    @MainActor func export(path: String, from page: UIViewController) {
        exportCopies([(filename(for: path), bytes)], from: page)
    }
}

extension FileEdits.Draft {
    func draftExport(using writes: FileWriteOptions?) -> FileBackup {
        let serverBOM = writes?.matches(self) == true ? writes?.hasBOM : nil
        return .source(text, label: "draft", hasBOM: serverBOM ?? hasBOM ?? (backup?.starts(with: WorkspaceDocument.bom) == true))
    }

    var backupExports: [FileBackup] {
        guard let backup else { return [] }
        var copies = [FileBackup(title: String(localized: "Save first backup to Files"), label: "backup", bytes: backup)]
        if let textBackup {
            copies.append(.init(title: String(localized: "Save latest text backup to Files"), label: "text backup", bytes: textBackup))
        }
        if let repairBackup {
            copies.append(.init(title: String(localized: "Save latest repair backup to Files"), label: "repair backup", bytes: repairBackup))
        }
        for (index, bytes) in (previousBackups ?? []).enumerated().reversed() {
            let title = String(data: bytes, encoding: .utf8) == nil
                ? String(localized: "Save earlier damaged backup \(index + 1) to Files")
                : String(localized: "Save earlier text backup \(index + 1) to Files")
            copies.append(.init(title: title, label: "earlier backup", bytes: bytes))
        }
        return copies
    }

    func repairExports(_ damage: DamagedFile) -> [FileBackup] {
        [FileBackup(title: String(localized: "Save damaged file to Files"), label: nil, bytes: damage.bytes)]
            + backupExports.filter { $0.bytes != damage.bytes }
    }

    @MainActor func exportDraft(path: String, using writes: FileWriteOptions?, from page: UIViewController, recovering: Bool = false) {
        let copy = draftExport(using: writes)
        let name = recovering || backup != nil ? copy.filename(for: path) : path
        exportCopies([(name, copy.bytes)], from: page)
    }

    func exportFiles(path: String, using writes: FileWriteOptions? = nil, damage: DamagedFile? = nil) -> [(String, Data)] {
        let draft = draftExport(using: damage?.writes ?? writes)
        let copies = damage.map(repairExports) ?? backupExports
        let distinct = [draft] + copies.filter { $0.bytes != draft.bytes }
        return distinct.map { ($0.filename(for: path), $0.bytes) }
    }

    @MainActor func exportAll(path: String, using writes: FileWriteOptions?, damage: DamagedFile? = nil, from page: UIViewController) {
        exportCopies(exportFiles(path: path, using: writes, damage: damage), from: page)
    }
}

final class FileComparisonViewController: UIViewController, UITableViewDataSource, UITableViewDelegate {
    private typealias Choice = FileComparison.Choice

    private enum Row: Sendable, Equatable {
        case instructions, damage, result
        case choice(Choice)
        case line(Int, Choice?, FileComparison.Line, String)
    }

    private let path: String
    private let folder: String
    private let draft: String
    private let writes: FileWriteOptions
    enum Mode {
        case inspect
        case merge((FileComparisonViewController, String) -> Void)
        case repair(DamagedFile, draft: FileEdits.Draft, (FileComparisonViewController) -> Void)
    }
    private let mode: Mode
    var writeWarning: String?
    var saveCopy: ((FileComparisonViewController, FileCopyViewController.Contents) -> Void)?
    private var canResolve: Bool { if case .merge = mode { return true }; return false }
    private var canCopyResult: Bool { canResolve && !choices.contains(nil) && choices.contains { $0 != .draft } }
    private var firstChangeSection: Int { if case .repair = mode { return 1 }; return 0 }
    private var comparison = FileComparison(server: "", draft: "")
    var previewChanges: String? {
        // Invalid bytes can render as the same replacement character already in the draft.
        guard !comparison.changes.isEmpty else { return nil }
        return String(localized: "Changes in preview (\(comparison.changes.count))")
    }
    private var sections: [[Row]] = []
    private var choices: [Choice?] = []
    private var resultOffsets: [Int] = []
    private var choiceRevision = 0
    private var task: Task<Void, Never>?
    private let columns = DiffColumns()
    fileprivate var tableView: UITableView { columns.table }
    private let action = UIButton(configuration: .plain())
    private lazy var codeFont = currentFont()

    init(path: String, folder: String, checkout: String, server: String, draft: String, writes: FileWriteOptions, mode: Mode) {
        self.path = path
        self.folder = folder
        self.draft = draft
        self.writes = writes
        self.mode = mode
        super.init(nibName: nil, bundle: nil)
        title = (path as NSString).lastPathComponent
        navigationItem.largeTitleDisplayMode = .never
        navigationItem.titleMenuProvider = { [weak self] _ in
            var items = [UIAction(title: String(localized: "Copy path"), subtitle: path, image: UIImage(systemName: "doc.on.doc")) { _ in
                UIPasteboard.general.string = path
            }, UIAction(title: String(localized: "Copy checkout path"), subtitle: checkout, image: UIImage(systemName: "folder")) { _ in
                UIPasteboard.general.string = checkout
            }]
            items.append(ReadingPreferences.wrappingAction)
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
            if case .repair = mode { self.sections.insert([.damage], at: 0) }
            choices = Array(repeating: nil, count: diff.changes.count)
            task = nil
            if isViewLoaded { display() }
        }
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }
    deinit { task?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .appBackground
        // Keep the draft action visible while reading a long result. Leave the
        // navigation bar enough space for the filename and Export on Duo.
        action.isHidden = true
        action.configuration?.buttonSize = .large
        action.configuration?.titleLineBreakMode = .byWordWrapping
        action.accessibilityIdentifier = "comparison.advance"
        action.addTarget(self, action: #selector(advance), for: .primaryActionTriggered)
        let minimum = action.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
        minimum.priority = .defaultHigh
        columns.navigation = navigationController
        let stack = UIStackView(arrangedSubviews: [columns, action])
        stack.axis = .vertical
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        if let writeWarning {
            // The table header belongs to export results. Keep the warning
            // visible while choosing changes, even with large text on the cover.
            let notice = UIScrollView()
            let warning = UILabel()
            warning.accessibilityIdentifier = "comparison.writeWarning"
            warning.isAccessibilityElement = true
            warning.text = writeWarning
            warning.font = .preferredFont(forTextStyle: .subheadline)
            warning.adjustsFontForContentSizeCategory = true
            warning.textColor = .warningInk
            warning.numberOfLines = 0
            warning.translatesAutoresizingMaskIntoConstraints = false
            warning.setContentCompressionResistancePriority(.required, for: .vertical)
            notice.addSubview(warning)
            stack.insertArrangedSubview(notice, at: 0)
            let content = notice.contentLayoutGuide
            let fit = notice.heightAnchor.constraint(equalTo: content.heightAnchor)
            fit.priority = .defaultHigh
            NSLayoutConstraint.activate([
                warning.topAnchor.constraint(equalTo: content.topAnchor, constant: 8),
                warning.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -8),
                warning.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 16),
                warning.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -16),
                content.widthAnchor.constraint(equalTo: notice.frameLayoutGuide.widthAnchor),
                notice.heightAnchor.constraint(lessThanOrEqualTo: stack.heightAnchor, multiplier: 0.3),
                fit,
            ])
        }
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            minimum,
            stack.topAnchor.constraint(equalTo: safe.topAnchor),
            stack.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            stack.bottomAnchor.constraint(equalTo: safe.bottomAnchor),
        ])
        tableView.dataSource = self
        tableView.delegate = self
        tableView.backgroundColor = .appBackground
        tableView.separatorStyle = .none
        tableView.sectionHeaderTopPadding = 0
        tableView.estimatedRowHeight = 36
        tableView.register(GitLineCell.self, forCellReuseIdentifier: "line")
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "label")
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (self: Self, _) in self.updateFont() }
        NotificationCenter.default.addObserver(self, selector: #selector(updateFont), name: ReadingSizes.didChange, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(updateFont), name: ReadingPreferences.wrappingChanged, object: nil)
        if task == nil { display() }
        else { contentUnavailableConfiguration = UIContentUnavailableConfiguration.loading() }
    }

    private func currentFont() -> UIFont {
        ReadingSizes.current.codeFont(for: traitCollection.preferredContentSizeCategory, base: 13, style: .footnote)
    }

    @objc private func updateFont() {
        codeFont = currentFont()
        columns.reloadStyle()
    }

    @concurrent private static func review(server: String, draft: String, canResolve: Bool) async -> (FileComparison, [[Row]]) {
        let diff = FileComparison(server: server, draft: draft, choosingLines: canResolve)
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
                let part = rest.prefix(GitPatch.Line.previewLimit)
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
        let next = index + 1
        if end < diff.draft.count, next == diff.changes.count || end < diff.changes[next].draft.lowerBound {
            appendLine(start + (result?.count ?? change.draft.count), nil, diff.draft[end])
        }
        return rows
    }

    private func display() {
        contentUnavailableConfiguration = nil
        let menu = UIMenu(children: [
            UIDeferredMenuElement.uncached { [weak self] finish in finish(self?.exportActions() ?? []) }
        ])
        let export = UIBarButtonItem(title: String(localized: "Export"), image: UIImage(systemName: "square.and.arrow.up"),
                                     menu: menu)
        export.accessibilityIdentifier = "comparison.export"
        var buttons = [export]
        if case .repair = mode {
            buttons.append(UIBarButtonItem(title: String(localized: "Repair"), style: .done, target: self, action: #selector(advance)))
            if let previewChanges {
                let menu = UIMenu(title: previewChanges, children: [
                    UIDeferredMenuElement.uncached { [weak self] finish in finish(self?.changeActions() ?? []) }
                ])
                let jump = UIBarButtonItem(title: String(localized: "Jump to change"),
                                           image: UIImage(systemName: "list.number"), menu: menu)
                navigationItem.trailingItemGroups.append(UIBarButtonItemGroup(barButtonItems: [jump], representativeItem: nil))
            }
        } else if comparison.changes.isEmpty {
            var empty = UIContentUnavailableConfiguration.empty()
            empty.text = String(localized: "No changes")
            contentUnavailableConfiguration = empty
        } else if canResolve {
            updateChoices()
        }
        navigationItem.pinnedTrailingGroup = UIBarButtonItemGroup(barButtonItems: buttons, representativeItem: nil)
        tableView.reloadData()
    }

    private func exportActions() -> [UIAction] {
        let revision = choiceRevision
        func item(_ title: String, detail: String? = nil, symbol: String = "square.and.arrow.down",
                  perform: @escaping (FileComparisonViewController) -> Void) -> UIAction {
            UIAction(title: title, subtitle: detail, image: UIImage(systemName: symbol)) { [weak self] _ in
                guard let self, task == nil, choiceRevision == revision,
                      navigationController?.topViewController === self, viewIfLoaded?.window != nil else { return }
                perform(self)
            }
        }

        var actions: [UIAction] = []
        if let saveCopy {
            let title = canCopyResult ? String(localized: "Save result as a copy…") : String(localized: "Save draft as a copy…")
            actions.append(item(title, detail: folder, symbol: "plus.square.on.square") { page in
                if page.canCopyResult {
                    page.withResult { page, text in saveCopy(page, .comparison(result: text)) }
                } else {
                    saveCopy(page, page.canResolve ? .comparison(result: nil) : .draft)
                }
            })
        }
        if canCopyResult {
            actions.append(item(String(localized: "Save result to Files")) { page in
                page.withResult { page, text in
                    FileBackup.source(text, label: "result", hasBOM: page.writes.hasBOM).export(path: page.path, from: page)
                }
            })
        }
        actions.append(item(String(localized: "Save draft to Files")) { page in
            FileBackup.source(page.draft, label: "draft", hasBOM: page.writes.hasBOM).export(path: page.path, from: page)
        })
        if case let .repair(damage, draft, _) = mode {
            actions.append(item(String(localized: "Save all copies to Files")) { page in
                draft.exportAll(path: page.path, using: page.writes, damage: damage, from: page)
            })
            for copy in draft.repairExports(damage) {
                actions.append(item(copy.title, detail: copy.detail) { page in copy.export(path: page.path, from: page) })
            }
        }
        return actions
    }

    private func changeActions() -> [UIAction] {
        comparison.changes.indices.compactMap { index in
            let section = index + firstChangeSection
            let rows = sections[section]
            // Skip unchanged context and the empty draft side of a deletion.
            let side: Choice = comparison.changes[index].draft.isEmpty ? .server : .draft
            guard let row = rows.firstIndex(of: .choice(side)),
                  case let .line(number, _, _, text)? = rows.dropFirst(row + 1).first else { return nil }
            let label = side == .server ? String(localized: "Server file") : String(localized: "Draft")
            let title = "\(index + 1) / \(comparison.changes.count)   \(label) \(number + 1)"
            return UIAction(title: title, subtitle: String(text.prefix(100))) { [weak self] _ in
                let target = IndexPath(row: row, section: section)
                self?.columns.jump(to: target)
            }
        }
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
        action.configuration?.title = pending ? String(localized: "Next") : String(localized: "Update Draft")
        action.isHidden = pending && choices.count == 1
        action.isEnabled = true
    }

    @objc private func advance() {
        if case .repair(_, _, let confirm) = mode { confirm(self); return }
        guard case .merge(let onApply) = mode else { return }
        if let index = choices.firstIndex(of: nil) {
            columns.jump(to: IndexPath(row: 0, section: index))
            return
        }
        withResult(onApply)
    }

    private func withResult(_ use: @escaping (FileComparisonViewController, String) -> Void) {
        guard task == nil else { return }
        action.isEnabled = false
        tableView.isUserInteractionEnabled = false
        task = Task { [weak self, comparison, choices] in
            let result = await Self.merged(comparison, choices)
            guard let self, !Task.isCancelled else { return }
            task = nil
            action.isEnabled = true
            tableView.isUserInteractionEnabled = true
            if let result, navigationController?.topViewController === self { use(self, result) }
        }
    }

    @concurrent private static func merged(_ comparison: FileComparison, _ choices: [Choice?]) async -> String? {
        comparison.merge(choices)
    }

    func numberOfSections(in tableView: UITableView) -> Int { sections.count }
    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { sections[section].count }

    func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        let title = section == 0 ? folder : nil
        guard comparison.changes.count > 1, comparison.changes.indices.contains(section - firstChangeSection) else { return title }
        let count = "\(section - firstChangeSection + 1) / \(comparison.changes.count)"
        return title.map { "\($0) · \(count)" } ?? count
    }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let identifier: String
        if case .line = sections[indexPath.section][indexPath.row] { identifier = "line" }
        else { identifier = "label" }
        let cell = tableView.dequeueReusableCell(withIdentifier: identifier, for: indexPath)
        configure(cell, at: indexPath)
        return cell
    }

    func tableView(_ tableView: UITableView, willDisplay cell: UITableViewCell, forRowAt indexPath: IndexPath) {
        // A choice can shift result numbers after UIKit has prepared an offscreen cell.
        if cell.tag != choiceRevision { configure(cell, at: indexPath) }
        (cell as? GitLineCell)?.alignCode()
    }

    private func configure(_ cell: UITableViewCell, at indexPath: IndexPath) {
        cell.tag = choiceRevision
        let section = indexPath.section
        let row = sections[section][indexPath.row]
        let selected = canResolve ? choices[section] : nil
        if case let .line(number, side, _, text) = row {
            let cell = cell as! GitLineCell
            let offset = selected == .both ? resultOffsets[section] : 0
            var kind = GitPatch.Line.Kind.context
            if case .repair = mode {
                if side == .draft { kind = .addition }
                if side == .server { kind = .deletion }
            }
            let position = number + offset + 1
            cell.display(.init(kind: kind, text: text[...], oldPosition: position, newPosition: position),
                         fonts: (codeFont, codeFont.withSize(codeFont.pointSize * 11 / 13)), columns: columns)
            if side != nil && selected == side { cell.backgroundColor = UIColor.systemBlue.withAlphaComponent(0.16) }
            cell.selectionStyle = .none
            if cell.needsHighlight {
                let language = (path as NSString).pathExtension
                Task { [weak cell] in await cell?.highlight(language) }
            }
            return
        }
        var content = cell.defaultContentConfiguration()
        content.textProperties.numberOfLines = 0
        cell.backgroundColor = .appBackground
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
            content.imageProperties.tintColor = .warningInk
            content.text = String(localized: "The server file contains invalid UTF-8. This preview shows unreadable bytes as �. Repair replaces the entire file with your draft.")
            content.secondaryText = previewChanges
        } else if case .result = row {
            content.text = String(localized: "Result")
            content.textProperties.font = .preferredFont(forTextStyle: .headline)
            cell.accessibilityTraits = .header
        } else {
            content.text = String(localized: "Choose what to keep. Save separately to update the server.")
            content.textProperties.font = .preferredFont(forTextStyle: .subheadline)
        }
        cell.contentConfiguration = content
    }

    func tableView(_ tableView: UITableView, willSelectRowAt indexPath: IndexPath) -> IndexPath? {
        guard canResolve, case .choice = sections[indexPath.section][indexPath.row] else { return nil }
        return indexPath
    }

    func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        let index = indexPath.section
        tableView.deselectRow(at: indexPath, animated: false)
        guard canResolve, task == nil, case let .choice(choice) = sections[index][indexPath.row],
              choices[index] != choice else { return }
        select(choice, at: indexPath)
    }

    private func select(_ choice: Choice, at indexPath: IndexPath) {
        let index = indexPath.section
        tableView.tableHeaderView = nil
        if choices[index] != .both, choice != .both {
            let previousOffsets = resultOffsets
            choices[index] = choice
            updateChoices()
            view.layoutIfNeeded()
            let visible = tableView.indexPathsForVisibleRows ?? []
            tableView.reconfigureRows(at: visible.filter { path in
                let section = path.section
                return section == index
                    || (choices[section] == .both && previousOffsets[section] != resultOffsets[section])
            })
            tableView.scrollToRow(at: indexPath, at: .none, animated: false)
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
            view.layoutIfNeeded()
            if let row = sections[index].firstIndex(of: .choice(choice)) {
                let selected = IndexPath(row: row, section: index)
                tableView.scrollToRow(at: selected, at: .none, animated: false)
                let focus = choice == .both ? revealResult(after: selected) : selected
                UIAccessibility.post(notification: .layoutChanged, argument: tableView.cellForRow(at: focus))
            }
        }
    }

    private func revealResult(after selected: IndexPath) -> IndexPath {
        let section = selected.section
        func combinedLine(_ row: Row) -> Bool {
            if case .line(_, .both, _, _) = row { return true }
            return false
        }
        guard let first = sections[section].firstIndex(where: combinedLine),
              let last = sections[section].lastIndex(where: combinedLine) else { return selected }
        let start = IndexPath(row: first, section: section)
        let end = IndexPath(row: last, section: section)
        tableView.layoutIfNeeded()
        let viewport = tableView.bounds.inset(by: tableView.adjustedContentInset)
        let available = viewport.height - tableView.rectForHeader(inSection: section).height
        let bottom = tableView.rectForRow(at: selected).minY + available
        if tableView.rectForRow(at: end).maxY <= bottom {
            tableView.scrollToRow(at: end, at: .none, animated: false)
        } else if tableView.rectForRow(at: start).maxY <= bottom {
            tableView.scrollToRow(at: selected, at: .top, animated: false)
        } else {
            tableView.scrollToRow(at: start, at: .top, animated: false)
            return start
        }
        return selected
    }

    func tableView(_ tableView: UITableView, contextMenuConfigurationForRowAt indexPath: IndexPath,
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
