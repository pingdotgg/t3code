import UIKit

final class GitDiffViewController: UITableViewController {
    var onQuote: ((String) -> Void)?
    var onComment: ((GitPatch, Int) -> Void)?
    var initialRow: ((GitPatch) -> Int?)?
    var workspace: WorkspaceFiles?
    private let load: @Sendable (Bool) async throws -> [GitPatch]
    private var canIgnoreWhitespace = true
    private var ignoreWhitespace = false
    private var task: Task<Void, Never>?
    private var highlights: Task<Void, Never>?
    private var files: [GitPatch] = []
    private lazy var fonts = lineFonts()

    convenience init(title: String, diff: String, path: String = "") {
        self.init(title: title) { GitPatch.parse(diff, fallback: path) }
    }

    convenience init(title: String, load: @escaping @Sendable () async throws -> [GitPatch]) {
        self.init(title: title, fetch: { _ in try await load() })
        canIgnoreWhitespace = false
    }

    init(title: String, fetch: @escaping @Sendable (Bool) async throws -> [GitPatch]) {
        self.load = fetch
        super.init(style: .plain)
        self.title = title
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }
    deinit {
        task?.cancel()
        highlights?.cancel()
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        navigationItem.largeTitleDisplayMode = .never
        tableView.backgroundColor = .black
        tableView.separatorStyle = .none
        tableView.estimatedRowHeight = ceil(fonts.code.lineHeight) + 4
        tableView.sectionHeaderTopPadding = 0
        tableView.register(GitLineCell.self, forCellReuseIdentifier: "line")
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (self: GitDiffViewController, _) in
            self.updateFonts()
        }
        NotificationCenter.default.addObserver(self, selector: #selector(updateFonts),
                                               name: ReadingSizes.didChange, object: nil)
        fetch()
    }

    private func lineFonts() -> (code: UIFont, gutter: UIFont) {
        let code = ReadingSizes.current.codeFont(for: traitCollection.preferredContentSizeCategory, base: 13, style: .footnote)
        return (code, code.withSize(code.pointSize * 11 / 13))
    }

    @objc private func updateFonts() {
        let next = lineFonts()
        guard next.code != fonts.code else { return }
        let top = tableView.contentOffset.y + tableView.adjustedContentInset.top
        // A pinned file header can cover several rows. Keep the first readable one in place.
        var anchor: (index: IndexPath, fraction: CGFloat)?
        for index in tableView.indexPathsForVisibleRows ?? [] {
            let start = max(top, tableView.headerView(forSection: index.section)?.frame.maxY ?? top)
            let rect = tableView.rectForRow(at: index)
            if rect.maxY > start, rect.height > 0 {
                anchor = (index, max(0, start - rect.minY) / rect.height)
                break
            }
        }
        highlights?.cancel()
        fonts = next
        tableView.estimatedRowHeight = ceil(fonts.code.lineHeight) + 4
        tableView.reloadData()
        guard top > 0, let anchor else { return }
        tableView.scrollToRow(at: anchor.index, at: .top, animated: false)
        tableView.layoutIfNeeded()
        let bottom = tableView.contentSize.height - tableView.bounds.height + tableView.adjustedContentInset.bottom
        let offset = tableView.rectForRow(at: anchor.index).height * anchor.fraction
        tableView.contentOffset.y += min(offset, max(0, bottom - tableView.contentOffset.y))
    }

    private func fetch() {
        contentUnavailableConfiguration = UIContentUnavailableConfiguration.loading()
        task?.cancel()
        task = Task { [weak self, load, ignoreWhitespace] in
            do {
                // The nonisolated loader parses patches away from the main actor.
                let files = try await load(ignoreWhitespace)
                guard let self, !Task.isCancelled else { return }
                let anchor = tableView.indexPathsForVisibleRows?.first.flatMap { index -> (String, Int?)? in
                    guard self.files.indices.contains(index.section) else { return nil }
                    let file = self.files[index.section]
                    return (file.path, file.lines[index.row].number)
                }
                highlights?.cancel()
                self.files = files
                tableView.reloadData()
                if let (path, number) = anchor, let section = files.firstIndex(where: { $0.path == path }),
                   !files[section].lines.isEmpty {
                    let row = files[section].lines.firstIndex { $0.number == number } ?? 0
                    tableView.scrollToRow(at: IndexPath(row: row, section: section), at: .top, animated: false)
                } else if let file = files.first, let row = initialRow?(file), file.lines.indices.contains(row) {
                    tableView.scrollToRow(at: IndexPath(row: row, section: 0), at: .middle, animated: false)
                }
                initialRow = nil
                if files.isEmpty {
                    var empty = UIContentUnavailableConfiguration.empty()
                    empty.text = String(localized: "No changes to show")
                    contentUnavailableConfiguration = empty
                } else {
                    contentUnavailableConfiguration = nil
                }
                navigationItem.rightBarButtonItem = UIBarButtonItem(
                    image: UIImage(systemName: "list.bullet"),
                    menu: UIMenu(children: [
                        UIDeferredMenuElement.uncached { [weak self] finish in finish(self?.menuActions() ?? []) }
                    ])
                )
                navigationItem.rightBarButtonItem?.accessibilityLabel = String(localized: "Diff options")
            } catch {
                guard let self, !Task.isCancelled else { return }
                var config = UIContentUnavailableConfiguration.empty()
                config.text = String(localized: "Could not load changes")
                config.secondaryText = error.localizedDescription
                config.button.title = String(localized: "Try again")
                config.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.fetch() }
                contentUnavailableConfiguration = config
            }
        }
    }

    private func menuActions() -> [UIMenuElement] {
        var actions: [UIMenuElement] = []
        if canIgnoreWhitespace {
            actions.append(
                UIAction(title: String(localized: "Ignore whitespace"), state: ignoreWhitespace ? .on : .off) {
                    [weak self] _ in
                    self?.ignoreWhitespace.toggle()
                    self?.fetch()
                })
        }
        if !files.isEmpty {
            actions.append(
                UIMenu(title: String(localized: "Jump to change"), options: .displayInline, children: jumpActions()))
        }
        return actions
    }

    private func jumpActions() -> [UIMenuElement] {
        func jump(_ title: String, _ section: Int, _ row: Int) -> UIAction {
            UIAction(title: title) { [weak self] _ in
                guard let self, files.indices.contains(section), files[section].lines.indices.contains(row) else { return }
                tableView.scrollToRow(
                    at: IndexPath(row: row, section: section), at: .top,
                    animated: !UIAccessibility.isReduceMotionEnabled)
            }
        }
        if files.count == 1 {
            let changes = files[0].lines.enumerated().compactMap { index, line in
                line.kind == .header ? jump(String(line.text), 0, index) : nil
            }
            if !changes.isEmpty { return changes }
        }
        return files.enumerated().map { jump($1.path, $0, 0) }
    }

    override func numberOfSections(in tableView: UITableView) -> Int { files.count }
    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        files[section].lines.count
    }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        let file = files[section]
        let previous = file.previousPath.map { $0 + " → " } ?? ""
        return "\(previous)\(file.path)   +\(file.additions)  −\(file.deletions)"
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "line", for: indexPath) as! GitLineCell
        cell.display(files[indexPath.section].lines[indexPath.row], fonts: fonts)
        let canComment = canComment(at: indexPath)
        cell.selectionStyle = canComment ? .default : .none
        cell.accessibilityTraits = canComment ? .button : .staticText
        cell.accessibilityHint = canComment ? String(localized: "Add review comment") : nil
        return cell
    }

    // Keep syntax work off the scrolling path. The plain and highlighted lines use the same font.
    override func tableView(_ tableView: UITableView, willDisplay cell: UITableViewCell, forRowAt indexPath: IndexPath) {
        highlightVisibleLines()
    }

    override func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
        highlights?.cancel()
        highlights = nil
    }

    override func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        if !decelerate { highlightVisibleLines() }
    }

    override func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) { highlightVisibleLines() }
    override func scrollViewDidEndScrollingAnimation(_ scrollView: UIScrollView) { highlightVisibleLines() }

    private func highlightVisibleLines() {
        guard !tableView.isDragging, !tableView.isDecelerating else { return }
        highlights?.cancel()
        highlights = Task { [weak self] in
            await Task.yield()
            guard let self, !Task.isCancelled else { return }
            for index in tableView.indexPathsForVisibleRows ?? [] {
                guard !Task.isCancelled else { return }
                guard let cell = tableView.cellForRow(at: index) as? GitLineCell, cell.needsHighlight else { continue }
                let language = (files[index.section].path as NSString).pathExtension
                await cell.highlight(language)
            }
        }
    }

    private func canComment(at indexPath: IndexPath) -> Bool {
        (onComment != nil || onQuote != nil) && (files[indexPath.section].lines[indexPath.row].number ?? 0) > 0
    }

    override func tableView(_ tableView: UITableView, willSelectRowAt indexPath: IndexPath) -> IndexPath? {
        canComment(at: indexPath) ? indexPath : nil
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        if canComment(at: indexPath) { comment(files[indexPath.section], row: indexPath.row) }
    }

    private func comment(_ file: GitPatch, row: Int) {
        if let onComment {
            onComment(file, row)
            return
        }
        guard let onQuote else { return }
        let line = file.lines[row]
        let alert = UIAlertController(
            title: file.location(for: line), message: String(line.text.prefix(220)), preferredStyle: .alert)
        alert.addTextField { $0.placeholder = String(localized: "Comment") }
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(
            UIAlertAction(title: String(localized: "Add to message"), style: .default) { [weak alert] _ in
                let note = alert?.textFields?.first?.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                onQuote(file.quote(line) + (note.isEmpty ? "" : note + "\n\n"))
            })
        present(alert, animated: true)
    }

    override func tableView(
        _ tableView: UITableView, contextMenuConfigurationForRowAt indexPath: IndexPath,
        point: CGPoint
    ) -> UIContextMenuConfiguration? {
        let file = files[indexPath.section]
        let line = file.lines[indexPath.row]
        let allowComment = canComment(at: indexPath)
        return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self] _ in
            var actions = [
                UIAction(title: String(localized: "Copy line"), image: UIImage(systemName: "doc.on.doc")) { _ in
                    UIPasteboard.general.string = String(line.text)
                }
            ]
            if allowComment {
                actions.insert(
                    UIAction(title: String(localized: "Add review comment"), image: UIImage(systemName: "bubble.left")) {
                        [weak self] _ in
                        self?.comment(file, row: indexPath.row)
                    }, at: 0)
            }
            if let workspace = self?.workspace, line.kind != .deletion {
                actions.append(
                    UIAction(title: String(localized: "Open file"), image: UIImage(systemName: "doc")) { [weak self] _ in
                        guard let self else { return }
                        workspace.open(path: file.path, line: line.number, from: self)
                    })
            }
            actions.append(
                UIAction(title: String(localized: "Copy path"), image: UIImage(systemName: "folder")) { _ in
                    UIPasteboard.general.string = file.path
                })
            if line.number != nil, let onQuote = self?.onQuote {
                actions.append(
                    UIAction(title: String(localized: "Add to message"), image: UIImage(systemName: "text.bubble")) { _ in
                        onQuote(file.quote(line))
                    })
            }
            return UIMenu(children: actions)
        }
    }
}

private final class GitLineCell: UITableViewCell {
    private let gutter = UILabel()
    private let code = UILabel()
    private(set) var needsHighlight = false

    override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
        super.init(style: style, reuseIdentifier: reuseIdentifier)
        isAccessibilityElement = true
        gutter.textAlignment = .right
        gutter.setContentCompressionResistancePriority(.required, for: .horizontal)
        code.numberOfLines = 0
        code.lineBreakMode = .byCharWrapping
        for label in [gutter, code] {
            label.translatesAutoresizingMaskIntoConstraints = false
            contentView.addSubview(label)
        }
        NSLayoutConstraint.activate([
            gutter.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 4),
            gutter.widthAnchor.constraint(greaterThanOrEqualToConstant: 47),
            gutter.firstBaselineAnchor.constraint(equalTo: code.firstBaselineAnchor),
            code.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 2),
            code.leadingAnchor.constraint(equalTo: gutter.trailingAnchor, constant: 8),
            code.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -8),
            code.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -2),
        ])
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    func display(_ line: GitPatch.Line, fonts: (code: UIFont, gutter: UIFont)) {
        let color: UIColor
        let sign: String
        let spoken: String
        switch line.kind {
        case .addition: (color, sign, spoken) = (.systemGreen, "+", String(localized: "Added"))
        case .deletion: (color, sign, spoken) = (.systemRed, "−", String(localized: "Removed"))
        case .header: (color, sign, spoken) = (.systemBlue, "", "")
        case .note, .context: (color, sign, spoken) = (.secondaryLabel, "", "")
        }
        let number = line.number.map(String.init) ?? ""
        gutter.font = fonts.gutter
        gutter.text = "\(number) \(sign)"
        gutter.textColor = color
        backgroundColor = line.kind == .context || line.kind == .note ? .black : color.withAlphaComponent(0.14)
        code.textColor = line.number == nil ? .secondaryLabel : .label
        code.attributedText = nil
        code.font = fonts.code
        needsHighlight = line.number != nil && !line.text.isEmpty
        let preview = line.text.prefix(2_048)
        let tail = preview.endIndex == line.text.endIndex ? "" : " …"
        code.text = preview.isEmpty ? " " : preview.replacingOccurrences(of: "\t", with: "    ") + tail
        accessibilityLabel = "\(spoken) \(number) \(code.text ?? "")"
    }

    func highlight(_ language: String) async {
        guard let source = code.text else { return }
        let text = await Self.color(source, language: language, font: code.font)
        guard !Task.isCancelled, needsHighlight, code.text == source else { return }
        code.attributedText = text
        needsHighlight = false
    }

    @concurrent private static func color(_ source: String, language: String, font: UIFont) async
        -> sending NSAttributedString
    {
        ChatCode.highlight(source, language: language, font: font)
    }
}
