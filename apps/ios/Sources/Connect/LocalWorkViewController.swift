import UIKit

/// Saving a copy must never resume a queued send or reopen a checkout on the host.
final class LocalWorkViewController: SettingsList {
    private let machine: SavedEnvironment?
    private let session: ConnectSession?
    private weak var sessions: WorkspaceSessions?

    init(machine: SavedEnvironment?, session: ConnectSession?, sessions: WorkspaceSessions?) {
        self.sessions = sessions
        self.machine = machine
        self.session = session
        super.init(style: .insetGrouped)
        title = String(localized: "Review local work")
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        reloadWork()
    }

    private func reloadWork() {
        sections = [Section(nil, [Row(String(localized: "Loading…"))])]
        performAction { [weak self] in
            guard let self else { return }
            do { try await loadWork() }
            catch { sections = []; throw error }
        }
    }

    // A different Clerk session can exist while a switch is still awaiting confirmation.
    private func machines() async throws -> [SavedEnvironment] {
        let auth = EnvironmentAuth.shared
        if let machine {
            let routes = try await auth.routes(for: machine.id)
            guard routes.contains(machine) else { throw EnvironmentAuthError.notPaired }
            if routes.contains(where: { !$0.isCloud }) { return [machine] }
        }
        guard let session else { throw ConnectError.signedOut }
        let affected = try await auth.connectOnlyMachines(for: session)
        guard ConnectClient.shared.session == session else { throw ConnectError.signedOut }
        if let machine {
            guard affected.contains(machine) else { throw EnvironmentAuthError.notPaired }
            return [machine]
        }
        return affected
    }

    private func loadWork() async throws {
        let targets = try await machines()
        // A removed machine can be the only export target and still share its name with a saved one.
        let peers = (try? await EnvironmentAuth.shared.saved()) ?? targets
        var groups: [Section] = []
        for target in targets {
            let owner = MachineInbox.name(target, among: peers)
            var rows = messageRows(on: target, owner: owner)
            for review in ReviewDrafts.saved(environmentID: target.id) {
                let notes = review.comments.map { [$0.location, $0.code, $0.body].joined(separator: "\n") }
                let text = ([review.summary] + notes).filter { !$0.isEmpty }.joined(separator: "\n\n")
                rows.append(textRow(text, label: String(localized: "Review"), on: target, owner: owner))
            }
            for (cwd, path, key) in await FileEdits.shared.recoveryKeys(environment: target.id) {
                rows.append(exportRow(path, detail: cwd, on: target) {
                    guard let draft = try await FileEdits.shared.read(key) else { throw CocoaError(.fileReadNoSuchFile) }
                    return draft.exportFiles(path: path)
                })
            }
            if !rows.isEmpty { groups.append(Section(owner, rows)) }
        }
        guard try await machines() == targets else { throw WorkspaceError.unavailable }
        let hint: String
        if groups.isEmpty {
            hint = String(localized: "No local drafts or recovery copies found.")
        } else if machine == nil {
            hint = String(localized: "Save a copy to Files before you sign out. Signing out deletes the items below, including queued messages.")
        } else {
            hint = String(localized: "Select an item to save a copy to Files. Messages waiting to send stay in the queue.")
        }
        sections = [Section(nil, [Row(hint)])] + groups
    }

    func messageRows(on target: SavedEnvironment, owner: String) -> [Row] {
        func warning(_ destination: String?) -> Row {
            let detail = [destination, String(localized: "Retry")].compactMap { $0 }.joined(separator: " · ")
            return Row(String(localized: "Couldn’t load the draft."), detail: detail, symbol: "exclamationmark.triangle") {
                [weak self] in self?.reloadWork()
            }
        }
        let prefix = target.id + "/"
        guard let keys = try? ComposerDrafts.keys(startingWith: prefix) else {
            return [warning(String(localized: "Drafts"))]
        }
        var rows: [Row] = []
        var seen = Set<UUID>()
        let drafts = keys.sorted().compactMap { key -> (String, ComposerDraft?)? in
            let draft = ComposerDrafts.readIfValid(key)
            return draft?.hasUnsentWork == false ? nil : (key, draft)
        }
        var destinations: [String: String] = [:]
        if let workspace = sessions?.machine(target.id), workspace.preferredEnvironment == target, workspace.sidebar.canDraft {
            let sidebar = workspace.sidebar
            let previews = drafts.compactMap { key, _ -> SidebarDraft? in
                guard let destination = SidebarDraft.Target(path: key.dropFirst(prefix.count)) else { return nil }
                return SidebarDraft(id: key, target: destination)
            }
            for (preview, route) in SidebarDraft.routes(previews, shell: sidebar.displayedShell, tags: sidebar.tagVisibility) {
                if case .local = route { continue }
                destinations[preview.id] = route.destination(scratchRoot: sidebar.scratchWorkspaceRoot)
            }
        }
        for (key, draft) in drafts {
            guard let draft else {
                rows.append(warning(destinations[key] ?? owner))
                continue
            }
            func append(_ message: DraftMessage, _ label: String) {
                let detail = [label, destinations[key]].compactMap { $0 }.joined(separator: " · ")
                let context = (message.references ?? []).flatMap { ref in
                    ["text", "diff", "source"].compactMap { ref.record[$0].string }
                }
                let text = ([message.text] + context).filter { !$0.isEmpty }.joined(separator: "\n\n")
                if !text.isEmpty {
                    let preview = message.references?.compactMap(\.reviewNotePreview).first ?? message.text
                    rows.append(textRow(text, label: label, preview: preview, detail: detail, on: target, owner: owner))
                }
                for file in message.attachments where seen.insert(file.id).inserted {
                    rows.append(exportRow(file.name, detail: detail, on: target) {
                        let data = try await Self.attachment(file)
                        return [(file.name, data)]
                    })
                }
            }
            for item in draft.queue { append(item.attempt.message, String(localized: "Queued")) }
            if let pending = draft.pendingSend {
                append(pending.message, String(localized: "Delivery unconfirmed"))
            }
            if draft.hasContent, draft.pendingSend?.message != draft.message {
                append(draft.message, String(localized: "Draft"))
            }
            for saved in draft.savedMessages ?? [] { append(saved.message, String(localized: "Draft")) }
        }
        return rows
    }

    @concurrent private static func attachment(_ file: ComposerAttachment) async throws -> Data {
        let data = try Data(contentsOf: file.fileURL, options: .mappedIfSafe)
        guard data.count == file.sizeBytes else { throw ComposerProblem("Could not read \(file.name).") }
        return data
    }

    private func textRow(_ text: String, label: String, preview: String? = nil, detail: String? = nil,
                         on target: SavedEnvironment, owner: String) -> Row {
        let title = (preview ?? text).prefix(120).split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return exportRow(title.isEmpty ? label : title, detail: detail ?? label, on: target) {
            let file = FileBackup(title: label, label: nil, bytes: Data(text.utf8))
            let name = LocalAsset.filename(owner, mime: nil) + " - " + label + ".txt"
            return [(file.filename(for: name), file.bytes)]
        }
    }

    private func exportRow(_ title: String, detail: String, on target: SavedEnvironment,
                           files: @escaping () async throws -> [(String, Data)]) -> Row {
        Row(title, detail: detail, symbol: "square.and.arrow.down") { [weak self] in
            self?.performAction { [weak self] in
                guard let self else { return }
                let copies = try await files()
                guard try await machines().contains(target) else { throw WorkspaceError.unavailable }
                try await OutputActions(self).save(copies) { [weak self] message in
                    guard let self else { return }
                    let alert = self.paneAlert(title: message)
                    alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
                    self.present(alert, animated: true)
                }
            }
        }
    }
}
