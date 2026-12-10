import UIKit

struct MCPSignInNotice: Equatable {
    let thread: String
    let providerThread: String
    let server: String
    let updated: Date

    init?(_ item: TimelineItem) {
        let notice = item.raw
        guard notice["type"] == "system_notice", notice["requestFromOtherThread"] != true,
              let thread = notice["threadId"].string, !thread.isEmpty,
              let providerThread = notice["providerThreadId"].string, !providerThread.isEmpty,
              let server = notice["mcpSignIn"]["server"].string, (1...256).contains(server.utf16.count),
              server == server.trimmingCharacters(in: .whitespacesAndNewlines),
              let updated = notice["updatedAt"].workspaceDate else { return nil }
        self.thread = thread
        self.providerThread = providerThread
        self.server = server
        self.updated = updated
    }

    var input: JSON {
        ["threadId": .string(thread), "providerThreadId": .string(providerThread), "server": .string(server)]
    }

    var name: String { visibleApprovalText(server) }
}

@MainActor
final class MCPSignIns {
    // Owned by a single workspace. Newer notices about the same server need a new sign-in.
    private var completed = [String: [Data: Date]]()

    func record(_ target: MCPSignInNotice, at date: Date) {
        let key = Data(target.server.utf8)
        let previous = completed[target.thread]?[key] ?? .distantPast
        completed[target.thread, default: [:]][key] = max(previous, date)
    }

    func includes(_ target: MCPSignInNotice) -> Bool {
        guard let date = completed[target.thread]?[Data(target.server.utf8)] else { return false }
        return target.updated <= date
    }
}

extension ChatController {
    func mcpHeader(_ notice: MCPSignInNotice) -> TimelineRow.Header? {
        guard let workspace, workspace.environment.permissions.contains("providers:manage"),
              notice.thread == threadID else { return nil }
        if workspace.mcpSignIns.includes(notice) {
            return .init(title: String(localized: "\(notice.name) · Signed in"), icon: "checkmark.circle", disclosure: .collapsed)
        }
        return .init(title: String(localized: "Sign in to \(notice.name)"), icon: "person.crop.circle",
                     enabled: activeSubscription != nil, action: true)
    }

    func presentSignIn(_ target: MCPSignInNotice, for itemID: String) {
        guard workspace?.chat === self, activeSubscription != nil,
              isChatVisible, presentedViewController == nil, mcpHeader(target)?.action == true else { return }
        let page = MCPSignInViewController(chat: self, itemID: itemID, target: target)
        let nav = HorizontalNavigation(rootViewController: page)
        workspace?.placeSheet(nav)
        present(nav, animated: true)
    }
}

private final class MCPSignInViewController: UIViewController {
    private weak var chat: ChatController?
    private let itemID: String
    private let target: MCPSignInNotice
    private var signInURL: URL?
    private var request: Task<Void, Never>?
    private lazy var open = promptButton(String(localized: "Open sign-in page")) { [weak self] in self?.submit(.start) }
    private lazy var restart = promptButton(String(localized: "Start again")) { [weak self] in
        guard let self, request == nil else { return }
        signInURL = nil
        address.text = nil
        submit(.start)
    }
    private lazy var finish = promptButton(String(localized: "Finish sign-in"), primary: true) { [weak self] in self?.submit(.finish) }
    private lazy var dismissServer = promptButton(String(localized: "Don’t ask again")) { [weak self] in self?.confirmDismissal() }
    private let address = UITextField()
    private let error = promptLabel("", style: .footnote)

    init(chat: ChatController, itemID: String, target: MCPSignInNotice) {
        self.chat = chat
        self.itemID = itemID
        self.target = target
        super.init(nibName: nil, bundle: nil)
        navigationItem.setTitle(String(localized: "Sign in to \(target.name)"), machine: chat.machineName)
    }

    required init?(coder: NSCoder) { fatalError() }

    deinit { request?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak self] _ in
            self?.close()
        })
        let instructions = promptLabel(String(localized: "Approve access in your browser. Copy the final address and paste it here, even if the page does not load."))
        address.isSecureTextEntry = true
        address.autocapitalizationType = .none
        address.autocorrectionType = .no
        address.spellCheckingType = .no
        address.textContentType = .oneTimeCode
        address.keyboardType = .URL
        address.borderStyle = .roundedRect
        address.placeholder = String(localized: "Final browser address")
        address.accessibilityLabel = address.placeholder
        address.addAction(UIAction { [weak self] _ in self?.update() }, for: .editingChanged)
        error.textColor = .systemOrange
        address.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        address.returnKeyType = .done
        address.addAction(UIAction { [weak self] _ in self?.submit(.finish) }, for: .editingDidEndOnExit)
        let stack = UIStackView(arrangedSubviews: [instructions, open, address, finish, error, restart, dismissServer])
        stack.axis = .vertical
        stack.spacing = 16
        stack.translatesAutoresizingMaskIntoConstraints = false
        let scroll = UIScrollView()
        scroll.keyboardDismissMode = .interactive
        scroll.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(scroll)
        scroll.addSubview(stack)
        let content = scroll.contentLayoutGuide
        NSLayoutConstraint.activate([
            scroll.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            scroll.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor),
            scroll.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
            stack.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 20),
            stack.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -20),
            stack.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor, constant: -40),
            stack.topAnchor.constraint(equalTo: content.topAnchor, constant: 16),
            stack.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -20),
        ])
        update()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        request?.cancel()
        request = nil
        address.text = nil
    }

    private func close() {
        request?.cancel()
        address.text = nil
        signInURL = nil
        dismiss(animated: true)
    }

    private var callback: String {
        (address.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func update() {
        navigationController?.isModalInPresentation = request != nil
        error.isHidden = error.text?.isEmpty != false
        // A rejected callback may require a fresh authorization URL. A corrected paste can still finish this attempt.
        open.isHidden = signInURL != nil && !error.isHidden
        open.isEnabled = request == nil
        restart.isHidden = signInURL == nil
        restart.isEnabled = request == nil
        address.isEnabled = request == nil
        address.isHidden = signInURL == nil
        finish.isHidden = signInURL == nil
        finish.isEnabled = request == nil && (1...16_384).contains(callback.utf16.count)
        dismissServer.isHidden = chat?.workspace?.environment.permissions.contains("settings:write") != true
        dismissServer.isEnabled = request == nil
    }

    private func confirmDismissal() {
        guard let chat else { return }
        let question = UIAlertController(title: String(localized: "Stop sign-in reminders for \(target.name)?"),
                                         message: chat.machineName, preferredStyle: .alert)
        question.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        question.addAction(UIAlertAction(title: String(localized: "Don’t ask again"), style: .default) {
            [weak self] _ in self?.submit(.silence)
        })
        present(question, animated: true)
    }

    private func currentChat(on subscription: RPCSubscription) throws -> ChatController {
        try Task.checkCancellation()
        guard viewIfLoaded?.window != nil, !isBeingDismissed, navigationController?.isBeingDismissed != true,
              let chat, let workspace = chat.workspace, workspace.chat === chat, chat.activeSubscription == subscription,
              chat.mcpHeader(target)?.action == true,
              let item = chat.detail?.items.first(where: { $0.id == itemID }), MCPSignInNotice(item) == target else {
            throw RPCSubscription.changed
        }
        return chat
    }

    private enum Action { case start, finish, silence }

    private func submit(_ action: Action) {
        guard request == nil else { return }
        error.text = nil
        request = Task { [weak self] in
            guard let self else { return }
            defer { if !Task.isCancelled { request = nil; update() } }
            do {
                guard let subscription = chat?.activeSubscription else { throw RPCSubscription.changed }
                let chat = try currentChat(on: subscription)
                let rpc = chat.rpc
                let reply: JSON
                switch action {
                case .start:
                    if let signInURL { try await browse(signInURL); return }
                    reply = try await rpc.call("provider.mcpSignIn.start", target.input, whileActive: subscription)
                    _ = try currentChat(on: subscription)
                    if reply["authorizationUrl"] != .null {
                        guard let url = ProviderSignIn.webURL(reply["authorizationUrl"]) else { throw URLError(.badURL) }
                        signInURL = url
                        try await browse(url)
                        return
                    }
                case .finish:
                    guard signInURL != nil, (1...16_384).contains(callback.utf16.count) else { return }
                    var input = target.input
                    input["callbackUrl"] = .string(callback)
                    address.text = nil
                    reply = try await rpc.call("provider.mcpSignIn.complete", input, whileActive: subscription)
                case .silence:
                    guard chat.workspace?.environment.permissions.contains("settings:write") == true else { return }
                    let settings = try await rpc.call("server.getSettings", [:], whileActive: subscription)
                    _ = try currentChat(on: subscription)
                    guard var dismissed = settings["dismissedMcpSignIns"].array else { throw WorkspaceError.unavailable }
                    if !dismissed.contains(where: { $0.string?.utf8.elementsEqual(self.target.server.utf8) == true }) {
                        dismissed.append(.string(target.server))
                        let patch: JSON = ["dismissedMcpSignIns": .array(dismissed)]
                        _ = try await rpc.call("server.updateSettings", ["patch": patch], whileActive: subscription)
                    }
                    _ = try currentChat(on: subscription)
                    close()
                    return
                }
                _ = try currentChat(on: subscription)
                guard let date = reply["signedInAt"].workspaceDate else { throw WorkspaceError.unavailable }
                chat.workspace?.mcpSignIns.record(target, at: date)
                chat.timeline.refreshSignInNotices(for: target)
                close()
            } catch {
                guard !Task.isCancelled else { return }
                // Only the typed MCP failure promises a displayable detail without credentials.
                if let failure = (error as? RPCError)?.detail, failure["_tag"] == "ProviderMcpSignInError",
                   failure["server"].string?.utf8.elementsEqual(target.server.utf8) == true,
                   let detail = failure["detail"].string, !detail.isEmpty {
                    self.error.text = visibleApprovalText(detail)
                } else if (error as? URLError)?.code == .badURL {
                    self.error.text = String(localized: "Could not open the sign-in page.")
                } else {
                    self.error.text = String(localized: "Check the connection and try signing in again.")
                }
                UIAccessibility.post(notification: .announcement, argument: self.error.text)
            }
        }
        update()
    }

    private func browse(_ url: URL) async throws {
        guard await UIApplication.shared.open(url) else { throw URLError(.badURL) }
    }
}
