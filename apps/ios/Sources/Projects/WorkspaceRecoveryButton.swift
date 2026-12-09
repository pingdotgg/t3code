import UIKit

struct WorkspaceFolderFailure: Equatable, Sendable {
    let path: String
    let runID: String?

    // Match missingWorkspacePath in the wire contract, including older host messages.
    init?(_ row: ThreadSummary?) {
        let prefix = "This thread's workspace folder no longer exists or is not a directory: "
        let suffix = ". Restore the folder at this path before retrying."
        guard let row, let message = row.raw["lastError"].string, message.hasPrefix(prefix) else { return nil }
        let folder = message.dropFirst(prefix.count)
        path = String(folder.hasSuffix(suffix) ? folder.dropLast(suffix.count) : folder)
        runID = row.raw["latestRunId"].string
        guard !path.isEmpty else { return nil }
    }

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.runID == rhs.runID && lhs.path.utf8.elementsEqual(rhs.path.utf8)
    }

    func isMissing(on rpc: RPCClient, subscription: RPCSubscription) async -> Bool {
        let result = try? await rpc.call("filesystem.getMetadata", ["paths": [.string(path)]], whileActive: subscription)
        guard let entry = result?["entries"].array?.first else { return false }
        return entry == .null || entry["kind"] == "file" || entry["kind"] == "other"
    }
}

final class WorkspaceRecoveryButton: UIButton {
    private struct Check: Equatable {
        let failure: WorkspaceFolderFailure
        let subscription: RPCSubscription
    }

    private weak var chat: ChatController?
    private var checked: Check?
    private var checkedSendID: String?
    private var probe: Task<Void, Never>?

    init(chat: ChatController) {
        self.chat = chat
        super.init(frame: .zero)
        isHidden = true
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { probe?.cancel() }

    private var current: Check? {
        guard let chat, let failure = chat.detail?.workspaceFailure, let subscription = chat.activeSubscription,
              chat.environment.permissions.contains("filesystem:read"), failure.path.utf8.elementsEqual(chat.cwd.utf8) else { return nil }
        return Check(failure: failure, subscription: subscription)
    }

    func update(force: Bool = false) {
        let next = current
        guard force || checked != next else { return }
        probe?.cancel()
        if checked != next {
            checkedSendID = nil
            isHidden = true
        }
        checked = next
        guard let next, let rpc = chat?.rpc else { return }
        isEnabled = false
        probe = Task { [weak self] in
            let missing = await next.failure.isMissing(on: rpc, subscription: next.subscription)
            guard !Task.isCancelled, let self, current == next else { return }
            isEnabled = true
            if missing {
                if menu == nil {
                    showsMenuAsPrimaryAction = true
                    menu = UIMenu(children: [UIDeferredMenuElement.uncached { [weak self] done in
                        done(self?.actions() ?? [])
                    }])
                }
                var config = UIButton.Configuration.plain()
                config.title = String(localized: "Missing folder")
                config.subtitle = visibleApprovalText(next.failure.path)
                config.subtitleLineBreakMode = .byTruncatingMiddle
                config.image = UIImage(systemName: "folder.badge.questionmark")
                config.imagePadding = 8
                config.baseForegroundColor = .systemOrange
                configuration = config
            }
            isHidden = !missing
            chat?.refreshComposer()
        }
    }

    private func actions() -> [UIMenuElement] {
        guard let chat, let workspace = chat.workspace, let thread = chat.thread,
              let check = checked, check == current, !isHidden else { return [] }
        let retry = UIAction(title: String(localized: "Check again"), image: UIImage(systemName: "arrow.clockwise")) { [weak self] _ in
            self?.update(force: true)
        }
        // Send normally reconciles a lost acknowledgement. While the folder is missing,
        // check the same ID without retrying the message in either folder.
        if let pending = chat.composer.pendingSend, !chat.composer.queuedForDelivery, checkedSendID != pending.messageID {
            let verify = UIAction(title: String(localized: "Check send"), image: UIImage(systemName: "checkmark.message")) {
                [weak self, weak chat] _ in
                chat?.performAction { [weak self, weak chat] in
                    guard let self, let chat, current == check, chat.threadID == pending.threadID else { return }
                    let accepted = try await chat.composer.checkSendBeforeMove(pending, on: check.subscription)
                    if !accepted, current == check { checkedSendID = pending.messageID }
                }
            }
            return [verify, retry]
        }
        let root = workspace.catalog?.scratchWorkspaceRoot
        guard workspace.canMoveWorkspace(thread), chat.detail?.canMoveProject == true,
              let move = ThreadWorkspaceMove(thread, project: chat.project, scratchRoot: root) else { return [retry] }
        let confirm: (ThreadWorkspaceMove.Target) -> Void = { [weak self, weak chat, weak workspace] target in
            guard let self, let chat, let workspace, check == current, !isHidden,
                  workspace.chat === chat, chat.isChatVisible else { return }
            workspace.confirmWorkspaceMove(move, to: target, socketID: check.subscription.socketID,
                                           subscription: check.subscription, from: chat, recovery: check.failure,
                                           checkedSendID: checkedSendID) { [weak chat] in chat?.thread }
        }
        let title = move.usesProjectFolder ? String(localized: "Change project folder") : String(localized: "Choose folder")
        let folder = UIAction(title: title, image: UIImage(systemName: "folder")) { [weak chat, weak workspace] _ in
            guard let chat, let workspace, workspace.chat === chat, chat.isChatVisible else { return }
            let picker = NewProjectViewController(rpc: workspace.rpc, projects: [], permissions: workspace.environment.permissions,
                                                  catalog: workspace.catalog, replacingFolder: move.directory) { confirm(.folder($0)) }
            picker.navigationItem.prompt = visibleApprovalText(chat.machineName)
            chat.present(UINavigationController(rootViewController: picker), animated: true)
        }
        guard root != nil else { return [folder, retry] }
        let scratch = UIAction(title: String(localized: "Continue without project"), image: UIImage(systemName: "text.bubble")) { _ in
            confirm(.scratch)
        }
        return [folder, scratch, retry]
    }
}
