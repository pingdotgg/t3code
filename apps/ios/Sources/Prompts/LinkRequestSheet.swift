import Network
import UIKit

enum PeerLinkAccess: String, CaseIterable {
    case read = "read-only", supervised = "approval-required", edits = "auto-accept-edits", auto, full = "full-access"

    var title: String {
        switch self {
        case .read: String(localized: "Read only")
        case .supervised: String(localized: "Supervised")
        case .edits: String(localized: "Auto-accept edits")
        case .auto: String(localized: "Auto")
        case .full: String(localized: "Full access")
        }
    }

    var detail: String {
        switch self {
        case .read: String(localized: "Read projects and threads without making changes.")
        case .supervised: String(localized: "Ask before commands and file changes.")
        case .edits: String(localized: "Approve edits automatically and ask before other actions.")
        case .auto: String(localized: "Supported providers approve routine actions. Others still ask.")
        case .full: String(localized: "Allow commands and edits without asking.")
        }
    }

    @MainActor func canMint(on machine: WorkspaceController, at origin: URL) -> Bool {
        let permissions = machine.environment.permissions
        guard machine.catalogReady, machine.catalog?.supportsPeerLinkPairingCodes == true,
              machine.environment.baseURL == origin, !BrowserAddress.isLoopback(origin),
              permissions.isSuperset(of: ["access:write", "orchestration:read"]) else { return false }
        guard self != .read else { return true }
        return permissions.contains("orchestration:operate") &&
            (self != .full || permissions.isSuperset(of: ["settings:write", "source-control:write"]))
    }

    // Only mint on the saved, active route. An address supplied by an agent cannot select a credential.
    @MainActor func mint(on target: WorkspaceController, at origin: URL, validate: () throws -> Void) async throws -> String {
        guard let socket = target.socketID, try PairingLink.origin(origin) == origin else { throw RPCSubscription.changed }
        func checkRoute() throws {
            try validate()
            guard target.socketID == socket, canMint(on: target, at: origin) else { throw RPCSubscription.changed }
        }
        try checkRoute()
        let body: JSON = ["label": "T3 Code link", "purpose": "peer-link", "access": .string(rawValue)]
        do {
            var request = try await EnvironmentAuth.shared.request(for: target.environment.id, path: "/api/auth/pairing-token", method: "POST")
            try checkRoute()
            guard let url = request.url, try PairingLink.origin(url) == origin else { throw RPCSubscription.changed }
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(body)
            request.timeoutInterval = 8
            let (data, response) = try await URLSession.signedAssets.data(for: request)
            try checkRoute()
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode),
                  let result = try? JSON(data: data), result["purpose"] == "peer-link",
                  result["access"].string == rawValue,
                  let code = result["credential"].string?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !code.isEmpty else { throw EnvironmentAuthError.invalidResponse }
            return code
        } catch {
            throw PrivateRequestFailure.mint
        }
    }
}

enum PrivateRequestFailure: LocalizedError {
    case mint, answer

    var errorDescription: String? {
        switch self {
        case .mint: String(localized: "Could not get a pairing code. Enter a code from that machine.")
        case .answer: String(localized: "Could not answer the request. Check the thread and try again.")
        }
    }
}

enum LinkRequestAnswer {
    case decline
    case existing(String)
    case link(id: String?, origin: URL, access: PeerLinkAccess, code: String?)

    @MainActor func submit(for prompt: ThreadPrompt, on workspace: WorkspaceController,
                           subscription: RPCSubscription, isCurrent: () -> Bool) async throws {
        guard prompt.kind == .link, prompt.actionable, prompt.item["type"] == "link_request",
              prompt.item["linkStatus"] == "pending", prompt.item["requestFromOtherThread"] != true,
              prompt.item["threadId"].string == prompt.threadID, prompt.item["id"].string == prompt.id,
              workspace.environment.permissions.contains("access:write"), isCurrent() else { throw CancellationError() }
        var answer: JSON
        switch self {
        case .decline:
            answer = ["type": "decline"]
        case .existing(let id):
            guard id != workspace.environment.id,
                  prompt.item["environmentId"] == .null || prompt.item["environmentId"].string == id else { throw CancellationError() }
            answer = ["type": "use-existing", "environmentId": .string(id)]
        case .link(let id, let origin, let access, let code):
            guard try PairingLink.origin(origin) == origin, id != workspace.environment.id else { throw CancellationError() }
            if let requested = prompt.item["environmentId"].string {
                guard requested == id, prompt.item["url"] == .null else { throw CancellationError() }
            }
            if let requested = prompt.item["url"].string {
                guard LinkDestination.origin(requested) == origin else { throw CancellationError() }
            }
            let credential: String
            if let code {
                credential = code.trimmingCharacters(in: .whitespacesAndNewlines)
            } else {
                guard let id, let target = workspace.sessions?.machine(id) else { throw RPCSubscription.changed }
                credential = try await access.mint(on: target, at: origin) {
                    guard isCurrent(), workspace.environment.permissions.contains("access:write"),
                          workspace.sessions?.machine(id) === target else { throw RPCSubscription.changed }
                }
            }
            guard !credential.isEmpty else { throw EnvironmentAuthError.missingCode }
            answer = ["type": "link", "urls": [.string(origin.absoluteString)],
                      "access": .string(access.rawValue), "pairingCode": .string(credential)]
            if let id { answer["environmentId"] = .string(id) }
        }
        guard isCurrent() else { throw CancellationError() }
        do {
            _ = try await workspace.rpc.call("peerLinks.answerRequest", [
                "threadId": .string(prompt.threadID), "turnItemId": .string(prompt.id), "answer": answer,
            ], whileActive: subscription)
        } catch {
            throw PrivateRequestFailure.answer
        }
    }
}

@MainActor struct HandoffLink {
    let id: String
    let label: String
    let origin: URL
    let levels: [PeerLinkAccess]
    private weak var target: WorkspaceController?
    private let socket: Int

    // PeerLinks accepts HTTP only on a tailnet. A shared 100.64/10 address alone is not enough.
    private static func shareable(_ origin: URL) -> Bool {
        if origin.scheme == "https" { return true }
        guard origin.scheme == "http", let host = origin.host(percentEncoded: false) else { return false }
        let name = host.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]."))
        return name.hasSuffix(".ts.net") || IPv6Address(name)?.rawValue.starts(with: [0xfd, 0x7a, 0x11, 0x5c, 0xa1, 0xe0]) == true
    }

    static func choices(on source: WorkspaceController, excluding options: [JSON]) -> [Self] {
        guard source.catalogReady, source.catalog?.supportsGuardedLink == true,
              source.environment.permissions.contains("access:write"), let sessions = source.sessions else { return [] }
        let linked = Set(options.compactMap { $0["environmentId"].string })
        return sessions.machines.compactMap { machine in
            let saved = machine.environment
            guard saved.id != source.environment.id, !linked.contains(saved.id),
                  let socket = machine.socketID, machine.catalog?.supportsHandoff == true,
                  let origin = try? PairingLink.origin(saved.baseURL), shareable(origin) else { return nil }
            let levels = PeerLinkAccess.allCases.filter { $0 != .read && $0.canMint(on: machine, at: origin) }
            guard !levels.isEmpty else { return nil }
            let label = LinkedMachineAccess.label(MachineInbox.name(saved, among: sessions.saved))
            return Self(id: saved.id, label: label, origin: origin, levels: levels, target: machine, socket: socket)
        }
    }

    func create(on source: WorkspaceController, access: PeerLinkAccess, subscription: RPCSubscription,
                validate: () throws -> Void) async throws {
        guard let target, levels.contains(access), access != .read else { throw HandoffProblem.link }
        func check() throws {
            try validate()
            guard source.catalogReady, source.catalog?.supportsGuardedLink == true,
                  source.environment.permissions.contains("access:write"), source.environment.id != id,
                  source.sessions?.machine(id) === target, target.socketID == socket,
                  target.catalog?.supportsHandoff == true, access.canMint(on: target, at: origin) else {
                throw HandoffProblem.link
            }
        }
        do {
            let code = try await access.mint(on: target, at: origin, validate: check)
            try check()
            let result = try await source.rpc.call("peerLinks.link", [
                "url": .string(origin.absoluteString), "pairingCode": .string(code), "access": .string(access.rawValue),
                "expectedEnvironmentId": .string(id), "expectedLabel": .string(label), "onlyIfUnlinked": true,
            ], whileActive: subscription)
            guard result["environmentId"].string == id, result["access"].string == access.rawValue else {
                throw HandoffProblem.link
            }
        } catch {
            try validate()
            throw HandoffProblem.link
        }
    }
}

private struct LinkDestination {
    let id: String
    var label: String
    let origin: URL?
    let link: JSON?

    private func rank(_ hint: String) -> Int {
        let query = hint.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: #"^(my|our|the)\s+"#, with: "", options: .regularExpression)
        guard !query.isEmpty else { return 3 }
        let name = label.lowercased()
        if name == query { return 0 }
        if name.hasPrefix(query) { return 1 }
        return name.contains(query) ? 2 : 3
    }

    static func suggested(in ranked: [Self], hint: String?) -> Self? {
        guard let hint, let first = ranked.first, first.rank(hint) < 3,
              ranked.dropFirst().first?.rank(hint) != first.rank(hint) else { return nil }
        return first
    }

    static func machines(_ saved: [SavedEnvironment], discovered: [LinkedEnvironment] = [],
                         links: [JSON], excluding source: String, hint: String?) -> [Self] {
        var existing: [String: JSON] = [:]
        for link in links where link["status"] != "expired" {
            if let id = link["environmentId"].string, id != source { existing[id] = link }
        }
        var result = saved.filter { $0.id != source }.map { machine in
            Self(id: machine.id, label: MachineInbox.name(machine, among: saved),
                 origin: BrowserAddress.isLoopback(machine.baseURL) ? nil : machine.baseURL,
                 link: existing.removeValue(forKey: machine.id))
        }
        var seen = Set(saved.map(\.id))
        for machine in discovered where machine.environmentId != source && seen.insert(machine.environmentId).inserted {
            let endpoint = machine.endpoint?.httpBaseUrl
            let url = endpoint.flatMap { $0.scheme == "https" && !BrowserAddress.isLoopback($0) ? try? PairingLink.origin($0) : nil }
            result.append(Self(id: machine.environmentId, label: machine.label, origin: url,
                               link: existing.removeValue(forKey: machine.environmentId)))
        }
        for id in existing.keys.sorted() {
            result.append(Self(id: id, label: existing[id]?["label"].string ?? id, origin: nil, link: existing[id]))
        }
        let names = Dictionary(grouping: result, by: \.label)
        for (index, machine) in result.enumerated() {
            guard let peers = names[machine.label], peers.count > 1 else { continue }
            result[index].label = MachineInbox.distinctName(machine.label, id: machine.id,
                                                           otherIDs: peers.map(\.id).filter { $0 != machine.id })
        }
        guard let hint, !hint.isEmpty else { return result }
        return result.sorted { $0.rank(hint) < $1.rank(hint) }
    }

    static func origin(_ address: String) -> URL? {
        guard let url = URL(string: address.trimmingCharacters(in: .whitespacesAndNewlines)),
              ["https", "http"].contains(url.scheme?.lowercased()) else { return nil }
        return try? PairingLink.origin(url)
    }
}

extension PromptSheet {
    func confirmLink(from source: String, to target: String?, at origin: URL, access: PeerLinkAccess,
                     confirm: @escaping () -> Void) {
        let title = target.map { String(localized: "Link \(source) to \(visibleApprovalText($0))?") }
            ?? String(localized: "Link from \(source)?")
        let message = [origin.absoluteString, access.title, access.detail,
                       String(localized: "Revoke this link in Sharing & access on the other machine.")].joined(separator: "\n\n")
        let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Link"), style: access == .full ? .destructive : .default) {
            _ in confirm()
        })
        present(alert, animated: true)
    }

    func showLinkRequest() {
        let reason = prompt.item["reason"].string ?? ""
        if !reason.isEmpty { stack.addArrangedSubview(promptLabel(visibleApprovalText(reason))) }
        if let hint = prompt.item["hint"].string, !hint.isEmpty, !reason.localizedCaseInsensitiveContains(hint) {
            stack.addArrangedSubview(promptLabel(visibleApprovalText(hint)))
        }
        guard enabled, let workspace = requestWorkspace, workspace.environment.permissions.contains("access:write") else {
            stack.addArrangedSubview(promptLabel(String(localized: "This connection cannot answer the request.")))
            return
        }
        let status = promptLabel(String(localized: "Loading linked machines…"), color: .secondaryLabel)
        stack.addArrangedSubview(status)
        navigationItem.rightBarButtonItem = UIBarButtonItem(title: String(localized: "Decline"), primaryAction: UIAction {
            [weak self] _ in self?.send(.link(.decline))
        })
        Task { [weak self] in
            do {
                let method = workspace.environment.permissions.contains("access:read") ? "peerLinks.list" : "peerLinks.names"
                let result = try await workspace.rpc.call(method)
                guard let links = result["links"].array else { throw EnvironmentAuthError.invalidResponse }
                guard let self else { return }
                let saved = workspace.sessions?.saved.map { workspace.sessions?.machine($0.id)?.environment ?? $0 } ?? []
                let targets = LinkDestination.machines(saved, discovered: ConnectClient.shared.listedMachines,
                                                       links: links,
                                                       excluding: workspace.environment.id, hint: prompt.item["hint"].string)
                status.removeFromSuperview()
                let source = MachineInbox.name(workspace.environment, among: workspace.sessions?.saved ?? [])
                stack.addArrangedSubview(LinkRequestForm(sheet: self, source: source, targets: targets))
            } catch {
                status.text = String(localized: "Could not load linked machines. Close this request and try again.")
            }
        }
    }
}

private final class LinkRequestForm: UIStackView, UITextFieldDelegate {
    private weak var sheet: PromptSheet?
    private let targets: [LinkDestination]
    private let source: String
    private var target: LinkDestination?
    private var anotherAddress = false
    private var access: PeerLinkAccess
    private let address = UITextField()
    private let code = UITextField()
    private let destination = promptLabel("", style: .footnote)
    private lazy var confirm = promptButton(String(localized: "Link…"), primary: true) { [weak self] in self?.review() }
    private var manualCode = false

    init(sheet: PromptSheet, source: String, targets: [LinkDestination]) {
        self.sheet = sheet
        self.source = visibleApprovalText(source)
        self.targets = targets
        let item = sheet.prompt.item
        access = item["requestedAccess"].string.flatMap(PeerLinkAccess.init) ?? .supervised
        super.init(frame: .zero)
        axis = .vertical
        spacing = 12
        for field in [address, code] {
            field.font = .preferredFont(forTextStyle: .body)
            field.adjustsFontForContentSizeCategory = true
            field.borderStyle = .roundedRect
            field.backgroundColor = .secondarySystemBackground
            field.delegate = self
            field.autocapitalizationType = .none
            field.autocorrectionType = .no
            field.spellCheckingType = .no
            field.smartDashesType = .no
            field.smartQuotesType = .no
            field.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
            field.addAction(UIAction { [weak self, weak field] _ in
                guard let self else { return }
                if field === address { code.text = nil }
                update()
            }, for: .editingChanged)
        }
        address.keyboardType = .URL
        address.returnKeyType = .next
        address.placeholder = "https://machine.ts.net"
        address.accessibilityLabel = String(localized: "Address")
        code.isSecureTextEntry = true
        code.returnKeyType = .done
        code.writingToolsBehavior = .none
        sheet.clearPrivateInput = { [weak self] in
            self?.code.text = nil
            self?.update()
        }
        code.textContentType = .oneTimeCode
        code.placeholder = String(localized: "Pairing code")
        code.accessibilityLabel = code.placeholder
        if let url = item["url"].string {
            guard item["environmentId"] == .null, let origin = LinkDestination.origin(url) else {
                addArrangedSubview(promptLabel(String(localized: "Ask the agent for a new link request.")))
                return
            }
            address.text = origin.absoluteString
            let matches = targets.filter { $0.origin == origin }
            target = matches.count == 1 ? matches.first : nil
            anotherAddress = target == nil
        } else if let id = item["environmentId"].string {
            guard id != sheet.requestWorkspace?.environment.id else {
                addArrangedSubview(promptLabel(String(localized: "Ask the agent for a new link request.")))
                return
            }
            target = targets.first { $0.id == id } ?? LinkDestination(id: id, label: id, origin: nil, link: nil)
        } else {
            target = LinkDestination.suggested(in: targets, hint: item["hint"].string)
        }
        render()
    }

    required init(coder: NSCoder) { fatalError() }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        if textField === address, code.superview != nil {
            code.becomeFirstResponder()
        } else {
            textField.resignFirstResponder()
        }
        return false
    }

    private func picker(_ title: String, _ items: [UIAction]) -> UIButton {
        let button = promptButton(title) {}
        button.configuration?.image = UIImage(systemName: "chevron.up.chevron.down")
        button.configuration?.imagePlacement = .trailing
        button.configuration?.imagePadding = 8
        button.menu = UIMenu(children: items)
        button.showsMenuAsPrimaryAction = true
        return button
    }

    private func choose(_ machine: LinkDestination?) {
        target = machine
        anotherAddress = machine == nil
        address.text = nil
        manualCode = false
        render()
    }

    private var origin: URL? { target?.origin ?? LinkDestination.origin(address.text ?? "") }

    private func render() {
        guard let sheet, let workspace = sheet.requestWorkspace else { return }
        arrangedSubviews.forEach { $0.removeFromSuperview() }
        code.text = nil
        let item = sheet.prompt.item
        if item["url"] == .null && item["environmentId"] == .null {
            let other = String(localized: "Another address…")
            var options = targets.map { machine in
                let action = UIAction(title: visibleApprovalText(machine.label), state: target?.id == machine.id ? .on : .off) {
                    [weak self] _ in self?.choose(machine)
                }
                action.subtitle = machine.link != nil ? String(localized: "Linked") : machine.origin?.absoluteString
                return action
            }
            options.append(UIAction(title: other, state: anotherAddress ? .on : .off) { [weak self] _ in self?.choose(nil) })
            let label = target.map { visibleApprovalText($0.label) } ?? (anotherAddress ? other : String(localized: "Choose machine"))
            addArrangedSubview(picker(label, options))
        } else if let target {
            addArrangedSubview(promptLabel(visibleApprovalText(target.label), style: .headline))
        }
        guard target != nil || anotherAddress else { return }
        if let target, let link = target.link {
            let level = link["access"].string.flatMap(PeerLinkAccess.init)?.title
            addArrangedSubview(promptLabel(level.map { String(localized: "Already linked · \($0)") }
                ?? String(localized: "Already linked")))
            addArrangedSubview(promptButton(String(localized: "Use this link"), primary: true) { [weak sheet] in
                sheet?.send(.link(.existing(target.id)))
            })
            return
        }
        if target?.origin == nil {
            if item["url"] == .null { addArrangedSubview(address) }
            addArrangedSubview(promptLabel(String(localized: "Check this address. Your pairing code will be sent there."),
                                          style: .footnote, color: .systemOrange))
        }
        addArrangedSubview(destination)
        addArrangedSubview(promptLabel(String(localized: "Access for agents on \(source)"), style: .headline))
        addArrangedSubview(picker(access.title, PeerLinkAccess.allCases.map { level in
            let action = UIAction(title: level.title, state: level == access ? .on : .off) { [weak self] _ in
                self?.access = level
                self?.render()
            }
            action.subtitle = level.detail
            return action
        }))
        addArrangedSubview(promptLabel(access.detail, style: .footnote, color: access == .full ? .systemOrange : .secondaryLabel))
        if !manualCode, let target, let origin = target.origin, let machine = workspace.sessions?.machine(target.id),
           access.canMint(on: machine, at: origin) {
            let enter = promptButton(String(localized: "Enter a pairing code instead")) { [weak self] in
                self?.manualCode = true
                self?.render()
                self?.code.becomeFirstResponder()
            }
            enter.configuration?.baseBackgroundColor = .clear
            addArrangedSubview(enter)
        } else {
            addArrangedSubview(code)
            let help = String(localized: "Create a link in Sharing & access on the other machine, then paste its code here.")
            addArrangedSubview(promptLabel(help, style: .footnote, color: .secondaryLabel))
        }
        addArrangedSubview(confirm)
        update()
    }

    private func update() {
        let url = origin
        destination.text = url?.absoluteString
        destination.isHidden = url == nil
        let entered = code.text?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
        confirm.isEnabled = url != nil && (code.superview == nil || entered)
    }

    private func review() {
        guard let sheet, let origin, confirm.isEnabled else { return }
        let id = target?.id
        let mode = access
        sheet.confirmLink(from: source, to: target?.label, at: origin, access: mode) { [weak self] in
            guard let self, origin == self.origin, id == target?.id, mode == access else { return }
            let entered = code.superview == nil ? nil : code.text ?? ""
            self.sheet?.send(.link(.link(id: id, origin: origin, access: mode, code: entered)))
        }
    }
}
