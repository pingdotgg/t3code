import UIKit

extension WorkspaceController {
    // Both lists can outlive a row, or even its connection, while a menu is open.
    func threadActions(_ thread: ThreadSummary, from presenter: UIViewController,
                       current: @escaping () -> ThreadSummary?) -> [UIMenuElement] {
        let combined = presenter !== sidebar
        func destination(_ title: String, _ symbol: String,
                         run: @escaping (WorkspaceController, ThreadSummary) -> Void) -> UIAction {
            UIAction(title: title, image: UIImage(systemName: symbol)) { [weak self, weak presenter] _ in
                guard let self, let presenter, current() != nil else { return }
                presenter.view.endEditing(true)
                let open = { [weak self] (machine: WorkspaceController) in
                    guard machine === self, let latest = current(), latest.projectId == thread.projectId else { return }
                    run(machine, latest)
                }
                if combined { sessions?.select(environment.id, then: open) }
                else { open(self) }
            }
        }

        var items: [UIMenuElement] = []
        if draftProject(thread.projectId) != nil {
            items.append(destination(String(localized: "New thread in project"), "square.and.pencil") { machine, row in
                if let project = machine.draftProject(row.projectId) { machine.startFreshDraft(project) }
            })
            if canStartOnSameCheckout(thread) {
                items.append(destination(String(localized: "New thread in same checkout"), "plus.square.on.square") { machine, row in
                    machine.newThreadOnSameCheckout(as: row)
                })
            }
        }
        if shellReady, environment.permissions.contains("orchestration:read") {
            let links = ReviewItem.linked(in: thread.raw, projectID: thread.projectId).map { item in
                let symbol = item.kind == .issue ? "circle.inset.filled" : "arrow.triangle.pull"
                return destination("\(item.key) · \(item.title)", symbol) { machine, row in
                    guard machine.shellReady, machine.project(row.projectId) != nil,
                          let link = ReviewItem.linked(in: row.raw, projectID: row.projectId).first(where: { $0.matches(item) })
                    else { return }
                    machine.showInspector(ReviewDetailViewController(rpc: machine.rpc, environment: machine.environment, item: link))
                }
            }
            if links.count == 1 { items += links }
            else if !links.isEmpty {
                items.append(UIMenu(title: String(localized: "Pull requests and issues"),
                                    image: UIImage(systemName: "arrow.triangle.pull"), children: links))
            }
        }
        items.append(UIAction(title: String(localized: "Copy title"), image: UIImage(systemName: "doc.on.doc")) { _ in
            UIPasteboard.general.string = thread.title
        })
        if let url = ThreadLinks.hosted(environmentID: environment.id, threadID: thread.id) {
            items.append(UIAction(title: String(localized: "Copy thread link"), image: UIImage(systemName: "link")) { _ in
                UIPasteboard.general.string = url.absoluteString
            })
        }
        if sidebar.canWrite {
            if canMoveWorkspace(thread) {
                let label = WorkspaceAction.moveWorkspace.label
                items.append(UIAction(title: label.title, image: UIImage(systemName: label.symbol)) { [weak self, weak presenter] _ in
                    guard let presenter else { return }
                    self?.chooseThreadProject(thread, from: presenter, current: current)
                })
            }
            if let promote = scratchProjectAction(thread, from: presenter, current: current) { items.append(promote) }
            items.append(UIAction(title: String(localized: "Rename"), image: UIImage(systemName: "pencil")) { [weak self, weak presenter] _ in
                guard let presenter, let current = current() else { return }
                self?.renameThread(current, from: presenter)
            })
            items.append(UIAction(title: String(localized: "Delete thread…"), image: UIImage(systemName: "trash"),
                                  attributes: .destructive) { [weak self, weak presenter] _ in
                guard let self, let presenter, let row = current(), row.id == thread.id, canOperate,
                      let socketID else { return }
                let title = row.title.isEmpty ? String(localized: "Untitled thread") : row.title
                let warning = String(localized: "This permanently deletes the thread, its side chats, scheduled tasks and terminal history.")
                let alert = UIAlertController(title: String(localized: "Delete “\(title)”?"),
                                              message: environment.name + "\n\n" + warning, preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
                alert.addAction(UIAlertAction(title: String(localized: "Delete"), style: .destructive) { [weak self, weak presenter] _ in
                    presenter?.performAction {
                        guard let self, self.canOperate, self.socketID == socketID, let latest = current(),
                              latest.id == row.id, latest.projectId == row.projectId, latest.title == row.title else {
                            throw WorkspaceError.unavailable
                        }
                        try await self.deleteThread(row.id)
                    }
                })
                presenter.present(alert, animated: true)
            })
        }
        return items
    }

    func renameThread(_ thread: ThreadSummary, from presenter: UIViewController) {
        guard sidebar.canWrite else { return }
        let alert = UIAlertController(title: String(localized: "Rename thread"), message: nil, preferredStyle: .alert)
        alert.addTextField { $0.text = thread.title; $0.clearButtonMode = .whileEditing }
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        let save = UIAlertAction(title: String(localized: "Save"), style: .default) { [weak self, weak alert, weak presenter] _ in
            guard let self, sidebar.canWrite, let presenter,
                  let title = alert?.textFields?.first?.text?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !title.isEmpty, title != thread.title else { return }
            presenter.performAction { [commands] in try await commands.rename(threadID: thread.id, title: title) }
        }
        alert.addAction(save)
        alert.preferredAction = save
        presenter.present(alert, animated: true)
    }
}
