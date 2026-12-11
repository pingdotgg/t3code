import UIKit

extension SidebarList {
    func orders(in shell: ShellSnapshot) async -> [SidebarOrder] {
        [Group.pinned, .active].compactMap { group in
            guard let ids = arrangeable[group] else { return nil }
            return SidebarOrder(pinned: group == .pinned, ids: ids, all: shell.threads)
        }
    }
}

final class SidebarArrangement: UITableViewController {
    private let labels: [String: SidebarList.Label]
    private let original: [SidebarOrder]
    private var sections: [SidebarOrder]
    private let save: ([SidebarOrder]) async throws -> Void

    init(labels: [String: SidebarList.Label], orders: [SidebarOrder],
         save: @escaping ([SidebarOrder]) async throws -> Void) {
        self.labels = labels
        self.original = orders
        self.sections = orders
        self.save = save
        super.init(style: .plain)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = String(localized: "Arrange threads")
        tableView.backgroundColor = .appBackground
        tableView.separatorStyle = .none
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "thread")
        setEditing(true, animated: false)
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak self] _ in
            self?.dismiss(animated: true)
        })
        navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .save, primaryAction: UIAction { [weak self] _ in
            self?.commit()
        })
        navigationItem.rightBarButtonItem?.isEnabled = false
    }

    private func commit() {
        navigationItem.leftBarButtonItem?.isEnabled = false
        navigationItem.rightBarButtonItem?.isEnabled = false
        tableView.isUserInteractionEnabled = false
        Task { [self] in
            do {
                try await save(sections)
                dismiss(animated: true)
            } catch {
                let alert = UIAlertController(title: String(localized: "Could not save thread order"),
                                              message: error.localizedDescription, preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default) { [weak self] _ in
                    self?.navigationController?.presentingViewController?.dismiss(animated: true)
                })
                present(alert, animated: true)
            }
        }
    }

    override func numberOfSections(in tableView: UITableView) -> Int { sections.count }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        sections[section].pinned ? String(localized: "Pinned") : String(localized: "Threads")
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        sections[section].ids.count
    }

    override func tableView(_ tableView: UITableView, cellForRowAt path: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "thread", for: path)
        let label = labels[sections[path.section].ids[path.row]]
        var content = UIListContentConfiguration.subtitleCell()
        content.text = label?.title
        content.textProperties.numberOfLines = 2
        content.secondaryText = label?.detail
        content.secondaryTextProperties.color = .secondaryLabel
        content.secondaryTextProperties.numberOfLines = 1
        cell.contentConfiguration = content
        cell.backgroundColor = .appBackground
        cell.showsReorderControl = true
        return cell
    }

    override func tableView(_ tableView: UITableView, editingStyleForRowAt indexPath: IndexPath) -> UITableViewCell.EditingStyle { .none }
    override func tableView(_ tableView: UITableView, canEditRowAt indexPath: IndexPath) -> Bool { true }
    override func tableView(_ tableView: UITableView, canMoveRowAt indexPath: IndexPath) -> Bool { true }
    override func tableView(_ tableView: UITableView, shouldIndentWhileEditingRowAt indexPath: IndexPath) -> Bool { false }

    override func tableView(_ tableView: UITableView, targetIndexPathForMoveFromRowAt source: IndexPath,
                            toProposedIndexPath target: IndexPath) -> IndexPath {
        guard source.section != target.section else { return target }
        return IndexPath(row: source.section < target.section ? sections[source.section].ids.count - 1 : 0,
                         section: source.section)
    }

    override func tableView(_ tableView: UITableView, moveRowAt source: IndexPath, to target: IndexPath) {
        guard source.section == target.section else { return }
        sections[source.section].move(from: source.row, to: target.row)
        let changed = zip(sections, original).contains { $0.ids != $1.ids }
        navigationItem.rightBarButtonItem?.isEnabled = changed
        navigationController?.isModalInPresentation = changed
    }
}
