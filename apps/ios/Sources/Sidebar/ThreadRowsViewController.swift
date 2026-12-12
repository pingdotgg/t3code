import UIKit

extension ThreadRowLayout.Item {
    var name: String {
        switch self {
        case .title: String(localized: "Thread title")
        case .projectIcon: String(localized: "Project icon")
        case .project: String(localized: "Project name")
        case .machine: String(localized: "Machine")
        case .branch: String(localized: "Branch and worktree")
        case .tags: String(localized: "Tags")
        case .pullRequest: String(localized: "Pull request")
        case .issues: String(localized: "Linked issues")
        case .provider: String(localized: "Provider")
        case .model: String(localized: "Model")
        case .agents: String(localized: "Running subagents")
        case .preview: String(localized: "Last message")
        case .time: String(localized: "Time")
        case .spacer: String(localized: "Spacer")
        }
    }
}

final class ThreadRowsViewController: UIViewController, UITableViewDataSource, UITableViewDelegate {
    private let table = UITableView(frame: .zero, style: .insetGrouped)
    private let preview = UIStackView()
    private let original: ThreadRowLayout
    private var layout: ThreadRowLayout
    private let headings = [String(localized: "Top"), String(localized: "Middle"),
                            String(localized: "Bottom"), String(localized: "Hidden")]

    init(filter: SidebarFilter = .init()) {
        original = ThreadRowLayout(filter: filter)
        layout = ThreadRowLayout.current ?? original
        super.init(nibName: nil, bundle: nil)
        title = String(localized: "Thread rows")
    }

    required init?(coder: NSCoder) { nil }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .appBackground
        table.backgroundColor = .appBackground
        table.register(UITableViewCell.self, forCellReuseIdentifier: "item")
        table.allowsSelectionDuringEditing = true
        table.dataSource = self
        table.delegate = self
        table.isEditing = true
        let stack = UIStackView(arrangedSubviews: [preview, table])
        stack.axis = .vertical
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor),
            stack.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            stack.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
        navigationItem.rightBarButtonItem = UIBarButtonItem(title: String(localized: "Reset"), primaryAction: UIAction {
            [weak self] _ in
            guard let self else { return }
            layout = original
            ThreadRowLayout.save(nil)
            updatePreview()
            table.reloadData()
        })
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (self: Self, _) in self.updatePreview() }
        updatePreview()
    }

    private func updatePreview() {
        navigationItem.rightBarButtonItem?.isEnabled = ThreadRowLayout.current != nil
        let thread = ThreadSummary(id: "sample", projectId: "project", title: String(localized: "Fix the flaky deploy check"),
                                   modelSelection: ["instanceId": "Codex", "model": "GPT-6"], branch: "fix/deploy",
                                   preview: String(localized: "The changes are ready for review."),
                                   raw: ["tags": ["ci"], "runningSubagentCount": 2, "pullRequests": [["number": 42]],
                                         "issues": [["displayKey": "DEV-17"]]])
        let parts = layout.content(thread, project: "t3code", machine: String(localized: "Studio Mac"))
        let cell = SidebarCell(style: .default, reuseIdentifier: nil)
        cell.show(.init(title: thread.title, metadata: "", date: Date(), state: .working, unread: false,
                        wrapTitle: layout.wrapTitle, arranged: parts))
        preview.arrangedSubviews.first?.removeFromSuperview()
        if let content = cell.contentConfiguration?.makeContentView() { preview.addArrangedSubview(content) }
        preview.isAccessibilityElement = true
        preview.accessibilityLabel = cell.accessibilityLabel
    }

    private func changed(reload: Bool = true) {
        ThreadRowLayout.save(layout)
        updatePreview()
        if reload { table.reloadData() }
    }

    func numberOfSections(in tableView: UITableView) -> Int { 5 }
    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        section == 4 ? 2 : layout.lines[section].count
    }

    func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        section == 4 ? nil : headings[section]
    }

    func tableView(_ tableView: UITableView, titleForFooterInSection section: Int) -> String? {
        section == 0 ? String(localized: "Drag to reorder. Tap a field to move it or change its style.") : nil
    }

    func tableView(_ tableView: UITableView, cellForRowAt path: IndexPath) -> UITableViewCell {
        let cell = table.dequeueReusableCell(withIdentifier: "item", for: path)
        var content = UIListContentConfiguration.valueCell()
        content.textProperties.numberOfLines = 0
        content.secondaryTextProperties.numberOfLines = 0
        if path.section == 4 {
            content.text = path.row == 0 ? String(localized: "Add spacer") : String(localized: "Row height")
            if path.row == 1 { content.secondaryText = layout.keepHeight ? String(localized: "Same height") : String(localized: "Fit each thread") }
        } else {
            let item = layout.lines[path.section][path.row]
            content.text = item.name
            content.secondaryText = style(item)
        }
        cell.contentConfiguration = content
        cell.showsReorderControl = path.section < 4
        return cell
    }

    private func style(_ item: ThreadRowLayout.Item) -> String? {
        switch item {
        case .title: layout.wrapTitle ? String(localized: "Wrap to two lines") : String(localized: "One line")
        case .machine, .branch:
            (item == .machine ? layout.compactMachine : layout.compactBranch) ? String(localized: "Icon only") : String(localized: "Icon and name")
        default: nil
        }
    }

    func tableView(_ tableView: UITableView, canEditRowAt path: IndexPath) -> Bool { path.section < 4 }
    func tableView(_ tableView: UITableView, canMoveRowAt path: IndexPath) -> Bool { path.section < 4 }
    func tableView(_ tableView: UITableView, editingStyleForRowAt path: IndexPath) -> UITableViewCell.EditingStyle { .none }
    func tableView(_ tableView: UITableView, shouldIndentWhileEditingRowAt path: IndexPath) -> Bool { false }

    func tableView(_ tableView: UITableView, targetIndexPathForMoveFromRowAt source: IndexPath,
                   toProposedIndexPath target: IndexPath) -> IndexPath {
        guard target.section < 4 else { return source }
        let item = layout.lines[source.section][source.row]
        return target.section == 3 && (item == .title || item == .spacer) ? source : target
    }

    func tableView(_ tableView: UITableView, moveRowAt source: IndexPath, to target: IndexPath) {
        layout.move(from: source.section, at: source.row, to: target.section, at: target.row)
        changed(reload: false)
    }

    func tableView(_ tableView: UITableView, didSelectRowAt path: IndexPath) {
        table.deselectRow(at: path, animated: true)
        let sheet = UIAlertController(title: nil, message: nil, preferredStyle: .actionSheet)
        func add(_ title: String, change: @escaping (inout ThreadRowLayout) -> Void) {
            sheet.addAction(UIAlertAction(title: title, style: .default) { [weak self] _ in
                guard let self else { return }
                change(&layout)
                changed()
            })
        }
        if path.section == 4 {
            if path.row == 0 {
                sheet.title = String(localized: "Add spacer")
                for i in 0..<3 { add(headings[i]) { $0.lines[i].append(.spacer) } }
            } else {
                sheet.title = String(localized: "Row height")
                add(String(localized: "Fit each thread")) { $0.keepHeight = false }
                add(String(localized: "Same height")) { $0.keepHeight = true }
            }
        } else {
            let item = layout.lines[path.section][path.row]
            sheet.title = item.name
            if item == .title {
                add(layout.wrapTitle ? String(localized: "One line") : String(localized: "Wrap to two lines")) { $0.wrapTitle.toggle() }
            } else if item == .branch || item == .machine {
                let compact = item == .branch ? layout.compactBranch : layout.compactMachine
                add(compact ? String(localized: "Icon and name") : String(localized: "Icon only")) {
                    if item == .branch { $0.compactBranch.toggle() } else { $0.compactMachine.toggle() }
                }
            }
            for i in 0..<3 where i != path.section {
                add(headings[i]) { $0.move(from: path.section, at: path.row, to: i, at: $0.lines[i].count) }
            }
            if path.section != 3, item != .title {
                add(item == .spacer ? String(localized: "Remove spacer") : String(localized: "Hide")) {
                    $0.move(from: path.section, at: path.row, to: 3, at: 0)
                }
            }
        }
        sheet.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        sheet.popoverPresentationController?.sourceView = table
        sheet.popoverPresentationController?.sourceRect = table.rectForRow(at: path)
        present(sheet, animated: true)
    }
}
