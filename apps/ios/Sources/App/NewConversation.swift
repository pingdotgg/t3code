import UIKit

private struct ScratchUnavailable: LocalizedError {
    var errorDescription: String? { String(localized: "Couldn’t open No project on this machine.") }
}

extension Project {
    func allowsDraft(offline: Bool, scratchRoot: String?) -> Bool {
        raw["archivedAt"] == .null && (!offline || !isScratch(root: scratchRoot))
    }

    func isScratch(root: String?) -> Bool {
        if raw["isScratch"] == true { return true }
        guard let root, !root.isEmpty, !workspaceRoot.isEmpty else { return false }
        // The server can use Windows paths even when the client runs on iOS.
        if root == workspaceRoot { return true }
        let windows = root.hasPrefix("\\\\") || root.dropFirst().first == ":"
        func normalized(_ path: String) -> String {
            var value = windows ? path.lowercased().replacingOccurrences(of: "\\", with: "/") : path
            while value.last == "/", value != "/" { value.removeLast() }
            return value
        }
        return normalized(root) == normalized(workspaceRoot)
    }

    static func ensureScratchID(call: (String, JSON) async throws -> JSON) async throws -> String {
        let scratch = try await call("projects.ensureScratch", [:])
        guard let id = scratch["projectId"].string, !id.isEmpty else { throw ScratchUnavailable() }
        return id
    }

    // ensureScratch can finish before its project reaches the shell subscription.
    static func scratch(_ id: String, in updates: AsyncThrowingStream<ShellSnapshot, Error>) async throws -> Project {
        return try await withThrowingTaskGroup(of: Project.self) { group in
            group.addTask {
                for try await shell in updates where !shell.isCached {
                    if let project = shell.projects.first(where: { $0.id == id }) {
                        guard project.raw["archivedAt"] == .null else { throw ScratchUnavailable() }
                        return project
                    }
                }
                throw ScratchUnavailable()
            }
            group.addTask {
                try await Task.sleep(for: .seconds(10))
                throw ScratchUnavailable()
            }
            defer { group.cancelAll() }
            guard let project = try await group.next() else { throw ScratchUnavailable() }
            return project
        }
    }
}

extension ThreadSummary {
    var checkout: JSON {
        guard let worktreePath, !worktreePath.isEmpty else {
            guard let branch, !branch.isEmpty else { return ["type": "root"] }
            return ["type": "root", "expectedBranch": .string(branch)]
        }
        var checkout: JSON = ["type": "existing_worktree", "worktreePath": .string(worktreePath)]
        if let branch, !branch.isEmpty { checkout["branch"] = .string(branch) }
        return checkout
    }
}

private extension ComposerDraft {
    var untouched: Bool { self == Self(workspace: initialWorkspace, initialWorkspace: initialWorkspace) }
}

struct SidebarDraft: Equatable, Sendable {
    enum Target: Equatable, Sendable {
        case project(String, key: String?)
        case reply(String)

        init?(path: Substring) {
            if path.hasPrefix("new/") {
                self = .project(String(path.dropFirst("new/".count)), key: nil)
            } else if path.hasPrefix("checkout/") {
                let parts = path.split(separator: "/", maxSplits: 2, omittingEmptySubsequences: false)
                guard parts.count == 3, let slot = Int(parts[1]), slot >= 0 else { return nil }
                self = .project(String(parts[2]), key: String(path))
            } else if path.hasPrefix("thread/"), !path.hasSuffix("/edit") {
                self = .reply(String(path.dropFirst("thread/".count)))
            } else { return nil }
        }
    }

    let id: String
    let target: Target
    var title = String(localized: "Draft")
    var checkout: String?
    var queued = false

    func label(destination: String?, wrapTitle: Bool = true) -> SidebarList.Label {
        let draft = queued ? String(localized: "Queued") : String(localized: "Draft")
        let detail = [title == draft ? nil : draft, destination, checkout].compactMap { $0 }.joined(separator: " · ")
        return .init(title: title, metadata: detail, date: nil, state: .draft, unread: false, wrapTitle: wrapTitle)
    }

    enum Route {
        case project(Project, key: String?)
        case reply(ThreadSummary)
        case local

        func destination(scratchRoot: String?) -> String {
            switch self {
            case .project(let project, _):
                project.isScratch(root: scratchRoot) ? String(localized: "No project") : project.title
            case .reply(let thread):
                thread.title.isEmpty ? String(localized: "Untitled thread") : thread.title
            case .local:
                String(localized: "Saved on this device")
            }
        }
    }

    // A missing destination can only open a local copy. Never infer identity from a folder path.
    static func routes(_ drafts: [Self], shell: ShellSnapshot, tags: SidebarTags, rows: [ThreadSummary]? = nil,
                       hidden: Set<String>? = nil) -> [(draft: Self, route: Route)] {
        guard !drafts.isEmpty else { return [] }
        let projects = Dictionary(shell.projects.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let replies = Set(drafts.compactMap { draft -> String? in
            guard case .reply(let id) = draft.target else { return nil }
            return id
        })
        let rows = rows ?? shell.threads
        let hidden = hidden ?? (replies.isEmpty ? [] : tags.hiddenIDs(in: rows, isCached: shell.isCached))
        var threads: [String: ThreadSummary] = [:]
        if !replies.isEmpty {
            for row in rows where replies.contains(row.id) && threads[row.id] == nil { threads[row.id] = row }
        }
        return drafts.compactMap { draft in
            switch draft.target {
            case .project(let id, let key):
                guard let project = projects[id], project.raw["archivedAt"] == .null else { return (draft, .local) }
                return (draft, .project(project, key: key))
            case .reply(let id):
                guard tags.hidden != nil, !hidden.contains(id) else { return nil }
                guard let thread = threads[id] else { return tags.isFiltering ? nil : (draft, .local) }
                guard thread.archivedAt == nil, !thread.isNestedThread || thread.needsAttention else { return nil }
                let handoff = thread.raw["handoff"]["state"].string
                guard projects[thread.projectId]?.raw["archivedAt"] == .null, !thread.isProviderAgent,
                      handoff != "departing", handoff != "departed" else {
                    return (draft, .local)
                }
                return (draft, .reply(thread))
            }
        }
    }
}

extension ComposerReference {
    var isMachineMention: Bool { record["kind"] == "thread" || record["kind"] == "environment" }
}

@MainActor struct SavedDraft {
    let preview: SidebarDraft
    private let draft: ComposerDraft
    var worktreePath: String? { draft.workspace?["worktreePath"].string }

    var pending: Bool { draft.pendingSend != nil }
    var queuedCount: Int { draft.queue.count }
    private var canRecover: Bool { !pending && !draft.waitingToSend }
    var canCopy: Bool { canRecover && draft.hasUnsentWork }

    var messages: [DraftMessage] {
        var messages = draft.queue.map { $0.attempt.message }
        if messages.isEmpty, let sent = draft.pendingSend?.message, sent != draft.message { messages.append(sent) }
        if draft.hasContent { messages.append(draft.message) }
        if let saved = draft.savedMessages { messages += saved.map(\.message) }
        return messages
    }

    // Links, reviews and shares target new/<project>. Only use a numbered slot for
    // a specific checkout or when the ordinary draft is already in use.
    static func start(environmentID: String, projectID: String, checkout: JSON? = nil, open: Set<String>) throws -> String? {
        func candidate(_ id: String) throws -> ComposerDraft? {
            guard !open.contains(id) else { return nil }
            // Skip one damaged row. A database failure must stop the entire search.
            do { return try ComposerDrafts.read(id) }
            catch is DecodingError { return nil }
        }
        let ordinary = environmentID + "/new/" + projectID
        if checkout == nil, try candidate(ordinary) == ComposerDraft() {
            return nil
        }
        var slot = 0
        while true {
            let key = "checkout/\(slot)/\(projectID)"
            let id = environmentID + "/" + key
            if try candidate(id)?.untouched == true {
                ComposerDrafts.save(ComposerDraft(workspace: checkout, initialWorkspace: checkout), for: id)
                return key
            }
            slot += 1
        }
    }

    static func read(_ id: String, environmentID: String, value: ComposerDraft? = nil, file: String? = nil) -> Self? {
        let prefix = environmentID + "/"
        guard id.hasPrefix(prefix), let draft = value ?? ComposerDrafts.readIfValid(id),
              file != nil || !draft.untouched else { return nil }
        guard let target = SidebarDraft.Target(path: id.dropFirst(prefix.count)) else { return nil }
        // A model preference can survive Send. Queued edits have their own /edit slot.
        if case .reply = target, draft.edit != nil || !draft.hasUnsentWork { return nil }
        let fallbackMessage = draft.pendingSend?.message ?? draft.savedMessages?.first?.message ?? draft.message
        let message = draft.queue.first?.attempt.message ?? (draft.hasContent ? draft.message : fallbackMessage)
        let text = message.text.prefix(120).trimmingCharacters(in: .whitespacesAndNewlines)
        let checkout = draft.workspace.map(NewWorkspacePicker.title(for:))
        let fallback = message.attachments.first?.name ?? file ?? draft.choice?.model ?? checkout ?? String(localized: "Draft")
        let title = text.isEmpty ? fallback : text
        return Self(preview: SidebarDraft(id: id, target: target, title: title,
                                          checkout: checkout == title ? nil : checkout, queued: draft.waitingToSend), draft: draft)
    }

    func canDiscard(open: Set<String>) -> Bool {
        canRecover && !open.contains(preview.id)
    }

    func pauseDelivery(on workspace: WorkspaceController) -> Self? {
        // The delivery task must claim the same first message. Once claimed, only a receipt can release it.
        guard let first = draft.queue.first, first.belongs(to: preview, on: workspace.environment.id),
              workspace.draftRoute(preview.id) != nil, let current = ComposerDrafts.readIfValid(preview.id) else { return nil }
        // Reconnection can already have paused this queue while the sheet was open.
        if current.queue.first?.paused == true, current.queue.first?.attempt == first.attempt, current.pendingSend == nil {
            return Self.read(preview.id, environmentID: workspace.environment.id, value: current)
        }
        guard current == draft, ComposerViewController.transition(first, to: .review(nil)) else { return nil }
        workspace.offlineSends.removeValue(forKey: preview.id)?.cancel()
        return Self.read(preview.id, environmentID: workspace.environment.id)
    }

    func copy(messageAt index: Int, from source: WorkspaceController, to target: WorkspaceController,
              project: Project, mentionsAsText: Bool = false) async throws -> String {
        func stillAvailable() -> Bool {
            if let sessions = source.sessions {
                guard sessions.machine(source.environment.id) === source, sessions.machine(target.environment.id) === target else { return false }
            } else if source !== target { return false }
            guard !Task.isCancelled, !source.requiresSignIn, !target.requiresSignIn,
                  source.draftRoute(preview.id) != nil, ComposerDrafts.readIfValid(preview.id) == draft,
                  let current = target.draftProject(project.id) else { return false }
            return current.workspaceRoot.utf8.elementsEqual(project.workspaceRoot.utf8)
                && !current.isScratch(root: target.sidebar.scratchWorkspaceRoot)
        }
        let choices = messages
        guard canCopy, choices.indices.contains(index), stillAvailable() else {
            throw ComposerProblem("This item is no longer available.")
        }
        var message = choices[index]
        var end = message.text.startIndex
        let references = try (message.references ?? []).compactMap { ref -> ComposerReference? in
            guard let range = Range(ref.range, in: message.text), range.lowerBound >= end,
                  let label = ComposerReference.label(ref.record), message.text[range] == label,
                  ref.record["kind"] != "assistant-citation" || ref.citation != nil,
                  source === target || !ref.isMachineMention || mentionsAsText else {
                throw ComposerProblem("This message contains references that can’t be restored here. Your draft is unchanged.")
            }
            end = range.upperBound
            if source !== target && ref.isMachineMention { return nil }
            // Keep embedded excerpts, but never relocate a review in a different checkout.
            var snapshot = ref
            snapshot.reviewCheckout = nil
            snapshot.reviewContext = nil
            return snapshot
        }
        message.references = references.isEmpty ? nil : references
        let copy = try await message.independentDraft()
        guard stillAvailable() else {
            copy.attachments.forEach { $0.remove() }
            throw ComposerProblem("This item is no longer available.")
        }
        let environment = target.environment.id
        do {
            let key = try Self.start(environmentID: environment, projectID: project.id, open: target.reservedDraftIDs)
            let id = environment + "/" + (key ?? "new/" + project.id)
            guard ComposerDrafts.commit([id: copy]) else { throw ComposerProblem("Couldn’t save") }
            return id
        } catch {
            copy.attachments.forEach { $0.remove() }
            throw error
        }
    }

    func discard(open: Set<String>) -> Bool {
        let id = preview.id
        guard canDiscard(open: open), ComposerDrafts.readIfValid(id) == draft,
              let unused = ComposerDrafts.unusedFiles(draft.localFiles, excluding: id) else { return false }
        guard ComposerDrafts.commit([id: .init()]) else { return false }
        unused.forEach { $0.remove() }
        return true
    }
}

extension WorkspaceController {
    func newScratchThread() {
        guard sidebar.canWrite, catalog?.scratchWorkspaceRoot != nil else {
            reportFailure(ScratchUnavailable())
            return
        }
        cancelOpening()
        skipRestoration()
        opening = Task { [weak self, rpc, data] in
            do {
                let id = try await Project.ensureScratchID { try await rpc.call($0, $1) }
                try Task.checkCancellation()
                let project = try await Project.scratch(id, in: data.shell())
                guard !Task.isCancelled, let self else { return }
                opening = nil
                guard viewIfLoaded?.window != nil, presentedViewController == nil else { return }
                guard canOperate else { throw ScratchUnavailable() }
                openFreshDraft(project, checkout: nil)
            } catch {
                guard !Task.isCancelled else { return }
                self?.opening = nil
                self?.reportFailure(error)
            }
        }
    }

    func canStartOnSameCheckout(_ thread: ThreadSummary) -> Bool {
        guard sidebar.canWrite, let project = project(thread.projectId) else { return false }
        return project.raw["archivedAt"] == .null && !project.isScratch(root: catalog?.scratchWorkspaceRoot)
    }

    func newThreadOnSameCheckout(as source: ThreadSummary) {
        let thread = snapshot.threads.first { $0.id == source.id } ?? source
        guard canStartOnSameCheckout(thread), let project = project(thread.projectId) else { return }
        startFreshDraft(project, checkout: thread.checkout)
    }

    var openDraftIDs: Set<String> {
        ComposerViewController.openDraftIDs.union(openChats.map(\.draftID))
    }

    // An inactive editor can own an otherwise empty slot. A fresh chat must not reuse it.
    fileprivate var reservedDraftIDs: Set<String> {
        openDraftIDs.union(recentFiles.keys).union(retainedTools.compactMap {
            guard case .draft(let id) = $0.context?.target else { return nil }
            return id
        })
    }

    func draftProject(_ id: String) -> Project? {
        guard sidebar.canDraft, let project = project(id),
              project.allowsDraft(offline: !sidebar.canWrite, scratchRoot: sidebar.scratchWorkspaceRoot) else { return nil }
        return project
    }

    func startFreshDraft(_ selected: Project, checkout: JSON? = nil) {
        guard checkout == nil || canOperate, let project = draftProject(selected.id) else { return }
        openFreshDraft(project, checkout: checkout)
    }

    private func openFreshDraft(_ project: Project, checkout: JSON?) {
        cancelOpening()
        do {
            let key = try SavedDraft.start(environmentID: environment.id, projectID: project.id,
                                           checkout: checkout, open: reservedDraftIDs)
            let next = ChatController(workspace: self, project: project, thread: nil)
            next.newDraftKey = key
            showChat(next, linked: false)
        } catch { reportFailure(error) }
    }

    func draftRoute(_ id: String) -> SidebarDraft.Route? {
        guard sidebar.canDraft,
              let preview = sidebar.drafts.first(where: { $0.id == id }) ?? recentDraft(id)?.preview else { return nil }
        return SidebarDraft.routes([preview], shell: sidebar.displayedShell, tags: sidebar.tagVisibility).first?.route
    }

    func openDraft(_ id: String, onFailure: ((Error) -> Void)? = nil) {
        let fail = onFailure ?? { self.reportFailure($0) }
        let unavailable = ComposerProblem("This item is no longer available.")
        guard let route = draftRoute(id) else { return fail(unavailable) }
        switch route {
        case .project(let selected, let key):
            let existing = openChats.first { $0.draftID == id && $0.threadID == nil }
            guard let project = project(selected.id), project.raw["archivedAt"] == .null,
                  existing != nil || SavedDraft.read(id, environmentID: environment.id) != nil || recentDraft(id) != nil
            else { return fail(unavailable) }
            cancelOpening()
            let page = existing ?? ChatController(workspace: self, project: project, thread: nil)
            page.newDraftKey = key
            showChat(page, linked: false)
        case .reply(let thread):
            open(thread)
        case .local:
            guard let saved = SavedDraft.read(id, environmentID: environment.id) else { return fail(unavailable) }
            showRecovery(saved)
        }
    }

    private func showRecovery(_ saved: SavedDraft) {
        cancelOpening()
        skipRestoration()
        let nav = UINavigationController(rootViewController: LocalDraftViewController(saved, workspace: self))
        placeSheet(nav)
        present(nav, animated: true)
    }

    func copyDraftToProject(_ id: String) {
        ComposerDrafts.persist()
        guard let saved = SavedDraft.read(id, environmentID: environment.id), !saved.messages.isEmpty else {
            reportFailure(ComposerProblem("Add a message or attachment before copying."))
            return
        }
        if saved.pending || saved.queuedCount > 0 || saved.messages.count > 1 { showRecovery(saved); return }
        let nav = UINavigationController(rootViewController: copyDestination(for: saved))
        placeSheet(nav, leading: hasInspector)
        present(nav, animated: true)
    }

    fileprivate func copyDestination(for saved: SavedDraft, messageAt index: Int = 0) -> MachineCompose {
        let machines = [self] + (sessions?.machines.filter { $0.environment.id != environment.id } ?? [])
        return MachineCompose(machines: machines, copying: (self, saved, index)) { [weak self] id, action in
            guard let self else { return }
            if environment.id == id { action(self) }
            else { sessions?.select(id, then: action) }
        }
    }
}

extension SavedDraft {
    static func discardSwipe(_ id: String, on workspace: WorkspaceController, from presenter: UIViewController) -> UISwipeActionsConfiguration? {
        guard let draft = read(id, environmentID: workspace.environment.id),
              draft.queuedCount == 0, draft.canDiscard(open: workspace.openDraftIDs) else { return nil }
        let discard = UIContextualAction(style: .normal, title: String(localized: "Discard")) { [weak presenter, weak workspace] _, _, done in
            done(true)
            guard let presenter, let workspace else { return }
            draft.confirmDiscard(from: presenter, workspace: workspace)
        }
        discard.image = UIImage(systemName: "trash")
        discard.backgroundColor = .systemRed
        let actions = UISwipeActionsConfiguration(actions: [discard])
        actions.performsFirstActionWithFullSwipe = false
        return actions
    }

    func confirmDiscard(from presenter: UIViewController, workspace: WorkspaceController,
                        completion: @escaping () -> Void = {}) {
        let machine = MachineInbox.name(workspace.environment, among: workspace.sessions?.machines.map(\.environment) ?? [])
        let title = messages.count > 1 ? String(localized: "Discard all messages in this draft?") : String(localized: "Discard draft?")
        let alert = presenter.frontController.paneConfirmation(title: title, message: machine + "\n" + preview.title)
        alert.addAction(UIAlertAction(title: String(localized: "Discard"), style: .destructive) { [weak presenter, weak workspace] _ in
            guard let workspace, workspace.draftRoute(preview.id) != nil, discard(open: workspace.openDraftIDs) else {
                presenter?.reportFailure(ComposerProblem("Couldn’t discard this draft."))
                return
            }
            workspace.forgetDraft(preview.id)
            completion()
        })
        presenter.frontController.present(alert, animated: true)
    }
}

private final class LocalDraftViewController: UITableViewController {
    private enum Item {
        case pause
        case copy
        case text(String)
        case file(ComposerAttachment)
    }

    private let saved: SavedDraft
    private weak var workspace: WorkspaceController?
    private let sections: [[Item]]
    private let machine: String

    init(_ saved: SavedDraft, workspace: WorkspaceController) {
        self.saved = saved
        self.workspace = workspace
        sections = saved.messages.enumerated().map { index, message in
            var items = message.attachments.map(Item.file)
            if !message.text.isEmpty { items.insert(.text(message.text), at: 0) }
            if index == 0 && saved.preview.queued { items.insert(.pause, at: 0) }
            if saved.canCopy { items.insert(.copy, at: 0) }
            return items
        }
        machine = MachineInbox.name(workspace.environment, among: workspace.sessions?.machines.map(\.environment) ?? [])
        super.init(style: .insetGrouped)
        navigationItem.setTitle(String(localized: "Saved on this device"), machine: machine)
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .close, primaryAction: UIAction { [weak self] _ in
            self?.dismiss(animated: true)
        })
        if saved.canDiscard(open: workspace.openDraftIDs) {
            navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .trash, primaryAction: UIAction { [weak self, weak workspace] _ in
                guard let self, let workspace else { return }
                saved.confirmDiscard(from: self, workspace: workspace) { [weak self] in self?.dismiss(animated: true) }
            })
        }
    }

    required init?(coder: NSCoder) { fatalError() }

    override func numberOfSections(in tableView: UITableView) -> Int { sections.count }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        guard section == 0 else {
            return section < saved.queuedCount ? String(localized: "Queued message") : String(localized: "Draft")
        }
        let note = if case .local = workspace?.draftRoute(saved.preview.id) {
            String(localized: "The original destination is unavailable. Copy the message or open an attachment to save it.")
        } else { saved.preview.title }
        if saved.pending {
            return note + "\n\n" + String(localized: "Send was not confirmed. Check the original thread before sending again.")
        }
        if saved.queuedCount > 0 && saved.canCopy {
            return note + "\n\n" + String(localized: "Not sent. Review the draft.")
        }
        return note
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        sections[section].count
    }

    override func tableView(_ tableView: UITableView, cellForRowAt path: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "item") ?? UITableViewCell(style: .default, reuseIdentifier: "item")
        var content = UIListContentConfiguration.subtitleCell()
        cell.accessoryType = .disclosureIndicator
        switch sections[path.section][path.row] {
        case .pause:
            content.text = String(localized: "Cancel send")
            if saved.queuedCount > 1 { content.secondaryText = String(localized: "\(saved.queuedCount) messages queued") }
            content.textProperties.color = .systemBlue
            content.image = UIImage(systemName: "pause.circle")
            cell.accessoryType = .none
        case .copy:
            content.text = String(localized: "Copy to Project…")
            content.textProperties.color = .systemBlue
            content.image = UIImage(systemName: "doc.on.doc")
        case .file(let file):
            content.text = file.name
            content.image = UIImage(systemName: "paperclip")
        case .text(let text):
            content.text = String(text.prefix(500))
            content.textProperties.numberOfLines = 6
            content.secondaryText = String(localized: "Show full message")
            content.image = UIImage(systemName: "text.alignleft")
        }
        cell.contentConfiguration = content
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt path: IndexPath) {
        tableView.deselectRow(at: path, animated: true)
        guard let workspace, workspace.draftRoute(saved.preview.id) != nil else {
            reportFailure(ComposerProblem("This item is no longer available."))
            return
        }
        switch sections[path.section][path.row] {
        case .pause:
            guard let paused = saved.pauseDelivery(on: workspace) else {
                reportFailure(ComposerProblem("This item is no longer available."))
                return
            }
            navigationController?.setViewControllers([LocalDraftViewController(paused, workspace: workspace)], animated: false)
        case .copy:
            navigationController?.pushViewController(workspace.copyDestination(for: saved, messageAt: path.section), animated: true)
        case .file(let file):
            let viewer = AssetViewer(name: file.name, mime: file.mimeType) {
                try await Task.detached(priority: .userInitiated) { try LocalAsset.copy(file) }.value
            }
            viewer.open(from: self, machine: machine)
        case .text(let text):
            let reader = OutputReaderController()
            reader.display(text)
            reader.navigationItem.setTitle(String(localized: "Message"), machine: machine)
            reader.navigationItem.rightBarButtonItem = UIBarButtonItem(title: String(localized: "Copy message"),
                primaryAction: UIAction { _ in UIPasteboard.general.string = text })
            navigationController?.pushViewController(reader, animated: true)
        }
    }
}
