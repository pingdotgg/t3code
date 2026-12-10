import UIKit

/// Saving a copy must never resume a queued send or reopen a checkout on the host.
final class LocalWorkViewController: SettingsList {
    private let machine: SavedEnvironment?
    private let session: ConnectSession?

    init(machine: SavedEnvironment? = nil, session: ConnectSession?) {
        self.machine = machine
        self.session = session
        super.init(style: .insetGrouped)
        title = String(localized: "Review local work")
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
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
        var groups: [Section] = []
        for target in targets {
            var rows = messageRows(on: target)
            for review in ReviewDrafts.saved(environmentID: target.id) {
                let notes = review.comments.map { [$0.location, $0.code, $0.body].joined(separator: "\n") }
                let text = ([review.summary] + notes).filter { !$0.isEmpty }.joined(separator: "\n\n")
                rows.append(textRow(text, label: String(localized: "Review"), on: target))
            }
            for (cwd, path, key) in await FileEdits.shared.recoveryKeys(environment: target.id) {
                rows.append(exportRow(path, detail: cwd, on: target) {
                    guard let draft = try await FileEdits.shared.read(key) else { throw CocoaError(.fileReadNoSuchFile) }
                    return draft.exportFiles(path: path)
                })
            }
            if !rows.isEmpty { groups.append(Section(MachineInbox.name(target, among: targets), rows)) }
        }
        guard try await machines() == targets else { throw WorkspaceError.unavailable }
        let hint = groups.isEmpty ? String(localized: "No local drafts or recovery copies found.")
            : String(localized: "Select an item to save a copy to Files. Messages waiting to send stay in the queue.")
        sections = [Section(nil, [Row(hint)])] + groups
    }

    private func messageRows(on target: SavedEnvironment) -> [Row] {
        var rows: [Row] = []
        var seen = Set<UUID>()
        for key in ComposerDrafts.keys(startingWith: target.id + "/").sorted() {
            let draft = ComposerDrafts.read(key)
            guard draft.hasUnsentWork else { continue }
            func append(_ message: DraftMessage, _ label: String) {
                let context = (message.references ?? []).flatMap { ref in
                    ["text", "diff", "source"].compactMap { ref.record[$0].string }
                }
                let text = ([message.text] + context).filter { !$0.isEmpty }.joined(separator: "\n\n")
                if !text.isEmpty { rows.append(textRow(text, label: label, on: target)) }
                for file in message.attachments where seen.insert(file.id).inserted {
                    rows.append(exportRow(file.name, detail: label, on: target) {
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

    private func textRow(_ text: String, label: String, on target: SavedEnvironment) -> Row {
        let preview = text.prefix(120).split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return exportRow(preview.isEmpty ? label : preview, detail: label, on: target) {
            let file = FileBackup(title: label, label: nil, bytes: Data(text.utf8))
            let name = LocalAsset.filename(target.name, mime: nil) + " - " + label + ".txt"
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
                    let alert = UIAlertController(title: message, message: nil, preferredStyle: .alert)
                    alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
                    self?.present(alert, animated: true)
                }
            }
        }
    }
}
