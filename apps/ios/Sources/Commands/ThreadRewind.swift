import UIKit

@MainActor final class ThreadRewind {
    private let commands: ChatCommands
    private let data: WorkspaceData
    private let composer: ComposerViewController

    init(commands: ChatCommands, data: WorkspaceData, composer: ComposerViewController) {
        self.commands = commands
        self.data = data
        self.composer = composer
    }

    func canRewind(_ item: TimelineItem, detail: ThreadDetail?, catalog: ProviderCatalog?) -> Bool {
        guard let detail, !composer.isRewinding else { return false }
        return RewindTarget(item, detail: detail, catalog: catalog) != nil
    }

    func present(_ item: TimelineItem, detail: ThreadDetail?, catalog: ProviderCatalog?, from host: UIViewController) {
        guard let detail, !composer.isRewinding, let target = RewindTarget(item, detail: detail, catalog: catalog) else { return }
        Task { [weak host] in
            var restoreTitle: String?
            var message = String(localized: "Rewind removes this message and all later messages. Your prompt and attachments return to your draft.")
            if let path = target.worktree {
                if target.status == "ready" {
                    restoreTitle = String(localized: "Rewind files too")
                    message += "\n\n" + String(localized: "Rewinding files also undoes your own edits.")
                } else if target.hasRepositorySnapshot(in: detail) {
                    let result = try? await commands.rpc.call("workspace.taskFolder", ["worktreePath": .string(path)])
                    if result?["taskFolder"]["projectIsWorktree"] == false {
                        restoreTitle = String(localized: "Rewind repositories too")
                        message += "\n\n" + String(localized: "Rewinding repositories also undoes your edits there. Other project files stay as they are.")
                    }
                }
            }
            guard let host, host.viewIfLoaded?.window != nil, !composer.isRewinding else { return }
            let alert = UIAlertController(title: String(localized: "Edit from here?"), message: message, preferredStyle: .alert)
            @MainActor func action(_ title: String, restoreFiles: Bool) -> UIAlertAction {
                UIAlertAction(title: title, style: .destructive) { [weak host] _ in
                    Task { await self.perform(item, target: target, catalog: catalog, restoreFiles: restoreFiles, host: host) }
                }
            }
            alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
            alert.addAction(action(String(localized: "Rewind chat and keep files"), restoreFiles: false))
            if let restoreTitle { alert.addAction(action(restoreTitle, restoreFiles: true)) }
            host.present(alert, animated: true)
        }
    }

    private func perform(_ item: TimelineItem, target: RewindTarget, catalog: ProviderCatalog?,
                         restoreFiles: Bool, host: UIViewController?) async {
        guard !composer.isRewinding else { return }
        composer.isRewinding = true
        defer { composer.isRewinding = false }
        var files: [ComposerAttachment] = []
        do {
            try composer.validateRestore([])
            let prompt = try await Self.loadPrompt(item, in: target.threadID, data: data, rpc: commands.rpc)
            files = prompt.attachments
            try composer.validateRestore(files)
            let updates = await data.thread(target.threadID)
            let skipped = try await commands.rewind(item, target: target, catalog: catalog,
                                                   restoreFiles: restoreFiles, updates: updates)
            composer.restoreMessage(prompt)
            if !skipped.isEmpty {
                show(String(localized: "These repositories kept their changes"), skipped.joined(separator: "\n"), from: host)
            }
        } catch {
            files.forEach { $0.remove() }
            show(String(localized: "Couldn’t confirm rewind"), error.localizedDescription, from: host)
        }
    }

    @concurrent static func loadPrompt(_ item: TimelineItem, in threadID: String, data: WorkspaceData,
                                       rpc: RPCClient) async throws -> DraftMessage {
        let prompt: TimelineItem
        if item.raw["textOmitted"] == true {
            let raw = try await data.item(threadID: threadID, itemID: item.id)
            guard let full = TimelineItem(wire: raw), full.kind == .user, full.id == item.id,
                  raw["threadId"].string == threadID, full.runId == item.runId, raw["nodeId"] == item.raw["nodeId"],
                  raw["messageId"] == item.raw["messageId"], raw["updatedAt"] == item.raw["updatedAt"],
                  raw["textOmitted"] != true, raw["text"].string != nil, full.attachments == item.attachments,
                  raw["context"] == item.raw["context"], full.sender == item.sender
            else { throw WorkspaceReadError.missingItem }
            prompt = full
        } else {
            prompt = item
        }
        let input = prompt.userInput
        let restored = ComposerReference.decode(input, context: prompt.raw["context"])
        if let records = prompt.raw["context"]["records"].array, !records.isEmpty {
            let wire = ComposerReference.encode(restored.text, references: restored.references)
            guard wire.text.utf8.elementsEqual(input.utf8), Set(wire.context?["records"].array ?? []) == Set(records) else {
                throw ComposerProblem("This message contains references that can’t be restored here. Your draft is unchanged.")
            }
        }
        var files: [ComposerAttachment] = []
        do {
            for attachment in prompt.attachments {
                try Task.checkCancellation()
                guard let id = attachment["id"].string else { throw WorkspaceReadError.missingItem }
                let name = attachment["name"].string ?? String(localized: "Attachment")
                let resource: JSON = ["_tag": "attachment", "attachmentId": .string(id)]
                let asset = try await AttachmentPreview.download(
                    resource, name: name, mime: attachment["mimeType"].string, rpc: rpc)
                var file = try withExtendedLifetime(asset) { try ComposerAttachment.copy(from: asset.url, name: name) }
                if attachment["source"]["_tag"] == "pasted-text" { file.pastedText = true }
                files.append(file)
                if let size = attachment["sizeBytes"].int, file.sizeBytes != size {
                    throw ComposerProblem("Could not read \(name).")
                }
            }
            return DraftMessage(text: restored.text, attachments: files, freshContext: prompt.raw["freshContext"] == true,
                                references: restored.references)
        } catch {
            files.forEach { $0.remove() }
            throw error
        }
    }

    private func show(_ title: String, _ message: String, from host: UIViewController?) {
        guard let host, host.viewIfLoaded?.window != nil else { return }
        let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
        if let presented = host.presentedViewController, presented.isBeingDismissed,
           let transition = presented.transitionCoordinator {
            transition.animate(alongsideTransition: nil) { _ in host.present(alert, animated: true) }
        } else {
            (host.presentedViewController ?? host).present(alert, animated: true)
        }
    }
}
