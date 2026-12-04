import UIKit

struct WorkspaceToolbar {
    static let choices: [WorkspaceAction] = [.pulls, .issues, .workflows, .usage, .machines, .schedules, .openLink]
        + (SharedItemsController.available ? [.sharedItems] : []) + [.nextMachine]
    static let limit = 4
    private static let key = "workspaceToolbar"
    var visible: [WorkspaceAction]
    var remaining: [WorkspaceAction] { Self.choices.filter { !visible.contains($0) } }

    init(saved: [String]? = UserDefaults.standard.stringArray(forKey: Self.key)) {
        visible = []
        guard let saved else {
            visible = Array(Self.choices.prefix(Self.limit))
            return
        }
        for name in saved {
            guard let action = WorkspaceAction(rawValue: name), Self.choices.contains(action), !visible.contains(action) else { continue }
            visible.append(action)
            if visible.count == Self.limit { break }
        }
    }

    func save() { UserDefaults.standard.set(visible.map(\.rawValue), forKey: Self.key) }
}

final class WorkspaceToolbarController: UITableViewController {
    var onChange: (() -> Void)?
    private var toolbar = WorkspaceToolbar()

    override func viewDidLoad() {
        super.viewDidLoad()
        title = String(localized: "Customize toolbar")
        tableView.backgroundColor = .black
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "action")
        setEditing(true, animated: false)
        navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .done, primaryAction: UIAction { [weak self] _ in
            self?.dismiss(animated: true)
        })
        navigationItem.leftBarButtonItem = UIBarButtonItem(title: String(localized: "Reset"), primaryAction: UIAction { [weak self] _ in
            self?.toolbar = WorkspaceToolbar(saved: nil)
            self?.changed()
            self?.tableView.reloadData()
        })
    }

    private func changed() {
        toolbar.save()
        onChange?()
    }

    override func numberOfSections(in tableView: UITableView) -> Int { 2 }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        section == 0 ? toolbar.visible.count : toolbar.remaining.count
    }

    override func tableView(_ tableView: UITableView, titleForFooterInSection section: Int) -> String? {
        section == 0 ? String(localized: "Choose up to four shortcuts. Drag to reorder.") : nil
    }

    override func tableView(_ tableView: UITableView, cellForRowAt path: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "action", for: path)
        let label = (path.section == 0 ? toolbar.visible : toolbar.remaining)[path.row].label
        var content = UIListContentConfiguration.cell()
        content.text = label.title
        content.image = UIImage(systemName: label.symbol)
        content.imageProperties.tintColor = .label
        cell.contentConfiguration = content
        cell.showsReorderControl = path.section == 0
        cell.isUserInteractionEnabled = path.section == 0 || toolbar.visible.count < WorkspaceToolbar.limit
        cell.contentView.alpha = cell.isUserInteractionEnabled ? 1 : 0.45
        return cell
    }

    override func tableView(_ tableView: UITableView, editingStyleForRowAt path: IndexPath) -> UITableViewCell.EditingStyle {
        if path.section == 0 { return .delete }
        return toolbar.visible.count < WorkspaceToolbar.limit ? .insert : .none
    }

    override func tableView(_ tableView: UITableView, titleForDeleteConfirmationButtonForRowAt indexPath: IndexPath) -> String? {
        String(localized: "Remove")
    }

    override func tableView(_ tableView: UITableView, commit style: UITableViewCell.EditingStyle, forRowAt path: IndexPath) {
        switch style {
        case .delete: toolbar.visible.remove(at: path.row)
        case .insert:
            guard toolbar.visible.count < WorkspaceToolbar.limit else { return }
            toolbar.visible.append(toolbar.remaining[path.row])
        default: return
        }
        changed()
        tableView.reloadSections(IndexSet(0...1), with: .automatic)
    }

    override func tableView(_ tableView: UITableView, canMoveRowAt path: IndexPath) -> Bool { path.section == 0 }

    override func tableView(_ tableView: UITableView, targetIndexPathForMoveFromRowAt source: IndexPath,
                            toProposedIndexPath target: IndexPath) -> IndexPath {
        target.section == 0 ? target : IndexPath(row: toolbar.visible.count - 1, section: 0)
    }

    override func tableView(_ tableView: UITableView, moveRowAt source: IndexPath, to target: IndexPath) {
        let action = toolbar.visible.remove(at: source.row)
        toolbar.visible.insert(action, at: target.row)
        changed()
    }
}
