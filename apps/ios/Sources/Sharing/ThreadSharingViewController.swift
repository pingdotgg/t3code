import UIKit
import UniformTypeIdentifiers

final class ThreadSharingViewController: SettingsList {
    private let rpc: RPCClient
    private let data: WorkspaceData
    private let environment: SavedEnvironment
    private let machine: String
    private let threadID: String
    private let canInvite: Bool
    private var canOperate: Bool { environment.permissions.contains("orchestration:operate") }
    private var share: GuestShare?
    private var invitation: GuestInvitation?
    private var updatedAt: Date?
    private var archived = false
    private var loaded = false
    private var loadError: String?
    private var busy = false
    private var copied: URL?
    private var updates: Task<Void, Never>?
    private var expiry: Task<Void, Never>?
    private lazy var close = UIBarButtonItem(systemItem: .close, primaryAction: UIAction { [weak self] _ in
        self?.dismiss(animated: true)
    })

    init(rpc: RPCClient, environment: SavedEnvironment, machine: String, thread: ThreadSummary, data: WorkspaceData,
         guestSharingEnabled: Bool) {
        self.rpc = rpc
        self.data = data
        self.environment = environment
        self.machine = machine
        threadID = thread.id
        canInvite = guestSharingEnabled && environment.permissions.isSuperset(of: ["access:write", "orchestration:read"])
        super.init(style: .insetGrouped)
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { updates?.cancel(); expiry?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = String(localized: "Share thread")
        navigationItem.rightBarButtonItem = close
        observe()
    }

    private func observe() {
        loadError = nil
        render()
        updates?.cancel()
        updates = Task { [weak self, data, threadID] in
            do {
                for try await detail in await data.thread(threadID) {
                    guard !Task.isCancelled, let self else { return }
                    let next = GuestShare(detail.thread.raw["guestShare"])
                    let isArchived = detail.thread.archivedAt != nil
                    updatedAt = detail.thread.updatedAt
                    let expired = invitation?.isAvailable(current: next, updatedAt: updatedAt) == false
                    guard !loaded || next != share || isArchived != archived || expired else { continue }
                    loaded = true
                    share = next
                    archived = isArchived
                    render()
                }
            } catch {
                guard !Task.isCancelled, let self else { return }
                loaded = false
                loadError = error.localizedDescription
                render()
            }
        }
    }

    private func render() {
        expiry?.cancel()
        var list: [Section] = []
        if let url = ThreadLinks.hosted(environmentID: environment.id, threadID: threadID) {
            list.append(Section(nil, links(url, guest: false),
                                footer: String(localized: "Only people with access to this environment can open the thread link.")))
        }
        guard loaded else {
            if let loadError {
                list.append(Section(nil, [Row(String(localized: "Try again"), detail: loadError, symbol: "arrow.clockwise") { [weak self] in
                    self?.observe()
                }]))
            }
            sections = list
            return
        }

        if invitation?.isAvailable(current: share, updatedAt: updatedAt) == false {
            invitation = nil
            copied = nil
        }
        let current = invitation?.share ?? share
        if let current {
            let delay = current.expires.timeIntervalSinceNow
            if delay > 0 {
                expiry = Task { [weak self] in
                    do { try await Task.sleep(for: .seconds(delay)) } catch { return }
                    self?.render()
                }
            }
            var rows = [Row(current.label,
                            detail: delay > 0 ? String(localized: "Expires \(current.expires.formatted(date: .abbreviated, time: .shortened))") : nil,
                            symbol: "person.2")]
            if let invitation { rows += links(invitation.url, guest: true) }
            if canOperate {
                rows.append(Row(String(localized: "Stop sharing"), symbol: "person.crop.circle.badge.minus", color: .systemRed) { [weak self] in
                    self?.confirmStop(current)
                })
            }
            list.append(Section(String(localized: "Guest access"), rows,
                                footer: invitation == nil ? nil : String(localized: "Send this link to one person. It works once. Copy it before you close this sheet.")))
            list += current.pending.map { messageSection($0, guest: current.name) }
        }

        if canInvite, !archived, invitation == nil {
            let replacing = current.map { $0.expires > Date() } ?? false
            let waiting = current?.pending.isEmpty == false
            let title = replacing ? String(localized: "Replace guest link") : String(localized: "Create guest link")
            let create: () -> Void = { [weak self] in self?.confirmInvite(replacing: replacing) }
            let action = Row(title, symbol: "person.badge.plus", color: waiting ? .secondaryLabel : .systemBlue,
                             action: waiting ? nil : create)
            let footer = waiting
                ? String(localized: "Send or dismiss waiting messages before creating another link.")
                : String(localized: "A guest sees the full thread, including command output and reasoning. You review each message before it goes to the agent.")
            list.append(Section(nil, [action], footer: footer))
        }
        sections = list
    }

    private func links(_ url: URL, guest: Bool) -> [Row] {
        let copy = guest ? String(localized: "Copy guest link") : String(localized: "Copy thread link")
        let share = guest ? String(localized: "Share guest link") : String(localized: "Share thread link")
        return [
            Row(copied == url ? String(localized: "Copied") : copy, symbol: copied == url ? "checkmark" : "doc.on.doc") { [weak self] in
                guard let self else { return }
                if guest {
                    guard let expiry = invitation?.share.expires, expiry > Date() else { render(); return }
                    UIPasteboard.general.setItems([[UTType.plainText.identifier: url.absoluteString]], options: [.expirationDate: expiry])
                } else {
                    UIPasteboard.general.string = url.absoluteString
                }
                copied = url
                UISelectionFeedbackGenerator().selectionChanged()
                UIAccessibility.post(notification: .announcement, argument: String(localized: "Copied"))
                render()
            },
            Row(share, symbol: "square.and.arrow.up") { [weak self] in
                guard let self else { return }
                if guest, (invitation?.share.expires ?? .distantPast) <= Date() { render(); return }
                let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
                sheet.popoverPresentationController?.sourceView = tableView
                sheet.popoverPresentationController?.sourceRect = CGRect(x: tableView.bounds.midX, y: tableView.bounds.midY, width: 1, height: 1)
                present(sheet, animated: true)
            }
        ]
    }

    private func messageSection(_ message: JSON, guest: String?) -> Section {
        var rows: [Row] = []
        if let text = message["text"].string, !text.isEmpty { rows.append(Row(text)) }
        let attachments = message["attachments"].array ?? []
        for file in attachments {
            rows.append(Row(file["name"].string ?? String(localized: "Attachment"), symbol: "paperclip", accessory: .disclosure) { [weak self] in
                guard let self else { return }
                AttachmentPreview.present(file, siblings: attachments, rpc: rpc, machine: machine, from: self)
            })
        }
        if canOperate, let id = message["id"].string {
            rows.append(Row(String(localized: "Send to agent"), symbol: "arrow.up.circle", color: .systemBlue) { [weak self] in
                self?.resolve(id, decision: .send)
            })
            rows.append(Row(String(localized: "Dismiss"), symbol: "xmark.circle", color: .systemRed) { [weak self] in
                self?.resolve(id, decision: .dismiss)
            })
        }
        return Section(guest.map { String(localized: "Message from \($0)") } ?? String(localized: "Guest message"), rows)
    }

    private func resolve(_ id: String, decision: GuestDecision) {
        guard canOperate, share?.pending.contains(where: { $0["id"].string == id }) == true else { return }
        run { [self] in
            _ = try await rpc.call("orchestration.dispatchCommand", decision.command(threadID: threadID, messageID: id))
        }
    }

    private func confirmInvite(replacing: Bool) {
        let previous = share?.id
        let title = replacing ? String(localized: "Replace guest link?") : String(localized: "Create guest link?")
        let detail = replacing
            ? String(localized: "This ends the current guest’s access. The new link lets one person read this thread for 24 hours.")
            : String(localized: "One person can use this link to read the full thread, including command output and reasoning, for 24 hours.")
        let alert = UIAlertController(title: title, message: detail, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: replacing ? String(localized: "Replace") : String(localized: "Create"),
                                      style: replacing ? .destructive : .default) { [weak self] _ in
            guard let self, canInvite, !archived, share?.id == previous, share?.pending.isEmpty != false else { return }
            run {
                let result = try await self.rpc.call("guestShare.create", ["threadId": .string(self.threadID)])
                guard let link = GuestInvitation(result) else {
                    self.failure(String(localized: "Could not read the new guest link. Check guest access before you try again."))
                    return
                }
                self.invitation = link
                self.copied = nil
            }
        })
        present(alert, animated: true)
    }

    private func confirmStop(_ current: GuestShare) {
        let message = current.pending.isEmpty
            ? String(localized: "The guest loses access and the link stops working.")
            : String(localized: "The guest loses access. Waiting messages and their attachments will be removed.")
        let alert = UIAlertController(title: String(localized: "Stop sharing?"), message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Stop sharing"), style: .destructive) { [weak self] _ in
            guard let self, canOperate, (invitation?.share ?? share) == current else { return }
            run {
                _ = try await self.rpc.call("orchestration.dispatchCommand", [
                    "type": "thread.guest-share.close", "threadId": .string(self.threadID),
                    "commandId": .string(UUID().uuidString)
                ])
                self.invitation = nil
                self.copied = nil
            }
        })
        present(alert, animated: true)
    }

    private func run(_ action: @escaping @MainActor () async throws -> Void) {
        guard loaded, !busy else { return }
        busy = true
        navigationController?.isModalInPresentation = true
        navigationItem.rightBarButtonItem = UIBarButtonItem(title: String(localized: "Working…"), style: .plain, target: nil, action: nil)
        navigationItem.rightBarButtonItem?.isEnabled = false
        tableView.allowsSelection = false
        Task {
            do { try await action() }
            catch { failure(error.localizedDescription) }
            busy = false
            navigationController?.isModalInPresentation = false
            navigationItem.rightBarButtonItem = close
            tableView.allowsSelection = true
            render()
        }
    }
}
